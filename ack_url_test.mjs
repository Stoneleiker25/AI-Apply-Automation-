// Live Indeed form (Avenue5): a CCPA notice, then a REQUIRED text box labelled
// only with the privacy-policy link (0 / 40). It was left blank.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";
let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const PR = { name: "Christopher Davis", location: "Dallas, TX" };
E.__setAnswerCtx({ resumeText: "Christopher Davis. Janitor.", profile: PR });
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main><p>Under the California Consumer Privacy Act ("CCPA"), Avenue5 Residential LLC is required to inform California residents ... Click the link below to view our privacy policy.</p>
    <label for="a">https://www.avenue5.com/privacy-policy *</label><input id="a" type="text" aria-required="true"><div><span>0 / 40</span></div>
    <label for="w">Website</label><input id="w" type="text">
    <button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Christopher Davis", PR, () => {});
  const a = await page.inputValue("#a");
  check('policy-link box -> "I acknowledge"', a === "I acknowledge", a);
  check("fits the 40-character limit", a.length <= 40);
  check("a plain Website box is not touched", (await page.inputValue("#w")) === "", await page.inputValue("#w"));
} finally { await browser.close(); }
console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASS");
process.exit(fails ? 1 : 0);
