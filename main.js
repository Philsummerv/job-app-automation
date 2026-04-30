// Electron main process. Owns the BrowserWindow, the persisted settings store,
// and the IPC bridge between the UI and the automation module. The automation
// module is entirely UI-agnostic — main.js wires its onPrompt/onLog callbacks
// to renderer-side IPC messages.

const { app, BrowserWindow, ipcMain, dialog, screen, shell } = require("electron");
const path = require("path");
const Store = require("electron-store");
const { runScout, DEFAULT_CONFIG } = require("./automation/scout");

if (require("electron-squirrel-startup")) {
  app.quit();
}

// Notion DB IDs are 32 hex chars (optionally hyphenated). Users typically
// paste a full URL like:
//   https://www.notion.so/workspace/<32hex>?v=<view>&pvs=4
// Extract just the 32-char ID. Returns null if no valid ID found, so the
// Notion client gracefully skips construction.
function sanitizeNotionDbId(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  // Match 32 consecutive hex chars OR a UUID with hyphens (8-4-4-4-12).
  const hyphenated = trimmed.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (hyphenated) return hyphenated[0];
  const flat = trimmed.match(/[0-9a-f]{32}/i);
  if (flat) {
    // Notion accepts the flat 32-char form too.
    return flat[0];
  }
  return null;
}

const store = new Store({
  name: "job-automation-settings",
  defaults: {
    profile: {
      // Profile shown on the Settings Verification screen. Update these to
      // reflect your real credentials before launching a run.
      fullName: "",
      email: "",
      phone: "",
      currentRole: "",
      targetField: "",
      yearsInField: "",
      degree: "Bachelor of Science in Chemistry",
      keySkills: "",
    },
    config: {
      ...DEFAULT_CONFIG,
    },
    integrations: {
      notionKey: "",
      notionDatabaseId: "",
      twoCaptchaApiKey: "",
    },
    resumePath: "",
    templates: {},
    activeTemplate: null,
  },
});

// Templates structure: { [name]: { config: {...}, integrations: {...} } }
// Helper: detect new vs. old (flat config) template shape.
function isNewTemplateShape(t) {
  return !!(t && typeof t === "object" && t.config && typeof t.config === "object");
}

// One-time migration: seed a "Default" template from the existing config so
// users coming from the pre-templates version see their saved values as a
// template they can pick from.
{
  const existing = store.get("templates");
  if (!existing || Object.keys(existing).length === 0) {
    store.set("templates", {
      Default: { config: { ...store.get("config") }, integrations: { ...store.get("integrations") } },
    });
    store.set("activeTemplate", "Default");
  }
}

// One-time migration: wrap any old flat-shape template entries into the new
// { config, integrations } shape. Idempotent — already-new entries pass
// through unchanged. Old entries inherit the current global integrations as
// a sensible default.
{
  const tpls = { ...(store.get("templates") || {}) };
  const currentInteg = store.get("integrations") || {};
  let changed = false;
  for (const name of Object.keys(tpls)) {
    if (!isNewTemplateShape(tpls[name])) {
      tpls[name] = { config: { ...tpls[name] }, integrations: { ...currentInteg } };
      changed = true;
    }
  }
  if (changed) store.set("templates", tpls);
}

// One-time migration: upgrade any template/config still holding the
// pre-Chemistry educationLevel synonym list. Idempotent — gated on exact
// match of the old string, so user customizations are preserved.
{
  const OLD_EDU = "Bachelor's,Bachelor,Bachelors,B.S.,BS,BA,B.A.";
  const NEW_EDU = DEFAULT_CONFIG.educationLevel;
  const cfg = store.get("config");
  if (cfg && cfg.educationLevel === OLD_EDU) {
    store.set("config", { ...cfg, educationLevel: NEW_EDU });
  }
  const tpls = { ...(store.get("templates") || {}) };
  let changed = false;
  for (const name of Object.keys(tpls)) {
    if (tpls[name]?.config?.educationLevel === OLD_EDU) {
      tpls[name] = { ...tpls[name], config: { ...tpls[name].config, educationLevel: NEW_EDU } };
      changed = true;
    }
  }
  if (changed) store.set("templates", tpls);
}

