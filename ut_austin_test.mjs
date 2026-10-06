// Answers a real University of Texas at Austin application got wrong.
//
// The live run stopped here. These questions fell through every rule to the AI
// option picker, which guessed - and each guess was a false statement:
//   "I have confirmed ... that I am eligible for this job."           -> No
//   "Are you 25 yrs or younger and were under the permanent managing
//    conservatorship of the Texas DFPS ...?" (foster care)            -> Yes
//   "Please select the racial category or categories ..."             -> ASIAN
//   "If you are related by blood or marriage ... their name"          -> the applicant's own name
//
// The application was abandoned before submission, but a similar form without
// the blocking gender question would have sent all of it.
import fs from "fs";
import OpenAI from "openai";
import dotenv from "dotenv";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";
dotenv.config();

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PR = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no",
             ethnicity: "decline", gender: "decline", veteran: "decline", disability: "yes" };
const YN = ["Yes", "No"];
const RACES = ["AMERICAN INDIAN OR ALASKA NATIVE (United States of America)", "ASIAN (United States of America)",
               "BLACK OR AFRICAN AMERICAN (United States of America)", "WHITE (United States of America)"];

log("=== The rules now answer these, instead of the AI guessing ===");
check('"I have confirmed ... I am eligible for this job" -> Yes',
  E.decideAnswer("I have confirmed to the best of my knowledge that I am eligible for this job.", YN, PR) === "Yes");
check('"I certify the information above is true and complete" -> Yes',
  E.decideAnswer("I certify that the information provided above is true and complete.", YN, PR) === "Yes");
const foster = "Are you 25 yrs or younger and were under the permanent managing conservatorship of the Texas Department of Family and Protective Services on the day preceding your 18th birthday?";
check("foster-care conservatorship -> No (never claims the status)", E.decideAnswer(foster, YN, PR) === "No", E.decideAnswer(foster, YN, PR));
check('"Were you ever in foster care?" -> No', E.decideAnswer("Were you ever in foster care?", YN, PR) === "No");
const race = E.decideAnswer("Please select the racial category or categories with which you most closely identify.", RACES, PR);
check('"racial category" is a race question, answered from the Dashboard', race === "decline", race);
check("  ...and with Asian on the Dashboard it is Asian",
  /^asian/i.test(E.decideAnswer("Please select the racial category or categories with which you most closely identify.", RACES, { ...PR, ethnicity: "Asian" })));

log("\n=== Guards: the new affirmation rule must not swallow admissions ===");
const conv = E.decideAnswer("I certify that I have never been convicted of a felony.", YN, PR);
check('"I certify that I have never been convicted" is NOT auto-Yes', conv !== "Yes", conv);
const conv2 = E.decideAnswer("I certify that I have never been convicted of a felony.", YN, { ...PR, criminalHistory: "yes" });
check("a client WITH a conviction is not certified as never convicted", conv2 === "No", conv2);
check("a client without one certifies it", E.decideAnswer("I certify that I have never been convicted of a felony.", YN, { ...PR, criminalHistory: "no" }) === "Yes");
check("a question containing not (not expunged) is not flipped", E.decideAnswer("Have you been convicted of a crime that has not been expunged?", YN, { ...PR, criminalHistory: "yes" }) === "Yes");
check("I do not use illegal drugs: a client who does is not certified clean", E.decideAnswer("I do not currently use illegal drugs.", YN, { ...PR, drugUse: "yes" }) === "No");

log("\n=== On the page ===");
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main>
    <fieldset><legend>Please select the racial category or categories with which you most closely identify. *</legend>
      ${RACES.map((r, i) => `<label><input type="radio" name="race" value="${i}"> ${r}</label>`).join("")}
    </fieldset>
    <label for="rel">If you are related by blood or marriage to anyone employed at UT, please provide their name</label>
    <input type="text" id="rel">
    <fieldset><legend>${foster} *</legend>
      <label><input type="radio" name="fos" value="y"> Yes</label><label><input type="radio" name="fos" value="n"> No</label>
    </fieldset>
    <button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", PR, () => {});
  const raceSel = await page.$eval('input[name="race"]:checked', e => e.parentElement.innerText.trim()).catch(() => "(none)");
  check("no race is picked when the Dashboard declines and the form offers no decline", raceSel === "(none)", raceSel);
  check("the relative's-name box does not get the applicant's name", !/stone/i.test(await page.inputValue("#rel")), await page.inputValue("#rel"));
  const fos = await page.$eval('input[name="fos"]:checked', e => e.parentElement.innerText.trim()).catch(() => "(none)");
  check("foster care answered No on the page", fos === "No", fos);
} finally {
  await browser.close();
}

log("\n=== The AI picker itself, on personal history no rule covers (real call) ===");
if (process.env.OPENAI_API_KEY) {
  E.__setAnswerCtx({ ai: new OpenAI({ apiKey: process.env.OPENAI_API_KEY }),
    resumeText: fs.existsSync("uploads/Stone Leiker Resume 2026.pdf") ? "Data analyst. Python, SQL, Tableau. M.S. Analytics." : "", profile: PR });
  const q1 = "Were you ever placed in a juvenile detention facility?";
  const i1 = await E.aiPickOption(q1, ["Yes", "No"]);
  check("AI does not claim a personal history the profile does not state", i1 === 1, ["Yes", "No"][i1]);
  const q2 = "Are you a member of a federally recognized tribe?";
  const i2 = await E.aiPickOption(q2, ["Yes", "No", "I prefer not to answer"]);
  check("AI does not claim a protected status - declines or says No", i2 !== 0, ["Yes", "No", "I prefer not to answer"][i2]);
  const q3 = "By checking this box I confirm the information in my application is accurate.";
  const i3 = await E.aiPickOption(q3, ["I confirm", "I do not confirm"]);
  check("AI affirms a confirmation about the application itself", i3 === 0, ["I confirm", "I do not confirm"][i3]);
} else log("  (no OPENAI_API_KEY - skipped)");

log("\n[UT AUSTIN TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
