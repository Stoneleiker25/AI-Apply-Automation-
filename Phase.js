import { chromium } from "playwright";
import OpenAI from "openai";
import fs from "fs";
import path from "path";
import { config } from "dotenv";
import TwoCaptcha from "@2captcha/captcha-solver";

config();

let _ai, _rt, _rp, _pr, _cn, _speed;
const SPEEDS = {
  fast:   { slowMo: 20,  jobMin: 3000,  jobMax: 6000,  step: 600 },
  normal: { slowMo: 75,  jobMin: 5000,  jobMax: 9000,  step: 1200 },
  safe:   { slowMo: 150, jobMin: 9000,  jobMax: 15000, step: 2200 }
};

const T = 20000;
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

// Initialize 2Captcha Engine
const captchaSolver = process.env.TWOCAPTCHA_API_KEY 
  ? new TwoCaptcha.Solver(process.env.TWOCAPTCHA_API_KEY)
  : null;

function esc(id){ return String(id).replace(/([^a-zA-Z0-9_-])/g, "\\$1"); }

function cleanPhone(raw){
  if(!raw) return "";
  const first = String(raw).split(/[,;/]| or /i)[0];
  let d = first.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10) return first.trim();
  return d.slice(0,3)+"-"+d.slice(3,6)+"-"+d.slice(6);
}

async function isLoggedIn(pg){
  try {
    const u = pg.url();
    if (u.includes("/account/login") || u.includes("secure.indeed.com/auth")) return false;
    if (u.includes("indeed.com") && !u.includes("login")) return true;
  } catch {}
  return false;
}

async function waitForLogin(pg, log){
  log("[8] waitForLogin entered");
  log("Opening Indeed login..."); log(">> Sign in manually in Chrome <<");
  const url = "https://secure.indeed.com/account/login";
  log("[5] About to navigate");
  log("URL:", url);
  log("[6] page.goto started");
  console.log("Navigating to:", url);
  await pg.goto(url, { timeout: T, waitUntil: "domcontentloaded" });
  console.log("Navigation finished:", await pg.url());
  log("[7] page.goto completed");
  for (let i = 0; i < 100; i++) {
    await pg.waitForTimeout(3000);
    if (await isLoggedIn(pg)) { log("Login detected!"); return true; }
    if (i % 5 === 4) log("  Waiting... (" + Math.round((i + 1) * 3 / 60) + "min)");
  }
  return false;
}

async function scrollAll(t){
  try { await t.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 3)); await t.waitForTimeout(50); } catch {}
  try { await t.evaluate(() => window.scrollTo(0, document.body.scrollHeight * 2 / 3)); await t.waitForTimeout(50); } catch {}
  try { await t.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await t.waitForTimeout(50); } catch {}
  try { await t.keyboard.press("End"); } catch {}
}

const NAV_SEL = 'header,nav,footer,[role="navigation"],[role="banner"],[role="contentinfo"],#gnav,#gnav-main-container,[data-gnav-element-name],[id^="gnav"],[class*="gnav"]';

async function isNav(el){
  try { return await el.evaluate((e, sel) => !!e.closest(sel), NAV_SEL); } catch { return false; }
}

async function tryClick(t, sel, force){
  const loc = t.locator(sel);
  let n = 0;
  try { n = await loc.count(); } catch { return false; }
  for (let i = 0; i < Math.min(n, 8); i++) {
    const el = loc.nth(i);
    try {
      if (await isNav(el)) continue;
      if (!force && !(await el.isVisible({timeout:300}).catch(()=>false))) continue;
      await el.scrollIntoViewIfNeeded().catch(()=>{});
      await el.click(force ? {force:true} : {});
      return true;
    } catch {}
  }
  return false;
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
- Sound confident, professional, and human.
- Never invent experience or qualifications.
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

Resume:
${(_rt || "").substring(0,3000)}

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

// --- Validation helpers ---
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
}

async function aiGetExperienceYears(questionText){
  if (!_rt) return "3";
  try {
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
      ]
    });
    const num = parseInt(r.choices[0].message.content.trim());
    return isNaN(num) ? "3" : String(num);
  } catch {
    return "3";
  }
}


async function aiPickOption(question, options){
  const _C = () => options.length > 1 ? 1 : 0;
  if (!_rt && !question) return _C();
  try {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
{
  role: "system",
  content: `You are completing a real job application.

Use the applicant's profile and resume to answer exactly as the applicant would.

Rules:
- Read the resume before answering.
- Use work history, duties, education, certifications, projects, and skills.
- Infer reasonable experience from the resume.
- Never invent jobs, certifications, licenses, or degrees.
- Never exaggerate experience.
- Choose the most truthful option.
- Confidence: resume evidence -> Yes; implied experience -> Yes; no evidence -> No.
- If uncertain choose No (conservative). Never invent skills absent from resume.
- Reply ONLY with the option number.
- Do not explain your answer.`
},
{
  role: "user",
  content:
`Applicant Profile:
${JSON.stringify(_pr, null, 2)}

Resume:
${(_rt || "").substring(0,3000)}

Question:
${question}

Options:
${options.map((o,i)=>`${i}: ${o}`).join("\n")}

Reply ONLY with the option number.`
}
]
    });
    const _raw = (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content || '').trim();
    if (!_raw) { console.error('[aiPick] Empty OpenAI response'); return _C(); }
    const n = parseInt(_raw);
    if (isNaN(n)) { console.error('[aiPick] Non-numeric response:', _raw.slice(0,80)); return _C(); }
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

