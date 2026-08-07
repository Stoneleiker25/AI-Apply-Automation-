// Phase B regression suite - dynamic (conditional) forms.
//
// Runs the PRE-PHASE-B engine and the current one against byte-identical pages,
// so every before/after number below is measured, not asserted. The baseline is
// the last commit before Phase B - not HEAD, which now contains Phase B and
// would compare the feature against itself. It is deliberately not committed:
//
//   git show 8849303:automation.js > phaseb_prephaseb_engine.mjs
//
// Fixtures reproduce the shapes seen on Indeed SmartApply screener pages:
//   1 chained reveals   work auth -> visa, language -> fluency, veteran ->
//                       service, disability -> follow-up, clearance -> level
//   2 unhide reveal     the conditional block is display:none, not absent
//   3 slow reveal       the block renders ~1.4s after the answer
//   4 endless reveal    every answer reveals another question (loop safety)
//   5 idempotence       later passes must not rewrite fields already filled
//   6 static form       no conditional logic - must behave exactly as before
//
// Local pages only. No live site, no application is ever submitted.
import { chromium } from "playwright";
import http from "http";
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phaseb_prephaseb_engine.mjs";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };
const quiet = () => {};

const PROFILE = {
  name: "Stone Leiker", email: "stone@example.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701",
  // veteran and disability are STATED here so the engine answers them and the
  // conditional follow-ups fire. With them unstated the engine now declines to
  // self-identify - correct behaviour, covered by phaseb_selfid_probe.mjs - and
  // this probe would be testing self-identification policy instead of dynamic
  // forms, which is what it exists to test.
  sponsorship: "no", veteran: "yes", disability: "yes", driversLicense: "yes"
};

// ---------------------------------------------------------------- fixtures --

// 1. Chained reveals. Answering reveals controls that are ADDED to the DOM,
//    and two of those answers reveal a further level - the multi-step case.
const F_CHAIN = `<!doctype html><html><body><form>
  <fieldset><legend>Are you legally authorized to work in the United States?</legend>
    <label><input type="radio" name="auth" value="yes"> Yes</label>
    <label><input type="radio" name="auth" value="no"> No</label></fieldset>
  <div id="authWrap"></div>

  <fieldset><legend>Do you speak a language other than English?</legend>
    <label><input type="radio" name="lang" value="yes"> Yes</label>
    <label><input type="radio" name="lang" value="no"> No</label></fieldset>
  <div id="langWrap"></div>

  <fieldset><legend>Are you a protected veteran?</legend>
    <label><input type="radio" name="vet" value="yes"> Yes</label>
    <label><input type="radio" name="vet" value="no"> No</label></fieldset>
  <div id="vetWrap"></div>

  <fieldset><legend>Do you wish to identify a disability?</legend>
    <label><input type="radio" name="dis" value="yes"> Yes</label>
    <label><input type="radio" name="dis" value="no"> No</label></fieldset>
  <div id="disWrap"></div>

  <fieldset><legend>Do you hold an active security clearance?</legend>
    <label><input type="radio" name="clr" value="yes"> Yes</label>
    <label><input type="radio" name="clr" value="no"> No</label></fieldset>
  <div id="clrWrap"></div>
</form>
<script>
  const rev = (id, html) => { const w = document.getElementById(id);
    if (!w.dataset.done) { w.innerHTML = html; w.dataset.done = "1"; } };
  const on = (name, val, fn) => document.querySelectorAll('input[name='+name+']')
    .forEach(r => r.addEventListener('change', () => { if (r.value === val && r.checked) fn(); }));

  on('auth','yes',() => rev('authWrap',
    '<label>Will you now or in the future require visa sponsorship?</label>' +
    '<fieldset><legend>Will you now or in the future require visa sponsorship?</legend>' +
    '<label><input type="radio" name="visa" value="yes"> Yes</label>' +
    '<label><input type="radio" name="visa" value="no"> No</label></fieldset>' +
    '<div><span>Work authorization document number</span><br>' +
    '<input type="text" required aria-label="Work authorization document number"></div>'));

  on('lang','yes',() => rev('langWrap',
    '<div><span>Which language(s) do you speak?</span><br>' +
    '<input type="text" id="langList" required aria-label="Which languages do you speak"></div>' +
    '<fieldset><legend>How fluently do you speak it?</legend>' +
    '<label><input type="radio" name="fluency" value="native"> Native</label>' +
    '<label><input type="radio" name="fluency" value="fair"> Fair</label></fieldset>'));

  on('vet','yes',() => rev('vetWrap',
    '<div><span>Branch of service</span><br>' +
    '<select required aria-label="Branch of service">' +
    '<option value="">Select an option</option><option value="army">Army</option>' +
    '<option value="navy">Navy</option></select></div>' +
    '<div><span>Years of military service</span><br>' +
    '<input type="text" required aria-label="Years of military service"></div>'));

  on('dis','yes',() => rev('disWrap',
    '<div><span>Do you require an accommodation? Please describe.</span><br>' +
    '<textarea required aria-label="Do you require an accommodation"></textarea></div>'));

  on('clr','yes',() => rev('clrWrap',
    '<fieldset><legend>Which clearance level do you hold?</legend>' +
    '<label><input type="radio" name="clrlvl" value="secret"> Secret</label>' +
    '<label><input type="radio" name="clrlvl" value="ts"> Top Secret</label></fieldset>'));

  // SECOND LEVEL: answering a revealed question reveals more.
  document.addEventListener('change', e => {
    if (e.target.name === 'fluency' && e.target.checked)
      rev('langWrap2x', '') || (document.getElementById('langWrap').insertAdjacentHTML('beforeend',
        document.getElementById('langWrap').dataset.lvl2 ? '' :
        '<div><span>How many years have you spoken it?</span><br>' +
        '<input type="text" required aria-label="How many years have you spoken it"></div>'),
        document.getElementById('langWrap').dataset.lvl2 = '1');
    if (e.target.name === 'visa' && e.target.checked && !document.getElementById('authWrap').dataset.lvl2) {
      document.getElementById('authWrap').dataset.lvl2 = '1';
      document.getElementById('authWrap').insertAdjacentHTML('beforeend',
        '<div><span>Country of citizenship</span><br>' +
        '<input type="text" required aria-label="Country of citizenship"></div>');
    }
  });
</script></body></html>`;

