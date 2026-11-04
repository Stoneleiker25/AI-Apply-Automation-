// Indeed's contact step - the two fields its "flagged control" line named in a
// live run: <input name="location-address"> and <input name="location-postal-code">.
// Street address and ZIP come from EACH client's own Dashboard. Nothing is built
// in: a client with none on the Dashboard gets a blank box (and a log line),
// never another client's ZIP.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PAGE = `<main><h1>Add your contact information</h1>
  <label for="a">Street address *</label><input type="text" id="a" name="location-address" aria-required="true">
  <label for="c">City, state *</label><input type="text" id="c" name="location-city" value="Austin, TX">
  <label for="z">ZIP code *</label><input type="text" id="z" name="location-postal-code" aria-required="true">
  <button>Continue</button></main>`;

const browser = await chromium.launch();
const page = await browser.newPage();
const fill = async pr => {
  E.__setAnswerCtx({ resumeText: "x", profile: pr });
  await page.setContent(PAGE);
  const lines = [];
  await E.fillForm(page, pr.name, pr, m => lines.push(m));
  return { addr: await page.inputValue("#a"), zip: await page.inputValue("#z"), lines };
};
try {
  const stone = await fill({ name: "Stone Leiker", location: "Austin, TX", address: "311 Bowie St", zip: "78701" });
  check("Stone: street address from his Dashboard", stone.addr === "311 Bowie St", stone.addr);
  check("Stone: ZIP from his Dashboard", stone.zip === "78701", stone.zip);

  const other = await fill({ name: "Maria Lopez", location: "Dallas, TX", address: "500 Main St", zip: "75201" });
  check("another client gets HER address, not Stone's", other.addr === "500 Main St", other.addr);
  check("...and her ZIP", other.zip === "75201", other.zip);

  const none = await fill({ name: "Sam Lee", location: "Houston, TX" });
  check("no ZIP on the Dashboard: the box stays blank (nothing invented)", none.zip === "", none.zip);
  check("...and the log says why", none.lines.some(l => /ZIP\/postal code is not set in the Dashboard/.test(l)), none.lines.filter(l => /ZIP/.test(l)));
} finally {
  await browser.close();
}

log("\n[DASHBOARD ADDRESS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
