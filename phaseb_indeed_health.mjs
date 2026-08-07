// Is Indeed Easy Apply actually opening right now, or is this profile being
// rate-limited / blocked?
//
// Clicks Apply on real Indeed jobs and then judges the result with the
// PRODUCTION isApplicationSurface() - the same three-way test the engine uses -
// instead of "are there any buttons", which counts the job page's own search
// box as success. Dumps what the page says when no surface appears.
//
// Read-only diagnosis: fills nothing, submits nothing.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const { getIndeed, getSH, btn, isApplicationSurface, isApplyUrl, openSimplyHiredApply } = E;
const PROFILE_DIR = process.env.SH_PROFILE || "profiles/stone_leiker";
const WATCH_MS = Number(process.env.HEALTH_WATCH_MS || 40000);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

async function findSurface(ctx, mp) {
  for (const p of ctx.pages()) {
    if (p === mp || p.isClosed()) continue;
    if (await isApplicationSurface(p)) return { obj: p, kind: "tab" };
  }
  for (const f of mp.frames()) {
    if (f === mp.mainFrame()) continue;
    if (await isApplicationSurface(f)) return { obj: f, kind: "iframe" };
  }
  if (await isApplicationSurface(mp)) return { obj: mp, kind: "main page" };
  return null;
}

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false, channel: "chrome", viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run"]
  });
  const mp = ctx.pages()[0] || await ctx.newPage();
  const results = [];
  try {
    // --- is the session even alive? -----------------------------------------
    await mp.goto("https://myjobs.indeed.com/applied", { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(4000);
    const my = await mp.evaluate(() => (document.body.innerText || "").slice(0, 400)).catch(() => "");
    const signedIn = !/sign in|log in|create an account/i.test(my.slice(0, 200));
    log("Indeed session signed in: " + signedIn);
    log("  my-jobs says: " + my.replace(/\s+/g, " ").slice(0, 130));

    // --- Indeed Easy Apply ---------------------------------------------------
    const jobs = await getIndeed(mp, process.env.HEALTH_SEARCH || "warehouse", "Austin, TX", 25, log).catch(() => []);
    log("\nIndeed discovery returned " + jobs.length + " job(s)");
    let tried = 0;
    for (const j of jobs) {
      if (tried >= 3) break;
      await mp.goto(j.url, { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(2500);
      const ac = await btn(mp, ["Apply now", "Apply with Indeed", "Easily apply", "Quick Apply"], { fallbackPrimary: false }).catch(() => null);
      if (!ac) continue;
      tried++;
      log("\n=== " + (j.title || "").slice(0, 46) + " ===");
      log("  clicked: " + ac);

      const t0 = Date.now();
      let found = null;
      while (Date.now() - t0 < WATCH_MS && !found) {
        found = await findSurface(ctx, mp);
        if (!found) await sleep(1000);
      }
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      if (found) {
        log("  => OPENED after " + secs + "s on the " + found.kind + ": " + found.obj.url().slice(0, 90));
        results.push({ title: j.title, opened: true, secs });
      } else {
        // What IS on screen? This is the evidence for a block vs a slow load.
        const urls = [];
        for (const p of ctx.pages()) { try { urls.push("page " + p.url().slice(0, 80)); } catch {} }
        for (const f of mp.frames()) { try { if (isApplyUrl(f.url()) || /indeed/.test(f.url())) urls.push("frame " + f.url().slice(0, 80)); } catch {} }
        const txt = await mp.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 300)).catch(() => "(unreadable)");
        log("  => NEVER OPENED within " + secs + "s");
        for (const u of urls.slice(0, 6)) log("     " + u);
        log("     page text: " + txt.slice(0, 200));
        results.push({ title: j.title, opened: false, secs, urls, txt });
      }
      for (const p of ctx.pages()) if (p !== mp) await p.close().catch(() => {});
      await sleep(2000);
    }

    // --- SimplyHired Quick Apply, for comparison -----------------------------
    log("\n=== SimplyHired Quick Apply (comparison) ===");
    const sh = await getSH(mp, process.env.HEALTH_SEARCH || "warehouse", "Austin, TX", 20, () => {}).catch(() => []);
    const quick = sh.filter(x => x.quickApply);
    log("  " + quick.length + " Quick Apply of " + sh.length);
    let shOk = 0, shTried = 0;
    for (const j of quick.slice(0, 2)) {
      shTried++;
      await mp.goto(j.url, { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(2200);
      const res = await openSimplyHiredApply(mp, () => {}).catch(() => null);
      const ok = !!(res && res.ok && /smartapply/.test(mp.url()));
      if (ok) shOk++;
      log("  " + (j.title || "").slice(0, 40).padEnd(42) + (ok ? "OPENED" : "no (" + ((res && res.status) || "?") + ")"));
      for (const p of ctx.pages()) if (p !== mp) await p.close().catch(() => {});
      await sleep(1500);
    }

    log("\n================ HEALTH ================");
    log("Indeed session      : " + (signedIn ? "signed in" : "NOT SIGNED IN"));
    log("Indeed Easy Apply   : " + results.filter(r => r.opened).length + " of " + results.length + " opened");
    log("SimplyHired Quick   : " + shOk + " of " + shTried + " opened");
  } catch (e) { log("FATAL: " + e.message); }
  finally { await ctx.close().catch(() => {}); }
  process.exit(0);
})();
