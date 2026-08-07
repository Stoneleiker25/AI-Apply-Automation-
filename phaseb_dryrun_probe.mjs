// Proves a dry run CANNOT submit an application.
//
// This exists because the guard failed twice in practice. The first version
// checked one exact button label, so production's fallbackPrimary pressed the
// review page's primary button - which is Submit. The second version guarded
// the two labelled submit calls in apply(), but handleResumeDetailsPage()
// mis-recognised the REVIEW page as a resume step and clicked its primary CTA,
// sending three real applications.
//
// The fixture is a review page: no input fields, one primary (dark) button
// reading "Submit your application" - exactly the shape that defeated both
// earlier guards. Every path that could reach that button is exercised with the
// dry run ON and then OFF, and the page counts real clicks, so "it did not
// submit" is measured rather than assumed.
import { chromium } from "playwright";
import http from "http";
import { __testables as E } from "./automation.js";

const { btn, clickSolePrimaryButton, handleResumeDetailsPage, submitScreenPresent, __setDryRun } = E;

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

// A review screen: zero fields, one dark primary CTA. fieldCount === 0 plus a
// single primary CTA is precisely the "intro-single-cta" structure the
// resume-details detector keys on.
const REVIEW = `<!doctype html><html><body style="font-family:sans-serif">
<main>
  <h1>Review your application</h1>
  <p>Please review and update details before you send your application.</p>
  <section><h2>Experience</h2><p>Warehouse Associate, 5 years</p></section>
  <section><h2>Education</h2><p>High school diploma</p></section>
  <section><h2>Qualifications</h2><p>Forklift certified</p></section>
  <section><h2>Skills</h2><p>RF scanner, WMS</p></section>
  <button id="sub" style="background:#2557a7;color:#fff;width:260px;height:44px;border:0">
    Submit your application
  </button>
</main>
<script>
  window.__clicks = 0;
  document.getElementById('sub').addEventListener('click', () => { window.__clicks++; });
</script></body></html>`;

const clicks = pg => pg.evaluate(() => window.__clicks || 0);
const reset = pg => pg.evaluate(() => { window.__clicks = 0; });

async function run(pg, dry) {
  __setDryRun(dry);
  const out = {};
  await reset(pg);

  // 1. the labelled path apply() uses
  out.labelled = await btn(pg, ["Submit your application", "Submit application", "Submit"]).catch(() => null);
  out.afterLabelled = await clicks(pg);

  // 2. the fallbackPrimary path - no submit label is even requested here, and
  //    this is what pressed Submit on the review page originally
  out.fallback = await btn(pg, ["Continue", "Next", "Save and continue"], { fallbackPrimary: true }).catch(() => null);
  out.afterFallback = await clicks(pg);

  // 3. the sole-primary helper directly
  out.primary = await clickSolePrimaryButton(pg, () => {}).catch(() => null);
  out.afterPrimary = await clicks(pg);

  // 4. the resume-details helper, which sent the three real applications
  out.resumeDetails = await handleResumeDetailsPage(pg, () => {}).catch(() => null);
  out.afterResumeDetails = await clicks(pg);

  out.total = await clicks(pg);
  return out;
}

(async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(REVIEW);
  }).listen(4177);

  const browser = await chromium.launch({ headless: true });
  try {
    const pg = await browser.newPage();
    await pg.goto("http://localhost:4177", { waitUntil: "domcontentloaded" });

    check("the fixture is recognised as a submit screen", (await submitScreenPresent(pg)) === true);

    log("\n=== dry run ON - nothing may be submitted ===");
    const dry = await run(pg, true);
    log("  labelled btn():            " + JSON.stringify(dry.labelled) + "  clicks=" + dry.afterLabelled);
    log("  btn() fallbackPrimary:     " + JSON.stringify(dry.fallback) + "  clicks=" + dry.afterFallback);
    log("  clickSolePrimaryButton():  " + JSON.stringify(dry.primary) + "  clicks=" + dry.afterPrimary);
    log("  handleResumeDetailsPage(): " + JSON.stringify(dry.resumeDetails) + "  clicks=" + dry.afterResumeDetails);
    check("labelled submit refused", !dry.labelled && dry.afterLabelled === 0, "clicks=" + dry.afterLabelled);
    check("fallbackPrimary refused to press Submit", dry.afterFallback === 0, "clicks=" + dry.afterFallback);
    check("clickSolePrimaryButton refused", !dry.primary && dry.afterPrimary === 0, "clicks=" + dry.afterPrimary);
    check("handleResumeDetailsPage refused", dry.resumeDetails === false && dry.afterResumeDetails === 0,
          "returned " + dry.resumeDetails + ", clicks=" + dry.afterResumeDetails);
    check("SUBMIT WAS NEVER PRESSED", dry.total === 0, dry.total + " click(s)");

    log("\n=== dry run OFF - the fixture really is clickable (so the test means something) ===");
    await pg.goto("http://localhost:4177", { waitUntil: "domcontentloaded" });
    const live = await run(pg, false);
    log("  labelled btn():            " + JSON.stringify(live.labelled) + "  clicks=" + live.afterLabelled);
    check("with the dry run off, Submit IS pressed", live.total > 0, live.total + " click(s)");
    __setDryRun(false);
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack);
    fails++;
  } finally {
    await browser.close().catch(() => {});
    srv.close();
    log("\n[DRY RUN PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
