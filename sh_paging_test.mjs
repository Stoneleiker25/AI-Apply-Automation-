// SimplyHired search paging, with pages shaped like the live site (checked
// October 2026): page links carry a signed "cursor", and the old "&pn=2" just
// serves page 1 again - a live run reloaded page 1 five times for nothing.
// The engine now follows the page's own Next link, stops when a page adds
// nothing new, and DataAnnotation cards do not count towards the goal.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const card = (id, title, co, qa) => `<div data-testid="searchSerpJob"><h2 data-testid="searchSerpJobTitle"><a href="/job/${id}">${title}</a></h2>` +
  `<span data-testid="companyName">${co}</span>${qa ? '<span data-testid="searchSerpJobQuickApply">Quick Apply</span>' : ""}</div>`;
const next = c => `<nav><a data-testid="pageNumberBlockNext" aria-label="Next page" href="/search?q=analyst&l=austin&cursor=${c}">&gt;</a></nav>`;
const PAGE1 = card("a1", "Business Systems Analyst", "Blue Castle Agency", 1) + card("a2", "Software Engineer Analyst - AI Trainer", "DataAnnotation", 1) +
              card("a3", "Data Analyst", "Apple", 0) + next("PAGE2");
const PAGE2 = card("b1", "Pricing Analyst", "Kendra Scott", 1) + card("b2", "Programming Analyst - AI Trainer", "DataAnnotation", 1) + next("PAGE3");
const PAGE3 = card("c1", "Financial Analyst", "BRT Extrusions", 1);          // no Next link: last page

const run = async (pages, mx) => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const seenUrls = [];
  await page.route("https://www.simplyhired.com/**", route => {
    const u = route.request().url();
    seenUrls.push(u);
    const body = /cursor=PAGE3/.test(u) ? pages[2] : /cursor=PAGE2/.test(u) ? pages[1] : /\/search\?/.test(u) ? pages[0] : "<main>home</main>";
    return route.fulfill({ status: 200, contentType: "text/html", body: "<html><body><main>" + body + "</main></body></html>" });
  });
  const lines = [];
  const keep = j => !E.skipReason(j, {});
  try { return { jobs: await E.getSH(page, "analyst", "Austin, TX", mx, m => lines.push(m), keep), seenUrls, lines }; }
  finally { await browser.close(); }
};

log("=== Three real pages ===");
const r1 = await run([PAGE1, PAGE2, PAGE3], 20);
log("  " + r1.lines.filter(l => /SH p/.test(l)).join(" | "));
check("all three pages are read (was: page 1 five times)", r1.jobs.length === 6, r1.jobs.map(j => j.title));
check("page 2 and 3 come from the Next link's cursor, never &pn=", r1.seenUrls.some(u => /cursor=PAGE2/.test(u)) && r1.seenUrls.some(u => /cursor=PAGE3/.test(u)) && !r1.seenUrls.some(u => /[?&]pn=/.test(u)));
check("it stops when the last page has no Next link", r1.seenUrls.filter(u => /\/search\?/.test(u)).length === 3, r1.seenUrls.length);
check("DataAnnotation Quick Apply cards do not count towards the goal",
      /SH p1: \+3 \(3, 1 Quick Apply\)/.test(r1.lines.join("\n")), r1.lines.filter(l => /SH p1/.test(l)));

log("\n=== A Next link that serves the same page again ===");
const r2 = await run([PAGE1, PAGE1, PAGE1], 20);
check("stops after one page that adds nothing new", r2.seenUrls.filter(u => /\/search\?/.test(u)).length === 2, r2.seenUrls.length);
check("...with page 1's jobs only", r2.jobs.length === 3);

log("\n=== Enough Quick Apply jobs already ===");
const r3 = await run([PAGE1, PAGE2, PAGE3], 1);
check("stops paging once the goal is met", r3.seenUrls.filter(u => /\/search\?/.test(u)).length === 1, r3.seenUrls.length);

log("\n[SH PAGING TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