// One-time migration: upgrade pre-Chemistry profile.degree to the new default
// when it still holds the legacy Data-Science string. Idempotent.
{
  const OLD_DEGREE = "Bachelor's in Data Science";
  const NEW_DEGREE = "Bachelor of Science in Chemistry";
  const profile = store.get("profile");
  if (profile && profile.degree === OLD_DEGREE) {
    store.set("profile", { ...profile, degree: NEW_DEGREE });
  }
}

// One-time migration: clear stored values that exactly match the old hardcoded
// artifacts from the prior persona (Data Scientist + Syracuse zip 13069 +
// philip-summerville LinkedIn URL + "Data Scientist" search query). Idempotent
// — only clears values that match exactly, so user's real edits are preserved.
{
  const ARTIFACTS = {
    config: {
      zipCode: ["13069"],
      linkedin: ["https://www.linkedin.com/in/philip-summerville-4087291a4/"],
      searchQuery: ['"Data Scientist"'],
    },
    profile: {
      currentRole: ["Data Scientist"],
      targetField: ["Data Science"],
      keySkills: ["Python, SQL, Pandas, scikit-learn, Tableau"],
    },
  };

  function scrubObject(obj, rules) {
    if (!obj) return { changed: false, value: obj };
    let changed = false;
    const next = { ...obj };
    for (const [key, oldValues] of Object.entries(rules)) {
      if (oldValues.includes(next[key])) {
        next[key] = "";
        changed = true;
      }
    }
    return { changed, value: next };
  }

  // Global config + profile
  const cfg = scrubObject(store.get("config"), ARTIFACTS.config);
  if (cfg.changed) store.set("config", cfg.value);
  const prof = scrubObject(store.get("profile"), ARTIFACTS.profile);
  if (prof.changed) store.set("profile", prof.value);

  // Every template's config
  const tpls = { ...(store.get("templates") || {}) };
  let tplsChanged = false;
  for (const name of Object.keys(tpls)) {
    const t = tpls[name];
    if (t && t.config) {
      const r = scrubObject(t.config, ARTIFACTS.config);
      if (r.changed) {
        tpls[name] = { ...t, config: r.value };
        tplsChanged = true;
      }
    }
  }
  if (tplsChanged) store.set("templates", tpls);
}

// One-time migration: upgrade plain "Syracuse, NY" to include country so the
// auto-fill matches application forms that ask for full city/state/country.
{
  const OLD_CITY = "Syracuse, NY";
  const NEW_CITY = DEFAULT_CONFIG.city;
  const cfg = store.get("config");
  if (cfg && cfg.city === OLD_CITY) {
    store.set("config", { ...cfg, city: NEW_CITY });
  }
  const tpls = { ...(store.get("templates") || {}) };
  let changed = false;
  for (const name of Object.keys(tpls)) {
    if (tpls[name]?.config?.city === OLD_CITY) {
      tpls[name] = { ...tpls[name], config: { ...tpls[name].config, city: NEW_CITY } };
      changed = true;
    }
  }
  if (changed) store.set("templates", tpls);
}

let mainWindow = null;

// ─── Prompt round-trip plumbing ────────────────────────────────────────────────
// The automation module calls onPrompt(question, meta). We forward that to the
// renderer with a unique id and resolve when the renderer answers via the
// `prompt:answer` IPC message.

const pendingPrompts = new Map();
let promptIdCounter = 0;
let activeRun = null;

function makeIpcPrompt(window) {
  return (question, meta = {}) =>
    new Promise((resolve) => {
      const id = ++promptIdCounter;
      pendingPrompts.set(id, resolve);
      if (!window.isDestroyed()) {
        window.webContents.send("prompt:request", { id, question, meta });
      } else {
        resolve("");
      }
    });
}