function getSmartProfileValue(pr, intent){
  if (!pr) return null;
  const raw = (value) => value == null ? '' : String(value).trim();
  switch(intent){
    case 'desiredSalary':
      return raw(pr.desiredSalary) || raw(pr.expectedSalary) || raw(pr.salary) || null;
    case 'desiredHourlyRate':
      return raw(pr.desiredHourlyRate) || raw(pr.hourlyRate) || raw(pr.expectedHourlyRate) || null;
    case 'startDate':
      return raw(pr.startDate) || raw(pr.earliestStartDate) || raw(pr.availability) || null;
    case 'noticePeriod':
      return raw(pr.noticePeriod) || raw(pr.availability) || null;
    case 'driversLicense':
      return raw(pr.driversLicense) || raw(pr.driverLicense) || null;
    case 'willingToRelocate':
      return raw(pr.willingToRelocate) || raw(pr.relocate) || raw(pr.relocation) || null;
    case 'willingToTravel':
      return raw(pr.willingToTravel) || raw(pr.travel) || raw(pr.traveling) || null;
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

// ─── KEEP: 2CAPTCHA CHALLENGE LAYER ───────────────────────────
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

function decideAnswer(qText, optTexts, pr) {
  const q = qText.toLowerCase();

  const smart = getSmartIntentAnswer(q, pr);
  if (smart) return smart;

  const hasYesNo =
    optTexts.some(o => o.toLowerCase().startsWith("yes")) &&
    optTexts.some(o => o.toLowerCase().startsWith("no"));

  // Sponsorship / Visa
  if (
    q.includes("sponsor") ||
    q.includes("sponsorship") ||
    q.includes("visa") ||
    q.includes("immigration") ||
    q.includes("h-1b") ||
    q.includes("h1b") ||
    q.includes("work permit")
  )
    return String(pr.sponsorship).toLowerCase() === "yes" ? "Yes" : "No";

  // Current employee
  if (
    q.includes("current team member") ||
    q.includes("current employee") ||
    q.includes("currently employed")
  )
    return "No";

  // Referral
  if (
    q.includes("referred") ||
    q.includes("were you referred") ||
    q.includes("referral")
  )
    return "No";

  // Non-compete
  if (
    q.includes("non-compete") ||
    q.includes("noncompete") ||
    q.includes("prohibit you from")
  )
    return "No";

  // AI / Data processing opt out
  if (
    q.includes("opt out") ||
    q.includes("optout") ||
    q.includes("opt-out")
  )
    return "No";

  // Disability (until dashboard supports it)
if (
  q.includes("disability") ||
  q.includes("disabled") ||
  q.includes("disability status") ||
  q.includes("disability questionnaire") ||
  q.includes("disability form") ||
  q.includes("voluntary disability") ||
  q.includes("boxes below") ||
  q.includes("check one of the boxes") ||
  q.includes("check one of the following")
)
  return "Yes";

  // Employment
  if (
    q.includes("do not currently employ") ||
    q.includes("do not employ")
  )
    return "No";

  // Work authorization
  if (
    q.includes("citizen") ||
    q.includes("authorized") ||
    q.includes("eligible to work") ||
    q.includes("right to work") ||
    q.includes("work authorization") ||
    q.includes("employment authorization") ||
    q.includes("legally authorized")
  )
    return String(pr.usCitizen).toLowerCase() === "no" ? "No" : "Yes";

  // Background check
  if (
    q.includes("background") ||
    q.includes("background check") ||
    q.includes("criminal")
  )
    return "Yes";

  // Drug test
  if (
    q.includes("drug") ||
    q.includes("drug test") ||
    q.includes("drug screen") ||
    q.includes("drug screening")
  )
    return "Yes";

  // Age eligibility
  if (
    q.includes("18 years") ||
    q.includes("at least 18") ||
    q.includes("over 18") ||
    q.includes("age of 18")
  )
    return "Yes";

  // Relocation
  if (
    q.includes("relocat") ||
    q.includes("moving")
  )
    return "Yes";

  // Travel
  if (
    q.includes("travel") ||
    q.includes("traveling")
  )
    return "Yes";

  // Gender (dashboard driven)
  if (
    q.includes("gender") ||
    q.includes("sex")
  )
    return pr.gender || "decline";

  // Race / Ethnicity (dashboard driven)
  if (
    q.includes("ethnicity") ||
    q.includes("race") ||
    q.includes("hispanic") ||
    q.includes("latino")
  )
    return pr.ethnicity || "decline";

  // Veteran (dashboard driven)
  if (
    q.includes("veteran") ||
    q.includes("military")
  )
    return String(pr.veteran).toLowerCase() === "yes"
      ? "Yes"
      : String(pr.veteran).toLowerCase() === "no"
      ? "No"
      : "decline";

  // Phone type
  if (
    q.includes("type") &&
    (q.includes("mobile") ||
      q.includes("home") ||
      q.includes("work"))
  )
    return "Mobile";

  // Generic Yes / No -- delegate to AI (high/medium confidence -> Yes; no evidence -> No)
  if (hasYesNo)
    return "__AI__";

  // Let AI answer everything else
  return "__AI__";
}

// ─── FORM FILLER ───────────────────────────────────────────────
async function fillForm(t, clientName, profile, log) {
  const pName = properName(clientName);

  await scrollAll(t); await t.waitForTimeout(500); await scrollAll(t);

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

          // Verify upload: check file input.files or page text
          const uploadedName = await fi.first().evaluate((input) => (input.files && input.files.length) ? input.files[0].name : (input.value || ''));
          const base = path.basename(_rp || '');
          const pageHasName = await t.evaluate((name) => document.body && document.body.innerText && name ? document.body.innerText.includes(name) : false, base);
          if (!uploadedName || (!pageHasName && (!uploadedName || !uploadedName.includes(base)))) {
            logValidationFailure(log, profile.company || '', 'Resume Upload', 'Resume upload failed', uploadedName || base);
            return false;
          }
        }
      } catch (e) {
        logValidationFailure(log, profile.company || '', 'Resume Upload', 'Resume upload exception: ' + (e && e.message), 'resume');
        return false;
      }
    }
    if (isResumePage) return true;
  }

  const formData = await t.evaluate(() => {
    const result = { radios: [], texts: [], textareas: [], checkboxes: [], dropdowns: [] };

    const groups = {};
    document.querySelectorAll('input[type="radio"]').forEach(r => {
      const n = r.getAttribute("name"); if (!n) return;
      if (!groups[n]) groups[n] = [];
      const lbl = r.closest("label") || document.querySelector('label[for="' + r.id + '"]');
      groups[n].push({ id: r.id, text: lbl ? lbl.textContent.trim() : "", checked: r.checked });
    });
    for (const [name, opts] of Object.entries(groups)) {
      if (opts.some(o => o.checked)) continue;
      const firstRadio = document.querySelector('input[type="radio"][name="' + name + '"]');
      let qText = "";

      // Walk up looking for descriptive text (existing behavior)
      let p = firstRadio?.parentElement;
      for (let i = 0; i < 10 && p; i++) {
        if (p.textContent && p.textContent.length > 20 && p.textContent.length < 800) {
          qText = p.textContent.trim();
          break;
        }
        p = p.parentElement;
      }

      // Fieldset / legend (semantic grouping)
      if (!qText) {
        const fs = firstRadio?.closest('fieldset');
        const legend = fs ? fs.querySelector('legend') : null;
        if (legend && legend.textContent && legend.textContent.trim()) qText = legend.textContent.trim();
      }

      // aria-labelledby on the input
      if (!qText) {
        try {
          const alb = firstRadio && firstRadio.getAttribute && firstRadio.getAttribute('aria-labelledby');
          if (alb) {
            const txt = alb.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" ");
            if (txt.trim()) qText = txt.trim();
          }
        } catch {}
      }

      // Nearby heading elements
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

      // Grouping containers (role=group or common class names)
      if (!qText) {
        const grp = firstRadio?.closest('[role="group"], .question, .form-group, .field-group, .radio-group');
        if (grp && grp.textContent && grp.textContent.trim()) qText = grp.textContent.trim();
      }

      result.radios.push({ name, question: qText.substring(0, 400), options: opts.map(o => o.text) });
    }

    const labelFor = (el) => {
      const wrap = el.closest("label");
      if (wrap && wrap.textContent.trim()) return wrap.textContent.trim();

      // explicit label[for=id]
      if (el.id) {
        try {
          const f = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (f && f.textContent.trim()) return f.textContent.trim();
        } catch {}
      }

      // ARIA labels
      const al = el.getAttribute("aria-label");
      if (al && al.trim()) return al.trim();
      const alb = el.getAttribute("aria-labelledby");
      if (alb) {
        const txt = alb.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" ");
        if (txt.trim()) return txt.trim();
      }

      // Floating labels / framework label nodes (e.g., Material UI)
      const floatLabel = el.closest('[class*="MuiInput"]')?.querySelector('.MuiInputLabel-root, .MuiFormLabel-root, .floating-label');
      if (floatLabel && floatLabel.textContent && floatLabel.textContent.trim()) return floatLabel.textContent.trim();

      // Sibling text nodes often used by modern frameworks
      let p = el.previousElementSibling;
      for (let i = 0; i < 6 && p; i++) {
        if (p.textContent && p.textContent.trim() && p.textContent.trim().length < 500) return p.textContent.trim();
        p = p.previousElementSibling;
      }

      // Search up the DOM for nearby label/legend or visually-hidden labels
      let a = el.parentElement;
      for (let i = 0; i < 6 && a; i++) {
        const lab = a.querySelector('label,legend, [class*="label"], [data-label]');
        if (lab && lab.textContent && lab.textContent.trim()) return lab.textContent.trim();

        // detect visually hidden labels (sr-only / visually-hidden)
        const vh = a.querySelector('.sr-only, .visually-hidden, .u-visually-hidden');
        if (vh && vh.textContent && vh.textContent.trim()) return vh.textContent.trim();

        a = a.parentElement;
      }

      // Fallback: aria-describedby often contains useful context
      const ad = el.getAttribute('aria-describedby');
      if (ad) {
        const txt = ad.split(/\s+/).map(i => (document.getElementById(i) || {}).textContent || "").join(" ");
        if (txt.trim()) return txt.trim();
      }

      return "";
    };

    const TEXT_SEL = 'input[type="text"],input[type="number"],input[type="tel"],input[type="email"],input[type="date"]';
    document.querySelectorAll(TEXT_SEL).forEach((inp, idx) => {
      const lt = labelFor(inp).trim();
      const ph = inp.getAttribute("placeholder") || "";
      const nm = inp.getAttribute("name") || "";
      const ac = inp.getAttribute("autocomplete") || "";
      const ctx = (lt + " " + ph + " " + nm + " " + ac).toLowerCase();

      const isIdentity = /first name|given name|fname|last name|surname|family name|lname|full name|your name|legal name|phone|mobile|telephone|\btel\b|email/.test(ctx)
                         || inp.type === "tel" || inp.type === "email";

      const isKnown = /zip|postal|city|state|street|address|signature|date|salary|wage|compensation|year|experience/.test(ctx);

      const hasValue = !!(inp.value && inp.value.trim());
      const req = inp.getAttribute("required") !== null || inp.getAttribute("aria-required") === "true";

      if (!isIdentity) { if (hasValue) return; if (!req && !isKnown) return; }

      result.texts.push({ idx, id: inp.id, type: inp.type, label: lt, placeholder: ph, name: nm, autocomplete: ac, overwrite: isIdentity, required: req, current: inp.value || "" });
    });

    document.querySelectorAll("textarea").forEach(ta => {
      if (ta.value && ta.value.trim()) return;
      const req = ta.getAttribute("required") !== null || ta.getAttribute("aria-required") === "true";
      let ctx = ""; let p = ta.parentElement;
      for (let i = 0; i < 5 && p; i++) {
        if (p.textContent.length > 20 && p.textContent.length < 500) { ctx = p.textContent.trim(); break; }
        p = p.parentElement;
      }
      if (req || ctx.toLowerCase().includes("n/a") || ctx.toLowerCase().includes("required")) result.textareas.push({ id: ta.id, context: ctx.substring(0, 200) });
    });

    // Detect rich text editors (Draft.js, Quill, Slate, ProseMirror, contenteditable targets)
    try {
      const rteSelectors = ['[contenteditable="true"]', '.ql-editor', '.ProseMirror', '.public-DraftEditor-content', '.slate-editor', '.DraftEditor-root', '.ck-content'];
      const nodes = document.querySelectorAll(rteSelectors.join(','));
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const txt = (el.textContent || el.innerText || '').trim();
        if (txt) continue; // already has content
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
  if ((cb.id || "").includes("recaptcha")) return;

  const lbl =
    cb.closest("label") ||
    document.querySelector('label[for="' + cb.id + '"]');

  const aria =
    cb.getAttribute("aria-label") || "";

  const parent =
    (cb.parentElement?.textContent || "").trim().slice(0, 200);

  result.checkboxes.push({
    id: cb.id,
    label: lbl ? lbl.textContent.trim() : "",
    aria,
    parent
  });
});
    document.querySelectorAll("select").forEach(sel => {
      if (sel.value && sel.selectedIndex > 0) return;
      const lbl = sel.closest("label") || document.querySelector('label[for="' + sel.id + '"]');
      const lt = lbl ? lbl.textContent.trim() : "";
      const opts = [...sel.querySelectorAll("option")].map(o => ({ value: o.value, text: o.textContent.trim() }));
      result.dropdowns.push({ id: sel.id, label: lt, options: opts });
    });

    return result;
  });

  // 1. Radios
  for (const group of formData.radios) {
    const answer = decideAnswer(group.question, group.options, profile);
    let targetIdx = -1;

    if (answer === "__AI__") {
      targetIdx = await aiPickOption(group.question, group.options);
    } else if (answer === "decline") {
      const variants = ["do not wish", "don't wish", "prefer not", "decline", "not to disclose", "do not want", "choose not", "rather not", "opt out", "i do not want to answer", "no, i do not have a disability"];
      for (let i = 0; i < group.options.length && targetIdx === -1; i++) {
        const o = group.options[i].toLowerCase();
        if (variants.some(v => o.includes(v))) targetIdx = i;
      }
      if (targetIdx === -1) targetIdx = 0;
    } else {
      for (let i = 0; i < group.options.length; i++) {
        if (group.options[i].toLowerCase().startsWith(answer.toLowerCase()) || group.options[i] === answer) { targetIdx = i; break; }
      }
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
        await radio.scrollIntoViewIfNeeded().catch(() => {});
        await radio.waitForElementState("stable").catch(() => {});

        const box = await radio.boundingBox().catch(() => null);
        if (box) {
          await t.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await t.waitForTimeout(300);
          if (await radio.isChecked().catch(() => false)) continue;
        }

        await radio.click({ force: true }).catch(() => {});
        await t.waitForTimeout(300);
        if (await radio.isChecked().catch(() => false)) continue;

        await t.evaluate(({ name, idx }) => {
          const radios = document.querySelectorAll('input[type="radio"][name="' + name + '"]');
          if (!radios[idx]) return;
          radios[idx].checked = true;
          radios[idx].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          radios[idx].dispatchEvent(new Event('change', { bubbles: true }));
          radios[idx].dispatchEvent(new Event('input', { bubbles: true }));
        }, { name: group.name, idx: targetIdx }).catch(() => {});
        await t.waitForTimeout(300);
        const checked = await radio.isChecked().catch(() => false);
        if (!checked) {
          logValidationFailure(log, profile.company || '', 'Form fill', 'Radio selection failed', group.question || group.name);
          return false;
        }
      }
    } catch {}
  }

