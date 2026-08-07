// Why did 25 of 30 verification applications die on
// smartapply.indeed.com/beta/indeedapply/preloadresumeapply?
//
// Clicks Apply on real Indeed Easy Apply jobs and then WATCHES that page once a
// second for up to 60s, recording url + visible button count + heading. Answers
// one question: does the interstitial eventually resolve into the real form
// (so the engine is simply too impatient), or does it never resolve (so Indeed
// is refusing the session)?
//
// Read-only observation. It fills nothing and submits nothing.
import { chromium } from "playwright";
import fs from "fs";
import { __testables as E } from "./automation.js";

const { getIndeed, btn } = E;
const PROFILE_DIR = process.env.SH_PROFILE || "profiles/stone_leiker";
const WATCH_MS = Number(process.env.PRELOAD_WATCH_MS || 60000);
const JOBS = Number(process.env.PRELOAD_JOBS || 3);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

const SNAP = `(() => {
  const btns = [...document.querySelectorAll('button,[role=button],input[type=submit]')]
    .filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 || r.height > 0; })
    .map(b => (b.innerText || b.value || '').replace(/\\s+/g,' ').trim()).filter(Boolean);
  const inputs = [...document.querySelectorAll('input,select,textarea')].filter(e => e.type !== 'hidden').length;
  const h = document.querySelector('h1,h2');
  return { url: location.href, buttons: btns.length, buttonText: btns.slice(0,5),
           inputs, heading: h ? (h.innerText||'').replace(/\\s+/g,' ').trim().slice(0,70) : '',
           bodyLen: (document.body && document.body.innerText || '').length };
})()`;

function surfaceOf(ctx, mp) {
  for (const p of ctx.pages())
    if (p !== mp && !p.isClosed() && /smartapply|indeedapply/.test(p.url())) return { obj: p, kind: "tab" };
  for (const f of mp.frames())
    if (f !== mp.mainFrame() && /smartapply|indeedapply/.test(f.url())) return { obj: f, kind: "iframe" };
  return { obj: mp, kind: "same page" };
}

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false, channel: "chrome", viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run"]
  });
  const mp = ctx.pages()[0] || await ctx.newPage();
  const findings = [];

  try {
    const jobs = await getIndeed(mp, process.env.PRELOAD_SEARCH || "warehouse", "Austin, TX", 25, log).catch(() => []);
    log("Indeed returned " + jobs.length + " jobs\n");

    let used = 0;
    for (const job of jobs) {
      if (used >= JOBS) break;
      log("=== " + (job.title || "").slice(0, 50) + " ===");
      await mp.goto(job.url, { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(2500);

      const ac = await btn(mp, ["Apply now", "Apply with Indeed", "Easily apply", "Quick Apply"], { fallbackPrimary: false }).catch(() => null);
      if (!ac) { log("  (no Easy Apply button)\n"); continue; }
      used++;
      log("  clicked: " + ac);

      const t0 = Date.now();
      const timeline = [];
      let resolved = false, lastUrl = "";
      while (Date.now() - t0 < WATCH_MS) {
        const s = surfaceOf(ctx, mp);
        let snap = null;
        try { snap = await s.obj.evaluate(SNAP); } catch {}
        if (snap) {
          const short = (snap.url.split("indeedapply/")[1] || snap.url).split("?")[0].slice(0, 40);
          if (short !== lastUrl || snap.buttons > 0) {
            timeline.push({ t: Math.round((Date.now() - t0) / 1000), where: short, kind: s.kind,
                            buttons: snap.buttons, inputs: snap.inputs, heading: snap.heading, bodyLen: snap.bodyLen });
            log("    +" + String(Math.round((Date.now() - t0) / 1000)).padStart(2) + "s | " + s.kind.padEnd(9) +
                " | " + short.padEnd(30) + " | btns " + snap.buttons + " | inputs " + snap.inputs +
                " | " + (snap.heading || "(no heading)").slice(0, 40));
            lastUrl = short;
          }
          if (snap.buttons > 0 && !/preload/i.test(snap.url)) { resolved = true; break; }
        }
        await sleep(1000);
      }

      const secs = Math.round((Date.now() - t0) / 1000);
      log("  => " + (resolved ? "RESOLVED into a real form after " + secs + "s" : "NEVER resolved within " + secs + "s") + "\n");
      findings.push({ title: job.title, resolved, seconds: secs, timeline });

      for (const p of ctx.pages()) if (p !== mp) await p.close().catch(() => {});
      await sleep(2000);
    }
  } catch (e) { log("FATAL: " + e.message); }
  finally {
    fs.writeFileSync("screenshots/phaseb-preload.json", JSON.stringify(findings, null, 2));
    log("=========================================");
    log("watched " + findings.length + " application(s); resolved: " +
        findings.filter(f => f.resolved).length + " / " + findings.length);
    for (const f of findings)
      log("  " + (f.resolved ? "RESOLVED " + f.seconds + "s" : "STUCK    " + f.seconds + "s") + " | " + (f.title || "").slice(0, 44));
    log("wrote screenshots/phaseb-preload.json");
    await ctx.close().catch(() => {});
  }
  process.exit(0);
})();
