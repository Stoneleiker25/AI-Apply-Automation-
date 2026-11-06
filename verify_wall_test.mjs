// Indeed's "Additional Verification Required" page (live 2026-11-06): every job
// page opened on it and good Easily apply postings were recorded as "company
// site" - dead ends. The engine now waits for a person to complete it, then
// carries on with the same job; if nobody does, it stops without marking the
// job. It never tries to get past the check itself.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const WALL = `<main><h1>Additional Verification Required</h1><p>Your Ray ID for this request is 8f...</p></main>`;
const JOB = `<main><div data-testid="company-info-metadata">Vestwell<br>Austin, TX</div>
  <a data-testid="viewjob-indeed-apply" href="https://smartapply.indeed.com/beta/indeedapply/applybyapplyablejobid?x=1">Apply with Indeed</a></main>`;
const DONE = `<main><h1>You've already applied to this job</h1><button>Return to job search</button></main>`;
const CL = { name: "Stone Leiker", role: "Analyst", profile: { name: "Stone Leiker", location: "Austin, TX" } };
const JOBREC = { title: "Data Analyst", url: "https://www.indeed.com/rc/clk?jk=fcef1e4bbd72f87a", source: "Indeed" };

const go = async (solvedAfterMs) => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  // The wall turns into the job page when "the person" finishes the check.
  const wallThenJob = WALL + (solvedAfterMs != null ? `<script>setTimeout(() => { document.body.innerHTML = ${JSON.stringify(JOB)}; document.title = "Data Analyst"; }, ${solvedAfterMs});</script>` : "");
  await page.route("https://www.indeed.com/**", r => r.fulfill({ status: 200, contentType: "text/html", body: "<html><head><title>Just a moment...</title></head><body>" + wallThenJob + "</body></html>" }));
  await page.route("https://smartapply.indeed.com/**", r => r.fulfill({ status: 200, contentType: "text/html", body: "<html><body>" + DONE + "</body></html>" }));
  const lines = [];
  try { return { r: await E.apply(page, JOBREC, CL, m => lines.push(m)), lines }; }
  finally { await browser.close(); }
};

E.__setSpeed("fast");
E.__setAnswerCtx({ resumeText: "x", profile: CL.profile });

log("=== The person completes the check ===");
E.__setVerifyWait(15000);
const a = await go(2500);
log("  " + a.lines.filter(l => /Verification|verification|Company site|at |Clicked|Already/.test(l)).join(" | "));
check("the wall is recognised and the engine waits", a.lines.some(l => /Additional Verification Required.*waiting/.test(l)));
check("never recorded as a company-site posting", a.r.status !== "not_easy_apply", a.r.status);
check("after the check, the same job carries on to the application", a.lines.some(l => /Verification done/.test(l)) && a.lines.some(l => /Clicked "Apply with Indeed"/.test(l)));

log("\n=== Nobody completes it ===");
E.__setVerifyWait(3000);
const b = await go(null);
check("the job ends as verification_required (not a dead end)", b.r.status === "verification_required", b.r.status);
check("the log says the run stops so nothing is marked wrongly", b.lines.some(l => /stopping the run/.test(l)));

log("\n[VERIFICATION WALL TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
