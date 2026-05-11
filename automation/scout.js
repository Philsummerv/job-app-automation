// Refactored automation core — exported as a module so the Electron main process
// (or a CLI shim) can drive it. All terminal `ask()` prompts have been replaced
// with the injected `onPrompt` callback (IPC-driven in Electron, readline-driven
// in CLI mode). All hardcoded profile values now flow from `config`.

const path = require("path");
const fs = require("fs");
const pdf = require("pdf-parse");
const { Client } = require("@notionhq/client");

// playwright-extra + stealth: lets us reuse the existing chromium API while
// hiding the most obvious automation fingerprints from Cloudflare/Indeed.
const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth")();
chromium.use(stealth);

// ─── Config defaults ────────────────────────────────────────────────────────────
// These match what was hardcoded in the original scout.js so behavior is
// preserved when no overrides are passed in.
const DEFAULT_CONFIG = {
  searchQuery: '"Chemistry"',
  searchLocation: "",
  zipCode: "",
  city: "",
  salary: "70000",
  yearsExperience: "4",
  educationLevel: "Bachelor of Science in Chemistry,Bachelor's,Bachelor,Bachelors,B.S.,BS,BA,B.A.",
  willingToRelocate: "Yes",
  preferredDay: "Monday",
  preferredTime: "Afternoon",
  linkedin: "",
  timeZone: "EST",
  priorJobTitle: "",
  priorJobCompany: "",
  priorJobDuration: "",
  authorizedToWork: "Yes",
  needsSponsorship: "No",
  is18OrOlder: "Yes",
  hasDiploma: "Yes",
  drivingLicense: "Yes",
  veteranStatus: "not a protected veteran,no,i am not,decline",
  disabilityStatus: "don't have a disability,do not have a disability,no,i do not wish to answer,decline",
  resumePath: null,
  twoCaptchaApiKey: null,
  notionKey: null,
  notionDatabaseId: null,
  userDataDir: null,
  maxApplications: 1,
  exclusionTitleRegex: "\\b(teacher|instructor|faculty|professor)\\b",
};

// ─── Utility helpers ───────────────────────────────────────────────────────────

function getFolderSizeMB(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) {
        total += getFolderSizeMB(fullPath);
      } else {
        total += fs.statSync(fullPath).size;
      }
    } catch {
      // skip inaccessible files
    }
  }
  return total;
}

function clearCacheAndCookies(dirPath) {
  const targets = [
    "Cache", "Code Cache", "GPUCache", "Service Worker", "Cookies", "Cookies-journal",
    // Chrome form autofill state — past ZIP/city/etc. that get suggested
    // back on subsequent runs and pollute fresh applications.
    "Web Data", "Web Data-journal",
    "Autofill", "Autofill Strikes Database",
    // Sync data and account web data sometimes also stash form values.
    "Account Web Data", "Account Web Data-journal",
  ];
  for (const name of targets) {
    const fullPath = path.join(dirPath, "Default", name);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(fullPath);
      }
    } catch { /* file may be locked by another instance — skip */ }
  }
}

function getTodayDate() {
  return new Date().toISOString().split("T")[0];
}

function cssEscape(str) {
  if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(str);
  return str.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, "\\$1");
}

// ─── Run-scoped factories ──────────────────────────────────────────────────────
// All call sites inside the run share one logger/prompter/config so we can keep
// the original function signatures readable.

function makeLogger(onLog) {
  const emit = (level, ...parts) => {
    const msg = parts
      .map((p) => (typeof p === "string" ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })()))
      .join(" ");
    if (onLog) onLog(level, msg);
    else (level === "error" ? console.error : console.log)(msg);
  };
  return {
    info: (...a) => emit("info", ...a),
    warn: (...a) => emit("warn", ...a),
    error: (...a) => emit("error", ...a),
  };
}

function makeAutoFillAnswer(config) {
  return function getAutoFillAnswer(questionText) {
    const lower = questionText.toLowerCase();

    if (lower.includes("day")) return `__RADIO:${config.preferredDay}`;
    if (lower.includes("time") && !lower.includes("time zone") && !lower.includes("timezone")) return `__RADIO:${config.preferredTime}`;

    // PRIORITY: Relocate / Commute MUST be checked before any location-text
    // rules below. A question like "Will you relocate to this city?" should
    // resolve to a Yes/No radio (`__RADIO:Yes`), NOT trigger the city-text
    // matcher which would type the user's full city string into a radio group.
    if (lower.includes("relocate") || lower.includes("relocation") || lower.includes("willing to relocate") || lower.includes("commute")) return `__RADIO:${config.willingToRelocate}`;

    if (lower.includes("zip") || lower.includes("postal") || lower.includes("location-fields")) return config.zipCode;
    if (lower.includes("city")) return config.city;
    if (lower.includes("address")) return "__SKIP__";

    if (lower.includes("previously worked") || lower.includes("association with") || lower.includes("formerly employed")) return "__RADIO:No";

    if (lower.includes("authorized to work") || lower.includes("legal authorization") || lower.includes("legally authorized") || lower.includes("right to work") || lower.includes("eligibility to work") || lower.includes("eligible to work")) return `__RADIO:${config.authorizedToWork}`;
    if (lower.includes("sponsorship") || lower.includes("sponsor")) return `__RADIO:${config.needsSponsorship}`;

    if (lower.includes("veteran") || lower.includes("protected vet")) return `__RADIO:${config.veteranStatus}`;
    if (lower.includes("disability") || lower.includes("disabled")) return `__RADIO:${config.disabilityStatus}`;

    if (lower.includes("18 years") || lower.includes("18 or older") || lower.includes("at least 18")) return `__RADIO:${config.is18OrOlder}`;
    if (lower.includes("high school") || lower.includes("diploma") || lower.includes("ged")) return `__RADIO:${config.hasDiploma}`;
    if (lower.includes("highest level of education") || lower.includes("level of education") || lower.includes("education level")) return `__RADIO:${config.educationLevel}`;

    if (lower.includes("driving")) return `__RADIO:${config.drivingLicense}`;
    if (lower.includes("driver's license") || lower.includes("drivers license") || (lower.includes("driver") && lower.includes("license"))) return `__RADIO:${config.drivingLicense}`;

    if (lower.includes("currently located") || lower.includes("current location") || lower.includes("where are you located")) return config.city;

    if (lower.includes("salary") || lower.includes("pay expectation") || lower.includes("desired pay") || lower.includes("compensation") || lower.includes("expected pay")) return config.salary;

    if (lower.includes("laboratory") && (lower.includes("experience") || lower.includes("years"))) return config.yearsExperience;
    if (lower.includes("how many years") || (lower.includes("years") && lower.includes("experience") && !lower.includes("do you have"))) return config.yearsExperience;

    if (lower.includes("time zone") || lower.includes("timezone")) return config.timeZone;

    if (lower.includes("linkedin")) return config.linkedin;

    // Prior employment questions — only fire when the question text references
    // a previous/most-recent role, so we don't hijack generic "job title" /
    // "company" fields meant for the application itself.
    const isPriorContext = (lower.includes("previous") || lower.includes("prior") ||
      lower.includes("last") || lower.includes("most recent") || lower.includes("recent")) ||
      lower.includes("former");
    if (isPriorContext) {
      if (lower.includes("title") || lower.includes("position") || lower.includes("role")) {
        return config.priorJobTitle || null;
      }
      if (lower.includes("employer") || lower.includes("company") || lower.includes("organization") || lower.includes("workplace")) {
        return config.priorJobCompany || null;
      }
      if (lower.includes("how long") || lower.includes("duration") || lower.includes("tenure") || lower.includes("years at") || lower.includes("time at")) {
        return config.priorJobDuration || null;
      }
    }

    return null;
  };
}

