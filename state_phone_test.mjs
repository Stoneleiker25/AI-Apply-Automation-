// Indeed's address step, rebuilt from a live screen: "Country *" United States,
// then an UNLABELLED second dropdown (the State) left blank - "Choose an option
// to continue" - and a phone box that rejected "737-251-6007": "Phone number
// format must be between 6 and 15 digits, and can only contain numbers".
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const STATES = ["", "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Florida", "Georgia", "New York", "Texas", "Utah", "Washington"];
const COUNTRIES = ["Select", "Canada", "Georgia", "Mexico", "United Kingdom", "United States"];
const STONE = { name: "Stone Leiker", location: "Austin, TX", phone: "" };

log("=== Lists ===");
check("a list of US states is recognised", E.looksLikeStateList(STATES));
check("a country list (with Georgia in it) is not", !E.looksLikeStateList(COUNTRIES));
check("pickOptionIndex: states under a Country label -> Texas", STATES[E.pickOptionIndex("Country *", STATES, STONE)] === "Texas");

log("\n=== Phone numbers: digits only ===");
check("(737) 251-6007 -> 7372516007", E.cleanPhone("(737) 251-6007") === "7372516007");
check("+1 737-251-6007 -> 7372516007 (the +1 has its own box)", E.cleanPhone("+1 737-251-6007") === "7372516007");

const sel = (attrs, opts) => `<select ${attrs}>` + opts.map(o => `<option value="${o}">${o}</option>`).join("") + `</select>`;
const page_ = (phoneValue) => `<main>
  <label for="co">Country *</label>${sel('id="co" aria-required="true"', COUNTRIES)}
  ${sel('id="st" aria-label="Country" aria-required="true"', STATES)}
  <label for="ci">City *</label><input type="text" id="ci" value="Austin">
  <label for="cc">Country Code *</label>${sel('id="cc"', ["Select", "Canada (+1)", "United States (+1)"])}
  <label for="ph">Phone number *</label><input type="tel" id="ph" aria-required="true" value="${phoneValue}">
  <button>Continue</button></main>`;

const browser = await chromium.launch();
const page = await browser.newPage();
try {
  log("\n=== The page ===");
  E.__setAnswerCtx({ resumeText: "Stone Leiker  Austin, TX  (737) 251-6007  stoneleiker25@gmail.com", profile: STONE });
  E.__setResumeLinks([]);
  await page.setContent(page_(""));
  await E.fillForm(page, "Stone Leiker", STONE, () => {});
  const shown = id => page.$eval("#" + id, s => s.options[s.selectedIndex].text);
  check("Country -> United States", (await shown("co")) === "United States", await shown("co"));
  check("the unlabelled State dropdown -> Texas (was left blank)", (await shown("st")) === "Texas", await shown("st"));
  check("an empty phone box gets 7372516007 from the resume", (await page.inputValue("#ph")) === "7372516007", await page.inputValue("#ph"));

  await page.setContent(page_("737-251-6007"));
  await E.fillForm(page, "Stone Leiker", STONE, () => {});
  check('a number already there keeps its digits, loses the dashes', (await page.inputValue("#ph")) === "7372516007", await page.inputValue("#ph"));

  await page.setContent(page_("(737) 251-6007"));
  await E.fillForm(page, "Stone Leiker", { ...STONE, phone: "512-555-0199" }, () => {});
  check("a Dashboard phone still wins, as digits", (await page.inputValue("#ph")) === "5125550199", await page.inputValue("#ph"));
} finally {
  await browser.close();
}

log("\n[STATE + PHONE TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
