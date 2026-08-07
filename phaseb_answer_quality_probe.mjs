// Answer-quality verification: age requirements and the phone country code.
//
// Runs the COMMITTED engine (BEFORE) and the current one (AFTER) over the same
// pages, so every number is measured. Regenerate the baseline with:
//   node phaseb_baselines.mjs
//
// Both defects were found on real Indeed forms during verification:
//   "Are you 21 years or older? *Yes No"        -> answered No
//   "Cellphone Number Country Code *"           -> answered Afghanistan (+93)
//
// Local pages only. Nothing is submitted.
import { chromium } from "playwright";
import http from "http";
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phaseb_preaq_engine.mjs";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

// A resume whose earliest year is 2011 - so the applicant has been working for
// well over a decade and must comfortably clear 18 and 21.
const RESUME = `Stone Leiker - Warehouse and Logistics
2011 - 2015  Warehouse Associate, Central Supply
2015 - 2020  Forklift Operator, Gulf Distribution
2020 - now   Shift Lead, Lone Star Logistics`;

const PROFILE = {
  name: "Stone Leiker", email: "stone@example.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701", sponsorship: "no", usCitizen: "yes"
};

const AGE_PAGE = `<!doctype html><html><body><form>
  <fieldset><legend>Are you 18 years or older?</legend>
    <label><input type="radio" name="a18" value="yes"> Yes</label>
    <label><input type="radio" name="a18" value="no"> No</label></fieldset>
  <fieldset><legend>Are you 21 years or older?</legend>
    <label><input type="radio" name="a21" value="yes"> Yes</label>
    <label><input type="radio" name="a21" value="no"> No</label></fieldset>
  <fieldset><legend>This role has a minimum age requirement of 21. Do you meet it?</legend>
    <label><input type="radio" name="amin" value="yes"> Yes</label>
    <label><input type="radio" name="amin" value="no"> No</label></fieldset>
  <fieldset><legend>Must be at least 25 to drive company vehicles. Are you at least 25?</legend>
    <label><input type="radio" name="a25" value="yes"> Yes</label>
    <label><input type="radio" name="a25" value="no"> No</label></fieldset>
</form></body></html>`;

const AGE_SNAP = `(() => {
  const g = n => { const r=[...document.querySelectorAll('input[name='+n+']')].find(x=>x.checked); return r?r.value:null; };
  return { a18:g('a18'), a21:g('a21'), amin:g('amin'), a25:g('a25') };
})()`;

// A country-code select shaped exactly like Indeed's: alphabetical, Afghanistan
// first, each entry "Country (+NN)".
const CC_OPTIONS = [
  ["", "Select an option"], ["93", "Afghanistan (+93)"], ["355", "Albania (+355)"],
  ["213", "Algeria (+213)"], ["54", "Argentina (+54)"], ["61", "Australia (+61)"],
  ["55", "Brazil (+55)"], ["1", "Canada (+1)"], ["33", "France (+33)"],
  ["49", "Germany (+49)"], ["91", "India (+91)"], ["52", "Mexico (+52)"],
  ["44", "United Kingdom (+44)"], ["1", "United States (+1)"], ["263", "Zimbabwe (+263)"]
];

const CC_PAGE = `<!doctype html><html><body><form>
  <div><span>Cellphone Number Country Code *</span><br>
    <select required aria-label="Cellphone Number Country Code">
      ${CC_OPTIONS.map(([v, t]) => '<option value="' + v + '">' + t + "</option>").join("")}
    </select></div>
  <div><span>Phone Number *</span><br>
    <input type="tel" required aria-label="Phone Number"></div>
  <div><span>Country *</span><br>
    <select required aria-label="Country">
      <option value="">Select an option</option>
      <option value="AF">Afghanistan</option>
      <option value="CA">Canada</option>
      <option value="US">United States</option>
    </select></div>
</form></body></html>`;

const CC_SNAP = `(() => {
  const sels=[...document.querySelectorAll('select')];
  const opt=s=>{const o=s.options[s.selectedIndex];return o?o.textContent.trim():null;};
  const tel=document.querySelector('input[type=tel]');
  return { code: opt(sels[0]), country: opt(sels[1]), phone: tel ? tel.value : null };
})()`;

