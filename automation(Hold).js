import { chromium } from "playwright";
import OpenAI from "openai";
import fs from "fs";
import path from "path";
import { config } from "dotenv";
import TwoCaptcha from "@2captcha/captcha-solver";

config();

// Initialize 2Captcha solver if API key exists
const captchaSolver = process.env.TWOCAPTCHA_API_KEY
  ? new TwoCaptcha.Solver(process.env.TWOCAPTCHA_API_KEY)
  : null;

// Speed presets. "safe" looks more human (lower ban risk), "fast" pushes throughput.
export const SPEEDS = {
  fast:   { slowMo: 40,  step: 200, jobMin: 1000, jobMax: 3000 },
  normal: { slowMo: 80,  step: 300, jobMin: 2000, jobMax: 5000 },
  safe:   { slowMo: 150, step: 600, jobMin: 6000, jobMax: 14000 },
};
let _speed = SPEEDS.normal;

const T = 20000;
const JSELS = ["a.jcs-JobTitle", "a[data-jk]", "h2.jobTitle a", ".jobTitle > a"];
let _ai, _rt = "", _rp = null, _pr = {}, _cn = "";

// ─── 2CAPTCHA SOLVER ───────────────────────────────────────────
async function solveCaptchaIfPresent(page, log) {
  if (!captchaSolver) return false;

  try {
    // Google reCAPTCHA
    const recaptchaFrame = page.locator('iframe[src*="recaptcha"]').first();

    if ((await recaptchaFrame.count()) > 0) {
      log("  [2Captcha] reCAPTCHA detected");

      const src = await recaptchaFrame.getAttribute("src").catch(() => "");
      const match = src.match(/k=([^&]+)/);

      if (match && match[1]) {
        const result = await captchaSolver.recaptcha({
          googlekey: match[1],
          pageurl: page.url()
        });

        if (result?.data) {
          log("  [2Captcha] Token received");

          await page.evaluate((token) => {
            let el =
              document.getElementById("g-recaptcha-response") ||
              document.querySelector('[name="g-recaptcha-response"]');

            if (el) {
              el.value = token;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }, result.data);

          log("  [2Captcha] reCAPTCHA solved");
          return true;
        }
      }
    }

    // Cloudflare Turnstile
    const turnstile = page.locator(
      'iframe[src*="challenges.cloudflare.com"]'
    ).first();

    if ((await turnstile.count()) > 0) {
      log("  [2Captcha] Turnstile detected");

      const src = await turnstile.getAttribute("src").catch(() => "");
      const match = src.match(/sitekey=([^&]+)/);

      if (match && match[1]) {
        const result = await captchaSolver.turnstile({
          sitekey: match[1],
          pageurl: page.url()
        });

        if (result?.data) {
          await page.evaluate((token) => {
            const el = document.querySelector(
              '[name="cf-turnstile-response"]'
            );

            if (el) {
    el.value = token;

    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));

    try {
        if (window.turnstile) {
            // Optional if the site exposes the API
        }
    } catch (e) {}
}
          }, result.data);

          log("  [2Captcha] Turnstile solved");
          return true;
        }
      }
    }
  } catch (err) {
    log("  [2Captcha Error] " + err.message);
  }

  return false;
}
// Node-safe sanitizer helper
function esc(id){ return String(id).replace(/([^a-zA-Z0-9_-])/g, "\\$1"); }

// Normalize a phone number to standard 10-digit US format
function cleanPhone(raw){
  if(!raw) return "";
  const first = String(raw).split(/[,;/]| or /i)[0];
  let d = first.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10) return first.trim();
  return d.slice(0,3)+"-"+d.slice(3,6)+"-"+d.slice(6);
}

// ── Saved client sessions (Switch Client) ───────────────────────
export function listProfiles(){
  const base = path.join(process.cwd(), "profiles");
  if(!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes:true })
    .filter(d => d.isDirectory())
    .map(d => {
      let used = null;
      try { used = fs.statSync(path.join(base, d.name)).mtime; } catch {}
      return { key: d.name, name: d.name.replace(/_/g," ").replace(/\b\w/g, c=>c.toUpperCase()), lastUsed: used };
    })
    .sort((a,b) => (b.lastUsed||0) - (a.lastUsed||0));
}