function makeSuggestFromResume(getResumeContext) {
  return function suggestFromResume(questionText) {
    const resumeContext = getResumeContext();
    if (!resumeContext) return null;
    const lower = questionText.toLowerCase();
    const lines = resumeContext.split("\n").map((l) => l.trim()).filter(Boolean);

    // Name and email are sourced from the UI Profile (full name) and the
    // user's Indeed account — resume-grep was redundant and occasionally
    // returned the wrong line (e.g., a header that wasn't the user's name).
    // Removed 2026-04-30. Phone/education/GPA/years/skills retained.

    if (lower.includes("phone") || lower.includes("mobile") || lower.includes("contact number")) {
      const phoneMatch = resumeContext.match(/\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/);
      if (phoneMatch) return phoneMatch[0];
    }

    if (lower.includes("degree") || lower.includes("education") || lower.includes("university") || lower.includes("school") || lower.includes("college") || lower.includes("major")) {
      const eduKeywords = ["bachelor", "master", "ph.d", "b.s.", "m.s.", "b.a.", "m.a.", "associate", "university", "college", "degree"];
      for (const line of lines) {
        if (eduKeywords.some((kw) => line.toLowerCase().includes(kw))) return line;
      }
    }
    if (lower.includes("gpa") || lower.includes("grade point")) {
      const gpaMatch = resumeContext.match(/(?:GPA|gpa)[:\s]*(\d+\.\d+)/i);
      if (gpaMatch) return gpaMatch[1];
    }

    if (lower.includes("years") && (lower.includes("experience") || lower.includes("work"))) {
      const yrMatch = resumeContext.match(/(\d+)\+?\s*years?\s*(of\s*)?experience/i);
      if (yrMatch) return yrMatch[1];
    }

    if (lower.includes("skill") || lower.includes("qualification") || lower.includes("proficien")) {
      const skillKeywords = ["skills", "proficien", "competenc", "technologies"];
      for (let i = 0; i < lines.length; i++) {
        if (skillKeywords.some((kw) => lines[i].toLowerCase().includes(kw))) {
          return lines.slice(i, i + 3).join(", ");
        }
      }
    }

    const questionWords = lower.split(/\s+/).filter((w) => w.length > 4 && !["what", "your", "this", "that", "have", "does", "with", "from", "would", "please", "enter"].includes(w));
    for (const line of lines) {
      const lineLower = line.toLowerCase();
      const matchCount = questionWords.filter((w) => lineLower.includes(w)).length;
      if (matchCount >= 2) return line;
    }

    return null;
  };
}

// ─── 2Captcha Cloudflare Turnstile solver ───────────────────────────────────────
// Detects Turnstile widgets on the page and submits them to 2Captcha if an API
// key is configured. Falls back to manual prompt on failure.

async function solveTurnstileVia2Captcha(page, apiKey, log) {
  if (!apiKey) return false;

  try {
    const widget = await page.evaluate(() => {
      const cb = document.querySelector('iframe[src*="challenges.cloudflare.com"]');
      if (!cb) return null;
      const params = new URL(cb.src).searchParams;
      const sitekey = params.get("k") || params.get("sitekey");
      return sitekey ? { sitekey, pageurl: window.location.href } : null;
    }).catch(() => null);

    if (!widget) {
      log.warn("  Turnstile widget not found in DOM — falling back to manual.");
      return false;
    }

    log.info(`  2Captcha: submitting Turnstile (sitekey=${widget.sitekey})...`);

    const inRes = await fetch("https://2captcha.com/in.php", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        key: apiKey,
        method: "turnstile",
        sitekey: widget.sitekey,
        pageurl: widget.pageurl,
        json: "1",
      }),
    }).then((r) => r.json());

    if (inRes.status !== 1) {
      log.error(`  2Captcha submit failed: ${inRes.request}`);
      return false;
    }

    const captchaId = inRes.request;
    log.info(`  2Captcha: polling for solution (id=${captchaId})...`);

    let token = null;
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const res = await fetch(`https://2captcha.com/res.php?key=${apiKey}&action=get&id=${captchaId}&json=1`)
        .then((r) => r.json())
        .catch(() => null);
      if (!res) continue;
      if (res.status === 1) { token = res.request; break; }
      if (res.request !== "CAPCHA_NOT_READY") {
        log.error(`  2Captcha error: ${res.request}`);
        return false;
      }
    }

    if (!token) {
      log.warn("  2Captcha timed out — falling back to manual.");
      return false;
    }

    await page.evaluate((t) => {
      const inp = document.querySelector('input[name="cf-turnstile-response"]');
      if (inp) {
        inp.value = t;
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (typeof window.turnstile?.execute === "function") {
        try { window.turnstile.execute(); } catch { /* noop */ }
      }
    }, token);

    log.info("  2Captcha: token injected.");
    return true;
  } catch (err) {
    log.error(`  2Captcha exception: ${err.message}`);
    return false;
  }
}

// ─── Form scraping ──────────────────────────────────────────────────────────────

async function scrapeFormQuestions(target) {
  return target.evaluate(() => {
    const questions = [];
    const labels = document.querySelectorAll("label");

    for (const label of labels) {
      const text = label.innerText?.trim();
      if (!text) continue;

      const forId = label.getAttribute("for");
      let input = forId ? document.getElementById(forId) : null;
      if (!input) input = label.querySelector("input, select, textarea");

      const fieldset = label.closest("fieldset") || label.parentElement;
      const radios = fieldset ? fieldset.querySelectorAll('input[type="radio"]') : [];
      const checkboxes = fieldset ? fieldset.querySelectorAll('input[type="checkbox"]') : [];

      let type = "unknown";
      let options = [];
      let inputId = null;
      let inputName = null;

      if (radios.length > 0) {
        type = "radio";
        inputName = radios[0].name;
        options = Array.from(radios).map((r) => {
          const radioLabel = r.labels?.[0]?.innerText?.trim()
            || r.closest("label")?.innerText?.trim()
            || r.value;
          return { label: radioLabel, value: r.value, id: r.id };
        });
      } else if (checkboxes.length > 0) {
        type = "checkbox";
        inputName = checkboxes[0].name;
        options = Array.from(checkboxes).map((c) => {
          const cbLabel = c.labels?.[0]?.innerText?.trim()
            || c.closest("label")?.innerText?.trim()
            || c.value;
          return { label: cbLabel, value: c.value, id: c.id };
        });
      } else if (input) {
        if (input.tagName.toLowerCase() === "select") {
          type = "select";
          options = Array.from(input.options).map((o) => ({ label: o.text, value: o.value }));
        } else if (input.tagName.toLowerCase() === "textarea") {
          type = "textarea";
        } else {
          type = (input.type || "text").toLowerCase();
        }
        inputId = input.id || null;
        inputName = input.name || null;
      } else {
        continue;
      }

      // Dedupe by inputId/inputName/text
      const dupe = questions.find((q) =>
        (q.inputId && q.inputId === inputId)
        || (q.inputName && q.inputName === inputName)
        || (q.text === text)
      );
      if (dupe) continue;

      questions.push({ text, type, options, inputId, inputName });
    }

    return questions;
  });
}

