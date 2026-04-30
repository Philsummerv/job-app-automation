// Renderer: pure UI. All persistence and automation is delegated to the main
// process via the `api` object exposed by preload.js.

const electronAPI = window.api;

const state = {
  profile: {},
  config: {},
  integrations: {},
  resumePath: "",
  pendingPromptId: null,
};

// ─── Element refs ──────────────────────────────────────────────────────────────

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const dropZone = $("#drop-zone");
const resumePathEl = $("#resume-path");
const logConsole = $("#log-console");
const statusPill = $("#status-pill");
const promptModal = $("#prompt-modal");
const promptQuestion = $("#prompt-question");
const promptOptions = $("#prompt-options");
const promptInput = $("#prompt-input");
const templateSelect = $("#template-select");

// ─── Settings load + form binding ──────────────────────────────────────────────

async function loadSettings() {
  const settings = await electronAPI.getAllSettings();
  Object.assign(state, settings);
  renderProfileVerification();
  bindFormFields();
  updateResumeDisplay();
  refreshTemplateDropdown();
}

// ─── Templates ─────────────────────────────────────────────────────────────────

function refreshTemplateDropdown() {
  const { names = [], active = null } = state.templates || {};
  templateSelect.innerHTML = "";
  if (names.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "(no templates)";
    templateSelect.appendChild(opt);
    return;
  }
  for (const name of names) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    if (name === active) opt.selected = true;
    templateSelect.appendChild(opt);
  }
}

$("#hero-location-mode").addEventListener("change", (e) => {
  const inputEl = $("#hero-location-input");
  if (e.target.value === "anywhere") {
    inputEl.classList.add("hidden");
    inputEl.value = "";
    state.config.searchLocation = "";
  } else {
    inputEl.classList.remove("hidden");
    inputEl.focus();
  }
});

templateSelect.addEventListener("change", async (e) => {
  const name = e.target.value;
  if (!name) return;
  const result = await electronAPI.loadTemplate(name);
  if (result.error) {
    appendLog({ level: "error", msg: result.error });
    return;
  }
  state.config = result.config;
  state.integrations = result.integrations || {};
  state.templates = { ...state.templates, active: result.active };
  bindFormFields();
  appendLog({ level: "info", msg: `Loaded template: ${name}` });
});

// In-app replacement for window.prompt — Electron disables the native one.
// Returns the entered name (string, trimmed) or null if cancelled.
function askTemplateName({ title, sub, suggestion = "" } = {}) {
  return new Promise((resolve) => {
    const modal = $("#save-template-modal");
    const input = $("#save-template-input");
    const titleEl = $("#save-template-title");
    const subEl = $("#save-template-sub");
    if (title) titleEl.textContent = title;
    if (sub) subEl.textContent = sub;
    input.value = suggestion;
    modal.classList.remove("hidden");
    setTimeout(() => { input.focus(); input.select(); }, 50);

    const cleanup = () => {
      modal.classList.add("hidden");
      $("#save-template-confirm").removeEventListener("click", onConfirm);
      $("#save-template-cancel").removeEventListener("click", onCancel);
      input.removeEventListener("keydown", onKey);
    };
    const onConfirm = () => {
      const v = input.value.trim();
      cleanup();
      resolve(v || null);
    };
    const onCancel = () => { cleanup(); resolve(null); };
    const onKey = (e) => {
      if (e.key === "Enter") onConfirm();
      else if (e.key === "Escape") onCancel();
    };
    $("#save-template-confirm").addEventListener("click", onConfirm);
    $("#save-template-cancel").addEventListener("click", onCancel);
    input.addEventListener("keydown", onKey);
  });
}

$("#save-template-btn").addEventListener("click", async () => {
  const name = await askTemplateName({
    title: "Save Template",
    sub: "Enter a name. If the name already exists, it will be overwritten.",
    suggestion: state.templates?.active && state.templates.active !== "Default" ? state.templates.active : "",
  });
  if (!name) return;
  const patch = collectFormPatch();
  const result = await electronAPI.saveTemplate(name, patch.config, patch.integrations);
  if (result.error) {
    appendLog({ level: "error", msg: result.error });
    return;
  }
  state.templates = result;
  refreshTemplateDropdown();
  appendLog({ level: "info", msg: `Saved template: ${name}` });
});

