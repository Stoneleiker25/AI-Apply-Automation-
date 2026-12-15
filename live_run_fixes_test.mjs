// Fixes found while watching a real SimplyHired run, tested against the exact
// wording those employers used.
//
//   * "Please select all shifts you are available and willing to work on a
//     regular basis."  - a required checkbox group, left blank
//   * "How did you hear about our job opening?"  - a checkbox group, left blank
//   * "Please provide your desired salary expection"  - typed "20"
//   * Voluntary Self-Identification of Disability (CC-305)  - answered "I don't
//     wish to answer"; every client of this operator has a disability
//
// Engine checks use local fixtures. The Dashboard checks boot the real server
// against a throwaway database and intercept /api/start, so nothing is sent.
import { spawn } from "child_process";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const browser = await chromium.launch();
const page = await browser.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await page.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
const BASE = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes", sponsorship: "no" };

const ticked = sel => page.$$eval(sel + " input:checked", xs => xs.map(x => x.parentElement.innerText.trim()));
const checkboxGroup = (legend, name, opts) => `<main><fieldset data-testid="checkbox-group"><legend>${legend} * required</legend>` +
  opts.map((o, i) => `<label><input type="checkbox" name="${name}" value="v${i}"> ${o}</label>`).join("") +
  `</fieldset><button>Continue</button></main>`;

