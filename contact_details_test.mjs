// Contact details come from the Dashboard first, then the resume - and junk or
// a refusal never reaches an application.
//
// Real case: Stone Leiker's saved profile had Phone and Email blank, and
// LinkedIn "DSF", GitHub "FS", Portfolio "SF", Website "DSF" left over from a
// test. The resume carries the real values - the links as hyperlinks behind
// the words "LinkedIn" / "GitHub", invisible in the PDF's text.
import fs from "fs";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const FILE = "uploads/stone__stone_leiker.pdf";
const pdfParse = (await import("pdf-parse")).default;
const HAVE = fs.existsSync(FILE);
const TEXT = HAVE ? (await pdfParse(fs.readFileSync(FILE))).text : "";
const SAVED = { name: "Stone Leiker", location: "Austin, TX", phone: "", email: "",
                linkedin: "DSF", github: "FS", portfolio: "SF", website: "DSF" };

if (HAVE) {
  log("=== Links hidden behind words in the PDF ===");
  const links = E.extractPdfLinks(FILE);
  check("the LinkedIn URL is read out of the PDF", links.some(l => /linkedin\.com\/in\/stoneleiker/i.test(l)), links.length + " links");
  check("the GitHub URL is read out of the PDF", links.some(l => /github\.com\//i.test(l)));

  E.__setAnswerCtx({ resumeText: TEXT, profile: SAVED });
  E.__setResumeLinks(links);
  const cd = E.contactDetails(SAVED);
  log("\n=== What the engine will use for Stone Leiker ===");
  check("phone comes from the resume", /737.*251.*6007/.test(cd.phone), cd.phone);
  check("email comes from the resume", cd.email === "stoneleiker25@gmail.com", cd.email);
  check('LinkedIn is the real link, not "DSF"', /linkedin\.com\/in\/stoneleiker/i.test(cd.linkedin), cd.linkedin);
  check('GitHub is the real link, not "FS"', /github\.com\/stoneleiker/i.test(cd.github), cd.github);
  // The resume may or may not carry a personal site; either way never "DSF".
  check('Website is a real link or empty, never "DSF"', cd.website === "" || /^https?:\/\/\S+\.\S+/.test(cd.website), cd.website);
  check("no saved junk survives anywhere", !Object.values(cd).some(v => /^(DSF|FS|SF)$/.test(String(v))));
} else log("  (resume file not found - real-resume checks skipped)");

log("\n=== The Dashboard still wins when it has a real value ===");
E.__setAnswerCtx({ resumeText: "Contact: someone@example.com (512) 555-0100", profile: {} });
E.__setResumeLinks(["https://linkedin.com/in/resume-person"]);
const dash = E.contactDetails({ email: "dash@example.com", phone: "512-555-0199", linkedin: "https://www.linkedin.com/in/dash-person" });
check("Dashboard email wins", dash.email === "dash@example.com");
check("Dashboard phone wins", dash.phone === "512-555-0199");
check("Dashboard LinkedIn wins", /dash-person/.test(dash.linkedin));

log("\n=== On the page ===");
const browser = await chromium.launch();
const page = await browser.newPage();
try {
  E.__setAnswerCtx({ resumeText: "Jane Doe  jane.doe@example.com  (512) 555-0142  linkedin.com/in/janedoe", profile: {} });
  E.__setResumeLinks([]);
  await page.setContent(`<main>
    <label for="em">Email *</label><input type="email" id="em" aria-required="true">
    <label for="ph">Phone number *</label><input type="tel" id="ph" aria-required="true">
    <label for="li">LinkedIn profile URL</label><input type="text" id="li">
    <label for="pre">Mobile phone</label><input type="tel" id="pre" value="5125550000">
    <button>Continue</button></main>`);
  await E.fillForm(page, "Jane Doe", { name: "Jane Doe", linkedin: "DSF" }, () => {});
  check("empty email filled from the resume", (await page.inputValue("#em")) === "jane.doe@example.com", await page.inputValue("#em"));
  check("empty phone filled from the resume", /512.*555.*0142/.test(await page.inputValue("#ph")), await page.inputValue("#ph"));
  check('LinkedIn from the resume text, never "DSF"', /linkedin\.com\/in\/janedoe/i.test(await page.inputValue("#li")), await page.inputValue("#li"));
  check("a phone Indeed pre-filled is NOT replaced by the resume", (await page.inputValue("#pre")) === "5125550000", await page.inputValue("#pre"));
} finally {
  await browser.close();
}

log("\n=== A refusal is never typed into an application ===");
const fakeAI = text => ({ chat: { completions: { create: async () => ({ choices: [{ message: { content: text } }] }) } } });
for (const r of ["I am unable to provide my phone number.", "I'm unable to share my LinkedIn profile.",
                 "I don't have a portfolio link available.", "Unfortunately, I cannot provide that information."]) {
  E.__setAnswerCtx({ ai: fakeAI(r), resumeText: "x", profile: {} });
  const out = await E.aiFreeTextAnswer("Please provide your LinkedIn profile link.");
  check('discarded: "' + r.slice(0, 45) + '"', out === "", out);
}
E.__setAnswerCtx({ ai: fakeAI("I have five years of experience building SQL reports and dashboards."), resumeText: "x", profile: {} });
const real = await E.aiFreeTextAnswer("Describe your experience with SQL.");
check("a real answer still passes through", /five years/.test(real), real);
E.__setAnswerCtx({ ai: fakeAI("I don't have experience with Snowflake, but I have used SQL Server extensively."), resumeText: "x", profile: {} });
const honest = await E.aiFreeTextAnswer("Describe your experience with Snowflake.");
check("an honest 'I don't have experience with X, but...' answer is kept", /SQL Server/.test(honest), honest);

log("\n[CONTACT DETAILS TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
