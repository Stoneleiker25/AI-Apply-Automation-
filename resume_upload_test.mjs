// "Resume upload failed" was a false alarm that cost the whole form.
//
// From a real run, repeatedly:
//     + Resume Attached: stone__stone_leiker.pdf
//     [VALIDATION FAILED] Step: Resume Upload  Reason: Resume upload failed
//     [Dynamic] 23 field(s) the engine cannot handle
// ...and the application then submitted successfully anyway.
//
// The check demanded that the native input still hold the file AND that the
// page echo the filename exactly. A React upload widget takes the file into
// its own state and clears the input, so the check failed on uploads that had
// worked - and it returned false, which abandoned every remaining field on the
// page. That is the damage: not the warning, the abort.
//
// Local fixtures. No network.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PROFILE = { name: "Stone Leiker", location: "Austin, TX", address: "123 Main St", zip: "78741", email: "s@example.com", phone: "5551234567" };

const browser = await chromium.launch();
const page = await browser.newPage();

// A resume step whose widget CLEARS the native input after taking the file -
// the exact shape that produced the false alarm - followed by the required
// questions that were being abandoned.
const FORM = (echoName) => `<main>
  <h1>Add a resume</h1>
  <input type="file" id="cv">
  <div id="shown">${echoName}</div>
  <div><div>Applicant Mailing Address *</div><input type="text" id="addr" aria-required="true"></div>
  <div><div>City *</div><input type="text" id="city" aria-required="true"></div>
  <div><div>ZIP Code *</div><input type="text" id="zip" aria-required="true"></div>
  <button>Continue</button>
  <script>
    // Framework-style: swallow the file and clear the native input.
    document.getElementById('cv').addEventListener('change', function () {
      setTimeout(() => { try { this.value = ''; } catch (e) {} }, 50);
    });
  </script>
</main>`;

try {
  log("=== Widget clears the input, page shows a DIFFERENT display name ===");
  // Nothing the old check could match: input cleared, and the page shows a
  // prettified name rather than the raw filename.
  await page.setContent(FORM("Stone Leiker - Resume.pdf"));
  await E.fillForm(page, "Stone Leiker", PROFILE, () => {});
  const a1 = await page.inputValue("#addr"), c1 = await page.inputValue("#city"), z1 = await page.inputValue("#zip");
  check("mailing address was still filled", a1.trim().length > 0, a1);
  check("city was still filled", c1.trim().length > 0, c1);
  check("ZIP was still filled", z1.trim().length > 0, z1);
  check("the form was NOT abandoned after the resume step", [a1, c1, z1].every(v => v.trim()), { a1, c1, z1 });

  log("\n=== Page echoes the filename loosely (underscores, no extension) ===");
  await page.setContent(FORM("stone stone leiker"));
  await E.fillForm(page, "Stone Leiker", PROFILE, () => {});
  const z2 = await page.inputValue("#zip");
  check("fields after the resume step are filled", z2.trim().length > 0, z2);

  log("\n=== A page with no file input at all still fills normally ===");
  await page.setContent(`<main>
    <div><div>City *</div><input type="text" id="city" aria-required="true"></div>
    <div><div>ZIP Code *</div><input type="text" id="zip" aria-required="true"></div>
    <button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", PROFILE, () => {});
  check("city filled", (await page.inputValue("#city")).trim().length > 0);
  check("zip filled", (await page.inputValue("#zip")).trim().length > 0);
} finally {
  await browser.close();
}

log("\n[RESUME UPLOAD TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
