// Phase B final verification - runs the REAL production engine.
//
// This calls runAutomation(), the same entry point the server calls for a
// customer, with two verification-only switches:
//   cfg.dryRun   - fill and drive every application exactly as normal, but stop
//                  at the submit screen and save the draft instead of sending
//   cfg.diagnose - awaited wherever the engine concludes it cannot advance, so
//                  we can record WHICH control blocked it
// Neither changes how the engine fills a form. Sources are Indeed and
// SimplyHired only; anything that leaves those surfaces the engine already
// reports as not_easy_apply and is counted as SKIPPED / COMPANY_SITE.
//
// Resumable: results accumulate in screenshots/phaseb-final-state.json, because
// SimplyHired throttles its Quick Apply handoff after a couple of applications
// per browser session. phaseb_final_runner.mjs restarts this until the target
// is met.
import fs from "fs";
import path from "path";
import { config } from "dotenv";
import { runAutomation } from "./automation.js";

config();

const TARGET      = Number(process.env.PHASEB_TARGET || 30);
const PER_SESSION = Number(process.env.PHASEB_PER_SESSION || 4);
const STATE_FILE  = "screenshots/phaseb-final-state.json";
const RESUME      = process.env.PHASEB_RESUME || "";
const LOCATION    = process.env.PHASEB_LOCATION || "Austin, TX";
// Ordinary Easy Apply / Quick Apply roles. Phase B verifies the GENERAL engine,
// so the sample is deliberately the kind of application most customers submit.
// Specialised roles - medical, licensed trades, CDL, security, clearance,
// aviation, legal - carry employer-specific compliance questionnaires that say
// nothing about whether the engine works, and one of them can absorb a whole
// session. Blockers unique to such a role are recorded as EMPLOYER_SPECIFIC
// rather than treated as engine defects.
const SEARCHES    = (process.env.PHASEB_SEARCHES ||
  "warehouse associate|store associate|retail associate|customer service representative|" +
  "administrative assistant|office assistant|data entry|general labor|delivery driver|" +
  "inventory associate|receptionist|stocker|packer|cashier"
).split("|");

// Questions that only exist because of a specialised role. Seen once, these are
// employer-specific; seen repeatedly across ordinary jobs they would be a real
// gap worth engineering for.
const EMPLOYER_SPECIFIC_RE = /\b(cdl|commercial driver|dot (physical|medical)|hazmat|tanker endorsement|forklift certification number|nursing licen|rn licen|lpn licen|npi\b|dea number|medical licen|board certif|security clearance|top secret|polygraph|peace officer|guard card|faa\b|part 121|a&p licen|bar (number|admission)|attorney licen|notary commission)\b/i;

const log = (...a) => console.log(...a);

