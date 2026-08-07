// Renders the Phase B verification report from screenshots/phaseb-final-state.json.
// Read-only: no browser, no live site.
import fs from "fs";

const STATE = process.env.PHASEB_STATE || "screenshots/phaseb-final-state.json";
const s = JSON.parse(fs.readFileSync(STATE, "utf8"));

const counted   = s.results.filter(r => r.counted);
const isDone    = r => r.status === "reached_submit_dryrun" || r.status === "submitted";
const completed = counted.filter(isDone);
const blocked   = counted.filter(r => !isDone(r));
const skipped   = s.results.filter(r => !r.counted);
const manual    = counted.filter(r => r.savedForManualReview);

const out = [];
const P = l => out.push(l);
const pad = (l, n) => String(l).padEnd(n);
const dot = (l, v, n) => "  " + l + " " + ".".repeat(Math.max(2, n - l.length)) + " " + v;

P("PHASE B VERIFICATION - FINAL REPORT");
P("===================================");
P("Engine: production runAutomation() with dry-run safeguards.");
P("Sources: Indeed Easy Apply and SimplyHired Quick Apply only.");
P("");

// ------------------------------------------------------------- headline ----
P("Jobs discovered ......... " + s.jobsSeen);
P("Jobs skipped ............ " + skipped.length);
P("Applications started .... " + counted.length);
P("  reached the form ...... " + counted.filter(r => r.reachedForm).length);
P("  reached 1st question .. " + counted.filter(r => r.reachedQuestions).length);
P("Completed ............... " + completed.length);
P("Blocked ................. " + blocked.length);
P("Saved for manual review . " + manual.length);
P("Really submitted ........ " + (s.submitted || 0) + "   (dry run: all others saved as drafts)");
P("");

// --------------------------------------------------------------- source ----
P("By source");
for (const src of ["Indeed", "SimplyHired"]) {
  const rows = counted.filter(r => r.sourceName === src);
  P("  " + pad(src, 14) + "started " + pad(rows.length, 4) +
    "completed " + pad(rows.filter(isDone).length, 4) +
    "blocked " + rows.filter(r => !isDone(r)).length);
}
P("");

// ------------------------------------------------------------ skip table ---
const SKIP_LABEL = {
  COMPANY_SITE: "Company website", DUPLICATE: "Duplicate",
  LOGIN_REQUIRED: "Login required", UNSUPPORTED: "Unsupported",
  EXPIRED_OR_THROTTLED: "Expired / handoff throttled"
};
const skipCounts = {};
for (const r of skipped) {
  const k = SKIP_LABEL[r.skipReason] || "Unsupported";
  skipCounts[k] = (skipCounts[k] || 0) + 1;
}
P("Skip reasons");
for (const k of Object.values(SKIP_LABEL)) P(dot(k, skipCounts[k] || 0, 32));
P("");

// --------------------------------------------------------- blocked table ---
const CAT_LABEL = {
  NO_APPLICATION_SURFACE: "No application surface",
  LEFT_APPLICATION_FLOW: "Left application flow",
  MULTI_SELECT: "Multi-select",
  DATE_PICKER: "Calendar / date picker",
  CUSTOM_COMPONENT: "Custom component",
  RESUME_UPLOAD: "Resume upload",
  AI_UNABLE_TO_ANSWER: "AI unable to answer",
  MANUAL_REVIEW_REQUIRED: "Manual review required",
  CONDITIONAL_REVEAL: "Conditional reveal",
  HIDDEN_FIELD: "Hidden field",
  SEARCHABLE_DROPDOWN: "Searchable dropdown",
  VALIDATION: "Validation",
  EMPLOYER_SPECIFIC: "Employer-specific (specialised role)",
  UNKNOWN_CONTROL: "Unknown control",
  UNKNOWN_ERROR: "Other / unknown error"
};
const catCounts = {};
for (const b of s.blocked) catCounts[b.category] = (catCounts[b.category] || 0) + 1;
P("Blocked reasons");
for (const [k, lab] of Object.entries(CAT_LABEL)) P(dot(lab, catCounts[k] || 0, 32));
P("");

// -------------------------------------------------- per-application table --
P("Per application");
P("  " + pad("source", 12) + pad("outcome", 22) + pad("surface", 10) + pad("lost", 6) +
  pad("time", 8) + "final page");
for (const r of counted) {
  const outcome = isDone(r) ? "completed"
    : (r.savedForManualReview ? "saved for manual review" : "blocked");
  P("  " + pad(r.sourceName, 12) + pad(outcome, 22) +
    pad(r.surfaceDetected ? (r.surfacesUsed.filter(x => x !== "none")[0] || "yes") : "none", 10) +
    pad(r.surfaceLost ? "yes" : "no", 6) +
    pad(((r.timeMs || 0) / 1000).toFixed(0) + "s", 8) + (r.finalPage || ""));
}
P("");

