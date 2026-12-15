// Custom answers: the operator's own per-client answers, checked before any
// built-in rule - on radios, text boxes and dropdowns. Plus the client results
// view and the clearer felony control on the Dashboard.
import { spawn } from "child_process";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const RULES = "felony | No\ndrug test | Yes\ntest | Maybe\nhow did you hear | Indeed\ndesired salary | 70000\nfavorite color | Blue";
const PR = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no", customAnswers: RULES };

log("=== Matching ===");
check("every word must appear: 'felony' rule matches a felony question",
  E.customAnswerFor("Have you ever been convicted of a felony?", PR) === "No");
check("plural still matches: 'felonies'", E.customAnswerFor("Do you have any felonies on record?", PR) === "No");
check("the most specific rule wins: 'drug test' over 'test'",
  E.customAnswerFor("Are you willing to take a drug test?", PR) === "Yes", E.customAnswerFor("Are you willing to take a drug test?", PR));
check("a partial word does not match: 'test' is not in 'testimony'", E.customAnswerFor("Please provide a testimony", PR) === null);
check("no rules -> null", E.customAnswerFor("Have you ever been convicted of a felony?", { name: "x" }) === null);

log("\n=== Custom answers beat the built-in rules ===");
check("operator's 'felony | No' wins over Criminal History = Yes",
  E.decideAnswer("Have you ever been convicted of a felony?", ["Yes", "No"], { ...PR, criminalHistory: "yes" }) === "No");
check("a question with no custom rule still uses the built-in rules",
  E.decideAnswer("Are you legally authorized to work in the United States?", ["Yes", "No"], PR) === "Yes");

log("\n=== On the page: radio, text box, dropdown ===");
const browser = await chromium.launch();
const page = await browser.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await page.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
try {
  await page.setContent(`<main>
    <fieldset><legend>Are you willing to take a drug test? *</legend>
      <label><input type="radio" name="dt" value="y"> Yes</label><label><input type="radio" name="dt" value="n"> No</label></fieldset>
    <label for="fc">What is your favorite color? *</label><input type="text" id="fc" aria-required="true">
    <label for="sal">Desired salary *</label><input type="text" id="sal" aria-required="true">
    <label for="src">How did you hear about this job? *</label>
    <select id="src" required><option value="">Select</option><option>LinkedIn</option><option>Indeed</option><option>Other</option></select>
    <button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", PR, () => {});
  const dt = await page.$eval('input[name="dt"]:checked', e => e.parentElement.innerText.trim()).catch(() => "(none)");
  check("radio: drug test -> Yes", dt === "Yes", dt);
  check("text: a question no rule knows -> the custom answer", (await page.inputValue("#fc")) === "Blue", await page.inputValue("#fc"));
  check("text: custom salary wins", (await page.inputValue("#sal")) === "70000", await page.inputValue("#sal"));
  const src = await page.$eval("#src", s => s.options[s.selectedIndex].text);
  check("dropdown: how did you hear -> Indeed", src === "Indeed", src);
} finally {
  await browser.close();
}

log("\n=== Dashboard: felony control, custom answers box, results ===");
const PORT = 3800 + Math.floor(Math.random() * 150);
const DB = "C:/Users/stone/AppData/Local/Temp/custom_" + Date.now() + ".db";
const srv = spawn(process.execPath, ["server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB }, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }

const b2 = await chromium.launch();
const p2 = await b2.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await p2.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
const errs = []; p2.on("pageerror", e => errs.push(e.message));
let captured = null;
await p2.route("**/api/start", async r => { captured = JSON.parse(r.request().postData() || "{}"); await r.fulfill({ status: 200, contentType: "application/json", body: "{}" }); });
try {
  await p2.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("page loads with no script errors", errs.length === 0, errs[0]);
  const lbl = await p2.$eval("#criminalHistory", s => s.closest(".form-group").querySelector("label").textContent);
  check("the felony control is labeled clearly", /felony/i.test(lbl), lbl);
  check("the Custom answers box is on the page", await p2.isVisible("#customAnswers"));

  await p2.fill("#clientName", "Test Client Delta");
  await p2.fill("#role", "Analyst");
  await p2.fill("#searchQuery", "analyst");
  await p2.fill("#customAnswers", "felony | No\ndrug test | Yes");
  await p2.evaluate(() => { const b = Array.from(document.querySelectorAll("button")).find(x => /start applying/i.test(x.textContent)); b && b.click(); });
  for (let i = 0; i < 30 && !captured; i++) await p2.waitForTimeout(150);
  check("custom answers reach the run", ((captured && captured.profile) || {}).customAnswers === "felony | No\ndrug test | Yes",
    ((captured && captured.profile) || {}).customAnswers);

  await p2.click(".cm-save"); await p2.waitForTimeout(900);
  await p2.reload({ waitUntil: "domcontentloaded" });
  await p2.evaluate(() => loadSavedClients());
  await p2.selectOption("#savedClientPicker", "Test Client Delta");
  await p2.waitForTimeout(1300);
  check("custom answers come back with the client", (await p2.inputValue("#customAnswers")).includes("drug test | Yes"));

  // Results: seed two applications through the API-level store, then reload.
  await fetch(base + "/api/clients", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Test Client Delta", fields: { role: "Analyst" } }) });
  const r0 = await (await fetch(base + "/api/clients/" + encodeURIComponent("Test Client Delta") + "/results")).json();
  check("results endpoint answers for a client with no applications yet", r0.available === true && Array.isArray(r0.recent), r0.recent && r0.recent.length);
  const resultsShown = await p2.$eval("#clientResults", e => e.innerText).catch(() => "");
  check("the results area shows for a loaded client", /results for test client delta/i.test(resultsShown), resultsShown.slice(0, 80));
  check("no script errors at any point", errs.length === 0, errs[0]);
} finally {
  await b2.close();
  srv.kill();
}

log("\n[CUSTOM ANSWERS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