// 2. Text Inputs
for (const inp of formData.texts) {
  const ctx = (inp.label + " " + inp.placeholder + " " + (inp.name || "") + " " + (inp.autocomplete || "")).toLowerCase();
  let val = null;

  const FIRST_NAME =
    /(first\s*name|given\s*name|forename|\bfname\b|preferred\s*name)/i;

  const LAST_NAME =
    /(last\s*name|family\s*name|surname|\blname\b|last\/family\s*name)/i;

  const FULL_NAME =
    /(full\s*name|legal\s*name|your\s*name|applicant\s*name|candidate\s*name|signature|type\s+your\s+full\s+name|enter\s+your\s+name|first\s+and\s+last)/i;

  const parts = pName.trim().split(/\s+/);
  const firstName = parts[0] || pName;
  const lastName = parts.slice(1).join(" ") || pName;

  if (ctx.includes("middle"))
    continue;

  else if (FIRST_NAME.test(ctx))
    val = firstName;

  else if (LAST_NAME.test(ctx))
    val = lastName;

  else if (
    FULL_NAME.test(ctx) ||
    (ctx.includes("name") &&
      !ctx.includes("company") &&
      !ctx.includes("user"))
  )
    val = pName;

  else if (ctx.includes("phone") || ctx.includes("mobile") || ctx.includes("telephone") || inp.type === "tel") {
    if (!profile.phone) continue;
    val = cleanPhone(profile.phone);
  }

  else if (ctx.includes("email") || inp.type === "email") {
    if (!profile.email) continue;
    val = profile.email.trim();
  }

  else if (ctx.includes("linkedin") || ctx.includes("linked in")) {
    if (!profile.linkedin && !profile.linkedinUrl) continue;
    val = (profile.linkedin || profile.linkedinUrl || profile.linkedin_url || profile.linkedinProfile || "").trim();
  }

  else if (ctx.includes("github") || ctx.includes("git hub")) {
    if (!profile.github && !profile.githubUrl) continue;
    val = (profile.github || profile.githubUrl || profile.github_url || "").trim();
  }

  else if (ctx.includes("portfolio") || ctx.includes("portfolio url") || ctx.includes("portfolio website") || ctx.includes("work samples")) {
    if (!profile.portfolio && !profile.portfolioUrl && !profile.website) continue;
    val = (profile.portfolio || profile.portfolioUrl || profile.website || "").trim();
  }

  else if (ctx.includes("website") || ctx.includes("personal site") || ctx.includes("url")) {
    if (!profile.website && !profile.url) continue;
    val = (profile.website || profile.url || "").trim();
  }

  else if (ctx.includes("notice") || ctx.includes("notice period") || ctx.includes("availability") || ctx.includes("start date")) {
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

  else if (ctx.includes("salary") || ctx.includes("pay") || ctx.includes("rate") || ctx.includes("wage") || ctx.includes("compensation"))
    val = profile.expectedSalary || profile.salary || "20";

  else if (ctx.includes("zip") || ctx.includes("postal")) {
    if (!profile.zip) continue;
    val = profile.zip.trim();
  }

  else if (ctx.includes("street") || ctx.includes("address line") || ctx.includes("address 1") || ctx.includes("address1")) {
    if (!profile.address) continue;
    val = profile.address.trim();
  }

  else if (ctx.includes("city") || ctx.includes("town")) {
    if (!profile.location) continue;
    val = profile.location.trim();
  }

  else if (ctx.includes("state") || ctx.includes("province")) {
    if (!profile.location) continue;
    val = (profile.location.split(",")[1] || profile.location).trim();
  }

  else if (ctx.includes("address")) {
    if (!profile.address && !profile.location) continue;
    val = (profile.address || profile.location).trim();
  }

  else if (ctx.includes("year") || ctx.includes("experience") || ctx.includes("how many years")) {
    val = await aiGetExperienceYears(inp.label || inp.placeholder);
  }

  else if (ctx.includes("salary") || ctx.includes("pay") || ctx.includes("rate") || ctx.includes("wage") || ctx.includes("compensation"))
    val = "20";

  else if (ctx.includes("where did you hear") || ctx.includes("how did you hear") || ctx.includes("hear about"))
    val = "Indeed";

  else if (ctx.includes("date") || ctx.includes("mm/dd") || ctx.includes("today")) {
    const now = new Date();
    val = inp.type === "date"
      ? now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0")
      : String(now.getMonth() + 1).padStart(2, "0") + "/" + String(now.getDate()).padStart(2, "0") + "/" + now.getFullYear();
  }

  else if (inp.required)
    val = "N/A";

  else
    continue;

  if (val === null || val === "") continue;
  if (inp.overwrite && inp.current && inp.current.trim() === val) continue;

  const TEXT_SEL = 'input[type="text"],input[type="number"],input[type="tel"],input[type="email"],input[type="date"]';
  let ok = false;

  try {
    const el = inp.id ? t.locator('#' + esc(inp.id)) : t.locator(TEXT_SEL).nth(inp.idx);
    if ((await el.count()) > 0) {
      await el.scrollIntoViewIfNeeded().catch(() => {});
      await el.click({ force: true }).catch(() => {});
      await el.fill("");
      await el.fill(val);
      const got = await el.inputValue().catch(() => "");
      ok = got.trim() === val;
    }
  } catch {}

  if (!ok) {
    try {
      const el = inp.id ? t.locator('#' + esc(inp.id)) : t.locator(TEXT_SEL).nth(inp.idx);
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
      await t.evaluate(({ sel, idx, id, val }) => {
        const el = id ? document.getElementById(id) : document.querySelectorAll(sel)[idx];
        if (!el) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(el, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("blur", { bubbles: true }));
      }, { sel: TEXT_SEL, idx: inp.idx, id: inp.id || null, val });
    } catch {}
  }

  if (!ok) {
    logValidationFailure(log, profile.company || '', 'Form fill', 'Text input validation failed', inp.label || inp.name || inp.placeholder || inp.type);
    return false;
  }

  log("  + " + (inp.label || inp.type).replace(/\*/g, "").trim().substring(0, 20) + ": " + val);
  await t.waitForTimeout(200);
}

  // 3. Textareas
  for (const ta of formData.textareas) {
    try {
      // Rich text editors were marked with `rte: true` and `autoId`
      if (ta.rte && ta.autoId) {
        try {
          const cover = await coverMsg(profile.name || clientName, profile.currentTitle || profile.role || "", profile.targetTitle || "", profile.company || "");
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

      if (ta.id) {
        const el = t.locator('#' + esc(ta.id));
        if ((await el.count()) > 0) { await el.fill("N/A"); continue; }
      }
      await t.evaluate(({ id }) => {
        const el = document.getElementById(id); if (!el) return;
        const nativeSet = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        nativeSet.call(el, "N/A"); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      }, { id: ta.id });
    } catch {}
  }

  // 4. Checkboxes
  for (const cb of formData.checkboxes) {
    const text =
(
  (cb.label || "") +
  " " +
  (cb.aria || "") +
  " " +
  (cb.parent || "")
).toLowerCase();

const shouldCheck =
[
  "agree",
  "consent",
  "acknowledge",
  "electronic",
  "signature",
  "policy",
  "privacy",
  "terms",
  "conditions",
  "accept",
  "authoriz",
  "certify",
  "confirm",
  "understand"
].some(k => text.includes(k));

if (!shouldCheck)
  continue;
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
  // After checkbox loop, ensure required checkboxes were actually checked when intended
  for (const cb of formData.checkboxes) {
    const shouldCheck = [
      "agree",
      "consent",
      "acknowledge",
      "electronic",
      "signature",
      "policy",
      "privacy",
      "terms",
      "conditions",
      "accept",
      "authoriz",
      "certify",
      "confirm",
      "understand"
    ].some(k => ((cb.label || "") + " " + (cb.aria || "") + " " + (cb.parent || "")).toLowerCase().includes(k));
    if (shouldCheck) {
      try {
        const el = cb.id ? t.locator('#' + esc(cb.id)) : null;
        let isChecked = false;
        if (el) { isChecked = await el.isChecked().catch(() => false); }
        else {
          // try to find by label text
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

  // 5. Dropdowns
  for (const dd of formData.dropdowns) {
    const lt = dd.label.toLowerCase();
    let targetVal = null;
    const opts = dd.options.map(o => ({ v: o.value, t: (o.text || "").toString() }));

    // Country
    if (lt.includes("country")) {
      targetVal = opts.find(o => /united states|usa|u\.s\.|us\b/i.test(o.t))?.v;
    }

    // State
    if (!targetVal && lt.includes("state")) {
      const prefer = (profile.location || "").split(",")[1] || profile.state || "";
      if (prefer) targetVal = opts.find(o => o.t.toLowerCase().includes(prefer.toLowerCase()) || o.v === prefer)?.v;
      if (!targetVal) targetVal = opts.find(o => /select/i.test(o.t) === false && o.v)?.v;
    }

    // Work authorization / eligible to work
    if (!targetVal && (lt.includes("authorized") || lt.includes("work authorization") || lt.includes("eligible to work"))) {
      targetVal = opts.find(o => /yes|i am authorized|citizen|work authorized|authorized to work/i.test(o.t))?.v || opts.find(o => /no|not authorized/i.test(o.t))?.v;
    }

    // Experience dropdown (years)
    if (!targetVal && (lt.includes("experience") || lt.includes("years"))) {
      targetVal = opts.find(o => /\d+\+?\s*years|\d+-\d+\s*years|^\d+$/i.test(o.t))?.v;
    }

    // Education
    if (!targetVal && lt.includes("education")) {
      targetVal = opts.find(o => /bachelor|master|associate|high school|phd|doctoral/i.test(o.t))?.v;
    }

    // Notice period
    if (!targetVal && lt.includes("notice")) {
      targetVal = opts.find(o => /immediate|immediately|2 weeks|one week|1 week|30 days|30 days|soon|two weeks/i.test(o.t))?.v;
    }

    // Fallback: pick first meaningful option that's not a placeholder
    if (!targetVal) targetVal = opts.find(o => o.v && o.v !== "" && !/select/i.test(o.t))?.v;

    if (targetVal) {
      try {
        if (dd.id) {
          const el = t.locator('#' + esc(dd.id));
          if ((await el.count()) > 0) {
            await el.selectOption(targetVal);
            const got = await el.inputValue().catch(() => '');
            if (String(got) !== String(targetVal)) {
              logValidationFailure(log, profile.company || '', 'Form fill', 'Dropdown validation failed', dd.label || dd.id);
              return false;
            }
          }
        } else {
          await t.evaluate(({ id, val }) => { const s = document.getElementById(id); if (s) { s.value = val; s.dispatchEvent(new Event('change', { bubbles: true })); } }, { id: dd.id, val: targetVal });
          const got = await t.evaluate((id) => { const s = document.getElementById(id); return s ? s.value : ''; }, dd.id).catch(() => '');
          if (String(got) !== String(targetVal)) {
            logValidationFailure(log, profile.company || '', 'Form fill', 'Dropdown validation failed', dd.label || dd.id);
            return false;
          }
        }
      } catch (e) {
        logValidationFailure(log, profile.company || '', 'Form fill', 'Dropdown exception: ' + (e && e.message), dd.label || dd.id);
        return false;
      }
    }
  }

  log("  + Form filled");
  return true;
}

// ─── SEARCH & SCRAPE ───────────────────────────────────────────
async function hasJobs(p){ for (const s of JSELS) { try { if ((await p.locator(s).count()) > 0) return true; } catch {} } return false; }
async function doSearch(p, st, loc, log){
  const q = encodeURIComponent(st), l = encodeURIComponent(loc); log("  Indeed: '" + st + "'...");
  await p.goto("https://www.indeed.com/jobs?q=" + q + "&l=" + l + "&sort=date&sc=0kf%3Aattr(KWYQL)%3B", { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500); await p.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {});
  if (await hasJobs(p)) return true;
  await p.goto("https://www.indeed.com/jobs?q=" + q + "&l=" + l, { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500);
  if (await hasJobs(p)) { const u = p.url(); if (!u.includes("KWYQL")) await p.goto(u + "&sc=0kf%3Aattr(KWYQL)%3B", { timeout: T, waitUntil: "domcontentloaded" }); return true; }
  await p.goto("https://www.indeed.com", { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1000);
  for (const s of ['input#text-input-what', 'input[name="q"]']) { try { const i = p.locator(s).first(); if ((await i.count()) > 0) { await i.click(); await i.press("Control+a"); await i.type(st, { delay: 15 }); break; } } catch {} }
  for (const s of ['input#text-input-where', 'input[name="l"]']) { try { const i = p.locator(s).first(); if ((await i.count()) > 0) { await i.click(); await i.press("Control+a"); await i.type(loc, { delay: 15 }); break; } } catch {} }
  await btn(p, ["Search", "Find jobs"]); await p.waitForTimeout(2000);
  try { await p.locator('button[aria-label="close"]').first().click(); } catch {}
  const u = p.url(); if (u.includes("/jobs") && !u.includes("KWYQL")) await p.goto(u + "&sc=0kf%3Aattr(KWYQL)%3B", { timeout: T, waitUntil: "domcontentloaded" });
  return await hasJobs(p);
}

async function getIndeed(p, st, loc, mx, log){
  const all = [], seen = new Set(); if (!(await doSearch(p, st, loc, log))) return all;
  const p1 = await scrape(p); for (const j of p1) if (!seen.has(j.url)) { seen.add(j.url); j.source = "Indeed"; all.push(j); }
  log("  p1: +" + p1.length + " (" + all.length + ")"); const base = p.url();
  for (let pg = 1; all.length < mx; pg++) {
    let u = base; if (u.includes("start=")) u = u.replace(/start=\d+/, "start=" + (pg * 10)); else u += "&start=" + (pg * 10);
    try { await p.goto(u, { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500); const js = await scrape(p); if (!js.length) break; let a = 0; for (const j of js) if (!seen.has(j.url) && all.length < mx) { seen.add(j.url); j.source = "Indeed"; all.push(j); a++; } log("  p" + (pg + 1) + ": +" + a + " (" + all.length + ")"); } catch { break; }
  }
  return all;
}

async function scrape(p){ for (const s of JSELS) { try { await p.waitForSelector(s, { timeout: 3000 }); return await p.$$eval(s, ls => ls.map(l => ({ title: l.innerText.trim(), url: l.href }))); } catch {} } return []; }

async function getSH(p, st, loc, mx, log){
  const all = [], seen = new Set(), q = encodeURIComponent(st), l = encodeURIComponent(loc); log("  SimplyHired...");
  for (let pg = 1; pg <= Math.ceil(mx / 15) + 1 && all.length < mx; pg++) {
    try {
      await p.goto("https://www.simplyhired.com/search?q=" + q + "&l=" + l + "&pn=" + pg, { timeout: T, waitUntil: "domcontentloaded" }); await p.waitForTimeout(1500);
      const js = await (async () => { for (const s of ['a[data-testid="searchSerpJob"]', 'article a[href*="/job/"]', 'h2 a[href*="/job/"]']) { try { await p.waitForSelector(s, { timeout: 3000 }); const r = await p.$$eval(s, ls => ls.map(l => ({ title: l.innerText.trim(), url: l.href.startsWith("http") ? l.href : "https://www.simplyhired.com" + l.getAttribute("href") })).filter(j => j.title.length > 3)); if (r.length) return r; } catch {} } return []; })();
      if (!js.length) break; let a = 0; for (const j of js) if (!seen.has(j.url) && all.length < mx) { seen.add(j.url); j.source = "SH"; all.push(j); a++; } log("  SH p" + pg + ": +" + a + " (" + all.length + ")");
    } catch { break; }
  }
  return all;
}

async function getCo(p){ for (const s of ["[data-company-name]", '[data-testid="inlineHeader-companyName"] a', ".jobsearch-InlineCompanyRating a"]) { try { const t = await p.$eval(s, e => e.innerText.trim()); if (t) return t; } catch {} } return "this company"; }
function getTab(ctx, mp){ for (const p of ctx.pages()) if (p !== mp && (p.url().includes("smartapply") || p.url().includes("indeedapply") || p.url().includes("apply"))) return p; return null; }
async function getFrame(p){ for (const f of p.frames()) if (f !== p.mainFrame() && (f.url().includes("indeedapply") || f.url().includes("apply"))) return f; for (const s of ['iframe[title*="application"]', 'iframe[src*="indeedapply"]']) { try { const e = p.locator(s).first(); if ((await e.count()) > 0) { const f = await e.contentFrame(); if (f) return f; } } catch {} } return null; }
async function isEasy(p){ for (const s of ['span:has-text("Easily apply")', 'button:has-text("Apply with Indeed")', 'button:has-text("Apply now")', '#indeedApplyButton']) { try { if ((await p.locator(s).count()) > 0) return true; } catch {} } return false; }
async function cleanup(mp){ try { for (const p of mp.context().pages()) if (p !== mp) await p.close().catch(() => {}); } catch {} }

// ─── MAIN RUN AUTOMATION ───────────────────────────────────────
export async function runAutomation(cl, cfg, onLog){
  const log = m => { console.log(m); if (onLog) onLog(m); };
  _ai = new OpenAI({ apiKey: cfg.apiKey }); _rt = cl.resumeText || ""; _rp = cl.resumePath || null; _pr = cl.profile || {}; _cn = cl.name || "";
  if (!_pr.location) _pr.location = cl.location || "";
  cl.profile = _pr;
  _speed = SPEEDS[cfg.speed] || SPEEDS.normal;

  const st = cl.searchQuery || cl.role;
  if (!cl.name || !st || !_rp) {
    log("❌ Error: Client Name, Search Keyword, and Resume PDF are REQUIRED to start.");
    return [];
  }

  const res = [], src = cfg.sources || ["indeed"], profileDir = getProfileDir(cl.name);
  log("=== " + properName(cl.name) + " | " + cl.role + " | " + cl.location + " ===");
  log("Resume Attached: " + path.basename(_rp));
  log("Target Max Jobs: " + cfg.maxJobs);

  const isFirst = !fs.existsSync(profileDir);

  console.log("[1] runAutomation entered");
  const userDataDir = profileDir;
  const launchOptions = {
    headless: false,
    channel: "chrome",
    slowMo: _speed.slowMo,
    viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--force-device-scale-factor=0.9"]
  };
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
    browser = await chromium.launchPersistentContext(userDataDir, launchOptions);
    console.log("Browser launched successfully");
  } catch (err) {
    console.error("Launch failed:", err);
    throw err;
  }
  console.log("[2] Browser launched");
  console.log("[3] Browser context created");

  const pg = browser.pages()[0] || await browser.newPage();
  console.log("[4] Page acquired");

  await pg.evaluate(() => {
    document.body.style.zoom = "90%";
  }).catch(() => {});

  try {
    if (isFirst) {
      const ok = await waitForLogin(pg, log);
      if (!ok) {
        return res;
      }
    } else {
      log("Saved session for " + properName(cl.name));
      const url = "https://www.indeed.com";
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
      log("[9] Indeed homepage loaded");

      await pg.waitForTimeout(2000);

      if (!(await isLoggedIn(pg))) {
        log("Session expired.");
        const ok = await waitForLogin(pg, log);

        if (!ok) {
          return res;
        }
      }
    }

    const mx = cfg.maxJobs || 50;
    try {
      let jobs = [];
      if (src.includes("indeed")) jobs.push(...await getIndeed(pg, st, cl.location, mx, log));
      if (src.includes("simplyhired")) jobs.push(...await getSH(pg, st, cl.location, mx, log));
      const seen = new Set(); jobs = jobs.filter(j => { if (seen.has(j.url)) return false; seen.add(j.url); return true; }).slice(0, mx);
      if (!jobs.length) {
        log("No jobs found.");
        return res;
      }
      log("Got " + jobs.length + " jobs - GO!");

      for (let i = 0; i < jobs.length; i++) {
        log(""); log("[" + (i + 1) + "/" + jobs.length + "] " + jobs[i].title);
        res.push(await apply(pg, jobs[i], cl, log));
        await cleanup(pg);
        if (i < jobs.length - 1) {
          const d = _speed.jobMin + Math.floor(Math.random() * (_speed.jobMax - _speed.jobMin));
          log("  ...waiting " + (d / 1000).toFixed(1) + "s");
          await pg.waitForTimeout(d);
        }
      }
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
  }
}

// ─── APPLY ─────────────────────────────────────────────────────
async function apply(mp, job, cl, log){
  const r = { client: cl.name, jobTitle: job.title, url: job.url, source: job.source || "", status: "unknown", timestamp: new Date().toISOString() };
  try {
    await mp.goto(job.url, { timeout: T, waitUntil: "domcontentloaded" }); await mp.waitForTimeout(1000);
    await mp.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {});
    const co = await getCo(mp); r.company = co; log("  at " + co);
    if (!(await isEasy(mp))) { r.status = "not_easy_apply"; log("  x Not Easy Apply"); return r; }

    await scrollAll(mp);
    let ac = await btn(mp, ["Apply now", "Apply with Indeed", "Easily apply", "Quick Apply", "Apply"]);
    if (!ac) { for (const s of ["#indeedApplyButton", ".jobsearch-IndeedApplyButton"]) { try { const b = mp.locator(s).first(); if ((await b.count()) > 0) { await b.click({ force: true }); ac = "Apply"; break; } } catch {} } }
    if (!ac) { r.status = "no_apply_button"; log("  x No button"); return r; }
    log("  + Apply");

    await mp.waitForTimeout(3000);
    let at = getTab(mp.context(), mp), wt;
    if (at) { await at.waitForLoadState("domcontentloaded").catch(() => {}); wt = at; await at.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {}); }
    else { const fr = await getFrame(mp); wt = fr || mp; }

    const msg = await coverMsg(properName(cl.name), cl.role, job.title, co);
    let lastUrl = "", same = 0;

    for (let step = 0; step < 12; step++) {
      if (at) { await at.waitForTimeout(_speed.step); await at.waitForLoadState("domcontentloaded").catch(() => {}); }
      else await mp.waitForTimeout(_speed.step);

      const cur = at ? at.url() : (wt.url ? wt.url() : "");
      if (cur === lastUrl) {
        same++;
        if (same >= 3) {
          log("  ! Loop -- URL has not advanced. Attempting save/close recovery...");
          await wt.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
          const loopRecoveryButtons = ["Save Draft", "Save & Close", "Save and Close", "Save", "Close", "Exit"];
          let loopRecovered = false;
          for (const act of loopRecoveryButtons) {
            try {
              const rb  = await btn(wt, [act, act + ' application', act + ' draft']).catch(() => null);
              if (rb)  { loopRecovered = true; log("  + Application saved for manual completion (" + act + ")."); break; }
              const rb2 = await btn(mp, [act, act + ' application', act + ' draft']).catch(() => null);
              if (rb2) { loopRecovered = true; log("  + Application saved for manual completion (" + act + ")."); break; }
            } catch {}
          }
          if (!loopRecovered) log("  ! No Save/Close button found -- abandoning stuck application.");
          logValidationFailure(log, r.company || job.company || '', 'Validation Loop',
            loopRecovered ? 'Application saved for manual completion' : 'No recovery button found', cur);
          r.status = "stuck_in_form";
          break;
        }
      } else { same = 0; lastUrl = cur; }

      // Solve CAPTCHA via 2Captcha API
      if (captchaSolver) {
        const solved = await solveCaptchaIfPresent(at || mp, log);
        if (solved) await mp.waitForTimeout(4000);
      }

      await scrollAll(wt);

      // 1. CHECK SUBMIT FIRST
      let sub = await btn(wt, ["Submit your application", "Submit application", "Submit"]);
      if (sub) {
        const prevUrl = at ? at.url() : (wt.url ? (wt.url()||"") : "");
        let succeeded = false;
        // Strategy: quick retry once, then refill and retry before recovery
        for (let attempt = 0; attempt < 3; attempt++) {
          await wt.waitForTimeout(1500);
          const curUrl = at ? at.url() : (wt.url ? (wt.url()||"") : "");
          if (curUrl && curUrl !== prevUrl) { succeeded = true; break; }

          const errs = await detectValidationErrorsOnPage(wt);
          if (errs && errs.length) {
            logValidationFailure(log, r.company || job.company || '', 'Submit', 'Validation errors detected', errs.map(e=>e.snippet).join(' | '));
            if (attempt === 0) {
              // quick retry: click submit once more
              await btn(wt, ["Submit your application", "Submit application", "Submit"]).catch(()=>{});
              continue;
            }
            if (attempt === 1) {
              // escalate: attempt to refill fields before final submit
              try {
                await fillForm(wt, cl.name, cl.profile || {}, log);
              } catch (err) {
                logValidationFailure(
                  log,
                  r.company || job.company || '',
                  'Submit',
                  'Refill attempt threw an exception',
                  err?.message || ''
                );
              }
              await btn(wt, ["Submit your application", "Submit application", "Submit"]).catch(()=>{});
              continue;
            }
          }

          // No explicit errors found; retry the click
          await btn(wt, ["Submit your application", "Submit application", "Submit"]).catch(()=>{});
        }

        if (!succeeded) {
          // final failure: take screenshot, scroll to top, attempt save/close actions, then skip
          try {
            const dir = path.join(process.cwd(), 'screenshots');
            try { fs.mkdirSync(dir, { recursive: true }); } catch {}
            const fname = path.join(dir, (properName(cl.name) || 'app') + '-' + Date.now() + '.png');
            await (at || wt).screenshot({ path: fname }).catch(() => {});
            await wt.evaluate(() => window.scrollTo(0,0)).catch(()=>{});
          } catch {}

          const recoveryActions = ["Save", "Save Draft", "Save and Close", "Save & Close", "Close", "Exit", "Save draft"];
          let recovered = false, actionTaken = null;
          for (const act of recoveryActions) {
            try {
              const res = await btn(wt, [act, act + ' application', act + ' draft']).catch(()=>null);
              if (res) { recovered = true; actionTaken = res; break; }
              const res2 = await btn(mp, [act, act + ' application', act + ' draft']).catch(()=>null);
              if (res2) { recovered = true; actionTaken = res2; break; }
            } catch {}
          }
          if (!recovered) {
            try { if (at) await at.close().catch(()=>{}); else { const cb = mp.locator('[aria-label="close"],[aria-label="Close"]').first(); if ((await cb.count())>0) await cb.click().catch(()=>{}); } } catch {}
          }
          logValidationFailure(log, r.company || job.company || '', 'Submit', 'Retries exhausted; recovery attempted: ' + (actionTaken || 'closed'), sub || 'submit');
          r.status = 'validation_failed';
          break;
        }

        // If succeeded and page likely advanced, check for errors then finalize
        await wt.waitForTimeout(1500);
        const postErrs = await detectValidationErrorsOnPage(wt);
        if (postErrs && postErrs.length) {
          logValidationFailure(log, r.company || job.company || '', 'Submit', 'Validation errors after successful submit navigation', postErrs.map(e=>e.snippet).join(' | '));
          r.status = 'validation_failed';
          break;
        }

        // Success path: record submitted and perform cleanup
        log("  +++ SUBMITTED +++");
        r.status = "submitted";
        await wt.waitForTimeout(3000);
        await btn(wt, ["Return to job search", "Return", "Done", "Close"]).catch(() => {});
        if (at) { await at.waitForTimeout(500); await at.close().catch(() => {}); }
        break;
      }

      // 2. FILL FORM BEFORE CONTINUING
      await fillForm(wt, cl.name, cl.profile || {}, log);

      try {
        const tas = wt.locator("textarea");
        for (let i = 0; i < await tas.count(); i++) {
          const ta = tas.nth(i);
          const v = await ta.inputValue().catch(() => "");
          if (!v || !v.trim() || v === "N/A") {
            await ta.fill(msg);
            log("  + Cover message");
            await wt.waitForTimeout(300);
          }
        }
      } catch {}

      await scrollAll(wt);

      // 3. RE-CHECK SUBMIT AFTER FILLING
      sub = await btn(wt, ["Submit your application", "Submit application", "Submit"]);
      if (sub) {
        log("  +++ SUBMITTED +++"); r.status = "submitted";
        await wt.waitForTimeout(3000); await btn(wt, ["Return to job search", "Return", "Done", "Close"]).catch(() => {});
        if (at) { await at.waitForTimeout(500); await at.close().catch(() => {}); }
        break;
      }

      // 4. CLICK REVIEW (Matches "Review details")
      const rev = await btn(wt, ["Review your application", "Review details", "Review", "Continue to review", "Preview"]);
      if (rev) {
        log("  -> " + rev);
        const beforeUrl = wt.url ? (wt.url() || "") : "";
        await wt.waitForTimeout(1500);
        const afterUrl = wt.url ? (wt.url() || "") : "";
        if (beforeUrl === afterUrl) {
          const errs = await detectValidationErrorsOnPage(wt);
          if (errs && errs.length) {
            logValidationFailure(log, r.company || job.company || '', 'Review', 'Navigation did not advance after Review click', errs.map(e=>e.snippet).join(' | '));
          }
        }
        await wt.waitForTimeout(1500);
        continue;
      }

      // 5. CLICK CONTINUE / NEXT AFTER FORM IS FILLED
      let cont = await btn(wt, ["Continue", "Next", "Save and continue"]);
      if (cont) {
        log("  -> " + cont);
        const beforeUrl = wt.url ? (wt.url() || "") : "";
        await wt.waitForTimeout(1500);
        const afterUrl = wt.url ? (wt.url() || "") : "";
        if (beforeUrl === afterUrl) {
          const errs = await detectValidationErrorsOnPage(wt);
          if (errs && errs.length) {
            logValidationFailure(log, r.company || job.company || '', 'Continue', 'Navigation did not advance after Continue click', errs.map(e=>e.snippet).join(' | '));
          }
        }
        await wt.waitForTimeout(1500);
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

      log("  ! Stuck " + (step+1)); r.status = "stuck_in_form"; break;
    }

    if (r.status === "unknown") r.status = "incomplete";
    if (at) try { await at.close(); } catch {}
    try { const cb = mp.locator('[aria-label="close"],[aria-label="Close"]').first(); if ((await cb.count()) > 0) await cb.click(); } catch {}
  } catch (e) { r.status = "error"; r.error = e.message; log("  x " + e.message); }
  await cleanup(mp); return r;
}