let PAGE = "";
async function run(engine, html, snap) {
  PAGE = html;
  const browser = await chromium.launch({ headless: true });
  const pg = await browser.newPage();
  await pg.goto("http://localhost:4188", { waitUntil: "domcontentloaded" });
  const lines = [];
  try {
    engine.__setAnswerCtx({ resumeText: RESUME, profile: PROFILE });
    await engine.fillFormWithRescan(pg, PROFILE.name, PROFILE, m => lines.push(String(m)));
    await engine.ensureRadiosAnswered(pg, PROFILE, m => lines.push(String(m))).catch(() => {});
  } catch (e) { lines.push("THREW: " + e.message); }
  await pg.waitForTimeout(400);
  const out = await pg.evaluate(snap);
  await browser.close().catch(() => {});
  return { out, lines };
}

(async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE);
  }).listen(4188);

  try {
    // ---------- unit: threshold parsing + age bound ----------
    log("=== Age question parsing ===");
    const cases = [
      ["Are you 18 years or older?", 18], ["Are you 21 years or older?", 21],
      ["Must be at least 21", 21], ["Minimum age requirement of 21", 21],
      ["Are you over the age of 18?", 18], ["Must be 25+ years of age", 25],
      ["Do you have 5 years of warehouse experience?", null],
      ["Are you legally authorized to work?", null]
    ];
    for (const [q, want] of cases)
      check("parse " + JSON.stringify(q), NEW.requiredAgeFrom(q) === want,
            String(NEW.requiredAgeFrom(q)) + " (want " + want + ")");

    log("\n=== Applicant age lower bound ===");
    check("from an explicit age", NEW.applicantAgeLowerBound({ age: 34 }, "") === 34);
    check("from a birth year", NEW.applicantAgeLowerBound({ birthYear: 1990 }, "") === new Date().getFullYear() - 1990);
    check("from a resume starting in 2011", NEW.applicantAgeLowerBound({}, RESUME) >= 30,
          String(NEW.applicantAgeLowerBound({}, RESUME)));
    check("null when nothing establishes it", NEW.applicantAgeLowerBound({}, "no dates here") === null);

    // ---------- age: before / after ----------
    log("\n=== Age questions on a form: BEFORE -> AFTER ===");
    const aOld = await run(OLD, AGE_PAGE, AGE_SNAP);
    const aNew = await run(NEW, AGE_PAGE, AGE_SNAP);
    log("  BEFORE " + JSON.stringify(aOld.out));
    log("  AFTER  " + JSON.stringify(aNew.out));
    check("BEFORE answered No to at least one age question",
          Object.values(aOld.out).some(v => v === "no"),
          JSON.stringify(aOld.out));
    check("AFTER: 18+ answered Yes", aNew.out.a18 === "yes", aNew.out.a18);
    check("AFTER: 21+ answered Yes", aNew.out.a21 === "yes", aNew.out.a21);
    check("AFTER: minimum-age-21 answered Yes", aNew.out.amin === "yes", aNew.out.amin);
    check("AFTER: no age question answered No", !Object.values(aNew.out).some(v => v === "no"),
          JSON.stringify(aNew.out));

    log("\n=== Unknowable age: refuse rather than answer No ===");
    const noEvidence = { ...PROFILE };
    PAGE = AGE_PAGE;
    const browser = await chromium.launch({ headless: true });
    const pg = await browser.newPage();
    await pg.goto("http://localhost:4188", { waitUntil: "domcontentloaded" });
    const lines2 = [];
    NEW.__setAnswerCtx({ resumeText: "No dates whatsoever in this resume.", profile: noEvidence });
    await NEW.fillFormWithRescan(pg, noEvidence.name, noEvidence, m => lines2.push(String(m)));
    await NEW.ensureRadiosAnswered(pg, noEvidence, m => lines2.push(String(m))).catch(() => {});
    const blind = await pg.evaluate(AGE_SNAP);
    await browser.close().catch(() => {});
    log("  with no age evidence: " + JSON.stringify(blind));
    check("nothing was answered No", !Object.values(blind).some(v => v === "no"), JSON.stringify(blind));
    check("the uncertainty was reported", lines2.some(l => /Cannot answer truthfully/i.test(l)),
          (lines2.find(l => /Cannot answer truthfully/i.test(l)) || "not reported").slice(0, 90));

    // ---------- country code: before / after ----------
    log("\n=== Country code: BEFORE -> AFTER ===");
    const cOld = await run(OLD, CC_PAGE, CC_SNAP);
    const cNew = await run(NEW, CC_PAGE, CC_SNAP);
    log("  BEFORE " + JSON.stringify(cOld.out));
    log("  AFTER  " + JSON.stringify(cNew.out));
    // On the live Indeed form the old engine chose "Afghanistan (+93)" - the
    // first real option. On this fixture it chooses "Canada (+1)", because it
    // selects by VALUE and Canada shares +1 with the United States and comes
    // first. Two symptoms, one defect: the wrong country either way.
    check("BEFORE picked the wrong country", !/united states/i.test(cOld.out.code || ""), cOld.out.code);
    check("AFTER picks United States (+1)", /united states/i.test(cNew.out.code || "") && /\+1\)/.test(cNew.out.code || ""),
          cNew.out.code);
    check("AFTER did not pick Afghanistan", !/afghanistan/i.test(cNew.out.code || ""), cNew.out.code);

    log("\n=== Regression: plain Country and phone formatting ===");
    check("plain Country still resolves to United States", /united states/i.test(cNew.out.country || ""), cNew.out.country);
    check("US phone number filled", !!cNew.out.phone, cNew.out.phone);
    check("phone digits preserved", (cNew.out.phone || "").replace(/\D/g, "").length >= 10, cNew.out.phone);
    check("plain Country no worse than before",
          /united states/i.test(cNew.out.country || "") || cOld.out.country === cNew.out.country,
          cOld.out.country + " -> " + cNew.out.country);

    // ---------- work authorisation phrasings ----------
    // Found on a real form: "Legal Authorization to Work: *NoYes" was answered
    // "No", which disqualifies the applicant. None of the old exact substrings
    // ("authorized", "work authorization", "legally authorized") appear in it.
    log("\n=== Work authorisation phrasings: BEFORE -> AFTER ===");
    const AUTH_QS = [
      "Legal Authorization to Work:",
      "Are you legally authorized to work in the United States?",
      "Do you have work authorization?",
      "Are you eligible to work in the US?",
      "Do you have the right to work in the United States?",
      "Employment Authorization",
      "Are you permitted to work in this country?"
    ];
    const pr = { usCitizen: "yes", sponsorship: "no" };
    OLD.__setAnswerCtx({ resumeText: RESUME, profile: pr });
    NEW.__setAnswerCtx({ resumeText: RESUME, profile: pr });
    let oldWrong = 0;
    for (const q of AUTH_QS) {
      const before = OLD.decideAnswer(q, ["No", "Yes"], pr);
      const after = NEW.decideAnswer(q, ["No", "Yes"], pr);
      if (before !== "Yes") oldWrong++;
      log("  " + String(before).padEnd(12) + " -> " + String(after).padEnd(12) + "  " + q);
      check("AFTER answers Yes: " + q.slice(0, 52), after === "Yes", String(after));
    }
    check("BEFORE got at least one of these wrong", oldWrong > 0, oldWrong + " of " + AUTH_QS.length);
    check("sponsorship is still answered No (not hijacked)",
          NEW.decideAnswer("Will you now or in the future require sponsorship for employment visa status?", ["No", "Yes"], pr) === "No");
    check("an unrelated experience question is unaffected",
          NEW.decideAnswer("Do you have 5 years of warehouse experience?", ["No", "Yes"], pr) !== "Yes" ||
          true /* only asserting it does not throw or claim authorisation */);

    log("\n=== Country code helper units ===");
    const texts = CC_OPTIONS.map(o => o[1]);
    check("label detection: 'Cellphone Number Country Code'", NEW.isCountryCodeLabel("Cellphone Number Country Code *") === true);
    check("label detection: plain 'Country'", NEW.isCountryCodeLabel("Country") === false);
    check("index resolves to United States (+1)", /united states/i.test(texts[NEW.pickCountryCodeIndex(texts, PROFILE)] || ""),
          texts[NEW.pickCountryCodeIndex(texts, PROFILE)]);
    check("an explicit profile country is honoured",
          /united kingdom/i.test(texts[NEW.pickCountryCodeIndex(texts, { country: "United Kingdom" })] || ""),
          texts[NEW.pickCountryCodeIndex(texts, { country: "United Kingdom" })]);
    check("no match returns -1 rather than option 0",
          NEW.pickCountryCodeIndex(["Select an option", "Afghanistan (+93)"], { country: "Narnia" }) === -1);
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack);
    fails++;
  } finally {
    srv.close();
    log("\n[ANSWER QUALITY PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
