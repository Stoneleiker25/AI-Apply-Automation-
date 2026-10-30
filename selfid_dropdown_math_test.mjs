// Three live failures from one SimplyHired -> Indeed run, rebuilt as pages:
//  - Visa: "Are you a veteran?" -> "I DO NOT WISH TO SELF-IDENTIFY" for a client
//    whose Dashboard says No (the word "do not" contains "no"); "Are you
//    Hispanic or Latino?" -> Yes by falling to the first option; and a
//    required Race/Ethnicity dropdown left on "Select an option".
//  - First Order Effects: a required "Citizenship Status" dropdown left empty.
//  - ARCHER: "Solve the math problem, five plus seven" answered with a
//    paragraph instead of 12.
import { chromium } from "playwright";
import { __testables as E } from "./automation.js";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const STONE = { name: "Stone Leiker", location: "Austin, TX", gender: "Male", ethnicity: "Hispanic or Latino", veteran: "no", disability: "yes", usCitizen: "yes" };
const VET_Q = "Here at Visa, military connected candidates daily apply their knowledge... Are you a veteran (protected or otherwise)?";
const VET_OPTS = ["I DO NOT WISH TO SELF-IDENTIFY", "I AM NOT A VETERAN", "I IDENTIFY AS A VETERAN, JUST NOT A PROTECTED VETERAN",
                  "I IDENTIFY AS ONE OR MORE OF THE CLASSIFICATIONS OF PROTECTED VETERAN"];
const RACES = ["American Indian or Alaska Native", "Asian", "Black or African American", "Hispanic or Latino",
               "Native Hawaiian or Other Pacific Islander", "White", "Two or More Races", "Not Declared"];
const RACE_Q = "Please select the appropriate Race/Ethnicity with which you identify from the drop down box below. *";

log("=== Self-identification, by meaning ===");
const D = (q, o, pr) => E.decideAnswer(q, o, pr);
check("veteran: Dashboard No -> I AM NOT A VETERAN (was I DO NOT WISH...)", D(VET_Q, VET_OPTS, STONE) === "I AM NOT A VETERAN", D(VET_Q, VET_OPTS, STONE));
check("veteran: Dashboard Decline -> decline", D(VET_Q, VET_OPTS, { ...STONE, veteran: "decline" }) === "decline");
check("veteran: Yes/No form, Dashboard No -> No", D("Are you a protected veteran?", ["Yes", "No"], STONE) === "No");
const H = "Are you Hispanic or Latino? Hispanic or Latino - A person of Cuban, Mexican, Puerto Rican, South or Central American...";
check("Hispanic? with Dashboard Hispanic or Latino -> Yes", D(H, ["Yes", "No"], STONE) === "Yes");
check("Hispanic? with Dashboard White -> No (was Yes, the first option)", D(H, ["Yes", "No"], { ...STONE, ethnicity: "White" }) === "No");
check("Hispanic? with Dashboard Decline -> decline, never Yes", D(H, ["Yes", "No"], { ...STONE, ethnicity: "decline" }) === "decline");
check("race list: Hispanic -> Hispanic or Latino", RACES[E.selfIdOptionIndex(RACE_Q, RACES, STONE)] === "Hispanic or Latino");
check("race list: White -> White", RACES[E.selfIdOptionIndex(RACE_Q, RACES, { ethnicity: "White" })] === "White");
check('"White (Not Hispanic or Latino)" counts as White',
      E.selfIdOptionIndex("Race", ["Hispanic or Latino", "White (Not Hispanic or Latino)", "Asian (Not Hispanic or Latino)"], { ethnicity: "White" }) === 1);
check("ethnicity-only list: a stated race -> Not Hispanic or Latino",
      E.selfIdOptionIndex("Ethnicity", ["Hispanic or Latino", "Not Hispanic or Latino", "Decline to state"], { ethnicity: "Asian" }) === 1);
check("gender: Male -> Male, not Female", D("Please select the appropriate gender with which you identify", ["Male", "Female", "Not Declared"], STONE) === "Male");
check('gender: Female never picks "Male"', D("Gender", ["Male", "Female"], { gender: "Female" }) === "Female");
check('"sex offender" is not a gender question', E.selfIdOptionIndex("Are you a registered sex offender?", ["Yes", "No"], STONE) === -1);
check("a dropdown with Decline on the Dashboard -> Not Declared",
      RACES[E.pickOptionIndex(RACE_Q, RACES, { ethnicity: "decline" })] === "Not Declared");

log("\n=== Citizenship status ===");
const CIT = ["(a) U.S. Citizen", "(b) Non-U.S. Citizen with permanent residency", "(c) Asylee/Refugee", "(f) Other"];
check("US citizen -> (a) U.S. Citizen", CIT[E.pickOptionIndex("Citizenship Status *", CIT, STONE)] === "(a) U.S. Citizen");
check('"Non-U.S. Citizen" is never taken for a citizen', E.pickOptionIndex("Citizenship Status", ["Non-U.S. Citizen", "U.S. Citizen"], STONE) === 1);

