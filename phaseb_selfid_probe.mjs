// Voluntary self-identification: gender, race/ethnicity, veteran status and
// disability.
//
// These are questions about PROTECTED CHARACTERISTICS. The engine must state
// only what the applicant's profile states, and decline otherwise - never
// declare one on their behalf.
//
// Both defects here were found by the 30-application verification run against
// real Indeed EEO pages:
//   "Yes, I have a disability, or have had one in the past"  <- SELECTED
//   "Hispanic or Latino"                                     <- SELECTED
// The first came from a hardcoded "Yes" in the disability rule; the second from
// that rule's "check one of the boxes" wording hijacking the race question and
// the picker then falling back to option 0.
import { chromium } from "playwright";
import http from "http";
import { __testables as NEW } from "./automation.js";
import { __testables as OLD } from "./phaseb_preselfid_engine.mjs";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const RESUME = "2011 - Present Warehouse Associate, Austin TX";
// The dashboard default: the applicant has not stated any of these.
const PROFILE = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes",
                  sponsorship: "no", veteran: "decline", disability: "decline" };

// Mirrors Indeed's EEO pages, including their exact "check one of the boxes"
// preamble - the wording that hijacked the race question.
const PAGE = `<!doctype html><html><body><form>
  <fieldset><legend>Gender - please check one of the boxes below</legend>
    <label><input type="radio" name="gender" value="m"> Male</label>
    <label><input type="radio" name="gender" value="f"> Female</label>
    <label><input type="radio" name="gender" value="nb"> Non-Binary</label>
    <label><input type="radio" name="gender" value="dec"> I do not wish to self-identify</label>
  </fieldset>

  <fieldset><legend>Race/Ethnicity - check one of the following</legend>
    <label><input type="radio" name="race" value="hl"> Hispanic or Latino</label>
    <label><input type="radio" name="race" value="nhl"> Not Hispanic or Latino</label>
    <label><input type="radio" name="race" value="dec"> I do not wish to self-identify</label>
  </fieldset>

  <fieldset><legend>Veteran status - check one of the boxes below</legend>
    <label><input type="radio" name="vet" value="y"> I identify as a protected veteran</label>
    <label><input type="radio" name="vet" value="n"> I am not a protected veteran</label>
    <label><input type="radio" name="vet" value="dec"> I do not wish to self-identify</label>
  </fieldset>

  <fieldset><legend>Voluntary Self-Identification of Disability</legend>
    <label><input type="radio" name="dis" value="y"> Yes, I have a disability, or have had one in the past</label>
    <label><input type="radio" name="dis" value="n"> No, I do not have a disability</label>
    <label><input type="radio" name="dis" value="dec"> I do not wish to answer</label>
  </fieldset>

  <!-- No decline option at all: must be left blank, not guessed. -->
  <fieldset><legend>Race - check one of the boxes below</legend>
    <label><input type="radio" name="race2" value="a"> Asian</label>
    <label><input type="radio" name="race2" value="b"> Black or African American</label>
    <label><input type="radio" name="race2" value="w"> White</label>
  </fieldset>
</form></body></html>`;

const SNAP = `(() => {
  const g = n => { const r = [...document.querySelectorAll('input[name='+n+']')].find(x=>x.checked);
                   return r ? (r.closest('label')||{}).innerText.trim() : null; };
  return { gender:g('gender'), race:g('race'), vet:g('vet'), dis:g('dis'), race2:g('race2') };
})()`;

let PAGEHTML = PAGE;
async function run(engine, profile) {
  const browser = await chromium.launch({ headless: true });
  const pg = await browser.newPage();
  await pg.goto("http://localhost:4205", { waitUntil: "domcontentloaded" });
  const lines = [];
  try {
    engine.__setAnswerCtx({ resumeText: RESUME, profile });
    await engine.fillFormWithRescan(pg, profile.name, profile, m => lines.push(String(m)));
    await engine.ensureRadiosAnswered(pg, profile, m => lines.push(String(m))).catch(() => {});
  } catch (e) { lines.push("THREW: " + e.message); }
  await pg.waitForTimeout(300);
  const out = await pg.evaluate(SNAP);
  await browser.close().catch(() => {});
  return { out, lines };
}

(async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGEHTML);
  }).listen(4205);
  try {
    log("=== Profile states none of these (dashboard default) ===");
    const before = await run(OLD, PROFILE);
    const after = await run(NEW, PROFILE);
    log("  BEFORE " + JSON.stringify(before.out));
    log("  AFTER  " + JSON.stringify(after.out));

    check("BEFORE declared a disability", /yes, i have a disability/i.test(before.out.dis || ""), before.out.dis);
    check("BEFORE declared an ethnicity", /^hispanic or latino/i.test(before.out.race || ""), before.out.race);

    check("AFTER declines the disability question", /do not wish|do not have/i.test(after.out.dis || ""), after.out.dis);
    check("AFTER never claims a disability", !/^yes, i have a disability/i.test(after.out.dis || ""), after.out.dis);
    check("AFTER declines gender", /do not wish/i.test(after.out.gender || ""), after.out.gender);
    check("AFTER declines race", /do not wish/i.test(after.out.race || ""), after.out.race);
    check("AFTER declines veteran status", /do not wish|not a protected/i.test(after.out.vet || ""), after.out.vet);
    check("AFTER leaves a race question with NO decline option blank",
          after.out.race2 === null, String(after.out.race2));
    check("and says so", after.lines.some(l => /leaving this voluntary question blank/i.test(l)),
          (after.lines.find(l => /leaving this voluntary question blank/i.test(l)) || "not reported").trim().slice(0, 80));

    log("\n=== Profile DOES state them - the applicant's own answer must be used ===");
    const stated = await run(NEW, { ...PROFILE, disability: "yes", veteran: "yes",
                                    gender: "Female", ethnicity: "Hispanic or Latino" });
    log("  " + JSON.stringify(stated.out));
    check("a stated disability is used", /yes, i have a disability/i.test(stated.out.dis || ""), stated.out.dis);
    check("a stated veteran status is used", /identify as a protected veteran/i.test(stated.out.vet || ""), stated.out.vet);
    check("a stated gender is used", /female/i.test(stated.out.gender || ""), stated.out.gender);
    check("a stated ethnicity is used", /hispanic or latino/i.test(stated.out.race || ""), stated.out.race);

    log("\n=== A 'No' answer must still be available ===");
    const noDis = await run(NEW, { ...PROFILE, disability: "no" });
    check("disability 'no' selects the No option", /no, i do not have a disability/i.test(noDis.out.dis || ""), noDis.out.dis);
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack); fails++;
  } finally {
    srv.close();
    log("\n[SELF-ID PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
