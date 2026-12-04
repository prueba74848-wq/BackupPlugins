(function (exports) {
let metro, vdp, vds, plugin, ui, React, RN, clipboard, FormSection, FormRow, FormSwitchRow, FormInput, FormText, store, h;
// resolved on first use, so a missing API shows an error in settings instead of blocking enable
function init() {
  if (h) return;
  ({ metro, plugins: vdp, storage: vds, plugin, ui } = vendetta);
  ({ React, ReactNative: RN, clipboard } = metro.common);
  ({ FormSection, FormRow, FormSwitchRow, FormInput, FormText } = ui.components.Forms);
  store = plugin.storage;
  h = React.createElement;
}
const API = "https://discord.com/api/v9";
const PREFIX = "kettu-plugin-backup";
let busy = false;

const toast = m => ui.toasts.showToast(m);
const norm = u => u.endsWith("/") ? u : u + "/";

async function buildBackup() {
  const out = { type: PREFIX, version: 1, created: new Date().toISOString(), withSettings: !!store.withSettings, plugins: [], repos: [], repoPlugins: [] };
  for (const id of Object.keys(vdp.plugins)) {
    const p = vdp.plugins[id];
    const e = { url: id, name: p.manifest?.name, enabled: !!p.enabled, update: p.update !== false };
    if (store.withSettings) {
      try { e.settings = await vds.createMMKVBackend(id).get(); } catch (err) { console.warn("[PluginBackup] settings", id, err); }
    }
    out.plugins.push(e);
  }
  // Kettu repository-style plugins
  const bp = window.bunny?.plugins;
  if (bp?.pluginSettings) {
    out.repos = Object.keys(bp.pluginRepositories ?? {});
    for (const id of Object.keys(bp.pluginSettings)) {
      if (bp.isCorePlugin(id)) continue;
      const repo = bp.registeredPlugins.get(id)?.parentRepository;
      if (repo) out.repoPlugins.push({ id, repo, enabled: !!bp.pluginSettings[id]?.enabled });
    }
  }
  return out;
}
const count = b => b.plugins.length + b.repoPlugins.length;

async function request(path, options = {}) {
  const token = metro.findByProps("getToken").getToken();
  const res = await fetch(API + path, { ...options, headers: { Authorization: token } });
  if (!res.ok) throw new Error("Discord returned HTTP " + res.status);
  return res.json();
}

function channelId() {
  const id = String(store.channel ?? "").trim();
  if (!/^\d{15,21}$/.test(id)) throw new Error("Set a valid backup channel ID first");
  return id;
}

async function uploadBackup() {
  const channel = channelId();
  const backup = await buildBackup();
  const fm = ["NativeFileModule", "RTNFileManager", "DCDFileManager"]
    .map(n => window.nativeModuleProxy?.[n] ?? window.__turboModuleProxy?.(n)).find(Boolean);
  if (!fm) throw new Error("File module not found, use Copy to clipboard");
  const name = `${PREFIX}-${backup.created.replace(/[:.]/g, "-")}.json`;
  const path = await fm.writeFile("documents", "pyoncord/PluginBackup/" + name, JSON.stringify(backup, null, 2), "utf8");
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ content: `Plugin backup: ${count(backup)} plugins` }));
  form.append("files[0]", { uri: path.startsWith("file://") ? path : "file://" + path, name, type: "application/json" });
  await request(`/channels/${channel}/messages`, { method: "POST", body: form });
  toast(`Backup of ${count(backup)} plugins sent. Open the channel to download it.`);
}

function parse(text) {
  let b;
  try { b = JSON.parse(text); } catch { throw new Error("That is not a valid backup (bad JSON)"); }
  if (b?.type !== PREFIX || !Array.isArray(b.plugins)) throw new Error("That is not a plugin backup file");
  b.repos ??= []; b.repoPlugins ??= [];
  return b;
}

