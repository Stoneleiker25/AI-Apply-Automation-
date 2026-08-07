// Application-surface resolution tests.
//
// Part 1 is a table test of the URL rules, using the REAL urls observed during
// the Phase B verification - including the Google Tag Manager service-worker
// iframe that carries "smartapply" in its query string and defeated substring
// matching.
//
// Part 2 drives a local page that reproduces the live failure mode: the apply
// flow starts in a preload iframe, an analytics iframe sits alongside it, and
// the real form appears in a NEW TAB two seconds later. That is exactly what
// killed 25 of 30 applications.
//
// Local pages only. No live site, nothing submitted.
import { chromium } from "playwright";
import http from "http";
import { __testables as E } from "./automation.js";

const { isApplyUrl, isBrowsingUrl, isApplicationSurface, hasApplicationControls, resolveApplySurface } = E;

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

// ------------------------------------------------- part 1: url rule table ----
const APPLY_URLS = [
  "https://smartapply.indeed.com/beta/indeedapply/form/contact-info-module",
  "https://smartapply.indeed.com/beta/indeedapply/form/questions-module/questions/1",
  "https://smartapply.indeed.com/beta/indeedapply/form/demographic-questions-module/demographic-questions",
  "https://smartapply.indeed.com/beta/indeedapply/form/review-module",
  "https://www.indeed.com/indeedapply/form/contact-info"
];

const NOT_APPLY_URLS = [
  // The one that actually bit: analytics host, apply url in the QUERY STRING.
  "https://sgtm.indeed.com/_/service_worker/6830/sw_iframe.html?origin=https%3A%2F%2Fsmartapply.indeed.com&1p=1",
  "https://www.googletagmanager.com/gtm.js?id=GTM-XXXX",
  "https://www.google-analytics.com/analytics.js",
  "https://googleads.g.doubleclick.net/pagead/ads?client=x",
  "https://www.googlesyndication.com/safeframe/1-0-40/html/container.html",
  // Indeed's own loading interstitials - real apply urls, nothing to drive.
  "https://smartapply.indeed.com/beta/indeedapply/preloadresumeapply",
  "https://smartapply.indeed.com/beta/indeedapply/a",
  // Browsing surfaces.
  "https://www.indeed.com/",
  "https://www.indeed.com/jobs?q=warehouse&l=Austin",
  "https://www.indeed.com/viewjob?jk=abc123",
  "https://www.simplyhired.com/search?q=&l=Austin%2C+TX",
  "https://www.simplyhired.com/job/oOi-bW4RraUgvTL7",
  "https://www.indeed.com/cmp/Some-Company",
  "https://www.indeed.com/salaries/warehouse-salaries",
  // Another site entirely.
  "https://boards.greenhouse.io/x/jobs/1"
];

const BROWSING_URLS = [
  "https://www.indeed.com/",
  "https://www.indeed.com/jobs?q=warehouse",
  "https://www.simplyhired.com/search?q=&l=Austin",
  "https://www.indeed.com/salaries/x",
  "https://www.indeed.com/cmp/Y"
];

// -------------------------------------------- part 2: live surface fixture ---
// Job page with an analytics iframe AND a preload iframe; two seconds later the
// real application opens in a new tab, exactly as Indeed does.
const JOB_PAGE = `<!doctype html><html><body>
  <h1>Warehouse Associate</h1>
  <button id="apply">Apply with Indeed</button>
  <iframe id="an" src="/sgtm/sw_iframe.html?origin=https%3A%2F%2Fsmartapply.indeed.com" width="300" height="80"></iframe>
  <iframe id="pre" src="/beta/indeedapply/preloadresumeapply" width="600" height="200"></iframe>
<script>
  document.getElementById('apply').addEventListener('click', () => {
    setTimeout(() => { window.open('/beta/indeedapply/form/contact-info-module', '_blank'); }, 2000);
  });
</script></body></html>`;

// The analytics frame deliberately carries buttons and a field, to prove the
// engine rejects it on host/path and not merely because it looks empty.
const ANALYTICS = `<!doctype html><html><body>
  <input type="text" aria-label="tracking id">
  <button>Continue</button>
</body></html>`;

const PRELOAD = `<!doctype html><html><body><div>Loading…</div></body></html>`;

const FORM = `<!doctype html><html><body>
  <h1>Contact information</h1>
  <label>First name <input type="text" aria-label="First name"></label>
  <button>Continue</button>
</body></html>`;

const routes = {
  "/job": JOB_PAGE,
  "/sgtm/sw_iframe.html": ANALYTICS,
  "/beta/indeedapply/preloadresumeapply": PRELOAD,
  "/beta/indeedapply/form/contact-info-module": FORM
};

