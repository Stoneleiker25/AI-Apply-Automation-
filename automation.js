import { chromium } from "playwright";
import OpenAI from "openai";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { config } from "dotenv";
import TwoCaptcha from "@2captcha/captcha-solver";
import { logMemory, resetPeakRss } from "./memlog.js";
// Claude suggests closely related job titles when a search comes up short.
import { suggestSimilarRoles, available as similarRolesAvailable } from "./similar_roles.js";
// Claude explains, in one plain sentence, why an application did not go through.
import { explainFailure, available as explainAvailable } from "./failure_explain.js";
// Claude behind the engine's existing AI interface, for form answers.
import { claudeChat } from "./ai_claude.js";

config();

let _ai, _rt, _rp, _pr, _cn, _speed, _candidateProfile = null;

// The last control the engine touched, so a failure can name the step and the
// selector instead of just the exception. Reset per job by apply().
let _lastAction = { step: null, selector: null };
function noteAction(step, selector){ _lastAction = { step: step || null, selector: selector || null }; }
function resetAction(){ _lastAction = { step: null, selector: null }; if (typeof _blankLogged !== "undefined") _blankLogged.clear(); }
// Answer context: the resume is parsed once per run (_resumeCtx) and the job
// posting once per job (_jobCtx). Both feed the EXISTING OpenAI calls so
// answers cite real resume evidence for the actual posting.
let _resumeCtx = null, _jobCtx = null;
// True once this run has a confirmed Indeed session. A SimplyHired-only run
// starts false and establishes it lazily, the first time a Quick Apply needs it.
let _indeedSessionOk = false;
// Verification only: when cfg.dryRun is set the engine behaves identically
// except that it never presses Submit - it saves the draft at the submit screen
// and reports status "reached_submit_dryrun".
let _dryRun = false;
// Verification only: cfg.diagnose is awaited at the points where the engine
// concludes it cannot advance, so a test run can record WHICH control blocked
// it. Never set in normal operation and never changes what the engine does.
let _diagnose = null;
// Verification only: awaited once per step with the surface being driven, so a
// test run can prove which surface type was used and that no analytics frame
// was ever attached. Never set in normal operation.
let _onStep = null;
// Verification only: awaited with each application result as it completes, so a
// long run's progress survives an interrupted session.
let _onResult = null;
// Questions the engine refused to guess at (currently age requirements it cannot
// establish). Reset per application; a non-empty list saves the application for
// manual completion rather than sending a harmful answer.
let _uncertain = [];

// Dashboard control hooks (pause/resume, mode + browser status reporting).
// Defaults keep standalone test scripts working without a server.
const NOOP_CONTROL = {
  pauseGate: async () => {},
  stopRequested: () => false,
  viewerConnected: () => false,
  setMode: () => {},
  setBrowserStatus: () => {}
};
let _control = NOOP_CONTROL;
const SPEEDS = {
  fast:   { slowMo: 20,  jobMin: 3000,  jobMax: 6000,  step: 600 },
  normal: { slowMo: 75,  jobMin: 5000,  jobMax: 9000,  step: 1200 },
  safe:   { slowMo: 150, jobMin: 9000,  jobMax: 15000, step: 2200 }
};

const T = 20000;
const JSELS = ["a.jcs-JobTitle", "a[data-jk]", "h2.jobTitle a", ".jobTitle > a"];

export function deleteProfile(key){
  const safe = String(key).replace(/[^a-zA-Z0-9_]/g,"");
  if(!safe) return false;
  const dir = path.join(process.cwd(), "profiles", safe);
  if(!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive:true, force:true });
  return true;
}

export function listProfiles(){
  const base = path.join(process.cwd(), "profiles");
  if (!fs.existsSync(base)) return [];
  try {
    return fs.readdirSync(base, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => {
        const key = d.name;
        const dir = path.join(base, key);
        let lastUsed = null;
        try {
          const stats = fs.statSync(dir);
          lastUsed = stats.mtimeMs;
        } catch (e) {}
        return {
          key,
          name: key.replace(/_/g, " "),
          lastUsed
        };
      });
  } catch (e) {
    return [];
  }
}

function getProfileDir(n){
  const s = (n || "default").replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
  const b = path.join(process.cwd(), "profiles");
  if (!fs.existsSync(b)) fs.mkdirSync(b, { recursive: true });
  return path.join(b, s);
}

// Chrome locks a profile with SingletonLock -> "<hostname>-<pid>". Every
// deploy starts a NEW container (new hostname) while the profiles folder is
// kept, so the old lock makes Chrome stop at "The profile appears to be in
// use by another Google Chrome process on another computer" and the run hangs
// at "Launching Chrome...". Remove the lock only when it is stale: written by
// another host, or by a process on this host that is no longer running. A
// lock held by a live Chrome here is left alone.
export function clearStaleProfileLock(dir, logFn){
  if (process.platform === "win32") return false;  // Windows uses its own lockfile
  const lock = path.join(dir, "SingletonLock");
  let target;
  try { target = fs.readlinkSync(lock); } catch { return false; }  // no lock
  const m = /^(.*)-(\d+)$/.exec(String(target));
  let stale = true;
  if (m && m[1] === os.hostname()) {
    try { process.kill(Number(m[2]), 0); stale = false; } catch (e) { stale = e.code !== "EPERM"; }
  }
  if (!stale) return false;
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try { fs.rmSync(path.join(dir, f), { force: true }); } catch {}
  }
  if (logFn) logFn("Cleared an old Chrome profile lock (" + target + ") left by a previous server start.");
  return true;
}

const captchaSolver = process.env.TWOCAPTCHA_API_KEY
  ? new TwoCaptcha.Solver(process.env.TWOCAPTCHA_API_KEY)
  : null;

// A CSS identifier may not START with a digit (or "-digit"); that character has
// to be a hex escape. Indeed's ATS ids routinely do ("6d5c67...:atsm:..."), so
// '#' + esc(id) was an invalid selector, threw inside the dropdown filler, and
// left that dropdown unanswered in a real run.
function esc(id){
  return String(id)
    .replace(/([^a-zA-Z0-9_-])/g, "\\$1")
    .replace(/^(-?)(\d)/, (m, dash, d) => dash + "\\3" + d + " ");
}

// Digits only. "737-251-6007" was rejected by a phone box that "can only
// contain numbers" (6 to 15 digits); every form that takes dashes also takes
// plain digits, and an input mask formats them itself. The country code has
// its own box, so a US number is its 10 digits.
function cleanPhone(raw){
  if(!raw) return "";
  const first = String(raw).split(/[,;/]| or /i)[0];
  let d = first.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d || first.trim();
}

async function isLoggedIn(pg){
  try {
    const u = pg.url();
    if (u.includes("/account/login") || u.includes("secure.indeed.com")) return false;
    if (!u.includes("indeed.com")) return false;
    // URL looks fine — confirm with account indicators in the DOM. A page
    // mid-navigation makes evaluate throw; the catch treats that as not
    // logged in and the caller re-checks.
    return await pg.evaluate(() => {
      const title = (document.title || "").toLowerCase();
      if (title.includes("just a moment") || document.querySelector("#challenge-running, #cf-challenge-running")) return false; // Cloudflare interstitial
      if (document.querySelector('[data-gnav-element-name="AccountMenu"], [data-testid="AccountMenu"], [aria-label="account menu" i], img[data-testid="gnav-avatar"]')) return true;
      const links = document.querySelectorAll('a[href*="secure.indeed.com"], [data-gnav-element-name="SignIn"], [data-testid="gnav-SignIn"]');
      for (const el of links) if (/sign in/i.test(el.textContent || "")) return false;
      // No sign-in prompt on a normal indeed.com page: session is live
      // (pages needing auth, like My Jobs, redirect to secure.indeed.com).
      return true;
    });
  } catch {}
  return false;
}

// Best-effort session diagnostics, logged before any login decision so the
// dashboard shows whether the persistent profile actually carried cookies
// across a restart/deploy.
async function logSessionDiagnostics(pg, log){
  try {
    log("Profile path: " + getProfileDir(_cn));
    const cookies = await pg.context().cookies();
    const indeed = cookies.filter(c => (c.domain || "").includes("indeed.com"));
    log("Cookie count: " + cookies.length);
    log("Indeed cookies found: " + (indeed.length ? "YES (" + indeed.length + ")" : "NO"));
    const account = await pg.evaluate(() => {
      const el = document.querySelector('[data-gnav-element-name="AccountMenu"], [data-testid="AccountMenu"], [aria-label="account menu" i]');
      if (!el) return "";
      const label = (el.getAttribute("aria-label") || "") + " " + (el.textContent || "");
      const mail = label.match(/[\w.+-]+@[\w.-]+\.\w+/);
      if (mail) return mail[0];
      const txt = label.replace(/account menu/i, "").trim();
      return txt.length > 1 && txt.length < 60 ? txt : "";
    }).catch(() => "");
    log("Current Indeed account: " + (account || "not detected"));
  } catch (e) {
    log("Session diagnostics unavailable: " + e.message);
  }
}

async function waitForLogin(pg, log){
  log("[8] waitForLogin entered");
  log(">> Please sign in to Indeed. Automation will resume automatically after login. <<");
  // Do NOT navigate anywhere: the user is already on Indeed's natural
  // sign-in flow (My Jobs redirects there when the session is invalid).
  // Direct hits on secure.indeed.com frequently trigger Cloudflare.
  _control.setMode("manual-login");
  try {
    const start = Date.now();
    let lastNote = 0;
    while (true) {
      await pg.waitForTimeout(3000);
      if (await isLoggedIn(pg)) { log("Login detected!"); return true; }
      if (_control.stopRequested()) return false;
      // With the live viewer attached the user may be typing email/password/2FA/
      // CAPTCHA by hand, so allow much longer than the unattended cap.
      const cap = _control.viewerConnected() ? 30 * 60 * 1000 : 5 * 60 * 1000;
      const elapsed = Date.now() - start;
      if (elapsed > cap) { log("Login wait timed out."); return false; }
      if (elapsed - lastNote >= 60 * 1000) { lastNote = elapsed; log("  Waiting... (" + Math.round(elapsed / 60000) + "min)"); }
    }
  } finally { _control.setMode("auto"); }
}

// Human-ish pointer travel: a few eased steps along a slightly curved path with
// tiny jitter, then a brief hesitation before the click. Used by the mouse rung
// of clickWithRecovery so the pointer never teleports onto a control.
let _lastMouse = null;
async function humanMouseTo(pageObj, x, y){
  try {
    if (!pageObj || !pageObj.mouse) return;
    const start = _lastMouse || { x: x - 180 - Math.random() * 120, y: y - 120 - Math.random() * 90 };
    const steps = 12 + Math.floor(Math.random() * 8);
    // Perpendicular offset gives the path a gentle arc instead of a straight line.
    const dx = x - start.x, dy = y - start.y;
    const bow = (Math.random() < 0.5 ? -1 : 1) * (6 + Math.random() * 14);
    for (let i = 1; i <= steps; i++) {
      const t0 = i / steps;
      // ease-in-out: slow start, quick middle, slow finish
      const e = t0 < 0.5 ? 2 * t0 * t0 : 1 - Math.pow(-2 * t0 + 2, 2) / 2;
      const arc = Math.sin(Math.PI * t0) * bow;
      const px = start.x + dx * e - (dy / (Math.hypot(dx, dy) || 1)) * arc + (Math.random() - 0.5) * 1.2;
      const py = start.y + dy * e + (dx / (Math.hypot(dx, dy) || 1)) * arc + (Math.random() - 0.5) * 1.2;
      await pageObj.mouse.move(px, py);
      if (i % 5 === 0) await new Promise(r => setTimeout(r, 8 + Math.random() * 14));
    }
    await pageObj.mouse.move(x, y);
    _lastMouse = { x, y };
    await new Promise(r => setTimeout(r, 90 + Math.random() * 160)); // hesitation before clicking
  } catch {}
}

// One smooth scroll to the bottom, and nothing at all when the page is
// already there. It used to make three to five jittery wheel passes with random
// pauses on EVERY call - and one application page calls it five or six times
// (each fill pass, before Submit, inside every button search) - which is the
// "struggling, scrolling down five or six times" seen on every Indeed and
// SimplyHired page. The end state is unchanged: the page finishes at the
// bottom, which is what button detection depends on. The old End key press is
// gone too: with a native <select> focused, End picks its LAST option.
async function scrollAll(t){
  let left = 0;
  try {
    left = await t.evaluate(() => {
      const se = document.scrollingElement || document.documentElement;
      return Math.max(0, se.scrollHeight - (window.scrollY + window.innerHeight));
    });
  } catch {}
  if (left > 4) {
    try {
      const pageObj = t.mouse ? t : (typeof t.page === "function" ? t.page() : null);
      if (pageObj && pageObj.mouse) {
        await pageObj.mouse.wheel(0, Math.min(left + 200, 8000));   // one real wheel motion
        await t.waitForTimeout(160);
      }
    } catch {}
  }
  // Guarantee the bottom, including a page that scrolls an inner panel instead
  // of the window. Lists, text boxes and selects are left where they are.
  try {
    await t.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      for (const el of document.querySelectorAll("main, [role=main], form, div, section")) {
        if (el.clientHeight < 200 || el.scrollHeight <= el.clientHeight + 20) continue;
        if (el.closest('[role=listbox], [role=dialog] [role=listbox], select, textarea')) continue;
        const oy = getComputedStyle(el).overflowY;
        if (oy === "auto" || oy === "scroll") el.scrollTop = el.scrollHeight;
      }
    });
  } catch {}
}

const NAV_SEL = 'header,nav,footer,[role="navigation"],[role="banner"],[role="contentinfo"],#gnav,#gnav-main-container,[data-gnav-element-name],[id^="gnav"],[class*="gnav"]';

async function isNav(el){
  try { return await el.evaluate((e, sel) => !!e.closest(sel), NAV_SEL); } catch { return false; }
}

// Words that mark a candidate as the WRONG button when the caller didn't ask
// for them: has-text("Save") would otherwise happily click "Don't save" in
// Indeed's "Save application progress before you exit" dialog.
// "apply on company site" and friends are here because a bare has-text("Apply")
// matches them - they are literally "Apply" plus more words. That is how an
// employer-site button gets clicked while the engine believes it pressed the
// Indeed one, sending the applicant off Indeed entirely. No caller ever asks
// for these by name, so denying them costs nothing and closes the hole.
// "Return to job search" and friends leave the application. The sole-primary
// fallback pressed it on Indeed's "you may not meet the requirements" screen and
// abandoned the application; only a caller that names it may press it.
const BTN_DENY = /don['’]?t|do not|cancel|go back|report|delete|remove|withdraw|return to (job )?search|back to (job )?search|search jobs|find (more )?jobs|appl(?:y|ication)\s+(?:on|at|via|through)\b[^.]{0,30}\b(?:compan|employer|external|third|partner|their)|appl(?:y|ying)\s+external|(?:compan(?:y|ies)|employer)(?:'s|s')?\s+(?:web)?site/i;
function deniedMismatch(candidateText, wantedText){
  return BTN_DENY.test(candidateText || "") && !BTN_DENY.test(wantedText || "");
}

// Click one element with a recovery ladder. The first attempt is a normal
// Playwright click, which itself verifies visible / enabled / not covered by
// another element; each later rung relaxes one constraint.
async function clickWithRecovery(t, el, label){
  const name = label || "(button)";
  const short = e => String((e && e.message) || e).split("\n")[0];
  // Remember what we are touching. Until now a click failure existed only as a
  // console line, so a job that died mid-form recorded the exception but never
  // WHICH control broke. apply() attaches this to the result.
  noteAction("click", name);
  try {
    await el.scrollIntoViewIfNeeded().catch(() => {});
    await el.click({ timeout: 4000 });
    return true;
  } catch (e) { console.log('[btn] normal click failed on "' + name + '": ' + short(e)); }
  try { // retry after re-scrolling (lazy layout shifts)
    await el.scrollIntoViewIfNeeded().catch(() => {});
    await el.click({ timeout: 2500 });
    return true;
  } catch (e) { console.log('[btn] retry-after-scroll failed on "' + name + '": ' + short(e)); }
  try { // JavaScript click: delivered directly to the element, so an overlay
        // covering it cannot swallow the event (unlike force/mouse clicks)
    const ok = await el.evaluate(e => { e.click(); return true; }).catch(() => false);
    if (ok) { console.log('[btn] JS click used on "' + name + '"'); return true; }
    console.log('[btn] JS click failed on "' + name + '"');
  } catch (e) { console.log('[btn] JS click failed on "' + name + '": ' + short(e)); }
  try { // force: skip Playwright's covered-by-another-element check
    await el.click({ force: true, timeout: 2500 });
    return true;
  } catch (e) { console.log('[btn] force click failed on "' + name + '": ' + short(e)); }
  try { // raw mouse move + click at the element center
    const pageObj = t.mouse ? t : (typeof t.page === "function" ? t.page() : null);
    const box = await el.boundingBox();
    if (pageObj && pageObj.mouse && box) {
      // Land on a random point near the middle, not dead centre, travelling
      // along a curved eased path with a short hesitation before the click.
      const tx = box.x + box.width / 2 + (Math.random() - 0.5) * Math.min(box.width * 0.35, 14);
      const ty = box.y + box.height / 2 + (Math.random() - 0.5) * Math.min(box.height * 0.35, 8);
      await humanMouseTo(pageObj, tx, ty);
      await pageObj.mouse.click(tx, ty);
      console.log('[btn] mouse click used on "' + name + '"');
      return true;
    }
  } catch (e) { console.log('[btn] mouse click failed on "' + name + '": ' + short(e)); }
  return false;
}

async function tryClick(t, sel, force, want){
  const loc = typeof sel === "string" ? t.locator(sel) : sel;
  let n = 0;
  try { n = await loc.count(); } catch { return false; }
  for (let i = 0; i < Math.min(n, 8); i++) {
    const el = loc.nth(i);
    try {
      if (await isNav(el)) continue;
      const txt = ((await el.textContent().catch(() => "")) ||
                   (await el.getAttribute("value").catch(() => "")) ||
                   (await el.getAttribute("aria-label").catch(() => "")) || "").trim();
      if (deniedMismatch(txt, want)) continue;
      const visible = await el.isVisible({ timeout: 300 }).catch(() => false);
      if (!force && !visible) continue;
      const enabled = await el.isEnabled({ timeout: 300 }).catch(() => true);
      if (!enabled) { console.log('[btn] skipping disabled "' + (txt || String(sel)) + '"'); continue; }
      console.log('[btn] Found button: "' + (txt || String(sel)) + '" | visible: ' + (visible ? "YES" : "no(force)") + ' | enabled: YES | clicking...');
      if (await clickWithRecovery(t, el, txt || want)) return true;
    } catch {}
  }
  return false;
}

// Last-ditch fallback (opt-in via btn opts): Indeed wizard pages usually have
// exactly ONE big primary (blue) action button. If every text-based layer
// missed and exactly one visible, enabled, primary-styled, non-deny action
// button exists in the active dialog (or main content), click it. Never
// replaces the text layers - it only runs after all of them failed.
async function clickSolePrimaryButton(t, note){
  try {
    const info = await t.evaluate(({ navSel, denySrc }) => {
      const deny = new RegExp(denySrc, "i");
      const lum = c => { const m = (c || "").match(/[\d.]+/g); if (!m || m.length < 3) return null; if (m.length > 3 && parseFloat(m[3]) === 0) return null; return (0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2]) / 255; };
      const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 40 && r.height > 20 && s.visibility !== "hidden" && s.display !== "none"; };
      // An open dialog (e.g. "Save application progress before you exit")
      // takes priority over the page behind it.
      const dlg = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]'))
        .find(d => { const s = getComputedStyle(d); return s.display !== "none" && s.visibility !== "hidden" && d.getBoundingClientRect().width > 0; });
      const scope = dlg || document.querySelector('main, [role="main"]') || document.body;
      document.querySelectorAll("[data-auto-univ-cta]").forEach(e => e.removeAttribute("data-auto-univ-cta"));
      const cands = [];
      for (const el of scope.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')) {
        if (el.closest(navSel)) continue;
        if (!vis(el)) continue;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
        const text = (el.innerText || el.value || el.getAttribute("aria-label") || "").trim();
        if (!text || text.length > 40) continue;
        if (deny.test(text)) continue;
        // primary styling = saturated/dark background (Indeed blue #2557a7)
        let bg = null, node = el;
        for (let d = 0; d < 3 && node; d++, node = node.parentElement) { const l = lum(getComputedStyle(node).backgroundColor); if (l != null) { bg = l; break; } }
        if (bg == null || bg > 0.6) continue;
        cands.push({ el, text });
      }
      if (cands.length !== 1) return { count: cands.length };
      cands[0].el.setAttribute("data-auto-univ-cta", "1");
      cands[0].el.scrollIntoView({ block: "center" });
      return { count: 1, text: cands[0].text };
    }, { navSel: NAV_SEL, denySrc: BTN_DENY.source });
    if (!info || info.count !== 1) return null;
    // Dry-run interlock. This fallback clicks whatever the page's single
    // primary button is, WITHOUT matching a label - and on the review screen
    // that button is "Submit your application". Refusing here means a dry run
    // cannot send an application even if a caller reaches this path.
    if (_dryRun && /submit/i.test(info.text || "")) {
      note('  [Dry run] Refusing to press the primary action "' + info.text + '".');
      return null;
    }
    note('  [Button] Fallback: single primary action "' + info.text + '" - clicking...');
    const el = t.locator('[data-auto-univ-cta="1"]').first();
    if (await clickWithRecovery(t, el, info.text)) return info.text;
  } catch {}
  return null;
}

async function btn(t, texts, opts){
  opts = opts || {};
  const note = m => { console.log(m); if (opts.log) opts.log(m); };
  const done = x => { note('  [Button] Clicked "' + x + '"'); return x; };
  // Dry-run interlock, applied to every caller: a verification run must not be
  // able to send a real application through ANY path, including ones added
  // later. The submit screen is handled by the dry-run branch in apply().
  if (_dryRun) {
    const wanted = texts.filter(x => /submit/i.test(x));
    if (wanted.length) {
      note('  [Dry run] Refusing to look for ' + wanted.join(" / ") + ".");
      texts = texts.filter(x => !/submit/i.test(x));
      if (!texts.length) return null;
    }
  }
  if (opts.log) note('  [Button] Searching: ' + texts.join(" / "));

  // --- existing layers, unchanged order: these already work ---
  for (const x of texts) if (await tryClick(t, 'button:has-text("' + x + '")', false, x)) return done(x);
  for (const x of texts) if (await tryClick(t, '[role="button"]:has-text("' + x + '")', false, x)) return done(x);
  for (const x of texts) if (await tryClick(t, 'a:has-text("' + x + '")', false, x)) return done(x);

  // --- new fallback layers (only reached when the above found nothing) ---
  // These read accessible names / attributes that has-text cannot see, so
  // they match EXACTLY (case-insensitive) - substring matching here hijacked
  // the Resume Selection page: the resume-preview control's accessible name
  // contains "review", which stole the "Review" click from the blue Continue.
  // Accessible name (covers aria-label, nested spans, input values)
  for (const x of texts) {
    try {
      const rx = new RegExp("^\\s*" + x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "i");
      if (await tryClick(t, t.getByRole("button", { name: rx }), false, x)) return done(x);
    } catch {}
  }
  // submit/button inputs and button-ish elements by aria-label / title /
  // data-testid / data-test (exact values only)
  for (const x of texts) {
    const slug = x.toLowerCase().replace(/\s+/g, "-");
    const sels = [
      'input[type="submit"][value="' + x + '" i], input[type="button"][value="' + x + '" i]',
      'button[aria-label="' + x + '" i], [role="button"][aria-label="' + x + '" i]',
      'button[title="' + x + '" i], [role="button"][title="' + x + '" i]',
      'button[data-testid="' + x + '" i], [role="button"][data-testid="' + x + '" i], button[data-testid="' + slug + '" i], [role="button"][data-testid="' + slug + '" i]',
      'button[data-test="' + x + '" i], [role="button"][data-test="' + x + '" i], button[data-test="' + slug + '" i], [role="button"][data-test="' + slug + '" i]'
    ];
    for (const s of sels) if (await tryClick(t, s, false, x)) return done(x);
  }

  await scrollAll(t);

  // --- existing forced layers, unchanged ---
  for (const x of texts) if (await tryClick(t, 'button:has-text("' + x + '")', true, x)) return done(x);
  for (const x of texts) if (await tryClick(t, 'a:has-text("' + x + '")', true, x)) return done(x);

  // --- existing JS-evaluate layer (plus the deny guard) ---
  for (const x of texts) {
    try {
      const ok = await t.evaluate(({txt, navSel, denySrc}) => {
        const deny = new RegExp(denySrc, "i");
        for (const e of document.querySelectorAll("button,a,[role=button]")) {
          if (!e.textContent.toLowerCase().includes(txt.toLowerCase())) continue;
          if (e.closest(navSel)) continue;
          if (deny.test(e.textContent) && !deny.test(txt)) continue;
          e.scrollIntoView({block:"center"});
          e.click();
          return true;
        }
        return false;
      }, {txt: x, navSel: NAV_SEL, denySrc: BTN_DENY.source});
      if (ok) return done(x);
    } catch {}
  }

  // --- new opt-in fallback: the page's single primary blue action button ---
  if (opts.fallbackPrimary) {
    const hit = await clickSolePrimaryButton(t, note);
    if (hit) return hit;
  }
  return null;
}

// After a Save/Close click, Indeed usually opens the
// "Save application progress before you exit" dialog (Save / Don't save).
// Confirm it by clicking Save - never "Don't save" (BTN_DENY) - and only
// report success once the dialog is gone or the apply flow itself closed.
const DIALOG_SEL = 'dialog, [role="dialog"], [aria-modal="true"], [class*="modal"], [class*="Modal"]';
async function confirmDraftSaved(wt, shotPage, log){
  const gone = () => {
    try {
      if (typeof wt.isClosed === "function") return wt.isClosed();
      if (typeof wt.isDetached === "function") return wt.isDetached();
      return false;
    } catch { return true; }
  };
  const dialogVisible = async () => {
    if (gone()) return false;
    try {
      return await wt.evaluate((sel) => {
        const vis = el => { const r = el.getBoundingClientRect(); const s = window.getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
        for (const d of document.querySelectorAll(sel)) {
          if (!vis(d)) continue;
          if (/save/i.test(d.innerText || "")) return true;
        }
        // Markup-agnostic: Indeed's exit prompt is identified by its
        // Save / Don't save button pair even if the container has no
        // dialog role or modal class.
        const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(vis);
        const hasDont = btns.some(b => /^don['’]?t save$/i.test((b.innerText || "").trim()));
        const hasSave = btns.some(b => /^save$/i.test((b.innerText || "").trim()));
        return hasDont && hasSave;
      }, DIALOG_SEL);
    } catch { return false; }
  };
  const clickDialogSave = async () => {
    try {
      const dialogs = wt.locator(DIALOG_SEL);
      const n = await dialogs.count();
      for (let i = 0; i < n; i++) {
        const d = dialogs.nth(i);
        if (!(await d.isVisible().catch(() => false))) continue;
        const btns = d.locator('button, [role="button"]');
        const m = await btns.count();
        for (let j = 0; j < m; j++) {
          const b = btns.nth(j);
          const txt = ((await b.textContent().catch(() => "")) || "").trim();
          if (!/save/i.test(txt) || BTN_DENY.test(txt)) continue; // "Save" yes; "Don't save" never
          log('  Found ' + txt + '.');
          log('  Clicking ' + txt + '...');
          return await clickWithRecovery(wt, b, txt);
        }
      }
      // Fallback for container-less markup: a bare button whose exact text
      // is "Save" only exists in the exit prompt on smartapply pages
      // ("Save and close" etc. do not match the exact text).
      const all = wt.locator('button, [role="button"]');
      const total = await all.count();
      for (let j = 0; j < total; j++) {
        const b = all.nth(j);
        const txt = ((await b.textContent().catch(() => "")) || "").trim();
        if (!/^save$/i.test(txt)) continue;
        if (!(await b.isVisible().catch(() => false))) continue;
        log('  Found ' + txt + '.');
        log('  Clicking ' + txt + '...');
        return await clickWithRecovery(wt, b, txt);
      }
    } catch {}
    return false;
  };

  // Indeed can explicitly REFUSE to save the draft (e.g. "We couldn't save
  // your application progress - Add your first and last name to save your
  // application progress."). That dialog offers Return to application /
  // Exit without saving and has no Save button at all, so retrying is
  // pointless - report Indeed's own wording as the exact failure reason.
  const saveRefusal = async () => {
    if (gone()) return "";
    try {
      return await wt.evaluate((sel) => {
        const vis = el => { const r = el.getBoundingClientRect(); const s = window.getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
        for (const d of document.querySelectorAll(sel)) {
          if (!vis(d)) continue;
          const t = (d.innerText || "").replace(/\s+/g, " ").trim();
          if (/could ?n[o']?t save|can ?n[o']?t save|unable to save/i.test(t)) return t.slice(0, 200);
        }
        return "";
      }, DIALOG_SEL);
    } catch { return ""; }
  };
  const snap = (tag) => {
    let shot = "";
    try {
      const dir = path.join(process.cwd(), "screenshots");
      fs.mkdirSync(dir, { recursive: true });
      shot = path.join(dir, tag + "-" + Date.now() + ".png");
      if (shotPage && typeof shotPage.screenshot === "function") shotPage.screenshot({ path: shot }).catch(() => {});
    } catch {}
    return shot;
  };

  // Give the confirmation dialog time to appear (it can render several
  // seconds late while the page is busy). Some paths save without any
  // dialog - that counts as success only after the full watch window.
  let dlg = false;
  for (let i = 0; i < 10 && !dlg; i++) {
    if (gone()) return true;
    dlg = await dialogVisible();
    if (!dlg) await new Promise(r => setTimeout(r, 800));
  }
  if (dlg) {
    const refusal = await saveRefusal();
    if (refusal) {
      const shot = snap("save-refused");
      log("  x Draft save REFUSED by Indeed: \"" + refusal + "\"" + (shot ? " Screenshot: " + shot : ""));
      return false;
    }
    log("  ✅ Save dialog opened.");
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    if (dlg) {
      if (!(await clickDialogSave())) log("  ! Could not find a Save button inside the dialog.");
      log("  Waiting for verification...");
    }
    let absent = 0;
    for (let i = 0; i < 8 && absent < 2; i++) {
      await new Promise(r => setTimeout(r, 800));
      if (gone()) return true;
      absent = (await dialogVisible()) ? 0 : absent + 1; // require 2 consecutive clear checks
    }
    if (absent >= 2) return true; // dialog stayed closed / never (re)appeared
    // A refusal can also surface only after the Save click.
    const refusal = await saveRefusal();
    if (refusal) {
      const s = snap("save-refused");
      log("  x Draft save REFUSED by Indeed: \"" + refusal + "\"" + (s ? " Screenshot: " + s : ""));
      return false;
    }
    dlg = true;
    if (attempt === 0) log("  ! Save dialog still open - retrying Save once...");
  }

  const shot = snap("save-fail");
  log("  x Draft save NOT confirmed - the Save dialog never closed after 2 attempts." + (shot ? " Screenshot: " + shot : ""));
  return false;
}

// Test-only handles (no runtime behavior change)
export const __testables = {
  btn, tryClick, clickWithRecovery, clickSolePrimaryButton, confirmDraftSaved, attachScreenshot, widenSearch, withRadius, radiusMiles, expandRoles,
  get lastShot(){ return _lastShot; }, __resetShots(){ _lastShot = null; _formPage = null; _failShotPending = false; },
  logValidationFailure, noteFormPage,
  // Answer-context helpers + a setter so the real prompt path can be exercised
  // with a real resume and a real posting. Test-only; no runtime behavior change.
  buildResumeContext, buildJobContext, captureJobDescription, pickRelevantResume,
  answerContext, aiFreeTextAnswer, looksLikeQuestion, coverMsg, aiPickOption,
  // Test-only handle: lets the resume-matching answer path be exercised
  // directly. No runtime behaviour depends on this export.
  aiGetExperienceYears,
  aiRetry, aiExhausted, resetAiFailures, aiFailureReason, saveAndCloseRecovery,
  getSH, getIndeed, scrape, openSimplyHiredApply, hostOf, getCo, selectRadioOption, ensureRadiosAnswered, decideAnswer, fillForm, fillFormWithRescan, formFingerprint, fillComboboxes, pickOptionIndex,
  // Test-only handles for the Indeed CTA fix. No runtime behaviour depends on these.
  isEasy, classifyApplyCta,
  // Dynamic-form plumbing, so a probe can watch the reveal the engine watches.
  installControlWatcher, waitForQuiet, waitForControlChange, controlHits, countUnseenControls,
  // Application-surface resolution (preload iframe / tab handoff / analytics frames).
  isApplyUrl, isBrowsingUrl, isApplicationSurface, hasApplicationControls, resolveApplySurface, urlOfSurface,
  scrollAll, pageSignature, waitForAdvance, alreadyAppliedPage, skipReason, skipNote, searchTerms, historyEntries, historyDateText, tenureOptionIndex, tenureMonths, historySelectTarget, fitText, statedCharLimit, boxCharLimit, selectFromOptions, clearanceOptionIndex, selfIdOptionIndex, chooseFromList, describeFlaggedControls, solveMathQuestion, plainAnswerIndex, citizenshipOptionIndex, looksLikeStateList, cleanPhone, endPageKind, languageAnswer, analyzeResumeEvidence,
  verificationWall, __setVerifyWait: ms => { VERIFY_WAIT_MS = ms; },
  // Test-only: drive one whole application against fixture pages.
  apply, __setSpeed: k => { _speed = SPEEDS[k] || SPEEDS.fast; },
  get AF(){ return { SEEN: AF_SEEN, REF: AF_REF, MAX_DYNAMIC_PASSES }; },
  // Test-only: lets the dry-run interlocks be exercised without a full run.
  __setDryRun: v => { _dryRun = !!v; },
  // High-stakes answer helpers, for the answer-quality audit.
  pickJobSourceIndex, applicantEducationRank, requiredEducationRank, educationRankFromText,
  // Phase C: searchable dropdowns.
  desiredDropdownValue, scoreDropdownOption, pickDropdownOption, normalizeOptionText, pickAffirmativeIndex,
  // Phase D: dates and calendars.
  parseProfileDate, formatDate, dateIntentFor, resolveDateForField, fillDatePickers,
  // Phase E: multi-select, repeating groups, uploads.
  fillMultiSelects, multiSelectProfileList, multiSelectWants,
  fillRepeatingSections, repeatSectionList, fillFileUploads, uploadPathFor,
  readDropdownOptions, waitForOptionsSettle, scrollDropdownFor, clickDropdownOption, readDropdownValue,
  get HIGH_STAKES_RE(){ return { WORK_AUTH_RE, SPONSORSHIP_RE, CRIMINAL_HISTORY_RE, BACKGROUND_CONSENT_RE, DRUG_USE_RE, DRUG_CONSENT_RE, EMPLOYMENT_STATUS_RE, JOB_SOURCE_Q_RE, JOB_SOURCE_NEVER_RE }; },
  requiredAgeFrom, applicantAgeLowerBound, isCountryCodeLabel, pickCountryCodeIndex, preferredPhoneCountry,
  handleResumeDetailsPage, clickSolePrimaryButton, submitScreenPresent,
  removeIncompleteResumeItems, classifyTextarea, fillLeftoverTextareas,
  availabilityTerms, availabilityChoice, availabilityWants, esc, customAnswerFor, resumeEvidences,
  extractPdfLinks, contactDetails, __setResumeLinks: l => { _resumeLinks = Array.isArray(l) ? l : []; },
  // getter: these consts are declared later in the module, so reading them
  // eagerly here would hit the temporal dead zone at import time.
  get AI_LIMITS(){ return { AI_MAX_TRIES, AI_MAX_FAILURES }; },
  __setAnswerCtx: ({ ai, resumeText, profile, jobCtx }) => {
    if (ai) _ai = ai;
    if (resumeText !== undefined) _rt = resumeText;
    if (profile !== undefined) _pr = profile;
    _candidateProfile = buildCandidateProfile(_rt, _pr || {});
    _resumeCtx = buildResumeContext(_rt);
    if (jobCtx !== undefined) _jobCtx = jobCtx;
  }
};

// --- Answer context helpers -------------------------------------------------
// These only assemble BETTER CONTEXT for the existing OpenAI calls below.
// No new AI engine, no change to how answers are applied to the page.

// Filler words carry no topic signal, so they are dropped before matching.
const KW_STOP = new Set(("a an and are as at be by for from has have how i in is it of on or that the this to we what why with you your do does did can could will would should about tell us describe explain please yourself experience work job role position company please any all not but if then than so such been being were was am they them their there here when where which who whom whose more most other some only own same too very s t just don now").split(" "));
function kw(text){
  return Array.from(new Set(String(text || "").toLowerCase().match(/[a-z][a-z+#.]{1,}/g) || []))
    .filter(w => w.length > 2 && !KW_STOP.has(w));
}

// Parsed ONCE per run from the resume already uploaded for this applicant.
function buildResumeContext(rt){
  const text = String(rt || "");
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  let summary = "";
  const h = lines.findIndex(l => /^(professional\s+summary|summary|profile|objective|about\s+me)\b/i.test(l));
  if (h >= 0) summary = lines.slice(h + 1, h + 6).filter(l => l.length > 25).join(" ");
  if (!summary) summary = lines.filter(l => l.length > 60).slice(0, 2).join(" ");
  const TITLE = /\b(analyst|engineer|developer|manager|director|specialist|coordinator|administrator|consultant|technician|associate|supervisor|lead|architect|scientist|designer|accountant|representative|assistant|intern)\b/i;
  return {
    summary: summary.slice(0, 700),
    jobTitles: lines.filter(l => TITLE.test(l) && l.length < 90).slice(0, 12)
  };
}

// The posting for the job currently being applied to (scraped once per job).
async function captureJobDescription(pg){
  try {
    return await pg.evaluate(() => {
      const sels = ["#jobDescriptionText", '[id*="jobDescriptionText"]',
        '[data-testid="jobsearch-JobComponent-description"]',
        ".jobsearch-JobComponent-description", '[class*="jobDescription"]',
        '[data-testid="viewJobBodyJobFullDescriptionContent"]']; // SimplyHired
      for (const s of sels) {
        const el = document.querySelector(s);
        const t = el && (el.innerText || "").trim();
        if (t && t.length > 80) return t.slice(0, 6000);
      }
      return "";
    });
  } catch { return ""; }
}

// Skill-like terms are worth matching wherever they appear in a posting.
const SKILL_LEX = /\b(sql|excel|python|r|sas|tableau|power ?bi|powerpoint|word|access|vba|java|javascript|typescript|c\+\+|c#|aws|azure|gcp|snowflake|databricks|hadoop|spark|etl|erp|sap|oracle|salesforce|quickbooks|workday|jira|git|docker|kubernetes|linux|forecast\w*|budget\w*|variance|reconcil\w*|audit\w*|payroll|invoic\w*|accounts payable|accounts receivable|gaap|p&l|kpi|dashboard\w*|reporting|analytics|modeling|automation|machine learning|statistics|regression|communication|customer service|leadership|mentor\w*|supervis\w*|train\w*|collaborat\w*|problem[- ]solving|attention to detail)\b/gi;

function buildJobContext(text, title, company){
  const t = String(text || "");
  const ctx = { title: title || "", company: company || "", requirements: [], responsibilities: [], keywords: [] };
  const lines = t.split("\n").map(l => l.replace(/^[-•*\s]+/, "").trim()).filter(l => l.length > 15 && l.length < 300);
  let mode = "";
  for (const l of lines) {
    if (/^(requirements|qualifications|what you'?ll need|skills|preferred|required|who you are)\b/i.test(l)) { mode = "req"; continue; }
    if (/^(responsibilities|key responsibilities|what you'?ll do|what you will do|duties|the role|job duties|essential (job )?functions)\b/i.test(l)) { mode = "res"; continue; }
    if (mode === "req" && ctx.requirements.length < 12) ctx.requirements.push(l);
    else if (mode === "res" && ctx.responsibilities.length < 12) ctx.responsibilities.push(l);
  }
  if (!ctx.requirements.length)
    ctx.requirements = lines.filter(l => /\b(experience|degree|proficien|knowledge|ability|skill|required|must have|familiar)\b/i.test(l)).slice(0, 10);
  if (!ctx.responsibilities.length)
    ctx.responsibilities = lines.filter(l => /\b(manage|develop|support|create|analyz|maintain|coordinat|assist|perform|build|lead|collaborat)\b/i.test(l)).slice(0, 10);

  // Keywords drive resume matching, so take them from what the employer
  // actually asks for - the requirements/responsibilities plus any skill terms
  // anywhere in the posting. Using the whole posting pulled in company
  // boilerplate ("join our team", "committed", "impact") and drowned out the
  // real signal.
  const focus = ctx.requirements.concat(ctx.responsibilities).join(" ");
  const skills = (t.match(SKILL_LEX) || []).map(s => s.toLowerCase().trim());
  ctx.keywords = Array.from(new Set(kw(focus || t).concat(skills))).slice(0, 80);
  return ctx;
}

// Intelligent matching: rank resume evidence against the employer's question
// (weighted highest) and the posting, so a SQL question gets SQL work rather
// than every line of the resume. Unrelated resume detail is left out.
function pickRelevantResume(question, limit){
  const cp = _candidateProfile;
  if (!cp) return { skills: [], lines: [] };
  const qk = kw(question), jk = (_jobCtx && _jobCtx.keywords) || [];
  const hits = (line, words) => { const l = String(line).toLowerCase(); let n = 0; for (const w of words) if (l.includes(w)) n++; return n; };
  const pool = [].concat(cp.workHistory || [], cp.projects || [], cp.certifications || [], cp.education || []);
  const seen = new Set();
  const scored = pool
    .filter(l => { const k = String(l).slice(0, 40); if (seen.has(k)) return false; seen.add(k); return true; })
    .map(l => ({ l, q: hits(l, qk), j: hits(l, jk) }));

  // Lines that actually answer THIS question come first. Posting-only matches
  // are capped, so a leadership question is not filled with SQL work just
  // because the posting mentions SQL.
  const cap = limit || 8;
  const primary = scored.filter(x => x.q > 0).sort((a, b) => (b.q - a.q) || (b.j - a.j));
  const filler = scored.filter(x => x.q === 0 && x.j > 0).sort((a, b) => b.j - a.j).slice(0, 3);
  const lines = primary.concat(filler).slice(0, cap).map(x => x.l);

  // Prefer skills the question is about; fall back to posting skills only when
  // the question names none.
  const qSkills = (cp.skills || []).filter(sk => qk.includes(sk));
  const skills = (qSkills.length ? qSkills : (cp.skills || []).filter(sk => jk.includes(sk))).slice(0, 12);
  return { skills, lines };
}

// One shared context block so every prompt below stays consistent and there is
// no duplicated prompt-assembly code.
function answerContext(question){
  const rel = pickRelevantResume(question, 8);
  const jc = _jobCtx;
  return [
    _resumeCtx && _resumeCtx.summary ? "RESUME SUMMARY:\n" + _resumeCtx.summary : "",
    _resumeCtx && _resumeCtx.jobTitles.length ? "RESUME JOB TITLES: " + _resumeCtx.jobTitles.join(" | ") : "",
    rel.skills.length ? "RELEVANT SKILLS FROM RESUME: " + rel.skills.join(", ") : "",
    rel.lines.length ? "RELEVANT RESUME EXPERIENCE:\n" + rel.lines.join("\n") : "",
    "FULL RESUME (reference only):\n" + String(_rt || "").slice(0, 2500),
    jc && jc.title ? "JOB: " + jc.title + (jc.company ? " at " + jc.company : "") : "",
    jc && jc.requirements.length ? "EMPLOYER REQUIREMENTS:\n" + jc.requirements.slice(0, 8).join("\n") : "",
    jc && jc.responsibilities.length ? "ROLE RESPONSIBILITIES:\n" + jc.responsibilities.slice(0, 8).join("\n") : ""
  ].filter(Boolean).join("\n\n");
}

// --- AI failure handling ----------------------------------------------------
// Every OpenAI call goes through aiRetry: it retries a few times, logs each
// attempt with the reason, and counts hard failures. When the AI can no longer
// answer, apply() stops looping and enters the EXISTING Save & Close recovery
// (saveAndCloseRecovery) rather than spinning on the same question.
const AI_MAX_TRIES = 3;      // attempts per individual AI call
// One question that still cannot be answered after AI_MAX_TRIES attempts is
// enough: stop retrying and save the application as a draft for the human to
// finish later. Saving a draft and moving on beats burning the step budget on
// a question the model cannot answer.
const AI_MAX_FAILURES = 1;
let _aiFails = 0, _aiLastKey = "", _aiSameKey = 0;

function resetAiFailures(){ _aiFails = 0; _aiLastKey = ""; _aiSameKey = 0; }
function aiExhausted(){ return _aiFails >= AI_MAX_FAILURES || _aiSameKey >= 3; }
function aiFailureReason(){
  if (_aiSameKey >= 3) return "AI stuck on the same question (" + _aiSameKey + " consecutive failures on: " + _aiLastKey.slice(0, 70) + ")";
  const q = _aiLastKey ? ' on: "' + _aiLastKey.replace(/\s+/g, " ").slice(0, 70) + '"' : "";
  return "AI could not answer after " + AI_MAX_TRIES + " attempts" + q;
}

async function aiRetry(label, key, fn, log){
  const note = m => { console.log(m); if (log) log(m); };
  let last = "";
  for (let attempt = 1; attempt <= AI_MAX_TRIES; attempt++) {
    try {
      const out = await fn();
      if (out !== null && out !== undefined && out !== "") {
        if (attempt > 1) note("  [AI Retry] " + label + " succeeded on attempt " + attempt + "/" + AI_MAX_TRIES);
        _aiLastKey = ""; _aiSameKey = 0;
        return out;
      }
      last = "empty or unparseable AI response";
    } catch (e) {
      last = (e && e.status ? e.status + " " : "") + String((e && (e.code || e.message)) || e);
    }
    note("  [AI Retry] " + label + " attempt " + attempt + "/" + AI_MAX_TRIES + " failed: " + last.slice(0, 140));
    if (attempt < AI_MAX_TRIES) await new Promise(r => setTimeout(r, 400 * attempt));
  }
  _aiFails++;
  if (key && key === _aiLastKey) _aiSameKey++; else { _aiLastKey = key || ""; _aiSameKey = 1; }
  note("  [AI Retry] " + label + " gave up after " + AI_MAX_TRIES + " attempts (" + last.slice(0, 140) +
       ") - AI failure " + _aiFails + "/" + AI_MAX_FAILURES);
  return null;
}

const TRUTH_RULES = `- Use ONLY facts supported by the resume below.
- NEVER invent employers, job titles, dates, degrees, certifications, technologies, projects, metrics or years of experience.
- If the posting asks for something the resume does not support, do not claim it - describe the closest genuine experience instead.
- Prefer the resume experience most relevant to the question and to the posting.`;

// --- Character limits -----------------------------------------------------------
// A limit written in the question itself: "(199 characters max)", "in under 200 characters".
function statedCharLimit(q){
  const t = String(q || "");
  const m = t.match(/\b(?:max(?:imum)?|up to|under|less than|fewer than|no more than|limit(?:ed)? to|within|shorter than)\s*(?:of\s*)?(\d{2,5})\s*(?:characters?|chars?)\b/i)
         || t.match(/\b(\d{2,5})\s*(?:characters?|chars?)\s*(?:max(?:imum)?|or less|or fewer|limit)\b/i);
  return m ? parseInt(m[1], 10) : 0;
}
// The most characters a box accepts: maxlength, a "0 / 199" counter next to it,
// or a limit stated near it. 0 = no limit found.
async function boxCharLimit(el){
  try {
    return await el.evaluate(n => {
      const ml = parseInt(n.getAttribute("maxlength") || "", 10);
      if (ml > 0 && ml < 100000) return ml;
      for (let p = n.parentElement, h = 0; p && h < 4; p = p.parentElement, h++) {
        // Stop before reaching a neighbour box: its counter is not ours.
        if ([...p.querySelectorAll("textarea, input:not([type=hidden])")].some(o => o !== n)) break;
        for (const x of p.querySelectorAll("*")) {
          if (x.children.length || x === n) continue;
          const m = (x.textContent || "").trim().match(/^(\d{1,5})\s*\/\s*(\d{2,5})(\s*char\w*)?$/i);
          if (m) return parseInt(m[2], 10);
        }
        const t = p.innerText || "";
        const m = t.match(/\b(?:max(?:imum)?|up to|under|less than|fewer than|no more than|limit(?:ed)? to|within|shorter than)\s*(?:of\s*)?(\d{2,5})\s*(?:characters?|chars?)\b/i)
               || t.match(/\b(\d{2,5})\s*(?:characters?|chars?)\s*(?:max(?:imum)?|or less|or fewer|limit|remaining|left)\b/i);
        if (m) return parseInt(m[1], 10);
      }
      return 0;
    });
  } catch { return 0; }
}
// Cut a written answer to fit: the last full sentence inside the limit, else
// the last whole word.
function fitText(text, max){
  text = String(text || "").trim();
  if (!max || max <= 0 || text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "), /[.!?]$/.test(cut) ? cut.length - 1 : -1);
  if (end >= max * 0.4) return cut.slice(0, end + 1).trim();
  const sp = cut.slice(0, max - 1).lastIndexOf(" ");
  return ((sp > 0 ? cut.slice(0, sp) : cut.slice(0, max - 1)).replace(/[\s,;:-]+$/, "") + ".").slice(0, max);
}
// "Please select from: Beginner, Intermediate, Advanced, or Expert" -> the list.
function selectFromOptions(q){
  const m = String(q || "").match(/\b(?:select|choose|pick|answer with|respond with|reply with)\s+(?:one\b\s*)?(?:of\s+the\s+following\s+)?(?:from|of|between|one of)?\s*:?\s*([A-Za-z][^.?!:;()]*?(?:,|\bor\b)[^.?!:;()]*?)\s*(?:[.?!;()]|$)/i);
  if (!m) return null;
  const list = m[1].split(/\s*,\s*(?:or\s+|and\s+)?|\s+or\s+/i).map(x => x.trim().replace(/^(or|and)\s+/i, "")).filter(Boolean);
  if (list.length < 2 || list.length > 8 || list.some(x => x.length > 30 || x.split(/\s+/).length > 4)) return null;
  return list;
}
// Answer such a question with exactly one of its options, from the resume.
async function pickStatedOption(question, choices, opts){
  opts = opts || {};
  const out = await aiRetry("stated option", question, async () => {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "You are the job applicant. Reply with EXACTLY ONE of these options and nothing else: " + choices.join(" | ") + ".\nChoose the option the resume truthfully supports. If the resume does not clearly support a higher level, choose the lower one.\n" + TRUTH_RULES },
        { role: "user", content: answerContext(question) + "\n\nEMPLOYER QUESTION: " + question }
      ],
      temperature: 0,
      max_tokens: 10
    });
    return (r.choices[0].message.content || "").trim();
  }, opts.log).catch(() => "");
  const o = String(out || "").toLowerCase().replace(/[^a-z0-9 +-]/g, "").trim();
  const hit = choices.find(c => c.toLowerCase() === o) || choices.find(c => o && o.includes(c.toLowerCase()));
  console.log('[aiFreeText] stated options ' + choices.join("/") + ' -> ' + (hit || "(none)"));
  return hit || "";
}

// Free-text / essay answers ("Describe your experience...", "Why are you
// qualified?"). These fields previously received the literal string "N/A".
async function aiFreeTextAnswer(question, opts){
  opts = opts || {};
  if (!_ai || !question) return "";
  // "Please select from: A, B, or C" -> one of those words, not a paragraph.
  const choices = selectFromOptions(question);
  if (choices) return await pickStatedOption(question, choices, opts);
  const lim = opts.maxChars > 0 ? opts.maxChars : statedCharLimit(question);
  const words = lim ? Math.min(opts.maxWords || 90, Math.max(8, Math.floor(lim / 7))) : (opts.maxWords || 90);
  const sys = `You are the job applicant answering an employer's application question, in first person.
${TRUTH_RULES}
- Write plain first-person prose: no markdown, no bullet points, no greeting, no sign-off.
- Keep it under ${words} words.`;
  const out = await aiRetry("free-text answer", question, async () => {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: sys },
        { role: "user", content: answerContext(question) + "\n\nEMPLOYER QUESTION: " + question + "\n\nAnswer truthfully using the resume." + (lim ? " The whole answer MUST be under " + lim + " characters, including spaces." : "") }
      ],
      temperature: 0.3,
      max_tokens: 300
    });
    return (r.choices[0].message.content || "").trim();
  }, opts.log);
  // A refusal is not an answer. Asked for a phone number, email or link it
  // could not see, the model wrote things like "I am unable to provide my
  // phone number" - which then went into the application. Return nothing
  // instead, so the box is handled like any other unanswerable one.
  if (out && out.length < 260 &&
      /^\s*(i('m| am)? (do not|don't|cannot|can't|could not|couldn't|unable|am unable|not able|am not able|have no|don't have)|unfortunately|sorry|n\/a\b|not (available|provided|applicable))/i.test(out) &&
      /\b(provide|share|give|disclose|access to|link|url|phone|number|email|address|profile|information)\b/i.test(out) &&
      // "I don't have experience with X, but I have used Y" is an honest answer.
      !/\b(but|however|experience)\b/i.test(out)) {
    console.log('[aiFreeText] refusal discarded for: "' + String(question).slice(0, 70) + '"');
    return "";
  }
  if (out) console.log('[aiFreeText] Q: "' + String(question).slice(0, 70) + '" -> ' + out.slice(0, 90));
  return fitText(out || "", lim);
}

// A label is worth sending to the model only if it reads like a real question
// rather than a plain field name ("Middle initial", "Zip").
function looksLikeQuestion(s){
  const t = String(s || "").trim();
  if (t.length < 12) return false;
  return /\?/.test(t) || /^(describe|why|how|what|tell|explain|share|do you|are you|have you|please)\b/i.test(t) || t.split(/\s+/).length >= 6;
}

// What a free-text box is asking for, from its label.
//   "skip"     - names of other people, other names used, "if yes/if
//                applicable" follow-ups: never a place for a cover letter,
//                and blank is the honest answer when nothing applies
//   "cover"    - an actual cover letter / message-to-employer / anything-else box
//   "question" - a real question, answered from the resume
//   "unknown"  - no usable label
function classifyTextarea(label){
  const q = String(label || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!q) return "unknown";
  if (/\b(referr\w*|who sent you|other names?|names? used|maiden name|alias|middle name)\b/.test(q)) return "skip";
  if (/\bcover\s*letter\b|\bmessage to (the )?(employer|hiring|recruiter|team)\b|\badditional (information|comments|details|notes)\b|\banything else\b/.test(q)) return "cover";
  if (/\bif (applicable|yes|so)\b/.test(q)) return "skip";
  // Indeed's "Reason for applying" on its "may not meet the requirements"
  // screen: a short reason, never contact details (Indeed says so on it).
  if (/\breason(s)? (for|why) (you'?re )?applying\b|\bwhy (are you|you'?re) applying\b/.test(q)) return "reason";
  if (looksLikeQuestion(label)) return "question";
  return "unknown";
}

// Free-text boxes still empty after fillForm. fillForm answers the REQUIRED
// essay boxes itself; this pass used to paste the generic cover message into
// every box left over - so "who referred you?", "other names used" and any
// optional essay question all received the same cover letter. A real run
// logged "+ Cover message" four times on one page. Each box is now handled by
// what it actually asks.
const _blankLogged = new Set();
async function fillLeftoverTextareas(wt, msg, log){
  const boxes = await wt.evaluate(() => {
    const vis = el => { const r = el.getBoundingClientRect(), st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none"; };
    const labelOf = ta => {
      if (ta.id) {
        try { const l = document.querySelector('label[for="' + CSS.escape(ta.id) + '"]'); if (l && l.textContent.trim()) return l.textContent; } catch {}
      }
      const al = ta.getAttribute("aria-label"); if (al && al.trim()) return al;
      const alb = ta.getAttribute("aria-labelledby");
      if (alb) { const t = alb.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" "); if (t.trim()) return t; }
      // Nearest container whose text is more than this box's own value.
      let p = ta.parentElement;
      for (let i = 0; i < 5 && p; i++) {
        const t = (p.textContent || "").replace((ta.value || ""), "").trim();
        if (t.length > 3 && t.length < 400) return t;
        p = p.parentElement;
      }
      return ta.getAttribute("placeholder") || "";
    };
    return Array.from(document.querySelectorAll("textarea")).map((ta, i) => ({
      i, visible: vis(ta), value: ta.value || "",
      label: labelOf(ta).replace(/\s+/g, " ").trim().slice(0, 300),
      required: ta.required || ta.getAttribute("aria-required") === "true"
    }));
  }).catch(() => []);

  const tas = wt.locator("textarea");
  let filled = 0;
  for (const b of boxes) {
    if (!b.visible) continue;
    if (b.value && b.value.trim() && b.value.trim() !== "N/A") continue;
    const what = classifyTextarea(b.label);
    let text = "";
    const bMax = await boxCharLimit(tas.nth(b.i));
    if (what === "cover") text = msg;
    else if (what === "reason") {
      text = (await aiFreeTextAnswer("Why are you applying for this job? Answer in two short sentences about your interest and relevant experience. Do not include a phone number, email address or any personal contact details.", { maxWords: 60 }).catch(() => "")) || "";
      // No contact details, whatever the model wrote.
      // Drop any sentence that carries or asks for contact details.
      // (Sentences end at punctuation FOLLOWED by a space, so "jo@x.com" stays whole.)
      text = String(text).split(/(?<=[.!?])\s+/).filter(x =>
        !/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}|\b(call|email|e-mail|text|reach|contact) me\b/i.test(x)).join(" ").replace(/\s{2,}/g, " ").trim();
      if (!text) text = "I am interested in this role because it fits my background and skills, and I am eager to learn and grow with the team.";
      text = text.slice(0, 480);
    }
    else if (what === "question") text = (await aiFreeTextAnswer(b.label, { maxWords: 90, maxChars: bMax }).catch(() => "")) || (b.required ? msg : "");
    else if (what === "unknown") text = b.required ? msg : "";
    // "skip" stays blank - and only a REQUIRED skip box is a problem worth
    // reporting, since the form will refuse to continue without it.
    if (!text) {
      const key = what + "|" + b.label.slice(0, 60);
      if (!_blankLogged.has(key)) {
        _blankLogged.add(key);
        log('  - Left ' + (b.required ? "REQUIRED" : "optional") + ' box blank (' + what + '): "' + (b.label.slice(0, 60) || "no label") + '"');
      }
      continue;
    }
    try {
      text = fitText(text, bMax);
      await tas.nth(b.i).fill(text);
      filled++;
      log(what === "cover" ? "  + Cover message" : what === "reason" ? "  + Reason for applying written" : '  + Answered: "' + b.label.slice(0, 60) + '"');
      await wt.waitForTimeout(300);
    } catch {}
  }
  return filled;
}

async function coverMsg(name, role, title, co){
  try {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You are writing a short response for a real job application.

Use the applicant's resume and background to write naturally.

Rules:
- Explain why the applicant is interested in this position.
- Mention relevant experience from the resume.
- Connect the applicant's skills to the role.
- Reference what THIS employer asks for, when the resume genuinely supports it.
- Sound confident, professional, and human.
${TRUTH_RULES}
- Use proper grammar.
- Write 3-4 sentences.
- Keep the response under 60 words.`
        },
        {
          role: "user",
          content: `Applicant:
${name}

Target Role:
${title}

Company:
${co}

Background:
${role}

${answerContext(title + " " + role)}

Question:
What stood out about this job and why would you thrive here?`
        }
      ]
    });
    return r.choices[0].message.content;
  } catch {
    return "I am excited about this opportunity at " + co + ". My background in " + role + " has equipped me with the skills and experience needed to excel in this role. I am eager to contribute to your team and grow professionally.";
  }
}

function properName(n){
  return (n || "").split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

function buildCandidateProfile(rt, p){
  const c={resumeText:rt||"",contact:{name:p.name||"",email:p.email||"",phone:p.phone||""},address:{street:process.env.ADDRESS||p.address||"",city:process.env.CITY||p.location||"",state:process.env.STATE||"",zip:process.env.ZIP||p.zip||"",country:process.env.COUNTRY||"United States",county:process.env.COUNTY||""},skills:[],workHistory:[],education:[],certifications:[],projects:[],companies:[],jobTitles:[]};
  if(!rt)return c;
  const l=rt.split("\n");
  const tk=/\b(python|javascript|typescript|node|react|vue|angular|sql|postgres|mysql|mongo|aws|azure|gcp|docker|kubernetes|java|kotlin|go|rust|php|ruby|c\+\+|c#|terraform|ansible|git|jenkins|spark|hadoop|scala|bash|html|css|graphql|rest|lambda|ec2|s3|nginx|redis|kafka|elasticsearch)\b/gi;
  const m=rt.match(tk);
  if(m){const u=new Set(m.map(s=>s.toLowerCase()));c.skills=Array.from(u).sort()}
  for(const ln of l){if(/\b(19|20)\d{2}\b/.test(ln)||/\b(present|current|ongoing)\b/i.test(ln)){const t=ln.trim();if(t.length>10&&t.length<400){c.workHistory.push(t);const cm=t.match(/^([^,\-\(]+)/);if(cm){const co=cm[1].trim();if(!c.companies.includes(co))c.companies.push(co)}}}}
  for(const ln of l){if(/\b(bachelor|master|phd|degree|b\.s\.|m\.s\.)\b/i.test(ln)){const t=ln.trim();if(t.length>5&&t.length<200)c.education.push(t)}}
  for(const ln of l){if(/\b(certified|certification|credential|license|ccna|cissp|pmp|scrum|aws|azure)\b/i.test(ln)){const t=ln.trim();if(t.length>5&&t.length<200)c.certifications.push(t)}}
  for(const ln of l){if(/\b(project|built|developed|created|designed|architected|led|managed|launched|implemented)\b/i.test(ln)){const t=ln.trim();if(t.length>10&&t.length<400)c.projects.push(t)}}
  return c
}

function analyzeResumeEvidence(q, e) {
  if (!e) return { answer: "Unknown", confidence: 0, reason: "No profile", evidence: [] };

  const q_lower = q.toLowerCase();
  let confidence = 0;
  const evidence = [];
  let matchType = "no_evidence";

  // Common question patterns that benefit from intelligent analysis
  // Whole words only. Substrings answered questions they had nothing to do
  // with: "age" inside "language" made "Sign Language?" and "Do you speak a
  // language other than English?" an age question - Yes, 95% - and "api"
  // inside "capital", "service" inside "military service" did the same.
  const patterns = {
    driver_license: /\b(driver'?s?|driving|cdl|commercial driver)\b|\bdriver'?s? licen[cs]e\b/i,
    reliable_transport: /\b(transportation|commute|commuting|vehicle|car)\b|\breliably (get|travel)\b/i,
    relocation: /\b(relocate|relocating|relocation|move|moving)\b/i,
    travel: /\b(travel|traveling|travelling)\b/i,
    background_check: /\b(background|criminal|conviction)\b/i,
    drug_test: /\b(drug|substance|screening)\b|\bdrug test/i,
    age_18_plus: /\b(18|eighteen)\b|\bage\b|\bminor\b|\badult\b|\blegal(ly)? (working )?age\b/i,
    technical_skills: /\b(programming|coding|developer|software|java|python|javascript|react|angular|node|sql|database|api|aws|azure|cloud)\b|c\+\+/i,
    management: /\b(manage|managing|management|leadership|lead|supervisor|supervise|director|manager|oversee)\b/i,
    customer_service: /\b(customer|customers|client|clients|customer service|interpersonal)\b/i
  };

  // Analyze question against patterns
  if (patterns.driver_license.test(q_lower)) {
    // Check if resume mentions driving, CDL, vehicle operation, etc.
    const resumeText = (e.workHistory.join(' ') + ' ' + e.skills.join(' ')).toLowerCase();
    if (/driver|chauffeur|trucking|delivery|vehicle|car|drive/i.test(resumeText)) {
      confidence = 85;
      evidence.push("Resume mentions driving or vehicle-related work");
      matchType = "driver_evident";
    } else if (e.workHistory.length > 0) {
      // Most jobs in US require some transportation
      confidence = 60;
      evidence.push("Most employment requires basic transportation");
      matchType = "transport_assumed";
    }
  } else if (patterns.reliable_transport.test(q_lower)) {
    // Similar to driver license check
    const resumeText = (e.workHistory.join(' ') + ' ' + e.skills.join(' ')).toLowerCase();
    if (/remote|telecommute|work.*home/i.test(resumeText)) {
      confidence = 40;
      evidence.push("Resume shows remote work experience");
      matchType = "remote_possible";
    } else if (e.workHistory.length > 0) {
      confidence = 65;
      evidence.push("Employment history suggests reliable transportation");
      matchType = "employment_history";
    }
  } else if (patterns.relocation.test(q_lower)) {
    // Relocation questions usually get Yes for active job seekers
    confidence = 75;
    evidence.push("Active job applicant typically willing to consider opportunities");
    matchType = "job_applicant";
  } else if (patterns.travel.test(q_lower)) {
    // Check for travel in work history
    const resumeText = (e.workHistory.join(' ') + ' ' + e.skills.join(' ')).toLowerCase();
    if (/travel|international|commute|frequent.*travel/i.test(resumeText)) {
      confidence = 80;
      evidence.push("Resume shows travel experience");
      matchType = "travel_evident";
    } else {
      confidence = 70;
      evidence.push("Generally willing to travel for career opportunity");
      matchType = "career_opportunity";
    }
  } else if (patterns.background_check.test(q_lower)) {
    // Assuming no criminal background (conservative assumption)
    confidence = 75;
    evidence.push("Standard background check assumption for employment");
    matchType = "standard_employment";
  } else if (patterns.drug_test.test(q_lower)) {
    // Standard employment requirement
    confidence = 75;
    evidence.push("Standard employment screening");
    matchType = "standard_employment";
  } else if (patterns.age_18_plus.test(q_lower)) {
    // Adult candidates applying for jobs are 18+
    confidence = 95;
    evidence.push("Job applicant is clearly of legal working age");
    matchType = "legal_age";
  } else if (patterns.technical_skills.test(q_lower)) {
    // Check if resume has technical skills
    const skills_str = e.skills.join(' ').toLowerCase();
    if (/programming|coding|develop|software|c\+\+|java|python|javascript|react|angular|node|sql|database/i.test(skills_str)) {
      confidence = 90;
      evidence.push("Resume explicitly lists technical skills: " + e.skills.slice(0, 3).join(', '));
      matchType = "direct_skill_match";
    } else {
      confidence = 20;
      evidence.push("No technical skills found in resume");
      matchType = "skill_absent";
    }
  } else if (patterns.management.test(q_lower)) {
    // Check for management experience
    const workText = e.workHistory.join(' ').toLowerCase();
    if (/manage|leadership|lead|team.*lead|supervisor|director|manager|oversee/i.test(workText)) {
      confidence = 85;
      evidence.push("Resume shows management or leadership experience");
      matchType = "management_evident";
    } else {
      confidence = 25;
      evidence.push("No management experience evident in resume");
      matchType = "experience_absent";
    }
  } else if (patterns.customer_service.test(q_lower)) {
    // Check for customer service skills
    const workText = e.workHistory.join(' ').toLowerCase();
    if (/customer|client|service|support|communication|interpersonal/i.test(workText)) {
      confidence = 85;
      evidence.push("Resume shows customer service or communication skills");
      matchType = "skill_evident";
    }
  } else {
    // Fallback to original skill matching logic
    for (const s of e.skills) {
      if (q_lower.includes(s.toLowerCase())) {
        confidence = 95;
        evidence.push(s);
        matchType = "direct_skill_match";
        break;
      }
    }
    if (confidence < 95) {
      const qw = q_lower.split(/\s+/).filter(w => w.length > 2);
      for (const s of e.skills) {
        for (const w of qw) {
          if (s.toLowerCase().includes(w) || w.includes(s.toLowerCase())) {
            confidence = Math.min(90, confidence + 25);
            evidence.push(s);
            if (matchType === "no_evidence") matchType = "skill_partial_match";
          }
        }
      }
    }
    if (confidence < 95) {
      for (const ex of e.workHistory) {
        const el = ex.toLowerCase();
        for (const sk of e.skills) {
          if (el.includes(sk) && q_lower.includes(sk)) {
            confidence = Math.min(90, confidence + 15);
            evidence.push(el.substring(0, 60));
            if (matchType === "no_evidence") matchType = "experience_match";
          }
        }
      }
    }
    if (q_lower.includes("degree") || q_lower.includes("bachelor") || q_lower.includes("master") || q_lower.includes("phd")) {
      if (e.education.length > 0) {
        confidence = Math.min(100, confidence + 30);
        evidence.push(e.education[0].substring(0, 60));
        if (matchType === "no_evidence") matchType = "education_match";
      }
    }
    if (q_lower.includes("certification") || q_lower.includes("certified")) {
      if (e.certifications.length > 0) {
        confidence = Math.min(100, confidence + 35);
        evidence.push(e.certifications[0].substring(0, 60));
        if (matchType === "no_evidence") matchType = "certification_match";
      }
    }
  }

  confidence = Math.min(100, confidence);
  let answer = "No";
  if (confidence > 75) answer = "Yes";
  else if (confidence > 40) answer = "Unknown";

  return {
    answer,
    confidence,
    reason:
      confidence > 75 ? `Strong evidence (${matchType})` :
      confidence > 40 ? `Partial evidence (${matchType})` :
      `No evidence (${matchType})`,
    evidence: evidence.slice(0, 3),
    matchType
  };
}

async function aiAnswerQuestion(q,o,cp,jd){
  if(!_ai||!cp)return{answer:"Unknown",confidence:0,reason:"No profile",evidence:[]};
  const opt=o.join(" | ");
  const sk=cp.skills.slice(0,25).join(", ");
  const ex=cp.workHistory.slice(0,3).join("\n");
  const ed=cp.education.slice(0,2).join("\n");
  const cert=cp.certifications.slice(0,2).join("\n");
  const sp=`You are a recruiter answering job questions based ONLY on resume/profile. Rules: (1) ONLY explicit info (2) NEVER invent (3) NEVER exaggerate (4) If weak, say Unknown/No (5) Accuracy > completion. Return JSON: {answer, confidence 0-100, reason, evidence[]}`;
  const up=`CANDIDATE PROFILE: ${cp.contact.name}\nSKILLS: ${sk}\nEDUCATION: ${ed||"(none)"}\nCERTIFICATIONS: ${cert||"(none)"}\n\nWORK EXPERIENCE:\n${ex||"(none)"}\n\nRESUME:\n${cp.resumeText.substring(0,2000)}\n\nQUESTION: ${q}\nOPTIONS: ${o.map((x,i)=>`${i}: ${x}`).join(" | ")}\n\nAnswer from resume ONLY. Return JSON.`;
  try{
    console.log(`[Phase13-AI] Q: "${q}"`);
    const r=await _ai.chat.completions.create({model:"gpt-4o-mini",messages:[{role:"system",content:sp},{role:"user",content:up}],temperature:0.2,max_tokens:400});
    const rt=r.choices[0].message.content||"";
    console.log(`[Phase13-AI-Response] ${rt.substring(0,150)}`);
    const jm=rt.match(/\{[\s\S]*\}/);
    if(jm){const p=JSON.parse(jm[0]);return{answer:p.answer||"Unknown",confidence:p.confidence||50,reason:p.reason||"",evidence:p.evidence||[]}}
    return{answer:rt.includes("yes")?"Yes":rt.includes("no")?"No":"Unknown",confidence:50,reason:"Non-JSON response",evidence:[]}
  }catch(e){
    console.error(`[Phase13-AI-Error] ${e.message}`);
    return{answer:"Unknown",confidence:0,reason:"AI request failed",evidence:[]}
  }
}

async function detectValidationErrorsOnPage(pg){
  try {
    const patterns = [
      "required",
      "this field is required",
      "please complete",
      "invalid",
      "missing",
      "error",
      "select an option",
      "please select",
      "cannot be blank"
    ];
    return await pg.evaluate((patterns) => {
      const txt = (document.body && document.body.innerText) ? document.body.innerText : "";
      const found = [];
      for (const p of patterns) {
        const re = new RegExp(p, 'i');
        const m = txt.match(re);
        if (m) {
          const idx = m.index;
          const start = Math.max(0, idx - 60);
          const snippet = txt.substring(start, Math.min(txt.length, idx + 60)).replace(/\s+/g, ' ').trim();
          found.push({pattern: p, snippet});
        }
      }
      return found;
    }, patterns);
  } catch { return []; }
}

function logValidationFailure(log, company, step, reason, field){
  try {
    log("[VALIDATION FAILED]\n\nCompany: " + (company || "") + "\nStep: " + (step || "") + "\n\nReason:\n" + (reason || "") + "\n\nField:\n" + (field || "") );
  } catch {}
  shootFirstFailure();
}

// The form being filled, so the FIRST failure of a job can be photographed
// while the form is still on screen. A picture taken after the job ended
// showed Indeed's home page instead ("the screen only shows a different job").
let _formPage = null, _failShotPending = false;
function noteFormPage(t){
  try { _formPage = typeof t.screenshot === "function" ? t : (t && t.page ? t.page() : null); } catch { _formPage = null; }
}
function shootFirstFailure(){
  try {
    if (!_formPage || _lastShot || _failShotPending || _formPage.isClosed()) return;
    _failShotPending = true;
    const dir = path.join(process.cwd(), "screenshots");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, (properName(_cn) || "app") + "-" + Date.now() + ".png");
    _formPage.screenshot({ path: f, timeout: 6000 })
      .then(() => { if (!_lastShot) _lastShot = f; })
      .catch(() => {})
      .finally(() => { _failShotPending = false; });
  } catch { _failShotPending = false; }
}

async function captureApplicationState(wt, at) {
  try {
    const url = at ? at.url() : (wt.url ? wt.url() : "");

    const state = {
      url,
      timestamp: Date.now(),
      pageTitle: await wt.title().catch(() => ""),
      errorCount: 0,
      hasReviewButton: false,
      hasContinueButton: false,
      hasSubmitButton: false,
      hasNextButton: false,
      progressBarPercent: 0,
      pageStepNumber: null,
      requiredFieldsVisible: 0,
      formFieldsCount: 0,
      pageContentHash: "" // Simple hash to detect page content changes
    };

    // Capture state from page
    await wt.evaluate((s) => {
      // Count validation errors
      const errorPatterns = ["required", "invalid", "error", "please", "must"];
      const bodyText = (document.body?.innerText || "").toLowerCase();
      s.errorCount = errorPatterns.filter(p => bodyText.includes(p)).length;

      // Check for key buttons
      const buttons = Array.from(document.querySelectorAll("button, [role='button'], a"));
      s.hasReviewButton = buttons.some(b => /review|preview/i.test(b.textContent));
      s.hasContinueButton = buttons.some(b => /^continue$|^next$|save and continue/i.test(b.textContent.trim()));
      s.hasSubmitButton = buttons.some(b => /submit|apply/i.test(b.textContent));
      s.hasNextButton = buttons.some(b => /next|continue/i.test(b.textContent));

      // Check for progress indicators
      const progressBars = document.querySelectorAll("[role='progressbar'], .progress, [class*='progress']");
      if (progressBars.length > 0) {
        const pb = progressBars[0];
        const ariaValue = pb.getAttribute("aria-valuenow");
        if (ariaValue) {
          s.progressBarPercent = parseInt(ariaValue);
        } else {
          const style = window.getComputedStyle(pb);
          const widthMatch = style.width?.match(/(\d+)/);
          if (widthMatch) s.progressBarPercent = parseInt(widthMatch[1]);
        }
      }

      // Check for page step indicators (e.g., "Step 2 of 4")
      const stepMatches = bodyText.match(/step\s+(\d+)/i);
      if (stepMatches) s.pageStepNumber = parseInt(stepMatches[1]);

      // Count required fields
      s.requiredFieldsVisible = document.querySelectorAll("[required], [aria-required='true']").length;

      // Count form fields
      s.formFieldsCount = document.querySelectorAll("input, select, textarea").length;

      // Simple content hash (first 1000 chars of body text)
      s.pageContentHash = bodyText.substring(0, 1000).split("").reduce((a, b) => {
        a = ((a << 5) - a) + b.charCodeAt(0);
        return a & a;
      }, 0).toString(36);

    }, state).catch(() => {});

    return state;
  } catch (err) {
    return { url: "", timestamp: Date.now(), errorCount: 0 };
  }
}

function detectProgressionIndicators(oldState, newState) {
  const indicators = [];

  // Check URL change (new page)
  if (oldState.url && newState.url && oldState.url !== newState.url) {
    indicators.push("URL changed to new application step");
  }

  // Check progress bar increase
  if (oldState.progressBarPercent !== undefined && newState.progressBarPercent !== undefined) {
    if (newState.progressBarPercent > oldState.progressBarPercent) {
      indicators.push("Progress bar: " + oldState.progressBarPercent + "% → " + newState.progressBarPercent + "%");
    }
  }

  // Check for new page step
  if (oldState.pageStepNumber && newState.pageStepNumber && newState.pageStepNumber > oldState.pageStepNumber) {
    indicators.push("Advanced to step " + newState.pageStepNumber);
  }

  // Check if buttons appeared
  if (!oldState.hasReviewButton && newState.hasReviewButton) {
    indicators.push("Review button appeared");
  }
  if (!oldState.hasSubmitButton && newState.hasSubmitButton) {
    indicators.push("Submit button appeared");
  }
  if (!oldState.hasContinueButton && newState.hasContinueButton) {
    indicators.push("Continue button appeared");
  }

  // Check if required fields decreased (completion progress)
  if (newState.requiredFieldsVisible < oldState.requiredFieldsVisible) {
    indicators.push("Required fields: " + oldState.requiredFieldsVisible + " → " + newState.requiredFieldsVisible);
  }

  // Check if error count decreased
  if (newState.errorCount < oldState.errorCount && oldState.errorCount > 0) {
    indicators.push("Validation errors: " + oldState.errorCount + " → " + newState.errorCount);
  }

  // Check if page content changed
  if (oldState.pageContentHash && newState.pageContentHash && oldState.pageContentHash !== newState.pageContentHash) {
    indicators.push("Page content updated");
  }

  return indicators;
}


async function comprehensiveScanAndFixRequiredFields(wt, profile, log) {
  try {
    log("  [Comprehensive Scan] Starting full page scan for unanswered required fields...");

    let totalFixed = 0;
    let scansPassed = 0;
    const MAX_SCANS = 3;

    for (let scan = 0; scan < MAX_SCANS; scan++) {
      // Scroll to top to start fresh scan
      await wt.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      await wt.waitForTimeout(500);

      const pageText = await wt.evaluate(() => document.body.innerText).catch(() => "");
      let fieldsFixedThisScan = 0;

      // Detect all required fields using multiple signals
      const requiredFields = await wt.evaluate(() => {
        const fields = [];
        const inputs = document.querySelectorAll('input[type="text"], input[type="email"], input[type="number"], input[type="tel"], select, textarea');

        for (const inp of inputs) {
          const isRequired = inp.hasAttribute('required') || inp.getAttribute('aria-required') === 'true' ||
                            inp.className.includes('required') || inp.parentElement?.textContent?.includes('*');
          const hasValue = inp.value?.trim();
          const isEmpty = !hasValue;

          if (isRequired && isEmpty) {
            const label = inp.parentElement?.querySelector('label')?.textContent ||
                         document.querySelector(`label[for="${inp.id}"]`)?.textContent ||
                         inp.placeholder || inp.name || '';
            fields.push({
              type: inp.type || 'text',
              id: inp.id,
              name: inp.name,
              label: label.trim(),
              tagName: inp.tagName.toLowerCase(),
              visible: inp.offsetHeight > 0
            });
          }
        }

        // Detect unanswered Yes/No radio groups
        const radioGroups = new Map();
        const radios = document.querySelectorAll('input[type="radio"]');

        for (const radio of radios) {
          const name = radio.name;
          if (!name) continue;

          const groupKey = name;
          if (!radioGroups.has(groupKey)) {
            const isRequired = radio.parentElement?.textContent?.includes('*') ||
                             radio.getAttribute('aria-required') === 'true' ||
                             document.querySelector(`[aria-required="true"][data-group="${name}"]`);
            const checked = document.querySelector(`input[type="radio"][name="${name}"]:checked`);

            if (isRequired && !checked) {
              const label = document.querySelector(`label:has-text("${name}")`)?.textContent ||
                          document.querySelector(`[for="${radio.id}"]`)?.textContent ||
                          '';
              radioGroups.set(groupKey, {
                type: 'radio',
                name: name,
                label: label,
                visible: radio.offsetHeight > 0,
                options: Array.from(radios).filter(r => r.name === name).map(r => ({
                  value: r.value,
                  label: document.querySelector(`label[for="${r.id}"]`)?.textContent || r.value
                }))
              });
            }
          }
        }

        // Add radio groups to fields array
        for (const [key, group] of radioGroups) {
          fields.push(group);
        }

        return fields;
      }).catch(() => []);

      log(`  [Comprehensive Scan] Scan ${scan + 1}: Found ${requiredFields.length} unanswered required fields`);

      // Answer each required field
      for (const field of requiredFields) {
        try {
          let answered = false;

          if (field.type === 'radio') {
            // Answer Yes/No radio groups intelligently
            const radioOptions = field.options || [];
            let selectedValue = null;

            // Prefer "Yes" for most fields unless context suggests otherwise
            selectedValue = radioOptions.find(o => /^yes$/i.test(o.label))?.value;
            if (!selectedValue) selectedValue = radioOptions.find(o => /\byes\b/i.test(o.label))?.value;
            if (!selectedValue && radioOptions.length > 0) selectedValue = radioOptions[0].value;

            if (selectedValue) {
              const radio = await wt.$(`input[type="radio"][name="${field.name}"][value="${selectedValue}"]`).catch(() => null);
              if (radio) {
                await wt.evaluate((name, val) => {
                  const r = document.querySelector(`input[type="radio"][name="${name}"][value="${val}"]`);
                  if (r) r.click();
                }, field.name, selectedValue);
                answered = true;
                fieldsFixedThisScan++;
                log(`    + Answered radio: ${field.label} = ${selectedValue}`);
              }
            }
          } else if (field.type === 'select' || field.tagName === 'select') {
            // Answer required dropdowns
            const selects = await wt.$$(`select[name="${field.name}"], select#${field.id}`);
            if (selects.length > 0) {
              const select = selects[0];
              const options = await wt.evaluate(sel => {
                const opts = sel.querySelectorAll('option');
                return Array.from(opts).map(o => ({ text: o.textContent, value: o.value }));
              }, select);

              // Pick first non-empty option
              const targetOpt = options.find(o => o.value && !/select/i.test(o.text));
              if (targetOpt) {
                await select.selectOption(targetOpt.value);
                answered = true;
                fieldsFixedThisScan++;
                log(`    + Answered dropdown: ${field.label} = ${targetOpt.text}`);
              }
            }
          } else if (field.type === 'text' || field.type === 'email' || field.type === 'tel') {
            // Answer text fields with sensible defaults
            let value = '';
            const labelLower = field.label.toLowerCase();

            if (labelLower.includes('phone')) value = profile.phone || '5551234567';
            else if (labelLower.includes('email')) value = profile.email || 'candidate@example.com';
            else if (labelLower.includes('name')) value = profile.name || 'Candidate Name';
            else if (labelLower.includes('years')) value = '5';
            else value = 'Answer';

            if (value) {
              const inp = await wt.$(`input[name="${field.name}"], input#${field.id}`).catch(() => null);
              if (inp) {
                await inp.fill(value);
                answered = true;
                fieldsFixedThisScan++;
                log(`    + Filled text field: ${field.label}`);
              }
            }
          }
        } catch (e) {
          // Continue to next field on error
        }
      }

      // Scroll down to check for more fields below the fold
      await wt.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await wt.waitForTimeout(800);

      totalFixed += fieldsFixedThisScan;

      if (fieldsFixedThisScan === 0) {
        scansPassed++;
        if (scansPassed >= 2) {
          log(`  [Comprehensive Scan] ✓ Two consecutive scans with no new fields found. Complete.`);
          break;
        }
      } else {
        scansPassed = 0;
      }
    }

    log(`  [Comprehensive Scan] ✓ Completed with ${totalFixed} fields answered`);
    return totalFixed > 0;

  } catch (err) {
    console.error("[comprehensiveScanAndFixRequiredFields] Error:", err);
    return false;
  }
}

async function attemptToResolveValidationError(wt, errorSnippets, profile, log) {
  if (!errorSnippets || !errorSnippets.length) return false;

  try {
    const allErrors = errorSnippets.map(e => e.snippet || e).join(" ").toLowerCase();

    log("  [Smart Recovery] Analyzing error to fix missing field...");

    // Check for radio button requirements (most common validation failure)
    if (allErrors.includes("radio") || allErrors.includes("select one") || allErrors.includes("option")) {
      log("  [Smart Recovery] Detected missing radio button selection");

      // Try to find and click the first unchecked radio button (common required field)
      const radioClicked = await wt.evaluate(() => {
        const radios = document.querySelectorAll('input[type="radio"]:not(:checked)');
        if (radios.length > 0) {
          const firstRadio = radios[0];
          const label = firstRadio.closest("label") || document.querySelector(`label[for="${firstRadio.id}"]`);
          if (label) {
            label.click();
            firstRadio.checked = true;
            firstRadio.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
        }
        return false;
      }).catch(() => false);

      if (radioClicked) {
        log("  [Smart Recovery] ✓ Selected missing radio button");
        return true;
      }
    }

    // Check for checkbox requirements (agreement/consent)
    if (allErrors.includes("checkbox") || allErrors.includes("agree") || allErrors.includes("consent")) {
      log("  [Smart Recovery] Detected missing checkbox (likely agreement)");

      const checkboxClicked = await wt.evaluate(() => {
        const checkboxes = document.querySelectorAll('input[type="checkbox"]:not(:checked)');
        for (const cb of checkboxes) {
          const label = cb.closest("label") || document.querySelector(`label[for="${cb.id}"]`);
          const labelText = (label?.textContent || "").toLowerCase();

          // Look for agreement/consent/policy checkboxes
          if (/agree|consent|acknowledge|policy|terms|conditions|certify/.test(labelText)) {
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
            label?.click();
            return true;
          }
        }
        return false;
      }).catch(() => false);

      if (checkboxClicked) {
        log("  [Smart Recovery] ✓ Checked missing consent checkbox");
        return true;
      }
    }

    // Check for text/email field requirements
    if (allErrors.includes("email") || allErrors.includes("required field") || allErrors.includes("please enter")) {
      log("  [Smart Recovery] Detected missing text field");

      // Try to fill any empty required text fields
      const textFieldFilled = await wt.evaluate(({ email, phone }) => {
        const textInputs = document.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"]');
        for (const input of textInputs) {
          if (!input.value || !input.value.trim()) {
            const label = input.closest("label")?.textContent?.toLowerCase() || "";

            // Match field type to data
            if (label.includes("email") && email) {
              input.value = email;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
            if ((label.includes("phone") || label.includes("tel")) && phone) {
              input.value = phone;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
            if (label.includes("name")) {
              input.value = "N/A";
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
          }
        }
        return false;
      }, { email: profile.email, phone: profile.phone }).catch(() => false);

      if (textFieldFilled) {
        log("  [Smart Recovery] ✓ Filled missing text field");
        return true;
      }
    }

    // Check for dropdown requirements
    if (allErrors.includes("dropdown") || allErrors.includes("select an option") || allErrors.includes("please select")) {
      log("  [Smart Recovery] Detected missing dropdown selection");

      const dropdownClicked = await wt.evaluate(() => {
        const selects = document.querySelectorAll('select');
        for (const select of selects) {
          if (!select.value || select.value === "") {
            const options = select.querySelectorAll('option');
            if (options.length > 1) {
              // Select first non-empty option
              for (let i = 1; i < options.length; i++) {
                if (options[i].value && options[i].value !== "") {
                  select.value = options[i].value;
                  select.dispatchEvent(new Event('change', { bubbles: true }));
                  return true;
                }
              }
            }
          }
        }
        return false;
      }).catch(() => false);

      if (dropdownClicked) {
        log("  [Smart Recovery] ✓ Selected missing dropdown option");
        return true;
      }
    }

    log("  [Smart Recovery] Could not identify fixable field from error message");
    return false;
  } catch (err) {
    log("  [Smart Recovery] Error during resolution: " + (err?.message || "unknown"));
    return false;
  }
}

async function aiGetExperienceYears(questionText){
  // No resume text: answer 0 rather than inventing a number. A blank or
  // fabricated figure both hurt - blank blocks the form, and a made-up one
  // misrepresents the applicant to the employer.
  if (!_rt) return "0";
  const raw = await aiRetry("experience years", questionText, async () => {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You are estimating the applicant's years of relevant experience for a job application.

Rules:
- Read the applicant profile and resume.
- Estimate conservatively.
- Use work history, projects, education, certifications, and skills.
- Never invent experience.
- Never exaggerate.
- Reply ONLY with a single integer.
- Do not explain your answer.`
        },
        {
          role: "user",
          content: `Applicant Profile:
${JSON.stringify(_pr, null, 2)}

Resume:
${(_rt || "").substring(0, 3000)}

Question:
${questionText}

Reply ONLY with one integer.`
        }
      ],
      // Deterministic on purpose. This is a factual extraction from the
      // resume, not a creative answer, and the API default of 1.0 made it
      // unstable: the same resume and question returned 0 five times and 5
      // once, i.e. it sometimes claimed years of experience the resume does
      // not support. Every other call in this file pins a temperature; this
      // one was missed.
      temperature: 0,
      max_tokens: 5
    });
    const num = parseInt((r.choices[0].message.content || "").trim());
    // Non-numeric is an invalid AI response - let aiRetry retry it.
    return isNaN(num) ? "" : String(num);
  }, null);
  // The AI could not answer. 0 is the only honest fallback: it keeps the
  // required field filled so the form advances, without claiming experience
  // the resume does not evidence.
  return raw || "0";
}

async function aiPickOption(question, options, previousContext = null){
  const _C = () => options.length > 1 ? 1 : 0;
  if (!_rt && !question) return _C();
  try {
    // Build rich context from candidate profile, resume, and historical answers
    const profileContext = JSON.stringify(_pr, null, 2);
    const resumeContext = (_rt || "").substring(0, 4000);
    const historicalContext = previousContext ? `\n\nPrevious similar answers on this application:\n${previousContext}` : '';

    const systemPrompt = `You are an AI assistant completing a real job application on behalf of a candidate.

CRITICAL RULES:
- Base answers ONLY on explicit information from the resume and profile
- NEVER invent jobs, skills, certifications, licenses, or degrees not in the resume
- NEVER exaggerate experience or qualifications
- If resume doesn't show evidence of a SKILL or QUALIFICATION: answer "No" or choose the safest option
- NEVER choose an option that states the candidate's race, ethnicity, gender, veteran status, disability, sexual orientation, or any personal history (foster care, criminal record, relatives, past employers' disputes) unless the Candidate Information states it. For those questions pick the decline / "do not wish to answer" option; if there is none, pick the option that does NOT claim the status.
- Statements asking the candidate to confirm the APPLICATION itself (that the information is true, that they are eligible, that they have read a policy) are affirmed: pick the affirmative option.
- Reason through the question from the candidate's actual qualifications
- Prefer truthfulness over completion
- If unsure between options: choose the most conservative
- Reply ONLY with the option number (0, 1, 2, etc.)
- Do not explain or add any other text`;

    const userPrompt = `Candidate Information:
${profileContext}

Resume Content:
${resumeContext}
${historicalContext}

${answerContext(question)}

Question: ${question}

Available Options:
${options.map((o, i) => `${i}: ${o}`).join('\n')}

Based on the candidate's profile and resume ONLY, which option number (0-${options.length - 1}) is most truthful?
Reply with ONLY the number.`;

    const _raw = await aiRetry("option pick", question, async () => {
      const r = await _ai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        temperature: 0,
        max_tokens: 50
      });
      const raw = (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content || '').trim();
      // A non-numeric reply is an invalid AI response - let aiRetry retry it.
      return (raw && !isNaN(parseInt(raw))) ? raw : "";
    });
    if (!_raw) return _C();
    const n = parseInt(_raw);
    if (isNaN(n)) { console.error('[aiPick] Non-numeric response:', _raw.slice(0, 80)); return _C(); }
    return Math.min(Math.max(0, n), options.length - 1);
  } catch (err) {
    const st = String(err && err.status || 'unknown'), cd = String(err && err.code || ''), msg = String(err && err.message || '').slice(0,300);
    console.error('[aiPick] err status:' + st + ' code:' + cd + ' msg:' + msg);
    if (st === '429') console.error('[aiPick] 429 Rate limit');
    else if (st === '401') console.error('[aiPick] 401 Auth - check OPENAI_API_KEY in .env');
    else if (st === '403') console.error('[aiPick] 403 Permission denied');
    else if (st === '404') console.error('[aiPick] 404 Model not found');
    else if (Number(st) >= 500) console.error('[aiPick] 5xx Server error');
    return _C();
  }
}

function getResumeValueForIntent(intent){
  if (!_rt) return null;
  const raw = _rt;
  const matchUrl = (re) => {
    const m = raw.match(re);
    return m ? m[0].trim() : null;
  };
  if (intent === 'linkedin') {
    return matchUrl(/https?:\/\/(?:www\.)?linkedin\.com\/[\w\-\._\/]+/i);
  }
  if (intent === 'github') {
    return matchUrl(/https?:\/\/(?:www\.)?github\.com\/[\w\-\._\/]+/i);
  }
  if (intent === 'portfolio') {
    return matchUrl(/https?:\/\/(?:www\.)?[\w\-\.\/]+portfolio[\w\-\.\/]*\.[a-z]{2,}/i) || matchUrl(/https?:\/\/(?:www\.)?behance\.net\/[\w\-\.]+/i) || matchUrl(/https?:\/\/(?:www\.)?dribbble\.com\/[\w\-\.]+/i);
  }
  if (intent === 'website') {
    const urls = raw.match(/https?:\/\/[^\s,;\)\]]+/gi) || [];
    for (const url of urls) {
      if (/linkedin\.com|github\.com|behance\.net|dribbble\.com|portfolio/i.test(url)) continue;
      return url.trim();
    }
    return null;
  }
  return null;
}

function yesNoOrNull(v){
  const s = String(v == null ? "" : v).trim().toLowerCase();
  if (s === "yes" || s === "true") return "Yes";
  if (s === "no" || s === "false") return "No";
  return null; // "decline" / blank = not stated
}

function getSmartProfileValue(pr, intent){
  if (!pr) return null;
  const raw = (value) => value == null ? '' : String(value).trim();
  switch(intent){
    case 'desiredSalary':
      return raw(pr.desiredSalary) || raw(pr.expectedSalary) || raw(pr.salary) || null;
    case 'desiredHourlyRate':
      return raw(pr.desiredHourlyRate) || raw(pr.hourlyRate) || raw(pr.expectedHourlyRate) || null;
    case 'startDate':
      // (No "2 weeks" default here: this answer is also matched against Yes/No
      // options. Text boxes and choice lists get 2 weeks from their own rules.)
      return raw(pr.startDate) || raw(pr.earliestStartDate) || raw(pr.noticePeriod) || null;
    case 'noticePeriod':
      return raw(pr.noticePeriod) || raw(pr.availability) || null;
    // These three drive Yes/No radio groups. Return a canonical "Yes"/"No" for
    // an explicit choice, and null for "decline"/blank so decideAnswer applies
    // its question-specific default. Returning the raw value used to leak
    // "decline" (and lowercase "no") into the radio picker, which matched no
    // option and left required questions blank.
    case 'driversLicense':
      return yesNoOrNull(raw(pr.driversLicense) || raw(pr.driverLicense));
    // Always Yes, for every client (operator's decision). Custom answers are
    // checked before this and can still override it for one client.
    case 'willingToRelocate':
      return "Yes";
    case 'willingToTravel':
      return yesNoOrNull(raw(pr.willingToTravel) || raw(pr.travel) || raw(pr.traveling));
    case 'linkedin':
      return raw(pr.linkedin) || raw(pr.linkedinUrl) || raw(pr.linkedin_url) || null;
    case 'github':
      return raw(pr.github) || raw(pr.githubUrl) || raw(pr.github_url) || null;
    case 'portfolio':
      return raw(pr.portfolio) || raw(pr.portfolioUrl) || raw(pr.portfolio_url) || null;
    case 'website':
      return raw(pr.website) || raw(pr.url) || raw(pr.websiteUrl) || raw(pr.website_url) || null;
    default:
      return null;
  }
}

function classifySmartIntent(q){
  if (!q) return null;
  if (/\blinkedin\b/.test(q)) return 'linkedin';
  if (/\bgithub\b/.test(q)) return 'github';
  if (/\bportfolio\b/.test(q)) return 'portfolio';
  if (/\bpersonal website\b|\bpersonal site\b|\bwebsite\b|\burl\b/.test(q)) return 'website';
  if (/\bdriver'?s license\b|\bdriving license\b|\bvalid license\b/.test(q)) return 'driversLicense';
  if (/\brelocat|\brelocation\b|\bwilling to relocate\b|\bmove for work\b/.test(q)) return 'willingToRelocate';
  if (/\bwilling to travel\b|\btravel required\b|\btravel percentage\b|\bbusiness travel\b|\btraveling\b|\btravel\b/.test(q)) return 'willingToTravel';
  if (/\bstart date\b|\bearliest start\b|\bavailable to start\b|\bavailable.*start\b|\bcan start\b/.test(q)) return 'startDate';
  if (/\bnotice period\b|\bnotice\b/.test(q)) return 'noticePeriod';
  if (/\bdesired salary\b|\bexpected salary\b|\bsalary\b|\bcompensation\b|\bexpected pay\b|\bpay\b/.test(q)) {
    if (/\bhourly\b|\brate\b|\bper hour\b/.test(q)) return 'desiredHourlyRate';
    return 'desiredSalary';
  }
  return null;
}

function getSmartIntentAnswer(q, pr){
  const intent = classifySmartIntent(q);
  if (!intent) return null;
  const profileValue = getSmartProfileValue(pr, intent);
  if (profileValue) return profileValue;
  const resumeValue = getResumeValueForIntent(intent);
  return resumeValue;
}

async function solveCaptchaIfPresent(page, log) {
  if (!captchaSolver) return false;
  try {
    const recaptchaFrame = page.locator('iframe[src*="recaptcha"]').first();
    if ((await recaptchaFrame.count()) > 0) {
      log("  [2Captcha] reCAPTCHA detected! Resolving via API...");
      const src = await recaptchaFrame.getAttribute("src").catch(() => "");
      const match = src.match(/k=([^&]+)/);
      if (match && match[1]) {
        const sitekey = match[1];
        const res = await captchaSolver.recaptcha({ googlekey: sitekey, pageurl: page.url() });
        if (res && res.data) {
          log("  [2Captcha] CAPTCHA solved! Injecting token...");
          await page.evaluate((token) => {
            const el = document.getElementById("g-recaptcha-response") || document.querySelector('[name="g-recaptcha-response"]');
            if (el) el.value = token;
            if (window.grecaptcha && window.grecaptcha.getResponse) {
              try { window.___grecaptcha_cfg.clients[0].aa.l.callback(token); } catch(e){}
            }
          }, res.data);
          await page.waitForTimeout(1000);
          return true;
        }
      }
    }
    const turnstile = page.locator('iframe[src*="challenges.cloudflare.com"]').first();
    if ((await turnstile.count()) > 0) {
      log("  [2Captcha] Cloudflare Turnstile detected! Resolving via API...");
      const src = await turnstile.getAttribute("src").catch(() => "");
      const match = src.match(/sitekey=([^&]+)/);
      if (match && match[1]) {
        const sitekey = match[1];
        const res = await captchaSolver.turnstile({ sitekey: sitekey, pageurl: page.url() });
        if (res && res.data) {
          log("  [2Captcha] Turnstile solved! Injecting token...");
          await page.evaluate((token) => {
            const el = document.querySelector('[name="cf-turnstile-response"]');
            if (el) el.value = token;
          }, res.data);
          await page.waitForTimeout(1000);
          return true;
        }
      }
    }
  } catch (err) {
    log("  [2Captcha Error]: " + err.message);
  }
  return false;
}

// The radio click ladder, in one place so the fill pass and the final
// "nothing left unanswered" sweep use the SAME proven logic.
// Each rung relaxes one constraint and every rung verifies isChecked(),
// because a click that does not register leaves the question unanswered and
// Indeed rejects Continue.
async function selectRadioOption(t, name, targetIdx, log){
  const radio = t.locator('input[type="radio"][name="' + name + '"]').nth(targetIdx);
  if ((await radio.count().catch(() => 0)) === 0) return false;
  await radio.scrollIntoViewIfNeeded().catch(() => {});
  // NOTE: no waitForElementState here - that's an ElementHandle method, not a
  // Locator method. Calling it threw a synchronous TypeError that the outer
  // catch swallowed, silently skipping the click for EVERY radio group.

  // Smartapply renders the <input> 0px tall - the LABEL is the visible,
  // clickable control. Click it first; a real click updates React state.
  const label = radio.locator("xpath=ancestor::label[1]");
  if ((await label.count().catch(() => 0)) > 0) {
    await label.first().click({ timeout: 3000 }).catch(() => {});
    await t.waitForTimeout(300);
    if (await radio.isChecked().catch(() => false)) { if (log) log("    ✓ radio selected"); return true; }
  }

  const box = await radio.boundingBox().catch(() => null);
  if (box) {
    await t.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
    await t.waitForTimeout(300);
    if (await radio.isChecked().catch(() => false)) { if (log) log("    ✓ radio selected"); return true; }
  }

  await radio.click({ force: true }).catch(() => {});
  await t.waitForTimeout(300);
  if (await radio.isChecked().catch(() => false)) { if (log) log("    ✓ radio selected"); return true; }

  // Last resort: the input's native click(). Never pre-set .checked - that
  // poisons React's change tracker, so the form state stays empty while the
  // DOM (and our verification) says checked, and Indeed then rejects Continue
  // with the question still unanswered.
  if (log) log("    ! click missed - retrying via native click()");
  await t.evaluate(({ n, idx }) => {
    const radios = document.querySelectorAll('input[type="radio"][name="' + n + '"]');
    if (radios[idx]) radios[idx].click();
  }, { n: name, idx: targetIdx }).catch(() => {});
  await t.waitForTimeout(300);
  if (await radio.isChecked().catch(() => false)) { if (log) log("    ✓ radio selected (retry)"); return true; }
  return false;
}

// Conditional fields: answering a radio, checkbox or dropdown can REVEAL new
// required fields ("Do you speak another language?" -> Yes -> language,
// fluency, years). fillForm() reads the DOM once, so anything revealed by its
// own answers is invisible to that pass and only got filled on the NEXT step,
// after Continue had already been rejected.
//
// fillForm() is idempotent - every extractor skips controls that already have a
// value (radios skip answered groups, selects skip a chosen option, texts and
// textareas skip non-empty values, checkboxes skip checked ones) - so the
// smallest correct fix is to run it again while the form keeps changing,
// instead of restructuring fillForm.
// Searchable / custom dropdowns (React Select, MUI Autocomplete, Ant Design,
// Select2, plain ARIA combobox). These render an input plus a popup listbox
// instead of a <select>, so fillForm never saw them. Detection is ARIA-first
// with library class names as a fallback, and the choice comes from the SAME
// pickOptionIndex() the native <select> path uses - no duplicated rules.
const COMBO_SEL = [
  '[role="combobox"]',
  // A button that opens a list - Indeed's newer "Select an option" control.
  '[aria-haspopup="listbox"]',
  '.react-select__control', '[class*="react-select__control"]',
  '.MuiAutocomplete-root', '.ant-select', '.select2-container'
].join(",");

// --- Multi-select controls --------------------------------------------------
// "Select all that apply" appears as a checkbox group, a native <select
// multiple>, or a chip/token control from React Select, MUI, Ant Design or
// Select2. Indeed serves the first shape - a <fieldset> whose legend id carries
// "multi-select-question-label" - and it was the single most common blocker in
// the Phase B live runs.
//
// Two shapes need different answers. A CONSENT multi-select ("I consent",
// "Add Preferred Name / Yes") is an agreement and takes the affirmative. A
// LIST multi-select ("which of these do you have experience with?") is a claim
// about the applicant, so only values their profile actually states are ticked
// - never everything on the list, and never the first option to satisfy a
// required field.

const MS_LIST_FIELDS = ["skills", "languages", "software", "industries",
                        "certifications", "licenses", "jobCategories", "workLocations"];

// Which profile list a multi-select is asking about.
// ---- Availability: which shifts and days the client can work -------------
// Employers word the same shift a dozen ways - "1st Shift (6:00am-2:30pm)",
// "Days", "Swing", "Graveyard", "Overnight" - so text is read for MEANING: a
// named time of day, a shift number, or failing both the start time printed
// on it. The Dashboard offers Morning / Afternoon / Night / Overnight / Any
// shift and the seven days.
const DAY_KEYS = {
  mon: /\bmon(day)?s?\b/, tue: /\btues?(day)?s?\b/, wed: /\bwed(nesday)?s?\b/,
  thu: /\bthu(rs?|rsday)?s?\b/, fri: /\bfri(day)?s?\b/, sat: /\bsat(urday)?s?\b/, sun: /\bsun(day)?s?\b/
};
const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri"], WEEKEND_KEYS = ["sat", "sun"];

function availabilityTerms(text){
  const t = String(text || "").toLowerCase();
  const shifts = new Set();
  if (/\b(flexible|any shift|any time|anytime|all shifts|open availability)\b/.test(t)) shifts.add("any");
  if (/\b(overnights?|graveyard|3rd|third shift)\b/.test(t)) shifts.add("overnight");
  if (/\b(nights?|evenings?|closing)\b/.test(t)) shifts.add("night");
  if (/\b(afternoons?|swing|mid ?shift|2nd|second shift)\b/.test(t)) shifts.add("afternoon");
  // Not "early": "early evenings" is an evening.
  if (/\b(mornings?|day ?shift|daytime|1st|first shift|opening)\b/.test(t) || /^\s*days?\s*$/.test(t)) shifts.add("morning");
  // No named shift: read the start time printed on it, "6:00 AM - 2:30 PM".
  if (![...shifts].some(x => x !== "any")) {
    const m = t.match(/\b(\d{1,2})(?::\d{2})?\s*([ap])\.?\s?m\b/);
    if (m) {
      let h = Number(m[1]) % 12; if (m[2] === "p") h += 12;
      shifts.add(h >= 4 && h < 12 ? "morning" : h >= 12 && h < 17 ? "afternoon" : h >= 17 && h < 21 ? "night" : "overnight");
    }
  }
  const days = new Set(Object.keys(DAY_KEYS).filter(k => DAY_KEYS[k].test(t)));
  // "Monday - Friday", "Mon-Fri", "weekdays": every day in the range.
  if (/\bmon(day)?\s*(-|–|to|through|thru)\s*fri(day)?\b/.test(t) || /\bweekdays?\b/.test(t)) WEEKDAY_KEYS.forEach(d => days.add(d));
  if (/\bweekends?\b/.test(t)) WEEKEND_KEYS.forEach(d => days.add(d));
  return { shifts, days: [...days] };
}

// What the Dashboard says this client can work, or null when nothing is ticked
// - in which case the long-standing "available unless told otherwise" default
// still applies.
function availabilityChoice(pr){
  const read = f => String((pr || {})[f] || "").split(/[,;\n|]/).map(x => x.trim()).filter(Boolean);
  const sh = read("availableShifts"), dy = read("availableDays");
  if (!sh.length && !dy.length) return null;
  const shifts = new Set(), days = new Set();
  for (const x of sh) for (const v of availabilityTerms(x).shifts) shifts.add(v);
  for (const x of dy) for (const v of availabilityTerms(x).days) days.add(v);
  return { shifts, days };
}

// Can this client work what the text describes? true / false, or null when the
// text names no shift and no day at all.
function availabilityWants(text, ch){
  const { shifts, days } = availabilityTerms(text);
  const named = [...shifts].filter(x => x !== "any");
  if (!named.length && !days.length && !shifts.has("any")) return null;
  // A "Flexible / any shift" option is ticked only when the client is flexible.
  if (shifts.has("any") && !named.length && !days.length) return ch.shifts.has("any");
  // No shift ticked on the Dashboard means the shift is not restricted.
  const anyShift = ch.shifts.has("any") || ![...ch.shifts].some(x => x !== "any");
  if (!anyShift && named.some(x => !ch.shifts.has(x))) return false;
  // Likewise no day ticked means the day is not restricted.
  if (ch.days.size && days.length && !days.some(d => ch.days.has(d))) return false;
  return true;
}

// ---- Custom answers, set by the operator per client --------------------
// One rule per line on the Dashboard: words from the question | the answer.
//     felony | No
//     drug test | Yes
//     how did you hear | Indeed
// A rule applies when EVERY word on its left appears in the question; when
// several apply, the most specific (most words) wins. Checked before every
// built-in rule: this is the operator answering for their own client, so it
// is the last word on that question.
function customAnswerFor(question, pr){
  const raw = String((pr || {}).customAnswers || "").trim();
  if (!raw || !question) return null;
  const q = " " + String(question).toLowerCase().replace(/[^a-z0-9']+/g, " ") + " ";
  let best = null, bestWords = 0;
  for (const line of raw.split(/\r?\n/)) {
    const bar = line.indexOf("|");
    if (bar < 0) continue;
    const words = line.slice(0, bar).toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
    const answer = line.slice(bar + 1).trim();
    if (!words.length || !answer) continue;
    // A word matches its plurals too: test/tests, process/processes, felony/felonies.
    const forms = w => [w, w + "s", w + "es", w.replace(/y$/, "ies")];
    if (words.every(w => forms(w).some(f => q.includes(" " + f + " "))) && words.length > bestWords) {
      best = answer; bestWords = words.length;
    }
  }
  return best;
}

// ---- "Which of the following have you worked with?" ---------------------
// A list of technologies or practices, answered from the resume and the
// Dashboard's skill lists: an option is ticked only when the resume actually
// mentions it. Every significant word in the option has to be evidenced, so
// "Data warehousing concepts" needs warehousing, not just "data".
// "What best describes your experience? (select all that apply)" too - an RBT
// form's list of experience claims, left blank in a live run.
const RESUME_LIST_Q_RE = /\b(worked with|work(ed)? on|have you used|used any|experience (with|in|using)|familiar(ity)? with|proficien\w*|exposure to|knowledge of|hands-on|describes? your (experience|background))\b/i;
const NONE_OPT_RE = /\b(none of (the|these)( above)?|not applicable|no experience)\b|^\s*none\s*$|\bn\/a\b/i;
const GENERIC_OPT_WORDS = new Set(["data", "concept", "concepts", "process", "processes", "system", "systems", "tool", "tools",
  "experience", "knowledge", "basic", "basics", "advanced", "understanding", "working", "using", "with", "and", "the", "of",
  "for", "in", "on", "a", "an", "or", "use", "general", "skills", "skill", "related", "technologies", "technology",
  "platform", "platforms", "solution", "solutions", "work", "methods", "techniques", "practices", "principles", "fundamentals"]);
// Evidence a resume can carry without the option's own words.
const OPT_SYNONYMS = {
  etl: ["extract transform load", "extract, transform", "elt"],
  warehous: ["snowflake", "redshift", "bigquery", "synapse", "data warehouse"],
  pipelin: ["airflow", "dbt", "data flow"],
  visualiz: ["tableau", "power bi", "looker", "qlik"],
  dashboard: ["tableau", "power bi", "looker"]
};
function resumeEvidences(option, pr){
  const hay = " " + [_rt, (pr || {}).skills, (pr || {}).software, (pr || {}).licenses, (pr || {}).certifications]
    .filter(Boolean).join(" ").toLowerCase().replace(/[^a-z0-9+#.]+/g, " ") + " ";
  const words = String(option || "").toLowerCase().replace(/\([^)]*\)/g, " ")
    .split(/[^a-z0-9+#.]+/).filter(w => w && !GENERIC_OPT_WORDS.has(w));
  if (!words.length) return false;
  const reEsc = x => x.replace(/[.*+?^$()|[\]{}\\#]/g, m => "\\" + m);
  return words.every(w => {
    const st = w.replace(/(ings|ing|ies|es|s|ed)$/, "");
    // The stem plus an ordinary ending - "excel" must not match "excellent".
    if (st.length >= 3 && new RegExp("\\b" + reEsc(st) + "(e|s|es|ed|er|ers|ing|ings|ies)?\\b").test(hay)) return true;
    if (hay.includes(" " + w + " ")) return true;                    // short terms: sql, etl, r, c#
    const syn = OPT_SYNONYMS[st] || OPT_SYNONYMS[w];
    return !!(syn && syn.some(x => hay.includes(x)));
  });
}

// ---- Contact details: the Dashboard first, then the resume ---------------
// A client whose Dashboard Phone / Email / LinkedIn were blank had those
// fields skipped - or answered by the AI with a refusal - although the resume
// carries every one of them. Most resumes keep LinkedIn / GitHub / portfolio as
// HYPERLINKS behind a word ("LinkedIn"), so the visible text has no URL; the
// link targets are read out of the PDF itself.
let _resumeLinks = [];

// Every hyperlink target in a PDF, including those inside compressed streams.
function extractPdfLinks(file){
  const found = new Set();
  try {
    const buf = fs.readFileSync(file);
    const scan = t => { for (const m of t.matchAll(/\/URI\s*\(([^)]{4,300})\)/g)) found.add(m[1].trim()); };
    const str = buf.toString("latin1");
    scan(str);
    let i = 0;
    while ((i = str.indexOf("stream", i)) >= 0) {
      let a = i + 6;
      if (str[a] === "\r") a++;
      if (str[a] === "\n") a++;
      const e = str.indexOf("endstream", a);
      if (e < 0) break;
      try { scan(zlib.inflateSync(buf.subarray(a, e)).toString("latin1")); } catch {}
      i = e + 9;
    }
  } catch {}
  return [...found];
}

// What a value has to look like to be used: "DSF" is not a LinkedIn link.
const URLISH_RE = /^(https?:\/\/)?(www\.)?([a-z0-9-]+\.)+[a-z]{2,}(\/\S*)?$/i;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const PHONE_RE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/;
const BIG_PLATFORMS_RE = /(linkedin|github|google|facebook|twitter|x\.com|instagram|youtube|indeed|mailto:)/i;

// What the resume alone says - for the Dashboard's "Check against resume".
export function contactFromResume(text, links){
  const saveRt = _rt, saveLinks = _resumeLinks;
  try { _rt = String(text || ""); _resumeLinks = Array.isArray(links) ? links : [];
        const c = contactDetails({}); delete c.fromDashboard; return c; }
  finally { _rt = saveRt; _resumeLinks = saveLinks; }
}
export { extractPdfLinks };

function contactDetails(pr){
  pr = pr || {};
  const rt = String(_rt || "");
  const links = (_resumeLinks || []).concat((rt.match(/https?:\/\/[^\s)]+|(?:www\.)?linkedin\.com\/[^\s)]+|github\.com\/[^\s)]+/gi) || []));
  const firstLink = re => { const l = links.find(x => re.test(x)); return l ? l.replace(/\?.*$/, "") : ""; };
  const valid = (v, re) => { v = String(v || "").trim(); return v && re.test(v) ? v : ""; };
  const digits = v => String(v || "").replace(/\D/g, "");
  const dashPhone = String(pr.phone || "").trim();
  const resumePhone = (rt.match(PHONE_RE) || [])[0] || "";
  const resumeEmail = ((rt.match(EMAIL_RE) || [])[0]) || ((links.find(x => /^mailto:/i.test(x)) || "").replace(/^mailto:/i, ""));
  const personal = links.find(x => /^https?:\/\//i.test(x) && !BIG_PLATFORMS_RE.test(x)) || "";
  const out = {
    phone:     digits(dashPhone).length >= 10 ? dashPhone : resumePhone,
    email:     valid(pr.email, EMAIL_RE) || resumeEmail,
    linkedin:  valid(pr.linkedin || pr.linkedinUrl || pr.linkedin_url || pr.linkedinProfile, /linkedin\.com\//i) || firstLink(/linkedin\.com\//i),
    github:    valid(pr.github || pr.githubUrl || pr.github_url, /github\.com\//i) || firstLink(/github\.com\//i),
    portfolio: valid(pr.portfolio || pr.portfolioUrl || pr.portfolio_url, URLISH_RE) || firstLink(/portfolio/i) || personal,
    website:   valid(pr.website || pr.url || pr.websiteUrl || pr.website_url, URLISH_RE) || personal
  };
  // Which ones came from the Dashboard - those may overwrite a pre-filled box;
  // resume values only ever fill an EMPTY one.
  out.fromDashboard = {
    phone: digits(dashPhone).length >= 10, email: !!valid(pr.email, EMAIL_RE),
    linkedin: !!valid(pr.linkedin || pr.linkedinUrl, /linkedin\.com\//i), github: !!valid(pr.github || pr.githubUrl, /github\.com\//i),
    portfolio: !!valid(pr.portfolio || pr.portfolioUrl, URLISH_RE), website: !!valid(pr.website || pr.url, URLISH_RE)
  };
  return out;
}

function multiSelectProfileList(label, pr){
  const q = String(label || "").toLowerCase();
  const read = f => String((pr || {})[f] || "").split(/[,;\n|]/).map(s => s.trim()).filter(Boolean);
  const pick = (...fields) => { for (const f of fields) { const v = read(f); if (v.length) return { field: f, values: v }; } return null; };

  if (/\blanguages?\b|\bbilingual\b|\bspeak\b/.test(q)) return pick("languages");
  if (/\bsoftware\b|\bapplications?\b|\btools?\b|\bprograms?\b|\bsystems?\b|\bplatforms?\b/.test(q)) return pick("software", "skills");
  if (/\bcertificat|\blicen[sc]e/.test(q)) return pick("certifications", "licenses");
  if (/\bindustr/.test(q)) return pick("industries");
  if (/\bjob\s*(categor|function|famil)/.test(q)) return pick("jobCategories");
  if (/\b(work\s*)?locations?\b|\bcities\b|\bregions?\b/.test(q)) return pick("workLocations");
  if (/\bskills?\b|\bexperience\s+(with|in|installing|maintaining|using)\b|\bproficien/.test(q)) return pick("skills", "software");
  return null;
}

// Does an option text name something the applicant's profile claims?
function multiSelectWants(optionText, values){
  const t = normalizeOptionText(optionText);
  if (!t) return false;
  return (values || []).some(v => {
    const n = normalizeOptionText(v);
    if (!n) return false;
    if (t === n) return true;
    // "Microsoft Excel" answers a profile entry of "Excel", and vice versa.
    if (n.length > 2 && t.includes(n)) return true;
    if (t.length > 2 && n.includes(t)) return true;
    return false;
  });
}

// Every option in a multi-select group, wherever the control keeps them.
const MS_GROUP_SEL = [
  'fieldset[data-testid]', 'fieldset[name]', '[role="group"]',
  'select[multiple]',
  '.react-select__control:has(.react-select__multi-value)', '[class*="react-select"][class*="multi" i]',
  '.MuiSelect-multiple', '[aria-multiselectable="true"]',
  '.ant-select-multiple', '.select2-selection--multiple'
].join(",");

async function fillMultiSelects(t, profile, log){
  let handled = 0;
  let groups = [];
  try {
    groups = await t.evaluate(({ SEL, SEEN }) => {
      const vis = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return (r.width > 0 || r.height > 0) && s.visibility !== "hidden" && s.display !== "none"; };
      const out = [];
      document.querySelectorAll(SEL).forEach((el, i) => {
        if (!vis(el)) return;
        const boxes = [...el.querySelectorAll('input[type="checkbox"]')].filter(vis);
        const nativeMulti = el.tagName === "SELECT" && el.multiple;
        const chips = el.querySelector('.react-select__multi-value, .ant-select-selection-item, .MuiChip-root, .select2-selection__choice');
        const roleOpts = [...el.querySelectorAll('[role="option"],[role="checkbox"]')].filter(vis);
        // A group of ONE checkbox is still a multi-select on Indeed - the
        // consent questions are exactly that shape.
        if (!nativeMulti && !boxes.length && !chips && roleOpts.length < 2) return;

        const legend = el.querySelector("legend");
        const legendId = legend ? (legend.getAttribute("id") || "") : "";
        const label = ((legend && legend.innerText) || el.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ").trim();
        const options = nativeMulti
          ? [...el.querySelectorAll("option")].map(o => ({ text: (o.textContent || "").trim(), on: o.selected }))
          : boxes.length
            ? boxes.map(b => {
                const lb = b.closest("label") || (b.id ? document.querySelector('label[for="' + CSS.escape(b.id) + '"]') : null);
                return { text: ((lb && lb.innerText) || b.value || "").replace(/\s+/g, " ").trim(), on: b.checked };
              })
            : roleOpts.map(o => ({ text: (o.innerText || o.textContent || "").replace(/\s+/g, " ").trim(),
                                   on: o.getAttribute("aria-selected") === "true" || o.getAttribute("aria-checked") === "true" }));

        el.setAttribute("data-auto-ms", String(i));
        out.push({
          key: String(i),
          label: (label || el.getAttribute("name") || "").slice(0, 200),
          legendId,
          kind: nativeMulti ? "native" : (boxes.length ? "checkboxes" : "widget"),
          required: /\*\s*required/i.test(el.innerText || "") || el.getAttribute("aria-required") === "true",
          options: options.filter(o => o.text).slice(0, 120),
          context: (el.innerText || "").replace(/\s+/g, " ").slice(0, 300)
        });
      });
      return out;
    }, { SEL: MS_GROUP_SEL, SEEN: AF_SEEN });
  } catch { return 0; }
  if (!groups.length) return 0;

  for (const g of groups) {
    const name = (g.label || g.key).slice(0, 70);
    try {
      const texts = g.options.map(o => o.text);
      if (!texts.length) continue;

      // Which options should end up ticked?
      let wanted = [];
      const consentish = AGREEMENT_Q_RE.test(g.label) || AGREEMENT_Q_RE.test(g.context) ||
                         texts.some(x => /^\s*(i\s+)?(consent|agree|accept|acknowledge|certify|attest)\b/i.test(x));
      // An agreement is decided as one BEFORE any profile list: "I certify that
      // I have read ... the information on my application" matched the
      // software list rule on the word "application" and was left blank.
      const agreement = consentish && !SELF_ID_Q_RE.test(g.label);
      const list = agreement ? null : multiSelectProfileList(g.label, profile);

      if (list) {
        wanted = texts.filter(x => multiSelectWants(x, list.values));
      } else if (agreement) {
        // An agreement: take the affirmative option(s), never a refusal.
        wanted = texts.filter(x => /^\s*(i\s+)?(consent|agree|accept|acknowledge|certify|attest|confirm|understand|have read|yes)\b/i.test(x) &&
                                   !/\b(do not|don'?t|decline|disagree|refuse)\b/i.test(x));
        if (!wanted.length && texts.length === 1) wanted = [texts[0]];   // single "Yes" tick
      }

      // "How did you hear about our job opening?" as a CHECKBOX group. The
      // dropdown form of this question already answers the job board; the
      // checkbox form had no rule and was left blank, which blocked Continue in
      // a real run. Tick the job board - never a referral, which would claim a
      // person sent the applicant.
      if (!wanted.length && /\b(hear about|heard about|how did you (find|learn|hear)|where did you (see|find|hear))\b/i.test(g.label)) {
        const board = texts.filter(x => /\b(indeed|simply ?hired)\b/i.test(x));
        const generic = texts.filter(x => /\b(job (board|site|search|posting)|online|internet|website)\b/i.test(x) &&
                                          !/\b(referr\w*|employee|friend|family|recruiter)\b/i.test(x));
        const pick = board.find(x => /indeed/i.test(x)) || board[0] || generic[0];
        if (pick) wanted = [pick];
      }

      // Shifts / days / hours the applicant can work, when the Dashboard does
      // not list them. Availability is the applicant's own choice and they are
      // applying, so - exactly as the yes/no availability questions already
      // answer - every real shift is ticked unless the Dashboard says "No".
      // Left blank in a real run, which blocked Continue. An option meaning
      // "none" is never ticked.
      // avail\w* - forms misspell it ("When are you availiable to work?").
      if (!wanted.length && /\b(shifts?|days?|hours|schedule|avail\w*|weekends?|weekdays?)\b/i.test(g.label)) {
        const ch = availabilityChoice(profile);
        // Options the shift/day rule cannot read at all ("AM", "PM", "Swing",
        // "Grave", "1st") are not evidence against the client: tick them all
        // rather than leave a required question blank.
        const readable = texts.some(x => { const t = availabilityTerms(x); return t.shifts.size > 0 || t.days.length > 0; });
        const notNone = x => !/\b(none|not available|unavailable|no preference|other)\b|\bn\/a\b/i.test(x);
        if (ch && readable) {
          // Exactly what the Dashboard ticks for this client.
          wanted = texts.filter(x => availabilityWants(x, ch) === true);
        } else if (String((profile && profile.availabilityAllDays) || "").toLowerCase() !== "no") {
          wanted = texts.filter(notNone);
        }
      }

      // "Please indicate the type of employment you are seeking": full-time
      // and part-time (temporary / seasonal only when nothing else is offered).
      if (!wanted.length && /\b(type of (employment|position|job|work)|employment type|job type|position type|full[- ]?time or part[- ]?time)\b/i.test(g.label)) {
        wanted = texts.filter(x => /\b(full|part)[- ]?time\b/i.test(x));
        if (!wanted.length) wanted = texts.filter(x => /\b(temporary|seasonal|per diem|prn|contract)\b/i.test(x));
      }

      // "Which of the following have you worked with? Select all that apply."
      // Ticked from the resume. Left blank in a real run, which blocked
      // Continue. When the resume supports none of them, "None of the above"
      // is the truthful answer - better than an invented skill or a blank.
      if (!wanted.length && RESUME_LIST_Q_RE.test(g.label)) {
        const noneOpt = texts.find(x => NONE_OPT_RE.test(x));
        wanted = texts.filter(x => !NONE_OPT_RE.test(x) && !/^\s*other\b/i.test(x) && resumeEvidences(x, profile));
        if (!wanted.length && noneOpt) wanted = [noneOpt];
      }

      if (!wanted.length) {
        if (g.required) {
          log("  ! multi-select has no answer in the profile - leaving it blank: " + name);
          logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
            'Required multi-select had nothing matching the applicant profile - left blank rather than guessed', name);
        }
        continue;
      }

      // Tick only what is missing, so a second pass cannot double-toggle a
      // checkbox back off.
      const already = new Set(g.options.filter(o => o.on).map(o => normalizeOptionText(o.text)));
      const todo = wanted.filter(w => !already.has(normalizeOptionText(w)));
      if (!todo.length) continue;

      const result = await t.evaluate(({ k, want, kind }) => {
        const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const norm = s => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
        const el = document.querySelector('[data-auto-ms="' + k + '"]');
        if (!el) return { ok: 0 };
        let ok = 0;
        if (kind === "native") {
          for (const o of el.querySelectorAll("option"))
            if (want.some(w => norm(w) === norm(o.textContent))) { o.selected = true; ok++; }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok };
        }
        const boxes = [...el.querySelectorAll('input[type="checkbox"]')].filter(vis);
        for (const b of boxes) {
          const lb = b.closest("label") || (b.id ? document.querySelector('label[for="' + CSS.escape(b.id) + '"]') : null);
          const txt = norm((lb && lb.innerText) || b.value || "");
          if (!want.some(w => norm(w) === txt)) continue;
          if (b.checked) { ok++; continue; }                     // never toggle off
          (lb || b).click();
          if (b.checked) ok++;
        }
        if (ok) return { ok };
        // role-based options (chip/token widgets)
        for (const o of [...el.querySelectorAll('[role="option"],[role="checkbox"]')].filter(vis)) {
          const txt = norm(o.innerText || o.textContent);
          if (!want.some(w => norm(w) === txt)) continue;
          if (o.getAttribute("aria-selected") === "true" || o.getAttribute("aria-checked") === "true") { ok++; continue; }
          for (const ev of ["mouseover", "mousedown", "mouseup", "click"])
            o.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }));
          ok++;
        }
        return { ok };
      }, { k: g.key, want: todo, kind: g.kind }).catch(() => ({ ok: 0 }));

      await t.waitForTimeout(250);

      // Verify: every wanted value must be selected, and nothing extra ticked
      // by us. Reads the live control rather than trusting the clicks.
      const now = await t.evaluate(({ k, kind }) => {
        const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const el = document.querySelector('[data-auto-ms="' + k + '"]');
        if (!el) return [];
        if (kind === "native") return [...el.querySelectorAll("option")].filter(o => o.selected).map(o => (o.textContent || "").trim());
        const on = [];
        for (const b of [...el.querySelectorAll('input[type="checkbox"]')].filter(vis)) {
          if (!b.checked) continue;
          const lb = b.closest("label") || (b.id ? document.querySelector('label[for="' + CSS.escape(b.id) + '"]') : null);
          on.push(((lb && lb.innerText) || b.value || "").replace(/\s+/g, " ").trim());
        }
        for (const o of [...el.querySelectorAll('[role="option"],[role="checkbox"]')].filter(vis))
          if (o.getAttribute("aria-selected") === "true" || o.getAttribute("aria-checked") === "true")
            on.push((o.innerText || o.textContent || "").replace(/\s+/g, " ").trim());
        return on;
      }, { k: g.key, kind: g.kind }).catch(() => []);

      const onSet = new Set(now.map(normalizeOptionText));
      const missing = wanted.filter(w => !onSet.has(normalizeOptionText(w)));
      if (!missing.length) {
        handled++;
        log("  ? " + name);
        log("    = " + wanted.join(", ").slice(0, 90) + (list ? "   (from profile." + list.field + ")" : ""));
      } else {
        log("  ! multi-select would not keep " + JSON.stringify(missing.slice(0, 3)) + ": " + name);
        logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
          'Multi-select did not retain the selected values', name);
      }
    } catch (e) {
      log("  ! multi-select error (" + name.slice(0, 40) + "): " + ((e && e.message) || "").slice(0, 60));
    }
  }
  return handled;
}

// --- Work history entries ----------------------------------------------------
// "Harris County | Financial Analyst III | 04/2024-03/2025", one per line.
// Lines without a "|" (test junk such as "FDS") are ignored.
function historyEntries(pr){
  return String((pr && pr.employmentHistory) || "").split(/\n/).map(l => l.trim()).filter(l => l.includes("|")).map(l => {
    const [company, title, dates] = l.split("|").map(x => (x || "").trim());
    const [start, end] = String(dates || "").split(/\s*(?:-|–|—|to)\s*/i);
    return { company: company || "", title: title || "", start: (start || "").trim(), end: (end || "").trim() };
  });
}
// Which history block a box is in: how many boxes of the same kind come before
// it on the page (the 1st "Company Name" -> the 1st entry, and so on).
async function historyIndex(t, ref, kindSrc){
  try {
    return await t.evaluate(({ ref, kindSrc, REF }) => {
      const re = new RegExp(kindSrc, "i");
      const labelOf = el => {
        const id = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        return ((id && id.textContent) || el.getAttribute("aria-label") || (el.closest("label") || {}).textContent || el.getAttribute("placeholder") || "").trim();
      };
      const all = [...document.querySelectorAll('input:not([type=hidden]), textarea')].filter(el => re.test(labelOf(el)));
      const me = document.querySelector('[' + REF + '="' + ref + '"]');
      return Math.max(0, all.indexOf(me));
    }, { ref, kindSrc, REF: AF_REF });
  } catch { return 0; }
}
// Is a date box part of a work-history block (a company / job-title box next to it)?
async function inHistoryBlock(t, ref){
  try {
    return await t.evaluate(({ ref, REF }) => {
      const me = document.querySelector('[' + REF + '="' + ref + '"]');
      for (let n = me && me.parentElement, h = 0; n && h < 6; n = n.parentElement, h++) {
        if (/\b(company|employer|organi[sz]ation)\b[^\n]{0,20}\bname\b|\bjob title\b|\bposition title\b/i.test(n.innerText || "")) return true;
      }
      return false;
    }, { ref, REF: AF_REF });
  } catch { return false; }
}
// A label that is nothing but a web address ("https://www.avenue5.com/privacy-policy").
const ACK_BOX_RE = /^(https?:\/\/|www\.)\S+$/i;
const HIST_COMPANY_RE = /^\s*(company|employer|organi[sz]ation|business)(\s+name)?\s*\*?\s*$/i;
const HIST_TITLE_RE = /^\s*(job\s+title|title|position|position\s+title|role)\s*\*?\s*$/i;
const HIST_START_RE = /^\s*(start\s+date|from|date\s+started|start)\s*\*?\s*$/i;
const HIST_END_RE = /^\s*(end\s+date|to|date\s+ended|end)\s*\*?\s*$/i;
// "04/2024" -> MM/DD/YYYY for a date box (the 1st of the month).
function historyDateText(v, ph){
  const m = String(v || "").match(/(\d{1,2})\s*\/\s*(\d{4})/) || String(v || "").match(/(\d{4})/);
  if (!m) return "";
  const mm = m[2] ? String(m[1]).padStart(2, "0") : "01", yyyy = m[2] || m[1];
  return /mm\s*\/\s*yyyy/i.test(ph || "") ? mm + "/" + yyyy : mm + "/01/" + yyyy;
}

// Month / Year dropdowns of a work-history entry: the n-th "Month" dropdown on
// the page. A "From"/"Start" or "To"/"End" heading around it decides the side;
// without one they come in pairs (From, To) per entry.
const HIST_MONTH_RE = /^\s*(start\s+|end\s+|from\s+|to\s+)?month\s*\*?\s*$/i;
const HIST_YEAR_RE = /^\s*(start\s+|end\s+|from\s+|to\s+)?year\s*\*?\s*$/i;
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
function historySelectTarget(label, n, side, opts, pr){
  const H = historyEntries(pr);
  if (!H.length) return -1;
  const isMonth = HIST_MONTH_RE.test(label);
  const lside = /^\s*(start|from)\b/i.test(label) ? "start" : /^\s*(end|to)\b/i.test(label) ? "end" : side;
  const entry = H[Math.min(H.length - 1, Math.floor(n / 2))];
  const which = lside || (n % 2 === 0 ? "start" : "end");
  const raw = which === "start" ? entry.start : entry.end;
  if (!raw || /present|current|now/i.test(raw)) return -1;
  const m = String(raw).match(/(\d{1,2})\s*\/\s*(\d{4})/) || String(raw).match(/(\d{4})/);
  if (!m) return -1;
  const mm = m[2] ? parseInt(m[1], 10) : 0, yyyy = m[2] || m[1];
  const T = opts.map(o => String(o || "").trim().toLowerCase());
  if (isMonth) {
    if (!mm) return -1;
    const name = MONTHS[mm - 1];
    let k = T.findIndex(t => t === name || t === name.slice(0, 3) || t.startsWith(name.slice(0, 3) + "."));
    if (k < 0) k = T.findIndex(t => /^\d{1,2}$/.test(t) && parseInt(t, 10) === mm);
    return k;
  }
  return T.findIndex(t => t === String(yyyy));
}

// --- Repeatable "Add another" sections --------------------------------------
// Employment history, education, certifications, references and the like are
// entered one block at a time behind an "Add another" button. The engine adds
// only as many blocks as the profile has ENTRIES for: clicking the button
// speculatively leaves empty required sub-forms that block the application.
//
// Each entry is one line in a Dashboard textarea, fields separated by | :
//   Gulf Distribution | Forklift Operator | 2015-2020
// The existing fill pass populates whatever a new block reveals, so this only
// has to create the blocks and let the reveal machinery do the rest.

const ADD_MORE_RE = /^\s*(\+\s*)?(add|add another|add more|add additional|add new)\b[^.?]{0,30}$/i;

// Which profile list feeds a repeatable section.
function repeatSectionList(label, pr){
  const q = String(label || "").toLowerCase();
  const read = f => String((pr || {})[f] || "").split(/\n/).map(s => s.trim()).filter(Boolean);
  const pick = (...fields) => { for (const f of fields) { const v = read(f); if (v.length) return { field: f, entries: v }; } return null; };
  if (/\bemployment\b|\bwork\s+history\b|\bexperience\b|\bemployer\b|\bposition\b/.test(q)) return pick("employmentHistory");
  if (/\beducation\b|\bschool\b|\bdegree\b|\buniversit/.test(q)) return pick("educationHistory");
  if (/\bcertificat/.test(q)) return pick("certifications");
  if (/\blicen[sc]e/.test(q)) return pick("licenses");
  if (/\breference/.test(q)) return pick("references");
  return null;
}

async function fillRepeatingSections(t, profile, log){
  let added = 0;
  try {
    const buttons = await t.evaluate(RE => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const re = new RegExp(RE, "i");
      const out = [];
      document.querySelectorAll('button,[role="button"],a').forEach((b, i) => {
        if (!vis(b) || b.disabled) return;
        const txt = (b.innerText || b.value || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
        if (!re.test(txt)) return;
        // What is this adding? Take the nearest heading or legend above it.
        let ctx = "";
        for (let n = b.parentElement, hops = 0; n && hops < 6; n = n.parentElement, hops++) {
          const h = n.querySelector("legend,h1,h2,h3,h4,label");
          if (h && (h.innerText || "").trim()) { ctx = h.innerText.replace(/\s+/g, " ").trim(); break; }
        }
        b.setAttribute("data-auto-add", String(i));
        out.push({ key: String(i), text: txt.slice(0, 60), context: (ctx + " " + txt).slice(0, 160) });
      });
      return out;
    }, ADD_MORE_RE.source).catch(() => []);
    if (!buttons.length) return 0;

    for (const b of buttons) {
      const list = repeatSectionList(b.context, profile);
      if (!list) continue;                       // nothing in the profile to add
      // One block already exists, so add entries beyond the first.
      const extra = Math.max(0, Math.min(list.entries.length - 1, 5));
      if (!extra) continue;
      log("  [Repeat] " + b.text + ": profile." + list.field + " has " + list.entries.length +
          " entr(y|ies) - adding " + extra + " more section(s)");
      for (let i = 0; i < extra; i++) {
        const el = t.locator('[data-auto-add="' + b.key + '"]').first();
        if ((await el.count().catch(() => 0)) === 0) break;
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ timeout: 3000 }).catch(() => {});
        // Let the new block render; the dynamic-form loop fills it.
        await waitForQuiet(t, 250, 2500);
        added++;
      }
    }
  } catch {}
  return added;
}

// --- File uploads -----------------------------------------------------------
// Beyond the resume: cover letters, certifications, licences, portfolios and
// generic supporting documents. Each upload control is matched to a file the
// applicant's profile actually provides, a control that already holds a file is
// left alone, and the upload is confirmed before moving on.

function uploadPathFor(label, profile){
  const q = String(label || "").toLowerCase();
  const pr = profile || {};
  const pick = (...fields) => { for (const f of fields) { const v = String(pr[f] || "").trim(); if (v) return { path: v, field: f }; } return null; };
  if (/\bcover\s*letter\b/.test(q)) return pick("coverLetterPath", "coverLetter");
  if (/\bportfolio\b|\bwork\s*samples?\b/.test(q)) return pick("portfolioPath");
  if (/\bcertificat/.test(q)) return pick("certificationPath", "certificationsPath");
  if (/\blicen[sc]e\b/.test(q)) return pick("licensePath");
  if (/\btranscript/.test(q)) return pick("transcriptPath");
  if (/\bresume\b|\bcv\b/.test(q)) return _rp ? { path: _rp, field: "resume" } : null;
  // A generic "supporting document" slot: the resume is the safe answer.
  if (/\bsupporting\b|\badditional\s+document|\battach/.test(q)) return _rp ? { path: _rp, field: "resume" } : null;
  return null;
}

async function fillFileUploads(t, profile, log){
  let done = 0;
  let slots = [];
  try {
    slots = await t.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        // File inputs are routinely hidden behind a styled button, so an
        // invisible input is normal here - only a hidden CONTAINER disqualifies.
        return s.display !== "none" || !!el.closest("label,[class*='upload' i],[class*='file' i]"); };
      const out = [];
      document.querySelectorAll('input[type="file"]').forEach((el, i) => {
        if (!vis(el)) return;
        if (el.files && el.files.length) return;              // already has a file
        const lb = el.closest("label") || (el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null);
        let ctx = "";
        for (let n = el.parentElement, hops = 0; n && hops < 5; n = n.parentElement, hops++) {
          const txt = (n.textContent || "").replace(/\s+/g, " ").trim();
          if (txt.length > 3 && txt.length < 300) { ctx = txt; break; }
        }
        el.setAttribute("data-auto-file", String(i));
        out.push({ key: String(i),
                   label: (((lb && lb.innerText) || "") + " " + (el.getAttribute("aria-label") || "") + " " +
                           (el.getAttribute("name") || "") + " " + ctx).replace(/\s+/g, " ").trim().slice(0, 200) });
      });
      return out;
    });
  } catch { return 0; }
  if (!slots.length) return 0;

  const usedPaths = new Set();
  for (const s of slots) {
    const name = (s.label || "upload").slice(0, 60);
    try {
      const want = uploadPathFor(s.label, profile);
      if (!want) continue;
      if (!fs.existsSync(want.path)) {
        log("  ! " + want.field + " file is not on disk - skipping upload: " + path.basename(want.path));
        continue;
      }
      // Never send the same document into two slots on one form.
      const slotKey = want.path + "|" + name;
      if (usedPaths.has(slotKey)) continue;
      usedPaths.add(slotKey);

      const el = t.locator('[data-auto-file="' + s.key + '"]').first();
      if ((await el.count().catch(() => 0)) === 0) continue;
      await el.setInputFiles(want.path).catch(() => {});
      await t.waitForTimeout(600);

      // Confirm the browser actually took it.
      const got = await el.evaluate(e => (e.files && e.files.length) ? e.files[0].name : "").catch(() => "");
      if (got) {
        done++;
        log("  + Uploaded " + want.field + ": " + got.slice(0, 40) + "  -> " + name.slice(0, 40));
      } else {
        log("  ! upload did not take: " + name);
        logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
          'File upload control did not accept the file', name);
      }
    } catch (e) {
      log("  ! upload error (" + name.slice(0, 40) + "): " + ((e && e.message) || "").slice(0, 60));
    }
  }
  return done;
}

// --- Dates and calendars ----------------------------------------------------
// Every date the engine enters comes from the applicant's Dashboard profile.
// The one exception is a SIGNATURE date - "date signed", "today's date" - which
// is a property of the act of applying, not of the applicant, and is the only
// date legitimately generated here.
//
// Before this, any field whose label mentioned a date was filled with TODAY:
// a graduation date, a licence expiry and an availability date all became the
// day the application ran.

// Concepts the engine DERIVES from another Dashboard field, and which are
// therefore deliberately not separate inputs. Two boxes for the same fact
// invite contradictory data - a date of birth and an age that disagree - and
// the derived value is always computed from the authoritative one.
// The synchronization audit reads this, so the exclusion is declared in code
// rather than argued in a comment.
const PROFILE_DERIVED = {
  age: "dateOfBirth",
  applicantAge: "dateOfBirth",
  birthYear: "dateOfBirth",
  yearOfBirth: "dateOfBirth"
};

// Accepts what a person actually types into a Dashboard box - 2026-09-01,
// 09/01/2026, Sep 1 2026, "immediately" - and returns a Date, or null.
function parseProfileDate(v){
  const s = String(v == null ? "" : v).trim();
  if (!s) return null;
  if (/^(asap|immediate|immediately|now|anytime|any time|flexible)$/i.test(s)) return new Date();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);            // ISO
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);      // US
  if (m) return new Date(+m[3], +m[1] - 1, +m[2]);
  m = s.match(/^(\d{1,2})[\/\-](\d{4})$/);                     // MM/YYYY
  if (m) return new Date(+m[2], +m[1] - 1, 1);
  m = s.match(/^(\d{4})$/);                                    // YYYY
  if (m) return new Date(+m[1], 0, 1);
  const d = new Date(s);                                       // "Sep 1 2026"
  return isNaN(d.getTime()) ? null : d;
}

function formatDate(d, style){
  if (!d || isNaN(d.getTime())) return "";
  const y = d.getFullYear(), mo = String(d.getMonth() + 1).padStart(2, "0"), da = String(d.getDate()).padStart(2, "0");
  switch (style) {
    case "iso":   return y + "-" + mo + "-" + da;
    case "us":    return mo + "/" + da + "/" + y;
    case "dmy":   return da + "/" + mo + "/" + y;
    case "long":  return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    case "month": return mo + "/" + y;
    case "year":  return String(y);
    default:      return mo + "/" + da + "/" + y;
  }
}

// Which profile field a date control is asking for. Order matters: the more
// specific intents are tested first, because "graduation date" also contains
// "date" and "expiration date" also contains "date".
function dateIntentFor(label){
  const q = String(label || "").toLowerCase();
  if (/\b(date of birth|birth\s*date|birthday|dob)\b/.test(q)) return "dateOfBirth";
  if (/\bgraduat/.test(q)) return "graduationDate";
  if (/\b(licen[sc]e)\b[^.?]{0,24}\b(expir|renew)/.test(q) || /\bexpir\w*[^.?]{0,20}\blicen[sc]e\b/.test(q)) return "licenseExpiration";
  if (/\bcertificat\w*\b[^.?]{0,24}\b(expir|renew)/.test(q) || /\bexpir\w*[^.?]{0,20}\bcertificat/.test(q)) return "certificationExpiration";
  if (/\b(available|availability)\b/.test(q)) return "dateAvailable";
  if (/\b(start|begin|commence)\b/.test(q)) return "earliestStartDate";
  // A signature/today date is about the application, not the applicant.
  if (/\b(today|current date|date signed|signature date|date of (application|signature)|sign(ed)? on)\b/.test(q)) return "__TODAY__";
  if (/\bdate\b|\bmm\s*\/\s*dd\b/.test(q)) return "__GENERIC__";
  return null;
}

// The date this control should carry, or null when the profile does not say.
// Never invents an applicant date: an unknown graduation date stays empty and
// is reported, rather than being filled with today.
function resolveDateForField(label, profile){
  // A box labelled only "Date" (or "Today's date") is the date the form is
  // filled in - the one beside a signature, as on the CC-305 disability form.
  // Checked before any intent: "Date *" was read as a profile date and left blank.
  if (/^\s*(date|todays?\s*date|today'?s\s*date|dated|date\s*signed)\s*[:*]?\s*(\*\s*)?(required)?\s*$/i.test(String(label || "").trim()))
    return { date: new Date(), source: "today (form date)" };
  const intent = dateIntentFor(label);
  if (!intent) return null;
  const pr = profile || {};
  if (intent === "__TODAY__") return { date: new Date(), source: "today (signature date)" };

  const CHAIN = {
    dateOfBirth: ["dateOfBirth", "dob", "birthDate", "birthdate"],
    graduationDate: ["graduationDate", "graduation"],
    licenseExpiration: ["licenseExpiration", "licenceExpiration", "licenseExpiry"],
    certificationExpiration: ["certificationExpiration", "certExpiration", "certificationExpiry"],
    dateAvailable: ["dateAvailable", "availableDate", "earliestStartDate", "startDate", "availability"],
    earliestStartDate: ["earliestStartDate", "startDate", "dateAvailable", "availableDate", "availability"]
  };

  if (intent === "__GENERIC__") {
    // An unlabelled date box: the start date is the only sensible applicant
    // date to offer, and only if the profile actually carries one.
    for (const f of CHAIN.earliestStartDate) {
      const d = parseProfileDate(pr[f]);
      if (d) return { date: d, source: f };
    }
    // A box labelled only "Date" - the one beside a signature line - is the
    // date of the application, not a fact about the applicant. Leaving it
    // blank blocks the form. This applies ONLY to a bare label: a graduation
    // date or an expiry with nothing in the profile still stays empty.
    const bare = /^\s*(date|date\s*\*|todays?\s*date|dated)\s*[:*]?\s*$/i.test(String(label || "").trim());
    if (bare) return { date: new Date(), source: "today (signature date)" };
    return null;
  }

  for (const f of (CHAIN[intent] || [intent])) {
    const d = parseProfileDate(pr[f]);
    if (d) return { date: d, source: f };
  }
  // A start / available date with none on the Dashboard: 2 weeks from today.
  if (intent === "dateAvailable" || (intent === "earliestStartDate" && START_Q_RE.test(String(label || ""))))
    return { date: twoWeeksDate(), source: "2 weeks from today" };
  return { date: null, source: null, intent };     // asked for, but not in the profile
}

// Date pickers that are not a plain input: React DatePicker, MUI, Ant Design,
// Flatpickr and hand-rolled calendar popups. All of them accept keyboard entry
// into their text input, so that is tried first - it is what a person does and
// it avoids navigating a calendar month by month. Clicking a day cell is the
// fallback for pickers that are readonly or ignore typing.
const DP_ROOT_SEL = [
  '.react-datepicker__input-container', '.react-datepicker-wrapper',
  '.MuiFormControl-root:has(.MuiInputAdornment-root)', '[class*="MuiDatePicker"]', '[class*="MuiDateField"]',
  '.ant-picker', '.flatpickr-wrapper',
  'input.flatpickr-input', 'input[data-toggle="datepicker"]', 'input[class*="datepicker" i]'
].join(",");

const DP_CAL_SEL = [
  '.react-datepicker', '.MuiPickersPopper-root', '.MuiCalendarPicker-root', '.MuiDateCalendar-root',
  '.ant-picker-dropdown', '.flatpickr-calendar', '[role="dialog"][class*="picker" i]',
  '[class*="calendar" i][class*="open" i]'
].join(",");

const DP_DAY_SEL = [
  '.react-datepicker__day:not(.react-datepicker__day--outside-month)',
  '.MuiPickersDay-root', '.ant-picker-cell-inner',
  '.flatpickr-day:not(.prevMonthDay):not(.nextMonthDay)',
  '[role="gridcell"]:not([aria-disabled="true"])', 'td[data-day]'
].join(",");

async function fillDatePickers(t, profile, log){
  let handled = 0;
  let boxes = [];
  try {
    boxes = await t.evaluate(({ ROOT, SEEN }) => {
      const vis = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return (r.width > 0 || r.height > 0) && s.visibility !== "hidden" && s.display !== "none"; };
      // A format mask is not a label. "MM/DD/YYYY" and "Select date" say
      // nothing about WHICH date is being asked for, and preferring the
      // placeholder over the real label made a licence expiry, a certification
      // expiry and a date of birth all resolve to the generic start date.
      const isMask = s => !s || /^\s*(mm|dd|yyyy|yy)[\s\/.-]*(mm|dd|yyyy|yy)?[\s\/.-]*(mm|dd|yyyy|yy)?\s*$/i.test(s) ||
                           /^\s*(select|choose|pick)\b/i.test(s) || /^\s*date\s*$/i.test(s);
      const labelOf = el => {
        const al = el.getAttribute("aria-label"); if (al && !isMask(al)) return al;
        const lab = el.closest("label"); if (lab && !isMask(lab.textContent.trim())) return lab.textContent.trim();
        if (el.id) { const f = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (f && !isMask(f.textContent.trim())) return f.textContent.trim(); }
        const innerAria = el.querySelector("input[aria-label]");
        if (innerAria && !isMask(innerAria.getAttribute("aria-label"))) return innerAria.getAttribute("aria-label");
        let n = el, hops = 0;
        while (n && hops++ < 5) {
          let prev = n.previousElementSibling;
          while (prev) {
            const txt = (prev.textContent || "").trim();
            if (txt && txt.length < 80 && !prev.querySelector("input,select,textarea")) return txt;
            prev = prev.previousElementSibling;
          }
          n = n.parentElement;
        }
        // Last resort only: a placeholder that actually names something.
        const inner = el.querySelector("input[placeholder]");
        const ph = inner ? inner.getAttribute("placeholder") : "";
        return isMask(ph) ? "" : (ph || "");
      };
      const out = [];
      document.querySelectorAll(ROOT).forEach((el, i) => {
        if (!vis(el)) return;
        const inp = el.tagName === "INPUT" ? el : el.querySelector("input");
        if (inp && inp.value && inp.value.trim()) return;       // already answered
        el.setAttribute("data-auto-dp", String(i));
        out.push({ key: String(i), label: (labelOf(el) || (inp && inp.getAttribute("placeholder")) || "").slice(0, 140) });
      });
      return out;
    }, { ROOT: DP_ROOT_SEL, SEEN: AF_SEEN });
  } catch { return 0; }
  if (!boxes.length) return 0;

  for (const box of boxes) {
    const name = (box.label || "date").slice(0, 70);
    try {
      const got = resolveDateForField(box.label, profile);
      if (!got) continue;                       // not a date we know how to source
      if (!got.date) {
        log("  ! " + (got.intent || "date") + " is not set in the profile - leaving this picker blank: " + name);
        logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
          'Date picker has no value in the applicant profile (' + (got.intent || "date") + ')', name);
        continue;
      }

      const root = t.locator('[data-auto-dp="' + box.key + '"]').first();
      const input = (await root.evaluate(e => e.tagName === "INPUT").catch(() => false))
        ? root : root.locator("input").first();
      if ((await input.count().catch(() => 0)) === 0) continue;

      const ph = (await input.getAttribute("placeholder").catch(() => "")) || "";
      const type = (await input.getAttribute("type").catch(() => "")) || "";
      const style = type === "date" ? "iso"
        : /dd\s*[\/.-]\s*mm/i.test(ph) ? "dmy"
        : /yyyy\s*-\s*mm/i.test(ph) ? "iso"
        : /^mm\s*\/\s*yyyy$/i.test(ph.trim()) ? "month"
        : "us";
      const want = formatDate(got.date, style);

      // 1. Keyboard entry - what a person does, and every one of these
      //    libraries accepts it.
      await input.scrollIntoViewIfNeeded().catch(() => {});
      await input.click({ timeout: 3000 }).catch(() => {});
      await input.fill("").catch(() => {});
      await input.type(want, { delay: 25 }).catch(() => {});
      await t.keyboard.press("Enter").catch(() => {});
      await t.waitForTimeout(250);
      let have = (await input.inputValue().catch(() => "")) || "";

      // 2. Calendar fallback: open it and click the day cell.
      if (!have.trim()) {
        await input.click({ timeout: 2000 }).catch(() => {});
        await t.waitForTimeout(350);
        const clicked = await t.evaluate(({ CAL, DAY, y, m, d }) => {
          const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const cal = [...document.querySelectorAll(CAL)].filter(vis).pop();
          if (!cal) return false;
          const want = String(d);
          const cells = [...cal.querySelectorAll(DAY)].filter(vis);
          // Prefer a cell that states its full date, then a plain day number.
          const byLabel = cells.find(c => {
            const a = (c.getAttribute("aria-label") || "") + " " + (c.getAttribute("title") || "");
            return a && new RegExp("\\b" + d + "\\b").test(a) && new RegExp("\\b" + y + "\\b").test(a);
          });
          const byText = cells.find(c => (c.innerText || c.textContent || "").trim() === want);
          const target = byLabel || byText;
          if (!target) return false;
          target.scrollIntoView({ block: "center" });
          for (const ev of ["mouseover", "mousedown", "mouseup", "click"])
            target.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }));
          return true;
        }, { CAL: DP_CAL_SEL, DAY: DP_DAY_SEL,
             y: got.date.getFullYear(), m: got.date.getMonth() + 1, d: got.date.getDate() }).catch(() => false);
        if (clicked) { await t.waitForTimeout(300); have = (await input.inputValue().catch(() => "")) || ""; }
      }

      await t.keyboard.press("Escape").catch(() => {});

      // 3. Verify: the control must actually hold the date we meant.
      const okDay = have && String(got.date.getDate()) && new RegExp("\\b" + got.date.getFullYear() + "\\b").test(have);
      if (have.trim() && (have.trim() === want || okDay)) {
        handled++;
        log("  ? " + name);
        log("    = " + have.trim() + (got.source ? "   (from profile." + got.source + ")" : ""));
      } else {
        log("  ! date picker would not accept a value: " + name + (have ? " (shows " + JSON.stringify(have) + ")" : ""));
        logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
          'Date picker did not take the profile date', name);
      }
    } catch (e) {
      log("  ! date picker error (" + name.slice(0, 40) + "): " + ((e && e.message) || "").slice(0, 60));
    }
  }
  return handled;
}

// --- Searchable dropdowns ---------------------------------------------------
// React Select, MUI Autocomplete, Ant Design, Select2 and plain ARIA comboboxes
// all render an input plus a popup listbox instead of a <select>. Three things
// make them harder than they look:
//   * the popup is often PORTALLED to <body>, so it is not inside the control
//   * the list is often VIRTUALIZED, so the option you want is not in the DOM
//     until you scroll or type
//   * the list is often ASYNC, so it arrives after a request you cannot time
// The engine therefore types, waits for the list to settle, scrolls when the
// option is absent, and verifies the control afterwards. It never selects by
// list position: an unmatched list is left alone rather than answered wrongly.

const DD_OPTION_SEL = [
  '[role="option"]', '.react-select__option', '[class*="react-select__option"]',
  '.ant-select-item-option', '.MuiAutocomplete-option', '.select2-results__option',
  'li[role="option"]', '[data-option-index]'
].join(",");

const DD_LISTBOX_SEL = [
  '[role="listbox"]', '.react-select__menu-list', '[class*="react-select__menu-list"]',
  '.ant-select-dropdown .rc-virtual-list-holder', '.ant-select-dropdown',
  '.MuiAutocomplete-listbox', '.select2-results__options', '.MuiAutocomplete-popper'
].join(",");

// Country and state synonyms, so "United States" is found on a list that calls
// it "USA", "U.S.A." or "United States of America", and Texas on one that only
// carries "TX". Matching is by MEANING, never by position in the list.
// "us" belongs to the ISO tier, not here - keeping it as a synonym made a bare
// ISO code score the same as a spelled-out synonym and flattened the priority
// order the brief specifies.
const COUNTRY_SYNONYMS = {
  "united states": ["united states", "united states of america", "usa", "u.s.a.", "u.s.", "america"]
};

function normalizeOptionText(s){
  return String(s || "")
    .replace(/\s+/g, " ")
    .replace(/[‘’]/g, "'")
    .trim().toLowerCase();
}

// What the applicant's profile says this dropdown should contain, expressed as
// a search query plus ranked matchers. Returns null when the engine has no
// business answering the control.
function desiredDropdownValue(label, profile){
  const lt = String(label || "").toLowerCase();
  const pr = profile || {};
  const mk = (query, exact, syn, iso) => ({ query, exact: exact || [], syn: syn || [], iso: iso || [] });

  // Phone country code: name only, never a shared dialling code.
  if (isCountryCodeLabel(lt)) {
    const want = preferredPhoneCountry(pr);
    if (want.dial === "1") return mk("United States", ["united states"], COUNTRY_SYNONYMS["united states"], ["us"]);
    return mk(want.label || "", [normalizeOptionText(want.label)], [], []);
  }

  // "How did you hear about this job?" - handled by its own ranked list, and
  // never a referral.
  if (JOB_SOURCE_Q_RE.test(lt)) return mk("Indeed", ["indeed"], ["indeed.com"], []);

  if (/\bcountry\b/.test(lt)) {
    const raw = String(pr.country || "").trim();
    if (raw && !/^(us|usa|united states)$/i.test(raw)) return mk(raw, [normalizeOptionText(raw)], [], []);
    return mk("United States", ["united states"], COUNTRY_SYNONYMS["united states"], ["us"]);
  }

  // A combined location box ("City, state", "Location", "City and state") is
  // asking WHERE the applicant is, not which state. Seen live: the label
  // matched the state rule, the engine searched "Texas", and picked
  // "Texas City, TX" - a different city in the right state.
  if (/\bcity\b|\blocation\b|\bcity,?\s*(and\s*)?state\b/.test(lt)) {
    const loc = String(pr.location || "").trim();
    if (!loc) return null;
    const city = loc.split(",")[0].trim();
    const abbr = (loc.split(",")[1] || "").trim().toUpperCase();
    const full = US_STATES[abbr] || "";
    const exact = [normalizeOptionText(loc)];
    if (city && abbr) exact.push(normalizeOptionText(city + ", " + abbr));
    if (city && full) exact.push(normalizeOptionText(city + ", " + full));
    return { query: loc, exact, syn: city ? [normalizeOptionText(city)] : [], iso: [] };
  }

  // "State" as in the applicant's state - not "United States", "Department of
  // State" or "Secretary of State" inside a longer question (a citizenship
  // question was searched for "Texas").
  if (/\b(state|province|region)\b/.test(lt.replace(/united states( of america)?|(department|secretary|dept\.?) of state|state of the art|statement/g, " "))) {
    const abbr = ((pr.location || "").split(",")[1] || pr.state || "").trim().toUpperCase();
    const full = US_STATES[abbr] || "";
    if (full) return mk(full, [normalizeOptionText(full)], [], [abbr.toLowerCase()]);
    if (abbr) return mk(abbr, [abbr.toLowerCase()], [], []);
    return null;
  }

  if (/\beducation\b|\bdegree\b|\bhighest\b/.test(lt)) {
    const rank = applicantEducationRank(pr, _rt);
    const byRank = { 0: "High school", 1: "High school", 2: "Associate", 3: "Bachelor", 4: "Master", 5: "Doctorate" };
    const wantTxt = byRank[rank == null ? 1 : rank];
    return mk(wantTxt, [normalizeOptionText(wantTxt)], [], []);
  }

  if (/\b(experience|years)\b/.test(lt)) return mk("year", [], [], []);
  if (/\bnotice\b/.test(lt) || START_Q_RE.test(lt)) return mk("2 weeks", ["2 weeks", "two weeks"], ["14 days", "within 2 weeks"], []);
  return null;
}

// How well one option text answers the desired value. Higher is better; -1
// means it does not answer it at all. The order IS the priority the brief
// requires: exact, then synonym, then ISO code, then a safe prefix match.
function scoreDropdownOption(text, want){
  const t = normalizeOptionText(text);
  if (!t) return -1;
  if (/^(select|choose|please select|-{2,}|none|n\/a)$/i.test(t)) return -1;

  for (const e of want.exact) if (t === e) return 100;                    // exact
  for (const e of want.exact) if (t.replace(/\s*\(.*\)\s*$/, "") === e) return 95;  // "United States (+1)"
  for (const s of want.syn)   if (t === s) return 80;                     // synonym
  for (const s of want.syn)   if (t.replace(/\s*\(.*\)\s*$/, "") === s) return 78;
  for (const i of want.iso)   if (t === i) return 60;                     // ISO code
  for (const i of want.iso)   if (new RegExp("^" + i + "\\b").test(t)) return 55;
  for (const e of want.exact) if (e && t.startsWith(e)) return 40;        // safe prefix
  for (const s of want.syn)   if (s && t.startsWith(s)) return 30;
  const q = normalizeOptionText(want.query);
  if (q && t.startsWith(q)) return 20;
  if (q && q.length > 3 && t.includes(q)) return 10;
  return -1;
}

// Best option from a list of texts, or -1. Deliberately has no "otherwise take
// the first one" branch.
function pickDropdownOption(texts, want){
  let best = -1, bestScore = 0;
  (texts || []).forEach((txt, i) => {
    const s = scoreDropdownOption(txt, want);
    if (s > bestScore) { bestScore = s; best = i; }
  });
  return best;
}

// Reads every currently rendered option, wherever the popup lives. Prefers the
// listbox this control owns (aria-controls / aria-owns) so a page with two open
// popups cannot cross-contaminate.
async function readDropdownOptions(t, key){
  try {
    return await t.evaluate(({ k, OPT, LIST }) => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const root = document.querySelector('[data-auto-combo="' + k + '"]');
      let scope = null;
      if (root) {
        const owns = root.getAttribute("aria-controls") || root.getAttribute("aria-owns") ||
                     (root.querySelector("[aria-controls]") || {}).getAttribute?.("aria-controls");
        if (owns) scope = document.getElementById(owns);
        if (!scope) scope = root.querySelector(LIST);
      }
      // Portalled popups are not inside the control, so fall back to the
      // visible listbox anywhere in the document.
      if (!scope) scope = [...document.querySelectorAll(LIST)].filter(vis).pop() || document;
      // Remember which popup this control is using. Verification needs to ask
      // whether THIS control's popup closed; a document-wide check is answered
      // by any other widget that happens to be open.
      if (scope && scope.setAttribute) {
        document.querySelectorAll('[data-auto-combo-pop="' + k + '"]').forEach(e => e.removeAttribute("data-auto-combo-pop"));
        scope.setAttribute("data-auto-combo-pop", k);
      }
      const seen = new Set(), out = [];
      // Indeed's pop-up option panel (role=dialog) holds plain buttons or
      // labels, not role=option - read its leaf choices instead.
      let items = [...scope.querySelectorAll(OPT)];
      if (!items.length && scope !== document) {
        const ALT = '[role="radio"], [role="menuitemradio"], [role="menuitem"], [role="checkbox"], button, li, label';
        items = [...scope.querySelectorAll(ALT)].filter(e => !e.querySelector(ALT) &&
          !/^(close|cancel|done|apply|back|clear)$/i.test((e.innerText || "").trim()));
      }
      for (const o of items) {
        if (!vis(o)) continue;
        if (o.getAttribute("aria-disabled") === "true" || o.classList.contains("select2-results__option--disabled")) continue;
        const txt = (o.innerText || o.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || seen.has(txt)) continue;
        seen.add(txt); out.push(txt);
      }
      return out;
    }, { k: key, OPT: DD_OPTION_SEL, LIST: DD_LISTBOX_SEL });
  } catch { return []; }
}

// Waits for the option list to stop changing. Covers async dropdowns, whose
// results arrive after a request we cannot time, without a fixed sleep: it
// returns as soon as two consecutive reads agree and at least one option is
// present, and gives up at maxMs so a list that never loads cannot stall.
async function waitForOptionsSettle(t, key, maxMs){
  const deadline = Date.now() + (maxMs || 4000);
  let prev = null, stable = 0;
  for (;;) {
    const now = await readDropdownOptions(t, key);
    const sig = now.length + "|" + now.slice(0, 8).join("~");
    if (sig === prev && now.length) { if (++stable >= 2) return now; }
    else stable = 0;
    prev = sig;
    if (Date.now() >= deadline) return now;
    try { await t.waitForTimeout(120); } catch { return now; }
  }
}

// Virtualized lists only render what is on screen, so an option can be absent
// from the DOM entirely. Scrolls the popup in steps, reading as it goes, and
// stops as soon as the wanted option appears or the list stops moving.
async function scrollDropdownFor(t, key, want, maxSteps){
  // A country list is ~200 rows and a virtualized viewport shows ~12, so the
  // budget has to cover the whole list: twelve steps reached row 88 of 200 and
  // stopped short of the United States. Exits as soon as the option appears, or
  // after three steps that reveal nothing new, so a short list stays cheap.
  const steps = maxSteps || 60;
  let all = await readDropdownOptions(t, key);
  if (pickDropdownOption(all, want) >= 0) return all;
  let barren = 0;

  for (let i = 0; i < steps; i++) {
    const moved = await t.evaluate(({ k, LIST }) => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const root = document.querySelector('[data-auto-combo="' + k + '"]');
      let box = null;
      const owns = root && (root.getAttribute("aria-controls") || root.getAttribute("aria-owns"));
      if (owns) box = document.getElementById(owns);
      if (!box) box = [...document.querySelectorAll(LIST)].filter(vis).pop();
      if (!box) return false;
      // The scroller may be the listbox or an inner viewport (rc-virtual-list).
      let sc = box;
      if (sc.scrollHeight <= sc.clientHeight) {
        sc = [...box.querySelectorAll("*")].find(e => e.scrollHeight > e.clientHeight + 4) || box;
      }
      const before = sc.scrollTop;
      sc.scrollTop = before + Math.max(120, sc.clientHeight);
      return sc.scrollTop !== before;
    }, { k: key, LIST: DD_LISTBOX_SEL }).catch(() => false);

    try { await t.waitForTimeout(120); } catch {}
    const now = await readDropdownOptions(t, key);
    let fresh = 0;
    for (const x of now) if (!all.includes(x)) { all.push(x); fresh++; }
    if (pickDropdownOption(now, want) >= 0) return now;
    if (!moved) break;
    barren = fresh ? 0 : barren + 1;
    if (barren >= 3) break;          // bottom reached, or nothing more to load
  }
  return all;
}

// Clicks the option by TEXT, in the popup this control owns. Mouse first,
// because keyboard-only selection silently picks the highlighted row on several
// of these libraries.
async function clickDropdownOption(t, key, text){
  return await t.evaluate(({ k, OPT, LIST, want }) => {
    const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const root = document.querySelector('[data-auto-combo="' + k + '"]');
    let scope = null;
    const owns = root && (root.getAttribute("aria-controls") || root.getAttribute("aria-owns"));
    if (owns) scope = document.getElementById(owns);
    if (!scope && root) scope = root.querySelector(LIST);
    if (!scope) scope = [...document.querySelectorAll(LIST)].filter(vis).pop() || document;
    const norm = s => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    let list = [...scope.querySelectorAll(OPT)].filter(vis);
    if (!list.length && scope !== document) {
      const ALT = '[role="radio"], [role="menuitemradio"], [role="menuitem"], [role="checkbox"], button, li, label';
      list = [...scope.querySelectorAll(ALT)].filter(e => vis(e) && !e.querySelector(ALT));
    }
    const target = list.find(o => norm(o.innerText || o.textContent) === norm(want));
    if (!target) return false;
    target.scrollIntoView({ block: "center" });
    // Some libraries commit on mousedown rather than click.
    for (const type of ["mouseover", "mousedown", "mouseup", "click"]) {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    }
    return true;
  }, { k: key, OPT: DD_OPTION_SEL, LIST: DD_LISTBOX_SEL, want: text }).catch(() => false);
}

// What the control now displays. Used to verify, so "it looked like it worked"
// is never good enough.
// What the control has actually COMMITTED.
//
// The search input cannot be trusted for this: we typed the wanted value into
// it ourselves, so reading it back reports success for a click that never
// landed - a widget that shows options and silently refuses to commit looked
// like a win. A committed selection either fills a dedicated display element or
// closes the popup, so an input's value only counts once the popup is gone.
async function readDropdownValue(t, key){
  try {
    return await t.evaluate(({ k, LIST }) => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const el = document.querySelector('[data-auto-combo="' + k + '"]');
      if (!el) return "";

      // A dedicated display element is unambiguous - it only ever holds a
      // committed selection.
      const single = el.querySelector(".ant-select-selection-item, .react-select__single-value, [class*='singleValue'], .select2-selection__rendered");
      const sTxt = single ? (single.innerText || single.textContent || "").replace(/\s+/g, " ").trim() : "";
      if (sTxt) return sTxt;
      const dv = (el.getAttribute("data-value") || "").trim();
      if (dv) return dv;

      // Otherwise the value lives in an input - which is also where we typed.
      // Only believe it once this control's popup has closed.
      // Whether the popup is RENDERED is fact; aria-expanded is advisory and
      // plenty of widgets forget to reset it, which would make every correct
      // selection read as a failure. So when this control's popup can be
      // identified, its visibility alone decides.
      // The widget's own statement that a value is committed.
      const chosen = el.querySelector('[aria-selected="true"], .react-select__option--is-selected, .ant-select-item-option-selected');
      if (chosen) {
        const c = (chosen.innerText || chosen.textContent || "").replace(/\s+/g, " ").trim();
        if (c) return c;
      }

      // Otherwise: has THIS control's popup closed? aria-expanded is not used
      // for this - widgets routinely set it on open and never reset it, which
      // makes every correct selection read as a failure. Only the popup we
      // actually read options from counts, and when none can be identified the
      // input's value is the best evidence available.
      const owns = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
      const pop = document.querySelector('[data-auto-combo-pop="' + k + '"]') ||
                  (owns ? document.getElementById(owns) : null);
      if (pop && vis(pop)) return "";

      if (el.tagName === "INPUT") return (el.value || "").trim();
      const inp = el.querySelector("input:not([type=hidden])");
      if (inp && inp.value && inp.value.trim()) return inp.value.trim();
      return (el.innerText || "").replace(/\s+/g, " ").trim();
    }, { k: key, LIST: DD_LISTBOX_SEL });
  } catch { return ""; }
}

async function fillComboboxes(t, profile, log){
  let handled = 0;
  let boxes = [];
  try {
    boxes = await t.evaluate((sel) => {
      const vis = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return (r.width > 0 || r.height > 0) && s.visibility !== "hidden" && s.display !== "none"; };
      const labelOf = el => {
        const id = el.getAttribute("aria-labelledby");
        if (id) { const n = id.split(/\s+/).map(x => (document.getElementById(x) || {}).textContent || "").join(" ").trim(); if (n) return n; }
        const al = el.getAttribute("aria-label"); if (al) return al;
        const lab = el.closest("label"); if (lab) return lab.textContent.trim();
        const inner = el.querySelector("input[aria-label]");
        if (inner) return inner.getAttribute("aria-label");
        // Walk from the element ITSELF, not its parent: starting at the parent
        // skips the adjacent <span>Label</span> and grabs the whole previous
        // block instead, which produced labels like "Country Select an option
        // Canada United States" and defeated every label rule.
        let n = el, hops = 0;
        while (n && hops++ < 5) {
          let prev = n.previousElementSibling;
          while (prev) {
            const txt = (prev.textContent || "").trim();
            // A label is short and holds no controls of its own.
            if (txt && txt.length < 80 && !prev.querySelector("input,select,textarea,[role=option]")) return txt;
            prev = prev.previousElementSibling;
          }
          n = n.parentElement;
        }
        return "";
      };
      const already = el => {
        const txt = (el.innerText || "").trim();
        // react-select/ant show the chosen value as text inside the control
        if (txt && !/^\s*(select|choose|please select)/i.test(txt)) return true;
        const inp = el.querySelector("input");
        return !!(inp && inp.value && inp.value.trim());
      };
      const out = [];
      document.querySelectorAll(sel).forEach((el, i) => {
        if (!vis(el)) return;
        if (el.closest("select")) return;                 // native handled elsewhere
        if (already(el)) return;                          // already answered
        el.setAttribute("data-auto-combo", String(i));
        // The "*" sits at the END of a long question, so it is looked for in
        // the whole label, not the shortened one.
        const full = labelOf(el);
        const lab = full.slice(0, 120);
        out.push({ key: String(i), label: lab,
                   required: el.getAttribute("aria-required") === "true" || el.hasAttribute("required") || /\*/.test(full) });
      });
      return out;
    }, COMBO_SEL);
  } catch { return 0; }
  if (!boxes.length) return 0;

  for (const box of boxes) {
    const root = t.locator('[data-auto-combo="' + box.key + '"]').first();
    const name = (box.label || box.key).slice(0, 70);
    try {
      // 1. What should this control contain? Profile first; if the engine has
      //    no view, leave the control alone rather than picking something.
      let want = desiredDropdownValue(box.label, profile || {});
      // No fixed rule (Citizenship Status, Race/Ethnicity, ...): a REQUIRED
      // control is opened, its list read and decided below. These used to be
      // skipped without a word, and a required one blocked Continue.
      // Work-history Company / Job title search boxes (Indeed's resume editor):
      // typed from Employment History - they accept any text, and their
      // suggestion list is often empty.
      if (!want && (HIST_COMPANY_RE.test(box.label) || HIST_TITLE_RE.test(box.label))) {
        const isCo = HIST_COMPANY_RE.test(box.label);
        const same = boxes.filter(b => (isCo ? HIST_COMPANY_RE : HIST_TITLE_RE).test(b.label));
        const e = historyEntries(profile)[Math.max(0, same.indexOf(box))];
        const v = e && (isCo ? e.company : e.title);
        if (v) {
          const inp = (await root.evaluate(el => el.tagName === "INPUT").catch(() => false)) ? root : root.locator("input").first();
          await inp.click({ timeout: 3000 }).catch(() => {});
          await inp.fill(v).catch(() => {});
          await t.waitForTimeout(500);
          await t.keyboard.press("Escape").catch(() => {});
          log("  + " + (isCo ? "Company" : "Job title") + " (work history): " + v);
          handled++;
          continue;
        }
      }
      const fromList = !want;
      if (fromList && !box.required) continue;

      // 2. Open it.
      await root.scrollIntoViewIfNeeded().catch(() => {});
      await root.click({ timeout: 4000 }).catch(() => {});
      await waitForOptionsSettle(t, box.key, 2500);

      if (fromList) {
        const list = await readDropdownOptions(t, box.key);
        const k = list.length ? await chooseFromList(box.label, list, profile || {}) : -1;
        if (k < 0 || !list[k]) {
          await t.keyboard.press("Escape").catch(() => {});
          log("  ! left blank - no truthful option" + (list.length ? "" : " (no options showed)") + ": " + name);
          continue;
        }
        want = { query: list[k], exact: [normalizeOptionText(list[k])], syn: [], iso: [] };
      }

      // 3. Find the search input. It is often NOT inside the control - Ant
      //    Design and several others put it in the portalled popup.
      const typer = await t.evaluate(({ k, LIST }) => {
        const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const root = document.querySelector('[data-auto-combo="' + k + '"]');
        const cand = [];
        if (root) cand.push(...root.querySelectorAll('input:not([type=hidden]):not([readonly])'));
        const owns = root && (root.getAttribute("aria-controls") || root.getAttribute("aria-owns"));
        const pop = owns ? document.getElementById(owns) : [...document.querySelectorAll(LIST)].filter(vis).pop();
        if (pop) cand.push(...pop.querySelectorAll('input:not([type=hidden]):not([readonly])'));
        // Any combobox input the page just focused counts too.
        if (document.activeElement && document.activeElement.tagName === "INPUT") cand.push(document.activeElement);
        const el = cand.find(e => vis(e) || e === document.activeElement);
        if (!el) return null;
        // Tag with THIS control's key. A shared marker left behind by an
        // earlier control makes every later one type into the first input on
        // the page - which is how the State box ended up holding a country.
        document.querySelectorAll('[data-auto-combo-input]').forEach(e => e.removeAttribute('data-auto-combo-input'));
        el.setAttribute("data-auto-combo-input", k);
        return true;
      }, { k: box.key, LIST: DD_LISTBOX_SEL }).catch(() => null);

      // 4. Type the value we want, so async lists fetch it and long lists filter.
      let opts = [];
      if (typer) {
        const input = t.locator('[data-auto-combo-input="' + box.key + '"]').first();
        await input.fill("").catch(() => {});
        await input.type(String(want.query).slice(0, 30), { delay: 25 }).catch(() => {});
        // 5. Wait for the filtered/async results rather than sleeping.
        opts = await waitForOptionsSettle(t, box.key, 4500);
      } else {
        opts = await readDropdownOptions(t, box.key);
      }

      // 6. Still not there? Scroll - a virtualized list only renders what is
      //    on screen.
      // No step cap here: scrollDropdownFor's own default has to cover a full
      // country list, and it exits early once the option appears or the list
      // stops yielding anything new.
      if (pickDropdownOption(opts, want) < 0) opts = await scrollDropdownFor(t, box.key, want);

      if (!opts.length) {
        await t.keyboard.press("Escape").catch(() => {});
        log("  ! searchable dropdown showed no options: " + name);
        continue;
      }

      // 7. Select - exact, then synonym, then ISO, then a safe prefix. Never by
      //    position: an unmatched list is left alone.
      let idx = pickDropdownOption(opts, want);
      // A list of US states under a "Country" label is the State box.
      if (idx < 0 && looksLikeStateList(opts)) {
        const sw = desiredDropdownValue("state", profile || {});
        if (sw) { want = sw; idx = pickDropdownOption(opts, want); }
      }
      if (idx < 0) {
        await t.keyboard.press("Escape").catch(() => {});
        log("  ! no option matched " + JSON.stringify(want.query) + " in " + name +
            " (" + opts.length + " option(s), e.g. " + opts.slice(0, 3).join(" / ").slice(0, 70) + ")");
        logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
          'Searchable dropdown had no option matching the profile value - left unset rather than guessed', name);
        continue;
      }
      const chosen = opts[idx];

      let ok = false;
      if (await clickDropdownOption(t, box.key, chosen)) {
        await waitForOptionsSettle(t, box.key, 800);
        ok = scoreDropdownOption(await readDropdownValue(t, box.key), want) >= 0;
      }
      // Keyboard is the fallback, not the primary route.
      if (!ok) {
        await t.keyboard.press("Enter").catch(() => {});
        try { await t.waitForTimeout(300); } catch {}
        ok = scoreDropdownOption(await readDropdownValue(t, box.key), want) >= 0;
      }

      // 8. Verify before moving on.
      if (ok) {
        handled++;
        log("  ? " + name);
        log("    = " + chosen.slice(0, 60));
      } else {
        const shown = await readDropdownValue(t, box.key);
        await t.keyboard.press("Escape").catch(() => {});
        log("  ! searchable dropdown would not accept a value: " + name +
            (shown ? " (shows " + JSON.stringify(shown.slice(0, 40)) + ")" : ""));
        logValidationFailure(log, (profile && profile.company) || '', 'Form fill',
          'Searchable dropdown did not take the selected value', name);
      }
    } catch (e) {
      log("  ! searchable dropdown error (" + name.slice(0, 40) + "): " + ((e && e.message) || "").slice(0, 60));
    }
  }
  return handled;
}

// --- Dynamic (conditional) forms --------------------------------------------
// Answering one question routinely REVEALS others: work authorization -> visa
// fields, "speak another language?" -> language + fluency, veteran / disability
// / security clearance -> follow-up questions. fillForm() reads the DOM once,
// so controls created by its OWN answers are invisible to that pass.
//
// The pieces below let the fill loop notice a reveal and then handle ONLY the
// new controls, driven by real DOM mutations instead of a fixed sleep:
//   AF_SEEN                stamped on every control a pass has already handled
//   installControlWatcher  MutationObserver that timestamps control changes
//   waitForQuiet           returns the moment those changes stop
//   waitForControlChange   waits for a reveal that has not started yet
//   countUnseenControls    how many visible controls the last pass never saw
const AF_SEEN = "data-af-seen";
const AF_REF = "data-af-ref";
const MAX_DYNAMIC_PASSES = 5;
// How long to keep watching for a reveal that has not started yet. Only spent
// on a page that actually has a radio / checkbox / select to trigger one, and
// only when the pass found nothing new - so a form with no conditional logic
// pays it once, and a form with one pays nothing.
const REVEAL_BUDGET_MS = 2000;

// What counts as "a control appeared" for the watcher. Wider than the native
// set the collector fills, because a React-Select / MUI popup rendering is also
// a sign the form is still building itself and we should keep waiting.
const AF_WATCH_SEL = 'input,select,textarea,[contenteditable="true"],[role="radio"],[role="combobox"],[role="listbox"]';

// Only mutations that can add or reveal a control reset the clock. Spinners,
// animations and text updates must not, or the settle wait would be held open
// by unrelated page activity and we would be back to guessing at a duration.
async function installControlWatcher(t){
  try {
    await t.evaluate((SEL) => {
      try { if (window.__afWatch && window.__afWatch.obs) window.__afWatch.obs.disconnect(); } catch {}
      const isCtl = n => !!(n && n.nodeType === 1 && ((n.matches && n.matches(SEL)) || (n.querySelector && n.querySelector(SEL))));
      const st = { last: performance.now(), hits: 0, obs: null };
      st.obs = new MutationObserver(list => {
        for (const m of list) {
          let relevant = false;
          if (m.type === "childList") {
            for (const n of m.addedNodes) if (isCtl(n)) { relevant = true; break; }
            if (!relevant) for (const n of m.removedNodes) if (isCtl(n)) { relevant = true; break; }
          } else if (isCtl(m.target)) relevant = true;
          if (relevant) { st.last = performance.now(); st.hits++; return; }
        }
      });
      st.obs.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["style", "class", "hidden", "disabled", "aria-hidden", "aria-expanded"]
      });
      window.__afWatch = st;
    }, AF_WATCH_SEL);
  } catch {}
}

// How many control-affecting mutations the watcher has recorded so far.
async function controlHits(t){
  try { return await t.evaluate(() => (window.__afWatch ? window.__afWatch.hits : -1)); } catch { return -1; }
}

// Returns once control-affecting mutations have stopped for quietMs - i.e. a
// reveal that is already under way has finished rendering. When nothing is
// changing it returns on the first poll, so an idle page pays almost nothing.
async function waitForQuiet(t, quietMs, maxWaitMs){
  const quiet = quietMs || 250;
  try {
    await t.waitForFunction(q => {
      const w = window.__afWatch;
      if (!w) return true;
      return performance.now() - w.last >= q;
    }, quiet, { timeout: maxWaitMs || 3000, polling: 50 });
  } catch {}
}

// Waits for the NEXT control-affecting mutation after `sinceHits`. This is the
// late-reveal case: the answer has been given, the page has not reacted yet
// (SmartApply fetches some follow-up questions), and the DOM is momentarily
// quiet - so "quiet" alone would wrongly conclude nothing is coming. Resolves
// true the instant the mutation lands, false if the budget expires.
async function waitForControlChange(t, sinceHits, maxWaitMs){
  try {
    await t.waitForFunction(h => {
      const w = window.__afWatch;
      return !!w && w.hits > h;
    }, sinceHits, { timeout: maxWaitMs || 2000, polling: 50 });
    return true;
  } catch { return false; }
}

// The identity a control keeps across a re-render. SmartApply re-mounts its
// React nodes between passes, which throws away any attribute we stamped on
// them - so a control we had already handled came back looking brand new and
// the loop burned every pass on it. Tracking identity as well as the attribute
// makes "already handled" survive the re-mount.
// The identity of a control, as computed inside the page. Playwright cannot
// pass a closure into evaluate(), and injecting it as source to eval() would
// break on any page with a strict Content-Security-Policy - taking the whole
// collector down with it. So this exact function is written out literally in
// the two evaluates that need it (countUnseenControls and fillForm's
// collector). KEEP THE TWO COPIES IDENTICAL.
//
//   const keyOf = el => {
//     const nm = (el.getAttribute("name") || "").trim();
//     const lab = ((el.getAttribute("aria-label") || "").trim()
//       || (el.labels && el.labels[0] ? el.labels[0].textContent : "").trim()
//       || (el.getAttribute("placeholder") || "").trim()).replace(/\s+/g, " ");
//     const opt = (el.type === "radio" || el.type === "checkbox") ? (el.value || "") : "";
//     const base = [el.tagName, el.type || "", nm, lab, opt].join("|").slice(0, 200);
//     return (nm || lab) ? base : base + "|#" + (el.id || "");
//   };
//
// It deliberately excludes id whenever anything stabler exists: SmartApply's
// ids come from React's useId and are regenerated on every render, so an
// id-based identity changed as often as the node did.

// Visible native controls that no pass has handled == what a reveal added.
// Restricted to the native set the collector actually stamps, so a control the
// engine never claims to own cannot keep the loop running forever. Also reports
// whether the page holds any control that COULD trigger a reveal, so a pure
// text page never spends the late-reveal budget.
async function countUnseenControls(t, seenKeys){
  try {
    return await t.evaluate(({ SEEN, keys }) => {
      const keyOf = el => {                      // keep identical to fillForm's copy
        const nm = (el.getAttribute("name") || "").trim();
        const lab = ((el.getAttribute("aria-label") || "").trim()
          || (el.labels && el.labels[0] ? el.labels[0].textContent : "").trim()
          || (el.getAttribute("placeholder") || "").trim()).replace(/\s+/g, " ");
        const opt = (el.type === "radio" || el.type === "checkbox") ? (el.value || "") : "";
        const base = [el.tagName, el.type || "", nm, lab, opt].join("|").slice(0, 200);
        return (nm || lab) ? base : base + "|#" + (el.id || "");
      };
      const seen = new Set(keys || []);
      const hiddenBlock = el => {
        for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
          const s = getComputedStyle(n);
          if (s.display === "none" || s.visibility === "hidden") return true;
          if (n.hasAttribute("hidden")) return true;
        }
        return false;
      };
      let unseen = 0, triggers = 0;
      for (const el of document.querySelectorAll("input,select,textarea")) {
        if (el.type === "hidden" || el.disabled) continue;
        if (hiddenBlock(el)) continue;
        if (el.type === "radio" || el.type === "checkbox" || el.tagName === "SELECT") triggers++;
        if (el.hasAttribute(SEEN) || seen.has(keyOf(el))) continue;
        unseen++;
      }
      return { unseen, triggers };
    }, { SEEN: AF_SEEN, keys: [...(seenKeys || [])] });
  } catch { return { unseen: 0, triggers: 0 }; }
}

async function formFingerprint(t){
  return t.evaluate(() => {
    const vis = el => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return (r.width > 0 || r.height > 0) && s.visibility !== "hidden" && s.display !== "none";
    };
    let total = 0, unfilled = 0;
    for (const el of document.querySelectorAll("input,select,textarea")) {
      if (el.type === "hidden" || el.disabled || !vis(el)) continue;
      total++;
      if (el.type === "radio" || el.type === "checkbox") { if (!el.checked) unfilled++; }
      else if (!String(el.value || "").trim()) unfilled++;
    }
    return total + ":" + unfilled;
  }).catch(() => "?");
}

// fill visible controls -> answer radios -> wait for the DOM mutation ->
// collect newly visible controls -> fill ONLY those -> repeat -> Continue.
//
// Pass 1 fills everything visible. Every later pass runs with onlyNew, so it
// touches only controls the reveal added - identity fields are not cleared and
// retyped over and over, and each control is handled exactly once. The loop
// ends as soon as a pass reveals nothing, and can never run more than
// MAX_DYNAMIC_PASSES times.
async function fillFormWithRescan(t, clientName, profile, log, maxPasses){
  const cap = Math.max(1, Math.min(maxPasses || MAX_DYNAMIC_PASSES, MAX_DYNAMIC_PASSES));
  noteFormPage(t);
  const seenKeys = new Set();
  let ok = true;
  for (let pass = 1; pass <= cap; pass++) {
    await installControlWatcher(t);
    const handledBefore = seenKeys.size;

    if (!(await fillForm(t, clientName, profile, log, { onlyNew: pass > 1, seenKeys }))) ok = false;
    await fillComboboxes(t, profile, log).catch(() => 0);   // React Select / MUI / Ant / Select2 / ARIA
    await fillDatePickers(t, profile, log).catch(() => 0);  // React DatePicker / MUI / Ant / Flatpickr / popups
    await fillMultiSelects(t, profile, log).catch(() => 0); // checkbox groups / native multiple / chip+token widgets
    await fillFileUploads(t, profile, log).catch(() => 0);  // cover letter / certifications / portfolio / supporting docs
    // Adding a section reveals new fields, so this runs INSIDE the loop and the
    // next pass fills what it created.
    await fillRepeatingSections(t, profile, log).catch(() => 0);
    // A radio the safety net answers here can itself reveal fields, so it has
    // to run INSIDE the loop - not only once after it, as it used to.
    await ensureRadiosAnswered(t, profile, log).catch(() => true);

    // Let whatever our answers started finish rendering, then look for fields
    // we have not handled. If there are none, the reveal may still be in
    // flight, so wait for the mutation itself - never for a fixed duration.
    await waitForQuiet(t, 250, 3000);
    let { unseen, triggers } = await countUnseenControls(t, seenKeys);
    if (!unseen && triggers) {
      if (await waitForControlChange(t, await controlHits(t), REVEAL_BUDGET_MS)) {
        await waitForQuiet(t, 250, 3000);
        ({ unseen } = await countUnseenControls(t, seenKeys));
      }
    }

    if (!unseen) {
      if (pass > 1) log("  [Dynamic] nothing further revealed - form complete after " + pass + " passes");
      break;
    }
    // No-progress guard, measured as controls actually handled rather than as
    // a count of what is left. A page that keeps revealing genuinely new fields
    // keeps growing the seen-set and keeps going; a page whose controls we
    // cannot handle (or that re-mounts them under a new identity) does not, and
    // retrying it would just burn the remaining passes.
    if (seenKeys.size <= handledBefore) {
      log("  [Dynamic] " + unseen + " field(s) the engine cannot handle - not retrying them");
      break;
    }
    if (pass === cap) {
      log("  [Dynamic] pass limit (" + cap + ") reached with " + unseen + " newly revealed field(s) left");
      break;
    }
    log("  [Dynamic] " + unseen + " field(s) revealed by pass " + pass + " - filling only those");
  }
  return ok;
}

// Final safety net before Continue: no required Yes/No (or any) radio group
// may be left unanswered. Re-reads the live DOM, decides the truthful answer
// the same way the fill pass does, and retries the click ladder. Reuses
// decideAnswer + selectRadioOption - no second radio engine.
async function ensureRadiosAnswered(t, profile, log){
  let open = [];
  try {
    open = await t.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return (r.width > 0 || r.height > 0 || el.offsetParent !== null) && s.visibility !== "hidden"; };
      const groups = {};
      for (const r of document.querySelectorAll('input[type="radio"]')) {
        const n = r.getAttribute("name"); if (!n) continue;
        if (!groups[n]) groups[n] = { name: n, options: [], checked: false, question: "" };
        const lb = r.closest("label") || document.querySelector('label[for="' + (r.id || "") + '"]');
        groups[n].options.push((lb ? lb.textContent : r.value || "").trim().slice(0, 60));
        if (r.checked) groups[n].checked = true;
        if (!groups[n].question) {
          let p = r.parentElement;
          for (let i = 0; i < 8 && p; i++, p = p.parentElement) {
            const txt = (p.textContent || "").trim();
            if (txt.length > 15 && txt.length < 400) { groups[n].question = txt.replace(/\s+/g, " ").slice(0, 200); break; }
          }
        }
      }
      return Object.values(groups).filter(g => {
        if (g.checked || !g.options.length) return false;
        let el = null;
        try { el = document.querySelector('input[type="radio"][name="' + CSS.escape(g.name) + '"]'); } catch {}
        return !!el && vis(el);
      });
    });
  } catch { return true; }
  if (!open.length) return true;

  log("  [Radio Check] " + open.length + " required radio question(s) still unanswered - answering before Continue.");
  let allOk = true;
  for (const g of open) {
    let answer;
    try { answer = decideAnswer(g.question || g.name, g.options, profile || {}); } catch { answer = "Yes"; }
    // The safety net must not override a deliberate refusal to guess: forcing
    // an answer here is exactly what put a false "No" on an age question.
    if (answer === "__UNCERTAIN__") {
      const qt = (g.question || g.name).replace(/\s+/g, " ").slice(0, 140);
      log("  ! Cannot answer truthfully - leaving blank for manual completion: " + qt);
      if (!_uncertain.includes(qt)) _uncertain.push(qt);
      continue;
    }
    if (answer === "__AFFIRM__") {
      const ai2 = pickAffirmativeIndex(g.options);
      answer = g.options[ai2 >= 0 ? ai2 : 0] || "Yes";
    }
    if (answer === "__AI__") { try { answer = g.options[await aiPickOption(g.question, g.options)] || "Yes"; } catch { answer = "Yes"; } }

    // Same rule as the fill pass: a voluntary self-identification question with
    // no "prefer not to say" option is left blank, never guessed. Falling
    // through to option 0 here would declare a protected characteristic.
    let idx = -1;
    if (answer === "decline") {
      const variants = ["do not wish", "don't wish", "do not want", "don't want", "prefer not", "decline",
                        "not to disclose", "choose not", "rather not", "opt out", "not to answer",
                        "not to self", "no answer", "unspecified", "not declared", "undeclared"];
      idx = g.options.findIndex(o => variants.some(v => o.toLowerCase().includes(v)));
      if (idx < 0) {
        log("  ! No 'prefer not to say' option - leaving this voluntary question blank: " +
            (g.question || g.name).replace(/\s+/g, " ").slice(0, 90));
        continue;
      }
    }
    if (idx < 0) idx = plainAnswerIndex(g.options, answer);
    if (idx < 0) idx = g.options.findIndex(o => o.toLowerCase().includes(String(answer).toLowerCase()));
    if (idx < 0) idx = 0;
    log("  ? " + (g.question || g.name).slice(0, 90));
    log("    = " + (g.options[idx] || "option 1").slice(0, 60));
    if (!(await selectRadioOption(t, g.name, idx, log))) {
      log("    x still not selected after all click strategies");
      logValidationFailure(log, (profile && profile.company) || '', 'Form fill', 'Required radio still unanswered before Continue', g.question || g.name);
      allOk = false;
    }
  }
  return allOk;
}

// Dashboard tri-state profile fields are "yes" / "no" / "decline". Only an
// explicit yes/no is a statement by the applicant; "decline" (the default)
// means unanswered, so fall back to the caller's default.
function tri(v, dflt){
  const s = String(v == null ? "" : v).trim().toLowerCase();
  if (s === "yes" || s === "true") return "Yes";
  if (s === "no" || s === "false") return "No";
  return dflt;
}

// The minimum age a question is asking about, or null if it is not an age
// question. Covers "at least 21", "21 years or older", "must be 18+",
// "minimum age of 21", "over the age of 18".
function requiredAgeFrom(q){
  const s = String(q || "").toLowerCase();
  if (!/\bage\b|\byears?\s+(or\s+)?(old|older)\b|\bolder\b|\b\d{2}\s*\+/.test(s) && !/at least \d{2}|minimum age/.test(s)) return null;
  const pats = [
    /at least (\d{2})/, /minimum age (?:of |requirement of |is )?(\d{2})/,
    /(\d{2})\s*years? (?:of age )?(?:or )?older/, /(\d{2})\s*or older/,
    /over (?:the age of )?(\d{2})/, /(\d{2})\s*\+\s*(?:years|yrs)?\s*(?:of age)?/,
    /\bage of (\d{2})/, /\bbe (?:at least )?(\d{2})\b/, /\byou (\d{2})\b/
  ];
  for (const p of pats) {
    const m = s.match(p);
    if (m) { const n = parseInt(m[1], 10); if (n >= 14 && n <= 70) return n; }
  }
  return null;
}

// A LOWER BOUND on the applicant's age, or null when nothing establishes one.
// A lower bound is all an age requirement needs, and it is the only thing that
// can be claimed honestly from a profile or a resume.
function applicantAgeLowerBound(pr, resumeText){
  const now = new Date();
  const num = v => { const n = parseInt(String(v == null ? "" : v).trim(), 10); return Number.isFinite(n) ? n : null; };

  const direct = num(pr && (pr.age || pr.applicantAge));
  if (direct != null && direct > 0 && direct < 120) return direct;

  const dobRaw = pr && (pr.dateOfBirth || pr.dob || pr.birthDate || pr.birthdate);
  if (dobRaw) {
    const d = new Date(dobRaw);
    if (!isNaN(d.getTime())) {
      let a = now.getFullYear() - d.getFullYear();
      const m = now.getMonth() - d.getMonth();
      if (m < 0 || (m === 0 && now.getDate() < d.getDate())) a--;
      if (a > 0 && a < 120) return a;
    }
  }

  const by = num(pr && (pr.birthYear || pr.yearOfBirth));
  if (by && by > 1900 && by <= now.getFullYear()) return now.getFullYear() - by;

  // Nothing explicit. The resume still bounds it: someone whose work or study
  // history starts in year Y was old enough to work or study then - take a
  // deliberately cautious 16 - so they are at least (thisYear - Y) + 16 today.
  const years = String(resumeText || "").match(/\b(19[5-9]\d|20[0-4]\d)\b/g);
  if (years && years.length) {
    const earliest = Math.min(...years.map(Number).filter(y => y >= 1950 && y <= now.getFullYear()));
    if (Number.isFinite(earliest)) {
      const bound = (now.getFullYear() - earliest) + 16;
      if (bound >= 16 && bound < 100) return bound;
    }
  }
  return null;
}

// --- High-stakes question intent ---------------------------------------------
// Everything below decides a question that can REJECT the applicant or put a
// false statement on their application. Three rules apply throughout:
//   * match on intent, not on one phrasing - every bug found on real forms so
//     far was an exact substring that the employer happened to word differently
//   * never confuse "will you consent to X" with "have you done X"
//   * when the profile and resume do not establish an answer, refuse
//     (__UNCERTAIN__) instead of guessing

// Sponsorship is "will you REQUIRE sponsorship", which is the opposite of being
// authorised. Deliberately does not claim every mention of a visa: "do you hold
// a valid work visa" is an authorisation question, and "No" would disqualify.
// "authorized to work WITHOUT sponsorship" is likewise an authorisation
// question and is excluded here.
const SPONSORSHIP_RE = /\bsponsor\w*/i;
const H1B_RE = /\bh-?\s?1-?\s?b\b/i;
const WITHOUT_SPONSOR_RE = /\b(without|not\s+require|no\s+need\s+for|do\s+not\s+need)\b[^.?]{0,30}\bsponsor/i;

const WORK_AUTH_RE = new RegExp([
  "\\b(citizen|citizenship)\\b",
  "\\b(work|employment)\\s+authoris?z?\\w*",          // work/employment authorization
  "authoris?z?\\w*\\s+to\\s+work\\b",                 // authorized / authorization to work
  "\\blegal\\w*\\s+authoris?z?\\w*",                  // legal authorization
  "\\b(eligible|eligibility|elligible)\\s+for\\s+employment\\b",
  "\\blegally\\s+(eligible|able|entitled|permitted|allowed)\\b",
  "\\b(eligible|eligibility|right|permitted|entitled|allowed|cleared)\\s+to\\s+work\\b",
  // "able to work" alone is NOT authorisation: it matched "Are you able to work
  // weekends / evenings / overtime?" and answered those from citizenship. It
  // counts only when it is about a country.
  "\\bable\\s+to\\s+(legally\\s+)?work\\s+(in|within)\\s+(the\\s+)?(u\\.?\\s?s\\.?a?\\.?|united\\s+states|america|this\\s+country|canada)\\b",
  "\\bwork\\s+permit\\b",
  "\\blawfully\\s+(employed|authoriz)"
].join("|"), "i");

// True when the APPLICANT asserts the absence of the fact ("I have never been
// convicted", "I do not use illegal drugs") rather than being asked whether it
// is true ("Have you been convicted of a crime that has not been expunged?").
// Only a first-person statement counts: a question with "not" in it is still
// asking about the fact.
function assertsAbsence(q, kind){
  const t = String(q || "").toLowerCase();
  if (!/\b(i|i've|i'm)\b/.test(t)) return false;
  if (kind === "criminal")
    return /\b(never|not|no)\b[^.?]{0,25}\b(been\s+)?(convict\w*|criminal|felon\w*|misdemean\w*)\b/.test(t);
  return /\b(never|not|no longer|don'?t|do not)\b[^.?]{0,25}\b(use|used|using|take|taking|abuse)\b/.test(t) ||
         /\bdrug[- ]free\b/.test(t);
}

// Consenting to a check is safe. Having a record is a statement of fact.
const BACKGROUND_CONSENT_RE = /\b(background|reference|credit|criminal)\s+(check|screen\w*|investigation|inquiry|verification)\b|\bconsent\w*\s+to\b[^.?]{0,40}\b(background|screen)/i;
// A postal code box takes digits. "N/A" is rejected exactly the way it was in
// a years box, so the field stays invalid and the form will not advance - and
// unlike a years count, a ZIP cannot honestly be defaulted to anything.
const POSTAL_CODE_RE = /\b(zip|postal)\s*(code)?\b/i;

// A "name" field asking for someone or something other than the applicant.
const OTHER_NAME_RE = /\b(reference|referr\w*|supervisor|manager|emergency|school|university|college|institution|employer|company|business|organi[sz]ation|spouse|parent|guardian|father|mother|recruiter|user ?name|project|team|related|relatives?|family member|employees?)\b/;

// Desired pay. Whole words only: the old substring test matched "rate" inside
// "corporate", "accurate", "separate" and "moderate", and "pay" inside
// "PayPal", and typed a salary into every one of those boxes.
const SALARY_Q_RE = /\b(salary|salaries|compensation|wages?|desired pay|expected pay|pay (rate|range|requirements?|expectations?)|rate of pay|hourly rate|desired rate|expected rate|per hour)\b/i;

// "How many years of X experience do you have?" and friends. These boxes take
// an integer, so they can never be answered with "N/A" or left blank.
const EXPERIENCE_YEARS_RE = /\bhow\s+many\s+years\b|\byears?\s+of\s+(work\s+)?experience\b|\byears?\s+experience\b/i;

const CRIMINAL_HISTORY_RE = /\b(convict\w*|felon\w*|misdemean\w*|criminal\s+(history|record|conviction|offen[cs]e)|plead\w*\s+(guilty|no\s+contest)|been\s+arrested|incarcerat\w*)\b/i;

// Agreeing to be tested is safe. Admitting use is a statement of fact.
const DRUG_CONSENT_RE = /\bdrug\b[^.?]{0,40}\b(test|screen\w*|policy|free\s+workplace)\b|\b(willing|consent|agree|submit|able)\w*\b[^.?]{0,40}\bdrug\b|\bdrug[-\s]free\b/i;
const DRUG_USE_RE = /\b(use|user|uses|using|used|take|taking|abuse|abuser)\b[^.?]{0,30}\b(illegal|illicit|controlled|narcotic|substance)\w*\b|\bdrug\s+(user|abuse|abuser)\b|\bcurrently\s+using\b[^.?]{0,20}\bdrug|\b(illegal|illicit|controlled)\s+substance/i;

const EMPLOYMENT_STATUS_RE = /\b(currently|presently)\s+(employed|working)\b|\bare\s+you\s+(currently\s+)?employed\b|\bcurrent\s+employ(er|ment)\s*(status)?\b|\bemployment\s+status\b/i;

// "employed by Loews Hotels & Co?" -> "Loews Hotels & Co"
const EMPLOYED_BY_RE = /\b(?:employed\s+by|(?:an\s+)?employee\s+of|work(?:ed|ing)?\s+(?:for|at))\s+([A-Z][\w&.,'\- ]{2,60}?)(?:\?|\s*\(|,|$|\s+(?:or|and|in|as|currently)\b)/;
// The employer's first distinctive word, letters and digits only.
function employerKey(name){
  return String(name || "").toLowerCase().replace(/&/g, " ").replace(/\b(inc|llc|co|corp|corporation|company|ltd|the|and)\b\.?/g, " ")
    .replace(/[^a-z0-9 ]/g, " ").trim().split(/\s+/).filter(w => w.length > 2)[0] || "";
}

const PRO_LICENSE_RE = /\b(professional|state|trade|business|contractor|nursing|medical|cdl|commercial)\s+(licen[sc]e|certificat\w*)\b|\bdo\s+you\s+(hold|have)\b[^.?]{0,30}\b(licen[sc]e|certificat\w*)\b|\bcertification\b/i;

// Education levels, lowest to highest.
const EDU_RANK = { none: 0, highschool: 1, associate: 2, bachelor: 3, master: 4, doctorate: 5 };
function educationRankFromText(s){
  const t = String(s || "").toLowerCase();
  if (/\b(phd|ph\.d|doctorate|doctoral|d\.?sc|ed\.?d|m\.?d\b|j\.?d\b)\b/.test(t)) return EDU_RANK.doctorate;
  if (/\b(master|m\.?s\b|m\.?a\b|mba|m\.?eng|graduate degree|post-?graduate|advanced degree)\b/.test(t)) return EDU_RANK.master;
  if (/\b(bachelor|b\.?s\b|b\.?a\b|undergraduate degree|4[- ]year degree)\b/.test(t)) return EDU_RANK.bachelor;
  if (/\b(associate|a\.?a\b|a\.?s\b|2[- ]year degree)\b/.test(t)) return EDU_RANK.associate;
  if (/\b(high school|highschool|h\.?s\.? diploma|ged|secondary school)\b/.test(t)) return EDU_RANK.highschool;
  return null;
}
// "Highest level of education" dropdowns: the option for the applicant's OWN
// level (Dashboard, else resume; high school when neither says). It used to be
// the first option naming any level, so "Less than high school" - listed first
// - was chosen for a high-school graduate (Guadalupe), and a list starting with
// "Bachelor's" would have claimed a degree. -1 when nothing fits.
const EDU_NOT_HELD_RE = /\b(less than|some|no|without|not|incomplete|currently|in progress|pursuing|working toward|enrolled)\b/i;
function educationOptionIndex(texts, pr){
  const have = applicantEducationRank(pr || {}, _rt);
  const want = have == null || have < EDU_RANK.highschool ? EDU_RANK.highschool : have;
  const list = (texts || []).map(x => String(x || ""));
  let i = list.findIndex(x => !EDU_NOT_HELD_RE.test(x) && educationRankFromText(x) === want);
  // No exact level on the list: the highest one listed that is not above it.
  if (i < 0) {
    let best = -1, bestRank = -1;
    list.forEach((x, k) => { const r = educationRankFromText(x); if (r != null && !EDU_NOT_HELD_RE.test(x) && r <= want && r > bestRank) { best = k; bestRank = r; } });
    i = best;
  }
  return i;
}

// The level the QUESTION is asking about.
function requiredEducationRank(q){
  if (!/\b(diploma|degree|ged|education|graduat\w*|school)\b/.test(q)) return null;
  return educationRankFromText(q);
}
// The level the APPLICANT has, from the profile first and the resume second.
function applicantEducationRank(pr, resumeText){
  // Named chain, the same shape the date resolver uses: the accepted spellings
  // are data rather than an expression, so both a reader and the
  // synchronization audit can see that setting any one of them is enough.
  const EDU_FIELDS = ["education", "educationLevel", "highestEducation", "degree"];
  const fromProfile = educationRankFromText(
    EDU_FIELDS.map(f => pr && pr[f]).filter(Boolean).join(" "));
  if (fromProfile != null) return fromProfile;
  const t = String(resumeText || "");
  // Only look at the education part of the resume where one is marked out, so
  // "Bachelor" appearing in a job description does not become a qualification.
  const m = t.match(/education[\s\S]{0,400}/i);
  const rank = educationRankFromText(m ? m[0] : t);
  return rank;
}

// Agreements and acknowledgements rendered as RADIOS rather than checkboxes -
// "I accept the agreement. *Accept/Decline", "I have read the agreement.
// *Yes/No". The checkbox path already accepts these, but the radio path fell
// through to the resume-evidence default and DECLINED them, which blocks the
// application outright. Excludes the voluntary self-identification questions,
// where declining to answer is a legitimate choice and is handled elsewhere.
const AGREEMENT_Q_RE = new RegExp([
  // verb near an agreement noun: "I accept the terms and conditions"
  "\\b(i\\s+)?(accept|agree|acknowledge|acknowledgement|consent|certify|attest|authoriz\\w*|have\\s+read|understand)\\b[^.?]{0,60}\\b(agreement|terms|conditions|policy|policies|disclosure|disclosures|statement|release|waiver|notice|acknowledgement|records?|above|foregoing|information)\\b",
  // a bare first-person affirmation IS the control: "I agree", "I certify",
  // "I attest". These carry no agreement noun for the rule above to catch, and
  // on plain Yes/No options they were falling through to the AI - 14 of the 22
  // wordings in the spec did. They must be deterministic.
  "^\\s*(i\\s+)?(agree|consent|accept|acknowledge|authoriz\\w*|certify|attest|confirm|understand)\\b",
  // "I have read and agree", "I have reviewed and agree"
  "\\bi\\s+have\\s+(read|reviewed)\\b[^.?]{0,40}\\b(agree|accept|consent|understand)\\b",
  "\\bi\\s+have\\s+read\\b",
  // Electronic signature / signing / consent / disclosure name a consent
  // control wherever they appear. "electronic records" deliberately does NOT
  // appear here: it is a system as often as it is an agreement, and a free
  // mention turned "how many years have you worked under an electronic records
  // system?" into a consent control. It is still covered as a bare document
  // name below, and by the verb+noun rule in "I agree to the electronic
  // records policy".
  "\\b(electronic|e-)\\s*-?\\s*(signature|signing|consent|disclosure)\\b",
  "\\bsign\\s+electronically\\b",
  "\\bcontinue\\s+with\\s+electronic\\s+signature\\b",
  // "Accept Terms", "Accept & Continue"
  "^\\s*accept\\b",
  "\\baccept\\s*(&|and)\\s*continue\\b",
  // The question is JUST the document's name - "Privacy Policy", "Terms and
  // Conditions", "Disclosures". There is no verb for the rules above to catch,
  // and these were falling through to the AI. Anchored to the whole string, so
  // a longer question that merely mentions a policy is still judged on its own
  // wording rather than being treated as a consent control.
  "^\\s*(the\\s+|our\\s+)?(privacy\\s+(policy|notice|statement)|terms\\s*(and|&)\\s*conditions|terms\\s+of\\s+(use|service)|electronic\\s+records?(\\s+(policy|notice|agreement))?|disclosures?|acknowledgements?|acknowledgments?|consent|authorization|agreement|e-?sign(ature)?\\s*(consent|agreement|disclosure)?)\\s*[.:]?\\s*$"
].join("|"), "i");
const SELF_ID_Q_RE = /\b(gender|sex|ethnicit|race|hispanic|latino|veteran|disabilit|self-?identif)/i;

// The one list of words that mean "this control is an agreement". Shared by the
// checkbox pass, the toggle-switch pass and the radio pass, so a wording added
// for one control type is understood by all three - they used to drift.
const AGREEMENT_WORDS = ["agree", "consent", "acknowledge", "electronic", "signature", "sign",
  "policy", "policies", "privacy", "terms", "conditions", "accept", "authoriz", "certify",
  "confirm", "understand", "attest", "disclosure", "records", "reviewed", "read and",
  "release", "waiver"];
const looksLikeAgreementText = s => {
  const t = String(s || "").toLowerCase();
  return AGREEMENT_WORDS.some(k => t.includes(k));
};

// Picks the affirmative side of an agreement control, never the negative.
function pickAffirmativeIndex(texts){
  const t = (texts || []).map(x => String(x || "").toLowerCase());
  // "cancel" is a refusal even though it names no disagreement, and "continue"
  // / "proceed" are affirmations even though they name no agreement. Without
  // both, a Continue/Cancel pair matched neither list and fell through to the
  // first option - which selected Cancel whenever it came first.
  const NEG = /\b(decline|disagree|do not|don't|refuse|reject|cancel|deny|opt\s*out|no\b)/;
  const POS = /\b(accept|agree|acknowledge|authoriz|attest|yes\b|confirm|certify|i have read|understood|understand|consent|continue|proceed|submit|next)/;
  for (let i = 0; i < t.length; i++) if (POS.test(t[i]) && !NEG.test(t[i])) return i;
  for (let i = 0; i < t.length; i++) if (!NEG.test(t[i]) && t[i].trim()) return i;
  return -1;
}

// "How did you hear about this job?" - the answer must never claim a referral
// the applicant did not have, because employers route referrals differently and
// it misrepresents them.
const JOB_SOURCE_Q_RE = /\bhow\s+did\s+you\s+(hear|learn|find)\b|\bwhere\s+did\s+you\s+(hear|learn|find)\b|\b(source|referral\s+source|how\s+were\s+you\s+referred|lead\s+source)\b|\bhow\s+do\s+you\s+know\s+about\b/i;
// Never chosen automatically: each asserts a personal connection.
const JOB_SOURCE_NEVER_RE = /\brefer\w*\b|\bfriend\b|\bfamily\b|\brelative\b|\bcurrent\s+employee\b|\bemployee\b|\brecruiter\b|\binternal\b|\bword\s+of\s+mouth\b|\bcolleague\b/i;
// In priority order.
const JOB_SOURCE_PREFS = [
  /\bindeed\b/i, /\blinkedin\b/i,
  /\bcompany\s+(web)?site\b/i, /\bcareers?\s+(web)?site\b|\bcareers?\s+page\b/i,
  /\bjob\s+board\b/i, /\b(internet|online|web)\s+search\b|\bsearch\s+engine\b|\bgoogle\b/i,
  /\bonline\b/i, /\bother\b/i
];
function pickJobSourceIndex(texts){
  const t = (texts || []).map(x => String(x || ""));
  const real = i => t[i] && !/^\s*(select|choose|please select|-{2,})/i.test(t[i]);
  for (const pref of JOB_SOURCE_PREFS)
    for (let i = 0; i < t.length; i++)
      if (real(i) && pref.test(t[i]) && !JOB_SOURCE_NEVER_RE.test(t[i])) return i;
  // Nothing preferred: take any option that does not assert a referral.
  for (let i = 0; i < t.length; i++) if (real(i) && !JOB_SOURCE_NEVER_RE.test(t[i])) return i;
  return -1;
}

// ---- Security clearance -----------------------------------------------------
// A fact about the applicant, so it comes from the Dashboard ("No clearance"
// unless the operator sets a level) - never from the AI, which was guessing.
// Only questions about HOLDING one: "able / willing / eligible to obtain" is a
// different question and stays with the rules that already handle it.
const CLEARANCE_Q_RE = /\bsecurity clearance\b|\bclearance level\b|\b(active|current|existing|secret|top secret|sci|dod|government|federal)\b[^.?]{0,30}\bclearance\b/;
const CLEARANCE_OBTAIN_RE = /\b(obtain\w*|eligib\w*|able to (get|be granted|receive)|willing|apply for|be granted|sponsor\w*|investigation)\b/;
// The option index for a clearance question; -1 when it is not one; -2 when
// it is one but no option tells the truth (left for a person).
function clearanceOptionIndex(question, options, pr){
  const q = String(question || "").toLowerCase();
  if (!CLEARANCE_Q_RE.test(q) || CLEARANCE_OBTAIN_RE.test(q)) return -1;
  const o = (options || []).map(x => String(x || "").toLowerCase().replace(/\s+/g, " ").trim());
  const lvl = String((pr && pr.securityClearance) || "").toLowerCase().replace(/[^a-z]/g, "");
  const holds = lvl && lvl !== "none" && lvl !== "no";
  const yes = o.findIndex(x => /^\W*yes\b/.test(x));
  const no = o.findIndex(x => /^\W*(no|none)\b|\bno (active |current )?clearance\b|\bnot (currently )?(hold|have)\b|^n\/a$/.test(x));
  if (!holds) return no >= 0 ? no : -2;
  const want = {
    tssci: x => /\bts ?\/? ?sci\b|\btop secret ?\/? ?(with )?sci\b/.test(x),
    topsecret: x => /\btop secret\b/.test(x) && !/\bsci\b/.test(x),
    secret: x => /\bsecret\b/.test(x) && !/\btop secret\b/.test(x),
    confidential: x => /\bconfidential\b/.test(x),
    publictrust: x => /\bpublic trust\b/.test(x)
  }[lvl];
  const k = want ? o.findIndex(want) : -1;
  if (k >= 0) return k;
  if (yes >= 0) return yes;
  return -2;
}

// ---- Languages, from the Dashboard ------------------------------------------
// "Sign Language?", "Do you speak a language other than English?", "Do you
// speak Spanish?" - Yes only when the Dashboard's Languages list says so.
// Entries that are not a language name ("DFSA", left from a test) are ignored.
const LANGUAGE_NAMES = ["english", "spanish", "french", "german", "italian", "portuguese", "chinese", "mandarin",
  "cantonese", "japanese", "korean", "vietnamese", "tagalog", "filipino", "arabic", "hindi", "urdu", "bengali",
  "punjabi", "russian", "ukrainian", "polish", "farsi", "persian", "hebrew", "greek", "turkish", "dutch", "swahili",
  "somali", "haitian creole", "creole", "navajo", "thai", "lao", "hmong", "khmer", "amharic", "burmese", "nepali",
  "gujarati", "tamil", "telugu", "marathi", "asl", "american sign language", "sign language"];
function dashboardLanguages(pr){
  return String((pr && pr.languages) || "").toLowerCase().split(/[,;\/\n]+|\band\b/)
    .map(x => x.replace(/\(.*?\)/g, "").trim())
    .filter(x => LANGUAGE_NAMES.includes(x) || /\bsign language\b/.test(x));
}
// "Yes" / "No", or null when the question is not about the applicant's languages.
function languageAnswer(question, pr){
  const q = String(question || "").toLowerCase();
  if (!/\blanguages?\b|\bbilingual\b|\bmultilingual\b|\bsign language\b|\basl\b|\bspeak\b|\bfluent\b/.test(q)) return null;
  const langs = dashboardLanguages(pr);
  const signs = l => l === "asl" || /\bsign language\b/.test(l);
  if (/\bsign language\b|\basl\b/.test(q)) return langs.some(signs) ? "Yes" : "No";
  for (const n of LANGUAGE_NAMES) {
    if (n === "english" || n === "asl" || /sign language/.test(n)) continue;
    if (new RegExp("\\b" + n + "\\b").test(q)) return langs.includes(n) ? "Yes" : "No";
  }
  if (/\b(other than english|another language|second language|foreign language|additional language|bilingual|multilingual)\b/.test(q))
    return langs.some(l => l !== "english") ? "Yes" : "No";
  return null;
}

// ---- Arithmetic checks ("Solve the math problem, five plus seven") ---------
// A human-verification question, not an essay. It went to the AI writer and got
// a paragraph, which the form rejected: "Answer must be a valid number".
// Returns the answer as a string, or null when the text is not such a question.
const NUM_WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90, hundred: 100 };
function solveMathQuestion(text){
  let t = String(text || "").toLowerCase().replace(/[−–]/g, "-").replace(/[×]/g, " times ").replace(/[÷]/g, " divided by ");
  // An explicit cue, so "3-5 years" or "one of the following" is never maths.
  if (!/\b(math|maths|solve|calculate|compute|arithmetic|sum of|product of|difference (between|of)|plus|minus|times|multiplied|divided)\b|\bwhat\s+is\s+(-?\d|[a-z]+\s+(plus|minus|times|multiplied|divided))|\d\s*[-+*\/x]\s*\d+\s*(=|\?)/.test(t)) return null;
  t = t.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/g,
                (m, a, b) => String(NUM_WORDS[a] + NUM_WORDS[b]));
  t = t.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\b/g,
                w => String(NUM_WORDS[w]));
  const N = "(-?\\d+(?:\\.\\d+)?)";
  const calc = (a, op, b) => {
    a = parseFloat(a); b = parseFloat(b);
    const r = op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : (b === 0 ? NaN : a / b);
    if (!isFinite(r)) return null;
    return Number.isInteger(r) ? String(r) : String(Math.round(r * 100) / 100);
  };
  let m;
  if ((m = t.match(new RegExp("\\bsum of " + N + " and " + N)))) return calc(m[1], "+", m[2]);
  if ((m = t.match(new RegExp("\\badd " + N + " (?:and|to|plus) " + N)))) return calc(m[1], "+", m[2]);
  if ((m = t.match(new RegExp("\\bproduct of " + N + " and " + N)))) return calc(m[1], "*", m[2]);
  if ((m = t.match(new RegExp("\\bdifference (?:between|of) " + N + " and " + N)))) return calc(m[1], "-", m[2]);
  if ((m = t.match(new RegExp("\\bsubtract " + N + " from " + N)))) return calc(m[2], "-", m[1]);
  m = t.match(new RegExp(N + "\\s*(plus|\\+|minus|-|times|multiplied by|x|\\*|divided by|over|\\/)\\s*" + N));
  if (!m) return null;
  const op = { plus: "+", "+": "+", minus: "-", "-": "-", times: "*", "multiplied by": "*", x: "*", "*": "*",
               "divided by": "/", over: "/", "/": "/" }[m[2]];
  return op ? calc(m[1], op, m[3]) : null;
}

// ---- Voluntary self-identification: gender, race / ethnicity, veteran -------
// Answered ONLY from what the Dashboard states, and matched by MEANING. Matching
// the Dashboard's words against the options by prefix went wrong both ways:
// "No" (not a veteran) found "I DO NOT WISH TO SELF-IDENTIFY" because "do not"
// contains "no", and "Hispanic or Latino" matched neither Yes nor No on "Are
// you Hispanic or Latino?", so the first option - Yes - was taken whatever the
// client's ethnicity.
// Returns the option index; -1 when it is not such a question; -2 when the
// Dashboard declines or no option tells the truth (the caller then takes the
// "decline" option, or leaves it blank).
const DECLINE_OPT_RE = /\b(do not wish|don'?t wish|do not want|don'?t want|prefer not|decline|choose not|rather not|not to (disclose|answer|say|self[- ]identify|identify|specify)|opt out|not declared|undeclared|no answer|unspecified|wish not)\b/i;
const RACE_CATS = [
  ["pacific", /\bnative hawaiian\b|\bpacific islander\b/],
  ["native", /\bamerican indian\b|\balaska(n)? native\b|\bnative american\b/],
  ["white", /\bwhite\b|\bcaucasian\b/],
  ["black", /\bblack\b|\bafrican american\b/],
  ["asian", /\basian\b/],
  ["multi", /\btwo or more\b|\bmulti-?racial\b|\bmore than one race\b/]
];
// "White (Not Hispanic or Latino)" is White; "Not Hispanic or Latino" alone is
// the ethnicity answer; "Hispanic or Latino" is Hispanic.
function raceCategory(s){
  s = String(s || "").toLowerCase();
  for (const [k, re] of RACE_CATS) if (re.test(s)) return k;
  if (/\b(not|non-?)\s*hispanic\b/.test(s)) return "nothispanic";
  if (/\bhispanic\b|\blatin[oax]\b/.test(s)) return "hispanic";
  return "";
}
function selfIdOptionIndex(question, options, pr){
  const q = String(question || "").toLowerCase();
  const o = (options || []).map(x => String(x || "").toLowerCase().replace(/\s+/g, " ").trim());
  const real = i => o[i] && !/^(select|choose|please select|-{2,})/.test(o[i]);
  const idx = f => o.findIndex((x, i) => real(i) && f(x));
  const yesIdx = idx(x => /^\W*yes\b/.test(x));
  const noIdx = idx(x => /^\W*no\b/.test(x) && !DECLINE_OPT_RE.test(x));
  pr = pr || {};
  const val = v => String(v == null ? "" : v).trim().toLowerCase();
  const declined = v => !v || /^(decline|prefer not|do not wish|n\/a)/.test(v);

  if (/\bveteran\b/.test(q)) {
    const v = val(pr.veteran);
    if (v === "no") {
      const k = idx(x => !DECLINE_OPT_RE.test(x) && !/\bidentify as (a |an )?veteran\b/.test(x) &&
        /\b(i am|i'm) not (a |an )?(protected )?veteran\b|\bnon-?veteran\b|^\W*not a (protected )?veteran\b|\bi do not identify as (a |an |one )?.{0,40}veteran\b/.test(x));
      if (k >= 0) return k;
      return noIdx >= 0 ? noIdx : -2;
    }
    if (v === "yes") {
      const notVet = x => /\b(i am|i'm) not\b|\bnon-?veteran\b|\bdo not identify\b|^\W*not a\b/.test(x);
      const claims = o.map((x, i) => (real(i) && /veteran/.test(x) && !DECLINE_OPT_RE.test(x) && !notVet(x)) ? i : -1).filter(i => i >= 0);
      if (claims.length === 1) return claims[0];
      if (!claims.length && yesIdx >= 0) return yesIdx;
      return -2;                       // several kinds of veteran on offer: not guessed
    }
    return -2;
  }

  if (/\b(gender|sex)\b/.test(q) && !/\b(orientation|offenders?|harass\w*)\b/.test(q)) {
    const g = val(pr.gender);
    if (declined(g)) return -2;
    const re = /^m/.test(g) ? /\b(male|man)\b/ : /^f/.test(g) ? /\b(female|woman)\b/ : null;
    const k = re ? idx(x => re.test(x) && !DECLINE_OPT_RE.test(x)) : idx(x => x === g);
    return k >= 0 ? k : -2;
  }

  if (/\b(ethnicity|ethnic|race|racial|hispanic|latin[oax])\b/.test(q)) {
    const e = val(pr.ethnicity);
    if (declined(e)) return -2;
    const mine = raceCategory(e);
    // "Are you Hispanic or Latino?" Yes / No.
    if (yesIdx >= 0 && noIdx >= 0) {
      if (/\bhispanic\b|\blatin[oax]\b/.test(q) && mine) return mine === "hispanic" ? yesIdx : noIdx;
      return -2;
    }
    const k = mine ? idx(x => !DECLINE_OPT_RE.test(x) && raceCategory(x) === mine) : -1;
    if (k >= 0) return k;
    // An ethnicity-only list (Hispanic / Not Hispanic): a stated race is "not".
    if (mine && mine !== "hispanic") { const n = idx(x => raceCategory(x) === "nothispanic"); if (n >= 0) return n; }
    return -2;
  }
  return -1;
}

// A list control with no fixed rule (Citizenship Status, Race/Ethnicity, ...):
// the options are read first and answered the way radio questions are - the
// Dashboard's facts, then the shared rules, then the AI - never "the first
// option". -1 means leave it blank.
async function chooseFromList(label, list, profile){
  const si = selfIdOptionIndex(label, list, profile);
  if (si >= 0) return si;
  if (si === -2) return list.findIndex(x => DECLINE_OPT_RE.test(String(x)));
  const k = pickOptionIndex(label, list, profile, { noFallback: true });
  if (k >= 0) return k;
  let ans = "";
  try { ans = decideAnswer(label, list, profile); } catch {}
  if (ans === "__UNCERTAIN__") return -1;
  if (ans && !/^__/.test(ans) && ans !== "decline") {
    const a = String(ans).toLowerCase();
    const j = list.findIndex(x => String(x).toLowerCase().startsWith(a));
    if (j >= 0) return j;
  }
  if (_ai) { try { return await aiPickOption(label, list); } catch {} }
  return -1;
}

// Which option a plain "Yes"/"No" answer means. Several options can start with
// "No": "No, completed or currently taking the 40-hour training" and "No, I
// haven't started RBT training" - taking the first claimed training the client
// never had. For "No", the option that claims nothing wins.
function plainAnswerIndex(options, answer){
  const a = String(answer || "").toLowerCase().trim();
  const o = (options || []).map(x => String(x || "").toLowerCase());
  const starts = o.map((x, i) => (x.startsWith(a) || options[i] === answer) ? i : -1).filter(i => i >= 0);
  if (starts.length > 1 && a === "no") {
    const claimsNothing = i => /\b(haven'?t|have not|has not|never|none|no experience|not started|don'?t have|do not have)\b/.test(o[i]) &&
                               !/\b(completed|currently|certified|taking|enrolled|have (a|an|the))\b/.test(o[i]);
    const k = starts.find(claimsNothing);
    if (k != null) return k;
  }
  return starts.length ? starts[0] : -1;
}

// ---- Start date: 2 weeks ---------------------------------------------------
// "When are you available to start?", "notice period", "earliest start date":
// 2 weeks, unless the Dashboard's Start date / Notice period says otherwise.
// A bare "Start Date" is usually a JOB's start date in a work-history block;
// only an AVAILABLE / earliest / desired start date is "when can you start".
const START_Q_RE = /\b((available|earliest|desired|preferred|anticipated|possible|potential)\s+start(ing)?\s+date|start date available|earliest start|available to start|availab\w* (to|for) (start|begin|work)|when can you (start|begin)|how soon can you|can (you )?start|start work(ing)?|notice period|notice)\b/i;
const TWO_WEEKS_OPT_RE = /\b(2|two)\s*weeks?\b|\b14\s*days\b|\bwithin\s+(2|two)\s+weeks\b|\b1\s*-\s*2\s*weeks\b/i;
function twoWeeksDate(){ const d = new Date(); d.setDate(d.getDate() + 14); return d; }
function twoWeeksOptionIndex(options){
  const o = (options || []).map(x => String(x || ""));
  let k = o.findIndex(x => TWO_WEEKS_OPT_RE.test(x));
  if (k >= 0) return k;
  // No "2 weeks" choice: the nearest one that is not "immediately".
  k = o.findIndex(x => /\b(1|one)\s*-?\s*(2|3|4)\s*weeks?\b|\b(3|three)\s*weeks?\b|\bwithin\s+(a|1|one)\s+month\b|\b(2|3|4)\s*-\s*4\s*weeks\b/i.test(x));
  return k;
}

// ---- Citizenship status, from the Dashboard -------------------------------
// The Dashboard's Citizenship status (or, failing that, US Citizen Yes/No).
// A question is a status LIST when its options name statuses - whatever the
// question itself says.
const CITIZEN_KINDS = {
  citizen:  /\b(u\.?\s?s\.?a?\.?|united states|american)\s+(citizen|national)\b|\bcitizen (or|and|\/) national\b|\bcitizen of the (u\.?\s?s\.?a?\.?|united states)\b/,
  resident: /\bpermanent resident\b|\bgreen card\b|\blawful(ly)?,?\s+permanent\b/,
  refugee:  /\brefugee\b/,
  asylee:   /\basylee\b|\basylum\b/,
  visa:     /\b(visa|h-?1b|work permit|ead|eligible to obtain|sponsorship|other)\b/
};
function citizenshipKind(pr){
  const v = String((pr && pr.citizenshipStatus) || "").toLowerCase();
  for (const k of Object.keys(CITIZEN_KINDS)) if (v.startsWith(k)) return k;
  return String((pr && pr.usCitizen) || "").toLowerCase() === "no" ? "" : "citizen";
}
function citizenshipOptionIndex(options, pr){
  const o = (options || []).map(x => String(x || "").toLowerCase());
  const isList = o.filter(x => Object.values(CITIZEN_KINDS).slice(0, 4).some(re => re.test(x))).length >= 2;
  if (!isList) return -1;
  const want = citizenshipKind(pr);
  if (!want) return -2;                                 // not stated: a person decides
  const re = CITIZEN_KINDS[want];
  return o.findIndex(x => re.test(x) && !/\bnon[- ]?(u\.?\s?s\.?|us|citizen)\b|\bnot a\b/.test(x));
}

// ---- How long at the most recent job, from Employment History --------------
const TENURE_Q_RE = /\bhow long\b.{0,40}\b(work(ed)?|employed|been|stay(ed)?)\b.{0,40}\b(most recent|last|current|previous|latest)\b.{0,20}\b(job|employer|position|role|company)\b|\b(length|duration) of (employment|time)\b.{0,40}\b(most recent|last|current)\b/i;
function monthsOf(v){ const m = String(v || "").match(/(\d{1,2})\s*\/\s*(\d{4})/); return m ? parseInt(m[2], 10) * 12 + parseInt(m[1], 10) - 1 : null; }
function tenureMonths(pr){
  const e = historyEntries(pr)[0];
  if (!e) return null;
  const a = monthsOf(e.start);
  const now = new Date();
  const b = /present|current|now/i.test(e.end || "") ? now.getFullYear() * 12 + now.getMonth() : monthsOf(e.end);
  return a != null && b != null && b >= a ? b - a + 1 : null;
}
// The option whose range holds the number of months; -1 if none can be read.
function tenureOptionIndex(options, months){
  if (months == null) return -1;
  const o = (options || []).map(x => String(x || "").toLowerCase());
  const toM = (n, unit) => /month/.test(unit) ? n : n * 12;
  let best = -1;
  o.forEach((t, i) => {
    if (best >= 0) return;
    if (/\bno (prior )?(work )?(history|experience)\b|\bnever\b|\bnot applicable\b/.test(t)) return;
    let m;
    if ((m = t.match(/(less than|under|fewer than|<)\s*(\d+)\s*(months?|years?)/))) { if (months < toM(+m[2], m[3])) best = i; return; }
    if ((m = t.match(/(\d+)\s*\+\s*(months?|years?)|(more than|over|at least|>)\s*(\d+)\s*(months?|years?)/))) {
      const lo = m[1] ? toM(+m[1], m[2]) : toM(+m[4], m[5]);
      if (months >= lo) best = i; return;
    }
    if ((m = t.match(/(\d+)\s*(months?|years?)?\s*(-|to|–)\s*(\d+)\s*(months?|years?)/))) {
      const lo = toM(+m[1], m[2] || m[5]), hi = toM(+m[4], m[5]);
      if (months >= lo && months <= hi) best = i; return;
    }
  });
  return best;
}

function decideAnswer(qText, optTexts, pr) {
  const q = qText.toLowerCase();

  // How long at the most recent job: from Employment History, never "no history".
  if (TENURE_Q_RE.test(q)) {
    const k = tenureOptionIndex(optTexts, tenureMonths(pr));
    if (k >= 0) return optTexts[k];
  }

  // Citizenship status lists, from the Dashboard.
  {
    const ci = citizenshipOptionIndex(optTexts, pr);
    if (ci >= 0) return optTexts[ci];
    if (ci === -2) return "__UNCERTAIN__";
  }

  // Start date / notice as a choice list: the "2 weeks" option.
  if (START_Q_RE.test(q) && !String((pr && (pr.noticePeriod || pr.startDate)) || "").trim()) {
    const k = twoWeeksOptionIndex(optTexts);
    if (k >= 0) return optTexts[k];
  }

  // The operator's own answer for this client wins over every rule below.
  const custom = customAnswerFor(qText, pr);
  if (custom) return custom;

  // An arithmetic check offered as options.
  {
    const m = solveMathQuestion(qText);
    if (m != null) { const k = optTexts.findIndex(o => String(o).trim() === m); if (k >= 0) return optTexts[k]; }
  }

  // "How fluently?" - the follow-up to "Do you speak another language?". It
  // went to the AI, which gave no usable answer three times, and that saved a
  // fully filled application as a draft. With no other language on the
  // Dashboard: "None / Not applicable", else the lowest level - never "Good".
  if (/\bhow fluent(ly)?\b|\bfluency\b|\blevel of (proficiency|fluency)\b/i.test(qText) &&
      !dashboardLanguages(pr).some(l => l !== "english")) {
    const none = optTexts.find(o => /\b(none|n\/?a|not applicable|no fluency|do not speak|don'?t speak)\b/i.test(o));
    if (none) return none;
    const low = optTexts.find(o => /\b(beginner|basic|elementary|limited|poor|fair|novice|minimal)\b/i.test(o));
    if (low) return low;
  }

  // Languages: from the Dashboard's Languages list, never assumed.
  if (optTexts.some(o => /^\s*yes\b/i.test(o)) && optTexts.some(o => /^\s*no\b/i.test(o))) {
    const la = languageAnswer(qText, pr);
    if (la) return la;
  }

  // Security clearance: from the Dashboard, never guessed.
  {
    const ci = clearanceOptionIndex(qText, optTexts, pr);
    if (ci >= 0) return optTexts[ci];
    if (ci === -2) return "__UNCERTAIN__";
  }

  const smart = getSmartIntentAnswer(q, pr);
  if (smart) return smart;

  const hasYesNo =
    optTexts.some(o => o.toLowerCase().startsWith("yes")) &&
    optTexts.some(o => o.toLowerCase().startsWith("no"));

  // Sponsorship, but NOT when the question is really about authorisation
  // ("authorized to work without sponsorship" asks whether they are eligible).
  // Note "work permit" is deliberately no longer here: holding a work permit is
  // authorisation, and answering that "No" disqualifies the applicant.
  if ((SPONSORSHIP_RE.test(q) || H1B_RE.test(q)) && !WITHOUT_SPONSOR_RE.test(q))
    return String(pr.sponsorship).toLowerCase() === "yes" ? "Yes" : "No";

  // Work authorisation. Kept strictly separate from sponsorship above.
  if (WORK_AUTH_RE.test(q))
    return String(pr.usCitizen).toLowerCase() === "no" ? "No" : "Yes";

  // Employment status. This used to be a hardcoded "No", which is simply a
  // guess about the applicant - and a misleading one for anyone currently
  // working. Answer from the profile, then from the resume, and refuse if
  // neither says.
  // "Are you currently employed by Loews Hotels & Co?" asks about THIS
  // employer, not employment in general: No unless the Dashboard's current
  // employer, work history or the resume names it (then a person decides).
  {
    const m = qText.match(EMPLOYED_BY_RE);
    if (m && !/\b(us|our company|this company|the company|another|any)\b/i.test(m[1])) {
      const key = employerKey(m[1]);
      if (key) {
        const where = (String(pr.currentEmployer || "") + " " + String(pr.employmentHistory || "") + " " + String(_rt || "")).toLowerCase();
        return new RegExp("\\b" + key + "\\b").test(where) ? "__UNCERTAIN__" : "No";
      }
    }
  }

  if (EMPLOYMENT_STATUS_RE.test(q)) {
    const v = yesNoOrNull(pr.currentlyEmployed || pr.employed || pr.isEmployed);
    if (v) return v;
    if (pr.currentEmployer && String(pr.currentEmployer).trim()) return "Yes";
    // A resume that shows a role running to the present establishes it.
    if (/\b(present|current|now|to\s+date|ongoing)\b/i.test(String(_rt || "").slice(0, 4000))) return "Yes";
    return "__UNCERTAIN__";
  }

  // Claims about a personal connection to the company - referred by, related
  // to, friends with an employee. "No" unless the profile says otherwise:
  // asserting a connection that does not exist misrepresents the applicant,
  // and unlike an authorisation question it does not disqualify them.
  // A referral SOURCE dropdown is a different question, handled by
  // pickJobSourceIndex.
  if ((/\brefer(red|ral)\b/.test(q) ||
       /\b(related|relative|family member|friend|acquainted|know\s+anyone)\b[^.?]{0,40}\b(employee|employed|work(s|ing)?\s+(here|for|at))\b/.test(q))
      && !JOB_SOURCE_Q_RE.test(q))
    return yesNoOrNull(pr.referred) || "No";

  if (q.includes("non-compete") || q.includes("noncompete") || q.includes("prohibit you from"))
    return "No";

  if (q.includes("opt out") || q.includes("optout") || q.includes("opt-out"))
    return "No";

  // Voluntary self-identification of disability. This returned a hardcoded
  // "Yes" - so the engine DECLARED A DISABILITY on the applicant's behalf,
  // regardless of what their profile said, on a form where the applicant had
  // chosen "decline". That is a false statement about a protected
  // characteristic. It is answered from the profile now, and the default is to
  // decline to self-identify, which is what these voluntary questions exist to
  // allow.
  //
  // The old rule also matched "boxes below" / "check one of the boxes" /
  // "check one of the following", which are generic EEO form wording. That
  // hijacked the RACE question: it returned "Yes", no option matched, and the
  // picker fell to option 0 - declaring an ethnicity the applicant never gave.
  if (q.includes("disability") || q.includes("disabled") || q.includes("voluntary disability"))
    return tri(pr.disability, "decline");

  if (q.includes("do not currently employ") || q.includes("do not employ"))
    return "No";

  // Criminal history. Consenting to a background CHECK is safe and expected.
  // Having a record is a statement of fact about the applicant - the old rule
  // answered "Yes" to anything containing "criminal", so "Have you ever been
  // convicted of a felony?" produced a false confession.
  if (CRIMINAL_HISTORY_RE.test(q)) {
    const v = yesNoOrNull(pr.criminalHistory || pr.convicted || pr.felony || pr.criminalRecord);
    // "I certify that I have NEVER been convicted": Yes there means "no
    // record", the opposite of the fact the profile records - so it flips.
    // Without this, a client with a conviction was certified as never
    // convicted.
    if (v) return assertsAbsence(q, "criminal") ? (v === "Yes" ? "No" : "Yes") : v;
    return "__UNCERTAIN__";
  }
  if (BACKGROUND_CONSENT_RE.test(q) || /\bbackground\b/.test(q))
    return "Yes";

  // Drug screening. Same split: agreeing to be tested is safe, admitting use is
  // a statement of fact.
  if (DRUG_USE_RE.test(q)) {
    const v = yesNoOrNull(pr.drugUse || pr.usesDrugs);
    // Same flip for "I do not use illegal drugs".
    if (v) return assertsAbsence(q, "drug") ? (v === "Yes" ? "No" : "Yes") : v;
    return "__UNCERTAIN__";
  }
  if (DRUG_CONSENT_RE.test(q) || /\bdrug\b/.test(q))
    return "Yes";

  // Foster care / state conservatorship (Texas gives former foster youth a
  // hiring preference). A fact about the applicant's history that no profile
  // field records. "No" claims no preference; guessing "Yes" - which the AI
  // did in a real run - claims a status the applicant may not have.
  if (/\b(foster care|foster youth|conservatorship|family and protective services|dfps|ward of the state)\b/.test(q))
    return tri(pr.fosterCare, "No");

  // "I have confirmed to the best of my knowledge that I am eligible for this
  // job." / "I certify the information above is true and complete." These
  // affirm the APPLICATION, they are not admissions about the applicant. Went
  // to the AI, whose "no evidence -> No" rule answered No - telling the
  // employer the applicant is NOT eligible. Criminal, drug and background
  // questions are all matched above, so none of those can reach this.
  if (/\b(i (have )?(confirm\w*|certif\w*|attest\w*|affirm\w*|verif\w*)|i hereby)\b/.test(q) &&
      /\b(eligib\w*|true|accurate|complete|correct|read|understand|qualif\w*|knowledge)\b/.test(q))
    return "Yes";

  // Education. Answer only from the profile or the resume; claiming a degree
  // the applicant does not hold misrepresents them.
  {
    const need = requiredEducationRank(q);
    if (need != null && hasYesNo) {
      const have = applicantEducationRank(pr, _rt);
      if (have != null) return have >= need ? "Yes" : "No";
      return "__UNCERTAIN__";
    }
  }

  // Professional licences and certifications - from the profile only. The
  // driver's licence question is handled separately below.
  if (PRO_LICENSE_RE.test(q) && !/\bdriver/.test(q)) {
    const v = yesNoOrNull(pr.professionalLicense || pr.licensed || pr.certified);
    if (v) return v;
    const list = String(pr.licenses || pr.certifications || "").trim();
    if (list) {
      // Name the certification the question asks about, if we hold it.
      const words = (q.match(/[a-z][a-z+#.-]{2,}/g) || []).filter(w => w.length > 3);
      if (words.some(w => list.toLowerCase().includes(w))) return "Yes";
    }
    // Nothing in the profile claims this credential. "No" is the truthful
    // answer and the conservative direction - it can never overclaim - whereas
    // leaving it blank stalls the application on a question that IS answerable.
    // Set Professional License or Licenses/Certifications on the Dashboard for
    // anyone who does hold one.
    return "No";
  }

  // Age requirements. This used to match only the literal "18": anything else
  // ("Are you 21 years or older?") fell through to the resume-evidence path,
  // scored 0% confidence and got the conservative "No" - a false answer that
  // disqualifies the applicant outright. Now the threshold is read from the
  // question and checked against what we actually know about the applicant.
  {
    const need = requiredAgeFrom(q);
    if (need != null) {
      const known = applicantAgeLowerBound(pr, _rt);
      if (known != null) return known >= need ? "Yes" : "No";
      // Nothing in the profile or resume establishes it. Guessing "No" is the
      // one answer guaranteed to be harmful, so refuse and let the caller
      // report it instead.
      return "__UNCERTAIN__";
    }
  }

  // --- Answered straight from the dashboard profile; no AI reasoning needed --
  // driversLicense / willingToRelocate / willingToTravel are tri-state in the
  // dashboard and default to "decline", meaning the user stated no preference.
  // An explicit Yes/No always wins; "decline" keeps the long-standing default
  // rather than guessing "No" and needlessly disqualifying the applicant.
  if (q.includes("driver") && (q.includes("license") || q.includes("licence")))
    return tri(pr.driversLicense, "Yes");

  if (q.includes("reliable transportation") || q.includes("own transportation") || q.includes("have transportation") ||
      q.includes("reliable vehicle") || q.includes("own vehicle") || q.includes("reliable means of transportation"))
    return tri(pr.driversLicense, "Yes");

  // "Do you have your own MEANS OF transportation?" - seen live answered No.
  // The list above matches "own transportation" and "reliable means of
  // transportation" but NOT "own means of transportation", so the question
  // fell through to the AI, which guessed No and disqualified the applicant on
  // a question about their own arrangements.
  if (/\bmeans of transportation\b/.test(q) ||
      /\btransportation to (and from )?(work|the office)\b/.test(q) ||
      /\bown (a |your own )?(car|vehicle|automobile)\b/.test(q))
    return tri(pr.driversLicense, "Yes");

  // Vehicle insurance, asked as a capability right next to the licence
  // question ("Can you provide proof of car insurance?"). Also seen live
  // answered No. Anyone who drives to work carries this; No only
  // disqualifies.
  if (/\binsuran\w*\b/.test(q) &&
      /\b(car|auto|automobile|vehicle|driv\w*|proof|valid|provide|liability|coverage)\b/.test(q))
    return "Yes";

  // "...reliable means to get to and from the office" only matched the older
  // "get to work" wording, so it was deferred to the AI instead of being
  // answered from the profile.
  if (q.includes("commute") || q.includes("commuting distance") ||
      /\bget to (and from )?(work|the office|the job|the worksite|the location)\b/.test(q) ||
      /\breliable means\b/.test(q))
    return "Yes";

  // Acknowledging the ROLE's own conditions - a commission structure, a
  // direct-to-consumer sales environment, a dress code, a shift pattern.
  // "Do you acknowledge and understand that this position entails ...?" came
  // back No, which reads as refusing the job's terms. These are affirmations
  // about the posting, not statements of fact about the applicant, so the
  // answer is always Yes.
  //
  // Nothing damaging can reach here: criminal history, drug use and
  // background-check questions are all matched and returned further up.
  if (/\b(acknowledge|acknowledgement|understand|aware)\b/.test(q) &&
      /\b(position|role|job|entails|involves|requires|environment|this is|that this|duties|responsibilit)\b/.test(q))
    return "Yes";

  // "Are you comfortable working in a predominantly performance based,
  // commission sales role?" - also seen live answered No. A willingness
  // question about the job being applied for; the applicant is applying for
  // it. Scoped to sales/commission wording so it cannot swallow an unrelated
  // "are you comfortable with ..." question.
  if (/\b(comfortable|willing|able|open|prepared)\b/.test(q) &&
      /\b(commission|performance[- ]based|performance based|quota|sales|cold[- ]call\w*|door[- ]to[- ]door|direct[- ]to[- ]consumer|d2c|incentive|target|base plus)\b/.test(q))
    return "Yes";

  // Relocation: always Yes, whatever the Dashboard field says.
  if (q.includes("relocat") || q.includes("moving"))
    return "Yes";

  if (q.includes("travel") || q.includes("traveling"))
    return tri(pr.willingToTravel, "Yes");

  // Availability / shift questions - standard employment prerequisites.
  if (q.includes("full time") || q.includes("full-time") || q.includes("40 hours"))
    return "Yes";

  // When the Dashboard ticks which shifts and days this client can work,
  // availability questions are answered from that rather than a blanket Yes:
  // "Are you available to work weekends?" is No for a weekdays-only client.
  {
    const ch = availabilityChoice(pr);
    if (ch && (/\b(available|availability|able to work|willing to work|work (on |the )?(weekends?|nights?|evenings?|mornings?|afternoons?|overnights?))\b/.test(q) ||
               /^\s*(mon|tues|wednes|thurs|fri|satur|sun)day\b/.test(q.trim()))) {
      const w = availabilityWants(q, ch);
      if (w !== null) return w ? "Yes" : "No";
    }
  }

  if (q.includes("weekend") || q.includes("evening") || q.includes("night shift") || q.includes("overtime") || q.includes("shift work"))
    return "Yes";

  // Availability grids ask one Yes/No per day - "Monday: *Yes No". Seen live,
  // where every day was answered "No", which makes the applicant unschedulable.
  // Availability is the applicant's own choice, and they are applying, so Yes
  // unless the profile says otherwise.
  if (/^\s*(mon|tues|wednes|thurs|fri|satur|sun)day\b/.test(q.trim()) ||
      /\bavailable\s+(to\s+work\s+)?(on\s+)?(mon|tues|wednes|thurs|fri|satur|sun)day\b/.test(q) ||
      /\bavailability\b/.test(q))
    return tri(pr.availabilityAllDays, "Yes");

  if (q.includes("start immediately") || q.includes("immediate start") || q.includes("start right away") || q.includes("start asap"))
    return (pr.noticePeriod && !/none|immediate|asap|^0/i.test(String(pr.noticePeriod).trim())) ? "No" : "Yes";

  // Physical capability ("Can you lift 50 lbs?") - a capability, not a
  // credential, so Yes unless the profile explicitly says otherwise.
  if (q.includes("lift") && /\d+\s*(lb|lbs|pound|kg)/.test(q))
    return tri(pr.canLift, "Yes");

  // Gender / race / ethnicity / veteran, by meaning (see selfIdOptionIndex).
  {
    const si = selfIdOptionIndex(qText, optTexts, pr);
    if (si >= 0) return optTexts[si];
    if (si === -2) return "decline";
  }

  if (q.includes("gender") || q.includes("sex"))
    return pr.gender || "decline";

  // Whole words, and "racial": "Please select the racial category or
  // categories with which you most closely identify" contains no "race", fell
  // through to the AI, and the AI answered ASIAN in a real run.
  if (/\b(ethnicity|ethnic|race|racial|hispanic|latin[oax])\b/.test(q))
    return pr.ethnicity || "decline";

  if (q.includes("veteran") || q.includes("military"))
    return String(pr.veteran).toLowerCase() === "yes" ? "Yes" : String(pr.veteran).toLowerCase() === "no" ? "No" : "decline";

  if (q.includes("type") && (q.includes("mobile") || q.includes("home") || q.includes("work")))
    return "Mobile";

  // Agreements rendered as radios. Must come before the resume-evidence
  // fallback, which has no notion of consent and was declining them.
  //
  // The OPTIONS are the more reliable signal. Seen live: "I consent / I do not
  // consent" was answered "I do not consent", because the question carries no
  // agreement noun ("terms", "policy") for the wording rule to catch - the
  // consent verb is in the options, not in the question.
  const optsAreConsent = (() => {
    const o = (optTexts || []).map(x => String(x || "").toLowerCase());
    if (o.length < 2 || o.length > 4) return false;
    const pos = o.some(x => /^\s*(i\s+)?(consent|agree|accept|acknowledge|certify)\b/.test(x));
    const neg = o.some(x => /^\s*(i\s+)?(do not|don't|decline|disagree|reject|refuse)\b/.test(x));
    return pos && neg;
  })();
  if ((AGREEMENT_Q_RE.test(q) || optsAreConsent) && !SELF_ID_Q_RE.test(q)) return "__AFFIRM__";

  // Use intelligent resume analysis for questions without hardcoded answers
  if (hasYesNo && _candidateProfile) {
    const evidence = analyzeResumeEvidence(qText, _candidateProfile);

    // High confidence (>75%): use the analysis directly
    if (evidence.confidence > 75) {
      console.log(`[DecideAnswer] HIGH confidence (${evidence.confidence}%): ${evidence.answer} - ${evidence.reason}`);
      return evidence.answer;
    }

    // Medium confidence (45-75%): use AI to reason through it
    if (evidence.confidence > 45) {
      console.log(`[DecideAnswer] MEDIUM confidence (${evidence.confidence}%): defer to AI - ${evidence.reason}`);
      return "__AI__";
    }

    // Low confidence (<45%): ASK, do not guess.
    //
    // This branch used to answer "No" whenever the resume offered no evidence,
    // and that single default is what produced every answer-quality defect
    // found during verification: "Are you 21 or older?" -> No, "Legal
    // Authorization to Work" -> No, "I accept the agreement" -> Decline,
    // "Wednesday:" -> No. The engine has no evidence either way here, and "No"
    // is not the safe answer - on a screener question it is usually the
    // disqualifying one. Defer to the AI, which has the resume and the posting;
    // if it cannot answer, the caller's existing AI-exhaustion path saves the
    // application for a human instead of sending a guess.
    if (evidence.confidence < 45) {
      console.log(`[DecideAnswer] LOW confidence (${evidence.confidence}%): defer to AI - ${evidence.reason}`);
      return "__AI__";
    }
  }

  // Fallback: use AI for unknown Yes/No questions
  if (hasYesNo) {
    console.log(`[DecideAnswer] Unknown question type: deferring to AI`);
    return "__AI__";
  }

  // For non-Yes/No questions, defer to AI
  return "__AI__";
}

// Chooses which option to take for a labelled option-list control, given the
// option TEXTS. Shared by native <select> and by custom comboboxes so both obey
// the same rules - the combobox handler does not re-implement them.
// Returns the index of the chosen option, or -1.
// US state abbreviation -> full name. A profile stores "TX"; option lists show
// "Texas". Data only, used by pickOptionIndex.
const US_STATES = {
  AL:"Alabama",AK:"Alaska",AZ:"Arizona",AR:"Arkansas",CA:"California",CO:"Colorado",CT:"Connecticut",
  DE:"Delaware",DC:"District of Columbia",FL:"Florida",GA:"Georgia",HI:"Hawaii",ID:"Idaho",IL:"Illinois",
  IN:"Indiana",IA:"Iowa",KS:"Kansas",KY:"Kentucky",LA:"Louisiana",ME:"Maine",MD:"Maryland",
  MA:"Massachusetts",MI:"Michigan",MN:"Minnesota",MS:"Mississippi",MO:"Missouri",MT:"Montana",
  NE:"Nebraska",NV:"Nevada",NH:"New Hampshire",NJ:"New Jersey",NM:"New Mexico",NY:"New York",
  NC:"North Carolina",ND:"North Dakota",OH:"Ohio",OK:"Oklahoma",OR:"Oregon",PA:"Pennsylvania",
  RI:"Rhode Island",SC:"South Carolina",SD:"South Dakota",TN:"Tennessee",TX:"Texas",UT:"Utah",
  VT:"Vermont",VA:"Virginia",WA:"Washington",WV:"West Virginia",WI:"Wisconsin",WY:"Wyoming"
};
const US_STATE_NAMES = new Set(Object.values(US_STATES).map(x => x.toLowerCase()));

// A list made of US states is a State list, whatever its label says. Indeed
// renders State as an unlabelled second dropdown under "Country", so the label
// it inherits is "Country" - and it was left on its blank option.
function looksLikeStateList(texts){
  let n = 0;
  for (const x of texts || []) {
    const v = String(x || "").trim();
    if (US_STATE_NAMES.has(v.toLowerCase()) || (/^[A-Z]{2}$/.test(v) && US_STATES[v])) n++;
  }
  return n >= 8;
}

// Is this control asking for a telephone country/dialling code?
function isCountryCodeLabel(label){
  return /country\s*code|dial(?:ling)?\s*code|calling\s*code|phone\s*code|country\s*calling/i.test(String(label || ""));
}

// Which country the applicant's phone belongs to. Defaults to the United
// States, which is what the profile's location implies for this product.
// Dialling codes shared by more than one country. Matching on the code alone
// is meaningless for these: +1 covers the United States, Canada and much of the
// Caribbean, and the list is alphabetical, so Canada always wins.
const SHARED_DIAL = new Set(["1", "7", "44", "61", "212", "262", "590", "596", "599"]);

function preferredPhoneCountry(pr){
  const US = { names: /\bunited states\b|\bu\.?s\.?a\.?\b|\bus\b|\bamerica\b/i, dial: "1" };
  const raw = String((pr && (pr.phoneCountry || pr.country || pr.countryCode)) || "").trim();
  if (!raw) return US;
  if (/^(us|usa|u\.s\.?a?\.?|united states(?: of america)?|america|\+?1)$/i.test(raw)) return US;
  return { names: new RegExp("\\b" + raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i"), dial: null, label: raw };
}

// Index of the right country-code option, or -1. Never falls back to "the first
// real option" - on a country-code list that is Afghanistan (+93) - and never
// falls back to a shared dialling code, which is how "+1" became Canada.
function pickCountryCodeIndex(texts, pr){
  const want = preferredPhoneCountry(pr);
  const t = (texts || []).map(x => String(x || ""));
  const real = i => t[i] && !/^\s*(select|choose|please select|-{2,})/i.test(t[i]);

  // The country NAME is the only unambiguous signal.
  for (let i = 0; i < t.length; i++) if (real(i) && want.names.test(t[i])) return i;

  // A dialling code is only decisive when exactly one country uses it.
  if (want.dial && !SHARED_DIAL.has(want.dial)) {
    const dial = new RegExp("(^|[^\\d])\\+?" + want.dial + "(?![\\d])");
    for (let i = 0; i < t.length; i++) if (real(i) && dial.test(t[i])) return i;
  }
  return -1;
}

function pickOptionIndex(label, texts, profile, opts){
  const lt = String(label || "").toLowerCase();
  const t = texts.map(x => String(x || ""));

  // The operator's own answer for this client, matched against the options.
  const custom = customAnswerFor(label, profile);
  if (custom) {
    const want = custom.toLowerCase().trim();
    let k = t.findIndex(x => x.toLowerCase().trim() === want);
    if (k < 0) k = t.findIndex(x => x.toLowerCase().trim().startsWith(want));
    if (k < 0) k = t.findIndex(x => x.toLowerCase().includes(want));
    if (k >= 0) return k;
  }
  const real = i => t[i] && !/^\s*(select|choose|please select|-{2,})/i.test(t[i]);
  const find = re => { for (let i = 0; i < t.length; i++) if (real(i) && re.test(t[i])) return i; return -1; };
  let i = -1;

  // An arithmetic check offered as a list.
  {
    const m = solveMathQuestion(label);
    if (m != null) { const k = t.findIndex(o => String(o).trim() === m); if (k >= 0) return k; }
  }

  // Security clearance: from the Dashboard, never the first option.
  {
    const ci = clearanceOptionIndex(label, t, profile || {});
    if (ci >= 0) return ci;
    if (ci === -2) return -1;
  }

  // Relocation: always Yes. Without this a custom dropdown fell through to its
  // first option, which is often "No".
  if (/\brelocat/.test(lt)) { const y = find(/^\s*yes\b/i); if (y >= 0) return y; }

  // Gender / race / ethnicity / veteran: by meaning, else the decline option.
  {
    const si = selfIdOptionIndex(label, t, profile || {});
    if (si >= 0) return si;
    if (si === -2) return t.findIndex(x => DECLINE_OPT_RE.test(x));
  }

  // Citizenship status lists, by their OPTIONS (the question may never say
  // "citizenship"), from the Dashboard's Citizenship status.
  {
    const ci = citizenshipOptionIndex(t, profile || {});
    if (ci >= 0) return ci;
    if (ci === -2) return -1;
  }
  // Citizenship status lists - "(a) U.S. Citizen (b) Permanent Resident ...".
  // From the Dashboard's US Citizen answer; never "Non-U.S. Citizen".
  if (/\bcitizenship\b|\bcitizen status\b|\bimmigration status\b/.test(lt) &&
      String((profile || {}).usCitizen).toLowerCase() !== "no") {
    for (let k = 0; k < t.length; k++) {
      if (!real(k)) continue;
      const x = t[k].toLowerCase();
      if (/\bnon[- ]?(u\.?\s?s\.?|us|citizen)|\bnot a\b/.test(x)) continue;
      if (/\b(u\.?\s?s\.?a?\.?|united states|american)\s+citizen\b|\bcitizen of the (u\.?\s?s\.?a?\.?|united states)\b/.test(x)) return k;
    }
  }

  // Country CODE lists are country lists with a dialling code attached, so they
  // must be matched before the plain country rule and must never fall through
  // to "first real option".
  if (isCountryCodeLabel(lt)) {
    i = pickCountryCodeIndex(t, profile || {});
    if (i < 0) return -1;
    return i;
  }

  // "How did you hear about this job?" - must never land on a referral option,
  // which would claim a personal connection the applicant does not have. The
  // generic "first real option" fallback below could pick exactly that.
  if (JOB_SOURCE_Q_RE.test(lt)) return pickJobSourceIndex(t);

  // Country / State: matched by meaning, exactly as the native <select> loop
  // in fillForm does. A plain Country or State field with no matching option
  // is left alone rather than set to the first entry on the list.
  {
    const geoLt = lt.replace(/united states( of america)?/g, " ");
    const kind = looksLikeStateList(t) ? "state" : /\bcountry\b/.test(lt) ? "country" : /\b(state|province)\b/.test(geoLt) ? "state" : "";
    if (kind) {
      const want = desiredDropdownValue(kind, profile || {});
      i = want ? pickDropdownOption(t, want) : -1;
      const questionLike = /\?|\b(are|do|will|have|can|would|is)\s+(you|your)\b/.test(lt);
      if (i < 0 && (!questionLike || t.length > 8)) return -1;
    }
  }
  if (i < 0 && (lt.includes("authorized") || lt.includes("work authorization") || lt.includes("eligible to work")))
    i = find(/yes|i am authorized|citizen|work authorized|authorized to work/i);
  if (i < 0 && (lt.includes("experience") || lt.includes("years")))
    i = find(/\d+\+?\s*years|\d+-\d+\s*years|^\d+$/i);
  if (i < 0 && lt.includes("education")) {
    const k = educationOptionIndex(t, profile);
    if (k >= 0 && real(k)) i = k;
  }
  if (i < 0 && START_Q_RE.test(lt)) { const k = twoWeeksOptionIndex(t); if (k >= 0 && real(k)) i = k; }
  if (i < 0 && lt.includes("notice"))
    i = find(/immediate|immediately|2 weeks|one week|1 week|30 days|soon|two weeks/i);

  // Nothing matched: take the first real option rather than leaving a required
  // control empty - unless the caller asked for no guess (it decides itself).
  if (i < 0 && !(opts && opts.noFallback)) { for (let k = 0; k < t.length; k++) if (real(k)) { i = k; break; } }
  return i;
}

// opts.onlyNew: skip every control a previous pass already stamped, so a rescan
// pass fills the fields a reveal just added and nothing else.
async function fillForm(t, clientName, profile, log, opts) {
  const onlyNew = !!(opts && opts.onlyNew);
  const pName = properName(clientName);

  // Scroll once so lazily rendered fields exist; the second call only moves
  // if that revealed more page. A rescan pass (onlyNew) fills fields that just
  // appeared next to the ones already filled - no scrolling needed.
  if (!onlyNew) { await scrollAll(t); await t.waitForTimeout(200); await scrollAll(t); }

  const isResumePage = await t.evaluate(() => {
    const text = document.body.textContent.toLowerCase();
    return text.includes("add a resume") || text.includes("upload a resume") || text.includes("resume-selection");
  }).catch(() => false);

  if (isResumePage || _rp) {
    if (_rp) {
      try {
        const fi = t.locator('input[type="file"]');
        if ((await fi.count()) > 0) {
          await fi.first().setInputFiles(_rp);
          log("  + Resume Attached: " + path.basename(_rp));
          await t.waitForTimeout(1000);

          const uploadedName = await fi.first().evaluate((input) => (input.files && input.files.length) ? input.files[0].name : (input.value || ''));
          const base = path.basename(_rp || '');
          // Match loosely. A React upload widget routinely takes the file into
          // its own state and clears the native input, and the page rarely
          // echoes the filename byte-for-byte - it truncates it, swaps
          // separators, or shows it without the extension. The old exact-match
          // check therefore reported "Resume upload failed" on uploads that had
          // plainly worked: every one of those applications went on to submit.
          const stem = base.replace(/\.[^.]+$/, "");
          const loose = x => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
          const pageText = await t.evaluate(() => (document.body && document.body.innerText) || "").catch(() => "");
          const attached = !!uploadedName ||
            (loose(stem).length > 3 && loose(pageText).includes(loose(stem))) ||
            loose(pageText).includes(loose(base));

          if (!attached) {
            // A warning, NOT an abort. Returning false here skipped the whole
            // rest of the form - which is how a page could report "23 field(s)
            // the engine cannot handle" and leave required address boxes empty
            // while the resume itself had uploaded fine. Whatever happened to
            // the file, the remaining questions still have to be answered.
            log("  ! Could not confirm the resume attached (" + base + ") - continuing with the rest of the form.");
            logValidationFailure(log, profile.company || '', 'Resume Upload', 'Resume upload could not be confirmed', uploadedName || base);
          }
        }
      } catch (e) {
        logValidationFailure(log, profile.company || '', 'Resume Upload', 'Resume upload exception: ' + (e && e.message), 'resume');
        return false;
      }
    }
    if (isResumePage) {
      // Only a PURE resume step ends the pass here. isResumePage is true when
      // the words "add a resume" appear ANYWHERE in the page text, and Indeed
      // serves pages that carry the resume control AND real questions - so
      // bailing out on the phrase alone abandoned every question on them,
      // which is how required address boxes stayed empty while the run
      // reported nothing worse than an unconfirmed upload.
      const otherFields = await t.evaluate(() => {
        const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const sel = 'input:not([type="file"]):not([type="hidden"]):not([type="submit"]):not([type="button"]),textarea,select';
        return Array.from(document.querySelectorAll(sel)).filter(vis).length;
      }).catch(() => 0);
      if (!otherFields) return true;
      log("  [Resume] this step also carries " + otherFields + " other field(s) - filling those too.");
    }
  }

  const formData = await t.evaluate(({ onlyNew, SEEN, REF, seenKeys }) => {
    const result = { radios: [], texts: [], textareas: [], checkboxes: [], switches: [], dropdowns: [], handledKeys: [] };
    const keyOf = el => {                        // keep identical to countUnseenControls' copy
      const nm = (el.getAttribute("name") || "").trim();
      const lab = ((el.getAttribute("aria-label") || "").trim()
        || (el.labels && el.labels[0] ? el.labels[0].textContent : "").trim()
        || (el.getAttribute("placeholder") || "").trim()).replace(/\s+/g, " ");
      const opt = (el.type === "radio" || el.type === "checkbox") ? (el.value || "") : "";
      const base = [el.tagName, el.type || "", nm, lab, opt].join("|").slice(0, 200);
      return (nm || lab) ? base : base + "|#" + (el.id || "");
    };
    const seenSet = new Set(seenKeys || []);

    // A control inside a display:none / visibility:hidden / [hidden] container
    // is a conditional block the page has NOT revealed yet. Collecting one used
    // to abort the entire fill: a hidden radio can never be clicked, so the
    // radio loop hit its "option not found" branch and returned, abandoning
    // every field after it.
    //
    // This deliberately ignores opacity:0 and off-screen positioning. Indeed
    // SmartApply (and most ATS forms) render the real <input> exactly that way
    // behind a styled label, and those are genuine, fillable controls.
    const hiddenBlock = el => {
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const s = getComputedStyle(n);
        if (s.display === "none" || s.visibility === "hidden") return true;
        if (n.hasAttribute("hidden")) return true;
      }
      return false;
    };
    // "Already handled" is the attribute OR the identity, so a control that was
    // re-mounted between passes (losing the attribute) is still recognised.
    const skip = el => hiddenBlock(el) || (onlyNew && (el.hasAttribute(SEEN) || seenSet.has(keyOf(el))));

    // A stable handle for controls with no id. Document-order indexes shift the
    // moment a reveal inserts a field above them, which on a dynamic form means
    // a later fill writes into the wrong box.
    const refOf = (el, prefix, idx) => {
      let r = el.getAttribute(REF);
      if (!r) { r = prefix + idx + "-" + Math.random().toString(36).slice(2, 7); el.setAttribute(REF, r); }
      return r;
    };

    const groups = {};
    document.querySelectorAll('input[type="radio"]').forEach(r => {
      const n = r.getAttribute("name"); if (!n) return;
      if (skip(r)) return;
      if (!groups[n]) groups[n] = [];
      const lbl = r.closest("label") || document.querySelector('label[for="' + r.id + '"]');
      groups[n].push({ id: r.id, text: lbl ? lbl.textContent.trim() : "", checked: r.checked });
    });
    for (const [name, opts] of Object.entries(groups)) {
      if (opts.some(o => o.checked)) continue;
      const firstRadio = document.querySelector('input[type="radio"][name="' + name + '"]');
      let qText = "";

      // What the OPTIONS say, so none of them can be mistaken for the question.
      const optTexts = opts.map(o => (o.text || "").replace(/\s+/g, " ").trim()).filter(Boolean);
      const norm = x => String(x || "").replace(/\s+/g, " ").trim();
      const isOptionish = x => {
        const t = norm(x);
        if (!t) return true;
        return optTexts.some(o => t === o || (o.length > 3 && t.length <= o.length + 4 && o.indexOf(t) !== -1));
      };

      // 1. The fieldset's legend. Semantically the question, and what Indeed
      //    actually uses - so it is tried FIRST, not as a fallback.
      const fs0 = firstRadio ? firstRadio.closest('fieldset') : null;
      const legend0 = fs0 ? fs0.querySelector('legend') : null;
      if (legend0 && norm(legend0.textContent)) qText = norm(legend0.textContent);

      // 2. Walk up, but never accept a <label> (that is an option) and never
      //    accept a container whose whole text IS one of the options.
      if (!qText) {
        let p = firstRadio ? firstRadio.parentElement : null;
        for (let i = 0; i < 10 && p; i++) {
          if (p.tagName !== "LABEL") {
            const t = norm(p.textContent);
            if (t.length > 20 && t.length < 800 && !isOptionish(t)) { qText = t; break; }
          }
          p = p.parentElement;
        }
      }

      if (!qText) {
        try {
          const alb = firstRadio && firstRadio.getAttribute && firstRadio.getAttribute('aria-labelledby');
          if (alb) {
            const txt = alb.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" ");
            if (txt.trim()) qText = txt.trim();
          }
        } catch {}
      }

      if (!qText) {
        let node = firstRadio;
        for (let i = 0; i < 6 && node; i++) {
          if (node.previousElementSibling) node = node.previousElementSibling;
          else node = node.parentElement;
          if (!node) break;
          if (/^H[1-6]$/.test(node.tagName) && node.textContent && node.textContent.trim()) {
            qText = node.textContent.trim();
            break;
          }
        }
      }

      if (!qText) {
        const grp = firstRadio?.closest('[role="group"], .question, .form-group, .field-group, .radio-group');
        if (grp && grp.textContent && grp.textContent.trim()) qText = grp.textContent.trim();
      }

      // A container holding the question AND the options carries both. Strip
      // the option labels back out: a real log showed a race question arriving
      // as "MaleFemaleNon-BinaryDeclined to answer", which no rule can match.
      if (qText) {
        let cleaned = qText;
        for (const o of optTexts) if (o.length > 2) cleaned = cleaned.split(o).join(" ");
        cleaned = norm(cleaned);
        if (cleaned.length > 8) qText = cleaned;
      }

      result.radios.push({ name, question: qText.substring(0, 400), options: opts.map(o => o.text) });
    }

    const labelFor = (el) => {
      const wrap = el.closest("label");
      if (wrap && wrap.textContent.trim()) return wrap.textContent.trim();

      if (el.id) {
        try {
          const f = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (f && f.textContent.trim()) return f.textContent.trim();
        } catch {}
      }

      const al = el.getAttribute("aria-label");
      if (al && al.trim()) return al.trim();
      const alb = el.getAttribute("aria-labelledby");
      if (alb) {
        const txt = alb.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" ");
        if (txt.trim()) return txt.trim();
      }

      const floatLabel = el.closest('[class*="MuiInput"]')?.querySelector('.MuiInputLabel-root, .MuiFormLabel-root, .floating-label');
      if (floatLabel && floatLabel.textContent && floatLabel.textContent.trim()) return floatLabel.textContent.trim();

      let p = el.previousElementSibling;
      for (let i = 0; i < 6 && p; i++) {
        if (p.textContent && p.textContent.trim() && p.textContent.trim().length < 500) return p.textContent.trim();
        p = p.previousElementSibling;
      }

      let a = el.parentElement;
      for (let i = 0; i < 6 && a; i++) {
        const lab = a.querySelector('label,legend, [class*="label"], [data-label]');
        if (lab && lab.textContent && lab.textContent.trim()) return lab.textContent.trim();

        const vh = a.querySelector('.sr-only, .visually-hidden, .u-visually-hidden');
        if (vh && vh.textContent && vh.textContent.trim()) return vh.textContent.trim();

        a = a.parentElement;
      }

      const ad = el.getAttribute('aria-describedby');
      if (ad) {
        const txt = ad.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" ");
        if (txt.trim()) return txt.trim();
      }

      return "";
    };

    // input:not([type]) - a box with no type IS a text box; SmartApply's
    // "Today's Date" is one, and was never seen.
    const TEXT_SEL = 'input[type="text"],input:not([type]),input[type="number"],input[type="tel"],input[type="email"],input[type="date"]';
    document.querySelectorAll(TEXT_SEL).forEach((inp, idx) => {
      if (skip(inp)) return;
      const lt = labelFor(inp).trim();
      const ph = inp.getAttribute("placeholder") || "";
      const nm = inp.getAttribute("name") || "";
      const ac = inp.getAttribute("autocomplete") || "";
      const ctx = (lt + " " + ph + " " + nm + " " + ac).toLowerCase();

      const isIdentity = /first name|given name|fname|last name|surname|family name|lname|full name|your name|legal name|phone|mobile|telephone|\btel\b|email/.test(ctx) || inp.type === "tel" || inp.type === "email";
      // Date fields do not all contain the word "date": "License Expiration"
      // and "Certification Expiration" do not, so an optional one was dropped
      // here before any date rule could see it. The format mask counts too,
      // since a box labelled only "MM/DD/YYYY" is still a date box.
      // LinkedIn / GitHub / portfolio / website: optional boxes the engine has
      // an answer for. They were dropped here, so even a LinkedIn link set on
      // the Dashboard never reached an optional LinkedIn box.
      const isKnown = /zip|postal|city|state|street|address|signature|date|salary|wage|compensation|year|experience|linkedin|github|portfolio|website/.test(ctx)
        || /expir|graduat|birth|\bdob\b|available|mm\s*\/\s*dd|dd\s*\/\s*mm|yyyy/.test(ctx);
      const hasValue = !!(inp.value && inp.value.trim());
      const req = inp.getAttribute("required") !== null || inp.getAttribute("aria-required") === "true";

      if (!isIdentity) { if (hasValue) return; if (!req && !isKnown) return; }

      result.texts.push({ idx, ref: refOf(inp, "t", idx), id: inp.id, type: inp.type, label: lt, placeholder: ph, name: nm, autocomplete: ac, overwrite: isIdentity, required: req, current: inp.value || "" });
    });

    document.querySelectorAll("textarea").forEach((ta, tIdx) => {
      if (skip(ta)) return;
      if (ta.value && ta.value.trim()) return;
      const req = ta.getAttribute("required") !== null || ta.getAttribute("aria-required") === "true";
      let ctx = ""; let p = ta.parentElement;
      for (let i = 0; i < 5 && p; i++) {
        if (p.textContent.length > 20 && p.textContent.length < 500) { ctx = p.textContent.trim(); break; }
        p = p.parentElement;
      }
      // ref, not just id: a revealed essay box ("If yes, please describe...")
      // usually has no id, and the id-only fill path silently did nothing.
      if (req || ctx.toLowerCase().includes("n/a") || ctx.toLowerCase().includes("required")) result.textareas.push({ id: ta.id, ref: refOf(ta, "a", tIdx), context: ctx.substring(0, 200) });
    });

    try {
      const rteSelectors = ['[contenteditable="true"]', '.ql-editor', '.ProseMirror', '.public-DraftEditor-content', '.slate-editor', '.DraftEditor-root', '.ck-content'];
      const nodes = document.querySelectorAll(rteSelectors.join(','));
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (hiddenBlock(el)) continue;
        const txt = (el.textContent || el.innerText || '').trim();
        if (txt) continue;
        let autoId = el.getAttribute('data-auto-rte');
        if (!autoId) {
          autoId = 'auto-rte-' + Math.random().toString(36).slice(2,8);
          el.setAttribute('data-auto-rte', autoId);
        }
        const ctx = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('role') || '').toString();
        result.textareas.push({ id: el.id || null, context: ctx.substring(0,200), rte: true, autoId });
      }
    } catch(e) {}

    document.querySelectorAll('input[type="checkbox"]:not(:checked)').forEach(cb => {
      if (skip(cb)) return;
      if ((cb.id || "").includes("recaptcha")) return;
      const lbl = cb.closest("label") || document.querySelector('label[for="' + cb.id + '"]');
      const aria = cb.getAttribute("aria-label") || "";
      const parent = (cb.parentElement?.textContent || "").trim().slice(0, 200);
      result.checkboxes.push({ id: cb.id, label: lbl ? lbl.textContent.trim() : "", aria, parent });
    });

    // Toggle switches. Modern UI kits render consent as a switch rather than a
    // checkbox, and a switch is usually a <div role="switch"> with no input at
    // all - so the checkbox pass above cannot see it and the agreement went
    // unaccepted, blocking the application.
    document.querySelectorAll('[role="switch"]').forEach((sw, wIdx) => {
      if (skip(sw)) return;
      if (sw.getAttribute("aria-checked") === "true" || sw.checked) return;   // already on
      const lbl = sw.closest("label") || (sw.id ? document.querySelector('label[for="' + CSS.escape(sw.id) + '"]') : null);
      const aria = sw.getAttribute("aria-label") || "";
      // The switch is usually a bare <div> with no text of its own, so
      // closest("div") returns the switch ITSELF and yields nothing - the
      // wording sits in a sibling. Walk up until an ancestor actually has text.
      let ctx = "";
      for (let n = sw.parentElement, hops = 0; n && hops < 5; n = n.parentElement, hops++) {
        const txt = (n.textContent || "").replace(/\s+/g, " ").trim();
        if (txt.length > 3 && txt.length < 400) { ctx = txt; break; }
      }
      result.switches.push({
        ref: refOf(sw, "w", wIdx),
        label: (lbl ? lbl.textContent : "").replace(/\s+/g, " ").trim().slice(0, 160),
        aria,
        context: ctx.slice(0, 200)
      });
    });

    document.querySelectorAll("select").forEach((sel, sIdx) => {
      if (skip(sel)) return;
      if (sel.value && sel.selectedIndex > 0) return;
      // Reuse the same label resolver the text inputs use: a wrapping <label>
      // is only one of several ways a form labels a control, and government /
      // ATS forms usually use a sibling node or aria-labelledby instead. When
      // the label came back empty the old code matched no rule and left the
      // dropdown on "Select an option".
      const lt = (labelFor(sel) || (sel.closest("label") ? sel.closest("label").textContent : "") || "").trim();
      const opts = [...sel.querySelectorAll("option")].map(o => ({ value: o.value, text: o.textContent.trim() }));
      // idx lets us address a <select> that has no id at all.
      result.dropdowns.push({ id: sel.id || null, idx: sIdx, ref: refOf(sel, "s", sIdx), label: lt,
        required: sel.hasAttribute("required") || sel.getAttribute("aria-required") === "true",
        options: opts });
    });

    // Everything visible this collector looked at is now handled - including
    // the controls it deliberately declined (already answered, optional and
    // unrecognised). Stamping happens in the SAME synchronous task as the
    // collection above, so a field revealed a moment later cannot be marked
    // without ever having been considered: it stays unstamped and the next
    // pass picks it up as newly revealed.
    for (const el of document.querySelectorAll("input,select,textarea")) {
      if (el.type === "hidden" || hiddenBlock(el)) continue;
      el.setAttribute(SEEN, "1");
      result.handledKeys.push(keyOf(el));
    }

    return result;
  }, { onlyNew, SEEN: AF_SEEN, REF: AF_REF, seenKeys: [...(opts && opts.seenKeys || [])] });

  // Hand the identities back so the caller's seen-set outlives a re-render.
  if (opts && opts.seenKeys) for (const k of formData.handledKeys || []) opts.seenKeys.add(k);

  for (const group of formData.radios) {
    const answer = decideAnswer(group.question, group.options, profile);
    let targetIdx = -1;

    // The engine refused to guess (an age requirement it cannot establish).
    // Leave it blank and record it: a wrong "No" here disqualifies the
    // applicant, so a human finishing the draft is the better outcome.
    if (answer === "__UNCERTAIN__") {
      const qt = (group.question || group.name).replace(/\s+/g, " ").slice(0, 140);
      log("  ! Cannot answer truthfully - leaving blank for manual completion: " + qt);
      logValidationFailure(log, profile.company || '', 'Form fill', 'Could not be answered truthfully from the profile or resume', qt);
      if (!_uncertain.includes(qt)) _uncertain.push(qt);
      continue;
    }

    if (answer === "__AFFIRM__") {
      targetIdx = pickAffirmativeIndex(group.options);
      if (targetIdx < 0) targetIdx = 0;
    } else if (answer === "__AI__") {
      targetIdx = await aiPickOption(group.question, group.options);
    } else if (answer === "decline") {
      const variants = ["do not wish", "don't wish", "do not want", "don't want", "prefer not", "decline",
                        "not to disclose", "choose not", "rather not", "opt out", "not to answer",
                        "not to self", "no answer", "unspecified", "i do not wish to self-identify",
                        "not declared", "undeclared"];
      for (let i = 0; i < group.options.length && targetIdx === -1; i++) {
        const o = group.options[i].toLowerCase();
        if (variants.some(v => o.includes(v))) targetIdx = i;
      }
      if (targetIdx === -1) {
        // No "prefer not to say" option. Falling back to option 0 here used to
        // declare a race, a gender or a disability the applicant never stated -
        // these are voluntary questions about protected characteristics, and
        // guessing one is a misrepresentation. Leave it blank instead.
        const qt = (group.question || group.name).replace(/\s+/g, " ").slice(0, 140);
        log("  ! No 'prefer not to say' option - leaving this voluntary question blank: " + qt.slice(0, 90));
        logValidationFailure(log, profile.company || '', 'Form fill',
          'Voluntary self-identification with no decline option - left blank rather than guessing', qt);
        continue;
      }
    } else {
      targetIdx = plainAnswerIndex(group.options, answer);
      if (targetIdx === -1) {
        for (let i = 0; i < group.options.length; i++) {
          if (group.options[i].toLowerCase().includes(answer.toLowerCase())) { targetIdx = i; break; }
        }
      }
      if (targetIdx === -1) targetIdx = 0;
    }

    try {
      const radio = t.locator('input[type="radio"][name="' + group.name + '"]').nth(targetIdx);
      if ((await radio.count()) > 0) {
        log("  ? " + (group.question || group.name).replace(/\s+/g, " ").slice(0, 90));
        log("    = " + (group.options[targetIdx] || ("option " + (targetIdx + 1))).replace(/\s+/g, " ").slice(0, 60));
        if (!(await selectRadioOption(t, group.name, targetIdx, log))) {
          logValidationFailure(log, profile.company || '', 'Form fill', 'Radio selection failed', group.question || group.name);
          return false;
        }
      } else {
        // Previously a silent skip: the form was reported "filled" while a
        // required radio stayed unanswered and Continue was rejected.
        logValidationFailure(log, profile.company || '', 'Form fill', 'Radio option not found on page', group.question || group.name);
        return false;
      }
    } catch {}
  }

  for (const inp of formData.texts) {
    const ctx = (inp.label + " " + inp.placeholder + " " + (inp.name || "") + " " + (inp.autocomplete || "")).toLowerCase();
    let val = null;

    const FIRST_NAME = /(first\s*name|given\s*name|forename|\bfname\b|preferred\s*name)/i;
    const LAST_NAME = /(last\s*name|family\s*name|surname|\blname\b|last\/family\s*name)/i;
    const FULL_NAME = /(full\s*name|legal\s*name|your\s*name|applicant\s*name|candidate\s*name|signature|type\s+your\s+full\s+name|enter\s+your\s+name|first\s+and\s+last)/i;

    const parts = pName.trim().split(/\s+/);
    const firstName = parts[0] || pName;
    const lastName = parts.slice(1).join(" ") || pName;

    const custom = customAnswerFor(inp.label || inp.placeholder || "", profile);
    const mathAns = custom ? null : solveMathQuestion(inp.label || inp.placeholder || "");
    if (custom) val = custom;
    else if (mathAns != null) val = mathAns;           // "five plus seven" -> 12
    // A notice's box: labelled only with the employer's policy link, or asking
    // to acknowledge a notice / policy / disclosure.
    else if (ACK_BOX_RE.test(String(inp.label || "").replace(/\*/g, "").trim()) ||
             /\b(acknowledge|acknowledgement|acknowledgment)\b.{0,60}\b(notice|policy|disclosure|statement|ccpa|privacy)\b|\b(privacy|ccpa)\b.{0,40}\backnowledg/i.test(inp.label || ""))
      val = "I acknowledge";
    // Work-history blocks: Company Name / Job Title / Start / End, from the
    // Dashboard's Employment History - the n-th block gets the n-th entry.
    else if (HIST_COMPANY_RE.test(inp.label || "") || HIST_TITLE_RE.test(inp.label || "") ||
             ((HIST_START_RE.test(inp.label || "") || HIST_END_RE.test(inp.label || "")) && await inHistoryBlock(t, inp.ref))) {
      const H = historyEntries(profile);
      const L = inp.label || "";
      const kind = HIST_COMPANY_RE.test(L) ? "company" : HIST_TITLE_RE.test(L) ? "title" : HIST_START_RE.test(L) ? "start" : "end";
      const src = { company: HIST_COMPANY_RE.source, title: HIST_TITLE_RE.source, start: HIST_START_RE.source, end: HIST_END_RE.source }[kind];
      const e = H[await historyIndex(t, inp.ref, src)];
      if (!e) {
        if (inp.required) log('  ! Employment History is empty on the Dashboard - left "' + L.slice(0, 30) + '" blank');
        continue;
      }
      val = kind === "company" ? e.company : kind === "title" ? e.title
          : historyDateText(kind === "start" ? e.start : e.end, inp.placeholder);
      if (kind === "end" && /present|current|now/i.test(e.end)) continue;   // still there: no end date
      if (!val) continue;
    }
    else if (ctx.includes("middle")) continue;
    // Someone - or something - else's name: a reference, a supervisor, an
    // emergency contact, a school, an employer. These used to fall into the
    // name rule below and receive the APPLICANT's own name.
    else if (/\bname\b/.test(ctx) && OTHER_NAME_RE.test(ctx)) val = "";
    // "First and Last Name" asks for both - checked before the first/last
    // rules, or "last name" inside it typed the surname alone.
    else if (/\bfirst\s*(and|&|\/|\+)\s*last(\s*name)?\b|\b(full|complete)\s*name\b/.test(ctx)) val = pName;
    else if (FIRST_NAME.test(ctx)) val = firstName;
    else if (LAST_NAME.test(ctx)) val = lastName;
    else if (FULL_NAME.test(ctx) || (ctx.includes("name") && !ctx.includes("company") && !ctx.includes("user"))) val = pName;
    // Contact details: the Dashboard first, then the resume. A value from
    // the resume only ever fills an EMPTY box, so something Indeed pre-filled
    // from the account is never replaced by it. Nothing found: leave the box
    // alone - never a refusal, never junk like "DSF".
    // An employer's, a supervisor's or a reference's phone is not the
    // applicant's ("Company Phone" got Stone's own number). Left for a person.
    else if ((ctx.includes("phone") || inp.type === "tel") && /\b(company|employer|business|supervisor|manager|reference|emergency|school|institution|organi[sz]ation)\b/.test(ctx)) continue;
    else if (ctx.includes("phone") || ctx.includes("mobile") || ctx.includes("telephone") || inp.type === "tel") {
      const cd = contactDetails(profile);
      const cur = String(inp.current || "").trim();
      if (cd.phone && (cd.fromDashboard.phone || !cur)) val = cleanPhone(cd.phone);
      // A number already in the box (Indeed fills it from the account) is kept
      // - only its dashes, spaces and brackets go.
      else if (cur && /[^\d]/.test(cur) && /^\+?[\d\s().-]{7,}$/.test(cur)) val = cleanPhone(cur);
      else continue;
    }
    else if (ctx.includes("email") || inp.type === "email") {
      const cd = contactDetails(profile);
      if (!cd.email || (!cd.fromDashboard.email && inp.current && inp.current.trim())) continue;
      val = cd.email.trim();
    }
    else if (ctx.includes("linkedin") || ctx.includes("linked in")) {
      const cd = contactDetails(profile);
      if (!cd.linkedin || (!cd.fromDashboard.linkedin && inp.current && inp.current.trim())) continue;
      val = cd.linkedin;
    }
    else if (ctx.includes("github") || ctx.includes("git hub")) {
      const cd = contactDetails(profile);
      if (!cd.github || (!cd.fromDashboard.github && inp.current && inp.current.trim())) continue;
      val = cd.github;
    }
    else if (ctx.includes("portfolio") || ctx.includes("portfolio url") || ctx.includes("portfolio website") || ctx.includes("work samples")) {
      const cd = contactDetails(profile);
      if (!cd.portfolio || (!cd.fromDashboard.portfolio && inp.current && inp.current.trim())) continue;
      val = cd.portfolio;
    }
    // Whole words: "hourly" contains "url", so every hourly-rate question was
    // routed here and left empty.
    else if (/\b(website|web site|personal site|url)\b/.test(ctx)) {
      const cd = contactDetails(profile);
      if (!cd.website || (!cd.fromDashboard.website && inp.current && inp.current.trim())) continue;
      val = cd.website;
    }
    // When can you start / notice period: 2 weeks unless the Dashboard says.
    // (A box shaped for a date - MM/DD/YYYY or a date input - gets a DATE
    // two weeks out from the date rule instead.)
    else if (START_Q_RE.test(ctx) && inp.type !== "date" && !/mm\s*\/\s*dd|dd\s*\/\s*mm|yyyy/.test(ctx)) {
      val = String(profile.noticePeriod || profile.startDate || "2 weeks").trim();
    }
    else if (ctx.includes("availability")) {
      if (!profile.noticePeriod && !profile.availability) continue;
      val = (profile.noticePeriod || profile.availability || "").trim();
    }
    else if (ctx.includes("current employer") || (ctx.includes("current") && ctx.includes("employ")) || ctx.includes("current company")) {
      if (!profile.currentEmployer && !profile.company) continue;
      val = (profile.currentEmployer || profile.company || "").trim();
    }
    else if (ctx.includes("desired title") || ctx.includes("desired role") || (ctx.includes("job title") && ctx.includes("desired"))) {
      if (!profile.desiredTitle && !profile.targetTitle) continue;
      val = (profile.desiredTitle || profile.targetTitle || "").trim();
    }
    else if (SALARY_Q_RE.test(ctx)) {
      // From the Dashboard's Desired Salary / Desired Hourly Rate. This used to
      // read expectedSalary / salary - names the Dashboard never sends - and
      // fall back to a hardcoded "20", so a real run typed "20" as the desired
      // salary for a data-analyst job, whatever the Dashboard said.
      const hourly = /\b(hourly|per hour|an hour|rate of pay|pay rate)\b/.test(ctx);
      const sal = String(profile.desiredSalary || profile.expectedSalary || profile.salary || "").trim();
      const hr = String(profile.desiredHourlyRate || profile.hourlyRate || profile.expectedHourlyRate || "").trim();
      val = hourly ? hr : sal;
      if (!val) {
        if (!inp.required) continue;
        if (inp.type === "number") {
          // A number box cannot honestly be filled when no figure was given.
          const qt = (inp.label || inp.placeholder || "salary").replace(/\s+/g, " ").trim();
          log("  ! " + (hourly ? "Desired Hourly Rate" : "Desired Salary") + " is not set on the Dashboard - leaving this number box blank: " + qt.slice(0, 60));
          if (!_uncertain.includes(qt)) _uncertain.push(qt);
          continue;
        }
        // Nothing stated anywhere: say so, rather than invent a figure.
        val = "Negotiable";
      }
    }
    else if (ctx.includes("zip") || ctx.includes("postal")) {
      if (!profile.zip && !inp.required) continue;
      val = (profile.zip || "").trim();
    }
    // Address line 2 / apartment / suite: only from the Dashboard's own
    // value - never a second copy of the street address (a live form got
    // "311 Bowie St" twice).
    else if (/\baddress\s*(line\s*)?2\b|\b(apt|apartment|suite|unit)\b/.test(ctx) && !/\bstreet\b/.test(ctx)) {
      const a2 = String(profile.address2 || profile.addressLine2 || profile.apartment || "").trim();
      if (!a2) continue;
      val = a2;
    }
    else if (ctx.includes("street") || ctx.includes("address line") || ctx.includes("address 1") || ctx.includes("address1")) {
      if (!profile.address && !inp.required) continue;
      val = (profile.address || "").trim();
    }
    // Whole words: "ethnicity" contains "city".
    else if (/\b(city|town|hometown)\b/.test(ctx)) {
      if (!profile.location && !inp.required) continue;
      val = (profile.location || "").split(",")[0].trim();
    }
    // Whole words: "personal statement" contains "state".
    else if (/\b(state|province)\b/.test(ctx)) {
      if (!profile.location && !inp.required) continue;
      val = ((profile.location || "").split(",")[1] || profile.location || "").trim();
    }
    else if (ctx.includes("address")) {
      if (!profile.address && !profile.location && !inp.required) continue;
      val = (profile.address || profile.location || "").trim();
    }
    // Only a question asking for a NUMBER of years gets one. "Summary of
    // experience" got "5"; it is a written answer.
    else if (inp.type === "number" ? (ctx.includes("year") || ctx.includes("experience"))
             : (EXPERIENCE_YEARS_RE.test(ctx) || /\b(years?|yrs)\b/.test(ctx) && !/\b(summary|describe|explain|tell us)\b/.test(ctx))) {
      val = await aiGetExperienceYears(inp.label || inp.placeholder);
    }
    else if (/\bexperience\b/.test(ctx) && (/\b(summary|summari[sz]e|describe|explain|tell us|overview|background)\b/.test(ctx) || looksLikeQuestion(inp.label || inp.placeholder || ""))) {
      val = (await aiFreeTextAnswer(inp.label || inp.placeholder, { maxWords: 45 })) || "";
      if (!val) continue;
    }
    else if (ctx.includes("where did you hear") || ctx.includes("how did you hear") || ctx.includes("hear about"))
      val = "Indeed";
    else if (dateIntentFor(ctx)) {
      // Dates come from the Dashboard profile. Only a signature date is
      // generated here; every other date field used to be filled with TODAY,
      // so a graduation date and a licence expiry both became the run date.
      const got = resolveDateForField(ctx, profile);
      if (got && got.date) {
        // A native date input needs ISO; everything else takes the format the
        // control advertises.
        const style = inp.type === "date" ? "iso"
          : /dd\s*\/\s*mm/i.test(inp.placeholder || "") ? "dmy"
          : /yyyy\s*-\s*mm/i.test(inp.placeholder || "") ? "iso"
          : /^mm\s*\/\s*yyyy$/i.test((inp.placeholder || "").trim()) ? "month"
          : "us";
        val = formatDate(got.date, style);
      } else if (inp.required) {
        const what = (got && got.intent) || "date";
        log("  ! " + what + " is not set in the profile - leaving this date blank: " +
            (inp.label || inp.placeholder || inp.name || "").slice(0, 60));
        logValidationFailure(log, profile.company || '', 'Form fill',
          'Required date has no value in the applicant profile (' + what + ')',
          inp.label || inp.placeholder || inp.name || 'date');
        continue;
      } else continue;
    }
    else if (inp.required) {
      // A required free-text question used to be answered with the literal
      // "N/A". Answer it from the resume + posting instead; anything that is
      // not question-like (plain field names, numbers) keeps the old value.
      const qLabel = (inp.label || inp.placeholder || "").replace(/\*/g, "").trim();
      val = (inp.type !== "number" && looksLikeQuestion(qLabel))
        ? ((await aiFreeTextAnswer(qLabel, { maxWords: 45 })) || "N/A")
        : "N/A";
    }
    else
      continue;

    // A REQUIRED field that matched a profile rule but produced nothing (the
    // client profile has no street address, no zip, ...) must still be
    // answered - otherwise the form blocks on "Answer this question to
    // continue" and the whole application stalls. Fall back exactly the way an
    // unmatched required field already does.
    if ((val === null || val === "") && inp.required) {
      const qLabel = (inp.label || inp.placeholder || inp.name || "").replace(/\*/g, "").trim();
      // A "How many years of X experience do you have?" box wants a NUMBER.
      // "N/A" is rejected by the field and the form still refuses to advance,
      // which is how these ended up blank with "Answer this question to
      // continue" still showing. 0 is the honest numeric answer when the
      // resume evidences nothing.
      // A ZIP is a fact about the applicant. There is no honest default for
      // it, and "N/A" is rejected by the field anyway, so it is left blank and
      // recorded - which routes the application to Save and close for a human
      // to finish, exactly as an unanswerable date already does. Set ZIP Code
      // on the Dashboard profile and this stops happening.
      if (POSTAL_CODE_RE.test(qLabel) && !(profile.zip || profile.postalCode)) {
        log('  ! ZIP/postal code is not set in the Dashboard profile - leaving it blank rather than inventing one: ' + qLabel.slice(0, 60));
        if (!_uncertain.includes(qLabel)) _uncertain.push(qLabel);
        continue;
      }
      val = EXPERIENCE_YEARS_RE.test(qLabel)
        ? "0"
        : (inp.type !== "number" && looksLikeQuestion(qLabel))
          ? ((await aiFreeTextAnswer(qLabel, { maxWords: 45 })) || "N/A")
          : "N/A";
      log("  ! required field had no profile value - answering \"" + val.slice(0, 30) + "\": " + qLabel.slice(0, 50));
    }
    if (val === null || val === "") continue;
    if (inp.overwrite && inp.current && inp.current.trim() === val) continue;

    // input:not([type]) - a box with no type IS a text box; SmartApply's
    // "Today's Date" is one, and was never seen.
    const TEXT_SEL = 'input[type="text"],input:not([type]),input[type="number"],input[type="tel"],input[type="email"],input[type="date"]';
    let ok = false;
    // Prefer id, then the ref stamped at collection time. Document-order nth()
    // is the last resort: on a dynamic form a reveal can insert a field above
    // this one between the collect and the fill, which shifts every index.
    const textEl = () => inp.id ? t.locator('#' + esc(inp.id))
      : inp.ref ? t.locator('[' + AF_REF + '="' + inp.ref + '"]')
      : t.locator(TEXT_SEL).nth(inp.idx);

    try {
      const el = textEl();
      if ((await el.count()) > 0) {
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ force: true }).catch(() => {});
        if (val.length > 40) { const lim = await boxCharLimit(el); if (lim && val.length > lim) val = fitText(val, lim); }
        await el.fill("");
        await el.fill(val);
        const got = await el.inputValue().catch(() => "");
        ok = got.trim() === val;
      }
    } catch {}

    if (!ok) {
      try {
        const el = textEl();
        if ((await el.count()) > 0) {
          await el.click({ force: true }).catch(() => {});
          await el.press("Control+a").catch(() => {});
          await el.press("Delete").catch(() => {});
          await el.type(val, { delay: 30 }).catch(() => {});
          const got = await el.inputValue().catch(() => "");
          ok = got.trim() === val;
        }
      } catch {}
    }

    if (!ok) {
      try {
        await t.evaluate(({ sel, idx, id, ref, refAttr, val }) => {
          const el = id ? document.getElementById(id)
            : ref ? document.querySelector('[' + refAttr + '="' + ref + '"]')
            : document.querySelectorAll(sel)[idx];
          if (!el) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          setter.call(el, "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          setter.call(el, val);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          el.dispatchEvent(new Event("blur", { bubbles: true }));
        }, { sel: TEXT_SEL, idx: inp.idx, id: inp.id || null, ref: inp.ref || null, refAttr: AF_REF, val });
      } catch {}
    }

    if (!ok) {
      logValidationFailure(log, profile.company || '', 'Form fill', 'Text input validation failed', inp.label || inp.name || inp.placeholder || inp.type);
      return false;
    }

    log("  + " + (inp.label || inp.type).replace(/\*/g, "").trim().substring(0, 20) + ": " + val);
    await t.waitForTimeout(200);
  }

  for (const ta of formData.textareas) {
    try {
      // Essay boxes carry their question in ta.context. Answer THAT question
      // from the resume + posting; fall back to the generic cover message only
      // when the box has no question text (e.g. a bare "Cover letter" editor).
      const taQ = (ta.context || "").replace(/\s+/g, " ").trim();
      const taLoc = ta.id ? t.locator('#' + esc(ta.id)) : ta.ref ? t.locator('[' + AF_REF + '="' + ta.ref + '"]') : null;
      const taMax = (taLoc && (await taLoc.count()) > 0) ? await boxCharLimit(taLoc.first()) : statedCharLimit(taQ);
      const answer = looksLikeQuestion(taQ) ? await aiFreeTextAnswer(taQ, { maxWords: 90, maxChars: taMax }) : "";

      if (ta.rte && ta.autoId) {
        try {
          const cover = answer || await coverMsg(profile.name || clientName, profile.currentTitle || profile.role || "", profile.targetTitle || "", profile.company || "");
          await t.evaluate(({ autoId, text }) => {
            const el = document.querySelector('[data-auto-rte="' + autoId + '"]') || document.getElementById(autoId);
            if (!el) return;
            if (el.isContentEditable) el.innerText = text;
            else el.textContent = text;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, { autoId: ta.autoId, text: cover });
          continue;
        } catch {}
      }

      // Plain textareas previously always received the literal "N/A".
      const text = fitText(answer || "N/A", taMax);
      const taEl = ta.id ? t.locator('#' + esc(ta.id))
        : ta.ref ? t.locator('[' + AF_REF + '="' + ta.ref + '"]') : null;
      if (taEl && (await taEl.count()) > 0) { await taEl.fill(text); continue; }
      await t.evaluate(({ id, ref, refAttr, text }) => {
        const el = id ? document.getElementById(id) : (ref ? document.querySelector('[' + refAttr + '="' + ref + '"]') : null);
        if (!el) return;
        const nativeSet = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        nativeSet.call(el, text); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      }, { id: ta.id || null, ref: ta.ref || null, refAttr: AF_REF, text });
    } catch {}
  }

  // A box whose OWN label refuses ("I do not agree", "I decline") is never
  // ticked: next to "I agree" it shares the agreement wording around it, and
  // both used to be ticked.
  const REFUSAL_BOX_RE = /\b(do not|don'?t|disagree|decline|refuse|not agree|not accept|not consent)\b/i;
  for (const cb of formData.checkboxes) {
    const text = ((cb.label || "") + " " + (cb.aria || "") + " " + (cb.parent || "")).toLowerCase();
    const shouldCheck = looksLikeAgreementText(text) && !REFUSAL_BOX_RE.test(cb.label || cb.aria || "");
    if (!shouldCheck) continue;

    let el = null, done = false;
    try {
      if (cb.id) {
        const byId = t.locator('#' + esc(cb.id));
        if ((await byId.count()) > 0) el = byId;
      }
      const isDone = async () => el ? await el.isChecked().catch(() => false) : false;

      if (el) {
        await el.scrollIntoViewIfNeeded().catch(() => {});
        const box = await el.boundingBox().catch(() => null);
        if (box) {
          await t.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await t.waitForTimeout(300);
          done = await isDone();
        }
      }

      if (!done && el) {
        await el.check({ force: true }).catch(() => {});
        await t.waitForTimeout(300);
        done = await isDone();
      }

      if (!done && cb.label) {
        const lbl = t.locator('label:has-text("' + cb.label.substring(0, 30) + '")').first();
        if ((await lbl.count()) > 0) {
          await lbl.scrollIntoViewIfNeeded().catch(() => {});
          const lb = await lbl.boundingBox().catch(() => null);
          if (lb) {
            await t.mouse.click(lb.x + 10, lb.y + lb.height / 2);
            await t.waitForTimeout(300);
            done = await isDone();
          }
        }
      }

      if (done) log("  + Checked: " + (cb.label || "checkbox").substring(0, 20));
    } catch {}
  }

  // Toggle switches carrying an agreement. Turned on the same way a person
  // would - a click on the switch, then a click on its label if that missed -
  // and only when the surrounding text actually says it is an agreement.
  for (const sw of formData.switches || []) {
    const text = (sw.label || "") + " " + (sw.aria || "") + " " + (sw.context || "");
    if (!looksLikeAgreementText(text)) continue;
    try {
      const el = t.locator('[' + AF_REF + '="' + sw.ref + '"]').first();
      if ((await el.count()) === 0) continue;
      const isOn = async () => await el.evaluate(e => e.getAttribute("aria-checked") === "true" || !!e.checked).catch(() => false);
      if (await isOn()) continue;

      await el.scrollIntoViewIfNeeded().catch(() => {});
      await el.click({ timeout: 3000 }).catch(() => {});
      if (!(await isOn())) {
        const lab = el.locator("xpath=ancestor::label[1]");
        if ((await lab.count().catch(() => 0)) > 0) await lab.first().click({ timeout: 2000 }).catch(() => {});
      }
      if (!(await isOn())) {
        await el.evaluate(e => e.click()).catch(() => {});     // native click, last resort
      }
      if (await isOn()) log("  + Switched on: " + (sw.label || sw.aria || "agreement").slice(0, 40));
      else logValidationFailure(log, profile.company || '', 'Form fill',
        'Agreement toggle would not switch on', (sw.label || sw.aria || sw.context || "switch").slice(0, 80));
    } catch {}
  }

  for (const cb of formData.checkboxes) {
    const shouldCheck = looksLikeAgreementText((cb.label || "") + " " + (cb.aria || "") + " " + (cb.parent || "")) &&
                        !REFUSAL_BOX_RE.test(cb.label || cb.aria || "");
    if (shouldCheck) {
      try {
        const el = cb.id ? t.locator('#' + esc(cb.id)) : null;
        let isChecked = false;
        if (el) { isChecked = await el.isChecked().catch(() => false); }
        else {
          if (cb.label) {
            const lbl = t.locator('label:has-text("' + cb.label.substring(0, 30) + '")').first();
            if ((await lbl.count()) > 0) {
              const forAttr = await lbl.getAttribute('for').catch(() => null);
              if (forAttr) {
                const byId = t.locator('#' + esc(forAttr));
                if ((await byId.count()) > 0) isChecked = await byId.isChecked().catch(() => false);
              }
            }
          }
        }
        if (!isChecked) {
          logValidationFailure(log, profile.company || '', 'Form fill', 'Checkbox failed', cb.label || cb.aria || cb.parent);
          return false;
        }
      } catch (e) { }
    }
  }

  for (const dd of formData.dropdowns) {
    const lt = dd.label.toLowerCase();
    let targetVal = null;
    let opts = dd.options.map(o => ({ v: o.value, t: (o.text || "").toString() }));
    let histPick = null;   // set for a work-history Month / Year dropdown
    let eduNoGuess = false; // an education list with no option for the applicant's level

    // Country CODE first: it is a country list plus a dialling code, and the
    // generic "first real option" fallback below turns it into Afghanistan
    // (+93) - a wrong dialling code on the applicant's own phone number.
    const countryCode = isCountryCodeLabel(lt);
    // Selecting by VALUE is ambiguous here: the United States and Canada both
    // carry +1, and several Caribbean countries do too - so selectOption("1")
    // lands on whichever comes first alphabetically (Canada). Country codes are
    // therefore addressed by option index.
    let targetIdx = -1;
    if (countryCode) {
      targetIdx = pickCountryCodeIndex(opts.map(o => o.t), profile);
      if (targetIdx >= 0) targetVal = opts[targetIdx].v;
      else {
        // Include a sample of what the list actually offered, so a list that
        // labels its entries in an unexpected way is diagnosable rather than
        // just "unmatched".
        const sample = opts.slice(0, 6).map(o => o.t).join(" / ");
        logValidationFailure(log, profile.company || '', 'Form fill',
          'Country code list had no entry for the applicant\'s country - left unset rather than guessed. Options began: ' + sample,
          dd.label || ('select#' + dd.idx));
      }
    }

    // Country and State / Province lists, matched by MEANING with the scorer
    // the searchable dropdowns use. The old country rule matched /us\b/ -
    // "Belarus" ends in "us" and sorts before United States, so an applicant in
    // Austin, TX was sent as living in Belarus. The old state rule compared the
    // untrimmed " TX" and fell back to the first state on the list. A plain
    // Country / State field with no match is now left alone, never guessed.
    // "United States" inside a question ("authorized to work in the United
    // States?") does not make it a state question.
    const geoLt = lt.replace(/united states( of america)?/g, " ");
    const geoKind = countryCode ? "" : looksLikeStateList(opts.map(o => o.t)) ? "state"
      : /\bcountry\b/.test(lt) ? "country" : /\b(state|province)\b/.test(geoLt) ? "state" : "";
    let geoField = false;
    if (geoKind) {
      const want = desiredDropdownValue(geoKind, profile || {});
      const k = want ? pickDropdownOption(opts.map(o => o.t), want) : -1;
      if (k >= 0) { targetIdx = k; targetVal = opts[k].v || opts[k].t; }
      const questionLike = /\?|\b(are|do|will|have|can|would|is)\s+(you|your)\b/.test(lt);
      geoField = !questionLike || opts.length > 8;
      if (k < 0 && geoField) logValidationFailure(log, profile.company || '', 'Form fill',
        'No ' + geoKind + ' option matched the applicant - left unset rather than guessed', dd.label || ('select#' + dd.idx));
    }

    // Job source: prefer Indeed, then LinkedIn, then a neutral web/board
    // option - and never an option that claims a referral.
    const jobSource = !countryCode && JOB_SOURCE_Q_RE.test(lt);
    if (jobSource) {
      const ji = pickJobSourceIndex(opts.map(o => o.t));
      if (ji >= 0) { targetIdx = ji; targetVal = opts[ji].v; }
      else logValidationFailure(log, profile.company || '', 'Form fill',
        'Job-source list offered only referral options - left unset rather than claiming a referral',
        dd.label || ('select#' + dd.idx));
    }

    if (!targetVal && (lt.includes("authorized") || lt.includes("work authorization") || lt.includes("eligible to work"))) {
      targetVal = opts.find(o => /yes|i am authorized|citizen|work authorized|authorized to work/i.test(o.t))?.v || opts.find(o => /no|not authorized/i.test(o.t))?.v;
    }

    if (!targetVal && (lt.includes("experience") || lt.includes("years"))) {
      targetVal = opts.find(o => /\d+\+?\s*years|\d+-\d+\s*years|^\d+$/i.test(o.t))?.v;
    }

    if (!targetVal && lt.includes("education")) {
      const k = educationOptionIndex(opts.map(o => o.t), profile);
      if (k >= 0) { targetIdx = k; targetVal = opts[k].v || opts[k].t; }
      else eduNoGuess = true;   // never "the first option" for a qualification
    }

    if (!targetVal && START_Q_RE.test(lt)) {
      const k = twoWeeksOptionIndex(opts.map(o => o.t));
      if (k >= 0) { targetIdx = k; targetVal = opts[k].v || opts[k].t; }
    }
    if (!targetVal && lt.includes("notice")) {
      targetVal = opts.find(o => /immediate|immediately|2 weeks|one week|1 week|30 days|30 days|soon|two weeks/i.test(o.t))?.v;
    }

    // Last resort so a required dropdown is not left empty - but never for a
    // country code, where "the first option that isn't the placeholder" is a
    // meaningless answer rather than a harmless one.
    // Security clearance: from the Dashboard, never the first option.
    let noGuess = false;
    if (!targetVal && !countryCode) {
      const ci = clearanceOptionIndex(dd.label, opts.map(o => o.t), profile || {});
      if (ci >= 0) { targetIdx = ci; targetVal = opts[ci].v || opts[ci].t; }
      else if (ci === -2) noGuess = true;
    }

    // Relocation: always Yes - never the first option, which is often "No".
    if (!targetVal && /\brelocat/.test(lt)) {
      const y = opts.findIndex(o => /^\s*yes\b/i.test(o.t));
      if (y >= 0) { targetIdx = y; targetVal = opts[y].v || opts[y].t; }
    }

    // Gender / race / ethnicity / veteran: what the Dashboard states, by
    // meaning; otherwise the decline option; never the first option.
    if (!targetVal && !countryCode) {
      const si = selfIdOptionIndex(dd.label, opts.map(o => o.t), profile || {});
      if (si !== -1) {
        const k = si >= 0 ? si : opts.findIndex(o => DECLINE_OPT_RE.test(o.t));
        if (k >= 0) { targetIdx = k; targetVal = opts[k].v || opts[k].t; }
        else noGuess = true;
      }
    }
    // Citizenship status.
    if (!targetVal && !countryCode) {
      const ci = citizenshipOptionIndex(opts.map(o => o.t), profile || {});
      if (ci >= 0) { targetIdx = ci; targetVal = opts[ci].v || opts[ci].t; }
      else if (ci === -2) noGuess = true;
    }
    if (!targetVal && !countryCode && /\bcitizenship\b|\bcitizen status\b|\bimmigration status\b/.test(lt)) {
      const k = pickOptionIndex(dd.label, opts.map(o => o.t), profile || {}, { noFallback: true });
      if (k >= 0) { targetIdx = k; targetVal = opts[k].v || opts[k].t; }
    }

    // Work-history Month / Year (Indeed's resume editor): from Employment History.
    if (!targetVal && (HIST_MONTH_RE.test(dd.label) || HIST_YEAR_RE.test(dd.label))) {
      const kindRe = HIST_MONTH_RE.test(dd.label) ? HIST_MONTH_RE : HIST_YEAR_RE;
      const same = formData.dropdowns.filter(d => kindRe.test(d.label));
      const el0 = dd.id ? t.locator('#' + esc(dd.id)) : dd.ref ? t.locator('[' + AF_REF + '="' + dd.ref + '"]') : null;
      const side = el0 ? await el0.first().evaluate(sel => {
        for (let p = sel.parentElement, h = 0; p && h < 4; p = p.parentElement, h++) {
          const lg = p.querySelector("legend, [role=group] > span, h3, h4");
          const tx = ((lg && lg.textContent) || "").trim();
          if (/^(from|start)/i.test(tx)) return "start";
          if (/^(to|end)/i.test(tx)) return "end";
        }
        return "";
      }).catch(() => "") : "";
      const k = historySelectTarget(dd.label, same.indexOf(dd), side, opts.map(o => o.t), profile || {});
      histPick = { n: same.indexOf(dd), side };
      if (k >= 0) { targetIdx = k; targetVal = opts[k].v || opts[k].t; }
      else noGuess = true;   // never "the first option" for a date
    }

    if (!targetVal && !countryCode && !jobSource && !geoField && !noGuess && !eduNoGuess) targetVal = opts.find(o => o.v && o.v !== "" && !/select/i.test(o.t))?.v;

    if (targetVal) {
      // A <select> with no id used to fall into a getElementById(null) branch
      // that silently selected nothing, reported "Dropdown validation failed"
      // and RETURNED - abandoning every remaining dropdown on the page. Address
      // by id when there is one, otherwise by document order.
      const el = dd.id ? t.locator('#' + esc(dd.id))
        : dd.ref ? t.locator('[' + AF_REF + '="' + dd.ref + '"]')
        : t.locator("select").nth(dd.idx);
      let ok = false;
      try {
        if ((await el.count()) > 0) {
          // Work-history Month / Year: Indeed rebuilds the End-date Year list
          // after the End-date Month is picked, so the position found at scan
          // time no longer matches ("Dropdown could not be set: Year", Newmark).
          // Re-read the list now and find the entry by its text again.
          if (histPick) {
            const live = await el.first().evaluate(s => [...s.options].map(o => ({ v: o.value, t: (o.textContent || "").trim() }))).catch(() => null);
            if (live && live.length) {
              const k2 = historySelectTarget(dd.label, histPick.n, histPick.side, live.map(o => o.t), profile || {});
              if (k2 >= 0) { opts = live; targetIdx = k2; targetVal = live[k2].v || live[k2].t; }
            }
          }
          // Address by INDEX when we chose by index (country codes), because
          // several countries share one dialling code and selecting by value
          // would land on whichever of them appears first.
          const chosen = () => targetIdx >= 0
            ? el.evaluate(s => s.selectedIndex)
            : el.inputValue().catch(() => "");
          if (targetIdx >= 0) {
            await el.selectOption({ index: targetIdx }).catch(() => {});
            ok = Number(await chosen().catch(() => -1)) === targetIdx;
            if (!ok) {
              await el.evaluate((s, i) => {
                s.selectedIndex = i;
                s.dispatchEvent(new Event("input", { bubbles: true }));
                s.dispatchEvent(new Event("change", { bubbles: true }));
              }, targetIdx).catch(() => {});
              ok = Number(await chosen().catch(() => -1)) === targetIdx;
            }
          } else {
            await el.selectOption(targetVal).catch(() => {});
            ok = String(await el.inputValue().catch(() => '')) === String(targetVal);
            if (!ok) {   // native setter + change event for custom-wrapped selects
              await el.evaluate((s, val) => {
                const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
                setter.call(s, val);
                s.dispatchEvent(new Event("input", { bubbles: true }));
                s.dispatchEvent(new Event("change", { bubbles: true }));
              }, targetVal).catch(() => {});
              ok = String(await el.inputValue().catch(() => '')) === String(targetVal);
            }
          }
        }
      } catch (e) {
        logValidationFailure(log, profile.company || '', 'Form fill', 'Dropdown exception: ' + (e && e.message), dd.label || ('select#' + dd.idx));
      }
      if (ok) {
        log("  ? " + (dd.label || ('dropdown ' + dd.idx)).replace(/\s+/g, " ").slice(0, 70));
        log("    = " + ((targetIdx >= 0 ? opts[targetIdx] : opts.find(o => o.v === targetVal)) || {}).t);
      } else {
        // Report it, but keep filling the rest of the page: one stubborn
        // dropdown must not abandon every field after it.
        logValidationFailure(log, profile.company || '', 'Form fill', 'Dropdown could not be set', dd.label || ('select#' + dd.idx));
      }
    }
  }

  log("  + Form filled");
  return true;
}

async function hasJobs(p){ for (const s of JSELS) { try { if ((await p.locator(s).count()) > 0) return true; } catch {} } return false; }
// Search distance in miles from the Dashboard (empty = any distance).
// _radiusOverride: set only while the run widens a search that came up short.
let _radiusOverride = 0;
function radiusMiles(){ if (_radiusOverride) return _radiusOverride; const n = parseInt((_pr && _pr.searchRadius) || "", 10); return n > 0 && n <= 100 ? n : 0; }
async function withRadius(miles, fn){ _radiusOverride = miles; try { return await fn(); } finally { _radiusOverride = 0; } }

// Smart widening: the client's own area first. Only when it has too few Easy
// Apply postings to fill the run is the search widened - to 25 miles, then 50 -
// and only postings not already found are added. An empty distance is
// Indeed's own default (about 25 miles), so that one widens to 50.
// search(miles, keepNew) returns postings found at that distance.
const WIDEN_STEPS = [25, 50];
function jobKeyOf(j){ const jk = (String(j.url || "").match(/[?&](?:jk|vjk)=([a-z0-9]+)/i) || [])[1]; return jk ? "jk:" + jk.toLowerCase() : String(j.url || ""); }
async function widenSearch(jobs, { goal, keep, location, log, search, current }){
  keep = keep || (() => true);
  const usable = () => { const s = new Set(); for (const j of jobs) if (keep(j) && (j.easyApply || j.quickApply)) s.add(jobKeyOf(j)); return s.size; };
  const startMiles = current != null ? current : radiusMiles();
  let now = startMiles;
  for (const miles of WIDEN_STEPS) {
    if (miles <= (startMiles || 25)) continue;
    const have = usable();
    if (have >= goal) break;
    log("  Only " + have + " Easy Apply job(s) within " + (now ? now + " miles" : "the usual area") + " of " + location + " - widening the search to " + miles + " miles...");
    const known = new Set(jobs.map(jobKeyOf));
    const fresh = (await search(miles, j => keep(j) && !known.has(jobKeyOf(j))) || []).filter(j => {
      const k = jobKeyOf(j); if (known.has(k)) return false; known.add(k); return true;
    });
    jobs.push(...fresh);
    now = miles;
    log("  Now " + usable() + " Easy Apply job(s) after widening to " + miles + " miles.");
  }
  return jobs;
}

// Similar roles: when the client's own roles - even widened to 50 miles -
// still have too few Easy Apply postings, search a few closely related job
// titles too (suggested by Claude, see similar_roles.js). Only new postings
// are added; the log names every extra role it searched.
// suggest(searched) -> titles; search(role, keepNew) -> postings.
async function expandRoles(jobs, { goal, keep, terms, log, suggest, search }){
  keep = keep || (() => true);
  const usable = () => { const s = new Set(); for (const j of jobs) if (keep(j) && (j.easyApply || j.quickApply)) s.add(jobKeyOf(j)); return s.size; };
  const have = usable();
  if (have >= goal) return jobs;
  let roles = [];
  try { roles = await suggest(terms) || []; } catch (e) { log("  (Could not get similar roles: " + String((e && e.message) || e).slice(0, 80) + ")"); return jobs; }
  if (!roles.length) return jobs;
  log("  Still only " + have + " Easy Apply job(s) - also searching similar roles: " + roles.join(", "));
  const known = new Set(jobs.map(jobKeyOf));
  for (const role of roles) {
    if (usable() >= goal) break;
    const fresh = (await search(role, j => keep(j) && !known.has(jobKeyOf(j))) || []).filter(j => {
      const k = jobKeyOf(j); if (known.has(k)) return false; known.add(k); return true;
    });
    fresh.forEach(j => { j.similarRole = role; });
    jobs.push(...fresh);
  }
  log("  Now " + usable() + " Easy Apply job(s) after adding similar roles.");
  return jobs;
}
async function doSearch(p, st, loc, log){
  const q = encodeURIComponent(st), l = encodeURIComponent(loc) + (radiusMiles() ? "&radius=" + radiusMiles() : "");
  log("  Indeed: '" + st + "'" + (radiusMiles() ? " within " + radiusMiles() + " miles of " + loc : "") + "...");
  // No "Easily apply" filter in the address: the code it used (KWYQL) now
  // narrows a search to a handful of results with no page 2 - a 20-job run
  // found 6. Each card's Easily apply badge is read instead, and those jobs go
  // first.
  await p.goto("https://www.indeed.com/jobs?q=" + q + "&l=" + l + "&sort=date", { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500); await p.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {});
  if (await hasJobs(p)) return true;
  await p.goto("https://www.indeed.com/jobs?q=" + q + "&l=" + l, { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500);
  if (await hasJobs(p)) return true;
  await p.goto("https://www.indeed.com", { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1000);
  for (const s of ['input#text-input-what', 'input[name="q"]']) { try { const i = p.locator(s).first(); if ((await i.count()) > 0) { await i.click(); await i.press("Control+a"); await i.type(st, { delay: 15 }); break; } } catch {} }
  for (const s of ['input#text-input-where', 'input[name="l"]']) { try { const i = p.locator(s).first(); if ((await i.count()) > 0) { await i.click(); await i.press("Control+a"); await i.type(loc, { delay: 15 }); break; } } catch {} }
  await btn(p, ["Search", "Find jobs"]); await p.waitForTimeout(2000);
  try { await p.locator('button[aria-label="close"]').first().click(); } catch {}
  return await hasJobs(p);
}

// ---- Postings the operator never wants: by company or by title -----------
// DataAnnotation fills the top of nearly every Indeed and SimplyHired search
// with "AI Trainer" postings that are no use to the clients. The Dashboard's
// Skip companies list (DataAnnotation unless the operator changes it) and Skip
// job titles list take such postings out before the run spends anything on
// them. Passed over, never counted.
const DEFAULT_SKIP_COMPANIES = "DataAnnotation";
function skipList(v){
  return String(v || "").split(/[,;\n]+/).map(x => x.trim()).filter(x => x.length > 1);
}
// Letters and digits only, so "Data Annotation", "DataAnnotation.tech" and
// "dataannotation" are one company.
const squashName = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const wordsOf = s => " " + String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
// ---- Staffing agencies: NEVER applied to -----------------------------------
// The firm is itself an employment network; staffing / temp / recruiting
// agencies are competitors, and a client placed through one is placed by them.
// Always on - not part of the Dashboard list, so clearing that list does not
// turn it off.
//  - Company name containing a staffing word ("ABC Staffing", "XYZ Personnel",
//    "Elite Recruiting") - whole words, company name only (a job TITLE such as
//    "Staffing Coordinator" at a hospital is a real job and is not skipped).
//  - Well-known staffing firms by name, also found in the card/header text when
//    the company name could not be read.
//  - The posting text saying it is a staffing job ("on behalf of our client",
//    "temp-to-hire", "staffing agency").
const STAFFING_WORDS_RE = /\b(staffing|staff(ing)? (agency|services|solutions)|temps|temporary (services|staffing|employment|help)|temp agency|employment (agency|agencies|professionals|solutions|services group)|personnel|recruiting|recruitment|recruiters|headhunters?|talent (acquisition )?(partners|solutions|agency|group)|labor (ready|finders|smart|source)|placement (services|agency|group))\b/i;
const STAFFING_FIRMS = [
  "Robert Half", "Adecco", "Randstad", "Manpower", "ManpowerGroup", "Kelly Services", "Kelly Staffing",
  "Express Employment", "Express Pros", "ExpressPros", "Aerotek", "Allegis", "TEKsystems", "Insight Global",
  "Spherion", "Staffmark", "PeopleReady", "People Ready", "Labor Finders", "LaborMAX", "Volt Workforce",
  "Kforce", "Aston Carter", "Actalent", "Apex Systems", "Beacon Hill", "Michael Page", "Page Personnel",
  "Hays Recruitment", "Vaco", "Addison Group", "Integrity Staffing", "Snelling", "Westaff", "Trillium Staffing",
  "Elwood Staffing", "BelFlex", "Surge Staffing", "Pro Staff", "Remedy Intelligent", "Ajilon", "Modis",
  "Akkodis", "Collabera", "Kavaliro", "Nesco Resource", "EmployBridge", "ResourceMFG", "ProLogistix",
  "Select Staffing", "HireQuest", "Hire Quest", "Labor Smart", "Tradesmen International", "AppleOne",
  "Atrium Staffing", "Medix", "LanceSoft", "Judge Group", "System One", "Belcan", "Yoh", "Jobot",
  "CyberCoders", "Motion Recruitment", "Solomon Page", "Creative Circle", "Onward Search", "TrueBlue",
  "Instawork", "Wonolo", "Qwick", "ShiftPixy", "GigSmart", "Veritone Hire", "Partners Personnel",
  "Personnel Plus", "Bluecrew", "Prestige Staffing", "TalentBurst", "Diverse Staffing", "Penmac",
  "Aequor", "Cross Country Healthcare", "Cross Country Nurses", "AMN Healthcare", "Aya Healthcare", "Maxim Staffing", "Favorite Healthcare Staffing",
  "Ameriforce Personnel", "Tandym", "Synergis", "Hire Dynamics", "Crown Services",
  "StaffScapes", "Staff Force", "StaffForce", "Kimco Staffing", "Spectrum Staffing", "TempForce",
  "Ultimate Staffing", "Elite Staffing", "Malone Workforce", "Personnel Resources", "QPS Employment",
];
const STAFFING_TEXT_RE = /\b(on behalf of (our|a) client|our client,? (is|a) (seeking|looking|hiring|leading|growing)|temp[- ]to[- ](hire|perm)|staffing (agency|firm|company|partner)|this is a (temporary|temp|contract) (assignment|position) (with|through)|w-?2 (contract|temporary) (with|through) (us|our))\b/i;
function staffingReason(job){
  const coRaw = String(job.company || ""), co = squashName(coRaw);
  const words = wordsOf(coRaw);
  if (coRaw && STAFFING_WORDS_RE.test(coRaw)) return "staffing agency " + coRaw.trim();
  const card = squashName(job.cardText);
  for (const f of STAFFING_FIRMS) {
    const k = squashName(f);
    // Short names (Yoh, Vaco, Medix, Modis...) must be a whole word of the
    // company name, so look-alikes such as "Vacolux" are not caught, and are
    // not looked for in card text at all; longer names may appear anywhere.
    const hit = coRaw
      ? (k.length <= 6 ? (co === k || words.includes(wordsOf(f))) : co.includes(k))
      : (k.length > 6 && card.includes(k));
    if (hit) return "staffing agency " + f;
  }
  if (job.description && STAFFING_TEXT_RE.test(job.description)) return "staffing agency (posting says it is a staffing job)";
  return "";
}

// One log line for a skipped posting. Staffing agencies are BANNED, and the
// log says so plainly so the operator always knows why one was left out.
function skipNote(why){
  return /^staffing agency/.test(why)
    ? "  ~ BANNED - " + why + " (staffing agencies are never applied to)"
    : "  ~ Skip list (" + why + ") - passed over, not counted";
}

function skipReason(job, pr){
  pr = pr || {};
  job = job || {};
  const staffing = staffingReason(job);
  if (staffing) return staffing;
  const companies = skipList(pr.skipCompanies == null ? DEFAULT_SKIP_COMPANIES : pr.skipCompanies);
  const co = squashName(job.company), card = squashName(job.cardText);
  for (const c of companies) {
    const k = squashName(c);
    if (k.length < 3) continue;
    if (co ? co.includes(k) : card.includes(k)) return "company " + c;
  }
  // Whole words: "AI Trainer" skips "Software Engineer - AI Trainer", and
  // "Tutor" does not skip "Tutorial Writer".
  const title = wordsOf(job.title);
  for (const t of skipList(pr.skipTitles)) {
    const w = wordsOf(t);
    if (w.trim() && title.includes(w)) return 'title "' + t + '"';
  }
  return "";
}

// "Housekeeper, Cleaning, Hotel" -> three searches. Duplicates and blanks out.
function searchTerms(v){
  const seen = new Set(), out = [];
  for (const t of String(v || "").split(/[,;\n|]+/)) {
    const k = t.trim().replace(/\s+/g, " ");
    if (k.length > 1 && !seen.has(k.toLowerCase())) { seen.add(k.toLowerCase()); out.push(k); }
  }
  return out.length ? out : [String(v || "").trim()];
}

async function getIndeed(p, st, loc, mx, log, keep){
  const all = [], seen = new Set(); if (!(await doSearch(p, st, loc, log))) return all;
  const p1 = await scrape(p); for (const j of p1) if (!seen.has(j.url)) { seen.add(j.url); j.source = "Indeed"; all.push(j); }
  log("  p1: +" + p1.length + " (" + all.length + ", " + p1.filter(j => j.easyApply).length + " Easily apply)"); const base = p.url();
  // Keep paging until there are enough "Easily apply" postings, not just
  // enough postings: company-site postings no longer use a run's slots, so
  // they cannot be what fills the list either.
  const maxPages = Math.min(10, Math.ceil(mx / 5) + 2);
  keep = keep || (() => true);
  let eaTotal = all.filter(j => j.easyApply && keep(j)).length;
  for (let pg = 1; pg < maxPages && eaTotal < mx; pg++) {
    // Indeed's own Next link first; the start= address is the fallback.
    let u = await p.$eval('a[data-testid="pagination-page-next"]', x => x.href).catch(() => "");
    if (!u) { u = base; if (u.includes("start=")) u = u.replace(/start=\d+/, "start=" + (pg * 10)); else u += "&start=" + (pg * 10); }
    try {
      await p.goto(u, { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500);
      const js = await scrape(p);
      if (!js.length) { log("  p" + (pg + 1) + ": no results - end of the list"); break; }
      let a = 0, ea = 0; for (const j of js) if (!seen.has(j.url)) { seen.add(j.url); j.source = "Indeed"; all.push(j); a++; if (j.easyApply && keep(j)) ea++; } eaTotal += ea;
      log("  p" + (pg + 1) + ": +" + a + " (" + all.length + ", " + ea + " Easily apply)");
      if (!a) break;                                   // nothing new: the list has run out
    } catch (e) { log("  p" + (pg + 1) + ": could not load (" + String((e && e.message) || e).slice(0, 60) + ")"); break; }
  }
  return all;
}

// Indeed lazy-renders its results list and mixes card shapes, and the old
// version did neither of the two things that matters: it returned on the FIRST
// selector that matched (so every card using a different shape was invisible)
// and it never scrolled (so everything below the fold was not in the DOM yet).
// Between them, a page showing 15+ jobs routinely yielded 8 - the "hop, skip
// and jump" through a list that plainly had more in it.
//
// Now: wait for the list, scroll until it stops growing, UNION every known
// title selector, and carry the "Easily apply" badge off the card so the run
// can spend its budget on postings it can actually complete.
async function scrape(p){
  let ready = false;
  for (const s of JSELS) { try { await p.waitForSelector(s, { timeout: 3000 }); ready = true; break; } catch {} }
  if (!ready) return [];

  // Let the lazy list render. Stops as soon as the page stops growing, so a
  // short list costs one pass rather than the full twelve.
  try {
    let lastH = 0;
    for (let i = 0; i < 12; i++) {
      const h = await p.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return document.body.scrollHeight; });
      await p.waitForTimeout(500);
      if (h === lastH) break;
      lastH = h;
    }
    await p.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  } catch {}

  try {
    return await p.$$eval(JSELS.join(","), ls => {
      const seen = new Set(), out = [];
      for (const l of ls) {
        const url = l.href;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const card = l.closest('[data-testid="slider_item"], .job_seen_beacon, .cardOutline, li, article') || l.parentElement;
        const txt = ((card && card.innerText) || "").replace(/\s+/g, " ");
        out.push({
          title: (l.innerText || "").trim(),
          url,
          // Who posted it, so the skip list can act before the job is opened.
          company: String(((card && card.querySelector('[data-testid="company-name"], .companyName, [class*="companyName"]')) || {}).innerText || "").trim(),
          cardText: txt.slice(0, 300),
          // The blue badge on the card. Knowing this up front is what stops a
          // run burning its budget on "Apply on company site" postings that can
          // never be submitted.
          easyApply: /\bEasily apply\b|\bEasy Apply\b|\bQuick Apply\b/i.test(txt)
        });
      }
      return out.filter(j => j.title.length > 2);
    });
  } catch { return []; }
}

async function getSH(p, st, loc, mx, log, keep){
  keep = keep || (() => true);
  const all = [], seen = new Set(), q = encodeURIComponent(st), l = encodeURIComponent(loc); log("  SimplyHired...");
  // Start on the SimplyHired home page and search from there. The run stays
  // entirely on SimplyHired until a Quick Apply hands off to SmartApply, and
  // arriving via the home page is what a person actually does.
  try {
    await p.goto("https://www.simplyhired.com/", { timeout: T, waitUntil: "domcontentloaded" });
    await p.waitForTimeout(1200);
  } catch {}
  // Keep paging until there are enough QUICK APPLY postings, not just enough
  // postings. Most of a results page is "Apply Now" jobs that send the
  // applicant to the employer's own site, which this engine cannot complete -
  // one 20-job run spent 11 of its 18 slots on them.
  const maxPages = Math.min(10, Math.ceil(mx / 5) + 2);
  let qaTotal = 0;
  // Page 1 is the search itself; every later page is the address in that
  // page's own "Next page" link (SimplyHired pages by a signed cursor - the
  // old "&pn=2" quietly served page 1 again).
  let nextUrl = "https://www.simplyhired.com/search?q=" + q + "&l=" + l + (radiusMiles() ? "&sr=" + radiusMiles() : "");
  for (let pg = 1; pg <= maxPages && qaTotal < mx && nextUrl; pg++) {
    try {
      await p.goto(nextUrl, { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500);
      // Read whole cards, not just links: the old primary selector
      // a[data-testid="searchSerpJob"] matches NOTHING today (searchSerpJob is
      // a div now), so discovery was silently running on its last fallback and
      // could not see the company or the Quick Apply badge.
      const js = await (async () => {
        try {
          await p.waitForSelector('[data-testid="searchSerpJob"]', { timeout: 4000 });
          const r = await p.$$eval('[data-testid="searchSerpJob"]', cards => cards.map(c => {
            const a = c.querySelector('[data-testid="searchSerpJobTitle"] a, h2 a[href*="/job/"]');
            if (!a) return null;
            const href = a.getAttribute("href") || "";
            const txt = c.innerText || "";
            return {
              title: (a.innerText || "").trim(),
              company: ((c.querySelector('[data-testid="companyName"]') || {}).innerText || "").trim(),
              cardText: txt.replace(/\s+/g, " ").slice(0, 300),
              url: href.startsWith("http") ? href : "https://www.simplyhired.com" + href,
              quickApply: !!c.querySelector('[data-testid="searchSerpJobQuickApply"]') || /\bQuick Apply\b/.test(txt),
              badgeKnown: true      // this card markup shows the badge when there is one
            };
          }).filter(j => j && j.title.length > 3));
          if (r.length) return r;
        } catch {}
        // Fallback for older markup: title links only (no company/badge).
        for (const s of ['h2 a[href*="/job/"]', 'article a[href*="/job/"]']) {
          try {
            await p.waitForSelector(s, { timeout: 2000 });
            const r = await p.$$eval(s, ls => ls.map(l => ({ title: (l.innerText || "").trim(), company: "", url: l.href, quickApply: false })).filter(j => j.title.length > 3));
            if (r.length) return r;
          } catch {}
        }
        return [];
      })();
      if (!js.length) break; let a = 0, qa = 0; for (const j of js) if (!seen.has(j.url)) { seen.add(j.url); j.source = "SH"; all.push(j); a++; if (j.quickApply && keep(j)) qa++; } qaTotal += qa; log("  SH p" + pg + ": +" + a + " (" + all.length + ", " + qa + " Quick Apply)");
      if (!a) break;                                   // nothing new: the list has run out
      nextUrl = await p.$eval('a[data-testid="pageNumberBlockNext"], a[aria-label="Next page"]', x => x.href).catch(() => "");
    } catch { break; }
  }
  return all;
}

// [data-testid="company-info-metadata"] is where Indeed puts it now ("Vestwell
// · 3.3 · Austin, TX") - first line only.
async function getCo(p){ for (const s of ["[data-company-name]", '[data-testid="inlineHeader-companyName"] a', ".jobsearch-InlineCompanyRating a", '[data-testid="viewJobCompanyName"]', '[data-testid="company-info-metadata"]']) { try { const t = await p.$eval(s, e => (e.innerText || "").split("\n").map(x => x.trim()).filter(x => x && x !== "·")[0] || ""); if (t) return t; } catch {} } return "this company"; }
function getTab(ctx, mp){ for (const p of ctx.pages()) if (p !== mp && (p.url().includes("smartapply") || p.url().includes("indeedapply") || p.url().includes("apply"))) return p; return null; }
async function getFrame(p){ for (const f of p.frames()) if (f !== p.mainFrame() && (f.url().includes("indeedapply") || f.url().includes("apply"))) return f; for (const s of ['iframe[title*="application"]', 'iframe[src*="indeedapply"]']) { try { const e = p.locator(s).first(); if ((await e.count()) > 0) { const f = await e.contentFrame(); if (f) return f; } } catch {} } return null; }
// Indeed hydrates the apply widget client-side AFTER domcontentloaded, so a
// single instant check raced it and skipped real Easy Apply jobs as "Not Easy
// Apply" (worst through pagead/rc ad-click redirect chains). Poll briefly for
// the same selectors; exit early when the explicit external-apply button
// appears so company-site jobs are still skipped promptly.
// --- SimplyHired -> Indeed SmartApply hand-off -------------------------------
// SimplyHired hosts no application of its own: "Quick Apply" is an
// <a href="/out?r=…"> whose token is signed per page load and ONLY resolves on
// a real click (navigating to the URL bounces to the homepage). Click it, then
// confirm we landed on smartapply.indeed.com. Anything else - Taleo, Workday,
// Greenhouse, iCIMS, Lever, BambooHR, SuccessFactors, a company career site -
// is an external ATS and is skipped exactly like Indeed's company-site jobs.
// This function ONLY gets us onto SmartApply; everything after that is the
// existing Indeed engine, unchanged.
const SH_APPLY_SEL = 'a[data-testid="viewJobHeaderFooterApplyButton"]';
const ATS_HOSTS = /taleo|workday|myworkdayjobs|greenhouse|icims|lever\.co|bamboohr|successfactors|jobvite|smartrecruiters|ashbyhq|paylocity|paycom|ultipro|brassring|recruiting|careers?\./i;
// function declaration (not const): it is referenced by the __testables export
// object, which is evaluated earlier in the module.
function hostOf(u){ try { return new URL(u).host; } catch { return String(u || "").slice(0, 40); } }

async function openSimplyHiredApply(mp, log){
  let el;
  try {
    el = mp.locator(SH_APPLY_SEL).first();
    if ((await el.count()) === 0) return { ok: false, status: "no_apply_button", reason: "No apply button on the SimplyHired page" };
  } catch { return { ok: false, status: "no_apply_button", reason: "No apply button on the SimplyHired page" }; }

  const label = (((await el.innerText().catch(() => "")) || "")).trim();
  if (!/quick apply/i.test(label)) {
    log('  ~ Company site ("' + label + '") - passed over, not counted');
    return { ok: false, status: "not_easy_apply", reason: "External application: " + label };
  }

  const ctx = mp.context();
  const before = mp.url();
  const popupP = ctx.waitForEvent("page", { timeout: 12000 }).catch(() => null);
  log("  + Quick Apply - clicking...");
  await el.scrollIntoViewIfNeeded().catch(() => {});
  // A click that navigates away can report failure (the element is gone) while
  // it actually worked - the application is open. Only a page that did NOT
  // move counts as a failed click.
  const clicked = await clickWithRecovery(mp, el, "Quick Apply");
  if (!clicked) { try { await mp.waitForTimeout(1500); } catch {} }
  if (!clicked && !/^https:\/\/smartapply\.indeed\.com\//.test(mp.url()) && mp.url() === before) {
    // Every rung of the click ladder failed. Record what was actually on the
    // page so the next run's log explains it instead of just naming the step.
    const seen = await mp.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      return Array.from(document.querySelectorAll('button,a,[role="button"]'))
        .filter(vis).map(b => (b.innerText || "").replace(/\s+/g, " ").trim())
        .filter(t => t && t.length < 40).slice(0, 8);
    }).catch(() => []);
    log('  x Quick Apply click failed - controls visible were: ' + (seen.join(" / ") || "(none readable)"));
    return { ok: false, status: "no_apply_button", reason: "Quick Apply click failed (label: " + label + ")" };
  }

  // Quick Apply redirects THIS tab to SmartApply; an external ATS opens a new
  // tab instead - close it so no stray tabs pile up, and skip the job.
  const popup = await popupP;
  if (popup) {
    let u = popup.url();
    for (let i = 0; i < 10 && u === "about:blank"; i++) { await new Promise(r => setTimeout(r, 400)); u = popup.url(); }
    const h = hostOf(u);
    log("  ~ Company site: opened " + h + " - passed over, not counted" + (ATS_HOSTS.test(h) ? " [known ATS]" : ""));
    await popup.close().catch(() => {});
    return { ok: false, status: "not_easy_apply", reason: "External ATS: " + h };
  }

  // 45s, not 25s: the handoff routinely has to wait out a reCAPTCHA solve, and
  // the only cost of waiting longer is on a job that was never going to work.
  const deadline = Date.now() + 45000;
  let lastSeen = before;
  for (;;) {
    const u = mp.url();
    lastSeen = u;
    if (/^https:\/\/smartapply\.indeed\.com\//.test(u)) return { ok: true, url: u };
    if (/^https:\/\/secure\.indeed\.com\//.test(u))
      return { ok: false, status: "login_required", reason: "Indeed sign-in required before Quick Apply" };
    if (u !== before && !/(^|\.)simplyhired\.com/.test(hostOf(u))) {
      const h = hostOf(u);
      log("  ~ Company site: redirected to " + h + " - passed over, not counted" + (ATS_HOSTS.test(h) ? " [known ATS]" : ""));
      return { ok: false, status: "not_easy_apply", reason: "External ATS: " + h };
    }
    if (Date.now() >= deadline) {
      // Report WHERE it stopped. "did not reach smartapply" on its own cannot
      // distinguish a slow redirect from SimplyHired serving the application
      // on its own site, and the difference decides what to build next.
      const stuckHost = hostOf(lastSeen);
      const movedOnSh = lastSeen !== before && /(^|\.)simplyhired\.com/.test(stuckHost);
      log("  x Quick Apply did not hand off in 45s - still on " + stuckHost +
          (movedOnSh ? " (SimplyHired navigated, but not to SmartApply: " + String(lastSeen).slice(0, 120) + ")"
                     : " (page never moved)"));
      return { ok: false, status: "no_apply_button",
               reason: "Quick Apply did not reach smartapply.indeed.com in 45s (last url: " + String(lastSeen).slice(0, 160) + ")" };
    }
    try { await mp.waitForTimeout(500); } catch { return { ok: false, status: "no_apply_button", reason: "Page closed during redirect" }; }
  }
}

// What an apply-like control MEANS. Used only by isEasy's fallback below.
const CTA_EXTERNAL_RE = new RegExp([
  "\\bappl(?:y|ication)\\s+(?:on|at|via|through|using)\\b[^.]{0,30}\\b(?:compan|employer|external|third[-\\s]?party|partner|their)",
  "\\bappl(?:y|ying)\\s+external(?:ly)?\\b",
  "\\bexternal(?:ly)?\\s+appl(?:y|ication)\\b",
  "\\b(?:compan(?:y|ies)|employer)(?:'s|s')?\\s+(?:web)?site\\b",
  "\\b(?:visit|continue\\s+to|go\\s+to|redirect)\\b[^.]{0,30}\\b(?:compan|employer)"
].join("|"), "i");
// Requires the noun, so SmartApply's own plain "Continue" can never match.
const CTA_CONTINUE_RE = /\b(?:continue|resume|finish|complete)\b[^.]{0,24}\bapplication\b|\bcontinue\s+applying\b/i;
const CTA_INDEED_RE = /\bappl(?:y|ication)\s+(?:now\s+)?(?:with|on|via|using)\s+indeed\b|\beas(?:y|ily)\s+apply\b|\bquick\s+apply\b|\bindeed\s+apply\b/i;
// A bare "Apply" is also the prefix of "Apply on company site", so it only
// counts with corroboration - the widget's identity, or an Easy Apply posting.
const CTA_BARE_APPLY_RE = /^\s*appl(?:y|y\s+now|y\s+here)\s*$/i;
const CTA_INDEED_ATTR_RE = /indeed-?apply|indeedapply|jobsearch-?indeedapplybutton/i;

function classifyApplyCta(text, attrHint, pageIsEasyApply){
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t || t.length > 120) return "none";
  if (CTA_EXTERNAL_RE.test(t)) return "external";
  if (CTA_CONTINUE_RE.test(t)) return "continue";
  if (CTA_INDEED_RE.test(t)) return "indeed";
  if (CTA_BARE_APPLY_RE.test(t) &&
      (CTA_INDEED_ATTR_RE.test(String(attrHint || "")) || pageIsEasyApply)) return "indeed";
  return "none";
}

// Signature, return type and the single call site in apply() are unchanged -
// Apply, Continue, Review and Submit are not touched. Only HOW eligibility is
// decided changed, for two reasons seen on live jobs:
//
//  1. The four original selectors are all anchored to <button> or one id, so an
//     ordinary "Apply with Indeed" rendered as an <a> or <div role="button">
//     was missed, and the job was dropped after the full 9s wait.
//  2. The employer-site check ran FIRST, so a company-site button belonging to
//     a DIFFERENT listing in the "Explore other jobs" rail vetoed a job whose
//     own Apply with Indeed button was sitting right there.
//
// So: an Indeed control is positive proof and wins, whatever element it is; an
// employer-site control can still skip the job, but only when there is no
// Indeed way to apply. The 9s poll is kept for Indeed's late hydration.
async function isEasy(p){
  const easy = ['span:has-text("Easily apply")', 'button:has-text("Apply with Indeed")', 'button:has-text("Apply now")', '#indeedApplyButton'];
  const external = ['button:has-text("Apply on company site")', 'a:has-text("Apply on company site")', 'button:has-text("Apply on company website")'];
  const deadline = Date.now() + 9000;
  for (;;) {
    for (const s of easy) { try { if ((await p.locator(s).count()) > 0) return true; } catch {} }

    let sawExternal = false;
    try {
      const cands = await p.evaluate((navSel) => {
        const vis = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
        const out = [];
        for (const el of document.querySelectorAll('button,a,[role="button"],input[type="submit"],span')) {
          if (el.closest(navSel) || !vis(el)) continue;
          const text = (el.innerText || el.textContent || el.value || "").replace(/\s+/g, " ").trim();
          if (!text || text.length > 120 || !/appl|resume|continue|visit/i.test(text)) continue;
          out.push({ text, clickable: el.tagName.toLowerCase() !== "span",
                     attrHint: [el.id || "", el.className || "", el.getAttribute("data-testid") || ""].join(" ") });
        }
        return out;
      }, NAV_SEL);
      const easyApplyPosting = cands.some(c => CTA_INDEED_RE.test(c.text));
      const kinds = cands.map(c => ({ c, k: classifyApplyCta(c.text, c.attrHint, easyApplyPosting) }));
      if (kinds.some(x => x.c.clickable && (x.k === "indeed" || x.k === "continue"))) return true;
      if (kinds.some(x => x.c.clickable && x.k === "external")) sawExternal = true;
    } catch {}

    if (!sawExternal) {
      for (const s of external) { try { if ((await p.locator(s).count()) > 0) { sawExternal = true; break; } } catch {} }
    }
    if (sawExternal) return false;

    if (Date.now() >= deadline) return false;
    try { await p.waitForTimeout(400); } catch { return false; }
  }
}

async function detectCompanySiteApplication(p) {
  try {
    // Check for company site apply button using multiple strategies
    const companySitePatterns = [
      'button:has-text("Apply on company site")',
      'button:has-text("Apply on company website")',
      'button:has-text("Apply externally")',
      'button:has-text("Apply on employer site")',
      'button:has-text("Employer Site")',
      'button:has-text("External Apply")',
      'button:has-text("Company Site")',
      'a:has-text("Apply on company site")',
      'a:has-text("Apply on company website")',
      'a:has-text("Apply externally")',
      'a:has-text("Apply on employer site")',
      '[data-test*="company"]',
      '[class*="company"][class*="apply"]',
      '[class*="external"][class*="apply"]'
    ];

    for (const pattern of companySitePatterns) {
      try {
        const count = await p.locator(pattern).count();
        if (count > 0) {
          console.log(`[detectCompanySiteApplication] Matched pattern: ${pattern}`);
          return true;
        }
      } catch {}
    }

    // Strategy: Check all buttons on the page and look for company site indicators in text
    const allButtons = await p.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      return buttons
        .map(b => ({
          text: (b.textContent || "").trim(),
          innerText: (b.innerText || "").trim(),
          html: b.outerHTML.substring(0, 200)
        }))
        .filter(b => b.text || b.innerText);
    }).catch(() => []);

    // Check if any button contains company site indicators
    const companyIndicators = /apply\s+(on\s+)?company|apply\s+on\s+employer|apply\s+external|external\s+apply|company\s+site|employer\s+site/i;
    for (const btn of allButtons) {
      const text = (btn.text + " " + btn.innerText).toLowerCase();
      if (companyIndicators.test(text)) {
        console.log(`[detectCompanySiteApplication] Found company site button: ${btn.text}`);
        return true;
      }
    }

    return false;
  } catch (err) {
    console.error("[detectCompanySiteApplication] Error:", err.message);
    return false;
  }
}

async function detectResumeDetailsPage(p) {
  // Understands the *purpose* of the current page (URL, heading, main content,
  // page structure, CTA styling/semantics) instead of matching button labels.
  // Returns null when this is not a resume-details step; otherwise a
  // description of the page including its primary CTA.
  try {
    const url = typeof p.url === "function" ? (p.url() || "") : "";
    const inApplyFlow = /smartapply\.indeed\.com|indeedapply/i.test(url);
    const urlResumeStep = /resume[-_]?module|structured[-_]?data/i.test(url);

    const page = await p.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(); const s = window.getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
      // Relative luminance 0..1; null for transparent/unparseable colors
      const lum = c => { const m = (c || "").match(/[\d.]+/g); if (!m || m.length < 3) return null; if (m.length > 3 && parseFloat(m[3]) === 0) return null; return (0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2]) / 255; };

      const scope = document.querySelector('main, [role="main"]') || document.body;
      const headingEl = Array.from(scope.querySelectorAll('h1, h2, [role="heading"]')).find(vis);
      const text = (scope.innerText || "").slice(0, 5000);

      // Fields the candidate would have to fill in (an intro/interstitial page has none)
      const fieldCount = Array.from(scope.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea'))
        .filter(el => vis(el) && !el.disabled && !el.readOnly).length;

      // Candidate action buttons described by semantics + styling, not label text
      const els = Array.from(scope.querySelectorAll('button, [role="button"], input[type="submit"]'));
      const ctas = [];
      els.forEach((el, i) => {
        if (!vis(el) || el.disabled || el.getAttribute("aria-hidden") === "true") return;
        const r = el.getBoundingClientRect();
        if (r.width * r.height < 1500) return; // icon-sized (close/expand) buttons
        const s = window.getComputedStyle(el);
        const bg = lum(s.backgroundColor), fg = lum(s.color);
        ctas.push({
          domIndex: i,
          text: (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().slice(0, 80),
          filled: bg !== null && bg < 0.75 && fg !== null && fg > 0.65, // solid colored background + light label = primary styling
          submits: (el.getAttribute("type") || "").toLowerCase() === "submit" || !!el.closest("form"),
          linkLike: s.textDecorationLine.includes("underline") || (el.tagName === "A" && lum(s.backgroundColor) === null),
          width: Math.round(r.width),
          top: Math.round(r.top + window.scrollY)
        });
      });
      return { heading: headingEl ? headingEl.innerText.trim() : "", text, fieldCount, ctas };
    });

    // Intent: the page explains that Indeed will pull/extract resume details
    // for review before the application continues
    const intent = /(pull|extract|add|review|update|confirm)[^.]{0,80}(details|information)[^.]{0,80}(resume|application)|resume[^.]{0,80}(details|information)|details[^.]{0,80}from your resume/i;
    const headingIntent = intent.test(page.heading);
    const contentIntent = intent.test(page.text) || /we.?ll pull key details|review and update details/i.test(page.text);
    const resumeSections = ["experience", "education", "qualifications", "skills", "certifications"]
      .filter(k => page.text.toLowerCase().includes(k)).length >= 2;

    const primaries = page.ctas.filter(c => c.filled && !c.linkLike);
    // Intro/interstitial structure: nothing to fill in and one obvious primary CTA
    const introStructure = page.fieldCount === 0 && primaries.length === 1;

    const signals = [];
    if (inApplyFlow) signals.push("url:easy-apply-flow");
    if (urlResumeStep) signals.push("url:resume-step");
    if (headingIntent) signals.push("heading:resume-details");
    if (contentIntent) signals.push("content:resume-details");
    if (resumeSections) signals.push("content:resume-sections");
    if (introStructure) signals.push("structure:intro-single-cta");

    // Definitive: the URL names a resume step inside the apply flow.
    // Otherwise require agreement between independent signals, at least one of
    // which must express resume-details intent (URL, heading, or content) so
    // other interstitials (e.g. the final review page) are left to the normal flow.
    const hasIntent = urlResumeStep || headingIntent || contentIntent;
    const isResumeDetails =
      (inApplyFlow && urlResumeStep && page.ctas.length > 0) ||
      (signals.length >= 3 && hasIntent);
    if (!isResumeDetails) return null;

    // Primary CTA: the single filled button when there is exactly one; else the
    // bottom-most filled button; else the widest submit-capable button
    let primary = primaries.length === 1 ? primaries[0] : null;
    if (!primary && primaries.length > 1) primary = primaries.slice().sort((a, b) => b.top - a.top)[0];
    if (!primary && page.ctas.length) {
      const submits = page.ctas.filter(c => c.submits && !c.linkLike);
      primary = (submits.length ? submits : page.ctas).slice().sort((a, b) => b.width - a.width)[0];
    }

    return { url, inApplyFlow, signals, heading: page.heading, primary };
  } catch (err) {
    return null;
  }
}

// Indeed's resume-review step ("structured-data-review") lists the work history
// and education it parsed out of the uploaded resume. Anything it could only
// half-parse is flagged red - "There are required details missing from this
// item" - and Continue will NOT advance while one is on the page.
//
// Completing those details would mean inventing employment dates or a school
// the resume does not actually state, which is exactly what this engine must
// never do. So the fragment is REMOVED instead: every entry the resume parsed
// cleanly survives, and only the broken item blocking the form is dropped.
const INCOMPLETE_ITEM_RE = /required details|missing from this item|add required details/i;

async function removeIncompleteResumeItems(p, log, max) {
  max = max || 8;
  let removed = 0;

  for (let i = 0; i < max; i++) {
    // Find ONE flagged item and tag its delete control. Re-scanned every pass
    // because removing an item re-renders the whole list.
    const found = await p.evaluate((reSrc) => {
      const RE = new RegExp(reSrc, "i");
      document.querySelectorAll("[data-auto-del]").forEach(e => e.removeAttribute("data-auto-del"));
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const looksDelete = b => {
        const s = ((b.getAttribute("aria-label") || "") + " " +
                   (b.getAttribute("title") || "") + " " +
                   (b.getAttribute("data-testid") || "") + " " +
                   (typeof b.className === "string" ? b.className : "") + " " +
                   (b.textContent || "")).toLowerCase();
        return /\b(delete|remove|trash|discard)\b/.test(s);
      };

      // The innermost node carrying the error text, so the walk up starts tight.
      const errs = Array.from(document.querySelectorAll("div,span,p,li,strong"))
        .filter(e => vis(e) && RE.test(e.textContent || "") &&
                     !Array.from(e.children).some(c => RE.test(c.textContent || "")));

      for (const err of errs) {
        let node = err;
        for (let up = 0; up < 8 && node; up++) {
          node = node.parentElement;
          if (!node) break;
          const del = Array.from(node.querySelectorAll('button,[role="button"],a')).find(b => vis(b) && looksDelete(b));
          if (del) {
            del.setAttribute("data-auto-del", "1");
            const h = node.querySelector("h1,h2,h3,h4,strong,b");
            return { ok: true, flagged: errs.length, title: ((h && h.textContent) || "").replace(/\s+/g, " ").trim().slice(0, 70) };
          }
        }
      }
      return { ok: false, remaining: errs.length };
    }, INCOMPLETE_ITEM_RE.source);

    if (!found.ok) {
      if (found.remaining) log("  [Resume Details] " + found.remaining + " incomplete item(s) flagged but no delete control found - leaving them.");
      break;
    }

    const flaggedBefore = found.flagged;

    const del = p.locator('[data-auto-del="1"]').first();
    if (!(await del.count().catch(() => 0))) break;
    const ok = await clickWithRecovery(p, del, "delete incomplete resume item");
    if (!ok) { log("  [Resume Details] Could not click the delete control - stopping."); break; }

    // Some layouts ask to confirm. The confirm button is looked for ONLY
    // inside an actual dialog: a page-wide search for "Delete" would happily
    // match another item's trash icon and remove an entry that was perfectly
    // fine. Never clicks a "Cancel"/"Keep", which would leave the blocking
    // item in place.
    await p.waitForTimeout(400);
    try {
      const dlg = p.locator('[role="dialog"],[role="alertdialog"],dialog').filter({ hasText: /delete|remove/i }).first();
      if (await dlg.count()) {
        const yes = dlg.locator('button,[role="button"]')
          .filter({ hasText: /^\s*(delete|remove|yes,?\s*delete|confirm)\s*$/i }).first();
        if (await yes.count()) {
          await clickWithRecovery(p, yes, "confirm delete");
          await p.waitForTimeout(400);
        }
      }
    } catch {}

    await p.waitForTimeout(500);

    // Did the click actually remove anything? A delete control that silently
    // refuses would otherwise be clicked once per attempt, reporting removals
    // that never happened. Stop at the first pass that changes nothing.
    const still = await p.evaluate((reSrc) => {
      const RE = new RegExp(reSrc, "i");
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      return Array.from(document.querySelectorAll("div,span,p,li,strong"))
        .filter(e => vis(e) && RE.test(e.textContent || "") &&
                     !Array.from(e.children).some(c => RE.test(c.textContent || ""))).length;
    }, INCOMPLETE_ITEM_RE.source).catch(() => -1);

    if (still >= 0 && still >= flaggedBefore) {
      log("  [Resume Details] The delete control did not remove the flagged item - stopping rather than clicking it again.");
      break;
    }

    removed++;
    log('  [Resume Details] Removed incomplete item' + (found.title ? ' "' + found.title + '"' : "") + " (Indeed flagged it as missing required details).");
  }

  if (removed) log("  [Resume Details] " + removed + " incomplete item(s) removed - the form can advance now.");
  return removed;
}

async function handleResumeDetailsPage(p, log) {
  try {
    // 1) Understand the purpose of the current page before deciding what to click
    let page = await detectResumeDetailsPage(p);
    if (!page) return false;

    // 2) Only act when the page is part of the Indeed Easy Apply workflow
    if (page.url && !page.inApplyFlow) {
      log("  [Resume Details] Resume-details layout detected outside the apply flow -- ignoring.");
      return false;
    }

    log("  [Resume Details] Recognized resume details step (" + page.signals.join(", ") + ").");

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        page = await detectResumeDetailsPage(p);
        if (!page) return true; // the page advanced after all
      }

      // 2b) Clear anything Indeed flagged as incomplete FIRST. Continue is
      // inert while a red "required details missing" item is on the page, so
      // clicking the CTA before this just stalls the application.
      await removeIncompleteResumeItems(p, log);

      // 3) The page's one obvious primary CTA, chosen by styling/structure, not label
      if (!page.primary) {
        log("  [Resume Details] No primary action button found");
        return false;
      }

      // 4) Click the primary CTA (tagged in the DOM so the click targets exactly
      // the element the understanding step selected)
      // The review page also has no fields and exactly one primary CTA, so the
      // resume-details heuristic recognises it - and its primary CTA is
      // "Submit your application". Submitting from here bypasses the engine's
      // own submit path (and, in a dry run, submits an application that was
      // never meant to be sent). Hand any submit-labelled CTA back to the main
      // loop, which knows how to handle the submit screen.
      if (/submit/i.test(page.primary.text || "")) {
        log('  [Resume Details] Primary action is "' + page.primary.text + '" - this is the submit screen, not a resume step. Leaving it to the main flow.');
        return false;
      }

      const before = page.url;
      const tagged = await p.evaluate(i => {
        document.querySelectorAll("[data-auto-primary-cta]").forEach(e => e.removeAttribute("data-auto-primary-cta"));
        const scope = document.querySelector('main, [role="main"]') || document.body;
        const el = Array.from(scope.querySelectorAll('button, [role="button"], input[type="submit"]'))[i];
        if (!el) return false;
        el.setAttribute("data-auto-primary-cta", "1");
        el.scrollIntoView({ block: "center" });
        return true;
      }, page.primary.domIndex).catch(() => false);
      if (!tagged) continue;

      log('  [Resume Details] Clicking primary action "' + page.primary.text + '"...');
      await p.locator('[data-auto-primary-cta="1"]').first().click({ force: true })
        .catch(() => p.evaluate(() => { const el = document.querySelector('[data-auto-primary-cta="1"]'); if (el) el.click(); }).catch(() => {}));

      // 5) Verify navigation actually advanced past this page
      for (let i = 0; i < 5; i++) {
        await p.waitForTimeout(1400);
        const cur = typeof p.url === "function" ? (p.url() || "") : "";
        if ((before && cur && cur !== before) || !(await detectResumeDetailsPage(p))) {
          log("  [Resume Details] Advanced to the next step.");
          return true; // 6) the normal application workflow continues
        }
      }
      log("  [Resume Details] Page did not advance after click." + (attempt === 0 ? " Retrying once..." : ""));
    }

    // Still stuck: report it and let the workflow's existing recovery take over
    return false;
  } catch (err) {
    console.error("[handleResumeDetailsPage] Error:", err);
    return false;
  }
}

// --- Application surface resolution -----------------------------------------
// One Easy Apply application can live in several places over its lifetime: an
// iframe on the job page, a preload interstitial, a new browser tab, and back
// into an iframe after a reload or a React remount. Binding the surface once
// and keeping that handle is what killed 25 of 30 verification applications -
// the engine held a dead preload iframe while the real form ran in a new tab.
// So the surface is re-resolved on every step, and validated three ways:
// hostname, pathname, and the presence of actual application controls.

// Frames belonging to tag managers, analytics, error reporters, ad networks and
// service workers. These must NEVER be driven: several of them are served from
// an indeed.com subdomain and carry the apply URL in their query string, so a
// substring test over the whole URL happily selects them.
const NON_APP_HOST = /(^|\.)(sgtm|gtm|googletagmanager|google-analytics|googlesyndication|doubleclick|adservice|adsystem|analytics|segment|sentry|datadoghq|optimizely|hotjar|fullstory|mixpanel|amplitude|criteo|scorecardresearch|quantserve)\./i;
const NON_APP_PATH = /service_worker|sw_iframe|\/gtm\b|\/analytics\b|\/pixel\b|\/beacon\b|\/ads?\/|adframe|\/tracking\b|recaptcha|gstatic/i;

// Indeed's loading interstitials: real apply URLs, but nothing to drive yet.
const PRELOAD_PATH = /preloadresumeapply|\/indeedapply\/a$/i;

// The job boards' own browsing surfaces. Landing here means the application
// flow has ended - never fill these, and never press their primary button
// (which is "Search Jobs").
const BROWSING_PATH = /^\/(jobs|search|salaries|career|careers|companies|cmp|browsejobs|jobs-in|q-)\b/i;

function urlOfSurface(o){ try { return (o && o.url) ? (o.url() || "") : ""; } catch { return ""; } }

// Structural test, applied to the URL alone. Passing this only makes a surface
// a CANDIDATE; isApplicationSurface() then confirms it actually renders an
// application.
function isApplyUrl(u){
  let host, pathname;
  try { ({ host, pathname } = new URL(String(u || ""))); } catch { return false; }
  if (NON_APP_HOST.test(host)) return false;
  if (NON_APP_PATH.test(pathname)) return false;
  if (!/(^|\.)indeed\.com$/i.test(host)) return false;
  if (PRELOAD_PATH.test(pathname)) return false;
  return host.toLowerCase() === "smartapply.indeed.com" || /\/indeedapply\//i.test(pathname);
}

// Is the URL one of the job boards' browsing pages rather than an application?
function isBrowsingUrl(u){
  let host, pathname;
  try { ({ host, pathname } = new URL(String(u || ""))); } catch { return false; }
  if (!/(^|\.)(indeed|simplyhired)\.com$/i.test(host)) return false;
  return pathname === "/" || BROWSING_PATH.test(pathname);
}

// Does this surface actually render an application step? A utility or ad frame
// that slips past the URL test renders no fields and no flow buttons, so this
// is what keeps the engine off them even if a new tracking host appears.
async function hasApplicationControls(obj){
  try {
    return await obj.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      for (const el of document.querySelectorAll('input,select,textarea,[contenteditable="true"]')) {
        if (el.type !== "hidden" && vis(el)) return true;
      }
      for (const b of document.querySelectorAll('button,[role="button"],input[type="submit"]')) {
        if (!vis(b)) continue;
        if (/continue|next|submit|review|save|apply|back/i.test(b.innerText || b.value || "")) return true;
      }
      return false;
    });
  } catch { return false; }
}

// What the page shows right now, so a wait after Continue can end the moment
// the next page appears instead of sleeping a flat three seconds.
async function pageSignature(t){
  try {
    return await t.evaluate(() => {
      const m = document.querySelector('main, [role="main"]') || document.body;
      // Address and visible text only. Counting inputs made a reCAPTCHA's
      // hidden textarea look like "the next page arrived".
      return location.href + "|" + ((m && m.innerText) || "").replace(/\s+/g, " ").slice(0, 600);
    });
  } catch { return ""; }
}

// Returns true once the page changed (or the surface went away), false after
// maxMs with nothing new - e.g. a validation error kept it in place. Never
// returns sooner than MIN_MS after the click: Indeed checks a CAPTCHA and
// re-renders the step in that window, and acting inside it is what turned
// easy pages into "Stuck" and a saved draft.
async function waitForAdvance(t, beforeSig, maxMs){
  const MIN_MS = 1500;
  const start = Date.now(), deadline = start + (maxMs || 4000);
  let moved = false;
  while (Date.now() < deadline) {
    try { await t.waitForTimeout(150); } catch { return true; }
    const now = await pageSignature(t);
    if (!now || (beforeSig && now !== beforeSig)) { moved = true; break; }
  }
  // At least MIN_MS in all, plus a settle once the next page has shown.
  const rest = Math.max(0, MIN_MS - (Date.now() - start)) + (moved ? 600 : 0);
  try { await t.waitForTimeout(rest); } catch {}
  return moved;
}

// SmartApply's "You've already applied to this job" page. The Indeed account
// applied to this posting before - often through the other board, since
// SimplyHired's Quick Apply uses the same Indeed account. There is nothing to
// fill and no Continue button, so the engine used to wait out the surface
// check and report it as leaving the flow.
const ALREADY_APPLIED_RE = /\byou(?:'|’)?ve already applied\b|\byou have already applied\b|\balready applied (?:to|for) this (?:job|position|role)\b/i;
// Indeed's other end pages. Only a page with NO form fields counts, so an
// intro line like "Thank you for applying to Acme - please answer..." on a
// question page is never taken for a confirmation.
const SUBMITTED_PAGE_RE = /\byour application (has been|was) (submitted|sent)\b|\bapplication submitted\b|\bthank(s| you) for applying\b|\bwe(?:'|’)?ve received your application\b|\bwe received your application\b/i;
const CLOSED_PAGE_RE = /\bno longer (accepting applications|available)\b|\bthis job (has )?expired\b|\bjob (posting )?(has been )?(closed|removed)\b/i;
async function endPageKind(o){
  if (!o) return "";
  try {
    const p = await o.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const m = document.querySelector('main, [role="main"]') || document.body;
      const fields = [...document.querySelectorAll("input:not([type=hidden]), select, textarea")].filter(vis).length;
      return { txt: ((m && m.innerText) || "").slice(0, 3000), fields };
    });
    if (ALREADY_APPLIED_RE.test(p.txt)) return "already";
    if (p.fields) return "";
    if (SUBMITTED_PAGE_RE.test(p.txt)) return "submitted";
    if (CLOSED_PAGE_RE.test(p.txt)) return "closed";
  } catch {}
  return "";
}

async function alreadyAppliedPage(o){
  if (!o) return false;
  try {
    const txt = await o.evaluate(() => {
      const m = document.querySelector('main, [role="main"]') || document.body;
      return ((m && m.innerText) || "").slice(0, 3000);
    });
    return ALREADY_APPLIED_RE.test(txt);
  } catch { return false; }
}

// What the controls Indeed flagged ("Choose an option to continue") actually
// are, so a control type the engine does not know yet shows up in the log
// instead of only as "Navigation did not advance".
async function describeFlaggedControls(t){
  try {
    return await t.evaluate(() => {
      const flagged = new Set();
      document.querySelectorAll('[aria-invalid="true"]').forEach(e => flagged.add(e));
      for (const n of document.querySelectorAll("div,span,p")) {
        if (n.children.length > 2) continue;
        if (!/choose an option to continue|this field is required|answer this question|please make a selection/i.test(n.textContent || "")) continue;
        if (n.id) document.querySelectorAll('[aria-describedby~="' + n.id + '"]').forEach(e => flagged.add(e));
        for (let box = n.parentElement, h = 0; box && h < 4; box = box.parentElement, h++) {
          const c = box.querySelector('select, input:not([type=hidden]), textarea, [role="combobox"], [aria-haspopup], button');
          if (c) { flagged.add(c); break; }
        }
      }
      return [...flagged].slice(0, 4).map(c => {
        const a = ["role", "aria-haspopup", "aria-expanded", "aria-controls", "type", "name"]
          .map(k => c.getAttribute(k) ? k + "=" + c.getAttribute(k) : "").filter(Boolean).join(" ");
        const cls = typeof c.className === "string" ? c.className.slice(0, 40) : "";
        return "<" + c.tagName.toLowerCase() + (a ? " " + a : "") + (cls ? ' class="' + cls + '"' : "") + "> " +
               (c.innerText || c.value || "").replace(/\s+/g, " ").slice(0, 40);
      });
    });
  } catch { return []; }
}

async function isApplicationSurface(obj){
  return isApplyUrl(urlOfSurface(obj)) && await hasApplicationControls(obj);
}

// Finds where the application lives RIGHT NOW.
//   { ok:true, changed:false }                     - current surface still good
//   { ok:true, changed:true, at, wt, kind }        - it moved; follow it
//   { ok:false, reason, where }                    - no application surface at
//                                                    all; the caller must stop
// A real apply tab wins over an iframe; a preload interstitial never wins.
async function resolveApplySurface(mp, curAt, curWt, waitMs){
  if (await isApplicationSurface(curWt)) return { changed: false, ok: true };

  const deadline = Date.now() + (waitMs == null ? 8000 : waitMs);
  for (;;) {
    // Prefer a dedicated tab - that is where Indeed hands the flow off to.
    try {
      for (const p of mp.context().pages()) {
        if (p === mp || p.isClosed()) continue;
        if (!isApplyUrl(p.url())) continue;
        await p.waitForLoadState("domcontentloaded").catch(() => {});
        if (!(await hasApplicationControls(p))) continue;
        if (p === curWt) return { changed: false, ok: true };
        return { changed: true, ok: true, at: p, wt: p, kind: "apply tab" };
      }
    } catch {}

    // Otherwise an iframe on the job page.
    try {
      for (const f of mp.frames()) {
        if (f === mp.mainFrame() || !isApplyUrl(f.url())) continue;
        if (!(await hasApplicationControls(f))) continue;
        if (f === curWt) return { changed: false, ok: true };
        return { changed: true, ok: true, at: curAt && !curAt.isClosed() ? curAt : null, wt: f, kind: "apply iframe" };
      }
    } catch {}

    // The main page itself can be the application (the SimplyHired handoff
    // navigates it straight to smartapply).
    try {
      if (isApplyUrl(mp.url()) && await hasApplicationControls(mp)) {
        if (mp === curWt) return { changed: false, ok: true };
        return { changed: true, ok: true, at: null, wt: mp, kind: "main page" };
      }
    } catch {}

    if (Date.now() >= deadline) break;
    try { await mp.waitForTimeout(500); } catch { break; }
  }

  // Whatever we are looking at, it is not an application. Report the more
  // specific reason when the surface is recognisably a job board's own
  // browsing page (search results, listings, company pages, the homepage).
  const where = urlOfSurface(curWt) || urlOfSurface(mp);
  const landed = urlOfSurface(mp);
  const browsing = isBrowsingUrl(landed) || isBrowsingUrl(where) ||
                   /\/(job|viewjob)\b/i.test((() => { try { return new URL(where || landed).pathname; } catch { return ""; } })());
  return { ok: false, changed: false, where,
           reason: browsing ? "NOT_APPLICATION_PAGE" : "NO_APPLICATION_SURFACE" };
}

// True when the page is offering to send the application. Deliberately matches
// ANY visible submit-labelled control rather than one exact string: the dry-run
// guard that uses this must never be fooled by a label variant into letting a
// real application go out.
async function submitScreenPresent(wt){
  try {
    return await wt.evaluate(() =>
      [...document.querySelectorAll('button,[role="button"],input[type="submit"]')]
        .filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 || r.height > 0; })
        .some(b => /submit/i.test(b.innerText || b.value || ""))
    );
  } catch { return false; }
}

async function cleanup(mp){ try { for (const p of mp.context().pages()) if (p !== mp) await p.close().catch(() => {}); } catch {} }

export async function runAutomation(cl, cfg, onLog){
  const log = m => { console.log(m); if (onLog) onLog(m); };
  // Form answers: Claude Haiku when the server has a Claude key (the owner's
  // choice), otherwise OpenAI as before. Same prompts either way - see ai_claude.js.
  _ai = process.env.ANTHROPIC_API_KEY ? claudeChat({ model: "claude-haiku-5-5" }) : new OpenAI({ apiKey: cfg.apiKey });
  log("Answers by: " + (process.env.ANTHROPIC_API_KEY ? "Claude Haiku 5.5" : "OpenAI gpt-4o-mini"));
  _rt = cl.resumeText || ""; _rp = cl.resumePath || null; _pr = cl.profile || {}; _cn = cl.name || "";
  _resumeLinks = _rp ? extractPdfLinks(_rp) : [];
  {
    const cd = contactDetails(_pr), src = k => cd[k] ? (cd.fromDashboard[k] ? "Dashboard" : "resume") : "none";
    log("Contact details: phone " + (cd.phone || "-") + " (" + src("phone") + "), email " + (cd.email || "-") + " (" + src("email") +
        "), LinkedIn " + (cd.linkedin || "-") + " (" + src("linkedin") + ")");
  }
  _control = cfg.control || NOOP_CONTROL;
  if (!_pr.location) _pr.location = cl.location || "";
  cl.profile = _pr;
  _speed = SPEEDS[cfg.speed] || SPEEDS.normal;
  _candidateProfile = buildCandidateProfile(_rt, _pr);
  _resumeCtx = buildResumeContext(_rt); // parsed once per run, reused for every question
  _jobCtx = null;
  _indeedSessionOk = false;
  _dryRun = !!cfg.dryRun;
  _diagnose = typeof cfg.diagnose === "function" ? cfg.diagnose : null;
  _onStep = typeof cfg.onStep === "function" ? cfg.onStep : null;
  _onResult = typeof cfg.onResult === "function" ? cfg.onResult : null;
  if (_dryRun) log("[Dry run] Applications will be filled and saved as drafts, never submitted.");

  const st = cl.searchQuery || cl.role;
  // Sign-in only needs the client's name: it opens their Chrome on Indeed.
  if (cfg.signInOnly && !cl.name) { log("❌ Error: type the Client Name first."); return []; }
  if (!cfg.signInOnly && (!cl.name || !st || !_rp)) {
    log("❌ Error: Client Name, Search Keyword, and Resume PDF are REQUIRED to start.");
    return [];
  }

  const res = [], src = cfg.sources || ["indeed"], profileDir = getProfileDir(cl.name);
  log("=== " + properName(cl.name) + " | " + cl.role + " | " + cl.location + " ===");
  // A sign-in-only run carries no resume.
  if (_rp) log("Resume Attached: " + path.basename(_rp));
  log("Target Max Jobs: " + cfg.maxJobs);

  const isFirst = !fs.existsSync(profileDir);

  console.log("[1] runAutomation entered");
  const userDataDir = profileDir;
  const launchOptions = {
    headless: false,
    channel: "chrome",
    slowMo: _speed.slowMo,
    viewport: { width: 1280, height: 900 },
    // --hide-crash-restore-bubble: no "Restore pages? Chrome didn't shut down
    // correctly" box after a server restart cut a run short.
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--force-device-scale-factor=0.9", "--hide-crash-restore-bubble"]
  };
  // On the server (Linux virtual display, watched through the live viewer):
  // Chrome fills the whole virtual screen instead of a 1280x900 window in a
  // big black desktop, and without the "Chrome is being controlled by
  // automated test software" bar (Playwright's --enable-automation switch,
  // which also tells sites like Indeed and Cloudflare that a robot is driving).
  // A laptop run keeps its normal window.
  if (process.platform !== "win32" && process.env.DISPLAY) {
    const [sw, sh] = String(process.env.SCREEN_SIZE || "1440x900").split("x").map(n => parseInt(n, 10) || 0);
    launchOptions.viewport = null;
    // --test-type: without the automation switch Chrome shows "unsupported
    // command-line flag: --no-sandbox" (needed as root in Docker) instead.
    // The window size is in zoomed units: at --force-device-scale-factor=0.9 a
    // 1440x900 window covers only 1296x810 real pixels, so divide by 0.9.
    launchOptions.args.push("--window-position=0,0",
      "--window-size=" + Math.ceil((sw || 1440) / 0.9) + "," + Math.ceil((sh || 900) / 0.9), "--test-type");
    launchOptions.ignoreDefaultArgs = ["--enable-automation"];
  }
  resetPeakRss();
  logMemory("Before browser launch");
  console.log("Launching browser...");
  console.log({
    userDataDir,
    headless: launchOptions.headless,
    channel: launchOptions.channel,
    executablePath: launchOptions.executablePath,
    args: launchOptions.args
  });
  let browser;
  try {
    _control.setBrowserStatus("launching");
    clearStaleProfileLock(userDataDir, log);
    browser = await chromium.launchPersistentContext(userDataDir, launchOptions);
    console.log("Browser launched successfully");
    logMemory("After Chrome launch");
    _control.setBrowserStatus("running");
    _control.setMode("auto");
  } catch (err) {
    console.error("Launch failed:", err);
    _control.setBrowserStatus("closed");
    throw err;
  }
  console.log("[2] Browser launched");
  console.log("[3] Browser context created");

  let pg = browser.pages()[0] || await browser.newPage();
  console.log("[4] Page acquired");
  // Optional host hook (desktop agent uses it for the watch-only screencast);
  // absent in cloud mode and standalone scripts.
  if (_control.onPage) { try { await _control.onPage(pg); } catch (e) { console.error("onPage hook failed:", e.message); } }

  // Reliability: if Chrome crashes or is closed mid-run, relaunch it between
  // jobs instead of letting every remaining job fail on a dead browser.
  let browserDead = false;
  browser.on("close", () => { browserDead = true; });
  const relaunchBrowser = async () => {
    log("! Chrome crashed or was closed - relaunching browser...");
    _control.setBrowserStatus("launching");
    try { await browser.close(); } catch {}
    clearStaleProfileLock(userDataDir, log);
    browser = await chromium.launchPersistentContext(userDataDir, launchOptions);
    browserDead = false;
    browser.on("close", () => { browserDead = true; });
    pg = browser.pages()[0] || await browser.newPage();
    if (_control.onPage) { try { await _control.onPage(pg); } catch {} }
    _control.setBrowserStatus("running");
    log("+ Browser relaunched with the same profile - continuing run.");
  };

  await pg.evaluate(() => {
    document.body.style.zoom = "90%";
  }).catch(() => {});

  try {
    log(isFirst ? "New profile for " + properName(cl.name) : "Saved session for " + properName(cl.name));

    // Establish the Indeed session up front for SimplyHired runs too. It used
    // to be deferred until the first Quick Apply needed it, to save one visit
    // before searching - but in a real run that first Quick Apply then sat for
    // 45s with the page never moving, before the session was checked and the
    // job retried. One visit here is cheaper than that, every run. apply()
    // still keeps its in-flight check as a safety net.
    if (src.includes("indeed") || src.includes("simplyhired")) {
      // Open My Jobs and let any saved session in the persistent profile load
      // naturally. Never visit secure.indeed.com directly on startup; if the
      // session is invalid, Indeed itself redirects to its sign-in flow and
      // waitForLogin takes over.
      const url = "https://myjobs.indeed.com";
      log("[5] About to navigate");
      log("URL:", url);
      log("[6] page.goto started");
      console.log("Navigating to:", url);
      await pg.goto(url, {
        timeout: T,
        waitUntil: "domcontentloaded"
      });
      console.log("Navigation finished:", await pg.url());
      log("[7] page.goto completed");

      await pg.waitForTimeout(3000); // let auth redirects settle

      await logSessionDiagnostics(pg, log);

      if (await isLoggedIn(pg)) {
        log("Logged in with saved session.");
      } else {
        const ok = await waitForLogin(pg, log);
        if (!ok) {
          return res;
        }
      }
      _indeedSessionOk = true;
      // "Sign in to Indeed" from the Dashboard: the session is ready - stop
      // here, before any search or application.
      if (cfg.signInOnly) {
        log("+ Indeed is open and signed in for " + properName(cl.name) + ". Check it in Open Browser, then press Done on the Dashboard.");
        // Stay open until the operator says so - closing the moment the
        // session checked out looked like a crash.
        if (typeof cfg.waitForSetupConfirmation === "function") {
          try { await cfg.waitForSetupConfirmation(pg, log); } catch {}
        }
        log("+ Indeed sign-in done for " + properName(cl.name) + ". Fill in the form and press Start Applying.");
        return res;
      }
    } else {
      log("SimplyHired-only run - searching first; Indeed sign-in is checked when a Quick Apply needs it.");
    }

    logMemory("After login");
    const mx = cfg.maxJobs || 50;
    try {
      let jobs = [];
      // Only postings this run can actually use count towards the paging goal:
      // not on the skip list, and not already applied to. Counting the latter
      // stopped a SimplyHired search at page 2 with 10 usable jobs out of 20.
      const doneUrls = new Set(Array.isArray(cfg.skipUrls) ? cfg.skipUrls : []);
      const keepJob = j => !skipReason(j, cl.profile) && !doneUrls.has(j.url);
      // Several roles, comma separated: each is searched, and the run's job
      // budget is shared between them so no one role crowds out the others.
      const terms = searchTerms(st);
      const perTerm = terms.length > 1 ? Math.max(5, Math.ceil(mx / terms.length)) : mx;
      if (terms.length > 1) log("  Searching " + terms.length + " roles: " + terms.join(", ") + " (about " + perTerm + " jobs each)");
      for (const term of terms) {
        if (src.includes("indeed")) jobs.push(...await getIndeed(pg, term, cl.location, perTerm, log, keepJob));
        if (src.includes("simplyhired")) jobs.push(...await getSH(pg, term, cl.location, perTerm, log, keepJob));
      }
      // Smart widening: the client's own area first. Only when it has too few
      // Easy Apply postings to fill the run is the Indeed search widened - to
      // 25 miles, then 50 - and only NEW postings are added. An empty distance
      // is Indeed's own default (about 25 miles), so that one widens to 50.
      if (src.includes("indeed") && cl.location) {
        await widenSearch(jobs, { goal: mx, keep: keepJob, location: cl.location, log,
          search: (miles, keepNew) => withRadius(miles, async () => {
            const out = [];
            for (const term of terms) out.push(...await getIndeed(pg, term, cl.location, perTerm, log, keepNew));
            return out;
          }) });
        // Still short: closely related job titles, in the client's own area.
        if (similarRolesAvailable()) {
          await expandRoles(jobs, { goal: mx, keep: keepJob, terms, log,
            suggest: searched => suggestSimilarRoles({ searched, resumeText: _rt, max: 4 }),
            search: (role, keepNew) => getIndeed(pg, role, cl.location, perTerm, log, keepNew) });
        }
      }
      // The client's skip lists (DataAnnotation by default): left out before
      // the run spends a slot on them.
      {
        const why = {};
        jobs = jobs.filter(j => { const w = skipReason(j, cl.profile); if (w) why[w] = (why[w] || 0) + 1; return !w; });
        const banned = Object.keys(why).filter(k => /^staffing agency/.test(k));
        const other = Object.keys(why).filter(k => !/^staffing agency/.test(k));
        const count = ks => ks.reduce((a, k) => a + why[k], 0);
        if (banned.length) log("  BANNED - leaving out " + count(banned) + " staffing agency posting(s) (never applied to): " + banned.map(k => k.replace(/^staffing agency /, "") + " (" + why[k] + ")").join(", "));
        if (other.length) log("  Leaving out " + count(other) + " posting(s) on the skip list: " + other.map(k => k + " (" + why[k] + ")").join(", "));
      }
      // The same posting comes back with a different tracking link on every
      // results page - a live run queued the same 7 jobs 14 times over. One
      // entry per Indeed job id (jk), else per title + company.
      const seen = new Set(); jobs = jobs.filter(j => {
        const jk = (String(j.url || "").match(/[?&](?:jk|vjk)=([a-z0-9]+)/i) || [])[1];
        const keys = [j.url, jk && "jk:" + jk.toLowerCase(), (j.title && j.company) ? "tc:" + (j.title + "|" + j.company).toLowerCase().replace(/\s+/g, " ").trim() : ""].filter(Boolean);
        if (keys.some(k => seen.has(k))) return false;
        keys.forEach(k => seen.add(k)); return true;
      });
      // Cross-run de-duplication. The in-run filter above only stops the same
      // posting appearing twice in ONE search; without this, running the same
      // client again re-applies to everything the last run already did.
      // Filtered BEFORE the maxJobs slice, so skipped postings do not eat the
      // run's budget.
      const skipUrls = new Set(Array.isArray(cfg.skipUrls) ? cfg.skipUrls : []);
      if (skipUrls.size) {
        const before = jobs.length;
        jobs = jobs.filter(j => !skipUrls.has(j.url));
        const dropped = before - jobs.length;
        if (dropped) log("  Skipping " + dropped + " posting(s) already applied to or exhausted.");
      }
      // Put the postings that carry an Easy Apply / Quick Apply badge first.
      // An external "Apply on company site" job costs a slot and can never be
      // submitted, so a 30-job run should spend those 30 slots on the badged
      // postings in the list rather than on whatever happened to come first in
      // page order. Array.prototype.sort is stable, so within each group the
      // original ordering is untouched.
      // A SimplyHired posting without Quick Apply opens the employer's own
      // site: every one is skipped as "External application" after costing a
      // slot. Leave them out up front (only when the card's badge was readable).
      {
        const before = jobs.length;
        jobs = jobs.filter(j => !(j.source === "SH" && j.badgeKnown && !j.quickApply));
        if (jobs.length < before) log("  Leaving out " + (before - jobs.length) + " SimplyHired posting(s) without Quick Apply (they apply on the company's own site).");
      }
      const appliable = j => (j.easyApply || j.quickApply) ? 0 : 1;
      jobs.sort((a, b) => appliable(a) - appliable(b));
      const badged = jobs.filter(j => !appliable(j)).length;
      log("  " + badged + " of " + jobs.length + " postings carry an Easy Apply / Quick Apply badge - applying to those first.");

      // The run's budget is mx REAL attempts. A posting that turns out to be a
      // company-site application ("Apply Now" / "Apply on company site") is not
      // the engine's to complete and not its failure: it is passed over without
      // using a slot or counting as skipped, and the next posting takes its
      // place. Up to mx reserves are kept for that, so a list of mostly
      // company-site postings cannot run on indefinitely.
      jobs = jobs.slice(0, mx * 2);
      if (!jobs.length) {
        log("No jobs found.");
        return res;
      }
      const goal = Math.min(mx, jobs.length);
      log("Got " + goal + " jobs - GO!" + (jobs.length > goal ? " (" + (jobs.length - goal) + " more in reserve to replace company-site postings)" : ""));

      let counted = 0, passedOver = 0;
      for (let i = 0; i < jobs.length && counted < goal; i++) {
        await _control.pauseGate(log);
        if (browserDead) {
          try { await relaunchBrowser(); }
          catch (e) { log("x Browser relaunch failed: " + e.message + " - ending run."); break; }
        }
        log(""); log("[" + (counted + 1) + "/" + goal + "] " + jobs[i].title);
        const _t0 = Date.now();
        _lastShot = null; _formPage = null;
        const _r = await apply(pg, jobs[i], cl, log);
        // A first-failure picture may still be writing: give it a moment.
        for (let w = 0; w < 30 && _failShotPending; w++) await new Promise(r => setTimeout(r, 100));
        _r.durationMs = Date.now() - _t0;      // how long this application took
        await attachScreenshot(pg, _r, cl);
        // Verification left undone: stop - every later job would hit the same
        // wall. Nothing is recorded, so the job is tried again next run.
        if (_r.status === "verification_required") break;
        // A skip-list posting is the operator's choice, not an application:
        // nothing is recorded for it.
        if (_r.status !== "excluded") {
          res.push(_r);
          // Verification only: hand each result over as it completes. A long run
          // that is interrupted must not lose everything it already did.
          if (_onResult) await _onResult(_r).catch(() => {});
        }
        await cleanup(pg);
        // Passed over without using a slot: a company-site posting, a skip-list
        // posting, or one the Indeed account had already applied to.
        const companySite = _r.status === "not_easy_apply" || _r.status === "excluded" || _r.status === "already_applied";
        if (companySite) passedOver++; else counted++;
        if ((i + 1) % 25 === 0) logMemory("After " + (i + 1) + " applications");
        if (counted < goal && i < jobs.length - 1) {
          // A passed-over posting only needs a short pause, not the full gap
          // between two applications.
          const d = companySite ? 1500 + Math.floor(Math.random() * 1500)
                                : _speed.jobMin + Math.floor(Math.random() * (_speed.jobMax - _speed.jobMin));
          log("  ...waiting " + (d / 1000).toFixed(1) + "s");
          // Sleep in 1s slices with no Playwright calls, so Take Control /
          // Stop engage within ~1s instead of after the full gap.
          for (let waited = 0; waited < d; waited += 1000) {
            await _control.pauseGate(log);
            if (_control.stopRequested()) throw new Error("Stopped by user");
            await new Promise(r => setTimeout(r, Math.min(1000, d - waited)));
          }
        }
      }
      if (passedOver) log("  Postings passed over - company site, skip list or already applied (not counted): " + passedOver);
    } catch (e) { log("Error: " + e.message); }

    return res;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (closeErr) {
        console.error("Error closing browser in finally:", closeErr);
      }
    }
    _control.setBrowserStatus("closed");
    _control.setMode("idle");
    logMemory("End of run");
  }
}

// --- Screenshots for the operator ------------------------------------------
// The picture of an application that did not go through, so the Dashboard can
// show WHAT the form looked like. The one taken just before "Save and close"
// is the best view of the problem; otherwise the page as it was left.
let _lastShot = null;
const SHOT_SKIP = new Set(["submitted", "reached_submit_dryrun", "not_easy_apply", "excluded",
  "already_applied", "no_apply_button", "job_closed", "verification_required"]);
async function attachScreenshot(pg, r, cl){
  try {
    if (!r || SHOT_SKIP.has(r.status)) return;
    let shot = _lastShot && fs.existsSync(_lastShot) ? _lastShot : null;
    if (!shot) {
      const pages = pg && pg.context ? pg.context().pages().filter(p => !p.isClosed()) : [];
      const top = pages[pages.length - 1] || pg;
      const dir = path.join(process.cwd(), "screenshots");
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, (properName(cl && cl.name) || "app") + "-" + Date.now() + ".png");
      await top.screenshot({ path: f, timeout: 8000 }).then(() => { shot = f; }).catch(() => {});
    }
    if (shot) r.screenshotPath = path.basename(shot);
    // One plain sentence for the Dashboard: what the form wanted, and what to do.
    if (explainAvailable()) {
      const note = await explainFailure({ imagePath: shot, status: r.status, error: r.error,
        step: r.lastStep, jobTitle: r.jobTitle, company: r.company });
      if (note) r.aiNote = note;
    }
  } catch {}
}

// The Save & Close recovery, unchanged - lifted out of the submit branch so the
// AI-failure path can reuse the SAME workflow instead of duplicating it:
// find Save and close -> click it -> wait for the Save dialog -> click the blue
// Save -> verify with confirmDraftSaved() -> only then continue to the next job.
async function saveAndCloseRecovery(wt, mp, at, r, job, cl, log, stage){
  stage = stage || 'Submit';
  try {
    const dir = path.join(process.cwd(), 'screenshots');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const fname = path.join(dir, (properName(cl.name) || 'app') + '-' + Date.now() + '.png');
    // Kept only when no earlier failure was photographed: that one shows the problem.
    await (at || wt).screenshot({ path: fname }).then(() => { if (!_lastShot) _lastShot = fname; }).catch(() => {});
    await wt.evaluate(() => window.scrollTo(0,0)).catch(()=>{});
  } catch {}

  log("  [Save Recovery] Attempting to save application...");
  log("  Searching for Save and Close...");

  // Only genuinely save-capable controls belong here. "Close" and "Exit" used to
  // be in this list, but they DISCARD progress - and on SimplyHired-sourced
  // SmartApply, which offers no "Save and close" at all (verified across 5
  // employers / 10 form pages: only "Exit"), the list fell through to "Exit"
  // and the run then reported a draft that was never saved. If nothing here
  // matches, the flow does not support draft saving and we abandon cleanly
  // instead of claiming success.
  const recoveryActions = ["Save", "Save Draft", "Save and Close", "Save & Close", "Save draft"];
  let saveClicked = false;
  let actionTaken = null;

  for (const act of recoveryActions) {
    try {
      const res = await btn(wt, [act, act + ' application', act + ' draft']).catch(()=>null);
      if (res) {
        saveClicked = true;
        actionTaken = act;
        log("  Found " + act + ".");
        log("  Clicking " + act + "...");
        break;
      }
      const res2 = await btn(mp, [act, act + ' application', act + ' draft']).catch(()=>null);
      if (res2) {
        saveClicked = true;
        actionTaken = res2;
        log("  Found " + res2 + ".");
        log("  Clicking " + res2 + "...");
        break;
      }
    } catch {}
  }

  if (saveClicked) {
    // Real verification: watch for Indeed's "Save application progress
    // before you exit" dialog, click Save (never "Don't save"), and only
    // report success once the dialog is confirmed gone or the tab closed.
    // This is the same verifier already proven in the loop-recovery path
    // above (confirmDraftSaved) - it does not assume success from a click.
    log("  Waiting for Save dialog...");
    const draftConfirmed = await confirmDraftSaved(wt, at || mp, log);

    if (draftConfirmed) {
      log("  + ✅ Draft successfully saved.");
      log("  Continuing to next job.");
      r.status = 'validation_saved';
      logValidationFailure(log, r.company || job.company || '', stage, 'Application saved for manual completion', actionTaken);
    } else {
      log("  [Save Recovery] ! Draft save not confirmed - keeping browser open, stopping recovery for this job.");
      r.status = 'validation_saved_unconfirmed';
      logValidationFailure(log, r.company || job.company || '', stage, 'Save clicked but draft save not confirmed', actionTaken);
    }
  } else {
    // No save-capable control on this page: this SmartApply flow does not
    // support saving a draft (SimplyHired-sourced applications behave this
    // way - they only offer "Exit"). Say so plainly, abandon cleanly, and let
    // the run continue to the next job. Never report a draft as saved.
    log("  ! This SmartApply flow does not offer draft saving (no Save / Save and close) - abandoning this application cleanly.");
    try {
      if (at) {
        await at.close().catch(()=>{});
        r.status = 'abandoned_no_draft_support';
      } else {
        // Same tab (SimplyHired lands here): leave the form via Exit/close so
        // the next job starts from a clean page.
        if (!(await btn(wt, ["Exit"]).catch(() => null))) {
          const cb = mp.locator('[aria-label="close"],[aria-label="Close"]').first();
          if ((await cb.count())>0) await cb.click().catch(()=>{});
        }
        r.status = 'abandoned_no_draft_support';
      }
    } catch {}
    log("  + Continuing to the next job.");
    logValidationFailure(log, r.company || job.company || '', stage, 'SmartApply flow offers no draft saving; abandoned cleanly', 'N/A');
  }
}

// ---- Indeed's verification wall -------------------------------------------
// "Additional Verification Required" / "Verify you are human" in place of the
// job page. A person completes it in the browser; the engine only notices it,
// waits, and never mistakes it for a job without an Indeed apply button.
let VERIFY_WAIT_MS = 180000;
async function verificationWall(p){
  try {
    return await p.evaluate(() => {
      const t = (document.title + " " + ((document.body && document.body.innerText) || "").slice(0, 2000)).toLowerCase();
      return /additional verification required|verify you are human|verifying you are human|just a moment\.\.\.|press (&|and) hold/.test(t) ||
             !!document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-running, #cf-challenge-running');
    });
  } catch { return false; }
}
async function waitVerificationCleared(p, maxMs, log){
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await _control.pauseGate(log);
    if (_control.stopRequested()) return false;
    try { await p.waitForTimeout(2000); } catch { return false; }
    if (!(await verificationWall(p))) return true;
  }
  return false;
}

async function apply(mp, job, cl, log){
  const r = { client: cl.name, jobTitle: job.title, url: job.url, source: job.source || "", status: "unknown", timestamp: new Date().toISOString() };
  resetAction();
  // Declared out here, not inside the try, so the catch can still reach the
  // application surface and press "Save and close" after a failure.
  let at = null, wt = null;
  try {
    // An Indeed result link (/rc/clk?jk=...) can land on the SEARCH page with
    // the job in a side panel - filters and all. Open the job's own page.
    const jk = (job.source === "Indeed" && String(job.url).match(/[?&](?:jk|vjk)=([0-9a-f]{8,})/i) || [])[1];
    const openUrl = jk ? "https://www.indeed.com/viewjob?jk=" + jk : job.url;
    await mp.goto(openUrl, { timeout: T, waitUntil: "domcontentloaded" }); await mp.waitForTimeout(1000);
    if (await verificationWall(mp)) {
      log('  ! Indeed is showing "Additional Verification Required" - complete it in the browser window; waiting up to ' + Math.round(VERIFY_WAIT_MS / 60000) + " min...");
      if (!(await waitVerificationCleared(mp, VERIFY_WAIT_MS, log))) {
        r.status = "verification_required";
        log("  x Verification was not completed - stopping the run here so no job is marked wrongly.");
        return r;
      }
      log("  + Verification done - continuing with this job");
      await mp.waitForTimeout(1500);
    }
    await mp.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {});
    const co = await getCo(mp); r.company = co; log("  at " + co);
    {
      // The posting text too: staffing agencies often post as "our client".
      const description = await mp.evaluate(() => (document.body.innerText || "").slice(0, 8000)).catch(() => "");
      const why = skipReason({ company: co === "this company" ? "" : co, title: job.title, description }, cl.profile);
      if (why) { r.status = "excluded"; log(skipNote(why)); return r; }
    }

    const isSH = (job.source || "") === "SH";
    if (!isSH && !(await isEasy(mp))) { r.status = "not_easy_apply"; log("  ~ Company site (not Easy Apply) - passed over, not counted"); return r; }

    // Capture this posting once, for answer context only (no flow change).
    _jobCtx = buildJobContext(await captureJobDescription(mp), job.title, co);
    resetAiFailures();
    _uncertain = [];

    if (isSH) {
      // SimplyHired: click the real Quick Apply button and land on
      // smartapply.indeed.com. From here down NOTHING is SimplyHired-specific -
      // the existing Indeed engine drives the application.
      let sh = await openSimplyHiredApply(mp, log);

      // Deferred sign-in. Two shapes of "no Indeed session" are possible:
      //  - the click lands on Indeed's own sign-in page (login_required), which
      //    is exactly where waitForLogin expects to be; or
      //  - the click silently does nothing at all, which is what a profile with
      //    no Indeed session actually does in practice (verified on a fresh
      //    profile: no navigation, no dialog, no new tab).
      // Either way, establish the session ONCE per run, then resume THIS Quick
      // Apply rather than losing the job.
      if (!sh.ok && !_indeedSessionOk && (sh.status === "login_required" || sh.status === "no_apply_button")) {
        log("  ! Quick Apply needs an Indeed session - checking sign-in now (deferred until first use).");
        let signedIn = false;
        if (sh.status === "login_required") {
          signedIn = await waitForLogin(mp, log);           // already on the sign-in page
        } else {
          await mp.goto("https://myjobs.indeed.com", { timeout: T, waitUntil: "domcontentloaded" }).catch(() => {});
          await mp.waitForTimeout(3000);                     // let auth redirects settle
          signedIn = (await isLoggedIn(mp)) || await waitForLogin(mp, log);
        }
        if (signedIn) {
          _indeedSessionOk = true;
          await mp.goto(job.url, { timeout: T, waitUntil: "domcontentloaded" }).catch(() => {});
          await mp.waitForTimeout(1500);
          log("  + Indeed session confirmed - retrying Quick Apply for this job.");
          sh = await openSimplyHiredApply(mp, log);
        } else {
          log("  x Sign-in not completed - skipping this job.");
        }
      }
      // A company-site posting already said so above; anything else is a
      // real skip and is reported as one.
      if (!sh.ok) { r.status = sh.status; if (sh.status !== "not_easy_apply") log("  x " + sh.reason); return r; }
      _indeedSessionOk = true; // reaching SmartApply proves the session is live
      log("  + Handing off to the Indeed Easy Apply engine (" + hostOf(sh.url) + ")");
    } else {
      await scrollAll(mp);
      // Indeed's real apply control first, by its fixed test id - a LINK, so a
      // text search that tries buttons first found the search page's "Easily
      // apply" FILTER button instead and left the application. "Easily apply"
      // is a badge, never an apply label.
      let ac = null;
      for (const s of ['a[data-testid="viewjob-indeed-apply"]', '[data-testid="indeedApplyButton"]', '#indeedApplyButton', '.jobsearch-IndeedApplyButton']) {
        try {
          const b = mp.locator(s).first();
          if ((await b.count()) > 0 && await b.isVisible().catch(() => false) && await clickWithRecovery(mp, b, "Apply with Indeed")) {
            ac = ((await b.innerText().catch(() => "")) || "Apply with Indeed").trim();
            log('  [Button] Clicked "' + ac + '"');
            break;
          }
        } catch {}
      }
      // Only Indeed's own apply wording - never a bare "Apply" or the page's
      // main button: on a posting with no Indeed apply link those are the
      // EMPLOYER's apply button (AfterQuery, live), which left the application.
      if (!ac) ac = await btn(mp, ["Apply now", "Apply with Indeed", "Quick Apply"], { log });
      if (!ac) { for (const s of ["#indeedApplyButton", ".jobsearch-IndeedApplyButton"]) { try { const b = mp.locator(s).first(); if ((await b.count()) > 0) { await b.click({ force: true }); ac = "Apply"; break; } } catch {} } }
      if (!ac) { r.status = "not_easy_apply"; log("  ~ Company site (no Indeed apply button on the job page) - passed over, not counted"); return r; }
      log("  + Apply");
    }

    await mp.waitForTimeout(3000);
    at = getTab(mp.context(), mp);
    if (at) { await at.waitForLoadState("domcontentloaded").catch(() => {}); wt = at; await at.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {}); }
    else { const fr = await getFrame(mp); wt = fr || mp; }

    // Handle resume details page immediately after opening application
    await handleResumeDetailsPage(wt, log);

    const msg = await coverMsg(properName(cl.name), cl.role, job.title, co);
    let lastUrl = "", same = 0;

    for (let step = 0; step < 12; step++) {
      await _control.pauseGate(log);
      if (at) { await at.waitForTimeout(_speed.step); await at.waitForLoadState("domcontentloaded").catch(() => {}); }
      else await mp.waitForTimeout(_speed.step);

      // Indeed often opens the apply flow in an IFRAME first
      // (.../indeedapply/preloadresumeapply) and only hands off to a real tab a
      // second or two later. The surface was resolved once, 3s after the Apply
      // click, so whenever that tab was slow the engine latched onto the
      // preload iframe - a page with no buttons and no fields - and never
      // looked again. Every later step then saw nothing to click and the
      // application died at step 1 with "Stuck". Re-resolve each step.
      // The first step is generous: the application is still opening, and
      // Indeed can render the Apply control as a "loading" stub that accepts a
      // click before the flow exists. Later steps only need to cover a normal
      // page transition.
      // "You've already applied to this job": press Return to job search and
      // move on. Recorded as already_applied, so it is never tried again.
      {
        let doneHere = null, endKind = "";
        for (const o of [wt, at, mp]) {
          if (o && isApplyUrl(urlOfSurface(o))) { endKind = await endPageKind(o); if (endKind) { doneHere = o; break; } }
        }
        // Indeed's own confirmation: it went through (sometimes the last
        // button on a page is "Continue" and still submits).
        if (endKind === "submitted") {
          log("  +++ SUBMITTED +++");
          log("    (Indeed's confirmation page)");
          r.status = "submitted";
          break;
        }
        if (endKind === "closed") {
          log("  x Indeed says this job is no longer accepting applications - moving on");
          r.status = "job_closed";
          break;
        }
        if (endKind === "already") {
          log("  ~ Already applied to this job (same Indeed account) - passed over, not counted");
          await btn(doneHere, ["Return to job search"]).catch(() => {});
          r.status = "already_applied";
          r.reason = "ALREADY_APPLIED";
          break;
        }
      }

      const re = await resolveApplySurface(mp, at, wt, step === 0 ? 25000 : 8000);
      if (re.changed) {
        at = re.at; wt = re.wt;
        log("  [Surface] application moved to the " + re.kind + " - following it");
        await handleResumeDetailsPage(wt, log);
      } else if (!re.ok) {
        // The flow has ended or bounced out. Continuing here means driving
        // whatever page we landed on - which is how the engine ended up filling
        // SimplyHired's own job-search box and pressing "Search Jobs" through
        // the Continue fallback.
        log("  ~ Left Indeed for another website (LEFT_APPLICATION_FLOW) - not counted");
        log("    Reason: " + re.reason + " (" + hostOf(re.where) + ")");
        r.status = "left_application_flow";
        r.reason = re.reason;
        if (_onStep) await _onStep({ job, result: r, step, url: re.where, surface: "none", left: true }).catch(() => {});
        break;
      }
      // Verification-only: report which surface this step is being driven on.
      // Last skip-list check, on the application itself: its header names the
      // employer ("DataAnnotation - Cedar Creek, TX") even if the search card
      // and the job page did not.
      if (step === 0) {
        const head = await wt.evaluate(() => (document.body.innerText || "").slice(0, 400)).catch(() => "");
        const why = skipReason({ company: "", cardText: head, title: job.title }, cl.profile);
        if (why) {
          log(skipNote(why));
          r.status = "excluded";
          break;
        }
      }

      if (_onStep) await _onStep({ job, result: r, step, url: urlOfSurface(wt),
                                   surface: at ? "tab" : (wt === mp ? "main page" : "iframe") }).catch(() => {});

      const cur = at ? at.url() : (wt.url ? wt.url() : "");
      if (cur === lastUrl) {
        same++;
        if (same >= 3) {
          // The page can navigate away AFTER the surface check at the top of
          // this iteration, so confirm we are still on the application before
          // running recovery - otherwise the recovery clicks land on a job
          // board's search page.
          if (!(await isApplicationSurface(wt))) {
            log("  ~ Left Indeed for another website (LEFT_APPLICATION_FLOW) - not counted");
            log("    Reason: NOT_APPLICATION_PAGE (" + hostOf(urlOfSurface(wt)) + ")");
            r.status = "left_application_flow";
            r.reason = "NOT_APPLICATION_PAGE";
            break;
          }
          log("  ! Loop -- URL has not advanced. Attempting save/close recovery...");
          await wt.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
          const loopRecoveryButtons = ["Save Draft", "Save & Close", "Save and Close", "Save", "Close", "Exit"];
          let loopRecovered = false, loopSavedVia = "";
          for (const act of loopRecoveryButtons) {
            try {
              const rb  = await btn(wt, [act, act + ' application', act + ' draft']).catch(() => null);
              if (rb)  { loopRecovered = true; loopSavedVia = act; break; }
              const rb2 = await btn(mp, [act, act + ' application', act + ' draft']).catch(() => null);
              if (rb2) { loopRecovered = true; loopSavedVia = act; break; }
            } catch {}
          }
          let draftConfirmed = false;
          if (loopRecovered) {
            // The "Save application progress before you exit" dialog must be
            // confirmed (Save) and verified closed before claiming success.
            draftConfirmed = await confirmDraftSaved(wt, at || mp, log);
            if (draftConfirmed) log("  + ✅ Application saved for manual completion (" + loopSavedVia + ").");
          } else {
            log("  ! No Save/Close button found -- abandoning stuck application.");
          }
          logValidationFailure(log, r.company || job.company || '', 'Validation Loop',
            !loopRecovered ? 'No recovery button found'
              : (draftConfirmed ? 'Application saved for manual completion' : 'Save clicked but draft save not confirmed'), cur);
          if (_diagnose) await _diagnose(wt, { job, result: r, where: "validation-loop" }).catch(() => {});
          r.status = "stuck_in_form";
          break;
        }
      } else { same = 0; lastUrl = cur; }

      // Detect if navigation has left the Indeed Easy Apply flow
      if (/\/companies|\/career\/|\/cmp\/|\/salaries|\/jobs\?/.test(cur)) {
        log("  ! Left the apply flow (" + cur.split("?")[0].replace(/^https?:\/\/[^/]+/, "") + ") - skipping job");
        r.status = "left_apply_flow";
        break;
      }

      if (captchaSolver) {
        const solved = await solveCaptchaIfPresent(at || mp, log);
        if (solved) await mp.waitForTimeout(4000);
      }

      // Check for and handle resume details page (can appear at any point)
      await handleResumeDetailsPage(wt, log);

      await scrollAll(wt);

      // Dry run (verification only): drive the whole application exactly as
      // normal, but stop at the submit screen and save the draft instead of
      // sending it. Placed BEFORE every submit path - including the Review /
      // Continue clicks below, which use fallbackPrimary and would otherwise
      // press the review page's primary button, which is Submit.
      if (_dryRun && await submitScreenPresent(wt)) {
        log("  [Dry run] Reached the submit screen - saving the draft instead of submitting.");
        await saveAndCloseRecovery(wt, mp, at, r, job, cl, log, 'DryRun');
        r.status = "reached_submit_dryrun";
        break;
      }

      let sub = await btn(wt, ["Submit your application", "Submit application", "Submit"]);
      if (sub) {
        const prevUrl = at ? at.url() : (wt.url ? (wt.url()||"") : "");
        let succeeded = false;

        // NEW: Track actual application progress
        let lastState = await captureApplicationState(wt, at);
        let noProgressAttempts = 0;
        const MAX_NO_PROGRESS_ATTEMPTS = 5;

        for (let attempt = 0; attempt < 15; attempt++) {
          await wt.waitForTimeout(1500);
          const curUrl = at ? at.url() : (wt.url ? (wt.url()||"") : "");
          if (curUrl && curUrl !== prevUrl) { succeeded = true; break; }
          // Indeed can show its confirmation without changing the address -
          // three BCBA applications were reported "abandoned" that way.
          { const ek = await endPageKind(wt).catch(() => "");
            if (ek === "submitted" || ek === "already") { succeeded = true; break; } }

          // Check for resume details page that might appear during submission
          await handleResumeDetailsPage(wt, log);

          // Capture current application state
          const currentState = await captureApplicationState(wt, at);

          // Detect any forward progression
          const progressIndicators = detectProgressionIndicators(lastState, currentState);
          const makingProgress = progressIndicators.length > 0;

          // Check for validation errors
          const errs = await detectValidationErrorsOnPage(wt);

          if (makingProgress) {
            // APPLICATION IS ADVANCING - RESET COUNTER
            noProgressAttempts = 0;
            lastState = currentState;

            if (progressIndicators.length > 0) {
              log("  [Retry " + (attempt+1) + "] ✓ Progress detected: " + progressIndicators[0]);
            }

            // Try to fix any remaining validation errors
            if (errs && errs.length) {
              const fixed = await attemptToResolveValidationError(wt, errs, cl.profile || {}, log);
              if (fixed) {
                log("    [Smart Recovery] ✓ Fixed missing field while progressing");
              }
            }

            // Retry the submission/navigation
            await btn(wt, ["Submit your application", "Submit application", "Submit", "Continue", "Next"]).catch(()=>{});
            continue;
          }

          // NO PROGRESS DETECTED - INCREMENT COUNTER
          noProgressAttempts++;

          if (errs && errs.length) {
            log("  [Retry " + (attempt+1) + "] Validation error persists, no progress (attempt " + noProgressAttempts + "/" + MAX_NO_PROGRESS_ATTEMPTS + ")");

            // Give up if no progress after several attempts
            if (noProgressAttempts >= MAX_NO_PROGRESS_ATTEMPTS) {
              log("  [Retry] Unable to make progress - exhausted retry attempts");
              logValidationFailure(log, r.company || job.company || '', 'Submit', 'No progress after ' + attempt + ' attempts despite retry strategies', errs.map(e=>e.snippet).join(' | '));
              break; // Exit to Save recovery
            }

            // Try intelligent strategies to fix the errors
            if (noProgressAttempts === 1) {
              // First no-progress attempt: Smart recovery
              const fixed = await attemptToResolveValidationError(wt, errs, cl.profile || {}, log);
              if (fixed) {
                log("    ✓ Field auto-fixed. Retrying...");
                await wt.waitForTimeout(800);
              }
            } else if (noProgressAttempts === 2) {
              // Second no-progress attempt: Full refill
              log("  [Retry " + (attempt+1) + "] Full form refill strategy...");
              try {
                await fillFormWithRescan(wt, cl.name, cl.profile || {}, log);
                await ensureRadiosAnswered(wt, cl.profile || {}, log);
              } catch (err) {
                logValidationFailure(log, r.company || job.company || '', 'Submit', 'Refill attempt threw exception', err?.message || '');
              }
            } else if (noProgressAttempts === 3) {
              // Third no-progress attempt: Comprehensive scan for all required fields
              log("  [Retry " + (attempt+1) + "] Comprehensive scan for all unanswered required fields...");
              await comprehensiveScanAndFixRequiredFields(wt, cl.profile || {}, log);
            } else if (noProgressAttempts === 4) {
              // Fourth no-progress attempt: Scroll and check
              log("  [Retry " + (attempt+1) + "] Scrolling page and retrying...");
              await scrollAll(wt);
            }
            // Continue with retries 5+ : just keep trying

            await btn(wt, ["Submit your application", "Submit application", "Submit", "Continue", "Next"]).catch(()=>{});
            continue;
          } else {
            // No errors but no progress - just keep trying
            log("  [Retry " + (attempt+1) + "] No errors detected, retrying...");
            noProgressAttempts++;

            if (noProgressAttempts > MAX_NO_PROGRESS_ATTEMPTS) {
              log("  [Retry] Exhausted retry attempts without errors or progress");
              break; // Something is stuck
            }

            await btn(wt, ["Submit your application", "Submit application", "Submit", "Continue", "Next"]).catch(()=>{});
            continue;
          }
        }

        if (!succeeded) {
          await saveAndCloseRecovery(wt, mp, at, r, job, cl, log, 'Submit');
          break;

        }

        await wt.waitForTimeout(1500);
        const postErrs = await detectValidationErrorsOnPage(wt);
        if (postErrs && postErrs.length) {
          logValidationFailure(log, r.company || job.company || '', 'Submit', 'Validation errors after successful submit navigation', postErrs.map(e=>e.snippet).join(' | '));
          r.status = 'validation_failed';
          break;
        }

        log("  +++ SUBMITTED +++");
        r.status = "submitted";
        await wt.waitForTimeout(3000);
        await btn(wt, ["Return to job search", "Return", "Done", "Close"]).catch(() => {});
        if (at) { await at.waitForTimeout(500); await at.close().catch(() => {}); }
        break;
      }

      await fillFormWithRescan(wt, cl.name, cl.profile || {}, log);
      // Safety net: never press Continue with a required Yes/No left blank.
      await ensureRadiosAnswered(wt, cl.profile || {}, log);

      // AI failure recovery. This is a normal, successful outcome - NOT a run
      // failure: the AI already retried AI_MAX_TRIES times and logged why each
      // attempt failed, so instead of spinning on a question it cannot answer we
      // save the application as a draft via the EXISTING Save & Close recovery,
      // mark it for manual completion, and move straight on to the next job.
      // The user finishes these few from Indeed's Saved Applications list.
      // A question the engine refused to guess at cannot be resolved by
      // retrying - save the draft so a human can finish it, exactly as the AI
      // exhaustion path does, rather than pressing Continue with it blank.
      if (_uncertain.length) {
        log("  ! " + _uncertain.length + " question(s) could not be answered truthfully - saving for manual completion:");
        for (const q of _uncertain) log("      - " + q);
        logValidationFailure(log, r.company || job.company || '', 'Form fill', 'Saved for manual completion: unanswerable question(s)', _uncertain.join(" | "));
        await saveAndCloseRecovery(wt, mp, at, r, job, cl, log, 'Uncertain');
        if (r.status === 'validation_saved') r.status = 'saved_for_manual_completion';
        r.reason = "UNCERTAIN_QUESTION";
        break;
      }

      if (aiExhausted()) {
        if (_diagnose) await _diagnose(wt, { job, result: r, where: "ai-exhausted" }).catch(() => {});
        log("  ! " + aiFailureReason() + " - stopping retries for this application.");
        logValidationFailure(log, r.company || job.company || '', 'AI', aiFailureReason(), cur);
        await saveAndCloseRecovery(wt, mp, at, r, job, cl, log, 'AI');
        if (r.status === 'validation_saved') {
          r.status = 'saved_for_manual_completion';
          log("  + Saved for Manual Completion - finish it later from your Saved Applications. Continuing to the next job.");
        }
        break;
      }

      try { await fillLeftoverTextareas(wt, msg, log); } catch {}

      await scrollAll(wt);

      // Second dry-run guard. Filling this page can turn it into the submit
      // screen, so the check at the top of the iteration is not sufficient on
      // its own - and letting a real application go out is not a mistake worth
      // risking for one line.
      if (_dryRun && await submitScreenPresent(wt)) {
        log("  [Dry run] Submit screen appeared after filling - saving the draft instead of submitting.");
        await saveAndCloseRecovery(wt, mp, at, r, job, cl, log, 'DryRun');
        r.status = "reached_submit_dryrun";
        break;
      }

      sub = await btn(wt, ["Submit your application", "Submit application", "Submit"]);
      if (sub) {
        log("  +++ SUBMITTED +++"); r.status = "submitted";
        await wt.waitForTimeout(3000); await btn(wt, ["Return to job search", "Return", "Done", "Close"]).catch(() => {});
        if (at) { await at.waitForTimeout(500); await at.close().catch(() => {}); }
        break;
      }

      // Last line of defence before the two clicks that use fallbackPrimary.
      // On a job board's search page the primary button is "Search Jobs", so
      // pressing it here is how the engine wandered off into browsing.
      if (!(await isApplicationSurface(wt))) {
        log("  ~ Left Indeed for another website (LEFT_APPLICATION_FLOW) - not counted");
        log("    Reason: NOT_APPLICATION_PAGE (" + hostOf(urlOfSurface(wt)) + ")");
        r.status = "left_application_flow";
        r.reason = "NOT_APPLICATION_PAGE";
        break;
      }

      // What the page looked like before the click, so the wait after it ends
      // the moment the next page shows - it used to sleep 3 seconds per page.
      const beforeSig = await pageSignature(wt);
      const rev = await btn(wt, ["Review your application", "Review details", "Review", "Continue to review", "Preview"], { fallbackPrimary: true });
      if (rev) {
        log("  -> " + rev);
        const beforeUrl = wt.url ? (wt.url() || "") : "";
        await waitForAdvance(wt, beforeSig, 4000);
        const afterUrl = wt.url ? (wt.url() || "") : "";
        if (beforeUrl === afterUrl) {
          const errs = await detectValidationErrorsOnPage(wt);
          if (errs && errs.length) {
            logValidationFailure(log, r.company || job.company || '', 'Review', 'Navigation did not advance after Review click', errs.map(e=>e.snippet).join(' | '));
            for (const d of await describeFlaggedControls(wt)) log("    flagged control: " + d);
          }
        }
        continue;
      }

      // "Apply anyway" / "Continue applying": Indeed's "you may not meet the
      // employer's requirements" screen. The operator's rule is to apply anyway.
      let cont = await btn(wt, ["Continue", "Next", "Save and continue", "Apply anyway", "Continue applying",
                                "Continue anyway", "Continue to application", "Continue with application"], { fallbackPrimary: true });
      if (cont) {
        log("  -> " + cont);
        const beforeUrl = wt.url ? (wt.url() || "") : "";
        await waitForAdvance(wt, beforeSig, 4000);
        const afterUrl = wt.url ? (wt.url() || "") : "";
        if (beforeUrl === afterUrl) {
          const errs = await detectValidationErrorsOnPage(wt);
          if (errs && errs.length) {
            logValidationFailure(log, r.company || job.company || '', 'Continue', 'Navigation did not advance after Continue click', errs.map(e=>e.snippet).join(' | '));
            for (const d of await describeFlaggedControls(wt)) log("    flagged control: " + d);
          }
        }
        continue;
      }

      if (wt !== mp) {
        await scrollAll(mp);
        const mc = await btn(mp, ["Continue", "Next", "Submit"]);
        if (mc) {
          log("  -> " + mc);
          const beforeUrl = mp.url ? (mp.url() || "") : "";
          await mp.waitForTimeout(1500);
          const afterUrl = mp.url ? (mp.url() || "") : "";
          if (beforeUrl === afterUrl) {
            const errs = await detectValidationErrorsOnPage(mp);
            if (errs && errs.length) {
              logValidationFailure(log, r.company || job.company || '', 'Continue', 'Navigation did not advance after Continue click', errs.map(e=>e.snippet).join(' | '));
            }
          }
          await mp.waitForTimeout(1500);
          continue;
        }
      }

      // No Continue / Review / Submit button. A page still settling - right
      // after a CAPTCHA, or while Indeed re-renders the step - shows none for
      // a moment, and saving the draft at that instant gave up on applications
      // a person would simply have finished. Give it time first: wait, solve
      // any CAPTCHA, answer anything new, and look again.
      {
        let late = null;
        for (let tries = 1; tries <= 3 && !late; tries++) {
          log("  ... no Continue button yet - giving the page time (" + tries + "/3)");
          try { await wt.waitForTimeout(2500); } catch { break; }
          if (captchaSolver) {
            try { if (await solveCaptchaIfPresent(at || mp, log)) await mp.waitForTimeout(3000); } catch {}
          }
          // The submit screen and the already-applied page are handled at the
          // top of the next step, by the paths built for them.
          if (await submitScreenPresent(wt).catch(() => false) || await endPageKind(wt)) { late = "next-step"; break; }
          try {
            await fillFormWithRescan(wt, cl.name, cl.profile || {}, log);
            await ensureRadiosAnswered(wt, cl.profile || {}, log);
          } catch {}
          late = await btn(wt, ["Continue", "Next", "Review your application", "Save and continue", "Apply anyway",
                                "Continue applying", "Continue anyway", "Continue to application"], { fallbackPrimary: true });
          if (late) {
            log("  -> " + late);
            await waitForAdvance(wt, beforeSig, 4000);
          }
        }
        if (late) continue;
      }

      if (_diagnose) await _diagnose(wt, { job, result: r, where: "step-limit" }).catch(() => {});
      log("  ! Stuck " + (step+1));
      // Everything typed so far is still on the page. Save it as a draft so a
      // human can finish it, rather than abandoning the work.
      await saveAndCloseRecovery(wt, mp, at, r, job, cl, log, 'StepLimit').catch(() => {});
      if (r.status === 'validation_saved') r.status = 'saved_for_manual_completion';
      else if (r.status !== 'saved_for_manual_completion') r.status = "stuck_in_form";
      break;
    }

    if (r.status === "unknown") r.status = "incomplete";
    if (at) try { await at.close(); } catch {}
    try { const cb = mp.locator('[aria-label="close"],[aria-label="Close"]').first(); if ((await cb.count()) > 0) await cb.click(); } catch {}
  } catch (e) {
    r.status = "error";
    r.error = e.message;
    // Name the failing step and control, not just the exception. These reach
    // the database via onResult, so a failed job can be diagnosed and retried
    // without re-reading the whole log.
    r.lastStep = _lastAction.step;
    r.lastSelector = _lastAction.selector;
    log("  x " + e.message + (_lastAction.selector ? ' (at: "' + _lastAction.selector + '")' : ""));

    // Last resort: an application that failed mid-way has real answers on the
    // page. Try to save it as a draft so the work survives and a human can
    // finish it. A user-requested stop is NOT a failure - honour it and do
    // nothing further. This must never throw, or it would mask the original
    // error that actually explains the failure.
    if (!/stopped by user/i.test(String(e && e.message))) {
      try {
        const surface = wt || at || mp;
        if (surface) {
          log("  [Save Recovery] Application failed - trying to save it as a draft.");
          await saveAndCloseRecovery(surface, mp, at, r, job, cl, log, 'Error');
          if (r.status === 'validation_saved' || r.status === 'saved_for_manual_completion') {
            log("  + Draft saved despite the failure - it can be finished by hand.");
            r.savedAfterError = true;
          }
          // The error stays the headline status; the save is recorded alongside
          // it so the database still shows WHY this application failed.
          r.status = "error";
        }
      } catch (saveErr) {
        log("  ! Could not save the draft after the failure: " + (saveErr && saveErr.message));
      }
    }
  }
  await cleanup(mp); return r;
}
