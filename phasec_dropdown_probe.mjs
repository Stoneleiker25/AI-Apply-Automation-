// Phase C: searchable dropdown support.
//
// Eight families, each rendered the way the real library renders it, and each
// exercising something that breaks a naive implementation:
//
//   react-select   popup portalled to <body>
//   MUI            listbox in a popper outside the control
//   Ant Design     search input lives IN THE POPUP, not in the control
//   Select2        separate search field, results in a portal
//   ARIA combobox  plain, no library
//   async          options arrive ~900ms after typing
//   virtualized    only ~12 of 200 options exist in the DOM at a time
//   portal + long  popup in <body> AND long enough to need scrolling
//
// Matching is asserted by MEANING, never by position: a list whose correct
// answer is at index 0 would let a broken engine pass by accident, so the
// wanted option is placed deep in every list.
import { chromium } from "playwright";
import http from "http";
import { __testables as NEW } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const PROFILE = {
  name: "Stone Leiker", email: "stone@example.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701", usCitizen: "yes", sponsorship: "no"
};

// 200 countries with the United States buried near the end, so a position-based
// pick lands on Afghanistan and an unscrolled virtualized list never sees it.
const COUNTRIES = (() => {
  const base = ["Afghanistan","Albania","Algeria","Andorra","Angola","Argentina","Armenia","Australia","Austria",
    "Azerbaijan","Bahamas","Bahrain","Bangladesh","Barbados","Belarus","Belgium","Belize","Benin","Bhutan",
    "Bolivia","Botswana","Brazil","Brunei","Bulgaria","Burkina Faso","Burundi","Cambodia","Cameroon","Canada",
    "Chad","Chile","China","Colombia","Comoros","Congo","Costa Rica","Croatia","Cuba","Cyprus","Czechia",
    "Denmark","Djibouti","Dominica","Ecuador","Egypt","El Salvador","Estonia","Eswatini","Ethiopia","Fiji",
    "Finland","France","Gabon","Gambia","Georgia","Germany","Ghana","Greece","Grenada","Guatemala","Guinea",
    "Guyana","Haiti","Honduras","Hungary","Iceland","India","Indonesia","Iran","Iraq","Ireland","Israel",
    "Italy","Jamaica","Japan","Jordan","Kazakhstan","Kenya","Kiribati","Kuwait","Kyrgyzstan","Laos","Latvia",
    "Lebanon","Lesotho","Liberia","Libya","Liechtenstein","Lithuania","Luxembourg","Madagascar","Malawi",
    "Malaysia","Maldives","Mali","Malta","Mauritania","Mauritius","Mexico","Moldova","Monaco","Mongolia",
    "Montenegro","Morocco","Mozambique","Myanmar","Namibia","Nauru","Nepal","Netherlands","New Zealand",
    "Nicaragua","Niger","Nigeria","North Macedonia","Norway","Oman","Pakistan","Palau","Panama","Paraguay",
    "Peru","Philippines","Poland","Portugal","Qatar","Romania","Russia","Rwanda","Samoa","San Marino",
    "Saudi Arabia","Senegal","Serbia","Seychelles","Sierra Leone","Singapore","Slovakia","Slovenia","Somalia",
    "South Africa","South Korea","Spain","Sri Lanka","Sudan","Suriname","Sweden","Switzerland","Syria",
    "Tajikistan","Tanzania","Thailand","Togo","Tonga","Tunisia","Turkey","Turkmenistan","Tuvalu","Uganda",
    "Ukraine","United Arab Emirates","United Kingdom"];
  return [...base, "United States", "Uruguay", "Uzbekistan", "Vanuatu", "Venezuela", "Vietnam", "Yemen", "Zambia", "Zimbabwe"];
})();