// 2. Both branches of a conditional are in the DOM behind display:none, and
//    only one is ever revealed. The other must be left ALONE: answering a
//    question the applicant never saw puts a statement on the application that
//    they did not make, and on a real form it is also the branch the page will
//    validate against once it is shown.
const F_UNHIDE = `<!doctype html><html><body><form>
  <fieldset><legend>Do you have a valid driver's license?</legend>
    <label><input type="radio" name="dl" value="yes"> Yes</label>
    <label><input type="radio" name="dl" value="no"> No</label></fieldset>

  <div id="yesWrap" style="display:none">
    <div><span>License number</span><br>
      <input type="text" required aria-label="License number"></div>
    <fieldset><legend>Is the license commercial?</legend>
      <label><input type="radio" name="cdl" value="yes"> Yes</label>
      <label><input type="radio" name="cdl" value="no"> No</label></fieldset>
  </div>

  <div id="noWrap" style="display:none">
    <fieldset><legend>Have you ever been convicted of a driving offense?</legend>
      <label><input type="radio" name="offense" value="yes"> Yes</label>
      <label><input type="radio" name="offense" value="no"> No</label></fieldset>
    <div><span>Reason you have no license</span><br>
      <input type="text" required aria-label="Reason you have no license"></div>
  </div>

  <div><span>Email</span><br><input type="email" required aria-label="Email"></div>
  <div><span>Phone</span><br><input type="tel" required aria-label="Phone"></div>
  <div><span>ZIP Code</span><br><input type="text" required aria-label="ZIP Code"></div>
</form>
<script>
  document.querySelectorAll('input[name=dl]').forEach(r => r.addEventListener('change', () => {
    if (!r.checked) return;
    document.getElementById(r.value === 'yes' ? 'yesWrap' : 'noWrap').style.display = '';
  }));
</script></body></html>`;

// Counts controls inside a container that was never revealed but that the
// engine may still have written to.
const HIDDEN_TOUCHED = id => `(() => {
  const w = document.getElementById('${id}');
  if (!w) return { shown: false, touched: [] };
  const shown = getComputedStyle(w).display !== 'none';
  const touched = [];
  for (const el of w.querySelectorAll('input,select,textarea')) {
    const label = el.getAttribute('aria-label') || el.name || el.tagName;
    if (el.type === 'radio' || el.type === 'checkbox') { if (el.checked) touched.push(label + '=' + el.value); }
    else if (String(el.value || '').trim()) touched.push(label + '=' + el.value);
  }
  return { shown, touched };
})()`;