// ─── Form filling ───────────────────────────────────────────────────────────────

async function fillFormField(target, field, answer, page, log) {
  try {
    if (field.type === "number" || (field.text && /how many\s*(years|months)/i.test(field.text))) {
      const digitsOnly = answer.replace(/[^\d]/g, "");
      if (digitsOnly && digitsOnly !== answer) {
        log.info(`    -> Sanitized to digits: "${digitsOnly}"`);
        answer = digitsOnly;
      }
    }

    if (field.type === "radio") {
      let opt = null;

      if (answer.startsWith("__RADIO:")) {
        const keywords = answer.slice(8).split(",").map((k) => k.trim().toLowerCase());
        for (const kw of keywords) {
          opt = field.options.find((o) => o.label.toLowerCase().includes(kw));
          if (opt) break;
        }
        if (!opt) {
          const firstKw = keywords[0];
          opt = field.options.find((o) => o.label.toLowerCase().trim() === firstKw);
        }
      } else {
        const idx = parseInt(answer, 10);
        if (!isNaN(idx) && idx >= 1 && idx <= field.options.length) {
          opt = field.options[idx - 1];
        }
      }

      if (opt) {
        if (opt.id) {
          await target.click(`#${cssEscape(opt.id)}`, { force: true });
        } else if (field.inputName) {
          await target.click(`input[name="${field.inputName}"][value="${opt.value}"]`, { force: true });
        }
        log.info(`    -> Clicked radio: "${opt.label}" (force)`);
      } else {
        log.info(`    -> No matching radio option found. Skipping.`);
      }
    } else if (field.type === "checkbox") {
      const nums = answer.split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n));
      for (const idx of nums) {
        if (idx >= 1 && idx <= field.options.length) {
          const opt = field.options[idx - 1];
          if (opt.id) {
            await target.click(`#${cssEscape(opt.id)}`);
          }
          log.info(`    -> Checked: "${opt.label}"`);
        }
      }
    } else if (field.type === "select") {
      let match = null;

      if (answer.startsWith("__RADIO:")) {
        const keywords = answer.slice(8).split(",").map((k) => k.trim().toLowerCase());
        for (const kw of keywords) {
          match = field.options.find((o) => o.label.toLowerCase().includes(kw));
          if (match) break;
        }
      } else {
        const idx = parseInt(answer, 10);
        if (!isNaN(idx) && idx >= 1 && idx <= field.options.length) {
          match = field.options[idx - 1];
        } else {
          match = field.options.find((o) => o.label.toLowerCase().includes(answer.toLowerCase()));
        }
      }

      if (match && field.inputId) {
        await target.selectOption(`#${cssEscape(field.inputId)}`, match.value);
        log.info(`    -> Selected: "${match.label}"`);
      } else {
        log.info(`    -> No matching option found. Skipping.`);
      }
    } else if (["textarea", "text", "number", "tel", "email", "url"].includes(field.type)) {
      const lowerText = field.text.toLowerCase();
      const isZipField = lowerText.includes("zip") || lowerText.includes("postal") || lowerText.includes("location-fields");

      if (isZipField) {
        // Try the field's own inputId/inputName FIRST — this comes straight
        // from the page scrape so it's exact and instant. Falls through to
        // a short list of well-known selectors only if the scrape didn't
        // capture an id/name (rare).
        const candidates = [];
        if (field.inputId) candidates.push(`#${cssEscape(field.inputId)}`);
        if (field.inputName) candidates.push(`input[name="${field.inputName}"]`);
        candidates.push(
          'input[data-testid="location-fields-postal-code-input"]',
          'input[autocomplete="postal-code"]',
          'input[name*="postal" i]',
          'input[aria-label*="zip" i]',
        );

        let filled = false;
        for (const sel of candidates) {
          try {
            const loc = target.locator(sel).first();
            await loc.waitFor({ state: "visible", timeout: 600 });
            const currentVal = (await loc.inputValue().catch(() => "")).trim();
            if (currentVal === answer.trim()) {
              log.info(`    -> ZIP already matches config ("${currentVal}"), skipping.`);
              filled = true;
              break;
            }
            if (currentVal) {
              log.info(`    -> ZIP had stale value "${currentVal}" — overwriting with "${answer}".`);
              await loc.fill("");
            }
            await loc.fill(answer);
            if (page && page.keyboard) await page.keyboard.press("Tab");
            log.info(`    -> Filled ZIP: "${answer}" via ${sel}`);
            filled = true;
            break;
          } catch { /* try next */ }
        }
        if (!filled) log.warn(`    -> ZIP field not found via any selector. Please correct manually.`);
      } else {
        const isCityField = lowerText.includes("city") || lowerText.includes("locality");
        if (isCityField) {
          const citySel = 'input[data-testid="location-fields-locality-input"]';
          try {
            const loc = target.locator(citySel);
            await loc.waitFor({ state: "visible", timeout: 3000 });
            const currentVal = (await loc.inputValue().catch(() => "")).trim();
            if (currentVal === (answer || "").trim()) {
              log.info(`    -> City already matches config ("${currentVal}"), skipping.`);
              return;
            }
            if (currentVal) {
              log.info(`    -> City has stale value "${currentVal}" — overwriting with "${answer}".`);
              await loc.fill("");
            }
            await loc.fill(answer);
            if (page && page.keyboard) {
              await page.keyboard.press("Tab");
            }
            log.info(`    -> Filled city: "${answer}"`);
            return;
          } catch { /* fall through to general logic */ }
        }

        let sel = null;
        if (field.inputId) {
          sel = `#${cssEscape(field.inputId)}`;
        } else if (field.inputName) {
          sel = `input[name="${field.inputName}"], textarea[name="${field.inputName}"]`;
        }

        if (sel) {
          await target.waitForSelector(sel, { timeout: 5000 }).catch(() => {});
          const el = await target.$(sel);
          if (el) {
            const alreadyFilled = await target.evaluate((s) => {
              const inp = document.querySelector(s);
              return inp ? inp.getAttribute("data-already-filled") : null;
            }, sel).catch(() => null);
            if (alreadyFilled) {
              log.info(`    -> Skipped (already filled).`);
              return;
            }

            const isDigitAnswer = /^\d+$/.test(answer);
            if (isDigitAnswer || field.type === "number") {
              try {
                const loc = target.locator(sel);
                await loc.click();
                await loc.fill(answer);
                if (page && page.keyboard) {
                  await page.keyboard.press("Tab");
                }
                await target.evaluate((s) => {
                  const inp = document.querySelector(s);
                  if (inp) inp.setAttribute("data-already-filled", "true");
                }, sel).catch(() => {});
                log.info(`    -> Filled (fill+Tab): "${answer}"`);
              } catch (fillErr) {
                await target.evaluate((s, val) => {
                  const inp = document.querySelector(s);
                  if (inp) {
                    inp.focus();
                    inp.value = val;
                    inp.dispatchEvent(new Event("input", { bubbles: true }));
                    inp.dispatchEvent(new Event("change", { bubbles: true }));
                    inp.dispatchEvent(new Event("blur", { bubbles: true }));
                    inp.setAttribute("data-already-filled", "true");
                  }
                }, sel, answer).catch(() => {});
                log.info(`    -> Force-set fallback: "${answer}"`);
              }
            } else {
              await target.evaluate((s, val) => {
                const inp = document.querySelector(s);
                if (inp) {
                  inp.focus();
                  inp.value = val;
                  inp.dispatchEvent(new Event("input", { bubbles: true }));
                  inp.dispatchEvent(new Event("change", { bubbles: true }));
                  inp.dispatchEvent(new Event("blur", { bubbles: true }));
                  inp.setAttribute("data-already-filled", "true");
                }
              }, sel, answer).catch(() => {});
              log.info(`    -> Force-set: "${answer}"`);
            }
          }
        }
      }
    }
  } catch (err) {
    log.info(`    -> Could not fill "${field.text}": ${err.message}`);
  }
}