async function restore(b) {
  let added = 0, skipped = 0;
  const failed = [];
  const self = norm(plugin.id);
  for (const e of b.plugins) {
    try {
      const url = norm(e.url);
      if (!/^https?:\/\//.test(url)) throw new Error("bad URL");
      // never overwrite an installed plugin or its settings
      if (url === self || vdp.plugins[url]) { skipped++; continue; }
      await vdp.installPlugin(url, false);
      if (e.settings) await vds.createMMKVBackend(url).set(e.settings);
      if (vdp.plugins[url]) vdp.plugins[url].update = e.update !== false;
      if (e.enabled) {
        await vdp.startPlugin(url);
        if (!vdp.plugins[url]?.enabled) throw new Error("installed, but failed to start");
      }
      added++;
    } catch (err) { failed.push(`${e.name || e.url}: ${err.message}`); }
  }
  const bp = window.bunny?.plugins;
  for (const e of b.repoPlugins) {
    try {
      if (!bp) throw new Error("repository plugins not supported on this client");
      if (bp.isPluginInstalled(e.id)) { skipped++; continue; }
      await bp.updateRepository(e.repo);
      await bp.installPlugin(e.id, !!e.enabled);
      if (!e.enabled) bp.disablePlugin(e.id);
      added++;
    } catch (err) { failed.push(`${e.id}: ${err.message}`); }
  }
  const summary = `Installed ${added}, already installed ${skipped}, failed ${failed.length}`;
  store.report = [summary, ...failed].join("\n");
  toast(summary);
}

function confirmRestore(b) {
  const names = [...b.plugins.map(p => p.name || p.url), ...b.repoPlugins.map(p => p.id)];
  ui.alerts.showConfirmationAlert({
    title: `Install ${count(b)} plugins?`,
    content: `Backup from ${String(b.created).slice(0, 10)}. Only continue if you made this file.\n\n${names.join(", ")}`,
    confirmText: "Install",
    cancelText: "Cancel",
    onConfirm: () => run(() => restore(b)),
  });
}

async function importFromChannel() {
  const channel = channelId();
  const me = metro.findByStoreName("UserStore").getCurrentUser().id;
  const messages = await request(`/channels/${channel}/messages?limit=100`);
  // newest first; only files you posted yourself
  const file = messages.filter(m => m.author?.id === me).flatMap(m => m.attachments ?? [])
    .find(a => a.filename.startsWith(PREFIX) && a.filename.endsWith(".json"));
  if (!file) throw new Error("No backup posted by you in the last 100 messages");
  const res = await fetch(file.url);
  if (!res.ok) throw new Error("Could not download the backup: HTTP " + res.status);
  confirmRestore(parse(await res.text()));
}

async function run(fn) {
  if (busy) return toast("Please wait, still working");
  busy = true;
  try { await fn(); }
  catch (e) { console.error("[PluginBackup]", e); store.report = e.message; toast(e.message); }
  finally { busy = false; }
}

function Panel() {
  vds.useProxy(store);
  const row = (label, subLabel, fn) => h(FormRow, { label, subLabel, onPress: () => run(fn) });
  return h(RN.ScrollView, null,
    h(FormSection, { title: "Options" },
      h(FormInput, { title: "BACKUP CHANNEL ID", placeholder: "A private channel only you can see", value: store.channel ?? "", onChange: v => { store.channel = v; } }),
      h(FormRow, { label: "Use currently open channel", onPress: () => {
        const id = metro.findByStoreName("SelectedChannelStore").getChannelId();
        if (id) { store.channel = id; toast("Channel set"); } else toast("Open a channel first");
      } }),
      h(FormSwitchRow, { label: "Include plugin settings", subLabel: "May include passwords, tokens or API keys saved in plugins", value: !!store.withSettings, onValueChange: v => { store.withSettings = v; } })),
    h(FormSection, { title: "Backup" },
      row("Send backup file to channel", "Download it from the message to keep a copy", uploadBackup),
      row("Copy backup to clipboard", "Works without a channel", async function () {
        const b = await buildBackup(); clipboard.setString(JSON.stringify(b)); toast(`Copied ${count(b)} plugins`);
      })),
    h(FormSection, { title: "Restore" },
      row("Import latest backup from channel", "To use a saved file, upload it to the channel first", importFromChannel),
      row("Import from clipboard", "Copy the backup text first, then tap", async function () { confirmRestore(parse(await clipboard.getString())); })),
    h(FormText, { style: { padding: 16 } }, store.report ?? ""));
}

function Settings() {
  try { init(); return h(Panel); }
  catch (e) {
    const c = vendetta.metro.common;
    return c.React.createElement(c.ReactNative.Text, { style: { color: "red", padding: 16 }, selectable: true }, "Plugin Backup error: " + (e?.stack ?? e));
  }
}

exports.onLoad = () => {};
exports.onUnload = () => {};
exports.settings = Settings;
return exports;
})({})
