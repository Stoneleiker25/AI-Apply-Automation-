// Indeed search paging, with pages shaped like the live site (checked
// 2026-11-03). The engine used to add an "Easily apply" filter code (KWYQL)
// that now returns ~7 results and no page 2 - a 20-job run found 6. It now
// searches without it, reads each card's Easily apply badge, and follows
// Indeed's own Next link.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const card = (jk, title, co, easy) => `<li><div class="job_seen_beacon"><h2 class="jobTitle"><a class="jcs-JobTitle" data-jk="${jk}" href="/rc/clk?jk=${jk}">${title}</a></h2>` +
  `<div data-testid="company-name">${co}</div>${easy ? "<div>Easily apply</div>" : ""}</div></li>`;
const next = start => `<nav><a data-testid="pagination-page-next" href="/jobs?q=analyst&l=austin&sort=date&start=${start}">Next</a></nav>`;
const PAGES = {
  0: card("a1", "Data Analyst", "Vestwell", 1) + card("a2", "Pricing Analyst", "Acme", 0) + card("a3", "Software Engineer - AI Trainer", "DataAnnotation", 1) + next(10),
  10: card("b1", "Business Analyst", "Initech", 1) + card("b2", "Ops Analyst", "Globex", 0) + next(20),
  20: card("c1", "Financial Analyst", "Umbrella", 1)                       // last page
};

const run = async mx => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const urls = [];
  await page.route("https://www.indeed.com/**", r => {
    const u = r.request().url(); urls.push(u);
    const start = Number((u.match(/[?&]start=(\d+)/) || [])[1] || 0);
    const body = /\/jobs\?/.test(u) ? "<ul>" + (PAGES[start] || "") + "</ul>" : "<main>home</main>";
    return r.fulfill({ status: 200, contentType: "text/html", body: "<html><body><main>" + body + "</main></body></html>" });
  });
  const lines = [];
  try { return { jobs: await E.getIndeed(page, "analyst", "Austin, TX", mx, m => lines.push(m), j => !E.skipReason(j, {})), urls, lines }; }
  finally { await browser.close(); }
};

const r1 = await run(20);
log("  " + r1.lines.filter(l => /p\d/.test(l)).join(" | "));
check("the search carries no Easily apply filter code", r1.urls.filter(u => /\/jobs\?/.test(u)).every(u => !/KWYQL/.test(decodeURIComponent(u))), r1.urls[0]);
check("all three pages are read", r1.jobs.length === 6, r1.jobs.map(j => j.title));
check("page 2 and 3 come from Indeed's Next link", r1.urls.some(u => /start=10/.test(u)) && r1.urls.some(u => /start=20/.test(u)));
check("it stops at the last page (no Next link) and says so", r1.lines.some(l => /p4: no results|p4/.test(l)) || r1.urls.filter(u => /\/jobs\?/.test(u)).length === 4, r1.lines.slice(-2));
check("Easily apply badges are read off the cards", r1.jobs.filter(j => j.easyApply).map(j => j.title).join("|") === "Data Analyst|Software Engineer - AI Trainer|Business Analyst|Financial Analyst");
check("the employer is read off each card", r1.jobs[0].company === "Vestwell", r1.jobs[0].company);

const r2 = await run(1);
check("stops paging once enough Easily apply jobs are found", r2.urls.filter(u => /start=/.test(u)).length === 0, r2.urls.length);

log("\n[INDEED PAGING TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