function makeIpcLog(window) {
  return (level, msg) => {
    if (!window.isDestroyed()) {
      window.webContents.send("log", { level, msg, ts: Date.now() });
    }
  };
}

function makeIpcStatus(window) {
  return (status) => {
    if (!window.isDestroyed()) {
      window.webContents.send("status", status);
    }
  };
}

// ─── Window lifecycle ──────────────────────────────────────────────────────────

function createWindow() {
  // Position the Electron UI on the left half so the Playwright browser can
  // take the right half. Get primary display work area (excludes taskbar).
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  const halfW = Math.floor(sw / 2);

  mainWindow = new BrowserWindow({
    x: 0,
    y: 0,
    width: halfW,
    height: sh,
    title: "Job Automation",
    icon: path.join(__dirname, "assets", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
  // Open target="_blank" links (e.g. job listing URLs in the prompt modal)
  // in the user's default browser instead of a child Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.on("closed", () => { mainWindow = null; });
}

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ─── IPC: settings ─────────────────────────────────────────────────────────────

ipcMain.handle("settings:get-all", () => ({
  profile: store.get("profile"),
  // Merge with DEFAULT_CONFIG so any field added in a code update is
  // present in the renderer even if the stored config predates it.
  config: { ...DEFAULT_CONFIG, ...store.get("config") },
  integrations: store.get("integrations"),
  resumePath: store.get("resumePath"),
  templates: {
    names: Object.keys(store.get("templates") || {}),
    active: store.get("activeTemplate"),
  },
}));

ipcMain.handle("settings:save", (_event, patch) => {
  if (patch.profile) store.set("profile", { ...store.get("profile"), ...patch.profile });
  if (patch.config) store.set("config", { ...store.get("config"), ...patch.config });
  if (patch.integrations) store.set("integrations", { ...store.get("integrations"), ...patch.integrations });
  if (typeof patch.resumePath === "string") store.set("resumePath", patch.resumePath);
  return {
    profile: store.get("profile"),
    config: store.get("config"),
    integrations: store.get("integrations"),
    resumePath: store.get("resumePath"),
  };
});

ipcMain.handle("settings:reset-config", () => {
  store.set("config", { ...DEFAULT_CONFIG });
  return store.get("config");
});

// ─── IPC: templates ────────────────────────────────────────────────────────────
// Templates store both config (Manual Config fields) and integrations
// (Notion key, Notion DB ID, 2Captcha key) so a single template captures
// the full bundle the bot uses for one job-search profile.

ipcMain.handle("templates:list", () => ({
  names: Object.keys(store.get("templates") || {}),
  active: store.get("activeTemplate"),
}));

ipcMain.handle("templates:load", (_event, name) => {
  const all = store.get("templates") || {};
  const t = all[name];
  if (!t) return { error: `Template "${name}" not found.` };
  const config = { ...DEFAULT_CONFIG, ...(t.config || {}) };
  const integrations = { ...(t.integrations || {}) };
  store.set("activeTemplate", name);
  store.set("config", config);
  store.set("integrations", integrations);
  return { config, integrations, active: name };
});

ipcMain.handle("templates:save", (_event, { name, config, integrations }) => {
  if (!name || typeof name !== "string") return { error: "Template name required." };
  const all = { ...(store.get("templates") || {}) };
  // Merge with the prior template entry so partial saves (config only OR
  // integrations only) don't wipe out the other side.
  const prior = all[name] && typeof all[name] === "object" ? all[name] : {};
  all[name] = {
    config: { ...(prior.config || {}), ...(config || {}) },
    integrations: { ...(prior.integrations || {}), ...(integrations || {}) },
  };
  store.set("templates", all);
  store.set("activeTemplate", name);
  store.set("config", { ...DEFAULT_CONFIG, ...all[name].config });
  store.set("integrations", { ...all[name].integrations });
  return { names: Object.keys(all), active: name };
});

ipcMain.handle("templates:delete", (_event, name) => {
  const all = { ...(store.get("templates") || {}) };
  if (!all[name]) return { error: `Template "${name}" not found.` };
  delete all[name];
  store.set("templates", all);
  const remaining = Object.keys(all);
  const newActive = remaining[0] || null;
  store.set("activeTemplate", newActive);
  if (newActive) {
    store.set("config", { ...DEFAULT_CONFIG, ...(all[newActive].config || {}) });
    store.set("integrations", { ...(all[newActive].integrations || {}) });
  }
  return { names: remaining, active: newActive };
});

// Browse for a resume file (used by the picker fallback when drag/drop isn't
// convenient). Drag/drop in the renderer just reads file.path directly.
ipcMain.handle("dialog:pick-resume", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select Resume PDF",
    filters: [{ name: "PDF", extensions: ["pdf"] }],
    properties: ["openFile"],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  store.set("resumePath", result.filePaths[0]);
  return result.filePaths[0];
});

// ─── IPC: prompt round-trip ────────────────────────────────────────────────────

ipcMain.on("prompt:answer", (_event, { id, answer }) => {
  const resolve = pendingPrompts.get(id);
  if (resolve) {
    pendingPrompts.delete(id);
    resolve(answer);
  }
});

// ─── IPC: run automation ───────────────────────────────────────────────────────

ipcMain.handle("run:start", async (_event, options = {}) => {
  if (activeRun) {
    return { error: "A run is already active." };
  }
  if (!mainWindow) {
    return { error: "No window available." };
  }

  const persisted = {
    config: store.get("config"),
    integrations: store.get("integrations"),
    resumePath: store.get("resumePath"),
  };

  // Always merge: defaults → persisted → live form values. The renderer now
  // sends live values for both Launch buttons so the hero block / Manual
  // Config inputs always take effect, no need to click Save first.
  const config = { ...DEFAULT_CONFIG, ...persisted.config, ...(options.config || {}) };
  const integrations = { ...persisted.integrations, ...(options.integrations || {}) };

  const resumePath = options.resumePath || persisted.resumePath;
  if (!resumePath) {
    return { error: "No resume selected. Drag a PDF onto the drop zone or pick one." };
  }

  config.resumePath = resumePath;
  config.userDataDir = path.join(app.getPath("userData"), "automation-profile");
  // Notion: UI-only — no .env fallback. The Notion client in scout.js will
  // be constructed only if both key and database id are present.
  config.notionKey = (integrations.notionKey || "").trim() || null;
  config.notionDatabaseId = sanitizeNotionDbId(integrations.notionDatabaseId);
  // 2Captcha: UI takes priority, .env still acts as fallback for users who
  // prefer to keep that key out of the saved templates.
  config.twoCaptchaApiKey = integrations.twoCaptchaApiKey || process.env.TWOCAPTCHA_KEY || null;

  // Tell scout where to put the Playwright browser — right half of the
  // primary display, so the user can see both the UI and the automation.
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  const halfW = Math.floor(sw / 2);
  config.browserWindow = { x: halfW, y: 0, width: sw - halfW, height: sh };

  const log = makeIpcLog(mainWindow);
  const onPrompt = makeIpcPrompt(mainWindow);
  const onStatus = makeIpcStatus(mainWindow);

  log("info", `[main] starting run (mode=${options.mode || "manual"})`);

  activeRun = (async () => {
    try {
      const result = await runScout({ config, onPrompt, onLog: log, onStatus });
      log("info", `[main] run complete: ${JSON.stringify(result)}`);
      onStatus("done");
      return result;
    } catch (err) {
      log("error", `[main] run failed: ${err.stack || err.message}`);
      onStatus("error");
      throw err;
    } finally {
      // Reject any prompts still hanging so the renderer modal can close.
      for (const [id, resolve] of pendingPrompts) {
        resolve("");
        pendingPrompts.delete(id);
      }
      activeRun = null;
    }
  })();

  activeRun.catch(() => { /* already logged */ });
  return { ok: true };
});
