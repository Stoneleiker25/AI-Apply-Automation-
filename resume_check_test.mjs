// "Check against resume" on the Dashboard: empty or junk contact fields are
// filled from the client's resume, and a field where the Dashboard and the
// resume genuinely disagree is pointed out - never silently overwritten.
//
// Boots the real server against a throwaway database, uploads a real resume
// for a test client through the real upload endpoint, and drives the real
// Dashboard. The uploaded copy lives under uploads/ as "stone__test_client_echo.pdf"
// and is removed at the end.
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { chromium } from "playwright";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const SRC = "uploads/stone__stone_leiker.pdf";
if (!fs.existsSync(SRC)) { log("  (no resume to test with - skipped)"); process.exit(0); }

const PORT = 3950 + Math.floor(Math.random() * 40);
const DB = path.join(process.env.TEMP || "C:/Users/stone/AppData/Local/Temp", "rcheck_" + Date.now() + ".db");
const srv = spawn(process.execPath, ["server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB }, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }

const CLIENT = "Test Client Echo";
const browser = await chromium.launch();
const page = await browser.newPage();
const errs = []; page.on("pageerror", e => errs.push(e.message));
try {
  // Upload the resume through the real endpoint.
  const fd = new FormData();
  fd.append("clientName", CLIENT);
  fd.append("resume", new Blob([fs.readFileSync(SRC)], { type: "application/pdf" }), "resume.pdf");
  const up = await (await fetch(base + "/api/upload-resume", { method: "POST", body: fd })).json();
  check("resume uploaded for the test client", up.success !== false, up.error);

  const rc = await (await fetch(base + "/api/clients/" + encodeURIComponent(CLIENT) + "/resume-check")).json();
  check("the server reads contact details from that resume", rc.found && /linkedin\.com\/in\//i.test((rc.contact || {}).linkedin), rc.contact && rc.contact.linkedin);

  await page.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("page loads with no script errors", errs.length === 0, errs[0]);
  await page.fill("#clientName", CLIENT);
  // Exactly the junk that was saved for the real client, plus a real but
  // DIFFERENT email, which must be reported rather than replaced.
  await page.fill("#phone", "");
  await page.fill("#email", "someone.else@example.com");
  await page.fill("#linkedin", "DSF");
  await page.fill("#github", "FS");
  await page.fill("#website", "DSF");

  await page.click("text=Check against resume");
  await page.waitForTimeout(1200);
  const msg = await page.textContent("#savedHint");
  log("  status: " + msg);

  check("empty phone filled from the resume", /\d{3}.*\d{3}.*\d{4}/.test(await page.inputValue("#phone")), await page.inputValue("#phone"));
  check('junk LinkedIn "DSF" replaced with the real link', /linkedin\.com\/in\//i.test(await page.inputValue("#linkedin")), await page.inputValue("#linkedin"));
  check('junk GitHub "FS" replaced', /github\.com\//i.test(await page.inputValue("#github")), await page.inputValue("#github"));
  // Replaced only when the resume carries a personal site to replace it with.
  if (rc.contact && rc.contact.website) check('junk Website "DSF" replaced', (await page.inputValue("#website")) !== "DSF", await page.inputValue("#website"));
  else log("  (this resume has no personal website - website check skipped)");
  check("a real but different email is NOT overwritten", (await page.inputValue("#email")) === "someone.else@example.com");
  check("...and the difference is pointed out", /differ/i.test(msg) && /email/i.test(msg), msg);
  check("the operator is told to save", /save details/i.test(msg));

  // A client with no resume uploaded gets a clear message, not an error.
  await page.fill("#clientName", "Test Client Without Resume");
  await page.click("text=Check against resume");
  await page.waitForTimeout(800);
  check("no resume -> a clear message", /no resume uploaded/i.test(await page.textContent("#savedHint")), await page.textContent("#savedHint"));
  check("no script errors at any point", errs.length === 0, errs[0]);
} finally {
  await browser.close();
  srv.kill();
  try { fs.rmSync("uploads/stone__test_client_echo.pdf", { force: true }); } catch {}
}

log("\n[RESUME CHECK TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
