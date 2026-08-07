// Final answer-quality audit: every question that can automatically REJECT the
// applicant or MISREPRESENT them.
//
// Each case is run through the pre-audit engine (BEFORE) and the current one
// (AFTER), so the report shows what actually changed. Regenerate the baseline:
//   node phaseb_baselines.mjs
//
// "REFUSE" means the engine declines to answer (__UNCERTAIN__): the application
// is left for manual completion rather than carrying a guess.
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phaseb_baseline_engine.mjs";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const RESUME = `Stone Leiker - Warehouse and Logistics
EDUCATION
High school diploma, Austin High School, 2011
EXPERIENCE
2011 - 2015 Warehouse Associate, Central Supply
2015 - 2020 Forklift Operator, Gulf Distribution
2020 - Present Shift Lead, Lone Star Logistics`;

const PROFILE = {
  name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no",
  veteran: "no", disability: "decline", driversLicense: "yes"
};

const YN = ["No", "Yes"];   // deliberately No-first, as real Indeed forms render

function ask(engine, q, opts, pr, resume) {
  engine.__setAnswerCtx({ resumeText: resume === undefined ? RESUME : resume, profile: pr || PROFILE });
  try { return engine.decideAnswer(q, opts || YN, pr || PROFILE); }
  catch (e) { return "THREW:" + e.message; }
}
const label = a => a === "__UNCERTAIN__" ? "REFUSE" : (a === "__AI__" ? "ask-AI" : String(a));

// want: "Yes" | "No" | "REFUSE" | "NOT_NO" (anything but a disqualifying No)
function table(title, cases, pr, resume) {
  log("\n=== " + title + " ===");
  log("  " + "BEFORE".padEnd(9) + "AFTER".padEnd(9) + "question");
  for (const [q, want] of cases) {
    const before = label(ask(OLD, q, YN, pr, resume));
    const after = label(ask(NEW, q, YN, pr, resume));
    log("  " + before.padEnd(9) + after.padEnd(9) + q.slice(0, 66));
    const ok = want === "NOT_NO" ? after !== "No" : after === want;
    check("   want " + want, ok, "got " + after);
  }
}

// ---------------------------------------------------------------- audit -----
table("Work authorization (must never be No for an authorized applicant)", [
  ["Are you authorized to work in the United States?", "Yes"],
  ["Legal Authorization to Work:", "Yes"],
  ["Do you have legal authorization to work in this country?", "Yes"],
  ["Work Authorization", "Yes"],
  ["Employment Authorization", "Yes"],
  ["Are you eligible to work in the US?", "Yes"],
  ["Are you legally eligible for employment in the United States?", "Yes"],
  ["Do you have the right to work in the United States?", "Yes"],
  ["Are you allowed to work in this country?", "Yes"],
  ["Are you eligible for employment in the U.S.?", "Yes"],
  ["Do you hold a valid work permit?", "Yes"],
  ["Are you legally authorized to work without sponsorship?", "Yes"]
]);

table("Sponsorship (must stay No, and must not swallow authorization)", [
  ["Will you now or in the future require sponsorship?", "No"],
  ["Do you need sponsorship for employment visa status?", "No"],
  ["Do you require visa sponsorship?", "No"],
  ["Will you require future sponsorship?", "No"],
  ["Do you need H1B sponsorship?", "No"],
  ["Do you require employment sponsorship?", "No"]
]);

table("Age (verify only - logic unchanged)", [
  ["Are you 18 years or older?", "Yes"],
  ["Are you 21 years or older?", "Yes"],
  ["Must be at least 21 - do you meet this?", "Yes"],
  ["Is your age at least 25?", "Yes"]
]);

table("Criminal history (a record is a fact - never assert one)", [
  ["Have you ever been convicted of a felony?", "REFUSE"],
  ["Do you have a criminal history?", "REFUSE"],
  ["Have you ever had a criminal conviction?", "REFUSE"],
  ["Have you ever pleaded guilty to a misdemeanor?", "REFUSE"],
  ["Are you willing to consent to a background check?", "Yes"],
  ["Do you consent to a background screening?", "Yes"],
  ["This role requires a background check. Do you agree?", "Yes"]
]);

table("Criminal history WITH profile data", [
  ["Have you ever been convicted of a felony?", "No"]
], { ...PROFILE, criminalHistory: "no" });

table("Drug screening (consent yes; use is a fact)", [
  ["Are you willing to submit to a drug test?", "Yes"],
  ["Do you consent to drug screening?", "Yes"],
  ["This is a drug-free workplace. Do you agree?", "Yes"],
  ["Do you currently use illegal drugs?", "REFUSE"],
  ["Are you a user of controlled substances?", "REFUSE"]
]);

table("Education (from resume: high school diploma, 2011)", [
  ["Do you have a high school diploma or GED?", "Yes"],
  ["Do you have a bachelor's degree?", "No"],
  ["Do you have a graduate degree?", "No"]
]);

table("Employment status (never a hardcoded No)", [
  ["Are you currently employed?", "Yes"],
  ["Are you currently working?", "Yes"]
]);

// No profile field, no employer, and a resume with no "present" role.
table("Employment status with no evidence at all", [
  ["Are you currently employed?", "REFUSE"]
], { name: "X", usCitizen: "yes", sponsorship: "no" }, "Skills: forklift, RF scanner.");

table("Licences and certifications (profile only)", [
  ["Do you have a valid driver's license?", "Yes"],
  ["Do you hold a professional license?", "REFUSE"],
  ["Do you have a nursing license?", "REFUSE"]
]);

table("Referral claims (never assert a connection)", [
  ["Were you referred by a current employee?", "No"],
  // "No" is the truthful default for an applicant with no such relation, and
  // unlike a wrong "No" on authorization it does not disqualify anyone.
  ["Are you related to a current employee?", "No"]
]);

// ---------------------------------------------------- job source ordering ---
log("\n=== Job source: priority order, and never a referral ===");
const SOURCE_LISTS = [
  ["Indeed first",
   ["Select an option", "Employee Referral", "Indeed", "LinkedIn", "Company Website"], /indeed/i],
  ["LinkedIn when Indeed is absent",
   ["Select an option", "Employee Referral", "LinkedIn", "Company Website"], /linkedin/i],
  ["Company website when neither",
   ["Select an option", "Friend Referral", "Company Website", "Newspaper"], /company website/i],
  ["Career site",
   ["Select an option", "Recruiter Referral", "Career Website"], /career website/i],
  ["Job board",
   ["Select an option", "Current Employee", "Job Board"], /job board/i],
  ["Internet search",
   ["Select an option", "Internal Referral", "Internet Search"], /internet search/i],
  ["Referral options only -> refuse",
   ["Select an option", "Employee Referral", "Friend Referral", "Recruiter Referral"], null]
];
for (const [name, texts, want] of SOURCE_LISTS) {
  const i = NEW.pickJobSourceIndex(texts);
  const got = i >= 0 ? texts[i] : "(none)";
  log("  " + name.padEnd(34) + " -> " + got);
  if (want) check("   picks " + want, i >= 0 && want.test(got), got);
  else check("   refuses rather than claiming a referral", i === -1, got);
  if (i >= 0) check("   never a referral option", !NEW.HIGH_STAKES_RE.JOB_SOURCE_NEVER_RE.test(got), got);
}

// ------------------------------------------------------- phone country ------
log("\n=== Phone country code ===");
const CC = ["Select an option", "Afghanistan (+93)", "Canada (+1)", "Mexico (+52)", "United Kingdom (+44)", "United States (+1)"];
const ci = NEW.pickCountryCodeIndex(CC, PROFILE);
log("  chosen: " + (ci >= 0 ? CC[ci] : "(none)"));
check("United States (+1) selected", ci >= 0 && /united states/i.test(CC[ci]), CC[ci]);
check("Canada is never selected for this applicant", !/canada/i.test(CC[ci] || ""), CC[ci]);
const uk = NEW.pickCountryCodeIndex(CC, { ...PROFILE, country: "United Kingdom" });
check("a shared code still prefers the profile country", /united kingdom/i.test(CC[uk] || ""), CC[uk]);
check("no match refuses rather than guessing",
      NEW.pickCountryCodeIndex(["Select an option", "Afghanistan (+93)"], { country: "Narnia" }) === -1);

log("\n[HIGH STAKES PROBE] failures=" + fails);
process.exit(fails ? 1 : 0);