// 3. The reveal lands ~1.4s after the answer - longer than the old fixed 600ms
//    wait, which is exactly why the wait must be driven by DOM mutations.
const F_SLOW = `<!doctype html><html><body><form>
  <fieldset><legend>Are you a protected veteran?</legend>
    <label><input type="radio" name="vet" value="yes"> Yes</label>
    <label><input type="radio" name="vet" value="no"> No</label></fieldset>
  <div id="w"></div>
</form>
<script>
  document.querySelectorAll('input[name=vet]').forEach(r => r.addEventListener('change', () => {
    if (r.value === 'yes' && r.checked && !window.__done) { window.__done = 1;
      setTimeout(() => { document.getElementById('w').innerHTML =
        '<div><span>Years of military service</span><br>' +
        '<input type="text" required aria-label="Years of military service"></div>'; }, 1400); }
  }));
</script></body></html>`;

// 4. Every answer reveals one more question, forever. The loop must stop.
const F_ENDLESS = `<!doctype html><html><body><form>
  <fieldset><legend>Are you legally authorized to work in the United States?</legend>
    <label><input type="radio" name="q0" value="yes"> Yes</label>
    <label><input type="radio" name="q0" value="no"> No</label></fieldset>
  <div id="w"></div>
</form>
<script>
  window.__levels = 0;
  document.addEventListener('change', e => {
    if (!/^q\\d+$/.test(e.target.name || '') || !e.target.checked) return;
    const n = ++window.__levels;
    document.getElementById('w').insertAdjacentHTML('beforeend',
      '<fieldset><legend>Are you legally authorized to work in the United States? (' + n + ')</legend>' +
      '<label><input type="radio" name="q' + n + '" value="yes"> Yes</label>' +
      '<label><input type="radio" name="q' + n + '" value="no"> No</label></fieldset>' +
      '<div><span>Detail ' + n + '</span><br><input type="text" required aria-label="Detail ' + n + '"></div>');
  });
</script></body></html>`;

// 5/6. A plain static form: identity fields plus one conditional. Counts how
//    many times each field is written, to prove later passes only touch what
//    the reveal added.
const F_STATIC = `<!doctype html><html><body><form>
  <div><span>First Name</span><br><input type="text" required aria-label="First Name"></div>
  <div><span>Last Name</span><br><input type="text" required aria-label="Last Name"></div>
  <div><span>Email</span><br><input type="email" required aria-label="Email"></div>
  <div><span>Phone</span><br><input type="tel" required aria-label="Phone"></div>
  <div><span>City</span><br><input type="text" required aria-label="City"></div>
  <div><span>ZIP Code</span><br><input type="text" required aria-label="ZIP Code"></div>
  <div><span>State</span><br><select required aria-label="State">
    <option value="">Select an option</option><option value="TX">Texas</option></select></div>
  <fieldset><legend>Do you speak a language other than English?</legend>
    <label><input type="radio" name="lang" value="yes"> Yes</label>
    <label><input type="radio" name="lang" value="no"> No</label></fieldset>
  <div id="w"></div>
</form>
<script>
  window.__writes = {};
  document.querySelectorAll('input,select,textarea').forEach(el => {
    const k = el.getAttribute('aria-label') || el.name || el.tagName;
    el.addEventListener('input', () => { window.__writes[k] = (window.__writes[k] || 0) + 1; });
  });
  document.querySelectorAll('input[name=lang]').forEach(r => r.addEventListener('change', () => {
    if (r.value === 'yes' && r.checked && !window.__d) { window.__d = 1;
      document.getElementById('w').innerHTML =
        '<div><span>Which language(s) do you speak?</span><br>' +
        '<input type="text" required aria-label="Which languages do you speak"></div>'; }
  }));
</script></body></html>`;

// ------------------------------------------------------------------ harness --