const STATES = ["Alabama","Alaska","Arizona","Arkansas","California","Colorado","Connecticut","Delaware",
  "Florida","Georgia","Hawaii","Idaho","Illinois","Indiana","Iowa","Kansas","Kentucky","Louisiana","Maine",
  "Maryland","Massachusetts","Michigan","Minnesota","Mississippi","Missouri","Montana","Nebraska","Nevada",
  "New Hampshire","New Jersey","New Mexico","New York","North Carolina","Ohio","Oklahoma","Oregon",
  "Pennsylvania","Rhode Island","South Carolina","Tennessee","Texas","Utah","Vermont","Virginia",
  "Washington","West Virginia","Wisconsin","Wyoming"];

const SOURCES = ["Employee Referral", "Friend or Family", "Recruiter", "Career Fair", "Newspaper",
                 "Company Website", "LinkedIn", "Indeed", "Other"];

// Each family is a self-contained widget with the DOM structure and class names
// the real library produces.
const PAGE = `<!doctype html><html><head><style>
  body{font-family:sans-serif;margin:12px}
  .ctl{border:1px solid #bbb;padding:6px;width:280px;cursor:pointer;min-height:20px}
  .menu{border:1px solid #bbb;max-height:180px;overflow:auto;width:280px;background:#fff;position:absolute;z-index:9}
  .opt{padding:4px 6px;cursor:pointer}
  .hidden{display:none}
</style></head><body>
<div id="log"></div>

<!-- 1. react-select: popup PORTALLED to body -->
<div><span>Country</span>
  <div class="react-select__control" id="rs" tabindex="0"><span class="react-select__placeholder">Select...</span>
    <input class="react-select__input" aria-autocomplete="list"></div></div>

<!-- 2. MUI Autocomplete: listbox in a popper outside the control -->
<div><span>State</span>
  <div class="MuiAutocomplete-root" id="mui"><input aria-label="State" class="MuiInput"></div></div>

<!-- 3. Ant Design: search input lives INSIDE THE POPUP -->
<div><span>How did you hear about this job?</span>
  <div class="ant-select" id="antd" tabindex="0"><span class="ant-select-selection-placeholder">Select</span></div></div>

<!-- 4. Select2: separate search field in a portal -->
<div><span>Country of Residence</span>
  <div class="select2-container" id="s2" tabindex="0"><span class="select2-selection__rendered">Select an option</span></div></div>

<!-- 5. plain ARIA combobox -->
<div><span>State/Province</span>
  <input role="combobox" id="aria" aria-expanded="false" aria-controls="aria-list" aria-label="State/Province"></div>
<div id="aria-list" role="listbox" class="menu hidden"></div>

<!-- 6. async: results arrive ~900ms after typing -->
<div><span>Country (async)</span>
  <div class="react-select__control" id="async" tabindex="0"><span>Select...</span>
    <input class="react-select__input"></div></div>

<!-- 7. virtualized: only ~12 rows exist at a time -->
<div><span>Country of Citizenship</span>
  <div class="ant-select" id="virt" tabindex="0"><span class="ant-select-selection-placeholder">Select</span></div></div>

<!-- 8. portal + long list needing scroll, no typing possible (readonly) -->
<div><span>Phone Country Code</span>
  <div class="ant-select" id="cc" tabindex="0"><span class="ant-select-selection-placeholder">Select</span></div></div>

<script>
const COUNTRIES = ${JSON.stringify(COUNTRIES)};
const STATES = ${JSON.stringify(STATES)};
const SOURCES = ${JSON.stringify(SOURCES)};
const CODES = COUNTRIES.map((c,i) => c + " (+" + ((i%90)+1) + ")");
CODES[COUNTRIES.indexOf("United States")] = "United States (+1)";
CODES[COUNTRIES.indexOf("Canada")] = "Canada (+1)";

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
function setVal(ctl, txt, cls){
  ctl.innerHTML = '<span class="' + cls + '">' + txt + '</span>';
  ctl.setAttribute('data-value', txt);
}

// 1. react-select, portalled menu
(function(){
  const c = document.getElementById('rs');
  const menu = portal('rs-menu'); menu.classList.add('react-select__menu-list');
  menu.style.display='none';
  function open(){ menu.style.display='block';
    const q = (c.querySelector('input')||{}).value || '';
    render(menu, COUNTRIES.filter(x=>x.toLowerCase().includes(q.toLowerCase())), 'react-select__option',
      function(t){ setVal(c,t,'react-select__single-value'); menu.style.display='none'; }); }
  c.addEventListener('click', open);
  c.addEventListener('input', open);
  document.getElementById('rs').querySelector('input').addEventListener('input', open);
})();

// 2. MUI, listbox in a popper
(function(){
  const c = document.getElementById('mui'), inp = c.querySelector('input');
  const pop = portal('mui-pop'); pop.className = 'menu MuiAutocomplete-popper'; pop.style.display='none';
  const lb = document.createElement('div'); lb.className='MuiAutocomplete-listbox'; lb.setAttribute('role','listbox');
  pop.appendChild(lb);
  function open(){ pop.style.display='block';
    render(lb, STATES.filter(x=>x.toLowerCase().includes((inp.value||'').toLowerCase())), 'MuiAutocomplete-option',
      function(t){ inp.value = t; pop.style.display='none'; }); }
  inp.addEventListener('focus', open); inp.addEventListener('input', open);
  c.addEventListener('click', function(){ inp.focus(); open(); });
})();

// 3. Ant Design, search input INSIDE the popup
(function(){
  const c = document.getElementById('antd');
  const dd = portal('antd-dd'); dd.className='menu ant-select-dropdown'; dd.style.display='none';
  const search = document.createElement('input'); search.className='ant-select-search'; dd.appendChild(search);
  const holder = document.createElement('div'); dd.appendChild(holder);
  function open(){ dd.style.display='block'; search.focus();
    render(holder, SOURCES.filter(x=>x.toLowerCase().includes((search.value||'').toLowerCase())), 'ant-select-item-option',
      function(t){ setVal(c,t,'ant-select-selection-item'); dd.style.display='none'; }); }
  c.addEventListener('click', open);
  search.addEventListener('input', open);
})();

// 4. Select2
(function(){
  const c = document.getElementById('s2');
  const dd = portal('s2-dd'); dd.className='menu select2-dropdown'; dd.style.display='none';
  const search = document.createElement('input'); search.className='select2-search__field'; dd.appendChild(search);
  const res = document.createElement('ul'); res.className='select2-results__options'; res.setAttribute('role','listbox'); dd.appendChild(res);
  function open(){ dd.style.display='block'; search.focus();
    render(res, COUNTRIES.filter(x=>x.toLowerCase().includes((search.value||'').toLowerCase())), 'select2-results__option',
      function(t){ c.innerHTML = '<span class="select2-selection__rendered">'+t+'</span>'; dd.style.display='none'; }); }
  c.addEventListener('click', open);
  search.addEventListener('input', open);
})();

// 5. plain ARIA combobox
(function(){
  const inp = document.getElementById('aria'), lb = document.getElementById('aria-list');
  function open(){ lb.classList.remove('hidden'); inp.setAttribute('aria-expanded','true');
    render(lb, STATES.filter(x=>x.toLowerCase().includes((inp.value||'').toLowerCase())), '',
      function(t){ inp.value = t; lb.classList.add('hidden'); }); }
  inp.addEventListener('focus', open); inp.addEventListener('input', open); inp.addEventListener('click', open);
})();

// 6. async: options land ~900ms after typing
(function(){
  const c = document.getElementById('async'), inp = c.querySelector('input');
  const menu = portal('async-menu'); menu.className='menu react-select__menu-list'; menu.style.display='none';
  let timer = null;
  function open(){ menu.style.display='block'; menu.innerHTML = '<div class="loading">Loading…</div>';
    clearTimeout(timer);
    timer = setTimeout(function(){
      render(menu, COUNTRIES.filter(x=>x.toLowerCase().includes((inp.value||'').toLowerCase())), 'react-select__option',
        function(t){ setVal(c,t,'react-select__single-value'); menu.style.display='none'; });
    }, 900); }
  c.addEventListener('click', open); inp.addEventListener('input', open);
})();

// 7. virtualized: only ~12 rows in the DOM, driven by scrollTop
(function(){
  const c = document.getElementById('virt');
  const dd = portal('virt-dd'); dd.className='menu ant-select-dropdown'; dd.style.display='none';
  const holder = document.createElement('div'); holder.className='rc-virtual-list-holder';
  holder.style.cssText='max-height:180px;overflow:auto;position:relative';
  const inner = document.createElement('div'); inner.style.height=(COUNTRIES.length*24)+'px';
  const win = document.createElement('div'); win.style.cssText='position:absolute;top:0;left:0;right:0';
  inner.appendChild(win); holder.appendChild(inner); dd.appendChild(holder);
  let filter = '';
  function paint(){
    const list = COUNTRIES.filter(function(x){ return x.toLowerCase().includes(filter); });
    inner.style.height = (list.length*24)+'px';
    const start = Math.max(0, Math.floor(holder.scrollTop/24) - 2);
    const slice = list.slice(start, start+12);
    win.style.transform = 'translateY(' + (start*24) + 'px)';
    render(win, slice, 'ant-select-item-option', function(t){ setVal(c,t,'ant-select-selection-item'); dd.style.display='none'; });
  }
  holder.addEventListener('scroll', paint);
  c.addEventListener('click', function(){ dd.style.display='block'; filter=''; holder.scrollTop=0; paint(); });
})();

// 8. phone country code: portalled, long, NO search input (readonly control)
(function(){
  const c = document.getElementById('cc');
  const dd = portal('cc-dd'); dd.className='menu ant-select-dropdown'; dd.style.display='none';
  const holder = document.createElement('div'); holder.style.cssText='max-height:180px;overflow:auto';
  dd.appendChild(holder);
  c.addEventListener('click', function(){ dd.style.display='block';
    render(holder, CODES, 'ant-select-item-option', function(t){ setVal(c,t,'ant-select-selection-item'); dd.style.display='none'; }); });
})();
</script></body></html>`;