export function deleteProfile(key){
  const safe = String(key).replace(/[^a-zA-Z0-9_]/g,"");
  if(!safe) return false;
  const dir = path.join(process.cwd(), "profiles", safe);
  if(!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive:true, force:true });
  return true;
}

function getProfileDir(n){
  const s = (n || "default").replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
  const b = path.join(process.cwd(), "profiles");
  if (!fs.existsSync(b)) fs.mkdirSync(b, { recursive: true });
  return path.join(b, s);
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
  log("Opening Indeed login..."); log(">> Sign in manually in Chrome <<");
  await pg.goto("https://secure.indeed.com/account/login", { timeout: T, waitUntil: "domcontentloaded" });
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
  try { return await el.evaluate((e,sel)=>!!e.closest(sel), NAV_SEL); } catch { return false; }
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

async function btn(t, texts){
  for (const x of texts) if (await tryClick(t, 'button:has-text("' + x + '")', false)) return x;
  for (const x of texts) if (await tryClick(t, '[role="button"]:has-text("' + x + '")', false)) return x;
  for (const x of texts) if (await tryClick(t, 'a:has-text("' + x + '")', false)) return x;

  await scrollAll(t);

  for (const x of texts) if (await tryClick(t, 'button:has-text("' + x + '")', true)) return x;
  for (const x of texts) if (await tryClick(t, 'a:has-text("' + x + '")', true)) return x;

  for (const x of texts) {
    try {
      const ok = await t.evaluate(({txt, navSel}) => {
        for (const e of document.querySelectorAll("button,a,[role=button]")) {
          if (!e.textContent.toLowerCase().includes(txt.toLowerCase())) continue;
          if (e.closest(navSel)) continue;
          e.scrollIntoView({block:"center"});
          e.click();
          return true;
        }
        return false;
      }, {txt: x, navSel: NAV_SEL});
      if (ok) return x;
    } catch {}
  }
  return null;
}

async function coverMsg(name, role, title, co){
  try {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "Write a short, professional response for a job application question. Explain why the candidate is excited about this role and how their background is a strong fit. Use proper grammar. 3-4 sentences, under 60 words. Sound natural and enthusiastic, not generic." },
        { role: "user", content: "Candidate: " + name + "\nJob: \"" + title + "\" at " + co + "\nBackground: " + role + (_rt ? "\nResume highlights:\n" + _rt.substring(0, 1500) : "") + "\n\nWrite a response for: What stood out about this job and why would you thrive here?" }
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

// ─── AI RESUME LOOKUP PARSER FOR SKILL EXPERIENCE YEARS ────────
async function aiGetExperienceYears(questionText){
  if (!_rt) return "3";
  try {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "Extract or estimate the candidate's years of relevant experience for this specific question based on their resume. Reply with ONLY a single integer number (e.g. 3, 5, 2)." },
        { role: "user", content: "Question: " + questionText + "\nCandidate Resume:\n" + _rt.substring(0, 2000) }
      ]
    });
    const num = parseInt(r.choices[0].message.content.trim());
    return isNaN(num) ? "3" : String(num);
  } catch {
    return "3";
  }
}

async function aiPickOption(question, options){
  if (!_rt && !question) return 0;
  try {
    const r = await _ai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "Pick the BEST option number for this job application question based on the candidate's resume. Be positive. Reply with ONLY the option number." },
        { role: "user", content: "Q: " + question + "\nOptions:\n" + options.map((o, i) => i + ": " + o).join("\n") + "\nResume:\n" + (_rt || "").substring(0, 1500) + "\nNumber:" }
      ]
    });
    const n = parseInt(r.choices[0].message.content.trim());
    return isNaN(n) ? 0 : Math.min(n, options.length - 1);
  } catch {
    return 0;
  }
}

