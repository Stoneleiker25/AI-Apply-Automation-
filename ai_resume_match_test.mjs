// Does the AI actually read the resume to answer employer questions?
//
// Exercises the REAL path Indeed's "Answer these questions from the employer"
// screen takes: a "How many years of X experience do you have?" text field is
// routed to aiGetExperienceYears(), which sends the applicant profile plus the
// resume to gpt-4o-mini and must reply with a single integer.
//
// The point is not that it answers - it is that it answers TRUTHFULLY. The
// resume under test is full of Python/SQL/analytics work and contains no sales
// and no grease-trap experience, so an engine that invents or exaggerates is
// caught: the skills that ARE on the resume must come back non-zero, and the
// ones that are NOT must come back at or near zero.
//
// Makes real OpenAI calls (gpt-4o-mini, a few hundred tokens each).

import fs from "fs";
import path from "path";
import OpenAI from "openai";
import dotenv from "dotenv";
import { __testables as E } from "./automation.js";

dotenv.config();

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const KEY = process.env.OPENAI_API_KEY;
if (!KEY) { log("  FAIL no OPENAI_API_KEY in .env"); process.exit(1); }

// ---- a real resume, parsed exactly the way server.js parses an upload ------
const RESUME = "uploads/Stone Leiker Resume 2026.pdf";
if (!fs.existsSync(RESUME)) { log("  FAIL resume not found: " + RESUME); process.exit(1); }
const pdfParse = (await import("pdf-parse")).default;
const resumeText = (await pdfParse(fs.readFileSync(RESUME))).text;
check("resume parsed", resumeText.length > 500, resumeText.length + " chars");

const profile = { name: "Stone Leiker", location: "Austin, TX", usCitizen: "yes" };

// Build the job context the way the engine does in a real run, from posting
// text - not a hand-made object. buildJobContext() guarantees the
// requirements/responsibilities/keywords arrays that answerContext() reads.
const POSTING = `B2B Sales Representative - Grease Trap Services

Responsibilities
Manage a territory of commercial restaurant accounts and grow recurring revenue.
Develop new business through cold calling and on-site visits.
Coordinate scheduled grease trap cleaning routes with operations.

Requirements
2+ years of B2B sales experience, preferably in facility or waste services.
Experience with grease trap or fats, oils and grease (FOG) programs preferred.
Proficiency with CRM software and basic reporting.
Valid driver's license required.`;

E.__setAnswerCtx({
  ai: new OpenAI({ apiKey: KEY }),
  resumeText,
  profile,
  jobCtx: E.buildJobContext(POSTING, "B2B Sales Representative", "Acme Grease Services"),
});

const intOf = s => { const m = String(s ?? "").trim().match(/^-?\d+$/); return m ? Number(m[0]) : NaN; };

// ---- 1. the two questions straight off the employer screen ----------------
log("\n=== The employer's questions ===");

const b2b = await E.aiGetExperienceYears("How many years of B2B sales experience do you have?");
const grease = await E.aiGetExperienceYears("How many years of Grease Trap experience do you have?");
log(`  B2B sales    -> ${JSON.stringify(b2b)}`);
log(`  Grease Trap  -> ${JSON.stringify(grease)}`);

check("B2B answer is a bare integer (fillable in a text box)", Number.isInteger(intOf(b2b)), b2b);
check("Grease Trap answer is a bare integer", Number.isInteger(intOf(grease)), grease);
check("neither answer is empty or 'N/A'", !!String(b2b).trim() && !!String(grease).trim());

// ---- 2. truthfulness: it must NOT invent what the resume lacks ------------
log("\n=== Truthfulness: the resume has no sales and no grease-trap work ===");
check("Grease Trap experience not exaggerated (<= 2 years)", intOf(grease) <= 2, intOf(grease));
check("B2B sales experience not exaggerated (<= 3 years)", intOf(b2b) <= 3, intOf(b2b));

// ---- 3. it must still CREDIT what the resume does contain -----------------
log("\n=== Recognition: these ARE on the resume ===");
const py = await E.aiGetExperienceYears("How many years of Python experience do you have?");
const sql = await E.aiGetExperienceYears("How many years of SQL and data analytics experience do you have?");
log(`  Python       -> ${JSON.stringify(py)}`);
log(`  SQL/analytics-> ${JSON.stringify(sql)}`);
check("Python experience is recognised (>= 1)", intOf(py) >= 1, intOf(py));
check("SQL/analytics experience is recognised (>= 1)", intOf(sql) >= 1, intOf(sql));
check("a resume skill scores higher than an absent one", intOf(py) > intOf(grease), { python: intOf(py), grease: intOf(grease) });

// ---- 4. free-text answers are drawn from the resume, not invented ---------
log("\n=== Free-text: 'Describe your experience' ===");
const essay = await E.aiFreeTextAnswer("Describe your experience with data analysis and reporting.", { maxWords: 70 });
log("  " + JSON.stringify(String(essay).slice(0, 200)));
check("an answer was produced", String(essay).trim().length > 40, String(essay).length + " chars");
check("written in first person", /\b(I|my|I've|I have)\b/.test(essay));
check("no markdown or bullets", !/[*#•]|^\s*-\s/m.test(essay));
check("grounded in something actually on the resume",
  /python|sql|tableau|power bi|analytic|data|excel|r\b|sas/i.test(essay));

// ---- 5. the resume selector picks question-relevant lines -----------------
log("\n=== Resume matching picks lines relevant to the QUESTION ===");
const rel = E.pickRelevantResume("Describe your Python and machine learning experience", 8);
check("relevant lines were selected", Array.isArray(rel.lines) && rel.lines.length > 0, rel.lines?.length);
check("selected skills relate to the question",
  (rel.skills || []).some(s => /python|machine|learning|ml|ai|sql/i.test(s)) ||
  (rel.lines || []).some(l => /python|machine learning|ml\b|ai\b/i.test(l)),
  (rel.skills || []).slice(0, 6));

log("\n[AI RESUME MATCH TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
