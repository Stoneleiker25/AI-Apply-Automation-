// A live Indeed page (Public Health Analyst) had three essay boxes limited to
// 199 characters; the answers were 417, 346 and 380, so the form would not
// continue and the job was saved for manual completion. Answers now fit the
// box, and "Please select from: Beginner, Intermediate, Advanced, or Expert"
// gets one of those words.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const long = "I have experience working with large-scale datasets in Excel and SQL at Harris County. I built monthly reports for Human Resources and Risk Management. I also cleaned data at Whole Foods so reports were accurate. I enjoy this kind of work and learn quickly.";
const f = E.fitText(long, 199);
check("trimmed to <= 199", f.length <= 199, f.length);
check("ends on a full sentence", /\.$/.test(f), f);
check("short text untouched", E.fitText("Yes.", 199) === "Yes.");
check("no limit -> untouched", E.fitText(long, 0) === long);
check("one long sentence -> cut at a word, <= limit", E.fitText("a".repeat(5) + " word".repeat(80), 100).length <= 100);

check('"(199 characters max)" read', E.statedCharLimit("Describe your SQL work (199 characters max)") === 199);
check('"in under 250 characters" read', E.statedCharLimit("Explain in under 250 characters") === 250);
check("no limit stated -> 0", E.statedCharLimit("Describe your SQL work") === 0);

const q = "What is your level of proficiency with statistical analysis software, such as SAS, SQL, R, Python? Please select from: Beginner, Intermediate, Advanced, or Expert";
check("select-from list parsed", JSON.stringify(E.selectFromOptions(q)) === JSON.stringify(["Beginner", "Intermediate", "Advanced", "Expert"]), E.selectFromOptions(q));
check("plain question -> no list", E.selectFromOptions("Describe your experience with SAS, SQL, R, or Python.") === null);
check("yes/no style select", JSON.stringify(E.selectFromOptions("Please choose one: Yes or No")) === '["Yes","No"]', E.selectFromOptions("Please choose one: Yes or No"));

const browser = await chromium.launch();
const page = await browser.newPage();
try {
  await page.setContent(`<main>
    <div><label for="a">Describe your data analysis experience *</label><textarea id="a"></textarea><div><span>0 / 199</span></div></div>
    <div><label for="b">Why this role?</label><textarea id="b" maxlength="150"></textarea></div>
    <div><label for="c">Comments</label><textarea id="c"></textarea></div>
    <div><label for="d">Date</label><span>11/25/2026</span><textarea id="d"></textarea></div>
  </main>`);
  check('"0 / 199" counter read', (await E.boxCharLimit(page.locator("#a"))) === 199, await E.boxCharLimit(page.locator("#a")));
  check("maxlength read", (await E.boxCharLimit(page.locator("#b"))) === 150);
  check("no limit -> 0", (await E.boxCharLimit(page.locator("#c"))) === 0);
  check("a date next to a box is not a limit", (await E.boxCharLimit(page.locator("#d"))) === 0, await E.boxCharLimit(page.locator("#d")));
} finally { await browser.close(); }

console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASS");
process.exit(fails ? 1 : 0);
