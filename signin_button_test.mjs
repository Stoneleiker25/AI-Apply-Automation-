// The Dashboard's "Sign in to Indeed" button: opens the client's Chrome on
// Indeed only - it sends signInOnly, needs just the name, and never saves the
// half-filled form over the client's record.
import { spawn } from "child_process";
import path from "path";
import os from "os";
import { chromium } from "playwright";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PORT = 3600 + Math.floor(Math.random() * 100);
const DB = path.join(os.tmpdir(), "signin_" + Date.now() + ".db");
const srv = spawn(process.execPath, ["server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB }, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }

const browser = await chromium.launch();
const page = await browser.newPage();
const errs = []; page.on("pageerror", e => errs.push(e.message));
try {
  // The server refuses a sign-in with no client name - and does not start anything.
  const bad = await fetch(base + "/api/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signInOnly: true }) });
  check("no Client Name -> refused", bad.status === 400, bad.status);

  await page.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("Dashboard loads with no script errors", errs.length === 0, errs[0]);
  check("the Sign in to Indeed button is there", (await page.locator("#signInBtn").count()) === 1);

  let sent = null;
  await page.route("**/api/start", async route => {
    try { sent = JSON.parse(route.request().postData() || "{}"); } catch { sent = {}; }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "intercepted" }) });
  });
  await page.fill("#clientName", "Test Client Sign In");
  await page.click("#signInBtn");
  for (let i = 0; i < 30 && !sent; i++) await page.waitForTimeout(100);
  check("the button asks for sign-in only", sent && sent.signInOnly === true, sent);
  check("...with just the name (no role or search needed)", sent && sent.name === "Test Client Sign In" && !sent.role, sent);
  check("...and sends no form fields to save", sent && !("fields" in sent), sent && Object.keys(sent));
  check("no script errors", errs.length === 0, errs[0]);
} finally {
  await browser.close();
  srv.kill();
}
log("\n[SIGN-IN BUTTON TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