// ─── MASTER FORM FILLER ────────────────────────────────────────
async function fillForm(t, clientName, profile, log) {
  const pName = properName(clientName);

  await scrollAll(t); await t.waitForTimeout(150); await scrollAll(t);

  const isResumePage = await t.evaluate(() => {
    const text = document.body.textContent.toLowerCase();
    return text.includes("add a resume") || text.includes("upload a resume") || text.includes("resume-selection");
  }).catch(() => false);

  if (isResumePage) {
    if(_rp){try{const fi=t.locator('input[type="file"]');if((await fi.count())>0){await fi.first().setInputFiles(_rp);log("  + Resume attached");await t.waitForTimeout(500);}}catch{}}
    return;
  }

  // == 1. CONSENT RADIOS ("I understand", "I agree") ==
  await t.evaluate(() => {
    const groups = {};
    document.querySelectorAll('input[type="radio"]').forEach(r => {
      const n = r.getAttribute("name"); if (!n) return;
      (groups[n] = groups[n] || []).push(r);
    });
    for (const opts of Object.values(groups)) {
      if (opts.some(o => o.checked)) continue;
      let q = ""; let p = opts[0].parentElement;
      for (let i = 0; i < 8 && p; i++) {
        if (p.textContent && p.textContent.length > 8 && p.textContent.length < 400) { q = p.textContent.toLowerCase(); break; }
        p = p.parentElement;
      }
      const isConsent = /i understand|i agree|i acknowledge|i certify|i consent/.test(q);
      if (isConsent && opts.length === 1) {
        const r = opts[0];
        r.checked = true;
        r.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        r.dispatchEvent(new Event('change', { bubbles: true }));
        const lbl = r.closest("label") || document.querySelector('label[for="' + r.id + '"]');
        if (lbl) lbl.click();
      }
    }
  });

  // == 2. MULTI-METHOD TICK BOX CHECKBOXES (WITH VERIFICATION LOOPS) ==
  const boxes = t.locator('input[type="checkbox"]:not(:checked)');
  const nb = await boxes.count();
  for (let i = 0; i < nb; i++) {
    const cb = boxes.nth(i);
    const id = await cb.getAttribute("id").catch(() => "");
    if ((id || "").includes("recaptcha")) continue;
    const isOn = async () => await cb.isChecked().catch(() => false);
    let done = false;
    try {
      await cb.scrollIntoViewIfNeeded().catch(() => {});
      const box = await cb.boundingBox().catch(() => null);
      if (box) { await t.mouse.click(box.x + box.width/2, box.y + box.height/2); await t.waitForTimeout(100); done = await isOn(); }
      if (!done) { await cb.check({ force: true }).catch(() => {}); await t.waitForTimeout(100); done = await isOn(); }
      if (!done) {
        await t.evaluate((el) => {
          el.checked = true;
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          const l = el.closest("label") || document.querySelector('label[for="' + el.id + '"]');
          if (l) l.click();
        }, await cb.elementHandle());
        await t.waitForTimeout(100);
        done = await isOn();
      }
      if (done) log("  + Checked required checkbox selector");
    } catch {}
  }

  // == 3. FULL NAME TEXT INPUT SNIPPET FRAMEWORK ==
  const nameInputs = t.locator('input[type="text"]');
  const ni = await nameInputs.count();
  for (let i = 0; i < ni; i++) {
    const inp = nameInputs.nth(i);
    const lbl = await inp.evaluate(el => {
      const wrap = el.closest("label"); if (wrap && wrap.textContent.trim()) return wrap.textContent;
      let p = el.previousElementSibling;
      for (let k = 0; k < 4 && p; k++) { if (p.textContent && p.textContent.trim()) return p.textContent; p = p.previousElementSibling; }
      let a = el.parentElement;
      for (let k = 0; k < 4 && a; k++) { const L = a.querySelector("label,legend"); if (L && L.textContent.trim()) return L.textContent; a = a.parentElement; }
      return "";
    }).catch(() => "");
    const ctx = (lbl + " " + (await inp.getAttribute("placeholder").catch(() => "") || "")).toLowerCase();
    if (/full name|your name|legal name|type your name|first and last/.test(ctx)) {
      await inp.fill(""); await inp.fill(pName);
    } else if (/first name|given name/.test(ctx)) {
      await inp.fill(pName.split(" ")[0] || pName);
    } else if (/last name|surname|family name/.test(ctx)) {
      await inp.fill(pName.split(" ").slice(1).join(" ") || pName);
    }
  }

  // == 4. COMPREHENSIVE TEXT/RADIO/DROPDOWN EVALUATION ARRAY ==
  const formData = await t.evaluate(() => {
    const result = { radios: [], texts: [], textareas: [], dropdowns: [] };

    const labelFor = (el) => {
      const wrap = el.closest("label"); if (wrap && wrap.textContent.trim()) return wrap.textContent;
      if (el.id) {
        const safeId = el.id.replace(/(:|\.|\[|\]|,|=|@)/g, "\\\\$1");
        const f = document.querySelector('label[for="'+safeId+'"]');
        if (f && f.textContent.trim()) return f.textContent;
      }
      const al = el.getAttribute("aria-label"); if (al && al.trim()) return al;
      let p = el.previousElementSibling;
      for (let i=0; i<4 && p; i++) { if (p.textContent && p.textContent.trim()) return p.textContent; p = p.previousElementSibling; }
      let a = el.parentElement;
      for (let i=0; i<4 && a; i++) {
        const lab = a.querySelector("label,legend");
        if (lab && lab.textContent.trim()) return lab.textContent;
        a = a.parentElement;
      }
      return "";
    };

    const groups = {};
    document.querySelectorAll('input[type="radio"]').forEach(r => {
      const n = r.getAttribute("name"); if(!n) return;
      if(!groups[n]) groups[n] = [];
      groups[n].push({ id: r.id, text: (r.closest("label")||{}).textContent||"", checked: r.checked });
    });
    for (const [name, opts] of Object.entries(groups)) {
      if (opts.some(o => o.checked)) continue;
      const firstRadio = document.querySelector('input[type="radio"][name="'+name+'"]');
      let qText = ""; let p = firstRadio?.parentElement;
      for(let i=0;i<10&&p;i++){if(p.textContent&&p.textContent.length>20&&p.textContent.length<800){qText=p.textContent.trim();break;}p=p.parentElement;}
      result.radios.push({ name, question: qText.substring(0,400), options: opts.map(o=>o.text) });
    }

    const TEXT_SEL = 'input[type="text"],input[type="number"],input[type="tel"],input[type="email"],input[type="date"]';
    document.querySelectorAll(TEXT_SEL).forEach((inp, idx) => {
      const lt = labelFor(inp).trim(); const ph = inp.getAttribute("placeholder") || "";
      const nm = inp.getAttribute("name") || ""; const ac = inp.getAttribute("autocomplete") || "";
      const ctx = (lt+" "+ph+" "+nm+" "+ac).toLowerCase();

      // Skip names handled by snippet 3
      if (/full name|your name|legal name|type your name|first name|given name|last name|surname|family name/.test(ctx)) return;

      const isIdentity = /phone|mobile|telephone|\btel\b|email/.test(ctx) || inp.type==="tel" || inp.type==="email";
      const isKnown = /zip|postal|city|state|street|address|signature|date|salary|wage|compensation|year|experience/.test(ctx);
      const hasValue = !!(inp.value && inp.value.trim());
      const req = inp.getAttribute("required")!==null||inp.getAttribute("aria-required")==="true";

      if (!isIdentity) { if (hasValue) return; if (!req && !isKnown) return; }
      result.texts.push({ idx, id: inp.id, type: inp.type, label: lt, placeholder: ph, name: nm, overwrite: isIdentity, required: req, current: inp.value||"" });
    });

    document.querySelectorAll("textarea").forEach(ta => {
      if(ta.value&&ta.value.trim()) return;
      const req = ta.getAttribute("required")!==null||ta.getAttribute("aria-required")==="true";
      let ctx = ""; let p=ta.parentElement;
      for(let i=0;i<5&&p;i++){if(p.textContent.length>20&&p.textContent.length<500){ctx=p.textContent.trim();break;}p=p.parentElement;}
      if(req||ctx.toLowerCase().includes("n/a")||ctx.toLowerCase().includes("required")) result.textareas.push({ id: ta.id, context: ctx.substring(0,200) });
    });

    document.querySelectorAll("select").forEach(sel => {
      if(sel.value&&sel.selectedIndex>0) return;
      result.dropdowns.push({ id: sel.id, label: labelFor(sel), options: [...sel.querySelectorAll("option")].map(o=>({value:o.value,text:o.textContent.trim()})) });
    });

    return result;
  });

  // == 5. CHOOSE COMPLEX DEMOGRAPHIC RADIOS ==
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
      const radio = t.locator('input[type="radio"][name="'+group.name+'"]').nth(targetIdx);
      if ((await radio.count()) > 0) {
        await radio.scrollIntoViewIfNeeded().catch(()=>{});
        const box = await radio.boundingBox().catch(()=>null);
        if (box) { await t.mouse.click(box.x + box.width / 2, box.y + box.height / 2); await t.waitForTimeout(100); }
        else { await radio.click({force:true}).catch(()=>{}); }
      }
    } catch {}
  }

  // == 6. TYPE REMAINING COMPREHENSIVE TEXT FIELDS ==
  for (const inp of formData.texts) {
    const ctx = (inp.label + " " + inp.placeholder + " " + (inp.name||"")).toLowerCase();
    let val = null;

    if(ctx.includes("phone")||ctx.includes("mobile")||ctx.includes("telephone")||inp.type==="tel"){ if(!profile.phone) continue; val=cleanPhone(profile.phone); }
    else if(ctx.includes("email")||inp.type==="email"){ if(!profile.email) continue; val=profile.email.trim(); }
    else if(ctx.includes("zip")||ctx.includes("postal")){ if(!profile.zip) continue; val=profile.zip.trim(); }
    else if(ctx.includes("street")||ctx.includes("address line")||ctx.includes("address 1")||ctx.includes("address1")){ if(!profile.address) continue; val=profile.address.trim(); }
    else if(ctx.includes("city")||ctx.includes("town")){ if(!profile.location) continue; val=profile.location.trim(); }
    else if(ctx.includes("state")||ctx.includes("province")){ if(!profile.location) continue; val=(profile.location.split(",")[1]||profile.location).trim(); }
    else if(ctx.includes("address")){ if(!profile.address&&!profile.location) continue; val=(profile.address||profile.location).trim(); }
    else if(ctx.includes("year")||ctx.includes("experience")||ctx.includes("how many years")) {
      val = await aiGetExperienceYears(inp.label || inp.placeholder);
    }
    else if(ctx.includes("salary")||ctx.includes("pay")||ctx.includes("rate")||ctx.includes("wage")) val="20";
    else if(ctx.includes("where did you hear")||ctx.includes("how did you hear")) val="Indeed";
    else if(ctx.includes("date")||ctx.includes("mm/dd")||ctx.includes("today")){
      const now=new Date();
      val = inp.type==="date" ?
        now.getFullYear()+"-"+String(now.getMonth()+1).padStart(2,"0")+"-"+String(now.getDate()).padStart(2,"0") :
        String(now.getMonth()+1).padStart(2,"0")+"/"+String(now.getDate()).padStart(2,"0")+"/"+now.getFullYear();
    }
    else if(inp.required) val="N/A";

    if(val===null||val==="") continue;
    if (inp.overwrite && inp.current && inp.current.trim() === val) continue;

    try {
      const el = inp.id ? t.locator('#'+esc(inp.id)) : t.locator('input[type="text"],input[type="number"],input[type="tel"],input[type="email"],input[type="date"]').nth(inp.idx);
      if ((await el.count()) > 0) {
        await el.scrollIntoViewIfNeeded().catch(()=>{});
        await el.fill(""); await el.fill(val);
      }
    } catch {}
  }

  // == 7. TEXTAREAS & DROPDOWNS RE-GROUNDING ==
  for (const ta of formData.textareas) {
    try { await t.locator('#'+esc(ta.id)).fill("N/A"); } catch {}
  }

  for (const dd of formData.dropdowns) {
    const lt = dd.label.toLowerCase(); let targetVal = null;
    if (lt.includes("country")) targetVal = dd.options.find(o=>o.text.includes("United States"))?.value;
    else if (lt.includes("state")) targetVal = dd.options.find(o=>o.text.includes("Texas")||o.value==="TX")?.value;
    if(!targetVal) targetVal = dd.options.find(o=>o.value&&o.value!==""&&!o.text.includes("Select"))?.value;
    if(targetVal) try { await t.locator('#'+esc(dd.id)).selectOption(targetVal); } catch {}
  }

  if(_rp){try{const fi=t.locator('input[type="file"]');if((await fi.count())>0){await fi.first().setInputFiles(_rp);log("  + Resume");}}catch{}}
  log("  + Form filled");
}

