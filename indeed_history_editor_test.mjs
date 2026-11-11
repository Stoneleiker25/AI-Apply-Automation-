// Indeed's "Resume details" work-experience editor (live, Christopher Davis):
// Company was left blank ("no options showed") and the From / To Month and
// Year dropdowns were left on the placeholder. They now come from the
// Dashboard's Employment History.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const PR = { name: "Christopher Davis", location: "Dallas, TX",
  employmentHistory: "Dave & Buster's Entertainment Inc. | Janitor | 01/2023-11/2024\nSSC Services | Custodial Worker | 08/2021-08/2022" };
E.__setAnswerCtx({ resumeText: "Christopher Davis. Janitor.", profile: PR });

const months = ["January","February","March","April","May","June","July","August","September","October","November","December"];
check("From Month of entry 1 -> January", E.historySelectTarget("Month", 0, "", ["Month", ...months], PR) === 1);
check("To Year of entry 1 -> 2024", E.historySelectTarget("Year", 1, "", ["Year", "2025", "2024", "2023"], PR) === 2);
check("From Month of entry 2 -> August", E.historySelectTarget("Month", 2, "", ["Month", ...months], PR) === 8);
check("no history -> left alone", E.historySelectTarget("Month", 0, "", ["Month", ...months], {}) === -1);

const sel = (id, first, list) => '<label for="' + id + '">' + first + '</label><select id="' + id + '"><option value="">' + first + '</option>' + list.map(x => '<option>' + x + '</option>').join("") + '</select>';
const years = ["2025", "2024", "2023", "2022", "2021"];
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main><h2>Add work experience</h2>
    <label id="lt">Job title *</label><input role="combobox" aria-labelledby="lt" aria-expanded="false" aria-required="true" name="work-experience-title">
    <label id="lc">Company *</label><input role="combobox" aria-labelledby="lc" aria-expanded="false" aria-required="true" name="work-experience-company">
    <fieldset><legend>From</legend>${sel("fm", "Month", months)}${sel("fy", "Year", years)}</fieldset>
    <fieldset><legend>To</legend>${sel("tm", "Month", months)}${sel("ty", "Year", years)}</fieldset>
    <button>Save</button></main>`);
  await E.fillFormWithRescan(page, "Christopher Davis", PR, () => {});
  const v = id => page.inputValue(id);
  check("Job title -> Janitor", (await v('[name=work-experience-title]')) === "Janitor", await v('[name=work-experience-title]'));
  check("Company -> Dave & Buster's", (await v('[name=work-experience-company]')) === "Dave & Buster's Entertainment Inc.", await v('[name=work-experience-company]'));
  const t = async id => page.$eval("#" + id, s => s.options[s.selectedIndex].text);
  check("From Month -> January", (await t("fm")) === "January", await t("fm"));
  check("From Year -> 2023", (await t("fy")) === "2023", await t("fy"));
  check("To Month -> November", (await t("tm")) === "November", await t("tm"));
  check("To Year -> 2024", (await t("ty")) === "2024", await t("ty"));
} finally { await browser.close(); }
console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASS");
process.exit(fails ? 1 : 0);