const SNAP = `(() => {
  const v = id => { const e = document.getElementById(id); if (!e) return null;
    if (e.tagName === 'INPUT') return e.value || null;
    const inp = e.querySelector('input:not(.react-select__input):not(.ant-select-search)');
    if (inp && inp.value) return inp.value;
    return e.getAttribute('data-value') || (e.innerText || '').trim() || null; };
  return { rs:v('rs'), mui:v('mui'), antd:v('antd'), s2:v('s2'), aria:v('aria'),
           async:v('async'), virt:v('virt'), cc:v('cc') };
})()`;

(async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE);
  }).listen(4212);
  const browser = await chromium.launch({ headless: true });
  try {
    // ---------------- unit: matching priority ----------------
    log("=== Matching priority: exact > synonym > ISO > safe fallback ===");
    const want = NEW.desiredDropdownValue("Country", PROFILE);
    check("profile resolves Country to United States", want && want.query === "United States", want && want.query);
    check("exact beats everything", NEW.scoreDropdownOption("United States", want) >= 100);
    check("'United States (+1)' matches the exact name", NEW.scoreDropdownOption("United States (+1)", want) >= 95);
    check("synonym USA is matched", NEW.scoreDropdownOption("USA", want) >= 78);
    check("synonym 'United States of America' is matched", NEW.scoreDropdownOption("United States of America", want) >= 78);
    check("ISO code US is matched", NEW.scoreDropdownOption("US", want) >= 55);
    check("an unrelated country does not match", NEW.scoreDropdownOption("Uruguay", want) < 0);
    check("a placeholder never matches", NEW.scoreDropdownOption("Select an option", want) < 0);
    check("exact outranks synonym",
          NEW.scoreDropdownOption("United States", want) > NEW.scoreDropdownOption("USA", want));
    check("synonym outranks ISO",
          NEW.scoreDropdownOption("USA", want) > NEW.scoreDropdownOption("US", want));
    check("NEVER picks by position: an unmatched list returns -1",
          NEW.pickDropdownOption(["Afghanistan", "Albania", "Algeria"], want) === -1);
    check("picks United States from a long list regardless of position",
          COUNTRIES[NEW.pickDropdownOption(COUNTRIES, want)] === "United States");

    const stWant = NEW.desiredDropdownValue("State", PROFILE);
    check("profile resolves State to Texas", stWant && stWant.query === "Texas", stWant && stWant.query);
    check("state ISO TX matches", NEW.scoreDropdownOption("TX", stWant) >= 55);
    const srcWant = NEW.desiredDropdownValue("How did you hear about this job?", PROFILE);
    check("job source resolves to Indeed", srcWant && srcWant.query === "Indeed", srcWant && srcWant.query);
    check("a referral option never matches the job-source want",
          NEW.scoreDropdownOption("Employee Referral", srcWant) < 0);

    // ---------------- integration: all eight families ----------------
    log("\n=== Eight families on a real page ===");
    const pg = await browser.newPage();
    await pg.goto("http://localhost:4212", { waitUntil: "domcontentloaded" });
    NEW.__setAnswerCtx({ resumeText: "High school diploma, 2011", profile: PROFILE });
    const lines = [];
    const t0 = Date.now();
    const handled = await NEW.fillComboboxes(pg, PROFILE, m => lines.push(String(m)));
    const ms = Date.now() - t0;
    const got = await pg.evaluate(SNAP);
    await pg.close().catch(() => {});

    log("  handled: " + handled + " in " + (ms / 1000).toFixed(1) + "s");
    log("  " + JSON.stringify(got, null, 1).replace(/\n\s*/g, " "));

    const EXPECT = [
      ["rs", "react-select (portalled menu)", /^united states$/i],
      ["mui", "MUI Autocomplete (popper)", /^texas$/i],
      ["antd", "Ant Design (search inside popup)", /^indeed$/i],
      ["s2", "Select2 (portalled results)", /^united states$/i],
      ["aria", "plain ARIA combobox", /^texas$/i],
      ["async", "async list (~900ms)", /^united states$/i],
      ["virt", "virtualized list (12 of 200 rows)", /^united states$/i],
      ["cc", "phone country code (portal + scroll, no search)", /^united states \(\+1\)$/i]
    ];
    for (const [k, name, re] of EXPECT)
      check(name, re.test(String(got[k] || "")), JSON.stringify(got[k]));

    check("never selected Canada for a +1 code", !/canada/i.test(String(got.cc || "")), got.cc);
    check("never selected a referral for job source", !/referral|friend|recruiter/i.test(String(got.antd || "")), got.antd);
    check("never selected the first option (Afghanistan)",
          !Object.values(got).some(v => /afghanistan/i.test(String(v || ""))), JSON.stringify(got));
    check("every family was handled", handled >= 8, String(handled));
    for (const l of lines.filter(l => /^\s*!/.test(l))) log("  engine: " + l.trim());

    // ---------------- a list with no acceptable answer ----------------
    log("\n=== A list with no acceptable answer must be left alone ===");
    const pg2 = await browser.newPage();
    await pg2.setContent(`<div><span>Country</span>
      <div class="react-select__control" id="only" tabindex="0"><span>Select...</span>
        <input class="react-select__input"></div></div>
      <div id="m" class="menu react-select__menu-list" style="display:none"></div>
      <script>
        const c=document.getElementById('only'), m=document.getElementById('m');
        c.addEventListener('click',()=>{ m.style.display='block';
          m.innerHTML=['Narnia','Atlantis','Gondor'].map(x=>'<div role="option" class="react-select__option">'+x+'</div>').join('');
        });
      <\/script>`);
    const l2 = [];
    await NEW.fillComboboxes(pg2, PROFILE, m => l2.push(String(m)));
    const v2 = await pg2.evaluate(() => (document.getElementById('only').innerText || '').trim());
    await pg2.close().catch(() => {});
    check("nothing was selected", /select/i.test(v2), JSON.stringify(v2));
    check("and the engine said why", l2.some(l => /no option matched/i.test(l)),
          (l2.find(l => /no option matched/i.test(l)) || "not reported").trim().slice(0, 80));
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    srv.close();
    log("\n[PHASE C DROPDOWN PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
