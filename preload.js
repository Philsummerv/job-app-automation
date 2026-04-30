// Preload bridge: exposes a narrow API to the renderer via contextBridge so
// the UI never gets direct access to Node or Electron internals.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getAllSettings: () => ipcRenderer.invoke("settings:get-all"),
  saveSettings: (patch) => ipcRenderer.invoke("settings:save", patch),
  resetConfig: () => ipcRenderer.invoke("settings:reset-config"),
  pickResume: () => ipcRenderer.invoke("dialog:pick-resume"),
  startRun: (options) => ipcRenderer.invoke("run:start", options),

  // Templates
  listTemplates: () => ipcRenderer.invoke("templates:list"),
  loadTemplate: (name) => ipcRenderer.invoke("templates:load", name),
  saveTemplate: (name, config, integrations) => ipcRenderer.invoke("templates:save", { name, config, integrations }),
  deleteTemplate: (name) => ipcRenderer.invoke("templates:delete", name),

  // Listeners — return an unsubscribe function so the renderer can clean up.
  onLog: (handler) => {
    const fn = (_event, payload) => handler(payload);
    ipcRenderer.on("log", fn);
    return () => ipcRenderer.removeListener("log", fn);
  },
  onPromptRequest: (handler) => {
    const fn = (_event, payload) => handler(payload);
    ipcRenderer.on("prompt:request", fn);
    return () => ipcRenderer.removeListener("prompt:request", fn);
  },
  onStatus: (handler) => {
    const fn = (_event, payload) => handler(payload);
    ipcRenderer.on("status", fn);
    return () => ipcRenderer.removeListener("status", fn);
  },
  answerPrompt: (id, answer) => ipcRenderer.send("prompt:answer", { id, answer }),
});
