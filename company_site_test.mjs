// Company-site postings ("Apply Now" / "Apply on company site") are passed
// over: they do not use a job slot, are not "skipped", and are kept out of every
// total and the success rate - on Indeed and SimplyHired alike.
//
// Seeded with the exact mix of a real 18-job SimplyHired run: 5 submitted, 1
// already applied, 1 Quick Apply that never opened, 11 company-site postings.
// Shown then as "18 jobs, 25 skipped"; the honest numbers are 7 tried, 5
// submitted, 2 skipped, 11 passed over.
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { chromium } from "playwright";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

// ---- 1. the live counters: the server's own ingestLog, fed a run's log --------
log("=== Live counters (the Dashboard tiles while a run is going) ===");
{
  const src = fs.readFileSync("server.js", "utf8");
  const a = src.indexOf("function ingestLog(S, m) {");
  const b = src.indexOf("\n}", a);
  const ingestLog = new Function("timelineTap", src.slice(a, b + 2) + "\nreturn ingestLog;")(() => {});
  const S = { logs: [], submittedCount: 0, stuckCount: 0, skippedCount: 0, externalCount: 0, recentSubmitted: [] };
  const lines = [
    "[1/7] Board-Certified Behavior Analyst",
    "  + Quick Apply - clicking...",
    "  x Quick Apply did not hand off in 45s - still on www.simplyhired.com (page never moved)",
    "  x Quick Apply did not reach smartapply.indeed.com in 45s",
    "[2/7] Pricing Analyst", "  +++ SUBMITTED +++",
    "[3/7] Category Analyst", '  ~ Company site ("Apply Now") - passed over, not counted',
    "[3/7] Private Equity Senior Analyst", '  ~ Company site ("Apply Now") - passed over, not counted',
    "[3/7] Data Analyst", "  +++ SUBMITTED +++",
    "[4/7] FinTech Product Analyst", "  ~ Already applied to this job (same Indeed account) - passed over, not counted",
    "[5/7] Legal Analyst", "  ~ Company site (not Easy Apply) - passed over, not counted",
  ];
  for (const m of lines) ingestLog(S, m);
  check("a skipped job counts once, not once per line", S.skippedCount === 1, S.skippedCount);
  check("company-site and already-applied postings are NOT counted as skipped", S.externalCount === 4, S.externalCount);
  check("submitted still counted", S.submittedCount === 2, S.submittedCount);
}

// ---- 2. the store, the API and the Dashboard ---------------------------------
const PORT = 3400 + Math.floor(Math.random() * 300);
const DB = path.join(os.tmpdir(), "companysite_" + Date.now() + ".db");
process.env.APPDB_PATH = DB;
const db = await import("./db.js");

const CLIENT = "Test Client Foxtrot";
const run = db.startRun({ runId: "cs-r1", user: "stone", client: CLIENT });
const rows = [];
const add = (n, status, title) => { for (let i = 0; i < n; i++) rows.push({ client: CLIENT, url: "https://www.simplyhired.com/job/" + status + i, jobTitle: title + " " + (i + 1), status }); };
add(5, "submitted", "Analyst");
add(1, "already_applied", "FinTech Product Analyst");
add(1, "login_required", "Board-Certified Behavior Analyst");
add(11, "not_easy_apply", "Company-site job");
db.recordResults("stone", run, rows);
db.finishRun(run, { total: 7, submitted: 5, status: "done" });

const srv = spawn(process.execPath, ["server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB }, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }

const browser = await chromium.launch();
const page = await browser.newPage();
const errs = []; page.on("pageerror", e => errs.push(e.message));
try {
  log("\n=== Run history ===");
  const h = await (await fetch(base + "/api/history")).json();
  const r0 = (h.runs || [])[0] || {};
  check("total is the 6 jobs tried, not 18 (already applied is not counted)", r0.total === 6, r0.total);
  check("skipped is 1, not 13 or 25", r0.skipped === 1, r0.skipped);
  check("the 12 passed-over postings (11 company site + 1 already applied) are reported on their own", r0.companySite === 12, r0.companySite);

  log("\n=== One client's results ===");
  const cr = await (await fetch(base + "/api/clients/" + encodeURIComponent(CLIENT) + "/results")).json();
  check("the recent list holds real applications only", (cr.recent || []).length === 6 && !(cr.recent || []).some(a => a.status === "not_easy_apply" || a.status === "already_applied"), (cr.recent || []).length);
  check("the last run reads 5 of 6", cr.runs && cr.runs[0] && cr.runs[0].total === 6 && cr.runs[0].submitted === 5, cr.runs && cr.runs[0]);

  log("\n=== The Dashboard ===");
  await page.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("page loads with no script errors", errs.length === 0, errs[0]);
  check("the live 'Company site - not counted' tile exists", (await page.locator("#stExternal").count()) === 1);
  await page.evaluate(n => renderClientResults(n), CLIENT);
  await page.waitForSelector("#clientResults .cr-tiles", { timeout: 5000 });
  const tiles = await page.$$eval("#clientResults .cr-tile", ts => Object.fromEntries(ts.filter(t => t.querySelector(".cr-num")).map(t => [t.querySelector(".cr-lbl").textContent, t.querySelector(".cr-num").textContent])));
  log("  tiles: " + JSON.stringify(tiles));
  check("All applications = 6", tiles["All applications"] === "6", tiles["All applications"]);
  check("Skipped - sign-in needed = 1", tiles["Skipped - sign-in needed"] === "1", tiles["Skipped - sign-in needed"]);
  check("Success rate = 83% (5 of 6 tried; already-applied not counted)", tiles["Success rate"] === "83%", tiles["Success rate"]);
  const text = await page.textContent("#clientResults");
  check("the 12 passed-over postings are noted separately", /12 not counted: external company websites/.test(text), text.slice(0, 200));
  check("no company-site rows in the recent list", !/Company-site job/.test(text));
  check("no script errors at any point", errs.length === 0, errs[0]);

  log("\n=== The SimplyHired log line ===");
  const { __testables: E } = await import("./automation.js");
  await page.setContent('<main><a data-testid="viewJobHeaderFooterApplyButton" href="#">Apply Now</a></main>');
  const said = []; const sh = await E.openSimplyHiredApply(page, m => said.push(m));
  check("an Apply Now posting is a company-site posting", sh.status === "not_easy_apply", sh.status);
  check('it logs "~ Company site", which the Dashboard does not count as skipped', said.some(m => m.startsWith("  ~ Company site")) && !said.some(m => m.startsWith("  x ")), said);
} finally {
  await browser.close();
  srv.kill();
}

log("\n[COMPANY SITE TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
