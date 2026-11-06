// Two required checkbox groups left blank in a live Indeed run (Alpaca Health,
// RBT posting): "When are you availiable to work?" (the form's misspelling got
// past the availability rule) and "What best describes your experience?
// (select all that apply)" (not a wording the resume rule knew).
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const group = (legend, opts) => `<main><fieldset data-testid="checkbox-group"><legend>${legend} * required</legend>` +
  opts.map((o, i) => `<label><input type="checkbox" name="g" value="${i}"> ${o}</label>`).join("") + `</fieldset><button>Continue</button></main>`;
const PR = { name: "Stone Leiker", location: "Austin, TX" };
const RESUME = "Stone Leiker. Data analyst, 2018 - Present. SQL, Python, Tableau dashboards, financial reporting.";

const browser = await chromium.launch();
const page = await browser.newPage();
const run = async (legend, opts, pr) => {
  E.__setAnswerCtx({ resumeText: RESUME, profile: pr || PR });
  await page.setContent(group(legend, opts));
  await E.fillFormWithRescan(page, "Stone Leiker", pr || PR, () => {});
  return page.$$eval("fieldset input:checked", xs => xs.map(x => x.parentElement.textContent.trim()));
};
try {
  const days = await run("When are you availiable to work? (Select all that apply)", ["Weekday mornings", "Weekday afternoons", "Evenings", "Weekends"]);
  check('"availiable" (misspelt) is still an availability question - all ticked', days.length === 4, days);
  const exp = ["1+ years as an RBT / Behavior Technician", "Under 1 year of RBT / Behavior Technician experience",
               "Worked with special-needs children (non-clinical)", "Worked with children (childcare, camp, tutoring)", "None of the above"];
  const e1 = await run("What best describes your experience? (select all that apply)", exp);
  check("a data analyst's resume claims none of the RBT experience -> None of the above", e1.join() === "None of the above", e1);
  const e2 = await run("What best describes your experience? (select all that apply)", exp.slice(0, 4));
  check("...and with no None option, nothing is claimed", e2.length === 0, e2);
} finally {
  await browser.close();
}

log("\n[MULTI-SELECT WORDING TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