$("#delete-template-btn").addEventListener("click", async () => {
  const name = templateSelect.value;
  if (!name) return;
  // Inline confirm via the same modal — repurpose for a one-question Yes/No.
  const ok = await new Promise((resolve) => {
    const modal = $("#save-template-modal");
    const input = $("#save-template-input");
    $("#save-template-title").textContent = "Delete Template";
    $("#save-template-sub").textContent = `Delete "${name}"? This cannot be undone.`;
    input.classList.add("hidden");
    modal.classList.remove("hidden");
    const cleanup = () => {
      modal.classList.add("hidden");
      input.classList.remove("hidden");
      $("#save-template-confirm").textContent = "Save";
      $("#save-template-confirm").removeEventListener("click", yes);
      $("#save-template-cancel").removeEventListener("click", no);
    };
    $("#save-template-confirm").textContent = "Delete";
    const yes = () => { cleanup(); resolve(true); };
    const no = () => { cleanup(); resolve(false); };
    $("#save-template-confirm").addEventListener("click", yes);
    $("#save-template-cancel").addEventListener("click", no);
  });
  if (!ok) return;
  const result = await electronAPI.deleteTemplate(name);
  if (result.error) {
    appendLog({ level: "error", msg: result.error });
    return;
  }
  state.templates = result;
  refreshTemplateDropdown();
  // If a fallback template was made active, refresh the form to match.
  if (result.active) {
    const loaded = await electronAPI.loadTemplate(result.active);
    if (!loaded.error) {
      state.config = loaded.values;
      bindFormFields();
    }
  }
  appendLog({ level: "info", msg: `Deleted template: ${name}` });
});

function bindFormFields() {
  for (const input of $$("[data-profile]")) {
    input.value = state.profile[input.dataset.profile] || "";
  }
  for (const input of $$("[data-config]")) {
    const key = input.dataset.config;
    input.value = state.config[key] != null ? String(state.config[key]) : "";
  }
  for (const input of $$("[data-integration]")) {
    input.value = state.integrations[input.dataset.integration] || "";
  }
  syncLocationModeFromValue();
}

// Sync inputs that share the same `data-config` key — e.g. the hero
// "Search Query" and the Manual Config "Search Query" inputs both reference
// the same backing field, so editing one should mirror to the other so the
// user never loses an edit when collectFormPatch's last-wins read fires.
function setupDataConfigSync() {
  const handler = (e) => {
    const key = e.target.dataset?.config;
    if (!key) return;
    for (const other of $$(`[data-config="${key}"]`)) {
      if (other !== e.target && other.value !== e.target.value) {
        other.value = e.target.value;
      }
    }
    // Keep the hero "Where?" dropdown in step with whatever the user typed
    // into the Manual Config Search Location (and vice-versa).
    if (key === "searchLocation") {
      const modeEl = $("#hero-location-mode");
      const inputEl = $("#hero-location-input");
      if (modeEl && inputEl) {
        if (e.target.value.trim()) {
          modeEl.value = "custom";
          inputEl.classList.remove("hidden");
        } else {
          modeEl.value = "anywhere";
          inputEl.classList.add("hidden");
        }
      }
    }
  };
  document.addEventListener("input", handler, true);
}
setupDataConfigSync();

// Hero "Where?" dropdown sync. If searchLocation has a value → mode=custom and
// show the input; if empty → mode=anywhere and hide the input.
function syncLocationModeFromValue() {
  const modeEl = $("#hero-location-mode");
  const inputEl = $("#hero-location-input");
  if (!modeEl || !inputEl) return;
  const value = (state.config.searchLocation || "").trim();
  if (value) {
    modeEl.value = "custom";
    inputEl.classList.remove("hidden");
  } else {
    modeEl.value = "anywhere";
    inputEl.classList.add("hidden");
    inputEl.value = "";
  }
}

function collectFormPatch() {
  const profile = {};
  for (const input of $$("[data-profile]")) {
    profile[input.dataset.profile] = input.value.trim();
  }
  const config = {};
  for (const input of $$("[data-config]")) {
    let v = input.value.trim();
    if (input.type === "number") v = v === "" ? 0 : Number(v);
    config[input.dataset.config] = v;
  }
  const integrations = {};
  for (const input of $$("[data-integration]")) {
    integrations[input.dataset.integration] = input.value.trim();
  }
  return { profile, config, integrations };
}

// ─── Settings Verification panel ───────────────────────────────────────────────

