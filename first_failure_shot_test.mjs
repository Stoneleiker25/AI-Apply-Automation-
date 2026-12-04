// The screenshot of a failed application shows the FORM at its first failure,
// not whatever page the robot ended on (Indeed's home page, live run 76).
import fs from "fs";
import path from "path";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b = await chromium.launch(); const p = await b.newPage();
const made = [];
try {
  E.__resetShots();
  await p.setContent("<h1>Add work experience</h1><p style='color:red'>Select a year to continue.</p>");
  E.noteFormPage(p);                                   // the engine does this when it starts filling a form
  E.logValidationFailure(() => {}, "Newmark", "Form fill", "Dropdown could not be set", "Year");
  await sleep(1500);
  const first = E.lastShot; if (first) made.push(first);
  check("first failure is photographed while the form is on screen", !!first && fs.existsSync(first), first && path.basename(first));

  E.logValidationFailure(() => {}, "Newmark", "Review", "Navigation did not advance", "");
  await sleep(800);
  check("a later failure keeps the FIRST picture", E.lastShot === first);

  // The robot then leaves the form; the result must still carry the form picture.
  await p.setContent("<h1>Indeed home</h1>");
  const r = { status: "stuck_in_form", url: "https://example.com/j" };
  await E.attachScreenshot(p, r, { name: "Shot Test" });
  check("the result carries the form picture, not the later page", first && r.screenshotPath === path.basename(first), r.screenshotPath);

  // No form noted (e.g. failed before any form): falls back to the page as left.
  E.__resetShots();
  const r2 = { status: "stuck_in_form", url: "https://example.com/k" };
  await E.attachScreenshot(p, r2, { name: "Shot Test" });
  if (r2.screenshotPath) made.push(path.join("screenshots", r2.screenshotPath));
  check("without a form failure, the page as left is used", !!r2.screenshotPath);
} finally {
  await b.close();
  for (const f of made) try { fs.unlinkSync(f); } catch {}
}
console.log("[FIRST FAILURE SHOT TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
