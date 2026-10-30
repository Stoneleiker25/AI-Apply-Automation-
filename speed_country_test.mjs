// Live-run fixes, October 2026 SimplyHired run for an Austin, TX client:
//  - "Country *" was answered "Belarus" (the rule matched /us\b/).
//  - A State list fell back to the first state on the list.
//  - "You've already applied to this job" left the engine waiting.
//  - Every page scrolled five or six times and slept three seconds per click.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const COUNTRIES = ["Select an option", "Afghanistan", "Albania", "Argentina", "Australia", "Belarus", "Belgium", "Brazil",
  "Canada", "Cyprus", "Mauritius", "Mexico", "Russia", "United Kingdom", "United States", "Uruguay", "Zimbabwe"];
const STATES = ["Select", "Alabama", "Alaska", "Arizona", "California", "Texas", "Utah"];
const AUSTIN = { name: "Stone Leiker", location: "Austin, TX", country: "", state: "" };
const sel = (id, label, opts, vals) => `<label for="${id}">${label}</label><select id="${id}" aria-required="true">` +
  opts.map((o, i) => `<option value="${vals ? vals[i] : (i ? o : "")}">${o}</option>`).join("") + `</select>`;

log("=== Choosing from a list (no browser) ===");
check("pickOptionIndex: Country -> United States, never Belarus", COUNTRIES[E.pickOptionIndex("Country *", COUNTRIES, AUSTIN)] === "United States",
      COUNTRIES[E.pickOptionIndex("Country *", COUNTRIES, AUSTIN)]);
check("pickOptionIndex: a Dashboard country wins", COUNTRIES[E.pickOptionIndex("Country", COUNTRIES, { ...AUSTIN, country: "Canada" })] === "Canada");
check("pickOptionIndex: State -> Texas from 'Austin, TX'", STATES[E.pickOptionIndex("State *", STATES, AUSTIN)] === "Texas");
check("pickOptionIndex: a Country list without the applicant's country is left alone",
      E.pickOptionIndex("Country", ["Select", "Belarus", "Cyprus", "Mauritius"], AUSTIN) === -1);
check("pickOptionIndex: 'authorized to work in the United States?' is not a State question",
      E.pickOptionIndex("Are you authorized to work in the United States?", ["Select", "No", "Yes"], AUSTIN) === 2);

const browser = await chromium.launch();
const page = await browser.newPage();
try {
  log("\n=== Native dropdowns on a page ===");
  await page.setContent(`<main>
    ${sel("co", "Country *", COUNTRIES)}
    ${sel("st", "State *", STATES)}
    ${sel("st2", "State/Province", ["Select", "AL", "AZ", "CA", "TX"], ["", "AL", "AZ", "CA", "TX"])}
    ${sel("au", "Are you legally authorized to work in the United States?", ["Select", "No", "Yes"])}
    ${sel("co2", "Country of residence", ["Select", "Belarus", "Cyprus", "Mauritius", "Uruguay"])}
    <button>Continue</button></main>`);
  E.__setAnswerCtx({ resumeText: "x", profile: AUSTIN });
  await E.fillForm(page, "Stone Leiker", AUSTIN, () => {});
  const shown = id => page.$eval("#" + id, s => s.options[s.selectedIndex].text);
  check("Country * -> United States (was Belarus)", (await shown("co")) === "United States", await shown("co"));
  check("State * -> Texas (was the first state)", (await shown("st")) === "Texas", await shown("st"));
  check("State/Province with codes -> TX", (await shown("st2")) === "TX", await shown("st2"));
  check("work authorization in the United States -> Yes (no longer hijacked by the State rule)", (await shown("au")) === "Yes", await shown("au"));
  check("a country list without the United States is left unset, not guessed", (await shown("co2")) === "Select", await shown("co2"));

  log("\n=== Already applied ===");
  await page.setContent(`<main><h1>You've already applied to this job</h1><button>Return to job search</button></main>`);
  check("SmartApply's already-applied page is recognised", await E.alreadyAppliedPage(page));
  await page.setContent(`<main><h1>You’ve already applied to this job</h1></main>`);
  check("...with a curly apostrophe too", await E.alreadyAppliedPage(page));
  await page.setContent(`<main><h1>Answer these questions from the employer</h1><p>Have you applied to our company before?</p><input></main>`);
  check("an ordinary question page is not mistaken for it", !(await E.alreadyAppliedPage(page)));

  log("\n=== Scrolling ===");
  // The first mouse event in a newly launched browser costs ~2s once (input
  // pipeline start-up); a real run has long since clicked things by then.
  await page.mouse.move(5, 5); await page.mouse.wheel(0, 1);
  await page.setContent(`<main><div style="height:5000px">tall form</div><button>Continue</button></main>`);
  let wheels = 0;
  // Count the engine's wheel motions themselves (one motion can arrive as
  // more than one browser event).
  const realWheel = page.mouse.wheel.bind(page.mouse);
  page.mouse.wheel = (x, y) => { wheels++; return realWheel(x, y); };
  let t0 = Date.now(); await E.scrollAll(page); const first = Date.now() - t0;
  const atBottom = await page.evaluate(() => Math.abs(document.scrollingElement.scrollHeight - (scrollY + innerHeight)) < 5);
  check("one call reaches the bottom", atBottom);
  check("with a single wheel motion (was 3 to 5 jittery passes)", wheels <= 1, wheels);
  check("in well under a second", first < 800, first + "ms");
  t0 = Date.now(); wheels = 0; await E.scrollAll(page); const second = Date.now() - t0;
  check("already at the bottom -> no scrolling at all", wheels === 0 && second < 150, { wheels, ms: second });

  log("\n=== Waiting after Continue ===");
  await page.setContent(`<main><p id="q">Question page 1</p><button id="c">Continue</button></main>`);
  await page.evaluate(() => document.getElementById("c").onclick = () => setTimeout(() => { document.getElementById("q").textContent = "Question page 2"; }, 300));
  let sig = await E.pageSignature(page);
  await page.click("#c");
  t0 = Date.now(); const moved = await E.waitForAdvance(page, sig, 3000); const took = Date.now() - t0;
  // Never sooner than 1.5s after a click (Indeed re-renders and checks a
  // CAPTCHA in that window), but no flat 3s either.
  check("the next page is noticed, after giving it at least 1.5s", moved && took >= 1400 && took < 2800, took + "ms (was a flat 3000ms)");
  sig = await E.pageSignature(page);
  t0 = Date.now(); const stayed = await E.waitForAdvance(page, sig, 1000);
  check("a page that does not move is reported as not advanced", stayed === false && Date.now() - t0 >= 900);
} finally {
  await browser.close();
}

log("\n[SPEED + COUNTRY TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
