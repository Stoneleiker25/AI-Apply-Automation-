// A client's details are typed ONCE.
//
// profiles/ already kept the Chrome login per client; nothing kept the form.
// So running Client A again next week meant re-typing his address, licences,
// history and every dropdown by hand. This stores the whole form against the
// client name and brings it back.
//
// Nothing is mocked: the real server.js is booted, a real browser fills the
// real Dashboard, and the page is then RELOADED - a fresh document, no state
// carried over - before checking that the answers come back.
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

let up = false;
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(base + "/api/health")).ok) { up = true; break; } } catch {}
  await new Promise(r => setTimeout(r, 250));
}
check("server booted", up);

const browser = await chromium.launch();
const page = await browser.newPage();

// What someone would actually type for Client A, once.
const FORM = {
  role: "Credit Analyst", searchQuery: "analyst", location: "Austin, TX",
  phone: "5125550143", email: "clienta@example.com",
  address: "900 Congress Ave", zip: "78701", state: "TX", country: "United States",
  usCitizen: "yes", sponsorship: "no", criminalHistory: "no", drugUse: "no",
  driversLicense: "yes", professionalLicense: "yes", licenses: "Series 7, Notary",
  education: "Associate degree", currentTitle: "Credit Analyst", currentEmployer: "BankVista",
  skills: "Excel, SQL, Underwriting", languages: "English, Spanish",
  employmentHistory: "BankVista | Credit Analyst | 2021-2026",
};

try {
  log("\n=== Fill Client A's form once and save ===");
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.fill("#clientName", "Client A");
  for (const [id, v] of Object.entries(FORM)) {
    await page.selectOption("#" + id, v).catch(async () => { await page.fill("#" + id, v).catch(() => {}); });
  }
  await page.evaluate(() => saveClientDetails());
  await page.waitForTimeout(900);

  const saved = await (await fetch(base + "/api/clients")).json();
  check("Client A is listed as a saved client", (saved.clients || []).some(c => c.name === "Client A"), (saved.clients || []).map(c => c.name));

  log("\n=== Reload the page - a fresh document, nothing carried over ===");
  await page.reload({ waitUntil: "domcontentloaded" });
  const blank = await page.inputValue("#zip");
  check("the form really is empty after reload", blank === "", blank);

  log("\n=== Type 'Client A' again - his details come back ===");
  await page.fill("#clientName", "Client A");
  await page.dispatchEvent("#clientName", "change");
  await page.waitForTimeout(1200);

  let wrong = [];
  for (const [id, want] of Object.entries(FORM)) {
    const got = await page.inputValue("#" + id).catch(() => "(missing)");
    if (String(got).trim() !== String(want).trim()) wrong.push(id + ": " + JSON.stringify(got) + " != " + JSON.stringify(want));
  }
  check("every saved field came back", wrong.length === 0, wrong.slice(0, 6));
  check("the address is back", (await page.inputValue("#address")) === FORM.address);
  check("the ZIP is back", (await page.inputValue("#zip")) === FORM.zip);
  check("the licences are back", (await page.inputValue("#licenses")) === FORM.licenses);
  check("the background dropdowns are back", (await page.inputValue("#criminalHistory")) === "no");
  check("the work history textarea is back", (await page.inputValue("#employmentHistory")) === FORM.employmentHistory);

  log("\n=== A client with nothing saved does not wipe the form ===");
  await page.fill("#phone", "5120000000");
  await page.fill("#clientName", "Someone New");
  await page.dispatchEvent("#clientName", "change");
  await page.waitForTimeout(900);
  check("the typed phone was left alone", (await page.inputValue("#phone")) === "5120000000", await page.inputValue("#phone"));

  log("\n=== Saving again updates rather than duplicating ===");
  await page.fill("#clientName", "Client A");
  await page.dispatchEvent("#clientName", "change");
  await page.waitForTimeout(1200);   // let the restore land BEFORE editing
  await page.fill("#zip", "78702");
  await page.evaluate(() => saveClientDetails());
  await page.waitForTimeout(900);
  const after = await (await fetch(base + "/api/clients")).json();
  check("still exactly one Client A", (after.clients || []).filter(c => c.name === "Client A").length === 1, (after.clients || []).map(c => c.name));
  const back = await (await fetch(base + "/api/clients/" + encodeURIComponent("Client A"))).json();
  check("the updated ZIP was stored", back.data.zip === "78702", back.data.zip);
} finally {
  await browser.close();
  srv.kill();
}

log("\n[SAVED CLIENTS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
