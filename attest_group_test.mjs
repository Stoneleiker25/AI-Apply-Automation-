// "Self Attestation is required. I certify that I have read and understand ...
// the information on my application" - a REQUIRED checkbox group left blank in
// a live SimplyHired run: the word "application" sent it to the
// software/skills list rule, and the client's Skills held test junk.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const group = (legend, opts) => `<main><fieldset data-testid="checkbox-group"><legend>${legend} * required</legend>` +
  opts.map((o, i) => `<label><input type="checkbox" name="g" value="${i}"> ${o}</label>`).join("") + `</fieldset><button>Continue</button></main>`;
const ATTEST = "Self Attestation is required. I certify that I have read and understand the statements above and that the information on my application is true and complete.";
const PR = { name: "Stone Leiker", skills: "FADS", software: "" };

const browser = await chromium.launch();
const page = await browser.newPage();
const ticked = () => page.$$eval("fieldset input:checked", xs => xs.map(x => x.parentElement.textContent.trim()));
const run = async (legend, opts, pr) => {
  E.__setAnswerCtx({ resumeText: "Data analyst.", profile: pr || PR });
  await page.setContent(group(legend, opts));
  await E.fillFormWithRescan(page, "Stone Leiker", pr || PR, () => {});
  return ticked();
};
try {
  check('the attestation with an "I certify" box is ticked (was left blank)', (await run(ATTEST, ["I certify"])).length === 1);
  check("...with a single Yes box", (await run(ATTEST, ["Yes"])).join() === "Yes");
  { const t = await run(ATTEST, ["I have read and understand", "I do not agree"]); check('..."I have read and understand" among other options', t.join() === "I have read and understand", t); }
  { const t = await run(ATTEST, ["I agree", "I do not agree"]); check("a refusal option is never ticked, the agreement is", t.join() === "I agree", t); }
  const sw = await run("Which software applications have you used?", ["Excel", "Tableau", "SAP"], { ...PR, software: "Tableau" });
  check("a real software list still follows the Dashboard", sw.join() === "Tableau", sw);
} finally {
  await browser.close();
}

log("\n[ATTESTATION GROUP TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
