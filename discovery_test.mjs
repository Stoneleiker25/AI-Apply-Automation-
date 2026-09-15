// Job discovery must see EVERY posting in the list, not just the ones that
// happen to be rendered and happen to use the first card shape.
//
// The real failure: a search page showing 15+ jobs yielded 8. scrape()
// returned on the first selector that matched, and never scrolled, so cards
// using another shape - and everything below the fold - were invisible.
//
// Local fixture. No network.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const browser = await chromium.launch();
const page = await browser.newPage();

try {
  // Three different card shapes, as Indeed actually mixes them, plus 10 more
  // cards that only appear once the list is scrolled.
  const FIXTURE = `
    <div id="list">
      <li class="job_seen_beacon"><h2 class="jobTitle"><a href="https://www.indeed.com/viewjob?jk=a1">Financial Analyst II</a></h2><span>Easily apply</span></li>
      <div data-testid="slider_item"><a class="jcs-JobTitle" href="https://www.indeed.com/viewjob?jk=a2">Data Analyst</a><span>Apply on company site</span></div>
      <li class="job_seen_beacon"><a data-jk="a3" href="https://www.indeed.com/viewjob?jk=a3">Business Data Analyst</a><span>Easily apply</span></li>
      <article><div class="jobTitle"><a href="https://www.indeed.com/viewjob?jk=a4">Category Analyst</a></div><span>Apply on company site</span></article>
      <div data-testid="slider_item"><a class="jcs-JobTitle" href="https://www.indeed.com/viewjob?jk=a5">Credit Underwriter</a><span>Easily apply</span></div>
    </div>
    <script>
      // Ten more cards that only exist after the list is scrolled, the way a
      // lazy-loaded results page behaves.
      let loaded = false;
      window.addEventListener('scroll', () => {
        if (loaded || window.scrollY + window.innerHeight < document.body.scrollHeight - 50) return;
        loaded = true;
        const l = document.getElementById('list');
        for (let i = 6; i <= 15; i++) {
          const d = document.createElement('li');
          d.className = 'job_seen_beacon';
          d.style.height = '120px';
          d.innerHTML = '<h2 class="jobTitle"><a href="https://www.indeed.com/viewjob?jk=b' + i + '">Lazy Analyst ' + i + '</a></h2>' +
                        (i % 2 ? '<span>Easily apply</span>' : '<span>Apply on company site</span>');
          l.appendChild(d);
        }
      });
    </script>
    <div style="height:1400px"></div>`;

  log("=== Every card is found, whatever shape it uses ===");
  await page.setContent(FIXTURE);
  const jobs = await E.scrape(page);
  const titles = jobs.map(j => j.title);

  check("all 5 above-the-fold cards were found", [1,2,3,4,5].every(i => titles.some(t => /Analyst|Underwriter/.test(t))), titles.length + " total");
  for (const t of ["Financial Analyst II", "Data Analyst", "Business Data Analyst", "Category Analyst", "Credit Underwriter"])
    check('found "' + t + '"', titles.includes(t));

  log("\n=== The lazy-loaded cards below the fold are found too ===");
  check("scrolling revealed the other 10", jobs.length === 15, jobs.length);
  check("a card that only exists after scrolling is present", titles.includes("Lazy Analyst 12"), titles.filter(t => /Lazy/.test(t)).length + " lazy cards");

  log("\n=== The Easily apply badge is read off each card ===");
  const easy = jobs.filter(j => j.easyApply).map(j => j.title);
  check("badged postings were detected", easy.length > 0, easy.length);
  check('"Financial Analyst II" is marked Easily apply', jobs.find(j => j.title === "Financial Analyst II")?.easyApply === true);
  check('"Data Analyst" (company site) is NOT marked', jobs.find(j => j.title === "Data Analyst")?.easyApply === false);
  check('"Category Analyst" (company site) is NOT marked', jobs.find(j => j.title === "Category Analyst")?.easyApply === false);

  log("\n=== No duplicates, every url distinct ===");
  check("no duplicate urls", new Set(jobs.map(j => j.url)).size === jobs.length, jobs.length);

  log("\n=== An empty results page is handled, not crashed on ===");
  await page.setContent(`<div>We didn't find any results for this search.</div>`);
  const none = await E.scrape(page);
  check("returns an empty list", Array.isArray(none) && none.length === 0, none.length);
} finally {
  await browser.close();
}

log("\n[DISCOVERY TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