log("\n=== Arithmetic checks ===");
const M = E.solveMathQuestion;
check('"Solve the math problem, five plus seven." -> 12', M("Authentication Step: Solve the math problem, five plus seven. *") === "12", M("Authentication Step: Solve the math problem, five plus seven. *"));
check('"What is 3 + 4?" -> 7', M("What is 3 + 4?") === "7");
check('"twenty-five minus five" -> 20', M("Please solve: twenty-five minus five") === "20");
check('"What is 6 times 7?" -> 42', M("What is 6 times 7?") === "42");
check('"sum of 8 and 9" -> 17', M("Enter the sum of 8 and 9") === "17");
check('"3-5 years of experience" is not maths', M("Do you have 3-5 years of experience?") === null);
check('"one of the following" is not maths', M("Which one of the following best describes you?") === null);
check("radio options: picks 12", D("Security check: what is five plus seven?", ["10", "12", "14"], STONE) === "12");

const browser = await chromium.launch();
const page = await browser.newPage();
try {
  log("\n=== On the page: the ARCHER text box ===");
  E.__setAnswerCtx({ resumeText: "Data analyst. Financial reporting.", profile: STONE });
  await page.setContent(`<main><label for="m">Authentication Step: Solve the math problem, five plus seven. *</label>
    <input type="text" id="m" aria-required="true"><button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", STONE, () => {});
  check("the box gets 12 (was a paragraph)", (await page.inputValue("#m")) === "12", await page.inputValue("#m"));

  log("\n=== On the page: Visa's radios ===");
  const radios = (name, q, opts) => `<fieldset><legend>${q} *</legend>` + opts.map((o, i) => `<label><input type="radio" name="${name}" value="${i}" required> ${o}</label>`).join("") + `</fieldset>`;
  await page.setContent(`<main>${radios("g", "Please select the appropriate gender with which you identify", ["Male", "Female", "Not Declared"])}
    ${radios("v", VET_Q, VET_OPTS)}${radios("h", H, ["Yes", "No"])}<button>Continue</button></main>`);
  await E.fillForm(page, "Stone Leiker", STONE, () => {});
  const picked = n => page.$eval('input[name="' + n + '"]:checked', x => x.parentElement.textContent.trim()).catch(() => "(none)");
  check("gender -> Male", (await picked("g")) === "Male");
  check("veteran -> I AM NOT A VETERAN", (await picked("v")) === "I AM NOT A VETERAN", await picked("v"));
  check("Hispanic -> Yes (from the Dashboard, not the first option)", (await picked("h")) === "Yes");

  log("\n=== On the page: Indeed's button-style dropdowns ===");
  const btnList = (id, label, opts, role) => `<div class="q"><span id="l${id}">${label}</span>
    <${role === "combobox" ? 'div role="combobox" tabindex="0"' : 'button type="button"'} id="b${id}" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="l${id}" aria-controls="lb${id}">Select an option</${role === "combobox" ? "div" : "button"}>
    <ul role="listbox" id="lb${id}" style="display:none">${opts.map(o => `<li role="option">${o}</li>`).join("")}</ul></div>`;
  const wire = `<script>
    document.querySelectorAll('[aria-haspopup="listbox"]').forEach(b => {
      const lb = document.getElementById(b.getAttribute('aria-controls'));
      b.addEventListener('click', () => { const open = lb.style.display === 'none'; lb.style.display = open ? 'block' : 'none'; b.setAttribute('aria-expanded', String(open)); });
      lb.querySelectorAll('[role=option]').forEach(li => li.addEventListener('click', () => { b.textContent = li.textContent; lb.style.display = 'none'; b.setAttribute('aria-expanded', 'false'); }));
    });</script>`;
  const run = async (pr) => {
    await page.setContent(`<main>${btnList(1, "Citizenship Status *", CIT)}${btnList(2, RACE_Q, RACES, "combobox")}
      ${btnList(3, "Preferred office snack", ["Chips", "Fruit"])}<button>Continue</button></main>${wire}`);
    E.__setAnswerCtx({ resumeText: "x", profile: pr });
    await E.fillFormWithRescan(page, "Stone Leiker", pr, () => {});
    return { cit: (await page.textContent("#b1")).trim(), race: (await page.textContent("#b2")).trim(), snack: (await page.textContent("#b3")).trim() };
  };
  const r1 = await run(STONE);
  check("Citizenship Status -> (a) U.S. Citizen (was left empty)", r1.cit === "(a) U.S. Citizen", r1.cit);
  check("Race/Ethnicity -> Hispanic or Latino, from the Dashboard (was left empty)", r1.race === "Hispanic or Latino", r1.race);
  check("an optional dropdown with no rule is left alone", r1.snack === "Select an option", r1.snack);
  const r2 = await run({ ...STONE, ethnicity: "decline" });
  check("Race/Ethnicity with Decline on the Dashboard -> Not Declared", r2.race === "Not Declared", r2.race);

  log("\n=== The log names a flagged control ===");
  await page.setContent(`<main><span id="l9">Citizenship Status *</span><button id="b9" aria-haspopup="listbox" aria-invalid="true">Select an option</button>
    <div id="e9"><span>Choose an option to continue.</span></div><button>Continue</button></main>`);
  const said = await E.describeFlaggedControls(page);
  check("describes the button-style control", said.some(d => /<button aria-haspopup=listbox/.test(d)), said);
} finally {
  await browser.close();
}

log("\n[SELF-ID + DROPDOWN + MATH TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
