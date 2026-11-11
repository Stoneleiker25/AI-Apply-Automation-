// A live SimplyHired -> SmartApply work-experience page: "Company Name" and
// "Job Title" got "N/A" and "Start Date" got two weeks from today. They now come
// from the Dashboard's Employment History, one entry per block.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PR = { name: "Stone Leiker", location: "Austin, TX",
  employmentHistory: "Harris County | Financial Analyst III (Human Resources & Risk Management) | 04/2024-03/2025\nSign Empowerment | Financial Analyst (Contract) | 06/2023-05/2024\nWhole Foods Corporate Headquarters | Data Specialist (Contract) | 11/2021-06/2023" };
E.__setAnswerCtx({ resumeText: "Stone Leiker. Financial analyst.", profile: PR });

check("history lines are read", E.historyEntries(PR).length === 3 && E.historyEntries(PR)[0].company === "Harris County");
check('junk like "FDS" is ignored', E.historyEntries({ employmentHistory: "FDS" }).length === 0);

const block = n => `<div class="job"><label for="c${n}">Company Name *</label><input id="c${n}" aria-required="true">
  <label for="t${n}">Job Title *</label><input id="t${n}" aria-required="true">
  <label for="s${n}">Start Date *</label><input id="s${n}" placeholder="MM/DD/YYYY" aria-required="true">
  <label for="e${n}">End Date</label><input id="e${n}" placeholder="MM/DD/YYYY"></div>`;
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main><p>Do you currently work here?</p>${block(1)}${block(2)}
    <label for="av">Available start date *</label><input id="av" placeholder="MM/DD/YYYY" aria-required="true"><button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Stone Leiker", PR, () => {});
  const v = id => page.inputValue("#" + id);
  check("block 1 Company Name -> Harris County (was N/A)", (await v("c1")) === "Harris County", await v("c1"));
  check("block 1 Job Title -> Financial Analyst III ...", /^Financial Analyst III/.test(await v("t1")), await v("t1"));
  check("block 1 Start Date -> 04/01/2024 (was 2 weeks from today)", (await v("s1")) === "04/01/2024", await v("s1"));
  check("block 1 End Date -> 03/01/2025", (await v("e1")) === "03/01/2025", await v("e1"));
  check("block 2 Company Name -> Sign Empowerment", (await v("c2")) === "Sign Empowerment", await v("c2"));
  check("block 2 Job Title -> Financial Analyst (Contract)", (await v("t2")) === "Financial Analyst (Contract)", await v("t2"));
  const in14 = new Date(); in14.setDate(in14.getDate() + 14);
  const pad = n => String(n).padStart(2, "0");
  check("an AVAILABLE start date still gets 2 weeks", (await v("av")) === pad(in14.getMonth() + 1) + "/" + pad(in14.getDate()) + "/" + in14.getFullYear(), await v("av"));

  E.__setAnswerCtx({ resumeText: "x", profile: { name: "Sam" } });
  await page.setContent(`<main>${block(9)}<button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Sam Lee", { name: "Sam Lee", employmentHistory: "FDS" }, () => {});
  check('no history on the Dashboard -> Company Name left blank, never "N/A"', (await v("c9")) === "", await v("c9"));
} finally { await browser.close(); }

log("\n[WORK HISTORY TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
