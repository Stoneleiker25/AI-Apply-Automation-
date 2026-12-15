// A client's details are typed ONCE, and never bleed into another client.
//
// Boots the real server.js against a throwaway database, drives the real
// Dashboard in a real browser, and RELOADS the page (a fresh document) before
// checking anything comes back. Uses client names that cannot collide with a
// real Chrome profile, and never presses Remove on a row that has a login -
// that would delete a real client's Indeed session.
import { spawn } from "child_process";
import { chromium } from "playwright";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const PORT = 3400 + Math.floor(Math.random() * 300);
const DB = "C:/Users/stone/AppData/Local/Temp/clients_test_" + Date.now() + ".db";
const srv = spawn(process.execPath, ["server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB }, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }

const A = "Test Client Alpha", B = "Test Client Beta";
const FORM_A = { role: "Credit Analyst", searchQuery: "analyst", location: "Austin, TX", phone: "5125550143",
  address: "900 Congress Ave", zip: "78701", state: "TX", licenses: "Series 7, Notary",
  criminalHistory: "no", drugUse: "no", employmentHistory: "BankVista | Credit Analyst | 2021-2026" };
const FORM_B = { role: "Warehouse Associate", location: "Dallas, TX" };

const SAVE_BTN = ".cm-save", NEW_BTN = ".cm-new";

const browser = await chromium.launch();
const page = await browser.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await page.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
const errors = [];
page.on("pageerror", e => errors.push(e.message));
let dialogs = [];
let answer = "dismiss";
page.on("dialog", async d => { dialogs.push(d.message()); if (answer === "accept") await d.accept(); else await d.dismiss(); });
let startCalls = 0;
await page.route("**/api/start", r => { startCalls++; r.fulfill({ status: 200, contentType: "application/json", body: '{"status":"intercepted"}' }); });

const fill = async (form) => {
  for (const [id, v] of Object.entries(form))
    await page.selectOption("#" + id, v).catch(async () => { await page.fill("#" + id, v).catch(() => {}); });
};
const status = () => page.textContent("#savedHint");
const settle = (ms = 900) => page.waitForTimeout(ms);

try {
  await page.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("the Dashboard script loads with no errors", errors.length === 0, errors[0]);
  check("the Saved clients card is on the page", await page.isVisible("#clientMemory"));

  log("\n=== Save a client - and run settings are NOT part of it ===");
  await page.fill("#clientName", A);
  await fill(FORM_A);
  await page.check("#cbSimplyHired");            // a run setting, not a client detail
  await page.click(SAVE_BTN);
  await settle();
  check("status confirms the save", /saved test client alpha/i.test(await status()), await status());
  const rec = await (await fetch(base + "/api/clients/" + encodeURIComponent(A))).json();
  check("the record holds the client's answers", rec.data && rec.data.zip === "78701", rec.data && rec.data.zip);
  const leaked = ["cbIndeed", "cbSimplyHired", "speed", "maxJobs", "runOn", "logFilter"].filter(k => k in (rec.data || {}));
  check("no run settings or log filter were saved", leaked.length === 0, leaked);

  log("\n=== Fresh page: typing the name OFFERS, it does not overwrite ===");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.fill("#phone", "5129999999");       // something the operator just typed
  await page.fill("#clientName", A);
  await page.dispatchEvent("#clientName", "change");
  await settle();
  check("status points at LOAD CLIENT", /press load client/i.test(await status()), await status());
  check("nothing on screen was overwritten",
    (await page.inputValue("#phone")) === "5129999999" && (await page.inputValue("#zip")) === "");

  log("\n=== Load from the picker - everything comes back, settings untouched ===");
  await page.selectOption("#savedClientPicker", A);
  await settle(1200);
  const wrong = [];
  for (const [id, v] of Object.entries(FORM_A)) if ((await page.inputValue("#" + id)) !== v) wrong.push(id);
  check("every saved field is back", wrong.length === 0, wrong);
  check("SimplyHired was NOT re-ticked", !(await page.isChecked("#cbSimplyHired")));
  check("status confirms the load", /loaded test client alpha/i.test(await status()), await status());

  log("\n=== An OLD record carrying run settings cannot re-tick SimplyHired ===");
  await fetch(base + "/api/clients", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Test Client Legacy", fields: { zip: "11111", cbSimplyHired: "1", speed: "safe" } }) });
  await page.evaluate(() => loadSavedClients());
  await page.selectOption("#savedClientPicker", "Test Client Legacy");
  await settle(1200);
  check("its client field loaded", (await page.inputValue("#zip")) === "11111");
  check("its stale SimplyHired setting was ignored", !(await page.isChecked("#cbSimplyHired")));

  log("\n=== Switching clients never leaves the first client's answers behind ===");
  await page.click(NEW_BTN);
  await page.fill("#clientName", B);
  await fill(FORM_B);
  await page.click(SAVE_BTN);
  await settle();
  await page.selectOption("#savedClientPicker", A); await settle(1200);
  check("Alpha loaded with its ZIP", (await page.inputValue("#zip")) === "78701");
  await page.selectOption("#savedClientPicker", B); await settle(1200);
  check("Beta has NO ZIP - Alpha's did not carry over", (await page.inputValue("#zip")) === "", await page.inputValue("#zip"));
  check("Beta has NO criminal-history answer from Alpha", (await page.inputValue("#criminalHistory")) === "", await page.inputValue("#criminalHistory"));
  check("Beta's own role is there", (await page.inputValue("#role")) === FORM_B.role);

  log("\n=== New client clears everything ===");
  await page.click(NEW_BTN);
  await settle(400);
  check("name cleared", (await page.inputValue("#clientName")) === "");
  check("role cleared", (await page.inputValue("#role")) === "");

  log("\n=== Start will not quietly run one client with another's answers ===");
  await page.selectOption("#savedClientPicker", A); await settle(1200);
  await page.fill("#clientName", "Somebody Else");
  dialogs = []; answer = "dismiss";
  const before = startCalls;
  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button")).find(x => /start applying/i.test(x.textContent));
    if (b) b.click();
  });
  await settle(800);
  check("Start asked before mixing two clients", dialogs.some(m => /still holds test client alpha/i.test(m)), dialogs[0]);
  check("and did not start when declined", startCalls === before, startCalls - before);

  log("\n=== Saved Clients list: labeled dates, today's save on top ===");
  await page.evaluate(() => loadProfiles());
  await settle(900);
  const today = await page.evaluate(() => new Date().toLocaleString([], { month: "short", day: "numeric", year: "numeric" }));
  const rows = await page.$$eval(".client-row", rs => rs.map(r => r.innerText.replace(/\s+/g, " ")));
  const alpha = rows.find(r => r.includes("Test Client Alpha")) || "";
  check("the row says when its DETAILS were saved", alpha.includes("Details saved " + today), alpha.slice(0, 120));
  check("a just-saved client is listed first", !!rows[0] && /Test Client (Alpha|Beta|Legacy)/.test(rows[0]), (rows[0] || "").slice(0, 60));
  check("rows are labeled with what they hold", rows.some(r => /Details only/.test(r)), rows.length + " rows");

  log("\n=== Remove on a details-only row deletes the saved details only ===");
  dialogs = []; answer = "accept";
  const betaRow = page.locator(".client-row", { hasText: "Test Client Beta" });
  check("Beta has no login, so Remove is safe to press here", /Details only/.test(await betaRow.innerText()));
  await betaRow.locator("button", { hasText: "Remove" }).click();
  await settle(1000);
  check("the confirm named exactly what would go",
    dialogs.some(m => /saved details for Test Client Beta/.test(m) && !/login/i.test(m)), dialogs[0]);
  const left = (await (await fetch(base + "/api/clients")).json()).clients.map(c => c.name);
  check("Beta's saved details are gone", !left.includes(B), left);
  check("no script errors on the page at any point", errors.length === 0, errors[0]);
} finally {
  await browser.close();
  srv.kill();
}

log("\n[SAVED CLIENTS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