// ─── SEARCH ────────────────────────────────────────────────────
async function hasJobs(p){for(const s of JSELS){try{if((await p.locator(s).count())>0)return true}catch{}}return false}
async function doSearch(p,st,loc,log){
  const q=encodeURIComponent(st),l=encodeURIComponent(loc);log("  Indeed: '"+st+"'...");
  await p.goto("https://www.indeed.com/jobs?q="+q+"&l="+l+"&sort=date&sc=0kf%3Aattr(KWYQL)%3B",{timeout:T,waitUntil:"domcontentloaded"});await p.waitForTimeout(1500);await p.evaluate(()=>{document.body.style.zoom="90%"}).catch(()=>{});
  if(await hasJobs(p))return true;
  await p.goto("https://www.indeed.com/jobs?q="+q+"&l="+l,{timeout:T,waitUntil:"domcontentloaded"});await p.waitForTimeout(1500);
  if(await hasJobs(p)){const u=p.url();if(!u.includes("KWYQL"))await p.goto(u+"&sc=0kf%3Aattr(KWYQL)%3B",{timeout:T,waitUntil:"domcontentloaded"});return true;}
  await p.goto("https://www.indeed.com",{timeout:T,waitUntil:"domcontentloaded"});await p.waitForTimeout(1000);
  for(const s of['input#text-input-what','input[name="q"]']){try{const i=p.locator(s).first();if((await i.count())>0){await i.click();await i.press("Control+a");await i.type(st,{delay:15});break;}}catch{}}
  for(const s of['input#text-input-where','input[name="l"]']){try{const i=p.locator(s).first();if((await i.count())>0){await i.click();await i.press("Control+a");await i.type(loc,{delay:15});break;}}catch{}}
  await btn(p,["Search","Find jobs"]);await p.waitForTimeout(2000);
  try{await p.locator('button[aria-label="close"]').first().click();}catch{}
  const u=p.url(); if(u.includes("/jobs") && !u.includes("KWYQL")) await p.goto(u+"&sc=0kf%3Aattr(KWYQL)%3B",{timeout:T,waitUntil:"domcontentloaded"});
  return await hasJobs(p);
}
async function getIndeed(p,st,loc,mx,log){
  const all=[],seen=new Set();if(!(await doSearch(p,st,loc,log)))return all;
  const p1=await scrape(p);for(const j of p1)if(!seen.has(j.url)){seen.add(j.url);j.source="Indeed";all.push(j);}
  log("  p1: +"+p1.length+" ("+all.length+")");const base=p.url();
  for(let pg=1;all.length<mx;pg++){let u=base;if(u.includes("start="))u=u.replace(/start=\d+/,"start="+(pg*10));else u+="&start="+(pg*10);
    try{await p.goto(u, {timeout:T,waitUntil:"domcontentloaded"});await p.waitForTimeout(1500);const js=await scrape(p);if(!js.length)break;let a=0;for(const j of js)if(!seen.has(j.url)&&all.length<mx){seen.add(j.url);j.source="Indeed";all.push(j);a++;}log("  p"+(pg+1)+": +"+a+" ("+all.length+")");}catch{break;}}
  return all;
}
async function scrape(p){for(const s of JSELS){try{await p.waitForSelector(s,{timeout:3000});return await p.$$eval(s,ls=>ls.map(l=>({title:l.innerText.trim(),url:l.href})));}catch{}}return[];}
async function getSH(p,st,loc,mx,log){
  const all=[],seen=new Set(),q=encodeURIComponent(st),l=encodeURIComponent(loc);log("  SimplyHired...");
  for(let pg=1;pg<=Math.ceil(mx/15)+1&&all.length<mx;pg++){
    try{await p.goto("https://www.simplyhired.com/search?q="+q+"&l="+l+"&pn="+pg,{timeout:T,waitUntil:"domcontentloaded"});await p.waitForTimeout(1500);
    const js=await(async()=>{for(const s of['a[data-testid="searchSerpJob"]','article a[href*="/job/"]','h2 a[href*="/job/"]']){try{await p.waitForSelector(s,{timeout:3000});const r=await p.$$eval(s,ls=>ls.map(l=>({title:l.innerText.trim(),url:l.href.startsWith("http")?l.href:"https://www.simplyhired.com" +l.getAttribute("href")})).filter(j=>j.title.length>3));if(r.length)return r;}catch{} }return[];})();
    if(!js.length)break;let a=0;for(const j of js)if(!seen.has(j.url)&&all.length<mx){seen.add(j.url);j.source="SH";all.push(j);a++;}log("  SH p"+pg+": +"+a+" ("+all.length+")");}catch{break;}}
  return all;
}
async function getCo(p){for(const s of["[data-company-name]",'[data-testid="inlineHeader-companyName"] a',".jobsearch-InlineCompanyRating a"]){try{const t=await p.$eval(s,e=>e.innerText.trim());if(t)return t;}catch{}}return"this company";}
function getTab(ctx,mp){for(const p of ctx.pages()) if (p !== mp && (p.url().includes("smartapply") || p.url().includes("indeedapply") || p.url().includes("apply"))) return p; return null; }

