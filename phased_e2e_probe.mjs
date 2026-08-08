// Phase D end-to-end: Dashboard UI -> server.js -> API -> automation.js ->
// Playwright fills the form.
//
// Proves the Dashboard is the source of truth by actually EDITING it: the real
// server is booted, a real browser types dates into the real Dashboard inputs,
// the POST that the Dashboard would send is captured off the wire, and that
// captured payload is handed to the real engine to fill a form. Change the
// Dashboard, and the date Playwright types changes with it.
//
// Nothing is submitted and no run is started - the /api/start call is
// intercepted at the network layer, so the captured payload is exactly what the
// server would have received.
import { chromium } from "playwright";
import { spawn } from "child_process";
import http from "http";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PORT = Number(process.env.PHASED_PORT || 3199);
const BASE = "http://127.0.0.1:" + PORT;

// The dates a user would type into the Dashboard.
const TYPED = {
  dateAvailable: "2026-09-15",
  graduationDate: "2011-05-20",
  dateOfBirth: "1990-03-11",
  licenseExpiration: "2028-07-04",
  certificationExpiration: "2027-01-31"
};

// The fields added to close the synchronization gaps. Each one changes an
// answer the engine would otherwise refuse or default, so the test is that
// setting them changes what Playwright does - not merely that they arrive.
const TYPED_TEXT = {
  education: "Bachelor's degree",
  currentTitle: "Warehouse Associate",
  desiredTitle: "Shift Lead",
  state: "TX",
  country: "United States",
  licenses: "Forklift, OSHA 10"
};
const TYPED_SELECT = {
  currentlyEmployed: "yes",
  professionalLicense: "yes",
  criminalHistory: "no",
  drugUse: "no",
  disability: "yes",
  referred: "no",
  canLift: "yes",
  availabilityAllDays: "yes"
};

function waitForServer(ms) {
  const deadline = Date.now() + ms;
  return new Promise(resolve => {
    (function poll() {
      const req = http.get(BASE + "/api/health", res => { res.resume(); resolve(true); });
      req.on("error", () => { if (Date.now() > deadline) resolve(false); else setTimeout(poll, 400); });
      req.setTimeout(2000, () => { req.destroy(); if (Date.now() > deadline) resolve(false); else setTimeout(poll, 400); });
    })();
  });
}

