// "Save and close" as the last resort.
//
// When an application cannot be completed - the form stops advancing, or the
// run throws - everything already typed used to be thrown away. Indeed keeps a
// draft if "Save and close" is pressed, so it gets pressed.
//
// The control under test is the real one from the application header:
//   <a>Save and close</a>   (top-right, next to the 50% progress bar)
//
// Local fixtures. Nothing is submitted.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const browser = await chromium.launch();
const page = await browser.newPage();
const JOB = { title: "Credit Analyst", url: "https://example.invalid/j/1" };
const CL = { name: "Stone Leiker" };

try {
  // The real header: a back arrow, "Save and close", a progress bar, then the
  // blocked question. Clicking Save and close marks the draft saved.
  const SCREEN = `<main>
    <a href="#" id="back">back</a>
    <a href="#" id="sc" onclick="document.getElementById('state').textContent='draft-saved';return false;">Save and close</a>
    <div>50%</div>
    <h1>Answer these questions from the employer</h1>
    <label for="yrs">How many years of Commercial Credit Anaylst experience do you have? *</label>
    <input type="text" id="yrs" required>
    <p id="err">Answer this question to continue.</p>
    <button id="cont">Continue</button>
    <div id="state">unsaved</div>
  </main>`;

  log("=== The fallback finds and clicks Indeed's 'Save and close' ===");
  await page.setContent(SCREEN);
  const r1 = { status: "unknown" };
  await E.saveAndCloseRecovery(page, page, null, r1, JOB, CL, () => {}, "Error");
  const state = await page.textContent("#state");
  check("the Save and close control was clicked", state === "draft-saved", state);
  check("the result records a save, not silence", /saved|validation/i.test(String(r1.status)), r1.status);

  log("\n=== It must never press Continue or Submit instead ===");
  await page.setContent(`<main>
    <a href="#" id="sc" onclick="document.getElementById('state').textContent='draft-saved';return false;">Save and close</a>
    <button onclick="document.getElementById('state').textContent='SUBMITTED'">Submit your application</button>
    <button onclick="document.getElementById('state').textContent='CONTINUED'">Continue</button>
    <div id="state">unsaved</div>
  </main>`);
  const r2 = { status: "unknown" };
  await E.saveAndCloseRecovery(page, page, null, r2, JOB, CL, () => {}, "Error");
  const state2 = await page.textContent("#state");
  check("it saved the draft", state2 === "draft-saved", state2);
  check("it did NOT submit the application", state2 !== "SUBMITTED", state2);
  check("it did NOT press Continue", state2 !== "CONTINUED", state2);

  log("\n=== A page with no save control is reported, not crashed on ===");
  await page.setContent(`<main><h1>Nothing to save here</h1><div id="state">unsaved</div></main>`);
  const r3 = { status: "unknown" };
  let threw = null;
  try { await E.saveAndCloseRecovery(page, page, null, r3, JOB, CL, () => {}, "Error"); }
  catch (e) { threw = e.message; }
  check("it did not throw", threw === null, threw);
  check("it recorded that no draft could be saved", /abandon|unconfirmed|unknown/i.test(String(r3.status)), r3.status);
} finally {
  await browser.close();
}

log("\n[SAVE AND CLOSE FALLBACK TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
