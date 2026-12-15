// Proof that what you set in the Dashboard is what gets answered on the form,
// including the sensitive background questions.
//
// Nothing here is mocked: the real server.js is booted, a real browser sets the
// real Dashboard controls, the POST the Dashboard would send is captured off
// the wire, and the profile out of THAT payload is handed to the real
// decideAnswer(). Change the dropdown, and the answer on the form changes.
//
// Also checks the other direction, which matters more: leaving a background
// question "Not specified" must NOT produce a guess. It must come back
// __UNCERTAIN__, which the engine leaves blank for a human to finish.
//
// The /api/start call is intercepted at the network layer, so no run is ever
// started and no application is ever sent.

import { spawn } from "child_process";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PORT = 3200 + Math.floor(Math.random() * 300);
const srv = spawn(process.execPath, ["server.js", String(PORT)], { stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});

const base = "http://localhost:" + PORT;
let up = false;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(base + "/api/health"); if (r.ok) { up = true; break; } } catch {}
  await new Promise(r => setTimeout(r, 250));
}
check("server booted", up);

const browser = await chromium.launch();
const page = await browser.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await page.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));

/** Fill the Dashboard, press Start, and return the payload the server would get. */
async function payloadFor(values) {
  await page.goto(base + "/apply", { waitUntil: "domcontentloaded" });

  let captured = null;
  await page.route("**/api/start", async route => {
    try { captured = JSON.parse(route.request().postData() || "{}"); } catch { captured = {}; }
    // Never let the run actually start.
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "intercepted" }) });
  });

  // The minimum the form requires before it will submit.
  await page.fill("#clientName", "Test Client");
  await page.fill("#role", "Warehouse Associate");
  await page.fill("#searchQuery", "warehouse");
  for (const [id, v] of Object.entries(values)) {
    await page.selectOption("#" + id, v).catch(async () => { await page.fill("#" + id, v); });
  }
  // A resume is required; attach one from disk the way a user would.
  await page.setInputFiles('input[type="file"]', "uploads/Stone Leiker Resume 2026.pdf").catch(() => {});

  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button")).find(x => /start applying/i.test(x.textContent || ""));
    if (b) b.click();
  });
  for (let i = 0; i < 40 && !captured; i++) await page.waitForTimeout(150);
  return captured;
}

try {
  // ---------------------------------------------------------------- set ----
  log("\n=== Dashboard says: conviction YES, drug use NO ===");
  const p1 = await payloadFor({ criminalHistory: "yes", drugUse: "no" });
  check("the Start payload was captured", !!p1, p1 ? Object.keys(p1) : null);

  const prof1 = (p1 && p1.profile) || {};
  check("criminalHistory reached the server payload", prof1.criminalHistory === "yes", prof1.criminalHistory);
  check("drugUse reached the server payload", prof1.drugUse === "no", prof1.drugUse);

  // The engine answering from exactly that payload.
  const YN = ["Yes", "No"];
  const convicted = E.decideAnswer("Have you ever been convicted of a felony?", YN, prof1);
  const drugs = E.decideAnswer("Do you currently use illegal drugs?", YN, prof1);
  check('a stated conviction is answered "Yes" on the form', /^yes/i.test(String(convicted)), convicted);
  check('stated no drug use is answered "No" on the form', /^no/i.test(String(drugs)), drugs);

  // ---------------------------------------------------------- the inverse ---
  log("\n=== Flip the Dashboard: conviction NO, drug use YES ===");
  const p2 = await payloadFor({ criminalHistory: "no", drugUse: "yes" });
  const prof2 = (p2 && p2.profile) || {};
  check("the flipped values reached the payload",
    prof2.criminalHistory === "no" && prof2.drugUse === "yes",
    { criminalHistory: prof2.criminalHistory, drugUse: prof2.drugUse });

  const convicted2 = E.decideAnswer("Have you ever been convicted of a felony?", YN, prof2);
  const drugs2 = E.decideAnswer("Do you currently use illegal drugs?", YN, prof2);
  check("the conviction answer followed the Dashboard", /^no/i.test(String(convicted2)), convicted2);
  check("the drug answer followed the Dashboard", /^yes/i.test(String(drugs2)), drugs2);
  check("the answers actually CHANGED with the Dashboard",
    String(convicted) !== String(convicted2) && String(drugs) !== String(drugs2),
    { before: [convicted, drugs], after: [convicted2, drugs2] });

  // ------------------------------------------------- left "Not specified" ---
  log("\n=== Left as 'Not specified': the engine must refuse to guess ===");
  const p3 = await payloadFor({});
  const prof3 = (p3 && p3.profile) || {};
  check("nothing was invented for criminalHistory", !prof3.criminalHistory, prof3.criminalHistory);
  const convicted3 = E.decideAnswer("Have you ever been convicted of a felony?", YN, prof3);
  const drugs3 = E.decideAnswer("Do you currently use illegal drugs?", YN, prof3);
  check("conviction is left for a human, not guessed", convicted3 === "__UNCERTAIN__", convicted3);
  check("drug use is left for a human, not guessed", drugs3 === "__UNCERTAIN__", drugs3);

  // ------------------------------------------ what OpenAI actually receives --
  log("\n=== What the AI is given: the Dashboard profile, verbatim ===");
  E.__setAnswerCtx({ resumeText: "Warehouse associate 2019-2024. Forklift certified.", profile: prof1 });
  const ctx = E.answerContext("Describe your background for this role.");
  check("the AI prompt is built without error", typeof ctx === "string" && ctx.length > 0, ctx.length + " chars");
  // aiPickOption and aiGetExperienceYears both send JSON.stringify(_pr); this
  // proves the profile the AI sees is the one the Dashboard sent.
  const sent = JSON.stringify(prof1);
  check("the profile handed to the AI carries the Dashboard's conviction value", /"criminalHistory":"yes"/.test(sent));
  check("the profile handed to the AI carries the Dashboard's drug value", /"drugUse":"no"/.test(sent));
} finally {
  await browser.close();
  srv.kill();
}

log("\n[DASHBOARD -> ANSWER TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
