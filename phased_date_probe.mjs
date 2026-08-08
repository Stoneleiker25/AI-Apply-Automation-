// Phase D: dates and calendar widgets.
//
// The rule under test is that EVERY applicant date comes from the Dashboard
// profile. Before this, any field whose label mentioned a date was filled with
// TODAY - so a graduation date, a licence expiry and an availability date all
// became the day the application happened to run.
//
// Widgets: native date inputs, MM/DD/YYYY text fields, React DatePicker, MUI,
// Ant Design, Flatpickr, a hand-rolled calendar popup, and a readonly picker
// that can only be answered by clicking a day cell.
//
// Local fixtures. Nothing is submitted.
import { chromium } from "playwright";
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phased_predate_engine.mjs";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

// The applicant's dates, as the Dashboard would send them.
const PROFILE = {
  name: "Stone Leiker", email: "stone@example.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701", usCitizen: "yes", sponsorship: "no",
  earliestStartDate: "2026-09-01",
  dateAvailable: "2026-09-15",
  graduationDate: "2011-05-20",
  dateOfBirth: "1990-03-11",
  licenseExpiration: "2028-07-04",
  certificationExpiration: "2027-01-31"
};
const TODAY = new Date();
const isToday = s => {
  const d = new Date(String(s).replace(/-/g, "/"));
  return !isNaN(d) && d.toDateString() === TODAY.toDateString();
};

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    // ------------------------------------------------ parsing / formatting --
    log("=== Reading what a person types into the Dashboard ===");
    const P = NEW.parseProfileDate;
    check("ISO 2026-09-01", NEW.formatDate(P("2026-09-01"), "us") === "09/01/2026", NEW.formatDate(P("2026-09-01"), "us"));
    check("US 09/01/2026", NEW.formatDate(P("09/01/2026"), "iso") === "2026-09-01", NEW.formatDate(P("09/01/2026"), "iso"));
    check("spelled out 'Sep 1 2026'", NEW.formatDate(P("Sep 1 2026"), "iso") === "2026-09-01", NEW.formatDate(P("Sep 1 2026"), "iso"));
    check("month only 09/2026", NEW.formatDate(P("09/2026"), "iso") === "2026-09-01", NEW.formatDate(P("09/2026"), "iso"));
    check("year only 2026", NEW.formatDate(P("2026"), "iso") === "2026-01-01", NEW.formatDate(P("2026"), "iso"));
    check("'immediately' means today", isToday(NEW.formatDate(P("immediately"), "iso")));
    check("blank is not a date", P("") === null);
    check("nonsense is not a date", P("whenever") === null);

    log("\n=== Which profile field each label asks for ===");
    const CASES = [
      ["Date Available", "dateAvailable", "09/15/2026"],
      ["Available Start Date", "dateAvailable", "09/15/2026"],
      ["Start Date", "earliestStartDate", "09/01/2026"],
      ["When can you begin?", "earliestStartDate", "09/01/2026"],
      ["Graduation Date", "graduationDate", "05/20/2011"],
      ["Expected graduation", "graduationDate", "05/20/2011"],
      ["Date of Birth", "dateOfBirth", "03/11/1990"],
      ["DOB", "dateOfBirth", "03/11/1990"],
      ["License Expiration Date", "licenseExpiration", "07/04/2028"],
      ["Driver's license expiration", "licenseExpiration", "07/04/2028"],
      ["Certification Expiration", "certificationExpiration", "01/31/2027"],
      ["Certificate expiry date", "certificationExpiration", "01/31/2027"]
    ];
    for (const [label, intent, expect] of CASES) {
      check("'" + label + "' -> profile." + intent,
            NEW.dateIntentFor(label) === intent, NEW.dateIntentFor(label));
      const got = NEW.resolveDateForField(label, PROFILE);
      check("   and resolves to " + expect, got && got.date && NEW.formatDate(got.date, "us") === expect,
            got && got.date ? NEW.formatDate(got.date, "us") : "(none)");
    }

    log("\n=== A signature date is the one date the engine may generate ===");
    for (const l of ["Today's Date", "Date Signed", "Signature Date"]) {
      const got = NEW.resolveDateForField(l, PROFILE);
      check("'" + l + "' is today", got && got.date && isToday(NEW.formatDate(got.date, "iso")), l);
    }

    log("\n=== A date the profile does not carry is NOT invented ===");
    const bare = { name: "X", location: "Austin, TX" };
    for (const l of ["Graduation Date", "License Expiration", "Date of Birth"]) {
      const got = NEW.resolveDateForField(l, bare);
      check("'" + l + "' yields no date", got && !got.date, got && got.date ? NEW.formatDate(got.date, "us") : "(none)");
      const before = OLD.resolveDateForField ? "n/a" : "filled with today";
      if (before === "filled with today") log("      (the previous engine filled this with today)");
    }

    // ------------------------------------------------------------ widgets --
    log("\n=== Widgets ===");
    const FORM = `<!doctype html><html><body style="font-family:sans-serif">
    <div><span>Graduation Date</span><br><input type="date" id="native"></div>
    <div><span>Date Available</span><br><input type="text" id="usfmt" placeholder="MM/DD/YYYY"></div>
    <div><span>License Expiration</span><br>
      <div class="react-datepicker__input-container"><input id="rdp" placeholder="MM/DD/YYYY"></div></div>
    <div><span>Certification Expiration</span><br>
      <div class="ant-picker"><input id="antd" placeholder="Select date"></div></div>
    <div><span>Start Date</span><br><input id="flat" class="flatpickr-input" placeholder="MM/DD/YYYY"></div>
    <div><span>Date of Birth</span><br>
      <div class="MuiFormControl-root" id="muiWrap"><input id="mui" placeholder="MM/DD/YYYY">
        <div class="MuiInputAdornment-root">cal</div></div></div>
    <!-- readonly: can ONLY be answered by clicking a day in the calendar -->
    <div><span>Available Date</span><br>
      <div class="flatpickr-wrapper"><input id="ro" readonly placeholder="Pick a date"></div></div>
    <div id="cal" class="flatpickr-calendar" style="display:none;border:1px solid #ccc;width:220px"></div>
    <script>
      const ro = document.getElementById('ro'), cal = document.getElementById('cal');
      ro.addEventListener('click', () => {
        cal.style.display='block'; cal.innerHTML='';
        for (let d=1; d<=30; d++) {
          const c=document.createElement('span');
          c.className='flatpickr-day'; c.textContent=String(d);
          c.setAttribute('aria-label','September ' + d + ', 2026');
          c.style.cssText='display:inline-block;width:26px;height:20px;text-align:center';
          c.addEventListener('click',()=>{ ro.value='09/'+String(d).padStart(2,'0')+'/2026'; cal.style.display='none'; });
          cal.appendChild(c);
        }
      });
    <\/script></body></html>`;

    const pg = await browser.newPage();
    await pg.setContent(FORM);
    NEW.__setAnswerCtx({ resumeText: "High school diploma 2011", profile: PROFILE });
    const lines = [];
    await NEW.fillFormWithRescan(pg, PROFILE.name, PROFILE, m => lines.push(String(m)));
    const got = await pg.evaluate(`(() => {
      const v = id => (document.getElementById(id) || {}).value || null;
      return { native:v('native'), usfmt:v('usfmt'), rdp:v('rdp'), antd:v('antd'),
               flat:v('flat'), mui:v('mui'), ro:v('ro') };
    })()`);
    await pg.close().catch(() => {});
    log("  " + JSON.stringify(got));

    check("native date input (ISO)", got.native === "2011-05-20", got.native);
    check("MM/DD/YYYY text field", got.usfmt === "09/15/2026", got.usfmt);
    check("React DatePicker", got.rdp === "07/04/2028", got.rdp);
    check("Ant Design picker", /2027/.test(got.antd || ""), got.antd);
    check("Flatpickr", got.flat === "09/01/2026", got.flat);
    check("MUI date field", got.mui === "03/11/1990", got.mui);
    check("readonly picker answered by clicking a day", /09\/\d\d\/2026/.test(got.ro || ""), got.ro);

    log("\n  none of these is today's date:");
    for (const [k, v] of Object.entries(got))
      if (v) check("   " + k + " is not today", !isToday(v), v);

    // ---- the Dashboard drives it: change the profile, change the fill ----
    log("\n=== Changing the profile changes what Playwright types ===");
    const pg2 = await browser.newPage();
    await pg2.setContent(FORM);
    const EDITED = { ...PROFILE, graduationDate: "2015-12-18", dateAvailable: "2027-02-02" };
    NEW.__setAnswerCtx({ resumeText: "x", profile: EDITED });
    await NEW.fillFormWithRescan(pg2, EDITED.name, EDITED, () => {});
    const got2 = await pg2.evaluate(`(() => ({ native:(document.getElementById('native')||{}).value,
                                               usfmt:(document.getElementById('usfmt')||{}).value }))()`);
    await pg2.close().catch(() => {});
    log("  " + JSON.stringify(got2));
    check("edited graduation date is used", got2.native === "2015-12-18", got2.native);
    check("edited availability is used", got2.usfmt === "02/02/2027", got2.usfmt);

    // ---- required date with nothing in the profile ----
    log("\n=== A required date with nothing in the profile is reported, not invented ===");
    const pg3 = await browser.newPage();
    await pg3.setContent(`<form><div><span>Graduation Date *</span><br>
      <input type="text" required aria-label="Graduation Date" placeholder="MM/DD/YYYY"></div></form>`);
    const l3 = [];
    NEW.__setAnswerCtx({ resumeText: "x", profile: bare });
    await NEW.fillFormWithRescan(pg3, "X", bare, m => l3.push(String(m)));
    const v3 = await pg3.evaluate(() => document.querySelector("input").value);
    await pg3.close().catch(() => {});
    check("left blank rather than filled with today", !v3, JSON.stringify(v3));
    check("and the engine said why", l3.some(l => /not set in the profile/i.test(l)),
          (l3.find(l => /not set in the profile/i.test(l)) || "not reported").trim().slice(0, 80));
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    log("\n[PHASE D DATE PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