// Last-resort "advance" button finder. Used when the strict selector list
// misses a non-standard label (e.g. "Review your application", "Apply",
// "Continue to next step"). Scans every visible enabled button on the page
// and its frames, scores them by text match, and returns the highest scorer.
// Returns `{ handle, frame, text }` or null. Buttons matching cancel/back/
// skip-style labels are excluded so we never click a destructive control.
async function findAdvanceButton(page) {
  const POSITIVE_RE = /\b(review|continue|submit|next|apply|proceed|advance|finish|send|save and (continue|submit)|review (and|your) (application|submit|details))\b/i;
  const NEGATIVE_RE = /\b(back|cancel|withdraw|close|skip|dismiss|report|feedback|help|sign in|sign out|log in|log out|delete|remove|edit|undo)\b/i;

  let best = null;
  for (const frame of [page, ...page.frames()]) {
    let handles;
    try {
      handles = await frame.$$('button, [role="button"], a[href]');
    } catch { continue; }

    for (const handle of handles) {
      let info;
      try {
        info = await handle.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none" &&
            !el.disabled &&
            el.getAttribute("aria-disabled") !== "true";
          const text = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").trim();
          return { text, area: rect.width * rect.height, visible };
        });
      } catch { continue; }
      if (!info.visible || !info.text || info.text.length >= 80) continue;
      if (NEGATIVE_RE.test(info.text)) continue;
      if (!POSITIVE_RE.test(info.text)) continue;
      const score = 1000 + Math.min(info.area, 50000) / 1000;
      if (!best || score > best.score) {
        best = { score, text: info.text, frame, handle };
      }
    }
  }
  return best ? { handle: best.handle, frame: best.frame, text: best.text } : null;
}

// ─── Application page loop ──────────────────────────────────────────────────────

