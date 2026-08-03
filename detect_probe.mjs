// AFTER-fix verification: runs the NEW isEasy logic (copied verbatim from
// automation.js) at the engine's exact timing (domcontentloaded + 1s) against
// real Indeed jobs, and confirms external company-site jobs still skip.
import { chromium } from "playwright";

const PROFILE = "profiles/detect_probe";
const launchOptions = {
  headless: false,
  channel: "chrome",
  viewport: { width: 1280, height: 900 },
  args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--force-device-scale-factor=0.9"]
};
const JSELS = ['a.jcs-JobTitle', 'h2.jobTitle a', 'a[data-jk]'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// === NEW isEasy, verbatim from automation.js ===
async function isEasy(p){
  const easy = ['span:has-text("Easily apply")', 'button:has-text("Apply with Indeed")', 'button:has-text("Apply now")', '#indeedApplyButton'];
  const external = ['button:has-text("Apply on company site")', 'a:has-text("Apply on company site")', 'button:has-text("Apply on company website")'];
  const deadline = Date.now() + 9000;
  for (;;) {
    for (const s of easy) { try { if ((await p.locator(s).count()) > 0) return true; } catch {} }
    for (const s of external) { try { if ((await p.locator(s).count()) > 0) return false; } catch {} }
    if (Date.now() >= deadline) return false;
    try { await p.waitForTimeout(400); } catch { return false; }
  }
}

async function whichButton(p) {
  return p.evaluate(() => {
    for (const el of document.querySelectorAll("button, a")) {
      const t = (el.innerText || "").trim();
      if (/^(apply now|apply with indeed|apply on company site|apply on company website)$/i.test(t) && (el.offsetWidth || el.offsetHeight))
        return el.tagName + ": " + t;
    }
    return "(none visible)";
  }).catch(() => "(eval failed)");
}

(async () => {
  const browser = await chromium.launchPersistentContext(PROFILE, launchOptions);
  const pg = browser.pages()[0] || await browser.newPage();

  console.log("== search: Analyst near Bridgeport, WV ==");
  await pg.goto("https://www.indeed.com/jobs?q=Analyst&l=Bridgeport%2C+WV", { timeout: 60000, waitUntil: "domcontentloaded" });
  await sleep(4000);
  let jobs = [];
  for (const s of JSELS) {
    try { await pg.waitForSelector(s, { timeout: 4000 }); jobs = await pg.$$eval(s, ls => ls.map(l => ({ title: l.innerText.trim().slice(0, 55), url: l.href }))); if (jobs.length) break; } catch {}
  }
  console.log("scraped", jobs.length, "jobs\n");

  let easyCount = 0, extCount = 0, checked = 0;
  for (const j of jobs.slice(0, 10)) {
    checked++;
    try {
      // engine's exact pre-check sequence
      await pg.goto(j.url, { timeout: 60000, waitUntil: "domcontentloaded" });
      await pg.waitForTimeout(1000);
      const t0 = Date.now();
      const easy = await isEasy(pg);
      const took = ((Date.now() - t0) / 1000).toFixed(1);
      const btn = await whichButton(pg);
      if (easy) easyCount++; else extCount++;
      console.log((easy ? "EASY    " : "SKIP    ") + "(" + took + "s)  " + j.title);
      console.log("        page shows -> " + btn + "  |  " + pg.url().slice(0, 95));
    } catch (e) {
      console.log("ERR     " + j.title + " :: " + e.message.slice(0, 100));
    }
  }
  console.log("\n== summary: " + easyCount + " easy, " + extCount + " skipped, of " + checked + " checked ==");
  await browser.close();
})();
