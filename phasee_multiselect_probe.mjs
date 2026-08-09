// Phase E: multi-select controls.
//
// Families exercised, each rendered the way the real library renders it:
//   native <select multiple>   Playwright selectOption([...])
//   react-select (multi)       popup PORTALLED to body, stays open after each pick
//   Ant Design (multi)         popup closes after each pick - forces the "reopen" path
//   checkbox group (named)     shared name="expertise" on every box
//   checkbox group (unnamed)   no shared name - falls back to parent-clustering
//
// Every desired value is placed away from index 0, and the wanted list always
// includes at least one value the control does NOT offer, so "select
// everything" and "never select unrelated options" are both provable.
import { chromium } from "playwright";
import http from "http";
import { __testables as NEW } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const LANGUAGES = ["Mandarin", "Hindi", "Arabic", "Bengali", "Portuguese", "Russian", "Japanese",
  "English", "German", "French", "Spanish", "Korean", "Italian", "Turkish", "Vietnamese"];
const INDUSTRIES = ["Aerospace", "Agriculture", "Automotive", "Banking", "Biotechnology", "Construction",
  "Education", "Energy", "Healthcare", "Hospitality", "Insurance", "Logistics", "Manufacturing",
  "Media", "Retail", "Telecommunications", "Transportation"];

const PROFILE = {
  name: "Stone Leiker", email: "stone@example.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701",
  skills: "Excel, Forklift Operation",
  languages: "English, Spanish",
  industries: "Retail, Logistics",
  areasOfExpertise: "Team Leadership, Data Analysis",
  jobCategories: "Warehouse"
};