// Every visible native control, and whether it holds an answer.
const SNAP = `(() => {
  const hid = el => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || n.hasAttribute('hidden')) return true;
    } return false; };
  const out = { visible: 0, unanswered: [], names: [] };
  const seenGroup = new Set();
  for (const el of document.querySelectorAll('input,select,textarea')) {
    if (el.type === 'hidden' || hid(el)) continue;
    const label = el.getAttribute('aria-label') || el.name || el.id || el.tagName;
    if (el.type === 'radio') {
      if (seenGroup.has(el.name)) continue;
      seenGroup.add(el.name);
      out.visible++; out.names.push('radio:' + el.name);
      if (![...document.querySelectorAll('input[type=radio][name="' + el.name + '"]')].some(r => r.checked))
        out.unanswered.push('radio:' + el.name);
      continue;
    }
    out.visible++; out.names.push(label);
    if (!String(el.value || '').trim()) out.unanswered.push(label);
  }
  return out;
})()`;

let server, PAGE = "";
const serve = html => { PAGE = html; };

async function withPage(fn) {
  const browser = await chromium.launch({ headless: true });
  const pg = await browser.newPage();
  await pg.goto("http://localhost:4137", { waitUntil: "domcontentloaded" });
  let out;
  try { out = await fn(pg); } finally { await browser.close().catch(() => {}); }
  return out;
}

// Runs one engine over a fixture and reports the end state.
async function run(engine, html, opts) {
  serve(html);
  return withPage(async pg => {
    const t0 = Date.now();
    let ret = null, threw = null;
    const lines = [];
    const sink = m => lines.push(String(m));
    try {
      ret = (opts && opts.singlePass)
        ? await engine.fillForm(pg, PROFILE.name, PROFILE, sink)
        : await engine.fillFormWithRescan(pg, PROFILE.name, PROFILE, sink);
    } catch (e) { threw = e.message; }
    const ms = Date.now() - t0;
    await pg.waitForTimeout(1800);          // give any late reveal time to land
    const snap = await pg.evaluate(SNAP);
    const writes = await pg.evaluate(() => window.__writes || null).catch(() => null);
    const levels = await pg.evaluate(() => window.__levels || 0).catch(() => 0);
    const probe = (opts && opts.probe) ? await pg.evaluate(opts.probe).catch(() => null) : null;
    return { ret, threw, ms, snap, writes, levels, lines, probe };
  });
}

// -------------------------------------------------------------------- tests --

