// The RBT screen from a live Indeed run (Alpaca Health): the certification
// radio was answered "No, completed or currently taking the 40-hour training"
// (the FIRST option starting with "No") for a client with no RBT training, and
// the required experience checkbox list was left blank.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const CERT = ["Yes, I'm a certified RBT", "No, completed or currently taking the 40-hour training, not yet certified (or expired)",
              "No, I haven't started RBT training (but I'm willing to!)"];
check('"No" picks the option that claims nothing', E.plainAnswerIndex(CERT, "No") === 2, CERT[E.plainAnswerIndex(CERT, "No")]);
check('a single "No" option is unaffected', E.plainAnswerIndex(["Yes", "No"], "No") === 1);
check('"Yes" is unaffected', E.plainAnswerIndex(CERT, "Yes") === 0);

const EXP = ["1+ years as an RBT / Behavior Technician / ABA experience (certified or not)", "Under 1 year of RBT / Behavior Technician / ABA experience",
             "Worked with special-needs children (non-ABA: special ed, therapy aide, my children on the spectrum, etc.)",
             "Worked with children (childcare, camp, tutoring, babysitting)", "No experience with children yet"];
const PR = { name: "Stone Leiker", location: "Austin, TX" };
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  E.__setAnswerCtx({ resumeText: "Stone Leiker. Data analyst, 2018 - Present. SQL, Python, Tableau, financial reporting.", profile: PR });
  await page.setContent(`<main><fieldset data-testid="checkbox-group"><legend>What best describes your experience? (select all that apply) * required</legend>` +
    EXP.map((o, i) => `<label><input type="checkbox" name="g" value="${i}"> ${o}</label>`).join("") + `</fieldset><button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Stone Leiker", PR, () => {});
  const got = await page.$$eval("fieldset input:checked", xs => xs.map(x => x.parentElement.textContent.trim()));
  check('nothing on the resume supports it -> "No experience with children yet"', got.join() === "No experience with children yet", got);
} finally { await browser.close(); }

log("\n[RBT SCREEN TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
