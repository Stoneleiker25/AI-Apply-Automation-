// Survey of REAL Indeed SmartApply screener pages reached through SimplyHired
// Quick Apply, looking for questions that reveal further questions.
//
// For every radio group on a live questions page it selects each option in
// turn, waits on the SAME MutationObserver the engine uses, and records any
// control that became visible. That is the ground truth for Phase B: which of
// your customers' real applications actually have conditional logic, and how
// the reveal is delivered (node inserted vs. block unhidden).
//
// Nothing is ever submitted: each application ends at Save & Close.
import { chromium } from "playwright";
import fs from "fs";
import { __testables } from "./automation.js";

const { getSH, openSimplyHiredApply, getCo, btn, confirmDraftSaved,
        installControlWatcher, waitForQuiet, waitForControlChange, controlHits } = __testables;

const PROFILE = process.env.SH_PROFILE || "profiles/sh_probe";
const SEARCHES = (process.env.PHASEB_SEARCH || "warehouse|forklift operator|customer service|security officer|delivery driver").split("|");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

// Every visible control, plus the visible question text of each radio group.
const CENSUS = `(() => {
  const hid = el => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || n.hasAttribute('hidden')) return true;
    } return false; };
  const qOf = el => {
    let p = el.parentElement;
    for (let i = 0; i < 9 && p; i++, p = p.parentElement) {
      const t = (p.innerText || '').replace(/\\s+/g, ' ').trim();
      if (t.length > 12 && t.length < 300) return t;
    }
    return '';
  };
  const keyOf = el => el.type === 'radio' || el.type === 'checkbox'
    ? el.type + ':' + (el.getAttribute('name') || el.id || '')
    : (el.id || el.getAttribute('name') || el.getAttribute('aria-label') || el.tagName);
  const controls = [], groups = {};
  for (const el of document.querySelectorAll('input,select,textarea')) {
    if (el.type === 'hidden') continue;
    const rec = { key: keyOf(el), tag: el.tagName, type: el.type || '', visible: !hid(el),
                  label: (el.getAttribute('aria-label') || el.name || el.id || '').slice(0, 60) };
    if (!controls.some(c => c.key === rec.key)) controls.push(rec);
    if (el.type === 'radio' && el.name && rec.visible) {
      if (!groups[el.name]) groups[el.name] = { name: el.name, question: qOf(el).slice(0, 180), options: [] };
      const lb = el.closest('label');
      groups[el.name].options.push({ value: el.value, text: ((lb && lb.innerText) || el.value || '').replace(/\\s+/g,' ').trim().slice(0, 40), checked: el.checked });
    }
  }
  return { controls, groups: Object.values(groups),
           visible: controls.filter(c => c.visible).length, total: controls.length };
})()`;

const visKeys = c => new Set(c.controls.filter(x => x.visible).map(x => x.key));

async function surveyPage(pg, slug, out) {
  const base = await pg.evaluate(CENSUS).catch(() => null);
  if (!base) return;
  log("      controls: " + base.visible + " visible / " + base.total + " total; radio groups: " + base.groups.length);
  for (const g of base.groups) log("        Q: " + (g.question || g.name).slice(0, 110));
  if (!base.groups.length) return;

  const baseVis = visKeys(base);
  for (const g of base.groups) {
    for (const opt of g.options) {
      await installControlWatcher(pg);
      const h0 = await controlHits(pg);
      const clicked = await pg.evaluate(({ n, v }) => {
        const r = [...document.querySelectorAll('input[type=radio][name="' + CSS.escape(n) + '"]')].find(x => x.value === v);
        if (!r) return false;
        const lb = r.closest('label');
        (lb || r).click();
        return true;
      }, { n: g.name, v: opt.value }).catch(() => false);
      if (!clicked) continue;

      const changed = await waitForControlChange(pg, h0, 2500);
      if (changed) await waitForQuiet(pg, 250, 3000);
      const after = await pg.evaluate(CENSUS).catch(() => null);
      if (!after) continue;

      const revealed = after.controls.filter(c => c.visible && !baseVis.has(c.key));
      if (revealed.length) {
        const wasPresent = new Set(base.controls.map(c => c.key));
        const finding = {
          page: slug, question: (g.question || g.name).slice(0, 180),
          answer: opt.text || opt.value,
          revealed: revealed.map(r => ({ label: r.label || r.key, type: r.tag + "/" + r.type,
                                         how: wasPresent.has(r.key) ? "unhidden" : "inserted into the DOM" }))
        };
        out.push(finding);
        log("      >> REVEAL: \"" + finding.question.slice(0, 70) + "\" = " + finding.answer);
        for (const r of finding.revealed) log("           + " + r.how + ": " + r.label + " (" + r.type + ")");
      }
    }
  }
}

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: false, channel: "chrome", viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run"]
  });
  const pg = ctx.pages()[0] || await ctx.newPage();
  const findings = [], walked = [];

  try {
    for (const term of SEARCHES) {
      log("\n########## search: " + term + " ##########");
      const jobs = await getSH(pg, term, "Austin, TX", 25, () => {}).catch(() => []);
      const quick = jobs.filter(j => j.quickApply);
      log("  " + quick.length + " Quick Apply of " + jobs.length);

      for (const j of quick.slice(0, 5)) {
        log("\n  job: " + j.title.slice(0, 46) + " | " + (j.company || "").slice(0, 24));
        await pg.goto(j.url, { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
        await sleep(2200);
        await getCo(pg).catch(() => "");
        const res = await openSimplyHiredApply(pg, () => {}).catch(() => null);
        if (!res || !res.ok) { log("    (skipped: " + ((res && res.reason) || "no handoff") + ")"); continue; }
        if (!/smartapply\.indeed\.com/.test(pg.url())) { log("    (skipped: left SmartApply)"); continue; }

        for (let step = 0; step < 8; step++) {
          const u = pg.url();
          const slug = (u.split("/form/")[1] || u).split("?")[0].slice(0, 44);
          if ((await pg.locator('button:has-text("Submit your application")').count().catch(() => 0)) > 0) {
            log("    step " + step + " | SUBMIT page - stopping, never submits"); break;
          }
          log("    step " + step + " | " + slug);
          walked.push(slug);
          await surveyPage(pg, slug, findings).catch(e => log("      (survey error: " + e.message.slice(0, 70) + ")"));
          const clicked = await btn(pg, ["Continue", "Next", "Save and continue"]).catch(() => null);
          if (!clicked) { log("    (no Continue - end)"); break; }
          await sleep(2600);
        }

        for (const act of ["Save", "Save and Close", "Save & Close", "Close", "Exit"]) {
          const r = await btn(pg, [act, act + " application", act + " draft"]).catch(() => null);
          if (r) { await confirmDraftSaved(pg, pg, () => {}).catch(() => false); break; }
        }
      }
    }
  } catch (e) { log("FATAL: " + e.message); }
  finally {
    const uniq = [...new Set(walked)];
    log("\n=========== SURVEY RESULT ===========");
    log("form steps walked : " + walked.length + " (" + uniq.length + " distinct: " + uniq.join(", ") + ")");
    log("conditional reveals found : " + findings.length);
    for (const f of findings) {
      log("  - [" + f.page + "] \"" + f.question.slice(0, 80) + "\" = " + f.answer);
      for (const r of f.revealed) log("      " + r.how + ": " + r.label + " (" + r.type + ")");
    }
    fs.writeFileSync("screenshots/phaseb-survey.json", JSON.stringify({ walked, findings }, null, 2));
    log("wrote screenshots/phaseb-survey.json");
    await ctx.close().catch(() => {});
  }
  process.exit(0);
})();
