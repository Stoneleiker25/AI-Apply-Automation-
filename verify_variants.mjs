// Real-Indeed verification of BOTH Easy Apply button variants + external skip.
// Uses the logged-in automation profile. Clicks into the Easy Apply flow to
// prove entry (Tests 1 & 2), then closes WITHOUT submitting. Test 3 confirms
// external company-site jobs are skipped.
import { chromium } from "playwright";

const PROFILE = "profiles/stone_leiker";
const launchOptions = {
  headless: false,
  channel: "chrome",
  viewport: { width: 1280, height: 900 },
  args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--force-device-scale-factor=0.9"]
};
const JSELS = ['a.jcs-JobTitle', 'h2.jobTitle a', 'a[data-jk]'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// === isEasy — VERBATIM from current automation.js ===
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

// engine's getTab/getFrame logic (verbatim behavior)
function getTab(ctx, mp){ for (const p of ctx.pages()) if (p !== mp && (p.url().includes("smartapply") || p.url().includes("indeedapply") || p.url().includes("apply"))) return p; return null; }
async function getFrame(p){ for (const f of p.frames()) if (f !== p.mainFrame() && (f.url().includes("indeedapply") || f.url().includes("apply"))) return f; return null; }

async function visibleApplyLabel(p) {
  return p.evaluate(() => {
    const el = document.querySelector("#indeedApplyButton");
    if (el && (el.offsetWidth || el.offsetHeight)) return (el.innerText || "").trim();
    for (const b of document.querySelectorAll("button, a")) {
      const t = (b.innerText || "").trim();
      if (/^(apply now|apply with indeed|apply on company site|apply on company website)$/i.test(t) && (b.offsetWidth || b.offsetHeight)) return t;
    }
    return null;
  }).catch(() => null);
}

async function clickIntoFlow(pg, label) {
  // engine's click order: text candidates via btn(), then #indeedApplyButton force-click
  try { await pg.locator('#indeedApplyButton').first().click({ force: true }); } catch (e) { return "click failed: " + e.message.slice(0, 80); }
  await sleep(3500);
  const tab = getTab(pg.context(), pg);
  if (tab) {
    const u = tab.url().slice(0, 90);
    await tab.close().catch(() => {});
    return "FLOW ENTERED (new tab: " + u + ")";
  }
  const fr = await getFrame(pg);
  if (fr) return "FLOW ENTERED (iframe: " + fr.url().slice(0, 90) + ")";
  // same-page navigation?
  if (/smartapply|indeedapply/.test(pg.url())) { const u = pg.url().slice(0, 90); return "FLOW ENTERED (same page: " + u + ")"; }
  return "no flow detected after click (url=" + pg.url().slice(0, 80) + ")";
}

(async () => {
  const browser = await chromium.launchPersistentContext(PROFILE, launchOptions);
  const pg = browser.pages()[0] || await browser.newPage();

  await pg.goto("https://www.indeed.com/", { timeout: 60000, waitUntil: "domcontentloaded" });
  await sleep(3000);
  const loggedIn = await pg.evaluate(() => !!document.querySelector('[data-gnav-element-name="AccountMenu"], [data-testid="AccountMenu"], [aria-label="account menu" i], img[data-testid="gnav-avatar"]')).catch(() => false);
  console.log("logged in:", loggedIn, "| url:", pg.url().slice(0, 70));

  await pg.goto("https://www.indeed.com/jobs?q=Analyst&l=Remote", { timeout: 60000, waitUntil: "domcontentloaded" });
  await sleep(4000);
  let jobs = [];
  for (const s of JSELS) {
    try { await pg.waitForSelector(s, { timeout: 4000 }); jobs = await pg.$$eval(s, ls => ls.map(l => ({ title: l.innerText.trim().slice(0, 55), url: l.href }))); if (jobs.length) break; } catch {}
  }
  console.log("scraped", jobs.length, "jobs\n");

  const done = { "apply now": false, "apply with indeed": false, external: false };
  let checked = 0;
  for (const j of jobs) {
    if (checked >= 14 || (done["apply now"] && done["apply with indeed"] && done.external)) break;
    checked++;
    try {
      await pg.goto(j.url, { timeout: 60000, waitUntil: "domcontentloaded" });
      await pg.waitForTimeout(1000); // engine timing
      const t0 = Date.now();
      const easy = await isEasy(pg);
      const took = ((Date.now() - t0) / 1000).toFixed(1);
      const label = (await visibleApplyLabel(pg)) || "(?)";
      const lkey = label.toLowerCase();
      console.log((easy ? "EASY" : "SKIP") + " (" + took + "s) [" + label + "] " + j.title);
      if (label === "(?)") {
        // blank/challenge page? show what we actually got
        const diag = await pg.evaluate(() => ({ t: document.title.slice(0, 60), w: !!document.querySelector("#indeedApplyButton"), len: document.body.innerText.length })).catch(e => ({ err: e.message.slice(0, 60) }));
        console.log("   page diag:", JSON.stringify(diag), "| url:", pg.url().slice(0, 80));
      }

      if (!easy && /company site|company website/.test(lkey) && !done.external) {
        done.external = true;
        console.log("   TEST 3 PASS: external job skipped, button was '" + label + "'");
      }
      if (easy && (lkey === "apply now" || lkey === "apply with indeed") && !done[lkey]) {
        const r = await clickIntoFlow(pg, label);
        console.log("   TEST (" + label + "): " + r);
        if (r.startsWith("FLOW ENTERED")) done[lkey] = true;
      }
      await sleep(2500 + Math.random() * 2000); // human-ish pacing between jobs
    } catch (e) { console.log("ERR  " + j.title + " :: " + e.message.slice(0, 90)); }
  }

  console.log("\n=== RESULTS ===");
  console.log("Apply now         detect+click+flow:", done["apply now"] ? "PASS" : "not found/failed");
  console.log("Apply with Indeed detect+click+flow:", done["apply with indeed"] ? "PASS" : "not found/failed");
  console.log("External skip:                      ", done.external ? "PASS" : "not found/failed");
  await browser.close();
})();
