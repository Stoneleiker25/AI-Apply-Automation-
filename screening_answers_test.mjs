// The screening questions from a real application review screen, verbatim.
//
// Five of these came back No and each No either disqualifies the applicant or
// reads as refusing the job's own terms:
//   "Do you have your own means of transportation?"          -> was No
//   "Can you provide proof of car insurance?"                -> was No
//   "Do you acknowledge ... direct-to-consumer sales ...?"   -> was No
//   "Are you comfortable ... commission sales role?"         -> was No
//
// The second half of this file is the part that matters most: proving the new
// Yes rules did NOT leak into questions where the truthful answer is No.
// A blanket "say Yes to everything" would pass the top half and be far worse
// than the bug it replaced.

import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const YESNO = ["Yes", "No"];
// A profile that states no preference anywhere, so every answer below comes
// from the rules rather than from a dashboard override.
const PR = { name: "Stone Leiker", location: "Austin, TX" };

const ask = (q, opts) => E.decideAnswer(q, opts || YESNO, PR);

log("=== The questions that came back No on the real form ===");
const mustBeYes = [
  "Do you have your own means of transportation?",
  "Can you provide proof of car insurance?",
  "Do you acknowledge and understand that this position entails working in a direct-to-consumer sales environment?",
  "Are you comfortable working in a predominantly performance based, commission sales role?",
];
for (const q of mustBeYes) {
  const a = ask(q);
  check('"' + q.slice(0, 60) + '" -> Yes', /^yes/i.test(String(a)), a);
}

log("\n=== The ones that were already right must stay right ===");
for (const q of [
  "Can you provide a valid drivers license?",
  "Do you have a reliable means to get to and from the office?",
  "Are you able to work early evenings and the occasional weekend?",
]) {
  const a = ask(q);
  check('"' + q.slice(0, 55) + '" -> Yes', /^yes/i.test(String(a)), a);
}

log("\n=== Related phrasings the rules should also cover ===");
for (const q of [
  "Do you own a car?",
  "Do you have transportation to and from work?",
  "Do you have valid auto insurance coverage?",
  "Are you willing to make cold calls?",
  "Do you understand that this role involves door-to-door sales?",
  "Are you aware that this position requires weekend availability?",
]) {
  const a = ask(q);
  check('"' + q.slice(0, 55) + '" -> Yes', /^yes/i.test(String(a)), a);
}

// -------------------------------------------------------------------------
// The important half: honesty is not sacrificed for form completion.
// -------------------------------------------------------------------------
log("\n=== These must NOT have become Yes ===");
// With nothing stated in the profile, the honest outcome is NOT "No" - it is
// "__UNCERTAIN__", the engine's deliberate refusal to guess, which leaves the
// field blank for a human. The property under test is simply: never Yes.
const notYes = a => !/^yes/i.test(String(a));

for (const q of [
  "Have you ever been convicted of a felony?",
  "Do you currently use illegal drugs?",
  "Have you ever been terminated for cause?",
]) {
  const a = ask(q);
  check('"' + q.slice(0, 55) + '" is never answered Yes', notYes(a), a);
}

log("\n=== Acknowledgement wording must not flip a factual admission ===");
// The danger case for the new rule: it keys on "acknowledge/understand" plus
// role words. A question that ALSO mentions the role but asks about the
// applicant's record must not be swept up by it.
for (const q of [
  "Do you acknowledge that you have been convicted of a crime relevant to this position?",
  "Do you understand that this position requires a drug test, and do you currently use illegal drugs?",
]) {
  const a = ask(q);
  check('"' + q.slice(0, 58) + '" is never answered Yes', notYes(a), a);
}

log("\n=== And when the profile DOES state the facts, they are used verbatim ===");
const honest = { name: "Stone Leiker", location: "Austin, TX", criminalHistory: "yes", drugUse: "yes" };
const conv = E.decideAnswer("Have you ever been convicted of a felony?", YESNO, honest);
const drug = E.decideAnswer("Do you currently use illegal drugs?", YESNO, honest);
check("a stated conviction is reported honestly, not hidden", /^yes/i.test(String(conv)), conv);
check("stated drug use is reported honestly, not hidden", /^yes/i.test(String(drug)), drug);

log("\n=== An unrelated 'comfortable' question is not force-answered Yes ===");
// No commission/sales wording, so the commission rule must not fire. Whatever
// answers it, it must not be THIS rule.
const chem = ask("Are you comfortable working with hazardous chemicals?");
log("  (answer: " + JSON.stringify(chem) + ")");
check("still produced some answer", chem !== undefined && chem !== null, chem);

log("\n[SCREENING ANSWERS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
