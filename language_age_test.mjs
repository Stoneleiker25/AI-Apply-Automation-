// From a live SimplyHired run (Texas Dept of State Health Services forms):
// "Sign Language?", "Do you speak a language other than English?" and "Do you
// write in a language other than English?" were all answered Yes for a client
// whose Dashboard Languages held only test junk ("DFSA"). The evidence rule for
// AGE matched "age" inside "langu-age" and answered Yes at 95%.
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

// Years on the resume are how the engine bounds the applicant's age when the
// Dashboard has no birth date.
E.__setAnswerCtx({ resumeText: "Stone Leiker. Data analyst, 2018 - Present. SQL, Python, Tableau. Managed reporting.", profile: {} });
const YN = ["Yes", "No"];
const SIGN = "Sign Language? (if required for this position)";
const SPEAK = "Do you speak a language other than English? (if required for this position)";
const WRITE = "Do you write in a language other than English? (if required for this position)";
const D = (q, pr) => E.decideAnswer(q, YN, pr);

log("=== Junk in the Languages field (the real case) ===");
const JUNK = { name: "Stone Leiker", languages: "DFSA" };
check("Sign Language? -> No (was Yes)", D(SIGN, JUNK) === "No", D(SIGN, JUNK));
check("speak another language? -> No (was Yes)", D(SPEAK, JUNK) === "No", D(SPEAK, JUNK));
check("write another language? -> No (was Yes)", D(WRITE, JUNK) === "No", D(WRITE, JUNK));

log("\n=== From the Dashboard's Languages list ===");
const ES = { languages: "English, Spanish" };
check("English, Spanish: another language? -> Yes", D(SPEAK, ES) === "Yes");
check("English, Spanish: Do you speak Spanish? -> Yes", D("Do you speak Spanish?", ES) === "Yes");
check("English, Spanish: Are you fluent in French? -> No", D("Are you fluent in French?", ES) === "No");
check("English, Spanish: Sign Language? -> No", D(SIGN, ES) === "No");
check("ASL listed: Sign Language? -> Yes", D(SIGN, { languages: "English, ASL" }) === "Yes");
check("English only: another language? -> No", D(SPEAK, { languages: "English" }) === "No");
check("empty: bilingual? -> No", D("Are you bilingual?", {}) === "No");
check("a Custom answers line still wins", D(SIGN, { languages: "English", customAnswers: "sign language | Yes" }) === "Yes");

log("\n=== The age rule needs the word itself ===");
const ev = q => E.analyzeResumeEvidence(q, { workHistory: ["Managed reporting"], skills: ["SQL"] }).matchType;
check('"language" is not an age question', ev(SPEAK) !== "legal_age", ev(SPEAK));
check('"Do you manage a team?" is not an age question', ev("Do you manage a team?") !== "legal_age", ev("Do you manage a team?"));
check('"What is your expected wage?" is not an age question', ev("What is your expected wage?") !== "legal_age");
check('"Are you 18 years of age or older?" still is', ev("Are you 18 years of age or older?") === "legal_age");
check('"capital markets" is not a technical-skills question ("api")', ev("Do you have capital markets experience?") !== "direct_skill_match", ev("Do you have capital markets experience?"));
check('"Are you on active military service?" is not customer service', ev("Are you on active military service?") !== "skill_evident", ev("Are you on active military service?"));
check("Are you 18 or older? -> Yes", D("Are you 18 or older?", {}) === "Yes");

log("\n[LANGUAGE + AGE TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