function renderProfileVerification() {
  const grid = $("#profile-kv");
  grid.innerHTML = "";
  // Read-only summary of the values the bot will type into application forms.
  // Sourced entirely from `state.config` (the Manual Config tab) — there is
  // no separate "profile" concept anymore.
  const rows = [
    ["Search Query", state.config.searchQuery],
    ["Search Location", state.config.searchLocation || "(nationwide)"],
    ["Current Location", state.config.city],
    ["ZIP Code", state.config.zipCode],
    ["Education", abbreviateEducation(state.config.educationLevel)],
    ["Willing to Relocate", state.config.willingToRelocate],
    ["Salary", state.config.salary],
    ["Years Experience", state.config.yearsExperience],
    ["LinkedIn", state.config.linkedin],
    ["Preferred Day", state.config.preferredDay],
    ["Preferred Time", state.config.preferredTime],
    ["Authorized to Work", state.config.authorizedToWork],
    ["Needs Sponsorship", state.config.needsSponsorship],
    ["Prior Job Title", state.config.priorJobTitle],
    ["Prior Employer", state.config.priorJobCompany],
  ];
  for (const [label, value] of rows) {
    const keyEl = document.createElement("div");
    keyEl.className = "kv-key";
    keyEl.textContent = label;
    const valEl = document.createElement("div");
    valEl.className = "kv-val" + (!value ? " empty" : "");
    valEl.textContent = value || "(not set — edit in Manual Config)";
    grid.appendChild(keyEl);
    grid.appendChild(valEl);
  }
}

function abbreviateEducation(value) {
  if (!value) return "";
  // educationLevel is a comma-separated synonym list; show the most-specific
  // (first) entry only.
  return String(value).split(",")[0].trim();
}

// ─── Drop zone ─────────────────────────────────────────────────────────────────

function updateResumeDisplay() {
  const titleEl = $("#drop-title");
  const iconEl = $("#drop-icon");
  if (state.resumePath) {
    const fileName = state.resumePath.split(/[\\/]/).pop();
    resumePathEl.textContent = fileName;
    if (titleEl) titleEl.textContent = "Resume loaded";
    if (iconEl) iconEl.textContent = "✓";
    dropZone.classList.add("filled");
  } else {
    resumePathEl.textContent = "No resume selected";
    if (titleEl) titleEl.textContent = "Drag & Drop Resume";
    if (iconEl) iconEl.textContent = "PDF";
    dropZone.classList.remove("filled");
  }
}

dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("dragover");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragover");
  const file = e.dataTransfer.files[0];
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    appendLog({ level: "warn", msg: "Only .pdf resumes are supported." });
    return;
  }
  const updated = await electronAPI.saveSettings({ resumePath: file.path });
  state.resumePath = updated.resumePath;
  updateResumeDisplay();
  appendLog({ level: "info", msg: `Resume set: ${file.path}` });
});

async function pickResumeFlow() {
  const picked = await electronAPI.pickResume();
  if (picked) {
    state.resumePath = picked;
    updateResumeDisplay();
    appendLog({ level: "info", msg: `Resume set: ${picked}` });
  }
}

$("#pick-resume-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  pickResumeFlow();
});

dropZone.addEventListener("click", pickResumeFlow);

// ─── Tabs ──────────────────────────────────────────────────────────────────────

for (const btn of $$(".tab-btn")) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    $$(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    $$(".tab-pane").forEach((p) => p.classList.toggle("active", p.dataset.pane === target));
  });
}

// ─── Save / Reset / Run ────────────────────────────────────────────────────────

$("#save-config-btn").addEventListener("click", async () => {
  const patch = collectFormPatch();
  const active = state.templates?.active;
  if (active) {
    // Save BOTH config and integrations to the active template — Notion key,
    // Notion DB ID, 2Captcha key are now per-template.
    const result = await electronAPI.saveTemplate(active, patch.config, patch.integrations);
    if (!result.error) {
      state.templates = result;
      state.config = patch.config;
      state.integrations = patch.integrations;
    }
    appendLog({ level: "info", msg: `Saved settings to template: ${active}` });
  } else {
    const updated = await electronAPI.saveSettings({
      config: patch.config,
      integrations: patch.integrations,
    });
    Object.assign(state, updated);
    appendLog({ level: "info", msg: "Settings saved." });
  }
});

$("#reset-config-btn").addEventListener("click", async () => {
  await electronAPI.resetConfig();
  await loadSettings();
  appendLog({ level: "info", msg: "Config reset to defaults." });
});