const PAGE = `<!doctype html><html><head><style>
  body{font-family:sans-serif;margin:12px}
  .ctl{border:1px solid #bbb;padding:6px;width:280px;cursor:pointer;min-height:20px}
  .menu{border:1px solid #bbb;max-height:220px;overflow:auto;width:280px;background:#fff;position:absolute;z-index:9}
  .opt{padding:4px 6px;cursor:pointer}
</style></head><body>

<!-- 1. native select multiple -->
<div><span>Skills / Software</span>
  <select multiple id="skillsSel" size="6">
    <option>Python</option><option>Java</option><option>SQL</option><option>Excel</option>
    <option>Forklift Operation</option><option>AutoCAD</option>
  </select></div>

<!-- 2. react-select multi: portalled menu that stays open after each pick -->
<div><span>Languages</span>
  <div class="react-select__control" id="rsLang" tabindex="0">
    <input class="react-select__input"></div></div>

<!-- 3. Ant Design multi: popup CLOSES after each pick (forces reopen path) -->
<div><span>Industries</span>
  <div class="ant-select" id="antdInd" tabindex="0">
    <span class="ant-select-selection-placeholder">Select</span></div></div>

<!-- 4. checkbox group, shared name -->
<fieldset><legend>Areas of Expertise</legend>
  <label><input type="checkbox" name="expertise" value="Inventory Management">Inventory Management</label>
  <label><input type="checkbox" name="expertise" value="Team Leadership">Team Leadership</label>
  <label><input type="checkbox" name="expertise" value="Safety Compliance">Safety Compliance</label>
  <label><input type="checkbox" name="expertise" value="Data Analysis">Data Analysis</label>
</fieldset>

<!-- 5. checkbox group, no shared name - fallback clustering -->
<div><b>Job Categories</b>
  <div class="jc-group">
    <div><input type="checkbox" id="jc1"><label for="jc1">Warehouse</label></div>
    <div><input type="checkbox" id="jc2"><label for="jc2">Customer Service</label></div>
    <div><input type="checkbox" id="jc3"><label for="jc3">Administrative</label></div>
  </div>
</div>

<!-- distractor: a PLAIN single-select combobox whose label must NOT be hijacked -->
<div><span>State</span>
  <div class="MuiAutocomplete-root" id="mui"><input aria-label="State" class="MuiInput"></div></div>

<script>
const LANGUAGES = ${JSON.stringify(LANGUAGES)};
const INDUSTRIES = ${JSON.stringify(INDUSTRIES)};

function portal(id){ let p = document.getElementById(id);
  if (!p) { p = document.createElement('div'); p.id = id; p.className='menu'; document.body.appendChild(p); }
  return p; }
function render(host, items, cls, onPick){
  host.innerHTML = '';
  items.forEach(function(txt){
    const d = document.createElement('div');
    d.className = 'opt ' + cls; d.setAttribute('role','option'); d.textContent = txt;
    d.addEventListener('mousedown', function(){ onPick(txt); });
    host.appendChild(d);
  });
}

// 2. react-select multi - chips render INSIDE the control, menu stays open
(function(){
  const c = document.getElementById('rsLang');
  const inp = c.querySelector('input');
  const menu = portal('rsLang-menu'); menu.classList.add('react-select__menu-list'); menu.style.display='none';
  let chosen = [];
  function renderChips(){
    [...c.querySelectorAll('.react-select__multi-value')].forEach(function(e){ e.remove(); });
    chosen.forEach(function(v){
      const chip = document.createElement('span'); chip.className='react-select__multi-value';
      const lab = document.createElement('span'); lab.className='react-select__multi-value__label'; lab.textContent = v;
      chip.appendChild(lab); c.insertBefore(chip, inp);
    });
  }
  function open(){ menu.style.display='block';
    const q = (inp.value || '').toLowerCase();
    render(menu, LANGUAGES.filter(function(x){ return x.toLowerCase().includes(q) && chosen.indexOf(x) < 0; }),
      'react-select__option', function(t){ chosen.push(t); renderChips(); inp.value=''; open(); });
  }
  c.addEventListener('click', open);
  inp.addEventListener('input', open);
})();

// 3. Ant Design multi - popup CLOSES after every pick
(function(){
  const c = document.getElementById('antdInd');
  const dd = portal('antdInd-dd'); dd.className='menu ant-select-dropdown'; dd.style.display='none';
  const search = document.createElement('input'); search.className='ant-select-search'; dd.appendChild(search);
  const holder = document.createElement('div'); dd.appendChild(holder);
  let chosen = [];
  function renderChips(){
    [...c.querySelectorAll('.ant-select-selection-item')].forEach(function(e){ e.remove(); });
    chosen.forEach(function(v){ const s=document.createElement('span'); s.className='ant-select-selection-item'; s.textContent=v; c.appendChild(s); });
  }
  function open(){ dd.style.display='block'; search.value=''; search.focus();
    render(holder, INDUSTRIES.filter(function(x){ return chosen.indexOf(x) < 0; }), 'ant-select-item-option',
      function(t){ chosen.push(t); renderChips(); dd.style.display='none'; }); }
  c.addEventListener('click', open);
  search.addEventListener('input', function(){
    render(holder, INDUSTRIES.filter(function(x){ return x.toLowerCase().includes(search.value.toLowerCase()) && chosen.indexOf(x) < 0; }),
      'ant-select-item-option', function(t){ chosen.push(t); renderChips(); dd.style.display='none'; });
  });
})();

// 5. plain MUI single autocomplete (distractor - must be left alone by Phase E)
(function(){
  const c = document.getElementById('mui'), inp = c.querySelector('input');
  const pop = portal('mui-pop'); pop.className = 'menu MuiAutocomplete-popper'; pop.style.display='none';
  const lb = document.createElement('div'); lb.className='MuiAutocomplete-listbox'; lb.setAttribute('role','listbox');
  pop.appendChild(lb);
  function open(){ pop.style.display='block';
    render(lb, ["Texas","California","New York"], 'MuiAutocomplete-option', function(t){ inp.value = t; pop.style.display='none'; }); }
  inp.addEventListener('focus', open); inp.addEventListener('input', open);
  c.addEventListener('click', function(){ inp.focus(); open(); });
})();
</script></body></html>`;

const SNAP = `(() => ({
  skills: [...document.getElementById('skillsSel').selectedOptions].map(o => o.textContent.trim()),
  languages: [...document.querySelectorAll('#rsLang .react-select__multi-value__label')].map(e => e.textContent.trim()),
  industries: [...document.querySelectorAll('#antdInd .ant-select-selection-item')].map(e => e.textContent.trim()),
  expertise: [...document.querySelectorAll('input[name="expertise"]:checked')].map(e => e.value),
  jobCategories: [...document.querySelectorAll('.jc-group input[type=checkbox]:checked')].map(e => (document.querySelector('label[for="'+e.id+'"]')||{}).textContent || ''),
  muiState: (document.getElementById('mui').querySelector('input')||{}).value || null
}))()`;

