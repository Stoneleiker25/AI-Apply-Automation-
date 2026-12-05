// Relocation questions are always answered Yes, for every client - including
// one whose saved Dashboard data still says "No". A Custom answers line is the
// only way to answer otherwise.
//
// Real case: "Will you be able to relocate to be within reasonable commuting
// distance from Reston, VA 20191? Yes / No / Doesn't apply".
import { spawn } from "child_process";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const Q = "Will you be able to relocate to be within reasonable commuting distance from Reston, VA 20191?";
const OPTS = ["Yes", "No", "Doesn't apply"];
E.__setAnswerCtx({ resumeText: "Data analyst.", profile: {} });

log("=== Radio questions ===");
for (const v of [undefined, "decline", "yes", "no"]) {
  const a = E.decideAnswer(Q, OPTS, { location: "Austin, TX", willingToRelocate: v });
  check("Dashboard said " + JSON.stringify(v) + " -> Yes", a === "Yes", a);
}
check("\"Are you willing to relocate?\" with a saved No -> Yes",
      E.decideAnswer("Are you willing to relocate?", ["Yes", "No"], { willingToRelocate: "no" }) === "Yes");
check("a Custom answers line still overrides it",
      E.decideAnswer(Q, OPTS, { customAnswers: "relocate | No" }) === "No");

log("\n=== Dropdowns ===");
check("custom dropdown with No first -> Yes", E.pickOptionIndex("Willing to relocate?", ["Select", "No", "Yes"], { willingToRelocate: "no" }) === 2);
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main><label for="r">Are you open to relocation? *</label>
    <select id="r"><option value="">Select</option><option value="n">No</option><option value="y">Yes</option></select>
    <button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", { name: "Stone Leiker", location: "Austin, TX", willingToRelocate: "no" }, () => {});
  const shown = await page.$eval("#r", s => s.options[s.selectedIndex].text);
  check("native dropdown with No first -> Yes (was the first option)", shown === "Yes", shown);
} finally { await browser.close(); }

log("\n=== The Dashboard ===");
const PORT = 3900 + Math.floor(Math.random() * 50);
const srv = spawn(process.execPath, ["server.js", String(PORT)], { stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
const b2 = await chromium.launch();
const p2 = await b2.newPage();
const errs = []; p2.on("pageerror", e => errs.push(e.message));
try {
  await p2.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("page loads with no script errors", errs.length === 0, errs[0]);
  check('the field reads "Yes - always" and cannot be changed',
        (await p2.$eval("#willingToRelocate", s => s.options[s.selectedIndex].text + "|" + s.disabled)) === "Yes - always|true");
} finally { await b2.close(); srv.kill(); }

log("\n[RELOCATION TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