try {
  // ------------------------------------------------------------- shifts ---
  log("=== Reading shift wording for meaning ===");
  const cat = t => [...E.availabilityTerms(t).shifts].join(",");
  check('"1st Shift (6:00am - 2:30pm)" is morning', cat("1st Shift (6:00am - 2:30pm)") === "morning", cat("1st Shift (6:00am - 2:30pm)"));
  check('"2nd Shift (2:00pm - 10:30pm)" is afternoon', cat("2nd Shift (2:00pm - 10:30pm)") === "afternoon", cat("2nd Shift (2:00pm - 10:30pm)"));
  check('"3rd Shift (10:00pm - 6:30am)" is overnight', cat("3rd Shift (10:00pm - 6:30am)") === "overnight", cat("3rd Shift (10:00pm - 6:30am)"));
  check('"Graveyard" is overnight', cat("Graveyard") === "overnight");
  check('"Swing" is afternoon', cat("Swing") === "afternoon");
  check('"Evenings" is night', cat("Evenings") === "night");
  check('"7:00 AM - 3:30 PM" (time only) is morning', cat("7:00 AM - 3:30 PM") === "morning", cat("7:00 AM - 3:30 PM"));
  check('"Monday - Friday" covers all five weekdays', E.availabilityTerms("Monday - Friday").days.length === 5);
  check('"Overnight" is NOT read as night', cat("Overnight") === "overnight", cat("Overnight"));

  const SHIFT_Q = "Please select all shifts you are available and willing to work on a regular basis.";
  const SHIFT_OPTS = ["1st Shift (6:00am - 2:30pm)", "2nd Shift (2:00pm - 10:30pm)", "3rd Shift (10:00pm - 6:30am)", "Weekends"];

  log("\n=== The real shifts question, with nothing ticked on the Dashboard ===");
  await page.setContent(checkboxGroup(SHIFT_Q, "sh", SHIFT_OPTS));
  await E.fillFormWithRescan(page, "Stone Leiker", { ...BASE }, () => {});
  const all = await ticked("fieldset");
  check("every shift is ticked (available unless told otherwise)", all.length === 4, all);

  log("\n=== Dashboard says Morning, Monday-Friday ===");
  await page.setContent(checkboxGroup(SHIFT_Q, "sh", SHIFT_OPTS));
  await E.fillFormWithRescan(page, "Stone Leiker", { ...BASE, availableShifts: "Morning", availableDays: "Monday, Tuesday, Wednesday, Thursday, Friday" }, () => {});
  const am = await ticked("fieldset");
  check("only the 1st shift is ticked", am.length === 1 && /1st/.test(am[0]), am);
  check("Weekends is NOT ticked for a weekdays-only client", !am.some(x => /weekend/i.test(x)), am);

  log("\n=== Dashboard says Afternoon + Overnight, Saturday + Sunday ===");
  await page.setContent(checkboxGroup(SHIFT_Q, "sh", SHIFT_OPTS));
  await E.fillFormWithRescan(page, "Stone Leiker", { ...BASE, availableShifts: "Afternoon, Overnight", availableDays: "Saturday, Sunday" }, () => {});
  const pm = await ticked("fieldset");
  check("2nd and 3rd shift ticked, 1st not", pm.some(x => /2nd/.test(x)) && pm.some(x => /3rd/.test(x)) && !pm.some(x => /1st/.test(x)), pm);
  check("Weekends ticked", pm.some(x => /weekend/i.test(x)), pm);

  log("\n=== Available All Days = No, nothing ticked: left blank, not guessed ===");
  await page.setContent(checkboxGroup(SHIFT_Q, "sh", SHIFT_OPTS));
  await E.fillFormWithRescan(page, "Stone Leiker", { ...BASE, availabilityAllDays: "no" }, () => {});
  check("nothing ticked", (await ticked("fieldset")).length === 0);

  log("\n=== Yes/No availability follows the Dashboard ===");
  const YN = ["Yes", "No"];
  const Q2 = "Are you able to work early evenings and the occasional weekend?";
  check("nothing ticked -> Yes", E.decideAnswer(Q2, YN, { ...BASE }) === "Yes");
  check("Morning, Mon-Fri -> No", E.decideAnswer(Q2, YN, { ...BASE, availableShifts: "Morning", availableDays: "Monday, Friday" }) === "No",
        E.decideAnswer(Q2, YN, { ...BASE, availableShifts: "Morning", availableDays: "Monday, Friday" }));
  check("Night, Saturday -> Yes", E.decideAnswer(Q2, YN, { ...BASE, availableShifts: "Night", availableDays: "Saturday" }) === "Yes");
  check('"Are you available to start immediately?" is untouched by shifts',
        E.decideAnswer("Are you available to start immediately?", YN, { ...BASE, availableShifts: "Morning" }) === "Yes");

  // ------------------------------------------------- how did you hear ---
  log("\n=== \"How did you hear about our job opening?\" as checkboxes ===");
  await page.setContent(checkboxGroup("How did you hear about our job opening?", "src",
    ["Employee Referral", "LinkedIn", "Indeed", "Company Website", "Other"]));
  await E.fillFormWithRescan(page, "Stone Leiker", { ...BASE }, () => {});
  const src = await ticked("fieldset");
  check("Indeed ticked, and only Indeed", src.length === 1 && src[0] === "Indeed", src);
  await page.setContent(checkboxGroup("How did you hear about this position?", "src2",
    ["Friend or family", "Employee referral", "Online job board", "Career fair"]));
  await E.fillFormWithRescan(page, "Stone Leiker", { ...BASE }, () => {});
  const src2 = await ticked("fieldset");
  check("no Indeed option -> the online job board, never a referral", src2.length === 1 && /job board/i.test(src2[0]), src2);

  // ------------------------------------------------------------ salary ---
  log("\n=== Salary ===");
  const salaryForm = (label, type) => `<main><label for="s">${label} *</label><input type="${type || "text"}" id="s" aria-required="true"><button>Continue</button></main>`;
  await page.setContent(salaryForm("Please provide your desired salary expection"));
  await E.fillForm(page, "Stone Leiker", { ...BASE, desiredSalary: "65000" }, () => {});
  check("the Dashboard's Desired Salary is used", (await page.inputValue("#s")) === "65000", await page.inputValue("#s"));

  await page.setContent(salaryForm("Please provide your desired salary expection"));
  await E.fillForm(page, "Stone Leiker", { ...BASE }, () => {});
  const unset = await page.inputValue("#s");
  check('nothing set -> "Negotiable", never an invented "20"', unset === "Negotiable", unset);

  await page.setContent(salaryForm("What is your desired hourly rate?"));
  await E.fillForm(page, "Stone Leiker", { ...BASE, desiredSalary: "65000", desiredHourlyRate: "28" }, () => {});
  check("an hourly question gets the hourly rate", (await page.inputValue("#s")) === "28", await page.inputValue("#s"));

  await page.setContent(salaryForm("Desired salary", "number"));
  await E.fillForm(page, "Stone Leiker", { ...BASE }, () => {});
  check("a NUMBER box with nothing set is left blank, not guessed", (await page.inputValue("#s")) === "", await page.inputValue("#s"));

  await page.setContent(salaryForm("Corporate email address"));
  await E.fillForm(page, "Stone Leiker", { ...BASE, email: "s@example.com" }, () => {});
  const corp = await page.inputValue("#s");
  check('"Corporate email" is not mistaken for a pay rate', !/^(20|negotiable)$/i.test(corp), corp);

  // ------------------------------------------------------- disability ---
  log("\n=== Voluntary Self-Identification of Disability (CC-305) ===");
  await page.setContent(`<main><fieldset><legend>Voluntary Self-Identification of Disability Form CC-305 OMB Control Number 1250-0005 Please check one of the boxes below *</legend>
    <label><input type="radio" name="dis" value="a"> Yes, I have a disability (or previously had a disability)</label>
    <label><input type="radio" name="dis" value="b"> No, I do not have a disability and have not had one in the past</label>
    <label><input type="radio" name="dis" value="c"> I do not want to answer</label>
  </fieldset><button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", { ...BASE, disability: "yes" }, () => {});
  const dis = await page.$eval('input[name="dis"]:checked', e => e.parentElement.innerText.trim()).catch(() => "(none)");
  check("Disability = Yes on the Dashboard -> the Yes option", /^Yes, I have a disability/.test(dis), dis);

  // --------------------------------------------- traps found the same run ---
  log("\n=== \"Able to work\" is authorisation only when it is about a country ===");
  const AUTH = E.HIGH_STAKES_RE.WORK_AUTH_RE;
  for (const q of ["Are you legally authorized to work in the United States?", "Are you legally able to work in the US?",
                   "Are you able to work in the United States?", "Are you eligible to work in the US?", "Do you have the right to work in the US?"])
    check("still authorisation: " + q, AUTH.test(q));
  for (const q of ["Are you able to work weekends?", "Are you able to work overtime?", "Are you able to work in a fast-paced environment?",
                   "Are you able to work early evenings and the occasional weekend?"])
    check("NOT authorisation: " + q, !AUTH.test(q));
  // And a non-citizen who is authorised is no longer told "No" to weekend work.
  check("non-citizen + 'able to work weekends' is an availability answer",
    E.decideAnswer("Are you able to work weekends?", ["Yes", "No"], { ...BASE, usCitizen: "no" }) === "Yes");

  log("\n=== Element ids that start with a digit (Indeed ATS ids) ===");
  await page.setContent(`<main><select id="6d5c6752eec11c052ef9b002f324637704e3153b:atsm:d1245d2d6e6243a644ca8affa2ecf2776c4f72ee">
    <option value="">Select an option</option><option>Texas</option></select></main>`);
  let threw = null, found = 0;
  try { found = await page.locator("#" + E.esc("6d5c6752eec11c052ef9b002f324637704e3153b:atsm:d1245d2d6e6243a644ca8affa2ecf2776c4f72ee")).count(); }
  catch (e) { threw = e.message.split("\n")[0]; }
  check("the selector is valid", threw === null, threw);
  check("and finds the element", found === 1, found);

  log("\n=== Substring traps in the text-field rules ===");
  const one = (label) => `<main><label for="f">${label} *</label><input type="text" id="f" aria-required="true"><button>Continue</button></main>`;
  const RICH = { ...BASE, desiredHourlyRate: "28", desiredSalary: "65000", website: "https://example.com" };
  const run1 = async (label, pr) => { await page.setContent(one(label)); await E.fillForm(page, "Stone Leiker", pr || RICH, () => {}); return page.inputValue("#f"); };
  check('"desired hourly rate" gets the hourly rate, not the website', (await run1("What is your desired hourly rate?")) === "28", await run1("What is your desired hourly rate?"));
  check('"Personal statement" is not filled with the state', !/^(tx|texas)$/i.test(await run1("Personal statement")), await run1("Personal statement"));
  check('"Ethnicity" is not filled with the city', !/austin/i.test(await run1("Ethnicity")), await run1("Ethnicity"));
  for (const l of ["Reference name", "Supervisor name", "Emergency contact name", "Name of your school"]) {
    const v = await run1(l);
    check('"' + l + '" does not get the applicant\'s own name', !/stone|leiker/i.test(v), v);
  }
  check('"Your name" still gets the applicant\'s name', /stone leiker/i.test(await run1("Your name")), await run1("Your name"));
  check('"Name (as it appears on your license)" still gets the applicant\'s name', /stone leiker/i.test(await run1("Name (as it appears on your license)")));
  check('"City" still gets the city', /austin/i.test(await run1("City")), await run1("City"));
} finally {
  await browser.close();
}

// ------------------------------------------------------------ Dashboard ---
log("\n=== Dashboard: the new tick-lists reach the run, and Disability defaults to Yes ===");
const PORT = 3600 + Math.floor(Math.random() * 300);
const DB = "C:/Users/stone/AppData/Local/Temp/livefix_" + Date.now() + ".db";
const srv = spawn(process.execPath, ["server.js", String(PORT)], { env: { ...process.env, APPDB_PATH: DB }, stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
const b2 = await chromium.launch();
const p2 = await b2.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await p2.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
const errs = []; p2.on("pageerror", e => errs.push(e.message));
let captured = null;
await p2.route("**/api/start", async r => { captured = JSON.parse(r.request().postData() || "{}"); await r.fulfill({ status: 200, contentType: "application/json", body: "{}" }); });
try {
  await p2.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("page loads with no script errors", errs.length === 0, errs[0]);
  check("Disability Status defaults to Yes", (await p2.inputValue("#disability")) === "yes");
  await p2.fill("#clientName", "Test Client Gamma");
  await p2.fill("#role", "Analyst");
  await p2.fill("#searchQuery", "analyst");
  for (const id of ["shiftMorning", "shiftAfternoon", "dayMon", "dayWed", "dayFri"]) await p2.check("#" + id);
  await p2.evaluate(() => { const b = Array.from(document.querySelectorAll("button")).find(x => /start applying/i.test(x.textContent)); b && b.click(); });
  for (let i = 0; i < 30 && !captured; i++) await p2.waitForTimeout(150);
  const pr = (captured && captured.profile) || {};
  check("availableShifts reaches the run", pr.availableShifts === "Morning, Afternoon", pr.availableShifts);
  check("availableDays reaches the run", pr.availableDays === "Monday, Wednesday, Friday", pr.availableDays);
  check("disability = yes reaches the run", pr.disability === "yes", pr.disability);

  // Saved with the client, restored on load. (/api/start is intercepted here,
  // and that is where the auto-save lives - so save explicitly.)
  await p2.click(".cm-save");
  await p2.waitForTimeout(900);
  await p2.reload({ waitUntil: "domcontentloaded" });
  await p2.evaluate(() => loadSavedClients());
  await p2.selectOption("#savedClientPicker", "Test Client Gamma");
  await p2.waitForTimeout(1200);
  check("ticked shifts come back with the client", await p2.isChecked("#shiftMorning") && await p2.isChecked("#shiftAfternoon") && !(await p2.isChecked("#shiftNight")));
  check("ticked days come back with the client", await p2.isChecked("#dayWed") && !(await p2.isChecked("#daySat")));
} finally {
  await b2.close();
  srv.kill();
}

log("\n[LIVE RUN FIXES TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
