// Phase C regression guards.
//
// The fixture probe proves the eight families work. This one locks in the
// invariants that would quietly rot: never choose by position, verify before
// moving on, leave alone what the profile has no view of, and do not disturb a
// control that is already answered.
import { chromium } from "playwright";
import { __testables as NEW } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const PROFILE = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no" };

// A widget that OPENS and shows options but silently refuses to commit - the
// shape that makes an engine report success from a click it never landed.
const REFUSES = `<div><span>Country</span>
  <div class="react-select__control" id="c" tabindex="0"><span class="ph">Select...</span>
    <input class="react-select__input"></div></div>
  <div id="m" class="react-select__menu-list" style="display:none;border:1px solid #ccc;width:260px"></div>
  <script>
    const c=document.getElementById('c'), m=document.getElementById('m');
    c.addEventListener('click',()=>{ m.style.display='block';
      m.innerHTML=['Canada','United States','Mexico']
        .map(x=>'<div role="option" class="react-select__option" style="padding:4px">'+x+'</div>').join('');
      // deliberately no selection handler: clicking does nothing
    });
  <\/script>`;

// Already answered: the engine must not reopen or change it.
const ANSWERED = `<div><span>Country</span>
  <div class="react-select__control" id="c" data-value="Canada">
    <span class="react-select__single-value">Canada</span></div></div>`;

// A control the profile has no opinion about.
const UNKNOWN = `<div><span>Favourite colour</span>
  <div class="react-select__control" id="c" tabindex="0"><span class="ph">Select...</span>
    <input class="react-select__input"></div></div>
  <div id="m" class="react-select__menu-list" style="display:none"></div>
  <script>
    const c=document.getElementById('c'), m=document.getElementById('m');
    c.addEventListener('click',()=>{ m.style.display='block';
      m.innerHTML=['Red','Green','Blue'].map(x=>'<div role="option" class="react-select__option">'+x+'</div>').join(''); });
  <\/script>`;

async function run(browser, html) {
  const pg = await browser.newPage();
  await pg.setContent("<body style='font-family:sans-serif'>" + html + "</body>");
  NEW.__setAnswerCtx({ resumeText: "High school 2011", profile: PROFILE });
  const lines = [];
  const handled = await NEW.fillComboboxes(pg, PROFILE, m => lines.push(String(m)));
  const state = await pg.evaluate(() => {
    const c = document.getElementById("c");
    return { text: (c.innerText || "").replace(/\s+/g, " ").trim(),
             value: c.getAttribute("data-value") || null,
             opened: (document.getElementById("m") || {}).style ? document.getElementById("m").style.display : "n/a" };
  });
  await pg.close().catch(() => {});
  return { handled, state, lines };
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    log("=== A widget that shows options but never commits ===");
    const r1 = await run(browser, REFUSES);
    log("  control shows: " + JSON.stringify(r1.state.text));
    check("not counted as handled", r1.handled === 0, String(r1.handled));
    check("reported as a failure, not a success",
          r1.lines.some(l => /would not accept a value/i.test(l)),
          (r1.lines.find(l => /would not accept/i.test(l)) || "not reported").trim().slice(0, 70));
    check("the control still shows its placeholder", /select/i.test(r1.state.text), r1.state.text);

    log("\n=== A control that is already answered ===");
    const r2 = await run(browser, ANSWERED);
    check("left untouched", r2.state.text === "Canada", r2.state.text);
    check("not counted as handled", r2.handled === 0, String(r2.handled));

    log("\n=== A control the profile has no view of ===");
    const r3 = await run(browser, UNKNOWN);
    check("nothing was selected", /select/i.test(r3.state.text), r3.state.text);
    check("not counted as handled", r3.handled === 0, String(r3.handled));
    check("no failure logged - declining is not an error",
          !r3.lines.some(l => /would not accept a value/i.test(l)));

    log("\n=== Never by position (unit) ===");
    const want = NEW.desiredDropdownValue("Country", PROFILE);
    check("an all-wrong list yields -1, not 0",
          NEW.pickDropdownOption(["Canada", "Mexico", "Brazil"], want) === -1);
    check("a single wrong option yields -1", NEW.pickDropdownOption(["Canada"], want) === -1);
    check("an empty list yields -1", NEW.pickDropdownOption([], want) === -1);
    check("position is irrelevant: last item still wins",
          NEW.pickDropdownOption(["Canada", "Mexico", "United States"], want) === 2);
    check("position is irrelevant: first item wins when correct",
          NEW.pickDropdownOption(["United States", "Canada"], want) === 0);

    log("\n=== Text normalisation ===");
    check("collapses whitespace", NEW.normalizeOptionText("  United   States \n") === "united states");
    check("curly apostrophes normalised", NEW.normalizeOptionText("Cote d’Ivoire").includes("'"));
    check("matches despite padding", NEW.scoreDropdownOption("  United States  ", want) >= 100);

    log("\n=== A combined location box is not a state box ===");
    // Found on a live form: the label "City, state" matched the state rule, the
    // engine searched "Texas", and selected "Texas City, TX" - the right state,
    // the wrong city.
    const locWant = NEW.desiredDropdownValue("City, state", PROFILE);
    check("resolves to the profile location", locWant && locWant.query === "Austin, TX", locWant && locWant.query);
    check("Austin, TX matches exactly", NEW.scoreDropdownOption("Austin, TX", locWant) >= 100);
    check("Texas City, TX does NOT match", NEW.scoreDropdownOption("Texas City, TX", locWant) < 0);
    check("picks Austin over other Texas cities",
          ["Texas City, TX", "Austin, TX", "Dallas, TX"][NEW.pickDropdownOption(["Texas City, TX", "Austin, TX", "Dallas, TX"], locWant)] === "Austin, TX");
    check("a plain State box still wants the state",
          NEW.desiredDropdownValue("State", PROFILE).query === "Texas");

    log("\n=== Profile drives the value, not the list ===");
    const uk = NEW.desiredDropdownValue("Country", { ...PROFILE, country: "United Kingdom" });
    check("an explicit profile country is used", uk.query === "United Kingdom", uk.query);
    check("and the US no longer matches", NEW.scoreDropdownOption("United States", uk) < 0);
    const ca = NEW.desiredDropdownValue("State", { ...PROFILE, location: "Sacramento, CA" });
    check("state follows the profile location", ca.query === "California", ca.query);
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    await browser.close().catch(() => {});
    log("\n[PHASE C REGRESSION] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
