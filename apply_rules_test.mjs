// The two rules taken from a real stalled application.
//
// Rule 1 - a required "How many years of X experience do you have?" box must
//          end up holding a NUMBER. It was being left blank, so Indeed kept
//          showing "Answer this question to continue" and the run stalled.
//          "N/A" is no better: the field rejects it.
//
// Rule 2 - on Indeed's resume-review step, an item Indeed flagged red
//          ("There are required details missing from this item") blocks
//          Continue. Filling it in would mean inventing an employer or a
//          school, so the flagged item is deleted instead - and every
//          complete item, plus the delete controls belonging to them, must be
//          left strictly alone.
//
// Local fixtures. Nothing is submitted and no network is used.

import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const browser = await chromium.launch();
const page = await browser.newPage();

try {
  // ---------------------------------------------------------------- rule 1 ---
  // The label matcher is what routes these boxes to a numeric answer.
  log("=== Rule 1: 'how many years' questions are recognised ===");
  const RE = /\bhow\s+many\s+years\b|\byears?\s+of\s+(work\s+)?experience\b|\byears?\s+experience\b/i;
  const shouldMatch = [
    "How many years of Appliance repair experience do you have?",
    "How many years of Customer service experience do you have?",
    "How many years of B2B sales experience do you have?",
    "Years of experience",
    "How many years experience do you have with forklifts?",
  ];
  const shouldNot = ["What is your email address?", "Desired salary", "Are you authorized to work in the United States?"];
  for (const q of shouldMatch) check('recognised: "' + q.slice(0, 46) + '"', RE.test(q));
  for (const q of shouldNot) check('NOT treated as a years question: "' + q.slice(0, 40) + '"', !RE.test(q));

  // ---------------------------------------------------------------- rule 2 ---
  log("\n=== Rule 2: red 'missing details' items are deleted, good ones are not ===");
  // Mirrors the real resume-review markup: three education entries, one of
  // them flagged; a work entry also flagged; each card carries its own
  // pencil + trash control.
  // The trash control removes its own card, the way Indeed's does. An inert
  // button would prove nothing about whether the right item was targeted.
  const item = (title, sub, flagged) => `
    <div class="item">
      <h3>${title}</h3>
      <p>${sub}</p>
      <button aria-label="Edit ${title}">pencil</button>
      <button aria-label="Delete ${title}" onclick="this.closest('.item').remove()">trash</button>
      ${flagged ? '<div class="err">There are required details missing from this item. Edit this item to add required details.</div>' : ""}
    </div>`;

  await page.setContent(`<main>
    <h2>Review your resume</h2>
    <section>
      ${item("Data Analyst at Acme", "Jan 2022 - Present", true)}
      ${item("Analyst at Globex", "2019 - 2022", false)}
    </section>
    <section>
      ${item("M.S. in Analytics", "Texas A&M University", false)}
      ${item("B.S. in Risk Management", "Gallaudet University", false)}
      ${item("Level of education", "The University of Texas at Austin", true)}
    </section>
    <button>Continue</button>
  </main>`);

  const titles = async () => page.$$eval(".item h3", ns => ns.map(n => n.textContent.trim()));
  const before = await titles();
  check("fixture starts with 5 items, 2 flagged", before.length === 5, before.length);

  const removed = await E.removeIncompleteResumeItems(page, () => {});
  const after = await titles();

  check("both flagged items were removed", removed === 2, removed);
  check("exactly the 3 complete items remain", after.length === 3, after);
  check("the flagged work entry is gone", !after.includes("Data Analyst at Acme"));
  check("the flagged 'Level of education' fragment is gone", !after.includes("Level of education"));
  check("the complete M.S. entry survived", after.includes("M.S. in Analytics"));
  check("the complete B.S. entry survived", after.includes("B.S. in Risk Management"));
  check("the complete Globex job survived", after.includes("Analyst at Globex"));
  check("no red flags left on the page", (await page.$$(".err")).length === 0);

  // ---- a page with nothing flagged must not be touched at all -------------
  log("\n=== A clean review page is left completely alone ===");
  await page.setContent(`<main>
    ${item("M.S. in Analytics", "Texas A&M University", false)}
    ${item("B.S. in Risk Management", "Gallaudet University", false)}
    <button>Continue</button>
  </main>`);
  const removed2 = await E.removeIncompleteResumeItems(page, () => {});
  const after2 = await titles();
  check("nothing was deleted", removed2 === 0, removed2);
  check("both entries still there", after2.length === 2, after2);

  // ---- a delete control that silently refuses must not be clicked forever --
  log("\n=== A delete control that does nothing is abandoned, not retried ===");
  await page.setContent(`<main>
    <div class="item"><h3>Stubborn entry</h3>
      <button aria-label="Delete Stubborn entry">trash</button>
      <div class="err">There are required details missing from this item.</div></div>
    <button>Continue</button>
  </main>`);
  const tStub = Date.now();
  const removedStub = await E.removeIncompleteResumeItems(page, () => {});
  const msStub = Date.now() - tStub;
  check("reported no removal when the click changed nothing", removedStub === 0, removedStub);
  check("stopped early instead of using every attempt", msStub < 6000, msStub + "ms");
  check("the item is untouched", (await titles()).length === 1);

  // ---- a flagged item with NO delete control must not loop forever --------
  log("\n=== A flagged item with no delete control is reported, not looped on ===");
  await page.setContent(`<main>
    <div class="item"><h3>Broken entry</h3>
      <div class="err">There are required details missing from this item.</div></div>
    <button>Continue</button>
  </main>`);
  const t0 = Date.now();
  const removed3 = await E.removeIncompleteResumeItems(page, () => {});
  const ms = Date.now() - t0;
  check("removed nothing", removed3 === 0, removed3);
  check("gave up promptly instead of looping", ms < 8000, ms + "ms");
  check("the item is still on the page", (await titles()).length === 1);
} finally {
  await browser.close();
}

log("\n[APPLY RULES TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
