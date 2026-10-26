// "Which of the following have you worked with? Select all that apply."
//
// From a real Indeed application: a required checkbox group - Data warehousing
// concepts / Data pipelines / ETL processes / None of the above - left blank,
// which blocked Continue. It is now answered from the resume: an option is
// ticked only when the resume actually mentions it.
import fs from "fs";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const pdfParse = (await import("pdf-parse")).default;
const REAL = fs.existsSync("uploads/stone__stone_leiker.pdf")
  ? (await pdfParse(fs.readFileSync("uploads/stone__stone_leiker.pdf"))).text : "";
const PR = { name: "Stone Leiker", location: "Austin, TX" };
const Q = "Which of the following have you worked with? Select all that apply.";
const OPTS = ["Data warehousing concepts", "Data pipelines", "ETL processes", "None of the above"];

const group = (legend, opts) => `<main><fieldset data-testid="checkbox-group"><legend>${legend} * required</legend>` +
  opts.map((o, i) => `<label><input type="checkbox" name="g" value="${i}"> ${o}</label>`).join("") + `</fieldset><button>Continue</button></main>`;

const browser = await chromium.launch();
const page = await browser.newPage();
const ticked = () => page.$$eval("fieldset input:checked", xs => xs.map(x => x.parentElement.innerText.trim()));
const run = async (resume, opts, label, pr) => {
  E.__setAnswerCtx({ resumeText: resume, profile: pr || PR });
  await page.setContent(group(label || Q, opts || OPTS));
  await E.fillFormWithRescan(page, "Stone Leiker", pr || PR, () => {});
  return ticked();
};

try {
  log("=== The real question, with the real resume ===");
  if (REAL) {
    const got = await run(REAL);
    check("Data pipelines is ticked - the resume mentions pipelines", got.includes("Data pipelines"), got);
    check("Data warehousing is NOT ticked - the resume never mentions it", !got.includes("Data warehousing concepts"), got);
    check("ETL is NOT ticked - the resume never mentions it", !got.includes("ETL processes"), got);
    check("None of the above is not ticked when something matched", !got.includes("None of the above"), got);
  } else log("  (resume file not found - skipped)");

  log("\n=== A resume that supports none of them ===");
  const none = await run("Retail associate. Customer service, cash handling, inventory counts.");
  check('"None of the above" - truthful, and the form can continue', none.length === 1 && none[0] === "None of the above", none);

  log("\n=== Evidence without the exact words ===");
  const snow = await run("Built reporting on Snowflake and orchestrated jobs in Airflow.");
  check("Snowflake counts as data warehousing", snow.includes("Data warehousing concepts"), snow);
  check("Airflow counts as data pipelines", snow.includes("Data pipelines"), snow);
  const etl = await run("Wrote extract, transform, load jobs in SSIS.");
  check('"extract, transform, load" counts as ETL', etl.includes("ETL processes"), etl);

  log("\n=== No false positives ===");
  const exc = await run("Excellent communication skills.", ["Excel", "Python", "None of the above"]);
  check('"Excellent" does not count as Excel', !exc.includes("Excel"), exc);
  const proj = await run("Managed a team project.", ["Project management", "None of the above"]);
  check('"project" alone is not "Project management"', !proj.includes("Project management"), proj);

  log("\n=== Other checkbox questions are unaffected ===");
  const sh = await run(REAL || "x", ["1st Shift (6:00am - 2:30pm)", "2nd Shift (2:00pm - 10:30pm)"],
                       "Please select all shifts you are available and willing to work on a regular basis.");
  check("shift questions still follow availability (both ticked)", sh.length === 2, sh);
  const sw = await run("x", ["Excel", "Tableau", "SAP"], "Which software have you used?", { ...PR, software: "Tableau" });
  check("a Dashboard software list still wins for software questions", sw.length === 1 && sw[0] === "Tableau", sw);
} finally {
  await browser.close();
}

log("\n[RESUME MATCH SELECT TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