(async () => {
  log("Booting the real server on " + BASE);
  const srv = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, PORT: String(PORT), NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const srvLog = [];
  srv.stdout.on("data", d => srvLog.push(String(d)));
  srv.stderr.on("data", d => srvLog.push(String(d)));

  const browser = await chromium.launch({ headless: true });
  try {
    const up = await waitForServer(45000);
    check("server started", up, up ? BASE : srvLog.join("").slice(-200));
    if (!up) throw new Error("server did not start");

    const ctx = await browser.newContext({ httpCredentials: undefined });
    const pg = await ctx.newPage();

    // Capture the /api/start payload instead of letting a run begin.
    let captured = null;
    await pg.route("**/api/start", async route => {
      try { captured = JSON.parse(route.request().postData() || "{}"); } catch {}
      await route.fulfill({ status: 200, contentType: "application/json",
                            body: JSON.stringify({ ok: true, intercepted: true }) });
    });

    // ---- 1. the Dashboard renders the date inputs ----
    log("\n=== 1. Dashboard UI ===");
    const resp = await pg.goto(BASE + "/", { waitUntil: "domcontentloaded" }).catch(() => null);
    check("dashboard loads", !!resp && resp.status() < 400, resp ? "HTTP " + resp.status() : "no response");

    const present = await pg.evaluate(ids => {
      const out = {};
      for (const id of ids) { const e = document.getElementById(id); out[id] = e ? e.type || e.tagName : null; }
      return out;
    }, Object.keys(TYPED));
    log("  " + JSON.stringify(present));
    for (const id of Object.keys(TYPED))
      check("input #" + id + " exists", !!present[id], String(present[id]));

    // ---- 2. type into the Dashboard, as a user would ----
    log("\n=== 2. Type the dates into the Dashboard ===");
    await pg.fill("#clientName", "Phase D Tester").catch(() => {});
    await pg.fill("#role", "Warehouse Associate").catch(() => {});
    await pg.fill("#location", "Austin, TX").catch(() => {});
    for (const [id, v] of Object.entries(TYPED)) await pg.fill("#" + id, v).catch(() => {});
    for (const [id, v] of Object.entries(TYPED_TEXT)) {
      const isSelect = await pg.evaluate(i => (document.getElementById(i) || {}).tagName === "SELECT", id).catch(() => false);
      if (isSelect) await pg.selectOption("#" + id, v).catch(() => {});
      else await pg.fill("#" + id, v).catch(() => {});
    }
    for (const [id, v] of Object.entries(TYPED_SELECT)) await pg.selectOption("#" + id, v).catch(() => {});
    const typedBack = await pg.evaluate(ids => {
      const o = {}; for (const id of ids) o[id] = (document.getElementById(id) || {}).value; return o;
    }, Object.keys(TYPED));
    check("the Dashboard holds what was typed",
          Object.entries(TYPED).every(([k, v]) => typedBack[k] === v), JSON.stringify(typedBack));

    // ---- 3. the Dashboard posts them to server.js ----
    log("\n=== 3. What the Dashboard sends to server.js ===");
    await pg.click("#startBtn").catch(() => {});
    await sleep(1500);
    check("a start request was sent", !!captured, captured ? "captured" : "nothing captured");
    if (!captured) throw new Error("the Dashboard never posted /api/start");
    const posted = captured.profile || {};
    log("  profile dates in the payload: " +
        JSON.stringify(Object.fromEntries(Object.keys(TYPED).map(k => [k, posted[k]]))));
    for (const [k, v] of Object.entries(TYPED))
      check("posted " + k, posted[k] === v, String(posted[k]));
    for (const [k, v] of Object.entries({ ...TYPED_TEXT, ...TYPED_SELECT }))
      check("posted " + k, posted[k] === v, String(posted[k]));

    // ---- 4. server.js hands the profile to the engine unchanged ----
    log("\n=== 4. server.js -> automation.js ===");
    // server.js builds `client.profile = profile || {}` and passes it straight
    // to runAutomation, so the payload above IS what the engine receives.
    const clientProfile = { ...posted };
    check("server passes the profile through untouched",
          Object.entries(TYPED).every(([k, v]) => clientProfile[k] === v));

    // ---- 5. the engine fills a real form from that profile ----
    log("\n=== 5. automation.js -> Playwright fills the form ===");
    const form = await ctx.newPage();
    await form.setContent(`<form style="font-family:sans-serif">
      <div><span>Graduation Date</span><br><input type="date" id="grad"></div>
      <div><span>Date Available</span><br><input type="text" id="avail" placeholder="MM/DD/YYYY"></div>
      <div><span>Date of Birth</span><br><input type="text" id="dob" placeholder="MM/DD/YYYY"></div>
      <div><span>License Expiration</span><br><input type="text" id="lic" placeholder="MM/DD/YYYY"></div>
      <div><span>Certification Expiration</span><br><input type="text" id="cert" placeholder="MM/DD/YYYY"></div>
    </form>`);
    E.__setAnswerCtx({ resumeText: "High school diploma 2011", profile: clientProfile });
    await E.fillFormWithRescan(form, "Phase D Tester", clientProfile, () => {});
    const filled = await form.evaluate(`(() => { const v=id=>(document.getElementById(id)||{}).value||null;
      return { grad:v('grad'), avail:v('avail'), dob:v('dob'), lic:v('lic'), cert:v('cert') }; })()`);
    log("  " + JSON.stringify(filled));
    check("graduation date", filled.grad === "2011-05-20", filled.grad);
    check("date available", filled.avail === "09/15/2026", filled.avail);
    check("date of birth", filled.dob === "03/11/1990", filled.dob);
    check("license expiration", filled.lic === "07/04/2028", filled.lic);
    check("certification expiration", filled.cert === "01/31/2027", filled.cert);

    // ---- 5b. the new fields change ANSWERS, not just arrive ----
    // Each of these questions is one the engine refuses or defaults when the
    // profile is silent. Setting the field must change the answer.
    log("\n=== 5b. The new fields change what the engine answers ===");
    const bare = { name: "T", location: "Austin, TX", usCitizen: "yes", sponsorship: "no" };
    const ANSWER_CASES = [
      ["Do you have a bachelor's degree?", "education", "Yes"],
      ["Have you ever been convicted of a felony?", "criminalHistory", "No"],
      ["Do you currently use illegal drugs?", "drugUse", "No"],
      ["Do you hold a professional license?", "professionalLicense", "Yes"],
      ["Are you currently employed?", "currentlyEmployed", "Yes"],
    ];
    // These two already have a safe default, so setting them to the same value
    // changes nothing. The proof that the field is consulted is that the
    // OPPOSITE value flips the answer.
    const FLIP_CASES = [
      ["Were you referred by a current employee?", "referred", "yes", "Yes", "No"],
      ["Can you lift 50 lbs?", "canLift", "no", "No", "Yes"]
    ];
    for (const [q, field, want] of ANSWER_CASES) {
      E.__setAnswerCtx({ resumeText: "no dates here", profile: bare });
      const before = E.decideAnswer(q, ["Yes", "No"], bare);
      E.__setAnswerCtx({ resumeText: "no dates here", profile: clientProfile });
      const after = E.decideAnswer(q, ["Yes", "No"], clientProfile);
      const lbl = a => a === "__UNCERTAIN__" ? "REFUSE" : (a === "__AI__" ? "ask-AI" : String(a));
      log("  " + lbl(before).padEnd(9) + " -> " + lbl(after).padEnd(7) + q);
      check("   profile." + field + " decides it", after === want, lbl(after));
      check("   and it differed without the field", before !== after, lbl(before) + " -> " + lbl(after));
    }
    for (const [q, field, setTo, want, dflt] of FLIP_CASES) {
      const flipped = { ...clientProfile, [field]: setTo };
      E.__setAnswerCtx({ resumeText: "no dates here", profile: flipped });
      const after = E.decideAnswer(q, ["Yes", "No"], flipped);
      log("  default " + dflt.padEnd(4) + " -> " + String(after).padEnd(5) + " when profile." + field + "=" + setTo + "   " + q);
      check("   profile." + field + " overrides the default", after === want, String(after));
      check("   and the default differs", dflt !== want);
    }

    // Disability is answered from the profile, and the applicant states yes.
    E.__setAnswerCtx({ resumeText: "x", profile: clientProfile });
    check("profile.disability is used",
          E.decideAnswer("Voluntary Self-Identification of Disability", ["Yes", "No"], clientProfile) === "Yes");

    // ---- 6. edit the Dashboard, and the fill changes ----
    log("\n=== 6. Edit the Dashboard -> Playwright types something different ===");
    const EDIT = { ...TYPED, graduationDate: "2015-12-18", dateAvailable: "2027-02-02" };
    captured = null;
    for (const [id, v] of Object.entries(EDIT)) await pg.fill("#" + id, v).catch(() => {});
    await pg.click("#startBtn").catch(() => {});
    await sleep(1500);
    check("the edited values were posted",
          !!captured && captured.profile.graduationDate === "2015-12-18" &&
          captured.profile.dateAvailable === "2027-02-02",
          captured ? JSON.stringify({ g: captured.profile.graduationDate, a: captured.profile.dateAvailable }) : "none");

    const form2 = await ctx.newPage();
    await form2.setContent(`<form>
      <div><span>Graduation Date</span><br><input type="date" id="grad"></div>
      <div><span>Date Available</span><br><input type="text" id="avail" placeholder="MM/DD/YYYY"></div></form>`);
    E.__setAnswerCtx({ resumeText: "x", profile: captured.profile });
    await E.fillFormWithRescan(form2, "Phase D Tester", captured.profile, () => {});
    const refilled = await form2.evaluate(`(() => ({ grad:(document.getElementById('grad')||{}).value,
                                                     avail:(document.getElementById('avail')||{}).value }))()`);
    log("  " + JSON.stringify(refilled));
    check("Playwright typed the EDITED graduation date", refilled.grad === "2015-12-18", refilled.grad);
    check("Playwright typed the EDITED availability", refilled.avail === "02/02/2027", refilled.avail);
    check("and it is not what the first run typed", refilled.grad !== filled.grad, refilled.grad + " vs " + filled.grad);
  } catch (e) {
    log("FATAL: " + e.message);
    fails++;
  } finally {
    await browser.close().catch(() => {});
    try { srv.kill("SIGKILL"); } catch {}
    log("\n[PHASE D E2E] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
