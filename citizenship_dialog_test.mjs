// A live SmartApply question (SpaceX): "Please select if you are a (i) U.S.
// citizen or national, (ii) U.S. lawful, permanent resident ..." - a
// role=combobox that opens a role=dialog panel of plain buttons. No option was
// read, so it stayed on "Select an option". Answered from the Dashboard's new
// Citizenship status field.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const OPTS = ["U.S. citizen or national", "U.S. lawful, permanent resident (aka green card holder)",
              "Refugee under 8 U.S.C. § 1157", "Asylee under 8 U.S.C. § 1158", "Eligible to obtain the required authorizations from the U.S. Department of State"];
const Q = "Please select if you are a (i) U.S. citizen or national, (ii) U.S. lawful, permanent resident (aka green card holder), (iii) Refugee under 8 U.S.C. § 1157, (iv) Asylee under 8 U.S.C. § 1158, or (v) eligible to obtain the required authorizations from the U.S. Department of State. *";

log("=== From the Dashboard ===");
check("default (US Citizen Yes) -> U.S. citizen or national", OPTS[E.citizenshipOptionIndex(OPTS, { usCitizen: "yes" })] === OPTS[0]);
check("Citizenship status = resident -> green card", E.citizenshipOptionIndex(OPTS, { citizenshipStatus: "resident" }) === 1);
check("Citizenship status = asylee -> Asylee", E.citizenshipOptionIndex(OPTS, { citizenshipStatus: "asylee" }) === 3);
check("US Citizen No and nothing else set -> left for a person", E.citizenshipOptionIndex(OPTS, { usCitizen: "no" }) === -2);
check("a Yes/No question is not a status list", E.citizenshipOptionIndex(["Yes", "No"], {}) === -1);

const browser = await chromium.launch();
const page = await browser.newPage();
try {
  log("\n=== On the page: combobox + dialog panel ===");
  await page.setContent(`<main><span id="lq">${Q}</span>
    <div role="combobox" tabindex="0" aria-haspopup="dialog" aria-expanded="false" aria-controls="pop" aria-labelledby="lq" id="cb">Select an option</div>
    <div role="dialog" id="pop" style="display:none">${OPTS.map(o => `<button type="button">${o}</button>`).join("")}</div>
    <button>Continue</button></main>
    <script>
      const cb = document.getElementById('cb'), pop = document.getElementById('pop');
      cb.addEventListener('click', () => { pop.style.display = 'block'; cb.setAttribute('aria-expanded', 'true'); });
      pop.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { cb.textContent = b.textContent; pop.style.display = 'none'; cb.setAttribute('aria-expanded', 'false'); }));
    </script>`);
  const PR = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", citizenshipStatus: "citizen" };
  E.__setAnswerCtx({ resumeText: "x", profile: PR });
  await E.fillFormWithRescan(page, "Stone Leiker", PR, () => {});
  const shown = (await page.textContent("#cb")).trim();
  check("the pop-up panel's choice is read and clicked -> U.S. citizen or national", shown === OPTS[0], shown);
} finally { await browser.close(); }

log("\n[CITIZENSHIP DIALOG TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
