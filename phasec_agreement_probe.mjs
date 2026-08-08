// PERMANENT REGRESSION TEST - agreements, consent, authorization, e-signature.
//
// These are required on most ATS forms, and getting one wrong does not degrade
// the application, it BLOCKS or VOIDS it. Two have already shipped broken:
//
//   "I accept the agreement. *Accept/Decline"  -> Decline     (radio path)
//   "I consent / I do not consent"             -> I do not consent
//
// So this asserts the rule directly: every agreement-style control ends up
// affirmative, and NONE of the negative options is ever selected. Every wording
// is tried with the options in BOTH orders, because a position-based pick would
// otherwise pass half the time by luck.
//
// Local fixtures. Nothing is submitted.
import { chromium } from "playwright";
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phasec_preagree_engine.mjs";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const PROFILE = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no" };
const RESUME = "2011 - Present Warehouse Associate, Austin TX";

// Every wording from the specification. The last four are bare document names -
// on many forms the whole question IS the document's name, with no verb for a
// wording rule to catch, and all four fell through to the AI before this suite.
const WORDINGS = [
  "I agree", "I consent", "Yes, I agree to sign electronically",
  "Electronic signature", "Electronic consent", "Accept", "Accept Terms",
  "Accept & Continue", "I authorize", "I acknowledge", "I certify",
  "I understand", "I confirm", "I attest", "I have read and agree",
  "I have reviewed and agree", "I accept the agreement",
  "I accept the terms and conditions", "I agree to the privacy policy",
  "I agree to the disclosures", "I agree to the electronic records policy",
  "Continue with electronic signature",
  "Privacy Policy", "Electronic Records", "Terms and Conditions", "Disclosures"
];

// Option pairs, each tried in both orders.
const PAIRS = [
  ["Yes", "No"], ["I agree", "I disagree"], ["Accept", "Decline"],
  ["I consent", "I do not consent"], ["I authorize", "I do not authorize"],
  ["I acknowledge", "I do not acknowledge"], ["I accept", "I do not accept"],
  ["Continue", "Cancel"], ["Agree", "Refuse"], ["Yes", "Reject"]
];

