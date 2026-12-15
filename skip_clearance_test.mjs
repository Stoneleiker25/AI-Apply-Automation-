// Skip companies / skip job titles (DataAnnotation by default), and the
// security clearance setting - both from the Dashboard.
//
// Real cases: DataAnnotation "AI Trainer" postings at the top of nearly every
// Indeed search; "Do you have an active security clearance? No / Confidential /
// Secret / Top Secret" answered by an AI guess.
import { spawn } from "child_process";
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

log("=== Skip list ===");
const R = E.skipReason;
check("DataAnnotation is skipped with no Dashboard value at all (the default)", !!R({ company: "DataAnnotation", title: "Staff Software Engineer - AI Trainer" }, {}));
check("...and with the Dashboard default", !!R({ company: "DataAnnotation", title: "x" }, { skipCompanies: "DataAnnotation" }));
check('"Data Annotation" / "DataAnnotation.tech" are the same company', !!R({ company: "Data Annotation" }, {}) && !!R({ company: "DataAnnotation.tech" }, {}));
check("found from the card text when the company name was not readable", !!R({ company: "", cardText: "Easily apply Staff Software Engineer - AI Trainer DataAnnotation Remote in Bakersfield, CA" }, {}));
check("another employer is not skipped", !R({ company: "BRT Extrusions", title: "Financial Analyst" }, {}));
check("an operator who clears the list skips nothing", !R({ company: "DataAnnotation" }, { skipCompanies: "" }));
check("several companies, comma separated", !!R({ company: "Outlier AI" }, { skipCompanies: "DataAnnotation, Outlier" }));
check('title words: "AI Trainer" skips "Investment Banking Analyst - AI Trainer"',
      !!R({ company: "AfterQuery Experts", title: "Investment Banking Analyst - AI Trainer" }, { skipCompanies: "", skipTitles: "AI Trainer" }));
check('whole words: "Tutor" does not skip "Tutorial Content Writer"',
      !R({ company: "X", title: "Tutorial Content Writer" }, { skipCompanies: "", skipTitles: "Tutor" }));
log("=== Staffing agencies: never applied to (always on) ===");
for (const co of ["Robert Half", "Adecco USA", "Randstad", "ManpowerGroup", "Kelly Services", "Express Employment Professionals",
                  "Aerotek", "Insight Global", "PeopleReady", "Labor Finders", "Spherion Staffing", "Elite Staffing Inc.",
                  "ABC Personnel Services", "Lone Star Recruiting", "Yoh", "Medix", "Ameriforce Personnel"])
  check("staffing agency skipped: " + co, /staffing agency/.test(R({ company: co, title: "Warehouse Associate" }, { skipCompanies: "" })));
check("blocked even when the Dashboard skip list is cleared", !!R({ company: "Robert Half" }, { skipCompanies: "", skipTitles: "" }));
check("found in card text when the company name was not readable", !!R({ company: "", cardText: "Easily apply Warehouse Associate Aerotek Fort Worth, TX" }, {}));
check('posting text "on behalf of our client" is a staffing job', !!R({ company: "Acme Group", description: "We are hiring on behalf of our client, a leading distributor." }, {}));
check('posting text "temp-to-hire" is a staffing job', !!R({ company: "Acme Group", description: "This is a temp-to-hire position." }, {}));
for (const [co, title] of [["Texas Health Resources", "Staffing Coordinator"], ["Cross Country Mortgage", "Loan Officer"], ["Trillium Health", "Nurse"],
                           ["Walmart", "Personnel Manager"], ["Express", "Sales Associate"], ["Kelly Moore Paint", "Clerk"], ["Vacolux", "Clerk"],
                           ["Deaf Employment & Advocacy Firm", "Job Coach"], ["Home Depot", "Recruiter"]])
  check("a real employer is NOT skipped: " + co + " / " + title, !R({ company: co, title, description: "Our clients are our priority." }, { skipCompanies: "" }), R({ company: co, title }, { skipCompanies: "" }));

check("the run log says BANNED for a staffing agency", /BANNED - staffing agency Robert Half/.test(E.skipNote(R({ company: "Robert Half" }, {}))), E.skipNote(R({ company: "Robert Half" }, {})));
check("other skips keep the normal skip-list line", /Skip list \(company DataAnnotation\)/.test(E.skipNote(R({ company: "DataAnnotation" }, {}))));

check('"Behavior Analyst" skips "Board-Certified Behavior Analyst"',
      !!R({ company: "Action Behavior Centers", title: "Board-Certified Behavior Analyst" }, { skipTitles: "Behavior Analyst, Tutor" }));

log("\n=== Security clearance ===");
const SCREEN = ["No", "Confidential", "Secret", "Top Secret"];
const Q = "Do you have an active security clearance?";
const pick = (pr, q, o) => { const a = E.decideAnswer(q || Q, o || SCREEN, pr); return a; };
check("no clearance set -> No (the real screen)", pick({}) === "No", pick({}));
check("Dashboard 'No clearance' -> No", pick({ securityClearance: "none" }) === "No");
check("Dashboard Secret -> Secret, not Top Secret", pick({ securityClearance: "secret" }) === "Secret", pick({ securityClearance: "secret" }));
check("Dashboard Top Secret -> Top Secret", pick({ securityClearance: "top secret" }) === "Top Secret");
check("Yes/No form, no clearance -> No", pick({}, Q, ["Yes", "No"]) === "No");
check("Yes/No form, Secret -> Yes", pick({ securityClearance: "secret" }, Q, ["Yes", "No"]) === "Yes");
check("TS/SCI picks the SCI option", pick({ securityClearance: "ts/sci" }, "What level of security clearance do you hold?", ["None", "Secret", "Top Secret", "TS/SCI"]) === "TS/SCI");
check('"able to obtain a security clearance" is NOT treated as holding one',
      E.clearanceOptionIndex("Are you able to obtain a security clearance?", ["Yes", "No"], {}) === -1);
