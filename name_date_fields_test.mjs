// A live SimplyHired -> SmartApply form: "First and Last Name" got "Leiker",
// "Today's Date" (an <input> with no type) was never seen, "Company Phone" got
// the applicant's own number, and "Summary of experience" got "5". Plus every
// other name/signature box, which must all match the client's name.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PR = { name: "Stone Leiker", location: "Austin, TX", phone: "5125578272", email: "stoneleiker25@gmail.com" };
const fakeAI = { chat: { completions: { create: async () => ({ choices: [{ message: { content: "Five years building SQL and Tableau reporting for finance teams." } }] }) } } };
E.__setAnswerCtx({ ai: fakeAI, resumeText: "Stone Leiker. Data analyst, 2018 - Present. SQL, Python, Tableau.", profile: PR });

const today = new Date(), pad = n => String(n).padStart(2, "0");
const US = pad(today.getMonth() + 1) + "/" + pad(today.getDate()) + "/" + today.getFullYear();

const box = (id, label, extra) => `<label for="${id}">${label}</label><input ${extra == null ? 'type="text"' : extra} id="${id}" aria-required="true">`;
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main>
    ${box("fl", "First and Last Name *")}
    ${box("sig", "Signature *")}
    ${box("esig", "Electronic Signature (type your full legal name) *")}
    ${box("full", "Full Name *")}
    ${box("fn", "First Name *")}
    ${box("ln", "Last Name *")}
    ${box("td", "Today's Date *", 'placeholder="MM/DD/YYYY"')}
    <label for="cp">Company Phone</label><input type="text" id="cp">
    ${box("ph", "Primary Phone Number *", 'type="tel"')}
    ${box("se", "Summary of experience *")}
    ${box("yrs", "How many years of SQL experience do you have? *", 'type="number"')}
    <button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Stone Leiker", PR, () => {});
  const v = id => page.inputValue("#" + id);
  log("=== Names and signatures ===");
  check("First and Last Name -> Stone Leiker (was Leiker)", (await v("fl")) === "Stone Leiker", await v("fl"));
  check("Signature -> Stone Leiker", (await v("sig")) === "Stone Leiker", await v("sig"));
  check("Electronic signature (full legal name) -> Stone Leiker", (await v("esig")) === "Stone Leiker", await v("esig"));
  check("Full Name -> Stone Leiker", (await v("full")) === "Stone Leiker", await v("full"));
  check("First Name -> Stone", (await v("fn")) === "Stone", await v("fn"));
  check("Last Name -> Leiker", (await v("ln")) === "Leiker", await v("ln"));
  log("\n=== The rest of that form ===");
  check("Today's Date (an input with no type) -> today", (await v("td")) === US, await v("td"));
  check("Company Phone is left alone (not the applicant's number)", (await v("cp")) === "", await v("cp"));
  check("the applicant's own phone still filled", (await v("ph")) === "5125578272", await v("ph"));
  check('"Summary of experience" gets a written answer, not a number', /[a-z]{4,}/i.test(await v("se")), await v("se"));
  check("a real years question still gets a number", /^\d+$/.test(await v("yrs")), await v("yrs"));
} finally { await browser.close(); }

log("\n[NAME + DATE FIELDS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
