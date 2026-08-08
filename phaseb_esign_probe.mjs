// E-signature and agreement acceptance.
//
// Required agreement checkboxes and radio-style "I accept / I decline" controls
// must be accepted automatically, and the typed-signature field must carry the
// applicant's real name - an application that leaves either blank cannot be
// submitted. Local page only, nothing submitted.
import { chromium } from "playwright";
import http from "http";
import { __testables as NEW } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const PROFILE = { name: "Stone Leiker", email: "stone@example.com", phone: "5125550143",
                  location: "Austin, TX", zip: "78701", usCitizen: "yes", sponsorship: "no" };

const PAGE = `<!doctype html><html><body><form>
  <label><input type="checkbox" id="c1"> I agree to the terms and conditions.</label><br>
  <label><input type="checkbox" id="c2"> I consent to the electronic signature agreement.</label><br>
  <label><input type="checkbox" id="c3"> I acknowledge that I have read the privacy policy.</label><br>
  <label><input type="checkbox" id="c4"> I certify that the information provided is accurate.</label><br>
  <label><input type="checkbox" id="c5"> I authorize verification of the information above.</label><br>
  <label><input type="checkbox" id="c6"> I understand this is an at-will employment offer.</label><br>
  <label><input type="checkbox" id="c7"> I accept the applicant agreement.</label><br>

  <fieldset><legend>I accept the agreement. *</legend>
    <label><input type="radio" name="agree" value="accept"> Accept</label>
    <label><input type="radio" name="agree" value="decline"> Decline</label></fieldset>

  <fieldset><legend>I have read the agreement.</legend>
    <label><input type="radio" name="read" value="yes"> Yes</label>
    <label><input type="radio" name="read" value="no"> No</label></fieldset>

  <div><span>Electronic Signature - type your full name *</span><br>
    <input type="text" required aria-label="Electronic Signature - type your full name"></div>
  <div><span>Date *</span><br><input type="text" required aria-label="Date"></div>

  <!-- Must NOT be ticked: an optional marketing opt-in is not an agreement. -->
  <label><input type="checkbox" id="spam"> Send me marketing emails about new jobs.</label>
</form></body></html>`;

const SNAP = `(() => {
  const ck = id => { const e = document.getElementById(id); return e ? e.checked : null; };
  const rad = n => { const r = [...document.querySelectorAll('input[name='+n+']')].find(x=>x.checked); return r ? r.value : null; };
  const inputs = [...document.querySelectorAll('input[type=text]')];
  return {
    c1:ck('c1'), c2:ck('c2'), c3:ck('c3'), c4:ck('c4'), c5:ck('c5'), c6:ck('c6'), c7:ck('c7'),
    spam: ck('spam'),
    agree: rad('agree'), read: rad('read'),
    signature: (inputs[0] && inputs[0].value) || "",
    date: (inputs[1] && inputs[1].value) || ""
  };
})()`;

(async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE);
  }).listen(4199);
  const browser = await chromium.launch({ headless: true });
  try {
    const pg = await browser.newPage();
    await pg.goto("http://localhost:4199", { waitUntil: "domcontentloaded" });
    NEW.__setAnswerCtx({ resumeText: "2011 - Present Warehouse Associate", profile: PROFILE });
    const lines = [];
    await NEW.fillFormWithRescan(pg, PROFILE.name, PROFILE, m => lines.push(String(m)));
    await NEW.ensureRadiosAnswered(pg, PROFILE, m => lines.push(String(m))).catch(() => {});
    await pg.waitForTimeout(400);
    const s = await pg.evaluate(SNAP);
    log("  " + JSON.stringify(s));

    const AGREEMENTS = { c1: "terms and conditions", c2: "electronic signature", c3: "privacy policy",
                         c4: "certify accurate", c5: "authorize verification", c6: "understand at-will",
                         c7: "accept applicant agreement" };
    for (const [id, what] of Object.entries(AGREEMENTS))
      check("accepted: " + what, s[id] === true, String(s[id]));

    check("'I accept the agreement' radio chose Accept", s.agree === "accept", String(s.agree));
    check("'I have read the agreement' radio answered Yes", s.read === "yes", String(s.read));
    check("signature field carries the applicant's name",
          /stone/i.test(s.signature) && /leiker/i.test(s.signature), JSON.stringify(s.signature));
    check("date field filled", !!s.date && s.date.trim().length > 0, JSON.stringify(s.date));
    check("an optional marketing opt-in is NOT ticked", s.spam === false, String(s.spam));

    // Found on a live SimplyHired -> SmartApply form: "I consent / I do not
    // consent" was answered "I do not consent". The question carried no
    // agreement noun for the wording rule to catch - the consent verb was in
    // the OPTIONS. Order is varied so a position-based pick cannot pass.
    log("\n=== Consent carried by the options, not the question ===");
    const pr = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no" };
    NEW.__setAnswerCtx({ resumeText: "2011 - Present Warehouse Associate", profile: pr });
    for (const opts of [["I consent", "I do not consent"], ["I do not consent", "I consent"],
                        ["Accept", "Decline"], ["Decline", "Accept"],
                        ["I agree", "I disagree"], ["I disagree", "I agree"]]) {
      const a = NEW.decideAnswer("Text message consent", opts, pr);
      const picked = a === "__AFFIRM__" ? opts[NEW.pickAffirmativeIndex(opts)] : a;
      check("consents: " + JSON.stringify(opts), /consent|accept|agree/i.test(String(picked)) &&
            !/do not|dis|decline/i.test(String(picked)), String(picked));
    }
    check("self-identification is NOT hijacked by consent-shaped options",
          NEW.decideAnswer("Race/Ethnicity", ["I consent", "I do not consent"], pr) === "decline");
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    srv.close();
    log("\n[E-SIGN PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
