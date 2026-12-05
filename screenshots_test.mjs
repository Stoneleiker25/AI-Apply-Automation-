// Screenshots of applications that did not go through: taken by the engine,
// stored with the application, served to the Dashboard, shown as a link.
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const b = await chromium.launch();

// 1. The engine attaches a screenshot to a stuck result, not to a submitted one.
const pg = await b.newPage();
await pg.setContent("<h1>Add work experience</h1><p>Select a year to continue.</p>");
const stuck = { status: "stuck_in_form", url: "https://example.com/job/1" };
await E.attachScreenshot(pg, stuck, { name: "Shot Test" });
check("stuck result gets a screenshot", !!stuck.screenshotPath && fs.existsSync(path.join("screenshots", stuck.screenshotPath)), stuck.screenshotPath);
const ok = { status: "submitted", url: "https://example.com/job/2" };
await E.attachScreenshot(pg, ok, { name: "Shot Test" });
check("submitted result gets none", !ok.screenshotPath);

// 2. The server serves it, and the Dashboard links to it.
const PORT = 4500 + Math.floor(Math.random() * 80);
const DB = path.resolve("..", "shots_" + Date.now() + ".db").replace(/\\/g, "/");
const srv = spawn(process.execPath, ["--experimental-sqlite", "server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB, USERS: "", DASHBOARD_PASSWORD: "" }, stdio: "ignore" });
const base = "http://localhost:" + PORT;
for (let i = 0; i < 80; i++) { try { await fetch(base + "/api/health"); break; } catch {} await new Promise(r => setTimeout(r, 250)); }
try {
  const img = await fetch(base + "/api/screenshots/" + encodeURIComponent(stuck.screenshotPath));
  check("server serves the screenshot as an image", img.status === 200 && /image\/png/.test(img.headers.get("content-type") || ""), img.status);
  check("missing file -> 404", (await fetch(base + "/api/screenshots/nope-1.png")).status === 404);
  check("path tricks refused", (await fetch(base + "/api/screenshots/..%2Fserver.js")).status !== 200);

  // Record a result the way the server does, then open the client's results.
  const db = await import("./db.js?" + Date.now()).catch(() => null);
  process.env.APPDB_PATH = DB;
  const store = await import("./db.js");
  const NAME = "Shot Test";
  store.recordResult("stone", null, { ...stuck, client: NAME, jobTitle: "Senior Appraiser", company: "Newmark", source: "indeed", aiNote: "Indeed needed the End date year, and the robot could not pick it." });
  await fetch(base + "/api/clients", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: NAME, fields: { phone: "5125550100" } }) });
  const r = await (await fetch(base + "/api/clients/" + encodeURIComponent(NAME) + "/results")).json();
  const row = (r.recent || []).find(a => a.job_title === "Senior Appraiser");
  check("results include the screenshot", row && row.screenshot_path === stuck.screenshotPath, row && row.screenshot_path);
  check("results include the AI note (new column added to the table)", row && /End date year/.test(row.ai_note || ""), row && row.ai_note);

  const p = await b.newPage(); const errors = []; p.on("pageerror", e => errors.push(e.message));
  await p.goto(base + "/apply"); await p.waitForTimeout(1000);
  await p.evaluate(n => loadClientDetails(n), NAME); await p.waitForTimeout(1500);
  const link = await p.$("a:has-text('View screenshot')");
  check("Dashboard shows a View screenshot link", !!link);
  check("Dashboard shows Claude's sentence", /Indeed needed the End date year/.test(await p.textContent("#clientResults")));
  if (link) check("link points at the screenshot", (await link.getAttribute("href")).endsWith(encodeURIComponent(stuck.screenshotPath)));
  check("no script errors", errors.length === 0, errors);
  await fetch(base + "/api/clients/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: NAME }) });
} finally {
  srv.kill(); await b.close();
  try { fs.unlinkSync(path.join("screenshots", stuck.screenshotPath)); } catch {}
}
console.log("[SCREENSHOTS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