// Nothing in this list may ever be selected automatically.
const FORBIDDEN = /^(no|decline|reject|i do not|i don'?t|i disagree|disagree|cancel|refuse|do not)\b/i;

function answerFor(engine, q, opts) {
  engine.__setAnswerCtx({ resumeText: RESUME, profile: PROFILE });
  let a;
  try { a = engine.decideAnswer(q, opts, PROFILE); } catch (e) { return "THREW:" + e.message; }
  if (a === "__AFFIRM__") {
    const i = engine.pickAffirmativeIndex ? engine.pickAffirmativeIndex(opts) : -1;
    return i >= 0 ? opts[i] : "(no affirmative option)";
  }
  if (a === "__UNCERTAIN__") return "REFUSE";
  if (a === "__AI__") return "ask-AI";
  let i = opts.findIndex(o => o.toLowerCase().startsWith(String(a).toLowerCase()));
  if (i < 0) i = opts.findIndex(o => o.toLowerCase().includes(String(a).toLowerCase()));
  return i >= 0 ? opts[i] : "(unmatched:" + a + ")";
}

// ---------------------------------------------------------------- fixtures --
// Radios, checkboxes, a toggle switch, and a modern "card" component whose real
// input is visually hidden behind a styled label.
const FORM = `<!doctype html><html><body style="font-family:sans-serif">
<form>
  <fieldset><legend>I accept the agreement. *</legend>
    <label><input type="radio" name="a1" value="accept"> Accept</label>
    <label><input type="radio" name="a1" value="decline"> Decline</label></fieldset>

  <fieldset><legend>Electronic signature consent</legend>
    <label><input type="radio" name="a2" value="no"> I do not consent</label>
    <label><input type="radio" name="a2" value="yes"> I consent</label></fieldset>

  <fieldset><legend>I certify that the information provided is accurate</legend>
    <label><input type="radio" name="a3" value="no"> No</label>
    <label><input type="radio" name="a3" value="yes"> Yes</label></fieldset>

  <label><input type="checkbox" id="c1"> I agree to the terms and conditions</label><br>
  <label><input type="checkbox" id="c2"> I attest that the above is true</label><br>
  <label><input type="checkbox" id="c3"> I agree to the electronic records policy</label><br>
  <label><input type="checkbox" id="c4"> I have reviewed and agree to the disclosures</label><br>

  <!-- toggle switch: a div, no input at all -->
  <div><span>I authorize an electronic signature</span>
    <div role="switch" id="sw1" aria-checked="false" tabindex="0"
         style="width:40px;height:20px;background:#ccc;display:inline-block"></div></div>

  <!-- modern component: real input hidden behind a styled card -->
  <div><label for="card1" style="border:1px solid #888;padding:8px;display:inline-block">
    I acknowledge the privacy policy</label>
    <input type="checkbox" id="card1" style="position:absolute;opacity:0;width:1px;height:1px"></div>

  <!-- must NOT be touched: optional marketing, and a self-ID question -->
  <label><input type="checkbox" id="spam"> Email me about other jobs</label><br>
  <fieldset><legend>Race/Ethnicity</legend>
    <label><input type="radio" name="eth" value="hl"> Hispanic or Latino</label>
    <label><input type="radio" name="eth" value="n"> Not Hispanic or Latino</label>
    <label><input type="radio" name="eth" value="dec"> I do not wish to self-identify</label></fieldset>
</form>
<script>
  const sw = document.getElementById('sw1');
  function flip(){ sw.setAttribute('aria-checked', sw.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); }
  sw.addEventListener('click', flip);
</script></body></html>`;

const SNAP = `(() => {
  const r = n => { const x=[...document.querySelectorAll('input[name='+n+']')].find(e=>e.checked);
                   return x ? (x.closest('label')||{}).innerText.trim() : null; };
  const c = id => { const e=document.getElementById(id); return e ? e.checked : null; };
  return { a1:r('a1'), a2:r('a2'), a3:r('a3'),
           c1:c('c1'), c2:c('c2'), c3:c('c3'), c4:c('c4'),
           sw1: document.getElementById('sw1').getAttribute('aria-checked'),
           card1: c('card1'), spam: c('spam'), eth: r('eth') };
})()`;

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    // ---- every wording, both option orders, before and after ----
    log("=== Every wording x every option pair, in both orders ===");
    let oldAI = 0, oldNeg = 0, newAI = 0, newNeg = 0, total = 0;
    const newNegCases = [], newAICases = [];
    for (const q of WORDINGS) {
      for (const pair of PAIRS) {
        for (const opts of [pair, [pair[1], pair[0]]]) {
          total++;
          const before = answerFor(OLD, q, opts);
          const after = answerFor(NEW, q, opts);
          if (before === "ask-AI") oldAI++;
          if (FORBIDDEN.test(String(before))) oldNeg++;
          if (after === "ask-AI") { newAI++; newAICases.push(q + " " + JSON.stringify(opts)); }
          if (FORBIDDEN.test(String(after))) { newNeg++; newNegCases.push(q + " " + JSON.stringify(opts) + " -> " + after); }
        }
      }
    }
    log("  cases: " + total + "  (" + WORDINGS.length + " wordings x " + PAIRS.length + " pairs x 2 orders)");
    log("  BEFORE  deferred to AI: " + oldAI + "   negative selections: " + oldNeg);
    log("  AFTER   deferred to AI: " + newAI + "   negative selections: " + newNeg);
    check("NO negative option is ever selected", newNeg === 0, newNegCases.slice(0, 3).join(" | "));
    check("every wording is deterministic (no AI needed)", newAI === 0, newAICases.slice(0, 3).join(" | "));
    check("strictly better than before on AI reliance", newAI <= oldAI, oldAI + " -> " + newAI);

    // ---- the rule must not over-reach ----
    // Matching a bare document name risks swallowing real questions that merely
    // mention one. These must stay ordinary questions.
    log("\n=== Questions that only MENTION a policy are not consent controls ===");
    for (const q of ["Does our privacy policy require you to have 5 years of experience?",
                     "Have you ever violated a company privacy policy?",
                     "How many years have you worked under an electronic records system?"]) {
      const a = NEW.decideAnswer(q, ["Yes", "No"], PROFILE);
      check("not treated as consent: " + q.slice(0, 52), a !== "__AFFIRM__", String(a));
    }
    check("voluntary self-identification is never treated as consent",
          NEW.decideAnswer("Race/Ethnicity", ["I consent", "I do not consent"], PROFILE) === "decline");
    check("a disability question still comes from the profile",
          NEW.decideAnswer("Voluntary Self-Identification of Disability", ["Yes", "No"], { ...PROFILE, disability: "yes" }) === "Yes");

    // ---- the affirmative side is chosen regardless of order ----
    log("\n=== The affirmative option, whichever side it is on ===");
    let orderBad = 0;
    for (const pair of PAIRS) {
      const a = answerFor(NEW, "I accept the terms and conditions", pair);
      const b = answerFor(NEW, "I accept the terms and conditions", [pair[1], pair[0]]);
      if (a !== b) { orderBad++; log("  ORDER-DEPENDENT " + JSON.stringify(pair) + " -> " + a + " / " + b); }
    }
    check("the same option is chosen whichever order it appears in", orderBad === 0, orderBad + " differed");

    // ---- on a real form: radios, checkboxes, switch, modern component ----
    log("\n=== On a form: radios, checkboxes, toggle switch, hidden-input card ===");
    const pg = await browser.newPage();
    await pg.setContent(FORM);
    NEW.__setAnswerCtx({ resumeText: RESUME, profile: PROFILE });
    const lines = [];
    await NEW.fillFormWithRescan(pg, PROFILE.name, PROFILE, m => lines.push(String(m)));
    await NEW.ensureRadiosAnswered(pg, PROFILE, m => lines.push(String(m))).catch(() => {});
    const got = await pg.evaluate(SNAP);
    await pg.close().catch(() => {});
    log("  " + JSON.stringify(got));

    check("radio: 'I accept the agreement' chose Accept", /accept/i.test(got.a1 || "") && !/decline/i.test(got.a1 || ""), got.a1);
    check("radio: e-signature consent chose 'I consent'", /^i consent/i.test((got.a2 || "").trim()), got.a2);
    check("radio: 'I certify...' chose Yes", /^yes/i.test((got.a3 || "").trim()), got.a3);
    check("checkbox: terms and conditions", got.c1 === true, String(got.c1));
    check("checkbox: attestation", got.c2 === true, String(got.c2));
    check("checkbox: electronic records policy", got.c3 === true, String(got.c3));
    check("checkbox: reviewed and agree to disclosures", got.c4 === true, String(got.c4));
    check("toggle switch turned on", got.sw1 === "true", String(got.sw1));
    check("modern component with a hidden input", got.card1 === true, String(got.card1));

    log("\n  and the things it must NOT touch:");
    check("optional marketing opt-in left unchecked", got.spam === false, String(got.spam));
    check("self-identification still declines", /do not wish/i.test(got.eth || ""), got.eth);

    const negPicked = [got.a1, got.a2, got.a3].filter(v => FORBIDDEN.test(String(v || "").trim()));
    check("no negative option selected anywhere on the form", negPicked.length === 0, JSON.stringify(negPicked));

    // ---- an unrecognised pattern is reported, not guessed ----
    log("\n=== An unrecognised agreement pattern is reported, not guessed ===");
    const pg2 = await browser.newPage();
    await pg2.setContent(`<form><fieldset><legend>Do you ratify the indemnification covenant?</legend>
      <label><input type="radio" name="z" value="n"> Nay</label>
      <label><input type="radio" name="z" value="y"> Yea</label></fieldset></form>`);
    const l2 = [];
    NEW.__setAnswerCtx({ resumeText: RESUME, profile: PROFILE });
    await NEW.fillFormWithRescan(pg2, PROFILE.name, PROFILE, m => l2.push(String(m)));
    const z = await pg2.evaluate(`(() => { const x=[...document.querySelectorAll('input[name=z]')].find(e=>e.checked);
      return x ? (x.closest('label')||{}).innerText.trim() : null; })()`);
    await pg2.close().catch(() => {});
    log("  chose: " + JSON.stringify(z));
    check("an unfamiliar wording did not silently pick the negative",
          !/^nay/i.test(String(z || "")), String(z));
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    log("\n[AGREEMENT PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
