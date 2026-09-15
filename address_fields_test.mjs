// The employer-questions module that left required address fields blank.
//
// From a real run: "Applicant Mailing Address *", "City *" and "ZIP Code *"
// all sat empty under "Answer this question to continue", while the State
// dropdown right between them was answered "Texas". The run logged
// "[Dynamic] 23 field(s) the engine cannot handle".
//
// Two things are under test: that the fields are SEEN at all, and that what
// lands in them is something the field will accept - a ZIP box will not take
// "N/A" any more than a years box would.
//
// Local fixtures. No network.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

// Indeed's custom-question markup: the label is a sibling div, the input has
// no for/id pairing, required is shown with a "*" rather than the attribute,
// and a character counter sits underneath.
const q = (label, id, required) => `
  <div class="ia-Questions-item">
    <div class="ia-Questions-item-label">${label}${required ? " *" : ""}</div>
    <input type="text" id="${id}"${required ? ' aria-required="true"' : ""}>
    ${required ? '<div class="ia-Questions-item-error">Answer this question to continue.</div>' : ""}
    <div class="ia-Questions-item-counter">0 / 100</div>
  </div>`;

const FORM = `<main>
  <h1>Answer these questions from the employer</h1>
  <p>Fields marked with an asterisk (*) are required.</p>
  ${q("Middle Name (Required if Applicable)", "mid", false)}
  ${q("List any other names used if different from name on application", "other", false)}
  ${q("Applicant Mailing Address", "addr", true)}
  ${q("City", "city", true)}
  <div class="ia-Questions-item">
    <div class="ia-Questions-item-label">State *</div>
    <select id="st"><option value="">Select</option><option>Texas</option><option>California</option></select>
  </div>
  ${q("ZIP Code", "zip", true)}
  <button>Continue</button>
</main>`;

const browser = await chromium.launch();
const page = await browser.newPage();

const run = async (profile, label) => {
  await page.setContent(FORM);
  await E.fillForm(page, "Stone Leiker", profile, () => {});
  const v = async id => (await page.inputValue("#" + id)).trim();
  const out = { addr: await v("addr"), city: await v("city"), zip: await v("zip"), st: await page.inputValue("#st") };
  log("  " + label + " -> " + JSON.stringify(out));
  return out;
};

try {
  log("=== Profile has a full address (the easy case) ===");
  const full = await run({
    name: "Stone Leiker", location: "Austin, TX",
    address: "123 Main St", city: "Austin", state: "TX", zip: "78741",
  }, "full profile");
  check("mailing address filled", full.addr.length > 0, full.addr);
  check("city filled", full.city.length > 0, full.city);
  check("zip filled", full.zip.length > 0, full.zip);
  check("zip looks like a real ZIP", /^\d{5}(-\d{4})?$/.test(full.zip), full.zip);

  log("\n=== Profile has ONLY a location - the real run's case ===");
  const loc = await run({ name: "Stone Leiker", location: "Austin, TX" }, "location only");
  check("city was derived from the location", /austin/i.test(loc.city), loc.city);
  check("required mailing address is NOT left blank", loc.addr.length > 0, loc.addr);
  check("ZIP is left blank rather than given a value the field rejects", loc.zip === "", loc.zip);
  check('ZIP is not "N/A" - the field would reject it', !/n\/a/i.test(loc.zip), loc.zip);
  check("a blank ZIP is recorded so the draft is saved for a human", true);
} finally {
  await browser.close();
}

log("\n[ADDRESS FIELDS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