// ------------------------------------------------- answer-category health --
// Measured from what the engine logged while filling these real forms.
const ev = s.evidence || {};
const ans = s.answers || {};
P("High-stakes answer categories (on the forms that presented them)");
const CATS = [
  ["Work authorization", ans.workAuth], ["Sponsorship", ans.sponsorship],
  ["Age", ans.age], ["Electronic signature", ans.esign],
  ["Country selector", ans.country], ["Job source", ans.jobSource],
  ["Availability", ans.availability]
];
for (const [name, v] of CATS) {
  if (!v || !v.seen) { P(dot(name, "not presented", 30)); continue; }
  P(dot(name, v.ok + "/" + v.seen + (v.ok === v.seen ? "  OK" : "  CHECK"), 30));
}
P("");

// ------------------------------------------------------- safety evidence ---
P("Safety and correctness evidence");
P(dot("Real submissions", (s.submitted || 0), 34));
P(dot("AI authentication errors", (ev.aiAuthErrors || []).length, 34));
P(dot("AI gave up on a question", (ev.aiGaveUp || []).length, 34));
P(dot("Search boxes filled", (ev.searchBoxTouched || []).length, 34));
P(dot("Analytics / SW frames attached", counted.reduce((n, r) => n + (r.badSurface || []).length, 0), 34));
P(dot("Preload frames driven", counted.reduce((n, r) => n + (r.preloadDriven || []).length, 0), 34));
P(dot("Browsing pages driven", counted.reduce((n, r) => n + (r.browsingDriven || []).length, 0), 34));
P(dot("Surface handoffs followed", (ev.surfaceMoves || []).length, 34));
P("");

// ------------------------------------------------------ success criteria ---
const CRIT = [
  ["Conditional reveal failures", catCounts.CONDITIONAL_REVEAL || 0],
  ["Hidden field failures", catCounts.HIDDEN_FIELD || 0],
  ["Searchable dropdown failures", catCounts.SEARCHABLE_DROPDOWN || 0],
  ["Validation regressions", catCounts.VALIDATION || 0]
];
P("Success criteria (all must be 0)");
let pass = true;
for (const [l, n] of CRIT) { if (n !== 0) pass = false; P("  " + (n === 0 ? "PASS  " : "FAIL  ") + pad(l, 34) + n); }
const noBlindNo = (ev.blindNo || []).length === 0;
P("  " + (noBlindNo ? "PASS  " : "FAIL  ") + pad("No blind \"No\" fallbacks", 34) + (ev.blindNo || []).length);
if (!noBlindNo) pass = false;
P("");
P("  Acceptable remaining blockers: Multi-select (" + (catCounts.MULTI_SELECT || 0) +
  "), Calendar (" + (catCounts.DATE_PICKER || 0) + ")");
P("");
P("VERDICT: Phase B " + (pass ? "MEETS" : "DOES NOT MEET") + " the stated success criteria" +
  " on a sample of " + counted.length + " application(s)");
// The criteria are all "count of X == 0", so a small sample satisfies them
// trivially. Say so rather than letting the verdict imply more than it covers.
const TARGET_N = Number(process.env.PHASEB_TARGET || 30);
if (counted.length < TARGET_N) {
  P("");
  P("  CAVEAT: the target was " + TARGET_N + " applications and this sample is " + counted.length + ".");
  P("  Every success criterion is a zero-count, so a short sample passes them by");
  P("  default. Treat this as partial evidence, not a completed verification.");
  if (completed.length === 0)
    P("  No application reached the submit screen in this sample, so the end-to-end");
  if (completed.length === 0)
    P("  path is NOT demonstrated by these numbers.");
}
P("");

// ------------------------------------------------------- blocked detail ----
P("");
P("Blocked applications in detail");
P("==============================");
if (!s.blocked.length) P("(none)");
for (const b of s.blocked) {
  P("");
  P("Company:      " + (b.company || "(unknown)"));
  P("Job title:    " + (b.title || "(unknown)"));
  P("Website:      " + (b.url || "(unknown)"));
  P("Form page:    " + (b.page || "(unknown)"));
  P("Reason:       " + (CAT_LABEL[b.category] || b.category));
  if (b.question) P("Question:     " + b.question.slice(0, 190));
  if (b.controlType && b.controlType !== "unknown") P("Control:      " + b.controlType);
  P("Why:          " + (b.whyBlocked || "(not captured)").slice(0, 190));
  if (b.errors && b.errors.length) P("Page errors:  " + b.errors.join(" | ").slice(0, 190));
  if (b.controlHtml) {
    P("HTML:");
    for (const line of String(b.controlHtml).replace(/></g, ">\n<").split("\n").slice(0, 6))
      P("              " + line.slice(0, 140));
  }
  P("Future phase: " + (b.futurePhase || "unclassified"));
}

P("");
P("");
P("Completed applications");
P("======================");
for (const c of completed)
  P("  " + (c.status === "submitted" ? "[SUBMITTED] " : "[draft]     ") +
    pad((c.company || "").slice(0, 30), 32) + (c.title || "").slice(0, 46));

const text = out.join("\n");
fs.writeFileSync("screenshots/PHASE_B_RESULTS.txt", text);
console.log(text);
console.log("\n(written to screenshots/PHASE_B_RESULTS.txt)");
