// The question a radio group is answering must be the QUESTION.
//
// On Indeed's markup each radio sits inside its own <label>, and the extractor
// walked up from the input and took the first parent with text - which is that
// label, i.e. the first OPTION. Live consequence, from a real application:
//
//   ? No, I'm a US Citizen or Green Card Holder or eligible for a TN Visa
//     = Yes, I'll need visa sponsorship
//
// The "question" mentioned US Citizen, so the work-authorisation rule matched
// instead of the sponsorship rule and returned "Yes" - telling every employer
// the applicant needs a visa they do not need.
//
// Local fixtures. No network.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PR = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no" };
const browser = await chromium.launch();
const page = await browser.newPage();

const fieldset = (legend, name, opts) => `<fieldset><legend>${legend}</legend>` +
  opts.map((o, i) => `<label><input type="radio" name="${name}" value="v${i}"> ${o}</label>`).join("") + `</fieldset>`;

const chosen = async name => page.$eval(`input[name="${name}"]:checked`, e => e.parentElement.innerText.trim()).catch(() => "(none)");

try {
  log("=== Visa sponsorship, in BOTH option orders ===");
  const SPON = "Will you now or in the future require sponsorship for employment visa status (e.g. h-1b, opt, F-1, etc.)? *";
  const NO_OPT = "No, I'm a US Citizen or Green Card Holder or eligible for a TN Visa";
  const YES_OPT = "Yes, I'll need visa sponsorship (examples: H1-B, F-1, EAD, OPT, H1-B1, H4, etc.)";

  for (const [order, opts] of [["No first", [NO_OPT, YES_OPT]], ["Yes first", [YES_OPT, NO_OPT]]]) {
    await page.setContent(`<main>${fieldset(SPON, "spon", opts)}<button>Continue</button></main>`);
    await E.fillForm(page, "Stone Leiker", PR, () => {});
    const got = await chosen("spon");
    check(order + ": chose the NO-sponsorship option", /^no,/i.test(got), got.slice(0, 50));
    check(order + ": did NOT claim to need sponsorship", !/i'll need visa sponsorship/i.test(got));
  }

  log("\n=== Work authorisation is a DIFFERENT question and stays Yes ===");
  await page.setContent(`<main>${fieldset(
    "Are you authorized to work in the United States? *", "auth",
    ["Yes", "No"])}<button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", PR, () => {});
  check("authorised to work -> Yes", /^yes/i.test(await chosen("auth")), await chosen("auth"));

  log("\n=== A certification nobody claims is answered No, not left blank ===");
  await page.setContent(`<main>${fieldset(
    "Are you a nationally certified Behavior Analyst that holds the Board Certified Behavior Analyst (BCBA) certification or other equivalent certifications? *",
    "bcba", ["Yes", "In Process", "No"])}<button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", PR, () => {});
  check("BCBA -> No", (await chosen("bcba")) === "No", await chosen("bcba"));

  log("\n=== A certification the profile DOES claim is answered Yes ===");
  await page.setContent(`<main>${fieldset(
    "Do you hold a Board Certified Behavior Analyst (BCBA) certification? *",
    "bcba2", ["Yes", "No"])}<button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", { ...PR, licenses: "BCBA, CPR" }, () => {});
  check("held certification -> Yes", (await chosen("bcba2")) === "Yes", await chosen("bcba2"));

  log("\n=== Options concatenated into the question are stripped out ===");
  // A real log showed a race question arriving as "MaleFemaleNon-BinaryDeclined
  // to answer" - the container's text, question and all answers run together.
  await page.setContent(`<main><div>
    <div>What is your gender? *</div>
    <label><input type="radio" name="g" value="m"> Male</label>
    <label><input type="radio" name="g" value="f"> Female</label>
    <label><input type="radio" name="g" value="n"> Non-Binary</label>
    <label><input type="radio" name="g" value="d"> Declined to answer</label>
  </div><button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", PR, () => {});
  const g = await chosen("g");
  check("a voluntary gender question was not guessed as Male", g !== "Male", g);
} finally {
  await browser.close();
}

log("\n[RADIO QUESTION TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
