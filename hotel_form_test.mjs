// A live Loews Hotels form (Guadalupe Martinez, Room Attendant): "Are you
// currently employed by Loews Hotels & Co?" was left blank, and two required
// checkbox groups - shifts available (options the shift rule cannot read) and
// type of employment sought - were left blank.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const RESUME = "Guadalupe Martinez. Package Handler, UPS, Dallas TX 2017-2025. Alterations Specialist, Instyle Exchange 2015-2020.";
E.__setAnswerCtx({ resumeText: RESUME, profile: {} });
const D = q => E.decideAnswer(q, ["Yes", "No"], { name: "Guadalupe Martinez" });
log("=== This employer ===");
check("employed by Loews (never worked there) -> No", D("Are you currently employed by Loews Hotels & Co? (If yes, please sign into Workday and complete an internal application instead.) *") === "No");
check("ever worked for Marriott -> No", D("Have you ever worked for Marriott International?") === "No");
check("UPS is on the resume -> not guessed", D("Are you currently employed by UPS?") === "__UNCERTAIN__");

const group = (legend, opts) => `<fieldset data-testid="checkbox-group"><legend>${legend} * required</legend>` +
  opts.map((o, i) => `<label><input type="checkbox" name="${legend.length}" value="${i}"> ${o}</label>`).join("") + `</fieldset>`;
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  log("\n=== Checkbox groups ===");
  const PR = { name: "Guadalupe Martinez", location: "Arlington, TX" };
  E.__setAnswerCtx({ resumeText: RESUME, profile: PR });
  await page.setContent(`<main>${group("Please indicate the shifts you are available to work.", ["AM", "PM", "Swing", "Grave"])}
    ${group("Please indicate the type of employment you are seeking.", ["Full Time", "Part Time", "Temporary", "Internship"])}<button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Guadalupe Martinez", PR, () => {});
  const ticked = await page.$$eval("fieldset", fs => fs.map(f => [...f.querySelectorAll("input:checked")].map(x => x.parentElement.textContent.trim())));
  check("shifts the rule cannot read -> all ticked (was blank)", ticked[0].length === 4, ticked[0]);
  check("type of employment -> Full Time + Part Time", ticked[1].join() === "Full Time,Part Time", ticked[1]);
} finally { await browser.close(); }

log("\n[HOTEL FORM TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
