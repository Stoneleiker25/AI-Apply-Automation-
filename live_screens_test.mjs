// The two screens that stalled a real application, rebuilt as fixtures.
//
// Screen 1 - "Answer these questions from the employer" (BankVista Credit
// Analyst). The commute radio was answered Yes, but the REQUIRED text box
// "How many years of Commercial Credit Anaylst experience do you have?" was
// left empty, so Continue stayed blocked. Note the employer's own typo
// ("Anaylst") - the engine must not depend on the word being spelled right.
//
// Screen 2 - "Voluntary self identification questions from the employer"
// (Form CC-305). Both "Your Name *" and "Today's Date *" were left empty.
// Neither needs the AI: the name is on the Dashboard profile and a signature
// date is simply today.
//
// Runs against the MAIN folder's engine. Local fixtures, no network.

import { chromium } from "playwright";
const ENGINE = "./automation.js";
const { __testables: E } = await import(ENGINE);

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PROFILE = {
  name: "Stone Leiker",
  location: "Austin, TX",
  email: "stoneleiker25@gmail.com",
  phone: "5123688090",
  usCitizen: "yes",
};

const browser = await chromium.launch();
const page = await browser.newPage();

try {
  log("=== Screen 1: employer questions (Credit Analyst) ===");
  await page.setContent(`<main>
    <h1>Answer these questions from the employer</h1>
    <p>Fields marked with (*) are required.</p>
    <fieldset>
      <legend>Will you be able to reliably commute to Waite Park, MN 56387 for this job? *</legend>
      <label><input type="radio" name="commute" value="Yes"> Yes</label>
      <label><input type="radio" name="commute" value="No"> No</label>
    </fieldset>
    <label for="yrs">How many years of Commercial Credit Anaylst experience do you have? *</label>
    <input type="text" id="yrs" required>
    <button>Continue</button>
  </main>`);

  await E.fillForm(page, "Stone Leiker", PROFILE, () => {});

  const yrs = await page.inputValue("#yrs");
  const commute = await page.$eval('input[name="commute"]:checked', e => e.value).catch(() => null);

  check("the commute radio was answered Yes", commute === "Yes", commute);
  check("the required years box is NOT empty", String(yrs).trim() !== "", yrs);
  check("the years box holds a plain number", /^\d+$/.test(String(yrs).trim()), yrs);
  check('the years box is not "N/A"', !/n\/a/i.test(String(yrs)), yrs);

  log("\n=== Screen 2: voluntary self-identification (Form CC-305) ===");
  await page.setContent(`<main>
    <h1>Voluntary self identification questions from the employer</h1>
    <h2>Voluntary Self-Identification of Disability</h2>
    <p>Form CC-305 OMB Control Number 1250-0005 Expires 07/31/2029</p>
    <label for="nm">Your Name *</label>
    <input type="text" id="nm" required>
    <label for="dt">Today's Date *</label>
    <input type="text" id="dt" placeholder="MM/DD/YYYY" required>
    <button>Continue</button>
  </main>`);

  await E.fillForm(page, "Stone Leiker", PROFILE, () => {});

  const nm = await page.inputValue("#nm");
  const dt = await page.inputValue("#dt");

  check('"Your Name" was filled from the profile', String(nm).trim().length > 0, nm);
  check("it is the applicant's actual name", /stone/i.test(String(nm)), nm);
  check('"Today\'s Date" was filled', String(dt).trim().length > 0, dt);
  check("the date is in MM/DD/YYYY form", /^\d{2}\/\d{2}\/\d{4}$/.test(String(dt).trim()), dt);

  const today = new Date();
  const mm = String(today.getMonth() + 1).padStart(2, "0");
  const dd = String(today.getDate()).padStart(2, "0");
  check("the signature date is today", String(dt).startsWith(mm + "/" + dd), { got: dt, expected: mm + "/" + dd });

  log("\n=== The same screen with a native date picker ===");
  await page.setContent(`<main>
    <label for="nm2">Your Name *</label><input type="text" id="nm2" required>
    <label for="dt2">Today's Date *</label><input type="date" id="dt2" required>
    <button>Continue</button>
  </main>`);
  await E.fillForm(page, "Stone Leiker", PROFILE, () => {});
  const dt2 = await page.inputValue("#dt2");
  check("native date input was filled too", /^\d{4}-\d{2}-\d{2}$/.test(String(dt2)), dt2);
} finally {
  await browser.close();
}

log("\n[LIVE SCREENS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