async function fillApplicationPages(page, context, ctx) {
  const { log, ask, askLower, getAutoFillAnswer, suggestFromResume, checkForCaptcha, config } = ctx;
  const MAX_PAGES = 15;
  let lastUrl = "";
  let sameUrlCount = 0;

  for (let step = 1; step <= MAX_PAGES; step++) {
    // Wait for the page to settle (network idle) instead of a fixed 2s sleep.
    // Caps at 1.5s so slow 3rd-party trackers don't stall the loop.
    await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
    await checkForCaptcha(page);

    const currentStepUrl = page.url();
    if (currentStepUrl === lastUrl) {
      sameUrlCount++;
      if (sameUrlCount >= 3) {
        log.warn(`  Same URL detected for ${sameUrlCount} iterations — forcing Continue to break loop.`);
        let forceClicked = false;
        for (const t of [page, ...page.frames()]) {
          try {
            await t.click('button[data-testid="continue-button"]', { force: true, timeout: 5000 });
            forceClicked = true;
            log.info("  Force-clicked Continue (loop breaker).");
            break;
          } catch { /* try next */ }
        }
        if (!forceClicked) {
          log.warn("  Could not force-click Continue. Asking for manual help.");
          await ask("  Press Continue after manually advancing the page...");
        }
        sameUrlCount = 0;
        await page.waitForTimeout(2000);
        continue;
      }
    } else {
      sameUrlCount = 0;
      lastUrl = currentStepUrl;
    }

    let target = page;
    for (const frame of page.frames()) {
      const hasForm = await frame.$("form, fieldset, [class*='application']").catch(() => null);
      if (hasForm) {
        target = frame;
        break;
      }
    }

    log.info(`\n  ╔══════════════════════════════════════╗`);
    log.info(`  ║   APPLICATION STEP ${String(step).padStart(2)}               ║`);
    log.info(`  ╚══════════════════════════════════════╝`);

    const questions = await scrapeFormQuestions(target);

    const bodyText = await target.evaluate(() => document.body.innerText).catch(() => "");
    const bodyLower = bodyText.toLowerCase();

    const isQuestionnairePage = bodyLower.includes("key qualifications")
      || bodyLower.includes("answer these questions")
      || bodyLower.includes("qualifications")
      || bodyLower.includes("do you have experience");

    const isResumePage = !isQuestionnairePage
      && (bodyLower.includes("select a resume") || bodyLower.includes("add a resume") || bodyLower.includes("upload a resume") || bodyLower.includes("your resume"))
      && !bodyLower.includes("submit");

    // Take the resume-page path whenever we detect resume-page text — even if
    // form fields ("questions") are also present. Otherwise the bot drops into
    // the generic per-question prompt loop and surfaces a "YOUR ANSWER" custom
    // text box on top of the resume confirmation, which the user doesn't want.
    if (isResumePage) {
      log.info(`  Resume/selection page detected (${questions.length} field${questions.length === 1 ? "" : "s"} ignored — using resume handler)...`);

      await page.bringToFront().catch(() => {});

      let resumeClicked = false;
      for (const t of [target, ...page.frames()]) {
        try {
          const resumeCard = t.locator('div[data-testid="resume-selection-file-resume-radio-card"]');
          const count = await resumeCard.count();
          if (count > 0) {
            const isChecked = await resumeCard.getAttribute("data-checked").catch(() => null);
            if (isChecked === "true") {
              log.info("  Resume card already checked — skipping click.");
            } else {
              await resumeCard.click({ force: true });
              log.info("  Clicked resume radio card (force).");
            }
            resumeClicked = true;
            break;
          }
        } catch { /* try next frame */ }
      }
      if (!resumeClicked) {
        log.info("  Resume card not found — checking for upload input.");
        // Fallback: if the page exposes a file input and we have a resume
        // path configured, upload the PDF directly so the user doesn't have
        // to do it manually.
        if (config.resumePath) {
          for (const t of [target, ...page.frames()]) {
            try {
              const fileInput = t.locator('input[type="file"]').first();
              const count = await fileInput.count();
              if (count > 0) {
                await fileInput.setInputFiles(config.resumePath);
                log.info(`  Uploaded resume from: ${config.resumePath}`);
                resumeClicked = true;
                await page.waitForTimeout(2500);
                break;
              }
            } catch { /* try next frame */ }
          }
        }
        if (!resumeClicked) {
          log.info("  No upload input found either — may already be selected.");
        }
      }
      await page.waitForTimeout(500);

      let clicked = false;
      for (const t of [target, ...page.frames()]) {
        try {
          await t.click('button[data-testid="continue-button"]', { timeout: 5000 });
          clicked = true;
          log.info("  Clicked Continue (data-testid).");
          break;
        } catch { /* try next context */ }
      }

      if (!clicked) {
        for (const t of [target, ...page.frames()]) {
          clicked = await t.evaluate(() => {
            let btn = document.querySelector('div#mosaic-resumeSelectionModule button');
            if (!btn) btn = document.querySelector('[aria-label*="Continue"], [aria-label*="continue"]');
            if (!btn) {
              btn = Array.from(document.querySelectorAll("button, [role='button']"))
                .find((b) => /continue|next/i.test(b.innerText));
            }
            if (btn) { btn.scrollIntoView(); btn.click(); return true; }
            return false;
          }).catch(() => false);
          if (clicked) {
            log.info("  Clicked Continue (JS fallback).");
            break;
          }
        }
      }

      if (clicked) {
        await page.waitForTimeout(2000);
        continue;
      } else {
        log.warn("  Could not find Continue button. Handle manually.");
        await ask("  Press Continue after you've clicked Continue in the browser...");
        // Reset URL tracking so the loop-breaker doesn't fire a duplicate
        // "Press Continue after manually advancing..." right after this one.
        lastUrl = page.url();
        sameUrlCount = 0;
        continue;
      }
    }

    if (questions.length === 0) {
      log.info("  No questions found on this page.");
    } else {
      log.info(`  Found ${questions.length} question(s):\n`);
    }

    const filledIds = new Set();
    const filledTexts = new Set();

    const handleField = async (field) => {
      if ((field.inputId && filledIds.has(field.inputId)) || (field.inputName && filledIds.has(field.inputName)) || filledTexts.has(field.text)) {
        log.info(`  (Skipping already-answered field: "${field.text}")`);
        return;
      }

      log.info(`  ────────────────────────────────────`);
      log.info(`  QUESTION FOUND: ${field.text}`);
      log.info(`  TYPE: ${field.type}`);

      if (field.options.length > 0) {
        log.info(`  OPTIONS:`);
        field.options.forEach((opt, i) => {
          log.info(`    ${i + 1}) ${opt.label}`);
        });
      }

      const autoAnswer = getAutoFillAnswer(field.text);
      if (autoAnswer === "__SKIP__") {
        log.info(`    -> Auto-skipped (Address field).`);
        return;
      }
      if (autoAnswer) {
        let displayAnswer = autoAnswer;
        if (autoAnswer.startsWith("__RADIO:")) displayAnswer = `Auto-select: ${autoAnswer.slice(8).split(",")[0]}`;
        log.info(`    -> Auto-filling: "${displayAnswer}"`);
        await fillFormField(target, field, autoAnswer, page, log);
        if (field.inputId) filledIds.add(field.inputId);
        if (field.inputName) filledIds.add(field.inputName);
        filledTexts.add(field.text);
        await page.waitForTimeout(500);
        return;
      }

      let suggestion = null;
      if (["text", "textarea", "number", "tel", "email", "url"].includes(field.type)) {
        suggestion = suggestFromResume(field.text);
        if (suggestion) {
          log.info(`  SUGGESTED ANSWER: "${suggestion}"`);
          log.info(`  (Press Enter to accept, or type your own)`);
        }
      }

      const promptMsg = field.options.length > 0
        ? "  YOUR ANSWER (# for option, or 'skip'): "
        : suggestion
          ? "  YOUR ANSWER (Enter=accept suggestion, or 'skip'): "
          : "  YOUR ANSWER (type text, or 'skip'): ";
      const userAnswer = await ask(promptMsg, { field, suggestion });

      if (userAnswer === "" && suggestion) {
        log.info(`    -> Accepted suggestion: "${suggestion}"`);
        await fillFormField(target, field, suggestion, page, log);
        if (field.inputId) filledIds.add(field.inputId);
        if (field.inputName) filledIds.add(field.inputName);
        filledTexts.add(field.text);
        await page.waitForTimeout(500);
        return;
      }

      if (userAnswer.toLowerCase() === "skip" || userAnswer === "") {
        log.info("    -> Skipped.");
        filledTexts.add(field.text);
        return;
      }

      await fillFormField(target, field, userAnswer, page, log);
      if (field.inputId) filledIds.add(field.inputId);
      if (field.inputName) filledIds.add(field.inputName);
      filledTexts.add(field.text);
      await page.waitForTimeout(500);
    };

    for (const field of questions) {
      await handleField(field);
    }

    const newQuestions = await scrapeFormQuestions(target);
    const freshFields = newQuestions.filter((q) => {
      if (q.inputId && filledIds.has(q.inputId)) return false;
      if (q.inputName && filledIds.has(q.inputName)) return false;
      if (filledTexts.has(q.text)) return false;
      return true;
    });
    if (freshFields.length > 0) {
      log.info(`\n  ${freshFields.length} new question(s) appeared:\n`);
      for (const field of freshFields) {
        await handleField(field);
      }
    }

    await page.waitForSelector(".ia-BasePage-component", { state: "visible", timeout: 10000 }).catch(() => {});

    const reviewCheckText = await target.evaluate(() => document.body.innerText).catch(() => "");
    if (reviewCheckText.includes("Preparing review") || reviewCheckText.includes("Review your application") || reviewCheckText.includes("Please review your application")) {
      // Poll for the submit button instead of a blanket 10s sleep — usually
      // attaches in <1s. Cap at 8s for slow connections.
      const reviewSelectors = [
        'button:has-text("Submit your application")',
        'button:has-text("Submit application")',
        'button:has-text("Submit")',
        'button[data-testid="continue-button"]',
      ];
      const start = Date.now();
      let attached = false;
      for (const sel of reviewSelectors) {
        try {
          await target.locator(sel).first().waitFor({ state: "attached", timeout: 8000 });
          attached = true;
          break;
        } catch { /* try next selector */ }
      }
      const ms = Date.now() - start;
      log.info(`  Review/loading page — submit button ${attached ? "attached" : "did NOT attach"} after ${ms}ms.`);
    }

    for (const t of [target, ...page.frames()]) {
      await t.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    }
    await page.waitForTimeout(500);

    let submitBtn = null;
    const submitSelectors = [
      'button[data-testid="continue-button"]',
      'button:has-text("Submit your application")',
      'button:has-text("Submit application")',
      'button:has-text("Submit")',
      'button:has-text("Review your application")',
      'button:has-text("Review application")',
      'button:has-text("Review and submit")',
      'button:has-text("Review details")',
      'button:has-text("Save and continue")',
      'button:has-text("Save and submit")',
      'button.ia-continueButton',
    ];
    for (const sel of submitSelectors) {
      submitBtn = await target.$(sel).catch(() => null);
      if (submitBtn) break;
    }
    if (!submitBtn) {
      for (const f of page.frames()) {
        for (const sel of submitSelectors) {
          submitBtn = await f.$(sel).catch(() => null);
          if (submitBtn) { target = f; break; }
        }
        if (submitBtn) break;
      }
    }

    if (submitBtn) {
      const btnText = await submitBtn.innerText().catch(() => "Submit");
      const confirm = await askLower(`\n  Ready to click "${btnText.trim()}"? (y/n): `);
      if (confirm === "y") {
        const isSubmitButton = /submit your application/i.test(btnText);

        await target.click('button[data-testid="continue-button"]', { force: true }).catch(async () => {
          await submitBtn.click({ force: true });
        });
        log.info("  Submit button clicked (force: true).");

        if (isSubmitButton) {
          await page.waitForTimeout(3000);
          const successConfirm = await askLower("\n  Did the success screen load? (y/n): ");
          if (successConfirm === "y") {
            log.info("  ✓ Application submitted — confirmed by user!");
            return "verified";
          } else {
            log.warn("  ⚠ SUBMISSION NOT CONFIRMED — investigate manually in the browser.");
            await ask("  Press Continue after investigating...");
            const retryConfirm = await askLower("  Did the application actually submit? (y/n): ");
            if (retryConfirm === "y") {
              return "verified";
            }
            return false;
          }
        } else {
          let verified = false;
          try {
            await page.waitForSelector("text=Your application has been submitted", { timeout: 20000 }).catch(() => null);
            const bodyText2 = (await page.evaluate(() => document.body.innerText).catch(() => "")).toLowerCase();
            if (bodyText2.includes("your application has been submitted") || bodyText2.includes("your application is on its way")) {
              verified = true;
            }
          } catch { /* timeout */ }

          if (!verified) {
            for (const f of page.frames()) {
              const frameText = (await f.evaluate(() => document.body.innerText).catch(() => "")).toLowerCase();
              if (frameText.includes("your application has been submitted") || frameText.includes("your application is on its way")) {
                verified = true;
                break;
              }
            }
          }

          if (verified) {
            log.info("  ✓ Application submitted and VERIFIED!");
            return "verified";
          } else {
            log.info("  Clicked intermediate button — continuing to next step...");
            await page.waitForTimeout(2000);
            continue;
          }
        }
      } else {
        log.info("  Submit skipped. Handle manually if needed.");
        return false;
      }
    }

    // Brief settle wait — was 1000ms + 500ms = 1.5s, now ~300ms total. The
    // qualifier-questions check still has its own 3s timeout below.
    await page.waitForTimeout(300);

    for (const t of [target, ...page.frames()]) {
      await t.waitForSelector('#mosaic-qualifier-questions-module, [id*="qualification-questions"]', { state: "visible", timeout: 1500 }).catch(() => {});
    }

    let continueBtn = null;
    for (const t of [target, ...page.frames()]) {
      continueBtn = await t.$('button[data-testid="continue-button"]').catch(() => null);
      if (continueBtn) { target = t; break; }
    }
    if (!continueBtn) {
      for (const contSel of [
        'button:has-text("Continue")',
        'button:has-text("Save and continue")',
        'button:has-text("Review your application")',
        'button:has-text("Review application")',
        'button:has-text("Review and submit")',
        'button:has-text("Review details")',
        'button:has-text("Next")',
        'button:has-text("Proceed")',
        'button:has-text("Apply")',
        'button[type="button"]:has-text("Continue")',
      ]) {
        continueBtn = await target.$(contSel).catch(() => null);
        if (continueBtn) break;
      }
    }
    if (continueBtn) {
      const btnText = await continueBtn.innerText().catch(() => "Continue");
      log.info(`  Clicking "${btnText.trim()}" to go to next page...`);
      await continueBtn.click({ force: true });
      // Wait for the navigation/transition to settle — often <500ms,
      // capped at 1.5s instead of a flat 2s sleep.
      await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
      continue;
    }

    const doneCheckText = (await target.evaluate(() => document.body.innerText).catch(() => "")).toLowerCase();
    if (doneCheckText.includes("your application has been submitted")) {
      log.info("  Application submitted and VERIFIED!");
      return "verified";
    }

    // Last-resort fallback: scan every visible button across all frames for
    // any with positive "advance" text we haven't explicitly listed
    // (e.g. "Review your application" variants on review-application pages).
    const fallback = await findAdvanceButton(page);
    if (fallback) {
      log.info(`  Fallback advance button found: "${fallback.text.trim()}" — clicking.`);
      await fallback.handle.click({ force: true }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
      continue;
    }

    log.info("  No Continue/Submit button found.");
    const manual = await askLower("  Want to handle this page manually and retry? (y/n): ");
    if (manual === "y") {
      await ask("  Press Continue after you've handled it in the browser...");
      continue;
    }
    return false;
  }

  log.info("  Reached max application pages — stopping.");
  return false;
}

// ─── Notion logging ─────────────────────────────────────────────────────────────

async function logToNotion(notion, databaseId, job, notesOverride) {
  await notion.pages.create({
    parent: { database_id: databaseId },
    properties: {
      "Employer Name": { title: [{ text: { content: job.company } }] },
      "Contact Info": { rich_text: [{ text: { content: job.link } }] },
      "Contact Method": { select: { name: "Online" } },
      "Date of Activity": { date: { start: getTodayDate() } },
      "Job Title / Position": { rich_text: [{ text: { content: job.title } }] },
      "Notes / Evidence": { rich_text: [{ text: { content: notesOverride || job.snippet } }] },
      "Status / Result": { select: { name: "Applied" } },
    },
  });
}

// ─── Human emulation ────────────────────────────────────────────────────────────

async function humanEmulation(page) {
  const vw = 1280;
  const vh = 720;
  for (let i = 0; i < 3; i++) {
    const x = Math.floor(Math.random() * vw * 0.6) + vw * 0.2;
    const y = Math.floor(Math.random() * vh * 0.6) + vh * 0.2;
    await page.mouse.move(x, y, { steps: 10 + Math.floor(Math.random() * 15) });
    await page.waitForTimeout(300 + Math.floor(Math.random() * 500));
  }
  const scrollY = 200 + Math.floor(Math.random() * 400);
  await page.mouse.wheel(0, scrollY);
  await page.waitForTimeout(500 + Math.floor(Math.random() * 700));
  await page.mouse.wheel(0, -scrollY);
  await page.waitForTimeout(300 + Math.floor(Math.random() * 400));
}

async function findApplyButton(page) {
  const selectors = [
    'button[id*="indeedApplyButton"]',
    'button[class*="apply"]',
    'a[class*="apply"]',
    'button:has-text("Apply now")',
    'button:has-text("Apply")',
    'a:has-text("Apply now")',
    'a:has-text("Continue")',
    'button:has-text("Continue")',
  ];

  for (const sel of selectors) {
    const btn = await page.$(sel);
    if (btn) return { btn, frame: null };
  }

  for (const frame of page.frames()) {
    for (const sel of selectors) {
      try {
        const btn = await frame.$(sel);
        if (btn) return { btn, frame };
      } catch {
        // frame may have detached
      }
    }
  }

  return { btn: null, frame: null };
}

async function isCloudflareChallenge(page) {
  return page.evaluate(() => {
    if (document.querySelector("#challenge-running")) return true;
    if (document.querySelector("#challenge-stage")) return true;
    if (document.querySelector("#cf-vj-container")) return true;
    if (document.querySelector("#cf-challenge-running")) return true;
    if (document.querySelector(".cf-challenge")) return true;
    const iframes = document.querySelectorAll("iframe");
    for (const f of iframes) {
      if (f.src && f.src.includes("challenges.cloudflare.com")) return true;
    }
    return false;
  }).catch(() => false);
}

function makeCheckForCaptcha(config, log, ask) {
  return async function checkForCaptcha(page) {
    await page.waitForTimeout(2000);

    const blocked = await isCloudflareChallenge(page);
    if (!blocked) return false;

    log.warn("\n!!! CAPTCHA DETECTED !!!");

    if (config.twoCaptchaApiKey) {
      log.info("  Attempting 2Captcha auto-solve...");
      const solved = await solveTurnstileVia2Captcha(page, config.twoCaptchaApiKey, log);
      if (solved) {
        await page.waitForTimeout(3000);
        if (!(await isCloudflareChallenge(page))) {
          log.info("  ✓ Captcha auto-solved.");
          return true;
        }
      }
    }

    log.warn("  Solve the captcha in the browser. The script is paused.");

    let cleared = false;
    while (!cleared) {
      await ask("Press Continue AFTER solving the captcha...", { kind: "captcha" });
      await page.waitForTimeout(2000);
      if (await isCloudflareChallenge(page)) {
        log.warn("Captcha STILL detected — solve it fully, then press Continue again.");
      } else {
        cleared = true;
      }
    }

    log.info("Captcha cleared — resuming.\n");
    return true;
  };
}

// ─── Public entry point ─────────────────────────────────────────────────────────
// runScout({ config, onPrompt, onLog }) is the single function the Electron main
// process (or the CLI shim) invokes. It contains the original IIFE body.

async function runScout(opts = {}) {
  const config = { ...DEFAULT_CONFIG, ...(opts.config || {}) };
  const log = makeLogger(opts.onLog);
  const onStatus = opts.onStatus || (() => {});

  // onPrompt receives (question, meta). The renderer can use meta to show a
  // richer UI (e.g. radio options) but plain text input is always acceptable.
  const onPrompt = opts.onPrompt || (() => Promise.resolve(""));
  const ask = (q, meta) => Promise.resolve(onPrompt(q, meta)).then((a) => (a == null ? "" : String(a).trim()));
  const askLower = (q, meta) => ask(q, meta).then((a) => a.toLowerCase());

  const userDataDir = config.userDataDir || path.join(process.cwd(), "automation-profile");

  // Resume context — used for smart text-field suggestions.
  let resumeContext = "";
  const resumePath = config.resumePath;
  if (resumePath) {
    try {
      const resumeBuffer = fs.readFileSync(resumePath);
      const pdfData = await pdf(resumeBuffer);
      resumeContext = pdfData.text;
      log.info(`Resume loaded (${resumeContext.length} chars).`);
    } catch (err) {
      log.error(`Could not load resume: ${err.message}`);
    }
  } else {
    log.warn("No resume path configured — skipping resume context.");
  }

  const getAutoFillAnswer = makeAutoFillAnswer(config);
  const suggestFromResume = makeSuggestFromResume(() => resumeContext);
  const checkForCaptcha = makeCheckForCaptcha(config, log, ask);

  // Notion client — gated on BOTH key and database id coming from the UI.
  // No process.env fallback: the dynamic handshake means logging is skipped
  // entirely until the user pastes both values into the Integrations panel.
  const notionKey = config.notionKey || null;
  const notionDatabaseId = config.notionDatabaseId || null;
  const notion = (notionKey && notionDatabaseId) ? new Client({ auth: notionKey }) : null;
  if (!notion) {
    log.info("Notion logging disabled (paste API key + Database ID in Integrations to enable).");
  }

  // Profile size guard — original behavior preserved.
  const sizeMB = getFolderSizeMB(userDataDir) / (1024 * 1024);
  log.info(`automation-profile size: ${sizeMB.toFixed(1)} MB`);
  if (sizeMB > 500) {
    log.info("Over 500 MB — clearing cache and cookies...");
    clearCacheAndCookies(userDataDir);
    log.info("Cache and cookies cleared.");
  }

  onStatus("launching-browser");
  const launchArgs = [
    "--profile-directory=Default",
    "--disable-blink-features=AutomationControlled",
    // Disable Chrome's built-in form autofill so saved values from past runs
    // (e.g. an old ZIP) don't pre-fill fields the bot doesn't reach.
    "--disable-features=AutofillEnableAccountWalletStorage,AutofillServerCommunication",
    "--disable-autofill-keyboard-accessory-view",
  ];
  // If main.js told us where to put the browser window, pass through to
  // Chromium so the user gets a side-by-side layout.
  if (config.browserWindow) {
    const w = config.browserWindow;
    launchArgs.push(`--window-position=${w.x},${w.y}`);
    launchArgs.push(`--window-size=${w.width},${w.height}`);
  }
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: "chrome",
    args: launchArgs,
  });

  const page = context.pages()[0] || (await context.newPage());

  log.info("Navigating to Indeed...");
  onStatus("navigating");
  await page.goto("https://www.indeed.com", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);

  await humanEmulation(page);
  await checkForCaptcha(page);

  const loginMode = await askLower("Do you need to log in or solve a captcha? (y/n): ", { kind: "captcha" });
  if (loginMode === "y") {
    log.info("Browser is open — log in or solve the captcha now.");
    await ask("Press Continue when you're ready to proceed...", { kind: "captcha" });
    await checkForCaptcha(page);
  }

  const query = config.searchQuery;
  // Omit the &l= param entirely when nationwide. An empty `&l=` triggers
  // Indeed's "specify location" disambiguation page and the bot then sees
  // zero job beacons and bails out.
  const loc = (config.searchLocation || "").trim();
  const url = loc
    ? `https://www.indeed.com/jobs?q=${encodeURIComponent(query)}&l=${encodeURIComponent(loc)}`
    : `https://www.indeed.com/jobs?q=${encodeURIComponent(query)}`;

  log.info(`Navigating to Indeed search (${config.searchLocation ? config.searchLocation : "nationwide"} — ${query})...`);
  onStatus("searching");
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);

  // URL-based `&l=` is unreliable: Indeed sometimes drops it, and Chrome
  // autofill can stomp the field. Always reconcile the visible location box
  // with `searchLocation` after the page loads.
  try {
    const locInput = page.locator('input[name="l"]').first();
    if (await locInput.count() > 0) {
      await locInput.click();
      await page.keyboard.press("Control+A");
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(200);
      if (loc) {
        await locInput.type(loc, { delay: 30 });
        await page.waitForTimeout(300);
        await page.keyboard.press("Enter");
        await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(800);
      }
    }
  } catch { /* location field may not exist */ }

  await humanEmulation(page);
  await checkForCaptcha(page);

  const currentUrl = page.url();
  if (!currentUrl.includes("indeed.com/jobs") && !currentUrl.includes("indeed.com/q-")) {
    log.warn("Not on an Indeed search results page.");
    log.info(`Current URL: ${currentUrl}`);
    log.info("You may need to log in or solve a captcha first.");
    await ask("Fix the issue in the browser, then press Continue to retry...");
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await checkForCaptcha(page);
  }

  let jobs = [];
  try {
    await page.waitForSelector('[class*="job_seen_beacon"]', { timeout: 15000 });

    jobs = await page.$$eval('[class*="job_seen_beacon"]', (cards) =>
      cards.map((card) => {
        const title =
          card.querySelector('[class*="jobTitle"] a, [class*="jobTitle"] span')?.innerText?.trim() || "N/A";
        const company =
          card.querySelector('[data-testid="company-name"], [class*="company"]')?.innerText?.trim() || "N/A";
        const location =
          card.querySelector('[data-testid="text-location"], [class*="companyLocation"]')?.innerText?.trim() || "N/A";
        const snippet =
          card.querySelector('[class*="snippet"], .job-snippet')?.innerText?.trim() || "N/A";
        const linkEl = card.querySelector('[class*="jobTitle"] a');
        const link = linkEl ? `https://www.indeed.com${linkEl.getAttribute("href")}` : "N/A";
        const cardText = card.innerText.toLowerCase();
        const isIndeedApply =
          cardText.includes("easily apply") || cardText.includes("indeed apply");
        return { title, company, location, snippet, link, isIndeedApply };
      })
    );
  } catch (err) {
    log.info("No roles found right now.");
    await context.close();
    return { logged: 0, status: "no-results" };
  }

  if (jobs.length === 0) {
    log.info("No roles found right now.");
    await context.close();
    return { logged: 0, status: "no-results" };
  }

  log.info(`Found ${jobs.length} listings. Filtering...\n`);

  const exclusionRegex = new RegExp(config.exclusionTitleRegex, "i");
  const filtered = jobs.filter((job) => {
    if (!job.isIndeedApply) return false;
    if (exclusionRegex.test(job.title)) return false;
    return true;
  });

  const skipped = jobs.length - filtered.length;
  log.info(`${filtered.length} Indeed Apply listings found (${skipped} external/excluded skipped).\n`);

  if (filtered.length === 0) {
    log.info("No roles found right now.");
    await context.close();
    return { logged: 0, status: "no-eligible" };
  }

  let logged = 0;
  const ctx = { log, ask, askLower, getAutoFillAnswer, suggestFromResume, checkForCaptcha, config };

  for (let i = 0; i < filtered.length && logged < config.maxApplications; i++) {
    const job = filtered[i];

    log.info(`\n--- Listing ${i + 1} of ${filtered.length} ---`);
    log.info(`  Title:    ${job.title}`);
    log.info(`  Company:  ${job.company}`);
    if (job.location && job.location !== "N/A") log.info(`  Location: ${job.location}`);
    if (job.link) log.info(`  Link:     ${job.link}`);
    log.info(`  Snippet:  ${job.snippet}`);

    const answer = await askLower("\nShould I apply and log this? (y/n): ", { kind: "job-decision", job });

    // Renderer's "Exit Run" button submits __EXIT__ — break the loop and end
    // the run cleanly. The browser stays open so the user can continue
    // manually if they want.
    if (answer === "__exit__") {
      log.warn("Exit requested by user — stopping run. Browser stays open.");
      break;
    }

    if (answer === "y") {
      let notesOverride = null;

      try {
        await checkForCaptcha(page);

        await page.goto(job.link, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(5000);
        await checkForCaptcha(page);

        const pageText = await page.evaluate(() => document.body.innerText).catch(() => "");
        if (pageText.toLowerCase().includes("apply on company site")) {
          log.info("Skipping external redirect...");
          try {
            await page.goto(url, { waitUntil: "domcontentloaded" });
            await page.waitForTimeout(2000);
            await checkForCaptcha(page);
          } catch {
            await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
            await page.waitForTimeout(2000);
          }
          continue;
        }

        let { btn } = await findApplyButton(page);

        if (!btn) {
          log.info("No apply button yet — waiting up to 10s for late load...");
          await page.waitForTimeout(5000);
          ({ btn } = await findApplyButton(page));
        }

        if (btn) {
          await checkForCaptcha(page);

          const newPagePromise = context.waitForEvent("page", { timeout: 5000 }).catch(() => null);
          await btn.click();
          log.info("Apply button clicked.");

          const newPage = await newPagePromise;
          if (newPage) {
            await newPage.waitForLoadState("domcontentloaded").catch(() => {});
            const newUrl = newPage.url();
            if (!newUrl.includes("indeed.com")) {
              log.info("Skipping external redirect...");
              await newPage.close().catch(() => {});
              try {
                await page.goto(url, { waitUntil: "domcontentloaded" });
                await page.waitForTimeout(2000);
                await checkForCaptcha(page);
              } catch {
                await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
                await page.waitForTimeout(2000);
              }
              continue;
            }
            log.info(`Redirected to: ${newUrl}`);
            job.link = newUrl;
            await newPage.close().catch(() => {});
          } else {
            await page.waitForTimeout(2000);
          }

          log.info("\n  Starting form-fill...");
          const submitted = await fillApplicationPages(page, context, ctx);
          if (submitted === "verified") {
            notesOverride = "Applied via Electron-driven form fill";
          } else {
            log.warn("  FAILED TO VERIFY SUBMISSION - NOT LOGGING TO NOTION");
            notesOverride = "__SKIP_NOTION__";
          }

        } else {
          const wasCaptcha = await checkForCaptcha(page);
          if (wasCaptcha) {
            ({ btn } = await findApplyButton(page));
            if (btn) {
              await checkForCaptcha(page);
              const newPagePromise = context.waitForEvent("page", { timeout: 5000 }).catch(() => null);
              await btn.click();
              log.info("Apply button clicked (after captcha solve).");

              const newPage = await newPagePromise;
              if (newPage) {
                await newPage.waitForLoadState("domcontentloaded").catch(() => {});
                const newUrl = newPage.url();
                if (!newUrl.includes("indeed.com")) {
                  log.info("Skipping external redirect...");
                  await newPage.close().catch(() => {});
                  try {
                    await page.goto(url, { waitUntil: "domcontentloaded" });
                    await page.waitForTimeout(2000);
                    await checkForCaptcha(page);
                  } catch {
                    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
                    await page.waitForTimeout(2000);
                  }
                  continue;
                }
                log.info(`Redirected to: ${newUrl}`);
                job.link = newUrl;
                await newPage.close().catch(() => {});
              } else {
                await page.waitForTimeout(2000);
              }

              log.info("\n  Starting form-fill...");
              const submitted = await fillApplicationPages(page, context, ctx);
              if (submitted === "verified") {
                notesOverride = "Applied via Electron-driven form fill";
              } else {
                log.warn("  FAILED TO VERIFY SUBMISSION - NOT LOGGING TO NOTION");
                notesOverride = "__SKIP_NOTION__";
              }
            } else {
              log.warn("Still no apply button after captcha — NOT LOGGING TO NOTION");
              notesOverride = "__SKIP_NOTION__";
            }
          } else {
            log.warn("No apply button found after 10s — NOT LOGGING TO NOTION");
            notesOverride = "__SKIP_NOTION__";
          }
        }
      } catch (navErr) {
        log.error("Could not navigate/apply: " + navErr.message);
        notesOverride = "__SKIP_NOTION__";
      }

      if (notesOverride === "__SKIP_NOTION__") {
        log.info("Skipping Notion log — submission was not verified.");
      } else if (!notion || !notionDatabaseId) {
        log.warn("Notion creds missing — skipping log.");
      } else {
        try {
          await logToNotion(notion, notionDatabaseId, job, notesOverride);
          logged++;
          log.info(`Logged to Notion! (${logged}/${config.maxApplications})`);
        } catch (err) {
          log.error("Failed to log to Notion: " + err.message);
        }
      }

      try {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(2000);
        await checkForCaptcha(page);
      } catch {
        log.info("Trouble returning to results — retrying...");
        try {
          await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});
          await page.waitForTimeout(2000);
        } catch {
          // page may have closed
        }
      }
    } else {
      log.info("Skipped — moving to next listing.");
    }
  }

  if (logged < 1) {
    log.info(`\nNo jobs logged — ran out of listings on this page.`);
  } else {
    log.info("\nJob logged successfully!");
    await new Promise((r) => setTimeout(r, 3000));
  }

  onStatus("closing");
  await context.close();
  return { logged, status: "done" };
}

module.exports = {
  runScout,
  DEFAULT_CONFIG,
};