(async () => {
  log("=== 1. URL rules ===");
  for (const u of APPLY_URLS) check("apply surface: " + u.slice(8, 74), isApplyUrl(u) === true);
  for (const u of NOT_APPLY_URLS) check("rejected:      " + u.slice(8, 74), isApplyUrl(u) === false);
  for (const u of BROWSING_URLS) check("browsing:      " + u.slice(8, 60), isBrowsingUrl(u) === true);
  check("an application url is not browsing", isBrowsingUrl(APPLY_URLS[0]) === false);

  log("\n=== 2. Live surface handoff (preload iframe -> new tab) ===");
  const srv = http.createServer((q, res) => {
    const p = (q.url || "/").split("?")[0];
    const body = routes[p];
    res.writeHead(body ? 200 : 404, { "Content-Type": "text/html" });
    res.end(body || "not found");
  }).listen(4155);

  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext();
    // Serve the fixture on hostnames the rules actually care about.
    await ctx.route("**://smartapply.indeed.com/**", r => {
      const p = new URL(r.request().url()).pathname;
      const body = routes[p];
      return body ? r.fulfill({ status: 200, contentType: "text/html", body })
                  : r.fulfill({ status: 404, body: "x" });
    });
    await ctx.route("**://sgtm.indeed.com/**", r =>
      r.fulfill({ status: 200, contentType: "text/html", body: ANALYTICS }));
    await ctx.route("**://www.indeed.com/**", r => {
      const p = new URL(r.request().url()).pathname;
      if (p === "/viewjob") return r.fulfill({ status: 200, contentType: "text/html", body: JOB_PAGE
        .replace('/sgtm/sw_iframe.html?origin=https%3A%2F%2Fsmartapply.indeed.com', 'https://sgtm.indeed.com/_/service_worker/6830/sw_iframe.html?origin=https%3A%2F%2Fsmartapply.indeed.com')
        .replace('/beta/indeedapply/preloadresumeapply', 'https://smartapply.indeed.com/beta/indeedapply/preloadresumeapply')
        .replace("'/beta/indeedapply/form/contact-info-module'", "'https://smartapply.indeed.com/beta/indeedapply/form/contact-info-module'") });
      return r.fulfill({ status: 200, contentType: "text/html", body: "<html><body>indeed</body></html>" });
    });

    const mp = await ctx.newPage();
    await mp.goto("https://www.indeed.com/viewjob?jk=test", { waitUntil: "domcontentloaded" });
    await mp.waitForTimeout(800);

    // The analytics frame must never qualify, even though it renders a field
    // and a Continue button.
    const anFrame = mp.frames().find(f => /sgtm\.indeed\.com/.test(f.url()));
    check("analytics iframe is present in the fixture", !!anFrame, anFrame ? "yes" : "MISSING");
    if (anFrame) {
      check("analytics iframe renders controls (so only the url rules can reject it)",
            (await hasApplicationControls(anFrame)) === true);
      check("analytics iframe is NOT an application surface",
            (await isApplicationSurface(anFrame)) === false);
    }

    const preFrame = mp.frames().find(f => /preloadresumeapply/.test(f.url()));
    check("preload iframe is present", !!preFrame);
    if (preFrame) check("preload iframe is NOT an application surface",
                        (await isApplicationSurface(preFrame)) === false);

    // Click Apply. For 2s there is NO real surface - only preload + analytics.
    await mp.click("#apply");

    // This is the exact moment the old code bound its surface and never looked
    // again. Resolution must WAIT and then land on the tab.
    const t0 = Date.now();
    const r1 = await resolveApplySurface(mp, null, mp, 8000);
    const took = Date.now() - t0;

    check("resolution waited for the handoff rather than failing fast", r1.ok === true, took + "ms");
    check("resolution switched surfaces", r1.changed === true, r1.kind || "(no change)");
    check("it picked the new TAB", r1.kind === "apply tab", r1.kind);
    if (r1.wt) {
      const u = r1.wt.url();
      check("the chosen surface is the real form", /form\/contact-info-module/.test(u), u.slice(0, 70));
      check("the chosen surface is not the analytics frame", !/sgtm/.test(u));
      check("the chosen surface is not the preload frame", !/preload/.test(u));
    }

    // Already correct -> must not thrash.
    const r2 = await resolveApplySurface(mp, r1.at, r1.wt, 2000);
    check("a settled application is left alone", r2.ok === true && r2.changed === false);

    // Stale binding: hold the dead preload frame and re-resolve.
    const r3 = await resolveApplySurface(mp, null, preFrame, 5000);
    check("a stale preload binding is replaced, not kept", r3.ok === true && r3.changed === true, r3.kind);

    log("\n=== 3. Leaving the application flow ===");
    // A SEPARATE context: resolution searches the whole browser context by
    // design (one context per job in production), so reusing the context above
    // would let it find that job's apply tab and pass for the wrong reason.
    const ctx2 = await browser.newContext();
    await ctx2.route("**://www.simplyhired.com/**", r =>
      r.fulfill({ status: 200, contentType: "text/html",
                  body: '<html><body><h1>Jobs</h1><input aria-label="search"><button>Search Jobs</button></body></html>' }));
    const browse = await ctx2.newPage();
    await browse.goto("https://www.simplyhired.com/search?q=&l=Austin", { waitUntil: "domcontentloaded" }).catch(() => {});
    const r4 = await resolveApplySurface(browse, null, browse, 1500);
    check("a job-board search page yields no application surface", r4.ok === false, r4.reason);
    check("and it is reported as NOT_APPLICATION_PAGE", r4.reason === "NOT_APPLICATION_PAGE", r4.reason);
  } catch (e) {
    log("FATAL: " + e.message + "\n" + e.stack);
    fails++;
  } finally {
    await browser.close().catch(() => {});
    srv.close();
    log("\n[SURFACE PROBE] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
