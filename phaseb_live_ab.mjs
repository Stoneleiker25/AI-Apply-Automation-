// Live A/B on the REAL Indeed SmartApply page the survey proved is dynamic:
// demographic-questions-module. The survey (screenshots/phaseb-survey.json)
// recorded that answering its radio groups reveals further controls - two by
// unhiding a control already in the DOM, two by inserting new ones.
//
// This runs the COMMITTED engine and the NEW engine over that same real page
// on different live jobs and reports what each leaves unanswered.
// Nothing is submitted: every application ends at Save & Close / Exit.
import { chromium } from "playwright";
import fs from "fs";
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phaseb_baseline_engine.mjs";

const { getSH, openSimplyHiredApply, getCo, btn, confirmDraftSaved } = NEW;
const PROFILE_DIR = process.env.SH_PROFILE || "profiles/sh_probe";
const TARGET = /demographic-questions-module|questions-module/;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const PROFILE = {
  name: "Stone Leiker", email: "stoneleiker25@gmail.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701", sponsorship: "no", veteran: "no", disability: "decline"
};

const CENSUS = `(() => {
  const hid = el => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || n.hasAttribute('hidden')) return true;
    } return false; };
  const out = { visible: [], hidden: [], unanswered: [] };
  const seen = new Set();
  for (const el of document.querySelectorAll('input,select,textarea')) {
    if (el.type === 'hidden') continue;
    const key = (el.type === 'radio' || el.type === 'checkbox')
      ? el.type + ':' + (el.getAttribute('name') || el.id || '')
      : (el.id || el.getAttribute('name') || el.getAttribute('aria-label') || el.tagName);
    if (seen.has(key)) continue;
    seen.add(key);
    const label = (el.getAttribute('aria-label') || el.name || el.id || el.tagName).slice(0, 48);
    if (hid(el)) { out.hidden.push(label); continue; }
    out.visible.push(label);
    const answered = el.type === 'radio'
      ? [...document.querySelectorAll('input[type=radio][name="' + CSS.escape(el.getAttribute('name') || '') + '"]')].some(r => r.checked)
      : (el.type === 'checkbox' ? el.checked : !!String(el.value || '').trim());
    if (!answered) out.unanswered.push(label);
  }
  return out;
})()`;

