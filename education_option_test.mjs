// "Highest level of education" dropdowns pick the applicant's OWN level - not
// the first option that names any level ("Less than high school" was chosen
// for a high-school graduate, Guadalupe).
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const ai = { chat: { completions: { create: async () => ({ choices: [{ message: { content: "0" } }] }) } } };

async function pick(options, profile, resumeText) {
  E.__setAnswerCtx({ ai, resumeText, profile });
  const b = await chromium.launch(); const p = await b.newPage();
  await p.setContent(`<main><div class="q"><label for="edu">What is your highest level of education? *</label><select id="edu" required><option value="">Select</option>${options.map(o => "<option>" + o + "</option>").join("")}</select></div><button>Continue</button></main>`);
  await E.fillFormWithRescan(p, "Test", profile, () => {});
  const got = await p.$eval("#edu", x => x.selectedIndex > 0 ? x.options[x.selectedIndex].text : "(left blank)");
  await b.close();
  return got;
}
const LIST = ["Less than high school", "High school diploma or GED", "Associate degree", "Bachelor's degree", "Master's degree"];

check("high school on the resume -> High school diploma (not 'Less than')", (await pick(LIST, {}, "EDUCATION Austin High School - High school diploma 2010")) === "High school diploma or GED");
check("nothing anywhere -> High school diploma", (await pick(LIST, {}, "UPS package handler 2020-2025")) === "High school diploma or GED");
check("Dashboard says Bachelor's -> Bachelor's", (await pick(LIST, { education: "Bachelor's degree" }, "")) === "Bachelor's degree");
check("Bachelor's listed FIRST, applicant has high school -> not Bachelor's",
  (await pick(["Bachelor's degree", "Some college", "High school diploma", "Less than high school"], {}, "Education: GED")) === "High school diploma");
check("no exact level listed -> highest one not above it",
  (await pick(["Less than high school", "High school", "Bachelor's degree"], { education: "Associate degree" }, "")) === "High school");
check("only 'some high school' style options -> left blank, never guessed",
  (await pick(["Some high school", "Less than high school"], {}, "High school diploma")) === "(left blank)");

console.log("[EDUCATION OPTION TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
