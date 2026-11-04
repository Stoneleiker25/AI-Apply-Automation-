// From a live Indeed run (2026-11-03), rebuilt as pages:
//  job 1: after the questions Indeed showed a "you may not meet the
//         requirements" screen whose main button is "Return to job search";
//         the sole-primary fallback pressed it and abandoned the application.
//  job 2: the apply-button search clicked the search page's "Easily apply"
//         FILTER button instead of Indeed's apply link.
//  all:   "at this company" - the employer name moved.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const browser = await chromium.launch();
const page = await browser.newPage();
const PRIMARY = 'style="background:#2557a7;color:#fff;padding:12px 24px;border:0;border-radius:8px"';
const PLAIN = 'style="background:#fff;color:#2557a7;padding:12px 24px;border:1px solid #2557a7;border-radius:8px"';
try {
  log("=== The requirements screen ===");
  const REQ = `<main><h1>Your answers suggest you may not meet some of the employer's requirements</h1>
    <button ${PRIMARY} id="ret">Return to job search</button> <button ${PLAIN} id="any">Apply anyway</button></main>`;
  await page.setContent(REQ);
  await page.evaluate(() => { window.__clicked = ""; document.querySelectorAll("button").forEach(b => b.addEventListener("click", () => { window.__clicked = b.id; })); });
  const got = await E.btn(page, ["Continue", "Next", "Save and continue", "Apply anyway", "Continue applying", "Continue anyway",
                                 "Continue to application", "Continue with application"], { fallbackPrimary: true });
  check('"Apply anyway" is pressed', got === "Apply anyway" && (await page.evaluate(() => window.__clicked)) === "any", got);

  await page.setContent(`<main><h1>Not a match?</h1><button ${PRIMARY} id="ret">Return to job search</button></main>`);
  await page.evaluate(() => { window.__clicked = ""; document.getElementById("ret").addEventListener("click", () => { window.__clicked = "ret"; }); });
  const none = await E.btn(page, ["Review your application", "Review", "Continue"], { fallbackPrimary: true });
  check('"Return to job search" is never pressed to move on (was: the sole-primary fallback)', !none && (await page.evaluate(() => window.__clicked)) === "", none);
  const asked = await E.btn(page, ["Return to job search"]);
  check("...but still pressed when a caller asks for it by name", asked === "Return to job search");

  log("\n=== Indeed's end pages ===");
  await page.setContent(`<main><h1>Your application has been submitted!</h1><p>You will get an email confirmation.</p><button>Return to job search</button></main>`);
  check("the confirmation page is recognised as submitted", (await E.endPageKind(page)) === "submitted");
  await page.setContent(`<main><p>Thank you for applying to Acme! Please answer a few questions.</p><label for="q">Years of SQL?</label><input id="q"></main>`);
  check('"Thank you for applying" on a question page is NOT a confirmation', (await E.endPageKind(page)) === "");
  await page.setContent(`<main><h1>This job is no longer accepting applications</h1><button>Return to job search</button></main>`);
  check("a closed posting is recognised", (await E.endPageKind(page)) === "closed");
  await page.setContent(`<main><h1>You've already applied to this job</h1><button>Return to job search</button></main>`);
  check("already applied still recognised", (await E.endPageKind(page)) === "already");

  log("\n=== The apply button on an Indeed job page ===");
  // A job page that also carries the search page's filter row, as the live
  // page did. The run opens it from an /rc/clk link.
  const JOB = `<main><div><button id="filter">Easily apply</button><button>Remote</button></div>
    <div data-testid="company-info-title-row">Data Analyst</div>
    <div data-testid="company-info-metadata">Vestwell<br>·<br>3.3<br>Austin, TX</div>
    <span>Easily apply</span>
    <a data-testid="viewjob-indeed-apply" href="https://smartapply.indeed.com/beta/indeedapply/applybyapplyablejobid?indeedApplyableJobId=x">Apply with Indeed</a>
    <p>Job description...</p></main>`;
  const DONE = `<main><h1>You've already applied to this job</h1><button>Return to job search</button></main>`;
  const opened = [];
  await page.route("https://www.indeed.com/**", r => { opened.push(r.request().url()); return r.fulfill({ status: 200, contentType: "text/html", body: "<html><body>" + JOB + "</body></html>" }); });
  await page.route("https://smartapply.indeed.com/**", r => r.fulfill({ status: 200, contentType: "text/html", body: "<html><body>" + DONE + "</body></html>" }));
  await page.evaluate(() => {});
  E.__setSpeed("fast");
  E.__setAnswerCtx({ resumeText: "Data analyst.", profile: { name: "Stone Leiker" } });
  const lines = [];
  const res = await E.apply(page, { title: "Data Analyst", url: "https://www.indeed.com/rc/clk?jk=fcef1e4bbd72f87a&bb=abc", source: "Indeed" },
                            { name: "Stone Leiker", role: "Analyst", profile: { name: "Stone Leiker", location: "Austin, TX" } }, m => lines.push(m));
  log("  " + lines.filter(l => /Clicked|at |Already|LEFT|x /.test(l)).join(" | "));
  check("the job opens on its own page (viewjob?jk=), not the /rc/clk search redirect", opened.some(u => /\/viewjob\?jk=fcef1e4bbd72f87a$/.test(u)), opened);
  check("the employer is read: Vestwell (was 'this company')", res.company === "Vestwell", res.company);
  check('Indeed\'s apply LINK is clicked, not the "Easily apply" filter', lines.some(l => /Clicked "Apply with Indeed"/.test(l)) && !lines.some(l => /Clicked "Easily apply"/.test(l)), lines.filter(l => /Clicked/.test(l)));
  check("...which reached the application (here: already applied, recorded as such)", res.status === "already_applied", res.status);
} finally {
  await browser.close();
}

log("\n[INDEED LIVE TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