async function startRun(mode) {
  appendLog({ level: "info", msg: `Launch clicked (mode=${mode}).` });

  if (!state.resumePath) {
    appendLog({ level: "error", msg: "❌ Cannot launch: no resume selected. Drop a PDF on the drop zone above first." });
    // Flash the drop zone so the user notices.
    dropZone.classList.add("dragover");
    setTimeout(() => dropZone.classList.remove("dragover"), 1200);
    return;
  }

  setStatus("running");
  const patch = collectFormPatch();
  appendLog({ level: "info", msg: `Sending config to bot (resume=${state.resumePath.split(/[\\/]/).pop()}).` });

  try {
    const result = await electronAPI.startRun({
      mode,
      config: patch.config,
      integrations: patch.integrations,
      resumePath: state.resumePath,
    });
    if (result && result.error) {
      appendLog({ level: "error", msg: `Launch failed: ${result.error}` });
      setStatus("error");
    } else if (result && result.ok) {
      appendLog({ level: "info", msg: "Run started successfully — watch for the browser window on the right half of your screen." });
    } else {
      appendLog({ level: "warn", msg: `Unexpected launch result: ${JSON.stringify(result)}` });
    }
  } catch (err) {
    appendLog({ level: "error", msg: `Launch threw: ${err?.message || err}` });
    setStatus("error");
  }
}

$("#run-saved-btn").addEventListener("click", () => startRun("saved"));
$("#run-manual-btn").addEventListener("click", () => startRun("manual"));

// ─── Log + status streaming ────────────────────────────────────────────────────

function appendLog({ level = "info", msg, ts = Date.now() }) {
  const line = document.createElement("span");
  line.className = `log-line ${level}`;
  const t = new Date(ts).toLocaleTimeString();
  line.innerHTML = `<span class="ts">${t}</span>`;
  line.appendChild(document.createTextNode(msg));
  line.appendChild(document.createElement("br"));
  logConsole.appendChild(line);
  logConsole.scrollTop = logConsole.scrollHeight;
}

function setStatus(s) {
  statusPill.textContent = s;
  statusPill.className = "status-pill";
  if (s === "running" || s === "navigating" || s === "searching" || s === "launching-browser") {
    statusPill.classList.add("running");
  } else if (s === "error") statusPill.classList.add("error");
  else if (s === "done") {
    statusPill.classList.add("done");
    // Auto-prompt to save the just-used settings as a template. Slight delay
    // so the modal appears AFTER any in-flight log lines render.
    setTimeout(promptSaveAsTemplateAfterRun, 400);
  }
}

async function promptSaveAsTemplateAfterRun() {
  const active = state.templates?.active || "";
  const suggestion = active && active !== "Default" ? active : "";
  const name = await askTemplateName({
    title: "Run Complete",
    sub: "Save the settings you just used as a template? Cancel to skip.",
    suggestion,
  });
  if (!name) return;
  const patch = collectFormPatch();
  const result = await electronAPI.saveTemplate(name, patch.config, patch.integrations);
  if (result.error) {
    appendLog({ level: "error", msg: result.error });
    return;
  }
  state.templates = result;
  refreshTemplateDropdown();
  appendLog({ level: "info", msg: `Saved template: ${name}` });
}

electronAPI.onLog((payload) => appendLog(payload));
electronAPI.onStatus((s) => setStatus(s));

// ─── Prompt modal ──────────────────────────────────────────────────────────────

