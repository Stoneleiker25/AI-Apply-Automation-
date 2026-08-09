// Phase E: repeating question groups + dynamic "Add another" sections.
//
// Part 1 (unit): decideAnswer for the day-of-week / shift / weekend / holiday
// repeating patterns - proving each repeated question is answered from the
// SAME profile source consistently, not guessed independently per question,
// and that setting no preference keeps the exact pre-Phase-E defaults.
//
// Part 2 (integration): a radio "Do you speak another language?" whose Yes
// reveals a language multi-select AND a text field - fillFormWithRescan must
// select Yes, notice the reveal, rescan, and fill both new controls.
//
// Part 3 (fixture): a real "Add another job" control, clicked the right
// number of times (from the résumé-derived work history count), idempotent
// across repeated calls, stopping cleanly if the control ever stops
// responding, and never clicking at all when nothing warrants a second
// section.
import { chromium } from "playwright";
import { __testables as NEW } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const PROFILE = { name: "Stone Leiker", email: "stone@example.com", phone: "5125550143", location: "Austin, TX" };

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    // ---------------------------------------------------------------- unit --
    log("=== Repeating day-of-week questions, answered consistently from one source ===");
    const withDays = { ...PROFILE, availableDays: "Monday, Wednesday, Friday" };
    check("Monday is on the list -> Yes", NEW.decideAnswer("Monday", ["Yes", "No"], withDays) === "Yes");
    check("Tuesday is NOT on the list -> No", NEW.decideAnswer("Tuesday", ["Yes", "No"], withDays) === "No");
    check("Wednesday is on the list -> Yes", NEW.decideAnswer("Wednesday: *", ["Yes", "No"], withDays) === "Yes");
    check("Sunday is NOT on the list -> No", NEW.decideAnswer("Available on Sunday?", ["Yes", "No"], withDays) === "No");
    check("no availableDays set -> falls back to availabilityAllDays (unchanged Phase D/pre-E behaviour)",
      NEW.decideAnswer("Monday", ["Yes", "No"], { ...PROFILE, availabilityAllDays: "no" }) === "No");
    check("no availableDays AND no availabilityAllDays -> defaults Yes (unchanged pre-E default)",
      NEW.decideAnswer("Friday", ["Yes", "No"], PROFILE) === "Yes");

    log("\n=== Repeating shift questions (Morning / Afternoon / Evening) ===");
    const withShifts = { ...PROFILE, availableShifts: "Morning, Evening" };
    check("Morning is on the list -> Yes", NEW.decideAnswer("Morning shift", ["Yes", "No"], withShifts) === "Yes");
    check("Afternoon is NOT on the list -> No", NEW.decideAnswer("Afternoon shift", ["Yes", "No"], withShifts) === "No");
    check("Evening is on the list -> Yes", NEW.decideAnswer("Evening:", ["Yes", "No"], withShifts) === "Yes");
    check("no availableShifts set -> defaults Yes (unchanged pre-E default)",
      NEW.decideAnswer("Night shift availability", ["Yes", "No"], PROFILE) === "Yes");

    log("\n=== Weekend / holiday now have their own explicit fields ===");
    check("weekendAvailability=no is honoured", NEW.decideAnswer("Weekend availability", ["Yes", "No"], { ...PROFILE, weekendAvailability: "no" }) === "No");
    check("holidayAvailability=no is honoured", NEW.decideAnswer("Are you available on holidays?", ["Yes", "No"], { ...PROFILE, holidayAvailability: "no" }) === "No");
    check("unset weekend still defaults Yes (unchanged pre-E default)", NEW.decideAnswer("Weekend shifts?", ["Yes", "No"], PROFILE) === "Yes");
    check("unset holiday still defaults Yes (unchanged pre-E default)", NEW.decideAnswer("Holiday work required", ["Yes", "No"], PROFILE) === "Yes");

    // ------------------------------------------------------- integration ----
    log("\n=== Yes reveals a field: select Yes -> wait -> rescan -> fill the reveal ===");
    const FORM = `<!doctype html><html><body>
      <form id="f">
        <div id="q1"><span>Do you speak another language?</span>
          <label><input type="radio" name="lang_yn" value="yes" id="ly">Yes</label>
          <label><input type="radio" name="lang_yn" value="no" id="ln">No</label>
        </div>
        <div id="reveal" style="display:none">
          <div><span>Languages</span>
            <select multiple id="langSel"><option>English</option><option>Spanish</option><option>Mandarin</option></select></div>
          <div><span>Years of Experience with this language</span>
            <input type="text" required aria-label="Years of Experience with this language" placeholder="e.g. 5"></div>
        </div>
      </form>
      <script>
        document.getElementById('ly').addEventListener('change', () => { document.getElementById('reveal').style.display='block'; });
        document.getElementById('ln').addEventListener('change', () => { document.getElementById('reveal').style.display='none'; });
      <\/script></body></html>`;
    const pg = await browser.newPage();
    await pg.setContent(FORM);
    const profile = { ...PROFILE, languages: "English, Spanish" };
    NEW.__setAnswerCtx({ resumeText: "", profile });
    const lines = [];
    await NEW.fillFormWithRescan(pg, profile.name, profile, m => lines.push(String(m)));
    const got = await pg.evaluate(() => ({
      picked: document.getElementById('ly').checked,
      revealVisible: document.getElementById('reveal').style.display !== 'none',
      langs: [...document.getElementById('langSel').selectedOptions].map(o => o.textContent.trim())
    }));
    await pg.close().catch(() => {});
    log("  " + JSON.stringify(got));
    check("the radio was answered Yes", got.picked);
    check("the reveal is visible", got.revealVisible);
    check("the revealed multi-select was filled from the SAME profile that answered Yes",
      got.langs.sort().join(",") === "English,Spanish", got.langs.join(","));

    // ------------------------------------------------------------- fixture --
    log("\n=== Add Another: clicks exactly enough times, from the résumé-derived count ===");
    const ADD_FORM = () => `<!doctype html><html><body>
      <div id="empWrap"><div class="job-section"><label>Company Name</label><input type="text"></div></div>
      <button id="addJobBtn" type="button">Add another job</button>
      <script>
        let n = 1;
        document.getElementById('addJobBtn').addEventListener('click', function(){
          if (n >= 6) return;
          const wrap = document.getElementById('empWrap');
          const div = document.createElement('div'); div.className='job-section';
          div.innerHTML = '<label>Company Name</label><input type="text">';
          wrap.appendChild(div);
          n++;
        });
      <\/script></body></html>`;

    const threeJobResume = "Acme Corp, 2020-2022\nBeta LLC, 2018-2020\nGamma Inc, 2015-2018";
    const pg2 = await browser.newPage();
    await pg2.setContent(ADD_FORM());
    await NEW.installControlWatcher(pg2);   // fillFormWithRescan always does this before handleAddAnotherSections
    NEW.__setAnswerCtx({ resumeText: threeJobResume, profile: {} });
    const state = {};
    const l2 = [];
    const added = await NEW.handleAddAnotherSections(pg2, m => l2.push(String(m)), state);
    const count1 = await pg2.evaluate(() => document.querySelectorAll('.job-section').length);
    check("added exactly 2 more sections (1 already existed, 3 total)", added === 2, String(added));
    check("exactly 3 sections now exist", count1 === 3, String(count1));
    check("state tracked employment at 3", state.employment === 3, JSON.stringify(state));

    log("\n=== Calling it again with the SAME state is a no-op (idempotent) ===");
    await NEW.installControlWatcher(pg2);
    const added2 = await NEW.handleAddAnotherSections(pg2, () => {}, state);
    const count2 = await pg2.evaluate(() => document.querySelectorAll('.job-section').length);
    check("no further clicks", added2 === 0, String(added2));
    check("still exactly 3 sections", count2 === 3, String(count2));
    await pg2.close().catch(() => {});

    log("\n=== A control that stops responding is not clicked forever ===");
    const DEAD_FORM = `<!doctype html><html><body>
      <div id="empWrap"><div class="job-section"><label>Company Name</label><input type="text"></div></div>
      <button id="addJobBtn" type="button">Add another job</button>
    </body></html>`;   // button intentionally does nothing when clicked
    const pg3 = await browser.newPage();
    await pg3.setContent(DEAD_FORM);
    await NEW.installControlWatcher(pg3);
    NEW.__setAnswerCtx({ resumeText: threeJobResume, profile: {} });
    const l3 = [];
    const t0 = Date.now();
    const added3 = await NEW.handleAddAnotherSections(pg3, m => l3.push(String(m)), {});
    const ms = Date.now() - t0;
    const count3 = await pg3.evaluate(() => document.querySelectorAll('.job-section').length);
    check("gave up instead of looping forever", ms < 15000, ms + "ms");
    check("did not fabricate a section", count3 === 1, String(count3));
    check("logged why it stopped", l3.some(l => /did not reveal a new section/i.test(l)),
      l3.find(l => /did not reveal/i.test(l)) || "not logged");
    await pg3.close().catch(() => {});

    log("\n=== Nothing to add -> the control is never clicked ===");
    const pg4 = await browser.newPage();
    await pg4.setContent(`<!doctype html><html><body>
      <div id="empWrap"><div class="job-section"><label>Company Name</label><input type="text"></div></div>
      <button id="addJobBtn" type="button" onclick="window.__clicked=(window.__clicked||0)+1">Add another job</button>
    </body></html>`);
    await NEW.installControlWatcher(pg4);
    NEW.__setAnswerCtx({ resumeText: "", profile: {} });   // no résumé -> 0 work history entries -> target clamps to 1
    await NEW.handleAddAnotherSections(pg4, () => {}, {});
    const clicks = await pg4.evaluate(() => window.__clicked || 0);
    const count4 = await pg4.evaluate(() => document.querySelectorAll('.job-section').length);
    check("the button was never clicked", clicks === 0, String(clicks));
    check("no unnecessary empty section was created", count4 === 1, String(count4));
    await pg4.close().catch(() => {});
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    log("\n[PHASE E REPEATING / ADD-ANOTHER PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
