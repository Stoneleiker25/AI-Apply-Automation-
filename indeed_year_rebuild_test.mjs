// Reproduces the live Indeed "Add work experience" page (Test new / Newmark):
// End-date Year only becomes usable after End-date Month is picked, and the
// optional Description box sits in the same block.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";
const PR = { name: "Test New", location: "Austin, TX",
  employmentHistory: "Harris County | Financial Analyst III (Human Resources & Risk Management) | 04/2024 – 03/2025\nSign Empowerment | Financial Analyst (Contract) | 06/2023 – 05/2024" };
E.__setAnswerCtx({ resumeText: "Test New. Financial Analyst III at Harris County.", profile: PR });
const months = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const years = ["2026","2025","2024","2023","2022","2021"];
const sel = (id, first, list, extra) => '<label for="' + id + '">' + first + '</label><select id="' + id + '" ' + (extra || '') + '><option value="">' + first + '</option>' + list.map(x => '<option>' + x + '</option>').join("") + '</select>';
const b = await chromium.launch(); const page = await b.newPage();
await page.setContent(`<main><h2>Add work experience</h2>
  <label id="lt">Job title *</label><input role="combobox" aria-labelledby="lt" aria-expanded="false" aria-required="true" name="work-experience-title">
  <label id="lc">Company *</label><input role="combobox" aria-labelledby="lc" aria-expanded="false" aria-required="true" name="work-experience-company">
  <label for="city">City, state</label><input id="city" name="work-experience-city">
  <label><input type="checkbox" id="cur"> I currently work here</label>
  <div><div>Start date</div>${sel("fm", "Month", months)}${sel("fy", "Year", years)}</div>
  <div><div>End date</div>${sel("tm", "Month", months)}${sel("ty", "Year", years, "disabled")}</div>
  <label for="desc">Description</label><textarea id="desc"></textarea>
  <button>Save</button></main>
  <script>document.getElementById('tm').addEventListener('change', () => { const ty = document.getElementById('ty'); ty.disabled = false; ty.innerHTML = '<option value=\"\">Year</option>' + ['2025','2026'].map(y => '<option value=\"y' + y + '\">' + y + '</option>').join(''); });</script>`);
const logs = [];
await E.fillFormWithRescan(page, "Test New", PR, m => logs.push(m));
const t = async id => page.$eval("#" + id, s => s.selectedIndex > 0 ? s.options[s.selectedIndex].text : "(empty)");
let fails = 0; const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
check("title", (await page.inputValue('[name=work-experience-title]')).startsWith("Financial Analyst III"));
check("company", (await page.inputValue('[name=work-experience-company]')) === "Harris County");
check("start April 2024", (await t("fm")) === "April" && (await t("fy")) === "2024");
check("end March 2025 after the Year list is rebuilt", (await t("tm")) === "March" && (await t("ty")) === "2025", [await t("tm"), await t("ty")]);

await b.close();
console.log("[YEAR REBUILD TEST] failures=" + fails); process.exit(fails ? 1 : 0);