electronAPI.onPromptRequest(({ id, question, meta }) => {
  state.pendingPromptId = id;
  // The bot's prompt text is generic ("YOUR ANSWER (# for option, or 'skip')")
  // — the actual question label sits in meta.field.text. Show the field
  // question prominently so the user knows what they're answering.
  const fieldText = meta?.field?.text;
  if (fieldText) {
    promptQuestion.textContent = `${fieldText}\n\n${question.trim()}`;
  } else {
    promptQuestion.textContent = question;
  }
  promptInput.value = "";
  promptOptions.innerHTML = "";

  const opts = meta?.field?.options || [];
  const yesnoRow = $("#prompt-yesno-row");
  const isCaptcha = meta?.kind === "captcha";
  const isJobDecision = meta?.kind === "job-decision";
  // Auto-detect prompt shape from question text: a "(y/n)" question wants
  // Yes/No buttons only; a "Press Continue" instruction wants just Continue.
  // Both should hide the custom-text input so users aren't tempted to type.
  const isYesNo = /\(y\s*\/\s*n\)/i.test(question);
  const isContinueOnly = /press continue/i.test(question) && !isYesNo;
  const buttonOnly = isCaptcha || isJobDecision || isYesNo || isContinueOnly;

  // Job-decision prompts: render the listing details inside the modal so the
  // user can decide without alt-tabbing to the run log.
  if (isJobDecision && meta.job) {
    const job = meta.job;
    const details = document.createElement("div");
    details.className = "job-detail-card";
    const rows = [
      ["Title", job.title],
      ["Company", job.company],
      ["Location", job.location],
      ["Snippet", job.snippet],
    ];
    for (const [label, value] of rows) {
      if (!value) continue;
      const row = document.createElement("div");
      row.className = "job-detail-row";
      const k = document.createElement("span");
      k.className = "job-detail-key";
      k.textContent = label;
      const v = document.createElement("span");
      v.className = "job-detail-val";
      v.textContent = value;
      row.appendChild(k);
      row.appendChild(v);
      details.appendChild(row);
    }
    if (job.link) {
      const row = document.createElement("div");
      row.className = "job-detail-row";
      const k = document.createElement("span");
      k.className = "job-detail-key";
      k.textContent = "Link";
      const a = document.createElement("a");
      a.className = "job-detail-val job-detail-link";
      a.href = job.link;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = job.link;
      row.appendChild(k);
      row.appendChild(a);
      details.appendChild(row);
    }
    promptOptions.appendChild(details);
  }

  if (opts.length > 0) {
    // Multi-choice options take precedence — render them and hide Y/N.
    opts.forEach((opt, idx) => {
      const el = document.createElement("button");
      el.className = "option";
      el.textContent = `${idx + 1}) ${opt.label}`;
      el.addEventListener("click", () => submitPrompt(String(idx + 1)));
      promptOptions.appendChild(el);
    });
    yesnoRow.classList.add("hidden");
  } else if (isContinueOnly) {
    // "Press Continue" prompts only need a Continue button — hide Y/N too.
    yesnoRow.classList.add("hidden");
  } else {
    yesnoRow.classList.remove("hidden");
  }

  // Hide the custom-text input for any "buttonOnly" prompt shape.
  promptInput.classList.toggle("hidden", buttonOnly);
  // Continue button visibility:
  //   - Show for continue-only prompts (the user needs SOMETHING to click).
  //   - Show for generic free-text prompts (Continue submits the typed value).
  //   - Hide for captcha-Y/N, job-decision, and pure Y/N prompts where the
  //     Yes/No buttons cover the answer.
  // isContinueOnly takes precedence over isCaptcha because a captcha prompt
  // that asks "Press Continue AFTER solving" needs the Continue button.
  $("#prompt-submit").classList.toggle("hidden", !isContinueOnly && (isCaptcha || isJobDecision || isYesNo));
  // Skip button: shown only for job-decision and generic free-text prompts.
  $("#prompt-skip").classList.toggle("hidden", isCaptcha || isYesNo || isContinueOnly);
  // Exit Run button: only meaningful for job-decision prompts (between
  // listings is the safe place to abort). Sends a sentinel that scout.js
  // recognizes and propagates as an abort error.
  $("#prompt-exit").classList.toggle("hidden", !isJobDecision);

  if (meta?.suggestion) {
    promptInput.placeholder = `Suggestion: ${meta.suggestion} (Enter = accept)`;
  } else {
    promptInput.placeholder = "Or type a custom answer…";
  }

  promptModal.classList.remove("hidden");
  if (!buttonOnly) promptInput.focus();
});

function submitPrompt(value) {
  if (state.pendingPromptId == null) return;
  electronAPI.answerPrompt(state.pendingPromptId, value);
  state.pendingPromptId = null;
  promptModal.classList.add("hidden");
}

$("#prompt-submit").addEventListener("click", () => submitPrompt(promptInput.value));
$("#prompt-skip").addEventListener("click", () => submitPrompt("skip"));
$("#prompt-yes").addEventListener("click", () => submitPrompt("y"));
$("#prompt-no").addEventListener("click", () => submitPrompt("n"));
$("#prompt-exit").addEventListener("click", () => {
  if (!window.confirm("Exit the entire run? The browser will stay open so you can keep working manually.")) return;
  submitPrompt("__EXIT__");
  appendLog({ level: "warn", msg: "Exit requested — bot will stop after current step." });
});
promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitPrompt(promptInput.value);
});

// ─── Boot ──────────────────────────────────────────────────────────────────────

loadSettings();