// Walks one job to the first dynamic form page and runs `engine` on it.
async function runOne(pg, job, engine, name, results) {
  log("\n  [" + name + "] job: " + job.title.slice(0, 42) + " | " + (job.company || "").slice(0, 22));
  await pg.goto(job.url, { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
  await sleep(2200);
  await getCo(pg).catch(() => "");
  const res = await openSimplyHiredApply(pg, () => {}).catch(() => null);
  if (!res || !res.ok) { log("    (skipped: " + ((res && res.reason) || "no handoff") + ")"); return false; }
  if (!/smartapply\.indeed\.com/.test(pg.url())) { log("    (skipped: left SmartApply)"); return false; }

  let did = false;
  for (let step = 0; step < 8; step++) {
    const u = pg.url();
    const slug = (u.split("/form/")[1] || u).split("?")[0].slice(0, 44);
    if ((await pg.locator('button:has-text("Submit your application")').count().catch(() => 0)) > 0) {
      log("    step " + step + " | SUBMIT page - stopping, never submits"); break;
    }

    if (TARGET.test(slug)) {
      const before = await pg.evaluate(CENSUS).catch(() => null);
      if (before && (before.visible.length || before.hidden.length)) {
        log("    step " + step + " | " + slug);
        log("      before: " + before.visible.length + " visible (" + before.unanswered.length +
            " unanswered), " + before.hidden.length + " present-but-hidden");
        const lines = [];
        const t0 = Date.now();
        await engine.fillFormWithRescan(pg, PROFILE.name, PROFILE, m => lines.push(String(m))).catch(() => false);
        await engine.ensureRadiosAnswered(pg, PROFILE, () => {}).catch(() => true);
        const ms = Date.now() - t0;
        await sleep(1500);
        const after = await pg.evaluate(CENSUS).catch(() => null);
        if (!after) {
          // The page navigated or closed while the engine was filling it.
          // Dump the whole context: a SmartApply step that hands off to a new
          // tab looks identical to a crash from the old tab's point of view.
          let where = "closed";
          try { where = pg.url(); } catch {}
          log("      ! no end-state readable from this page - it is at: " + String(where).slice(0, 90));
          for (const p of pg.context().pages()) {
            let u = "closed"; try { u = p.url(); } catch {}
            log("        context page: " + (p === pg ? "[this] " : "") + (p.isClosed() ? "CLOSED " : "") + String(u).slice(0, 80));
          }
          const body = await pg.evaluate(() => (document.body && document.body.innerText || "").replace(/\s+/g, " ").slice(0, 200)).catch(() => "(unreadable)");
          log("        page text: " + body);
          results.push({ engine: name, page: slug, job: job.title.slice(0, 40),
                         beforeVisible: before.visible.length, beforeHidden: before.hidden.length,
                         lostPage: true, unanswered: [], revealed: [], afterVisible: 0, ms,
                         dynamicLog: lines.filter(l => /\[Dynamic\]|\[Rescan\]/.test(l)).map(s => s.trim()) });
          break;
        }
        const revealed = after.visible.filter(v => !before.visible.includes(v));
        log("      after : " + after.visible.length + " visible (" + after.unanswered.length +
            " unanswered) in " + ms + "ms");
        log("      revealed by answering: " + (revealed.length ? JSON.stringify(revealed) : "none"));
        if (after.unanswered.length) {
          log("      still unanswered: " + JSON.stringify(after.unanswered));
          // Dump what the engine could not answer, so the gap is diagnosable
          // rather than just counted.
          const detail = await pg.evaluate(keys => keys.map(k => {
            const el = document.querySelector('[name="' + CSS.escape(k) + '"], #' + CSS.escape(k));
            if (!el) return { key: k, found: false };
            const box = el.closest('fieldset,[role=group],div');
            return { key: k, tag: el.tagName, type: el.type || '', required: el.required || el.getAttribute('aria-required'),
                     aria: el.getAttribute('aria-label'), role: el.getAttribute('role'),
                     question: ((box && box.innerText) || '').replace(/\s+/g, ' ').slice(0, 160),
                     html: el.outerHTML.slice(0, 260) };
          }), after.unanswered).catch(() => []);
          for (const d of detail) log("        > " + JSON.stringify(d));
        }
        for (const l of lines.filter(l => /\[Dynamic\]|\[Rescan\]/.test(l))) log("      engine: " + l.trim());
        results.push({ engine: name, page: slug, job: job.title.slice(0, 40),
                       beforeVisible: before.visible.length, beforeHidden: before.hidden.length,
                       revealed, afterVisible: after.visible.length,
                       unanswered: after.unanswered, ms,
                       dynamicLog: lines.filter(l => /\[Dynamic\]|\[Rescan\]/.test(l)).map(s => s.trim()) });
        did = true;
      }
    }

    const clicked = await btn(pg, ["Continue", "Next", "Save and continue"]).catch(() => null);
    if (!clicked) break;
    await sleep(2600);
  }

  for (const act of ["Save", "Save and Close", "Save & Close", "Close", "Exit"]) {
    const r = await btn(pg, [act, act + " application", act + " draft"]).catch(() => null);
    if (r) { await confirmDraftSaved(pg, pg, () => {}).catch(() => false); break; }
  }
  return did;
}

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false, channel: "chrome", viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run"]
  });
  const pg = ctx.pages()[0] || await ctx.newPage();
  const results = [];

  try {
    const jobs = await getSH(pg, process.env.PHASEB_SEARCH || "warehouse", "Austin, TX", 25, () => {}).catch(() => []);
    const quick = jobs.filter(j => j.quickApply);
    log("SimplyHired: " + quick.length + " Quick Apply of " + jobs.length);
    check("live Quick Apply jobs available", quick.length > 0, quick.length);

    // SimplyHired stops serving the apply button after the first application in
    // a session, so ONE engine gets ONE job per process. Run this file twice:
    //   PHASEB_ENGINE=OLD node phaseb_live_ab.mjs
    //   PHASEB_ENGINE=NEW node phaseb_live_ab.mjs
    // and the two runs append to screenshots/phaseb-live-ab.json.
    const name = (process.env.PHASEB_ENGINE || "NEW").toUpperCase() === "OLD" ? "OLD" : "NEW";
    const engine = name === "OLD" ? OLD : NEW;
    log("engine under test: " + name);

    // PHASEB_SKIP avoids a job an earlier run already left a draft on: Indeed
    // resumes the draft and auto-advances, which is not the case under test.
    for (const job of quick.slice(Number(process.env.PHASEB_SKIP || 0))) {
      if (results.length) break;
      const did = await runOne(pg, job, engine, name, results)
        .catch(e => { log("    (error: " + e.message.slice(0, 70) + ")"); return false; });
      if (did) break;
    }

    log("\n=== " + name + " engine on the live form ===");
    check(name + " engine reached a live dynamic page", results.length > 0, results.length + " page(s)");
    for (const r of results) {
      log("  " + r.page + " | " + r.beforeVisible + " visible + " + r.beforeHidden +
          " present-but-hidden -> " + r.afterVisible + " visible, " +
          (r.lostPage ? "PAGE LOST DURING FILL" : r.unanswered.length + " unanswered") + " (" + r.ms + "ms)");
      if (r.revealed && r.revealed.length) log("        revealed and handled: " + JSON.stringify(r.revealed));
    }
    if (name === "NEW") {
      for (const r of results) {
        check("[NEW] survived the fill without losing the page", !r.lostPage);
        if (!r.lostPage)
          check("[NEW] nothing left unanswered on " + r.page.slice(0, 26), r.unanswered.length === 0,
                JSON.stringify(r.unanswered));
      }
    }

    const out = "screenshots/phaseb-live-ab.json";
    const prev = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : [];
    fs.writeFileSync(out, JSON.stringify([...(Array.isArray(prev) ? prev : []), ...results], null, 2));
    log("  appended to " + out);
  } catch (e) { log("FATAL: " + e.message); fails++; }
  finally {
    log("\n[PHASE B LIVE A/B] failures=" + fails);
    await ctx.close().catch(() => {});
  }
  process.exit(fails ? 1 : 0);
})();
