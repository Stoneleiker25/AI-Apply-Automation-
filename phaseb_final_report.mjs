// Renders the Phase B results report from screenshots/phaseb-final-state.json.
// Read-only: it never touches a browser or a live site.
import fs from "fs";

const STATE = process.env.PHASEB_STATE || "screenshots/phaseb-final-state.json";
const s = JSON.parse(fs.readFileSync(STATE, "utf8"));

const counted   = s.results.filter(r => r.counted);
const completed = counted.filter(r => r.status === "reached_submit_dryrun" || r.status === "submitted");
const blocked   = counted.filter(r => !(r.status === "reached_submit_dryrun" || r.status === "submitted"));
const skipped   = s.results.filter(r => !r.counted);

// The brief's skip buckets. EXPIRED_OR_THROTTLED is reported separately because
// conflating a throttled handoff with an expired posting would overstate how
// many jobs are actually dead.
const SKIP_LABEL = {
  COMPANY_SITE: "Company Website",
  DUPLICATE: "Duplicate",
  LOGIN_REQUIRED: "Login Required",
  UNSUPPORTED: "Unsupported",
  EXPIRED_OR_THROTTLED: "Expired / handoff throttled"
};
const skipCounts = {};
for (const r of skipped) {
  const k = SKIP_LABEL[r.skipReason] || "Unsupported";
  skipCounts[k] = (skipCounts[k] || 0) + 1;
}

const CAT_LABEL = {
  MULTI_SELECT: "Multi-select",
  DATE_PICKER: "Date Picker",
  CONDITIONAL_REVEAL: "Conditional Reveal",
  HIDDEN_FIELD: "Hidden Field",
  SEARCHABLE_DROPDOWN: "Searchable Dropdown",
  VALIDATION: "Validation",
  UNKNOWN_CONTROL: "Unknown Control",
  UNKNOWN_ERROR: "Unknown Error",
  LEFT_APPLY_FLOW: "Left apply flow (navigation defect)"
};
const ORDER = ["MULTI_SELECT", "DATE_PICKER", "CONDITIONAL_REVEAL", "HIDDEN_FIELD",
               "SEARCHABLE_DROPDOWN", "VALIDATION", "UNKNOWN_CONTROL", "UNKNOWN_ERROR", "LEFT_APPLY_FLOW"];
const catCounts = Object.fromEntries(ORDER.map(k => [k, 0]));
for (const b of s.blocked) catCounts[b.category] = (catCounts[b.category] || 0) + 1;

const out = [];
const P = l => out.push(l);

P("Phase B Results");
P("===============");
P("");
P("Jobs Seen                  " + s.jobsSeen);
P("Applications Attempted     " + counted.length);
P("Applications Completed     " + completed.length + "   (filled through to the submit screen)");
P("Blocked Applications       " + blocked.length);
P("Really submitted           " + (s.submitted || 0) + "   (dry run: everything else saved as a draft)");
P("");
P("Skipped                    " + skipped.length);
for (const k of ["Company Website", "Duplicate", "Login Required", "Unsupported", "Expired / handoff throttled"])
  P("  " + k.padEnd(30) + (skipCounts[k] || 0));
P("");
P("Reasons Blocked");
for (const k of ORDER) P("  " + CAT_LABEL[k].padEnd(38) + catCounts[k]);
P("");

// ---- success criteria ------------------------------------------------------
const CRITERIA = [
  ["Conditional reveal failures", catCounts.CONDITIONAL_REVEAL],
  ["Hidden field failures", catCounts.HIDDEN_FIELD],
  ["Searchable dropdown failures", catCounts.SEARCHABLE_DROPDOWN],
  ["Validation regressions", catCounts.VALIDATION]
];
P("Success criteria (all must be 0)");
let pass = true;
for (const [label, n] of CRITERIA) { if (n !== 0) pass = false; P("  " + (n === 0 ? "PASS  " : "FAIL  ") + label.padEnd(34) + n); }
const unclassified = catCounts.UNKNOWN_CONTROL + catCounts.UNKNOWN_ERROR;
P("");
P("  Acceptable remaining blockers: Multi-select (" + catCounts.MULTI_SELECT +
  "), Date Picker (" + catCounts.DATE_PICKER + ")");
if (unclassified) P("  NOTE: " + unclassified + " blocked application(s) are unclassified - see detail below.");
if (catCounts.LEFT_APPLY_FLOW) P("  NOTE: " + catCounts.LEFT_APPLY_FLOW + " left the apply flow - pre-existing navigation defect, not a form-filling failure.");
P("");
P("VERDICT: Phase B " + (pass ? "MEETS" : "DOES NOT MEET") + " the stated success criteria" +
  (pass && unclassified ? " (with unclassified blockers to review)" : ""));
P("");

// ---- blocked detail --------------------------------------------------------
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
  P("Question:     " + (b.question || "(none captured)").slice(0, 200));
  P("Control:      " + (b.controlType || "unknown") + "   [" + CAT_LABEL[b.category] + "]");
  P("Why Continue could not be pressed:");
  P("              " + (b.whyBlocked || "(not captured)"));
  if (b.errors && b.errors.length) P("Page errors:  " + b.errors.join(" | "));
  if (b.controlHtml) {
    P("HTML snippet:");
    for (const line of String(b.controlHtml).replace(/></g, ">\n<").split("\n").slice(0, 8)) P("              " + line.slice(0, 150));
  }
  P("Future phase: " + (b.futurePhase || "unclassified"));
}

// ---- completed detail ------------------------------------------------------
P("");
P("");
P("Completed applications");
P("======================");
for (const c of completed) P("  " + (c.status === "submitted" ? "[SUBMITTED] " : "[draft]     ") +
                             (c.company || "").slice(0, 32).padEnd(34) + (c.title || "").slice(0, 50));

const text = out.join("\n");
fs.writeFileSync("screenshots/PHASE_B_RESULTS.txt", text);
console.log(text);
console.log("\n(written to screenshots/PHASE_B_RESULTS.txt)");