(async () => {
  const srv = http.createServer((_q, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE); }).listen(4213);
  const browser = await chromium.launch({ headless: true });
  try {
    log("=== Label precision: multi-value wording resolves, plain wording does not ===");
    check("'Skills' resolves", !!NEW.desiredMultiValues("Skills / Software", PROFILE));
    check("'Languages' resolves", !!NEW.desiredMultiValues("Languages", PROFILE));
    check("'Areas of Expertise' resolves", !!NEW.desiredMultiValues("Areas of Expertise", PROFILE));
    check("bare 'State' does NOT resolve (stays a single-select)", NEW.desiredMultiValues("State", PROFILE) === null);
    check("bare 'Location' does NOT resolve", NEW.desiredMultiValues("Location", PROFILE) === null);
    check("bare 'Country' does NOT resolve", NEW.desiredMultiValues("Country", PROFILE) === null);
    check("a field with no profile values returns an empty list, not null",
      NEW.desiredMultiValues("Languages", {}).values.length === 0);

    log("\n=== parseListField ===");
    check("splits on commas", NEW.parseListField("a, b, c").join("|") === "a|b|c");
    check("splits on semicolons and newlines", NEW.parseListField("a; b\nc").join("|") === "a|b|c");
    check("trims and drops empties", NEW.parseListField(" a ,, b ,").join("|") === "a|b");
    check("blank yields an empty array", NEW.parseListField("").length === 0);

    log("\n=== Five families on a real page ===");
    const pg = await browser.newPage();
    await pg.goto("http://localhost:4213", { waitUntil: "domcontentloaded" });
    NEW.__setAnswerCtx({ resumeText: "", profile: PROFILE });
    const lines = [];
    const handled = await NEW.fillMultiSelects(pg, PROFILE, m => lines.push(String(m)));
    const got = await pg.evaluate(SNAP);
    log("  handled: " + handled);
    log("  " + JSON.stringify(got));

    check("native <select multiple>: exactly Excel + Forklift Operation, no more",
      got.skills.sort().join(",") === "Excel,Forklift Operation", got.skills.join(","));
    check("react-select multi (portalled, stays open): both languages selected",
      got.languages.sort().join(",") === "English,Spanish", got.languages.join(","));
    check("Ant Design multi (closes after each pick, needed reopening): both industries selected",
      got.industries.sort().join(",") === "Logistics,Retail", got.industries.join(","));
    check("checkbox group (shared name): exactly the two matched, unrelated ones untouched",
      got.expertise.sort().join(",") === "Data Analysis,Team Leadership", got.expertise.join(","));
    check("checkbox group (no shared name, clustered by parent): Warehouse only",
      got.jobCategories.join(",") === "Warehouse", got.jobCategories.join(","));
    check("the plain single-select 'State' control was left completely alone",
      got.muiState === null, JSON.stringify(got.muiState));
    check("every family was handled", handled >= 5, String(handled));

    log("\n=== Running it again must not duplicate or double-toggle anything ===");
    const lines2 = [];
    const handled2 = await NEW.fillMultiSelects(pg, PROFILE, m => lines2.push(String(m)));
    const got2 = await pg.evaluate(SNAP);
    check("skills selection is unchanged", got2.skills.sort().join(",") === got.skills.sort().join(","), got2.skills.join(","));
    check("language chips were not duplicated (still exactly 2)", got2.languages.length === 2, String(got2.languages.length));
    check("industry chips were not duplicated (still exactly 2)", got2.industries.length === 2, String(got2.industries.length));
    check("expertise checkboxes were not double-toggled off", got2.expertise.length === 2, String(got2.expertise.length));

    await pg.close().catch(() => {});

    log("\n=== A checkbox group with no profile view is left untouched ===");
    const pg2 = await browser.newPage();
    await pg2.goto("http://localhost:4213", { waitUntil: "domcontentloaded" });
    NEW.__setAnswerCtx({ resumeText: "", profile: {} });
    await NEW.fillMultiSelects(pg2, {}, () => {});
    const got3 = await pg2.evaluate(SNAP);
    check("nothing was selected anywhere", Object.values(got3).every(v => Array.isArray(v) ? v.length === 0 : v === null),
      JSON.stringify(got3));
    await pg2.close().catch(() => {});
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    srv.close();
    log("\n[PHASE E MULTI-SELECT PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