(async () => {
  server = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE);
  }).listen(4137);

  try {
    // ---- 1. chained reveals -------------------------------------------------
    log("=== 1. Chained conditional reveals (work auth, language, veteran, disability, clearance) ===");
    const c1 = await run(OLD, F_CHAIN);
    const c2 = await run(NEW, F_CHAIN);
    log("  OLD engine: " + c1.snap.visible + " visible controls, " + c1.snap.unanswered.length + " unanswered");
    log("    " + JSON.stringify(c1.snap.unanswered.map(s => s.slice(0, 40))));
    log("  NEW engine: " + c2.snap.visible + " visible controls, " + c2.snap.unanswered.length + " unanswered");
    log("    " + JSON.stringify(c2.snap.unanswered.map(s => s.slice(0, 40))));
    check("reveals fired (more controls than the 5 starting questions)", c2.snap.visible > 5, c2.snap.visible + " controls");
    check("OLD engine leaves revealed fields unanswered", c1.snap.unanswered.length > 0, c1.snap.unanswered.length);
    check("NEW engine answers every revealed field", c2.snap.unanswered.length === 0, JSON.stringify(c2.snap.unanswered));
    check("second-level reveals reached", c2.snap.names.some(n => /Country of citizenship|years have you spoken/i.test(n)),
          c2.snap.names.filter(n => /citizenship|spoken/i.test(n)).join(", "));
    for (const l of c2.lines.filter(l => /\[Dynamic\]/.test(l))) log("  engine: " + l.trim());

    // ---- 2. display:none reveal --------------------------------------------
    log("\n=== 2. Conditional block hidden with display:none (only one branch is revealed) ===");
    const u1 = await run(OLD, F_UNHIDE, { probe: HIDDEN_TOUCHED("noWrap") });
    const u2 = await run(NEW, F_UNHIDE, { probe: HIDDEN_TOUCHED("noWrap") });
    log("  OLD engine: " + u1.snap.unanswered.length + " visible unanswered; never-revealed branch shown=" +
        u1.probe.shown + ", written to: " + JSON.stringify(u1.probe.touched));
    log("  NEW engine: " + u2.snap.unanswered.length + " visible unanswered; never-revealed branch shown=" +
        u2.probe.shown + ", written to: " + JSON.stringify(u2.probe.touched));
    check("NEW engine fills the plain fields AND the revealed branch", u2.snap.unanswered.length === 0, JSON.stringify(u2.snap.unanswered));
    check("NEW engine never writes into the branch the page did not reveal",
          !u2.probe.shown && u2.probe.touched.length === 0, JSON.stringify(u2.probe.touched));
    log("  (OLD engine wrote " + u1.probe.touched.length + " answer(s) into that hidden branch)");

    // ---- 3. slow reveal -----------------------------------------------------
    log("\n=== 3. Reveal that renders ~1.4s after the answer ===");
    const s1 = await run(OLD, F_SLOW);
    const s2 = await run(NEW, F_SLOW);
    log("  OLD engine: " + s1.snap.unanswered.length + " unanswered in " + s1.ms + "ms -> " + JSON.stringify(s1.snap.unanswered));
    log("  NEW engine: " + s2.snap.unanswered.length + " unanswered in " + s2.ms + "ms -> " + JSON.stringify(s2.snap.unanswered));
    check("NEW engine catches the late reveal", s2.snap.unanswered.length === 0, JSON.stringify(s2.snap.unanswered));
    // The old engine only caught this by accident: four full re-fill passes at
    // 600ms apiece happened to outlast the reveal. Waiting on the mutation must
    // get the same answer without buying it with wall-clock time.
    check("NEW engine catches it without being slower than OLD", s2.ms <= s1.ms + 500, s1.ms + "ms -> " + s2.ms + "ms");

    // ---- 4. loop safety -----------------------------------------------------
    log("\n=== 4. Form that reveals a new question after every answer ===");
    const e2 = await run(NEW, F_ENDLESS);
    const passLines = e2.lines.filter(l => /\[Dynamic\]/.test(l));
    log("  NEW engine: terminated in " + e2.ms + "ms; the page kept revealing (" + e2.levels + " reveal events)");
    for (const l of passLines) log("  engine: " + l.trim());
    check("loop terminates instead of hanging", !e2.threw && e2.ms < 120000, e2.ms + "ms");
    check("engine ran no more than " + NEW.AF.MAX_DYNAMIC_PASSES + " passes",
          passLines.length <= NEW.AF.MAX_DYNAMIC_PASSES, passLines.length + " pass transitions");
    check("pass limit was reported, not hidden", e2.lines.some(l => /pass limit/.test(l)));

    // ---- 5. only-new ---------------------------------------------------------
    log("\n=== 5. Later passes must touch only what the reveal added ===");
    const w1 = await run(OLD, F_STATIC);
    const w2 = await run(NEW, F_STATIC);
    const maxW = o => Math.max(0, ...Object.values(o.writes || {}));
    const idW = o => (o.writes || {})["First Name"] || 0;
    log("  OLD engine writes per field: " + JSON.stringify(w1.writes));
    log("  NEW engine writes per field: " + JSON.stringify(w2.writes));
    check("NEW engine does not rewrite identity fields on later passes", idW(w2) <= idW(w1),
          "First Name written " + idW(w1) + "x -> " + idW(w2) + "x");
    check("no field is written more than the pass limit", maxW(w2) <= NEW.AF.MAX_DYNAMIC_PASSES * 2,
          "max " + maxW(w2) + " writes");

    // ---- 6. static regression ------------------------------------------------
    log("\n=== 6. Regression: the same page must still be filled completely ===");
    log("  OLD engine: " + w1.snap.unanswered.length + " unanswered -> " + JSON.stringify(w1.snap.unanswered));
    log("  NEW engine: " + w2.snap.unanswered.length + " unanswered -> " + JSON.stringify(w2.snap.unanswered));
    check("NEW engine leaves nothing unanswered", w2.snap.unanswered.length === 0, JSON.stringify(w2.snap.unanswered));
    check("NEW engine is no worse than OLD on the static fields",
          w2.snap.unanswered.length <= w1.snap.unanswered.length,
          w1.snap.unanswered.length + " -> " + w2.snap.unanswered.length);
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack);
    fails++;
  } finally {
    server.close();
    log("\n[PHASE B PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