check("a level that is not offered is left for a person, not guessed",
      pick({ securityClearance: "confidential" }, "Which clearance level do you hold? (security clearance)", ["Secret", "Top Secret"]) === "__UNCERTAIN__");
check("a dropdown: pickOptionIndex picks None, not the first level",
      E.pickOptionIndex("Security clearance level", ["Select", "Confidential", "Secret", "None"], {}) === 3);

const browser = await chromium.launch();
const page = await browser.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await page.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
try {
  log("\n=== On the page ===");
  E.__setAnswerCtx({ resumeText: "Data analyst.", profile: {} });
  await page.setContent(`<main><fieldset><legend>Do you have an active security clearance? *</legend>
    ${SCREEN.map((o, i) => `<label><input type="radio" name="clr" value="${i}" required> ${o}</label>`).join("")}</fieldset>
    <label for="lv">Security clearance</label><select id="lv"><option value="">Select</option><option>Confidential</option><option>Secret</option><option>None</option></select>
    <button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", { name: "Stone Leiker", location: "Austin, TX", securityClearance: "none" }, () => {});
  const radio = await page.$eval('input[name="clr"]:checked', x => x.parentElement.textContent.trim()).catch(() => "(none)");
  check("the real radio question -> No", radio === "No", radio);
  const sel = await page.$eval("#lv", s => s.options[s.selectedIndex].text);
  check("a clearance dropdown -> None, never the first level", sel === "None", sel);

  log("\n=== Indeed cards carry the company ===");
  await page.setContent(`<main><ul>
    <li><div class="job_seen_beacon"><h2 class="jobTitle"><a class="jcs-JobTitle" href="https://www.indeed.com/rc/clk?jk=1">Staff Software Engineer - AI Trainer</a></h2>
      <span data-testid="company-name">DataAnnotation</span><span>Easily apply</span></div></li>
    <li><div class="job_seen_beacon"><h2 class="jobTitle"><a class="jcs-JobTitle" href="https://www.indeed.com/rc/clk?jk=2">Financial Analyst</a></h2>
      <span data-testid="company-name">BRT Extrusions</span></div></li></ul></main>`);
  const cards = await E.scrape(page);
  check("company read off each card", cards.map(c => c.company).join("|") === "DataAnnotation|BRT Extrusions", cards.map(c => c.company));
  check("the DataAnnotation card is on the skip list, the other is not", !!R(cards[0], {}) && !R(cards[1], {}));
} finally {
  await browser.close();
}

log("\n=== The Dashboard ===");
const PORT = 3700 + Math.floor(Math.random() * 200);
const srv = spawn(process.execPath, ["server.js", String(PORT)], { stdio: ["ignore", "pipe", "pipe"] });
srv.stdout.on("data", () => {}); srv.stderr.on("data", () => {});
const base = "http://localhost:" + PORT;
for (let i = 0; i < 60; i++) { try { if ((await fetch(base + "/api/health")).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
const b2 = await chromium.launch();
const p2 = await b2.newPage();
// The form's sections are folded on screen: unfold them, as staff do.
await p2.addInitScript(() => addEventListener("DOMContentLoaded", () => document.querySelectorAll("details.grp").forEach(d => { d.open = true; })));
const errs = []; p2.on("pageerror", e => errs.push(e.message));
try {
  await p2.goto(base + "/apply", { waitUntil: "domcontentloaded" });
  check("page loads with no script errors", errs.length === 0, errs[0]);
  check("Skip companies is pre-filled with DataAnnotation", (await p2.inputValue("#skipCompanies")) === "DataAnnotation");
  check("Security clearance defaults to No clearance", (await p2.inputValue("#securityClearance")) === "none");
  let captured = null;
  await p2.route("**/api/start", async route => {
    try { captured = JSON.parse(route.request().postData() || "{}"); } catch { captured = {}; }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "intercepted" }) });
  });
  await p2.fill("#clientName", "Test Client");
  await p2.fill("#role", "Analyst");
  await p2.fill("#searchQuery", "analyst");
  await p2.fill("#skipTitles", "AI Trainer, Behavior Analyst");
  await p2.selectOption("#securityClearance", "secret");
  await p2.setInputFiles('input[type="file"]', "uploads/Stone Leiker Resume 2026.pdf").catch(() => {});
  await p2.evaluate(() => { const b = Array.from(document.querySelectorAll("button")).find(x => /start applying/i.test(x.textContent || "")); if (b) b.click(); });
  for (let i = 0; i < 40 && !captured; i++) await p2.waitForTimeout(150);
  const pr = (captured && captured.profile) || {};
  check("Skip companies reaches the run", pr.skipCompanies === "DataAnnotation", pr.skipCompanies);
  check("Skip job titles reaches the run", pr.skipTitles === "AI Trainer, Behavior Analyst", pr.skipTitles);
  check("Security clearance reaches the run", pr.securityClearance === "secret", pr.securityClearance);
} finally {
  await b2.close();
  srv.kill();
}

log("\n[SKIP + CLEARANCE TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
