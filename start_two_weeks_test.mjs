// "When are you available to start?" - 2 weeks, always, unless the Dashboard's
// Start date or Notice period says otherwise. Also: Address Line 2 is never a
// second copy of the street address.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PR = { name: "Stone Leiker", location: "Austin, TX", address: "311 Bowie St", zip: "78701" };
E.__setAnswerCtx({ resumeText: "Data analyst 2018 - Present", profile: PR });
const D = (q, o, pr) => E.decideAnswer(q, o, pr || PR);

log("=== Choices ===");
check("radio: 2 weeks among others", D("When are you available to start? *", ["Immediately", "2 weeks", "1 month", "Other"]) === "2 weeks");
check('radio: "Two weeks notice"', D("What is your notice period?", ["None", "One week", "Two weeks notice", "30 days"]) === "Two weeks notice");
check("no 2-weeks choice -> the nearest, never Immediately", D("How soon can you start?", ["Immediately", "1-3 weeks", "1 month+"]) === "1-3 weeks");
check("dropdown: 2 weeks", ["Select", "Immediately", "Within 2 weeks", "30 days"][E.pickOptionIndex("Earliest start date", ["Select", "Immediately", "Within 2 weeks", "30 days"], PR)] === "Within 2 weeks");
check("a Dashboard notice period still wins", D("What is your notice period?", ["Immediately", "2 weeks", "1 month"], { ...PR, noticePeriod: "1 month" }) !== "2 weeks");

const today = new Date(); const in14 = new Date(); in14.setDate(in14.getDate() + 14);
const pad = n => String(n).padStart(2, "0"); const us = d => pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + "/" + d.getFullYear();

const browser = await chromium.launch();
const page = await browser.newPage();
try {
  log("\n=== Boxes ===");
  await page.setContent(`<main>
    <label for="w">When can you start? *</label><input type="text" id="w" aria-required="true">
    <label for="n">Notice period *</label><input type="text" id="n" aria-required="true">
    <label for="d">Available start date *</label><input type="text" id="d" placeholder="MM/DD/YYYY" aria-required="true">
    <label for="a1">Address Line 1 *</label><input type="text" id="a1" aria-required="true">
    <label for="a2">Address Line 2</label><input type="text" id="a2">
    <button>Continue</button></main>`);
  await E.fillFormWithRescan(page, "Stone Leiker", PR, () => {});
  const v = id => page.inputValue("#" + id);
  check("When can you start? -> 2 weeks", (await v("w")) === "2 weeks", await v("w"));
  check("Notice period -> 2 weeks", (await v("n")) === "2 weeks", await v("n"));
  check("Available start date -> 2 weeks from today", (await v("d")) === us(in14), await v("d"));
  check("Address Line 1 -> street", (await v("a1")) === "311 Bowie St", await v("a1"));
  check("Address Line 2 -> blank, not a second copy", (await v("a2")) === "", await v("a2"));
} finally { await browser.close(); }

log("\n[START 2 WEEKS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