// FIXED: Removed the invalid p.none frame check that broke nested application context pages
async function getFrame(p){
  for(const f of p.frames()) if (f !== p.mainFrame() && (f.url().includes("indeedapply") || f.url().includes("apply"))) return f; 
  for(const s of ['iframe[title*="application"]','iframe[src*="indeedapply"]']){
    try{const e=p.locator(s).first();if((await e.count())>0){const f=await e.contentFrame();if(f)return f;}}catch{}
  }
  return null;
}
async function isEasy(p){for(const s of['span:has-text("Easily apply")','button:has-text("Apply with Indeed")','button:has-text("Apply now")','#indeedApplyButton']) { try { if ((await p.locator(s).count()) > 0) return true; } catch {} } return false; }
async function cleanup(mp){try{for(const p of mp.context().pages())if(p!==mp)await p.close().catch(() => {});}catch{} }

// ─── MAIN ──────────────────────────────────────────────────────
export async function runAutomation(cl,cfg,onLog){
  const log=m=>{console.log(m);if(onLog)onLog(m);};
  _ai=new OpenAI({apiKey:cfg.apiKey});_rt=cl.resumeText||"";_rp=cl.resumePath||null;_pr=cl.profile||{};_cn=cl.name||"";
  if(!_pr.location) _pr.location = cl.location||"";
  cl.profile = _pr;
  _speed = SPEEDS[cfg.speed] || SPEEDS.normal;
  const res=[],src=cfg.sources||["indeed"],profileDir=getProfileDir(cl.name);
  log("=== "+properName(cl.name)+" | "+cl.role+" | "+cl.location+" ===");
  if(_rp)log("Resume: "+path.basename(_rp));
  log("Target: "+cfg.maxJobs+" jobs | Speed: "+(cfg.speed||"normal"));

  const isFirst=!fs.existsSync(profileDir);
  const br = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    channel: "chrome",
    slowMo: _speed.slowMo,
    viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--force-device-scale-factor=0.9"],
  });
  const pg = await br.newPage();
  await pg.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {});