// ---------------------------------------------------------------- state ------
const EMPTY = { jobsSeen: 0, results: [], blocked: [], searchIdx: 0, submitted: 0 };
function loadState() {
  try { return { ...EMPTY, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }; } catch { return { ...EMPTY }; }
}
function saveState(s) {
  fs.mkdirSync("screenshots", { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// ------------------------------------------------------------- diagnosis -----
// Runs inside the page at the moment the engine gives up, and returns enough to
// name the blocking control family without guessing.
const DIAGNOSE = `(() => {
  const hid = el => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || n.hasAttribute('hidden')) return true;
    } return false; };
  const out = { url: location.href, errors: [], groups: [], unanswered: [], buttons: [] };

  for (const el of document.querySelectorAll('[role="alert"],[id*="error-text"],[data-testid*="error"],[class*="error"]')) {
    if (hid(el)) continue;
    const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
    if (t && t.length < 160 && !out.errors.includes(t)) out.errors.push(t);
  }

  out.buttons = [...document.querySelectorAll('button,[role=button],input[type=submit]')]
    .filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 || r.height > 0; })
    .map(b => ((b.innerText || b.value || '').replace(/\\s+/g, ' ').trim() + (b.disabled ? ' [disabled]' : '')))
    .filter(Boolean).slice(0, 12);

  for (const f of document.querySelectorAll('fieldset[data-testid],[data-testid*="question"]')) {
    if (hid(f)) continue;
    const legend = f.querySelector('legend');
    const inputs = [...f.querySelectorAll('input,select,textarea')].filter(e => e.type !== 'hidden');
    if (!inputs.length) continue;
    const answered = inputs.some(e => (e.type === 'radio' || e.type === 'checkbox') ? e.checked : String(e.value || '').trim());
    out.groups.push({
      testid: f.getAttribute('data-testid') || '',
      legendId: legend ? (legend.getAttribute('id') || '') : '',
      question: ((legend && legend.innerText) || f.innerText || '').replace(/\\s+/g, ' ').slice(0, 200),
      required: /\\*\\s*required/i.test(f.innerText || '') || f.getAttribute('aria-required') === 'true'
                || (legend && legend.getAttribute('aria-required') === 'true'),
      answered, html: f.outerHTML.slice(0, 500)
    });
  }

  const seen = new Set();
  for (const el of document.querySelectorAll('input,select,textarea')) {
    if (el.type === 'hidden') continue;
    const key = (el.type === 'radio' || el.type === 'checkbox')
      ? el.type + ':' + (el.getAttribute('name') || el.id || '') : (el.id || el.getAttribute('name') || '');
    if (seen.has(key)) continue;
    seen.add(key);
    const answered = el.type === 'radio'
      ? [...document.querySelectorAll('input[type=radio][name="' + CSS.escape(el.getAttribute('name') || '') + '"]')].some(r => r.checked)
      : (el.type === 'checkbox' ? el.checked : !!String(el.value || '').trim());
    if (answered) continue;
    const wrap = el.closest('fieldset,[data-testid],[role=group]');
    out.unanswered.push({
      key, tag: el.tagName, type: el.type || '', id: el.id || '',
      placeholder: el.getAttribute('placeholder') || '', role: el.getAttribute('role') || '',
      describedBy: el.getAttribute('aria-describedby') || '', hidden: hid(el),
      required: el.required || el.getAttribute('aria-required') === 'true',
      wrapTestId: wrap ? (wrap.getAttribute('data-testid') || '') : '',
      wrapLegendId: wrap ? ((wrap.querySelector('legend') || {}).id || '') : '',
      question: wrap ? (wrap.innerText || '').replace(/\\s+/g, ' ').slice(0, 200) : '',
      html: el.outerHTML.slice(0, 400)
    });
  }
  return out;
})()`;

function classify(d) {
  // The engine can bounce out of the apply flow entirely and end up on
  // indeed.com itself, where it then "fills" the site's own search box. That is
  // a navigation defect, not a blocking control, and classifying the search box
  // as a failed dropdown would be pure noise in the report.
  if (d.url && !/smartapply\.indeed\.com|indeedapply/.test(d.url)) return "LEFT_APPLY_FLOW";

  const vis = (d.unanswered || []).filter(u => !u.hidden);
  const openGroups = (d.groups || []).filter(g => !g.answered && g.required);

  const isMulti = u => /multi-select/i.test(u.wrapLegendId || "") || /multi-select/i.test(u.wrapTestId || "");
  const isDate = u => u.type === "date" || /date-question/i.test(u.id || "") || /date-question/i.test(u.describedBy || "")
                      || /^mm[\/\-]dd[\/\-]yyyy$/i.test((u.placeholder || "").trim()) || /date/i.test(u.wrapTestId || "");
  const isCombo = u => u.role === "combobox" || /react-select|MuiAutocomplete|ant-select|select2/i.test(u.html || "");

  // A question that only exists because of a specialised role. Recorded, not
  // engineered around, unless the pattern recurs across ordinary jobs.
  const allText = [...vis.map(u => u.question || ""), ...openGroups.map(g => g.question || "")].join(" ");
  if (EMPLOYER_SPECIFIC_RE.test(allText)) return "EMPLOYER_SPECIFIC";

  if (vis.some(isMulti) || openGroups.some(g => /multi-select/i.test(g.legendId) || /multi-select/i.test(g.testid))) return "MULTI_SELECT";
  if (vis.some(isDate) || openGroups.some(g => /date/i.test(g.testid) || /date/i.test(g.legendId))) return "DATE_PICKER";
  if (vis.some(isCombo)) return "SEARCHABLE_DROPDOWN";
  if ((d.unanswered || []).some(u => u.hidden && u.required)) return "HIDDEN_FIELD";
  // A file input the engine could not satisfy is a resume-upload block, not an
  // unknown control.
  if (vis.some(u => u.type === "file") || /resume|cv\b/i.test((d.url || "")) && vis.length) return "RESUME_UPLOAD";
  // A control that is neither a native field nor a recognised widget - a custom
  // component the engine has no handler for.
  if (vis.some(u => u.role && !/textbox|combobox|radio|checkbox/i.test(u.role))) return "CUSTOM_COMPONENT";
  if (vis.length) return "UNKNOWN_CONTROL";
  if ((d.errors || []).length) return "VALIDATION";
  return "UNKNOWN_ERROR";
}

const PHASE_FOR = {
  MULTI_SELECT: "Phase C (multi-select)",
  DATE_PICKER: "Phase D (calendar / date picker)",
  NO_APPLICATION_SURFACE: "the application never opened - Indeed side",
  LEFT_APPLICATION_FLOW: "the flow left Indeed - engine stopped correctly",
  CUSTOM_COMPONENT: "Phase C/D (custom component)",
  RESUME_UPLOAD: "resume upload - investigate",
  AI_UNABLE_TO_ANSWER: "saved for manual review (AI could not answer)",
  MANUAL_REVIEW_REQUIRED: "saved for manual review (engine refused to guess)",
  EMPLOYER_SPECIFIC: "employer-specific question for a specialised role - not an engine defect",
  SEARCHABLE_DROPDOWN: "Phase B REGRESSION - must be fixed",
  CONDITIONAL_REVEAL: "Phase B REGRESSION - must be fixed",
  HIDDEN_FIELD: "Phase B REGRESSION - must be fixed",
  VALIDATION: "Phase B REGRESSION - must be fixed",
  UNKNOWN_CONTROL: "unclassified - investigate before Phase C",
  UNKNOWN_ERROR: "unclassified - investigate before Phase C",
  LEFT_APPLY_FLOW: "pre-existing navigation defect, not a Phase B control failure"
};

// --------------------------------------------------------------- driver ------
(async () => {
  const state = loadState();
  const apiKey = process.env.OPENAI_API_KEY || process.env.OPENAI_KEY || "";

  let resumePath = RESUME;
  if (!resumePath) {
    try {
      const up = fs.readdirSync("uploads").filter(f => /\.pdf$/i.test(f))
        .map(f => ({ f, t: fs.statSync(path.join("uploads", f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      if (up.length) resumePath = path.join("uploads", up[0].f);
    } catch {}
  }
  if (!resumePath || !fs.existsSync(resumePath)) {
    log("FATAL: no resume PDF found. Set PHASEB_RESUME=<path to pdf> (runAutomation requires one).");
    process.exit(2);
  }

  const doneCount = () => state.results.filter(r => r.counted).length;
  if (doneCount() >= TARGET) { log("target already met"); process.exit(0); }

  const term = SEARCHES[state.searchIdx % SEARCHES.length];
  state.searchIdx++;
  saveState(state);

  const remaining = TARGET - doneCount();
  const maxJobs = Math.min(PER_SESSION, remaining);
  log("=== Phase B verification session | search '" + term + "' | " + doneCount() + "/" + TARGET +
      " done | asking for " + maxJobs + " ===");
  log("resume: " + resumePath + " | dryRun: ON (nothing will be submitted)");

  const captured = [];
  const logLines = [];
  const steps = [];          // one entry per form step: which surface was driven

  // "counted" = an application the engine actually drove on an Indeed surface.
  // Everything else is a skip and, per the brief, counts neither way.
  // Declared BEFORE runAutomation because cfg.onResult folds each result as it
  // completes, and a const declared later would be in the temporal dead zone.
  const SKIP_STATUS = {
    not_easy_apply: "COMPANY_SITE",
    no_apply_button: "EXPIRED_OR_THROTTLED",
    login_required: "LOGIN_REQUIRED",
    duplicate: "DUPLICATE",
    left_apply_flow: "COMPANY_SITE"
  };
  const seenResults = new Set();

  const cfg = {
    apiKey,
    maxJobs,
    sources: ["indeed", "simplyhired"],
    speed: "normal",
    dryRun: true,
    onStep: async (info) => {
      steps.push({ job: (info.job && info.job.url) || "", step: info.step,
                   url: String(info.url || ""), surface: info.surface, left: !!info.left });
    },
    // Persist each application the moment it finishes. A session killed
    // mid-run previously lost every result it had produced.
    onResult: async (r) => { try { foldResult(r); } catch (e) { log("  [fold] " + e.message); } },
    diagnose: async (wt, info) => {
      try {
        const d = await wt.evaluate(DIAGNOSE);
        captured.push({ where: info.where, job: info.job, diag: d });
        log("  [diagnose] captured " + info.where + " on " + (d.url || "").slice(0, 80));
      } catch (e) { captured.push({ where: info.where, job: info.job, diag: null, error: String(e && e.message).slice(0, 120) }); }
    }
  };

  const client = {
    name: "Stone Leiker",
    role: term,
    searchQuery: term,
    location: LOCATION,
    resumePath,
    resumeText: "",
    // The verification applicant's own stated answers. Self-identification is
    // read from here and nowhere else - the engine has no global default for a
    // protected characteristic, and only falls back to "prefer not to answer"
    // when a field is absent.
    profile: {
      name: "Stone Leiker", email: "stoneleiker25@gmail.com", phone: "5125550143",
      location: LOCATION, zip: "78701", sponsorship: "no", usCitizen: "yes",
      driversLicense: "yes", expectedSalary: "22",
      disability: "yes",        // stated: yes, I have a disability
      ethnicity: "",            // not stated -> prefer not to self-identify
      gender: "",               // not stated -> prefer not to self-identify
      veteran: ""               // not stated -> prefer not to self-identify
    }
  };

  let results = [];
  try {
    results = await runAutomation(client, cfg, m => logLines.push(String(m)));
  } catch (e) {
    log("runAutomation threw: " + (e && e.message));
  }

  // ---- fold results into the running totals --------------------------------
  // Runs the moment an application finishes (via cfg.onResult) and again over
  // the whole set at the end, deduplicated - so an interrupted session keeps
  // everything it already did.
  function foldResult(r) {
    const id = (r.url || "") + "|" + (r.timestamp || "");
    if (seenResults.has(id)) return;
    seenResults.add(id);
    const skipReason = SKIP_STATUS[r.status];
    const counted = !skipReason;
    const mySteps = steps.filter(x => x.job === r.url);
    const rec = { ...r, term, counted, skipReason: skipReason || null, when: Date.now(),
                  steps: mySteps,
                  // Did this application ever render a screener question page?
                  reachedQuestions: mySteps.some(x => /questions-module|demographic-questions/i.test(x.url)),
                  reachedForm: mySteps.some(x => /\/form\//i.test(x.url)),
                  surfacesUsed: [...new Set(mySteps.map(x => x.surface))],
                  // Evidence for the report's explicit questions.
                  badSurface: mySteps.filter(x => /sgtm|service_worker|sw_iframe|googletagmanager|google-analytics|doubleclick|googlesyndication/i.test(x.url)).map(x => x.url),
                  preloadDriven: mySteps.filter(x => /preloadresumeapply/i.test(x.url)).map(x => x.url),
                  browsingDriven: mySteps.filter(x => !x.left && /(indeed|simplyhired)\.com\/(jobs|search|salaries|cmp|companies)?(\?|$|\/)/i.test(x.url) && !/\/(indeedapply|form)\//i.test(x.url)).map(x => x.url),
                  // Per-application reporting fields.
                  sourceName: r.source === "SH" ? "SimplyHired" : (r.source === "Indeed" ? "Indeed" : (r.source || "unknown")),
                  savedForManualReview: r.status === "saved_for_manual_completion" || r.status === "validation_saved",
                  surfaceDetected: mySteps.some(x => x.surface && x.surface !== "none"),
                  surfaceLost: mySteps.some(x => x.left) || r.status === "left_application_flow",
                  timeMs: r.durationMs || 0,
                  finalPage: (() => {
                    const last = mySteps.filter(x => x.url)[mySteps.length - 1] || mySteps[mySteps.length - 1];
                    const u = last ? String(last.url || "") : "";
                    return (u.split("/form/")[1] || u.replace(/^https?:\/\//, "")).split("?")[0].slice(0, 52) || "(never opened)";
                  })() };

    if (counted && r.status !== "reached_submit_dryrun" && r.status !== "submitted") {
      // Blocked: attach the diagnosis captured for this job, if any.
      const hit = captured.find(c => c.job && (c.job.url === r.url || c.job.title === r.title));
      const d = hit && hit.diag;
      // Statuses the engine itself reports carry more information than a DOM
      // diagnosis taken afterwards, so they win.
      let category = d ? classify(d) : "UNKNOWN_ERROR";
      if (r.status === "left_application_flow")
        category = r.reason === "NOT_APPLICATION_PAGE" ? "LEFT_APPLICATION_FLOW" : "NO_APPLICATION_SURFACE";
      else if (r.reason === "UNCERTAIN_QUESTION") category = "MANUAL_REVIEW_REQUIRED";
      else if (r.status === "saved_for_manual_completion") category = "AI_UNABLE_TO_ANSWER";
      const worstGroup = d ? (d.groups || []).find(g => !g.answered && g.required) : null;
      const worst = d ? (d.unanswered || []).filter(u => !u.hidden)[0] : null;
      rec.blocked = {
        category,
        page: d ? (d.url || "").split("/form/")[1] || (d.url || "") : "",
        question: ((worstGroup && worstGroup.question) || (worst && worst.question) || "").slice(0, 220),
        controlType: worst ? (worst.tag + "/" + (worst.type || "-") + (worst.role ? " role=" + worst.role : ""))
                           : (worstGroup ? "FIELDSET " + worstGroup.testid : "unknown"),
        controlHtml: (worstGroup && worstGroup.html) || (worst && worst.html) || "",
        whyBlocked: d
          ? ((d.errors || []).length ? "Page reports: " + d.errors.slice(0, 2).join(" | ")
                                     : "A required question was still unanswered; buttons present: " + (d.buttons || []).join(" | "))
          : "The engine gave up before a diagnosis could be captured (status " + r.status + ")",
        errors: d ? (d.errors || []).slice(0, 4) : [],
        futurePhase: PHASE_FOR[category]
      };
      state.blocked.push({ title: r.title, company: r.company, url: r.url, status: r.status, ...rec.blocked });
    }
    if (r.status === "submitted") state.submitted++;
    state.results.push(rec);
    state.jobsSeen++;
    saveState(state);            // durable after every single application
  }

  for (const r of results || []) foldResult(r);
  saveState(state);

  // Session-level evidence for the report's explicit questions. Taken from the
  // engine's own log so it reflects what the engine did, not what we expected.
  state.evidence = state.evidence ||
    { aiAuthErrors: [], aiGaveUp: [], searchBoxTouched: [], surfaceMoves: [], leftFlow: [], submitClicks: [], blindNo: [] };
  state.answers = state.answers || {};

  // Grade the high-stakes categories from what the engine actually wrote on
  // these real forms. The engine logs "  ? <question>" then "    = <answer>".
  const A = (k, ok) => { const a = state.answers[k] = state.answers[k] || { seen: 0, ok: 0, bad: [] };
                         a.seen++; if (ok) a.ok++; };
  for (let i = 0; i < logLines.length - 1; i++) {
    const qm = /^\s*\?\s+(.*)$/.exec(logLines[i]);
    if (!qm) continue;
    const am = /^\s*=\s+(.*)$/.exec(logLines[i + 1] || "");
    if (!am) continue;
    const q = qm[1].toLowerCase(), a = am[1].trim(), al = a.toLowerCase();
    const yes = /^yes|^accept|^agree|^i accept|^i have read/.test(al);
    if (/sponsor/.test(q))                       A("sponsorship", /^no/.test(al));
    else if (/authoriz|eligible to work|right to work|legally eligible|work permit/.test(q)) A("workAuth", yes);
    else if (/\b(18|21|25)\b|older|minimum age/.test(q))  A("age", yes);
    else if (/agreement|terms|policy|signature|acknowledg|certify/.test(q)) A("esign", yes || /accept/.test(al));
    else if (/country\s*code/.test(q))           A("country", /united states|\+1/.test(al) && !/canada|afghan/.test(al));
    else if (/hear about|source|how did you learn/.test(q)) A("jobSource", !/refer|friend|employee|recruiter|internal/.test(al));
    else if (/^(mon|tues|wednes|thurs|fri|satur|sun)day|availability|available/.test(q)) A("availability", yes);
  }

  // A blind "No" fallback would show up as this exact log line from the engine.
  for (const l of logLines) if (/conservative No/i.test(l)) state.evidence.blindNo.push(l.trim().slice(0, 160));
  for (const l of logLines) {
    if (/401|Incorrect API key|invalid_api_key/i.test(l)) state.evidence.aiAuthErrors.push(l.slice(0, 160));
    if (/\[AI Retry\].*gave up/i.test(l)) state.evidence.aiGaveUp.push(l.slice(0, 160));
    // The engine used to type into the job boards' own search controls.
    if (/search: Job title, keywords, or company|Edit location|Search Jobs/i.test(l)) state.evidence.searchBoxTouched.push(l.slice(0, 160));
    if (/\[Surface\]/.test(l)) state.evidence.surfaceMoves.push(l.trim().slice(0, 160));
    if (/LEFT_APPLICATION_FLOW|NOT_APPLICATION_PAGE|NO_APPLICATION_SURFACE/.test(l)) state.evidence.leftFlow.push(l.trim().slice(0, 160));
    if (/\+\+\+ SUBMITTED|Clicking primary action "Submit/i.test(l)) state.evidence.submitClicks.push(l.trim().slice(0, 160));
  }
  saveState(state);

  fs.writeFileSync("screenshots/phaseb-final-lastsession.log", logLines.join("\n"));
  const counted = doneCount();
  log("\n--- session done: " + (results || []).length + " job(s) handled, " +
      counted + "/" + TARGET + " applications counted so far ---");
  process.exit(0);
})();