if(isFirst){
    const ok=await waitForLogin(pg,log);
    if(!ok){
      await br.close();
      return res;
    }
}
else{
    await pg.goto("https://www.indeed.com", {
    timeout: T,
    waitUntil: "domcontentloaded"
});

    await pg.waitForTimeout(2000);

    if(!(await isLoggedIn(pg))){
        log("Session expired.");
        const ok = await waitForLogin(pg, log);

        if(!ok){
          await br.close();
          return res;
        }
    }
}

  const st=cl.searchQuery||cl.role,mx=cfg.maxJobs||50;
  try{
    let jobs=[];
    if(src.includes("indeed"))jobs.push(...await getIndeed(pg,st,cl.location,mx,log));
    if(src.includes("simplyhired"))jobs.push(...await getSH(pg,st,cl.location,mx,log));
    const seen=new Set();jobs=jobs.filter(j=>{if(seen.has(j.url))return false;seen.add(j.url);return true}).slice(0,mx);
    if(!jobs.length){
      log("No jobs.");
      await br.close();
      return res;
    }
    log("Got " + jobs.length + " jobs - GO!");

    for(let i=0;i<jobs.length;i++){
      log("");log("["+(i+1)+"/"+jobs.length+"] "+jobs[i].title);
      res.push(await apply(pg,jobs[i],cl,log));
      await cleanup(pg);
      if(i<jobs.length-1){
        const d=_speed.jobMin+Math.floor(Math.random()*(_speed.jobMax-_speed.jobMin));
        log("  ...waiting "+(d/1000).toFixed(1)+"s");
        await pg.waitForTimeout(d);
      }
    }
  }catch(e){log("Error: "+e.message);}
  await br.close();
  return res;
}

// ─── APPLY ─────────────────────────────────────────────────────
async function apply(mp,job,cl,log){
  const r={client:cl.name,jobTitle:job.title,url:job.url,source:job.source||"",status:"unknown",timestamp:new Date().toISOString()};
  try{
    await mp.goto(job.url,{timeout:T,waitUntil:"domcontentloaded"});await mp.waitForTimeout(1000);
    await mp.evaluate(()=>{document.body.style.zoom="90%"}).catch(()=>{});
    const co=await getCo(mp);r.company=co;log("  at "+co);
    if(!(await isEasy(mp))){r.status="not_easy_apply";log("  x Not Easy Apply");return r;}

    await scrollAll(mp);
    let ac=await btn(mp,["Apply now","Apply with Indeed","Easily apply","Quick Apply","Apply"]);
    if(!ac){for(const s of ["#indeedApplyButton",".jobsearch-IndeedApplyButton"]){try{const b=mp.locator(s).first();if((await b.count())>0){await b.click({force:true});ac="Apply";break;}}catch{} }}
    if(!ac){r.status="no_apply_button";log("  x No button");return r;}
    log("  + Apply");

    await mp.waitForTimeout(3000);
    let at=getTab(mp.context(),mp),wt;
    if(at){await at.waitForLoadState("domcontentloaded").catch(() => {}); wt = at; await at.evaluate(() => { document.body.style.zoom = "90%"; }).catch(() => {}); }
    else { const fr = await getFrame(mp); wt = fr || mp; }

    const msg=await coverMsg(properName(cl.name),cl.role,job.title,co);
    let lastUrl="",same=0;

    for(let step=0;step<12;step++){
      if(at){await at.waitForTimeout(_speed.step);await at.waitForLoadState("domcontentloaded").catch(() => {});}
      else await mp.waitForTimeout(_speed.step);

      const cur=at ? at.url() : (wt.url ? wt.url() : "");
      if(cur===lastUrl){same++;if(same>=3){log("  ! Loop");r.status="stuck_in_form";break;}}else{same=0;lastUrl=cur;}

      if(/\/companies|\/career\/|\/cmp\/|\/salaries|\/jobs\?/.test(cur)){
        log("  ! Left the apply flow ("+cur.split("?")[0].replace(/^https?:\/\/[^/]+/,"")+") - skipping job");
        r.status="left_apply_flow";
        break;
      }

      if (captchaSolver) {
        const solved = await solveCaptchaIfPresent(at || mp, log);
        if (solved) {
          log("  [2Captcha] Pausing 4 seconds for site processing...");
          await mp.waitForTimeout(4000);
        }
      }

      await scrollAll(wt);

      let sub=await btn(wt,["Submit your application","Submit application","Submit"]);
      if(sub){log("  +++ SUBMITTED +++");r.status="submitted";
        await wt.waitForTimeout(3000);await btn(wt,["Return to job search","Return","Done","Close"]).catch(()=>{});
        if(at){await at.waitForTimeout(500);await at.close().catch(()=>{});}
      break;}

      await fillForm(wt, cl.name, cl.profile||{}, log);

      try{const tas=wt.locator("textarea");for(let i=0;i<await tas.count();i++){const ta=tas.nth(i);const v=await ta.inputValue().catch(()=>"");if(!v||!v.trim()||v==="N/A"){await ta.fill(msg);log("  + Cover message");await wt.waitForTimeout(300);}}}catch{}

      await scrollAll(wt);

      sub=await btn(wt,["Submit your application","Submit application","Submit"]);
      if(sub){log("  +++ SUBMITTED +++");r.status="submitted";
        await wt.waitForTimeout(3000);await btn(wt,["Return to job search","Return","Done","Close"]).catch(()=>{});
        if(at){await at.waitForTimeout(500);await at.close().catch(()=>{});}
      break;}

      const rev=await btn(wt,["Review your application","Review details","Continue to review","Review application"]);
      if(rev){log("  -> "+rev);await wt.waitForTimeout(3000);continue;}

      let cont=await btn(wt,["Save and continue","Continue to application","Continue","Next step","Next"]);
      if(cont){log("  -> "+cont);await wt.waitForTimeout(3000);continue;}

      if(wt!==mp){await scrollAll(mp);const mc=await btn(mp,["Continue","Next","Submit"]);if(mc){log("  -> "+mc);await mp.waitForTimeout(3000);continue;}}

      log("  ! Stuck "+(step+1));r.status="stuck_in_form";break;
    }

    if(r.status==="unknown")r.status="incomplete";
    if(at)try{await at.close();}catch{}
    try{const cb=mp.locator('[aria-label="close"],[aria-label="Close"]').first();if((await cb.count()) > 0)await cb.click();}catch{}
  }catch(e){r.status="error";r.error=e.message;log("  x "+e.message);}
  await cleanup(mp);return r;
}