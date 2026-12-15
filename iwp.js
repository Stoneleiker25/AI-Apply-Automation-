// Individual Work Plan (IWP) - Form SSA-1370 (03-2017), Ticket to Work.
//
// The IWP comes BEFORE any job applications: the EN meets the Ticketholder,
// fills this plan in, exports the official SSA-1370 PDF and emails it to the
// admin. Once the admin approves it, the plan and the resume are handed to
// Apply (the Saved Clients store) and the RPA run can start.
//
// - Every field mirrors the form: its Part / Section / item number and the
//   form's own wording, and maps to its box on the official PDF (all 140).
// - "Missing" is decided HERE, in form order, by the form's rules: required
//   items, "If yes, explain", and formats the form asks for (MM/DD/YYYY,
//   hourly wage, weekly hours, telephone...). Claude never decides it.
// - Claude drafts from the resume and reads the staff member's answers. The
//   assistant's questions are the exact missing items, asked in form order.
// - The SSN is NEVER stored, never sent to Claude, and never filled by AI:
//   the person types it into the SSN box, and it goes only into the PDF
//   they download. The plan cannot be completed without it.
//
// Records live in data/iwp/<id>.json (data/ is a server volume and
// git-ignored); the resume in uploads/iwp__<id>.<ext>.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import Anthropic from "@anthropic-ai/sdk";

// Same model and settings as resume_autofill.js (the owner's choice).
const MODEL = "claude-sonnet-5-5";
export const FORM_PATH = path.join(process.cwd(), "forms", "ssa-1370.pdf");
// The official form. forms/ssa-1370.pdf is a copy of this exact file; the
// server compares the two once a day so staff can see they still match.
export const FORM_URL = "https://yourtickettowork.ssa.gov/Assets/docs/information-center/forms/form-ssa-1370.pdf";
let formCheck = { state: "not checked yet" };
export const formCheckStatus = () => formCheck;
export async function checkOfficialForm() {
  const sha = b => crypto.createHash("sha256").update(b).digest("hex");
  try {
    const r = await fetch(FORM_URL, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error("ssa.gov answered " + r.status);
    const same = sha(Buffer.from(await r.arrayBuffer())) === sha(fs.readFileSync(FORM_PATH));
    formCheck = { state: same ? "same" : "different", checkedAt: Date.now() };
    if (!same) console.error("[iwp] the SSA-1370 at " + FORM_URL + " is no longer the same file as forms/ssa-1370.pdf");
  } catch (e) {
    formCheck = { state: "unreachable", checkedAt: Date.now(), error: e.message };
  }
  return formCheck;
}
const DIR = path.join(process.cwd(), "data", "iwp");
const EN_FILE = path.join(DIR, "_en_defaults.json");

let client = null;
function getClient() {
  if (!client && process.env.ANTHROPIC_API_KEY) client = new Anthropic();
  return client;
}
export const aiAvailable = () => !!getClient();
// Tests only: a stand-in for the Anthropic client.
export function _setClientForTest(c) { client = c; }

// ---------------------------------------------------------------------------
// The form, in the form's own order and words.
//   type: text | email | tel | date | textarea | radio | yesno | check | ssn
//   ref:  where it is on SSA-1370
//   pdf:  PDF text field name, or for radio/yesno { option: checkboxName }
//   req:  needed before the plan can be completed
//   why:  id of the explanation that becomes required (yesno: when the
//         answer equals whyOn; check: when ticked)
//   ask:  the assistant's plain-language question
//   grp:  items asked together in one question
//   ai:   Claude may draft this from the resume
//   en:   Employment Network detail, remembered as the team default
//   fmt:  format rule (see FORMATS)
// ---------------------------------------------------------------------------
// The Employment Network never changes: every IWP is for this EN.
export const FIXED_EN = { en_name: "Deaf Employment & Advocacy Firm", en_address: "2141 Country Brook Drive, Weatherford, Texas 76086" };

const P1 = "Part One", S1 = "Part Two, Section 1", S2 = "Part Two, Section 2", S3 = "Part Two, Section 3", S4 = "Part Two, Section 4", P3 = "Part Three";
const yes = (y, n) => ({ yes: y, no: n });

const SERVICES_SHORT = [
  ["svc_benefits", "Career Planning: Benefits counseling", "supports_career1-1"],
  ["svc_goals", "Career Planning: Goal setting", "supports_career2-1"],
  ["svc_coaching", "Career Planning: Job coaching", "supports_career3-1"],
  ["svc_development", "Career Planning: Job development", "supports_career4-1"],
  ["svc_training", "Career Planning: Training (specify)", "supports_career5-1"],
  ["svc_career_other", "Career Planning: Other (specify)", "supports_career6-1"],
  ["svc_search", "Job Placement Assistance: Job search", "supports_placement1-1"],
  ["svc_accommodation", "Job Placement Assistance: Job accommodation", "supports_placement2-1"],
  ["svc_placement", "Job Placement Assistance: Job placement", "supports_placement3-1"],
  ["svc_placement_other", "Job Placement Assistance: Other (specify)", "supports_placement4-1"],
];
const SERVICES_LONG = [
  ["lt_followup", "Regular follow-up with Ticketholder (mandatory)", "supports_long1-1"],
  ["lt_retention", "Job stabilization and retention", "supports_long2-1"],
  ["lt_advancement", "Career advancement counseling", "supports_long3-1"],
  ["lt_other", "Other (specify)", "supports_long4-1"],
];
const svc = ([id, label, pdf], ref, group, extra = {}) => [
  { id, label, type: "check", pdf, why: id + "_why", ref, group, ...extra },
  { id: id + "_why", label: "Explain how \"" + label.replace(/^.*: /, "") + "\" contributes to the " + (group === "lt" ? "long-term goal" : "goal (short-term service)"), type: "textarea", pdf: pdf + "-1", sub: true, ref, write: true,
    ask: "How will \"" + label.replace(/^.*: /, "") + "\" help the Ticketholder reach the " + (group === "lt" ? "long-term goal" : "goal") + "? (for the staff member)", grp: id },
];

export const MAX_JOBS = 9;
const HISTORY_COLS = [
  ["employer", "Employer", "history_employer"],
  ["title", "Job Title", "history_title"],
  ["start", "Start Date (MM/DD/YYYY)", "history_start"],
  ["end", "End Date (MM/DD/YYYY or Present)", "history_date"],
  ["wage", "Hourly Wage ($)", "history_wage"],
  ["hours", "Weekly Hours", "history_hours"],
];
export const historyId = (n, col) => "h" + n + "_" + col;

export const SECTIONS = [
  {
    title: "Part One: Employment Network and Ticketholder Contact Information",
    sub: "1. Employment Network",
    note: "Your organization's details (the EN). Name and address are the same for every client; the rest is saved once as the team default.",
    fields: [
      { id: "en_name", ref: P1 + ", item 1", label: "1. Employment Network Name", type: "text", pdf: "en_name", req: true, en: true, fixed: FIXED_EN.en_name, grp: "en", ask: "the Employment Network (EN) name" },
      { id: "en_duns", ref: P1 + ", item 1", label: "DUNS", type: "text", fmt: "duns", pdf: "employment_duns", en: true },
      { id: "en_address", ref: P1 + ", item 1", label: "Address (EN)", type: "text", pdf: "employment_address", req: true, en: true, fixed: FIXED_EN.en_address, grp: "en", ask: "the EN's address" },
      { id: "en_phone", ref: P1 + ", item 1", label: "Telephone (EN, including area code)", type: "tel", pdf: "employment_phone", req: true, en: true, fmt: "phone", grp: "en", ask: "the EN's telephone number" },
      { id: "en_email", ref: P1 + ", item 1", label: "Email (EN)", type: "email", pdf: "employment_email", en: true, fmt: "email" },
      { id: "en_model", ref: P1 + ", item 1", label: "Business Model (Select one Ticketholder service model)", type: "radio", req: true, en: true, grp: "en", ask: "the EN's business model",
        options: [["traditional", "Traditional Services"], ["consumer", "Consumer Directed Services"], ["employer", "Employer or Employer Agent"], ["administrative", "Administrative"]],
        pdf: { traditional: "employment_model-1", consumer: "employment_model-2", employer: "employment_model-3", administrative: "employment_model-4" } },
    ],
  },
  {
    title: "Part One: Employment Network and Ticketholder Contact Information",
    sub: "2. Ticketholder",
    fields: [
      { id: "th_name", ref: P1 + ", item 2", label: "2. Ticketholder's Name", type: "text", pdf: "ticketholder_name", req: true, ai: true, grp: "th", ask: "the Ticketholder's full name" },
      { id: "ssn", ref: P1 + ", item 2", label: "SSN", type: "ssn", pdf: "ticketholder_ssn", req: true },
      { id: "th_street", ref: P1 + ", item 2", label: "Address - street", type: "text", req: true, ai: true, grp: "th_addr", ask: "street address" },
      { id: "th_city", ref: P1 + ", item 2", label: "Address - city", type: "text", req: true, ai: true, grp: "th_addr", ask: "city" },
      { id: "th_state", ref: P1 + ", item 2", label: "Address - state (2 letters)", type: "text", req: true, ai: true, fmt: "state", grp: "th_addr", ask: "state" },
      { id: "th_zip", ref: P1 + ", item 2", label: "Address - ZIP code", type: "text", req: true, ai: true, fmt: "zip", grp: "th_addr", ask: "ZIP code" },
      { id: "th_phone", ref: P1 + ", item 2", label: "Telephone (including area code)", type: "tel", pdf: "ticketholder_phone", req: true, ai: true, fmt: "phone", grp: "th", ask: "the Ticketholder's telephone number" },
      { id: "th_email", ref: P1 + ", item 2", label: "Email", type: "email", pdf: "ticketholder_email", ai: true, fmt: "email" },
      { id: "target_roles", ref: "Used by Apply (not on the form)", label: "Jobs to apply for (comma separated - used by Apply, not printed on the form)", type: "text", req: true, ai: true, app: true, grp: "target", ask: "which jobs to apply for (1-3 job titles)" },
    ],
  },
  {
    title: "Part One: Employment Network and Ticketholder Contact Information",
    sub: "3. Ticketholder's Alternate Contact (optional)",
    fields: [
      { id: "alt_name", ref: P1 + ", item 3", label: "3. Ticketholder's Alternate Contact Name", type: "text", pdf: "ticketholder_alternate_name" },
      { id: "alt_relation", ref: P1 + ", item 3", label: "Relationship to Ticketholder", type: "text", pdf: "ticketholder_alternate_relation" },
      { id: "alt_address", ref: P1 + ", item 3", label: "Address", type: "text", pdf: "ticketholder_alternate_address" },
      { id: "alt_phone", ref: P1 + ", item 3", label: "Telephone (including area code)", type: "tel", pdf: "ticketholder_alternate_phone", fmt: "phone" },
      { id: "alt_email", ref: P1 + ", item 3", label: "Email", type: "email", pdf: "ticketholder_alternate_email", fmt: "email" },
    ],
  },
  {
    title: "Part Two: Documentation of EN-Ticketholder Discussion",
    sub: "Section 1: Discussion Arrangement",
    fields: [
      { id: "disc_date", ref: S1 + ", item 1", label: "1. Date of Discussion", type: "date", pdf: "discussion_date", req: true, grp: "disc", ask: "the date of this discussion" },
      { id: "disc_modality", ref: S1 + ", item 2", label: "2. Discussion Modality", type: "radio", req: true, grp: "disc", ask: "how the discussion happened",
        options: [["face", "Face to Face"], ["phone", "Telephone"], ["other", "Other (Explain)"]],
        pdf: { face: "discussion_modality-1", phone: "discussion_modality-2", other: "discussion_modality-3" },
        why: "disc_other", whyOn: "other" },
      { id: "disc_other", ref: S1 + ", item 2", label: "Other - explain", type: "text", pdf: "discussion_modality-3-1", sub: true, grp: "disc", ask: "how the discussion happened (Other)" },
      { id: "disc_location", ref: S1 + ", item 3", label: "3. Location", type: "text", pdf: "discussion_location", req: true, grp: "disc2", ask: "where the discussion took place" },
      { id: "disc_duration", ref: S1 + ", item 4", label: "4. Duration", type: "text", pdf: "discussion_duration", req: true, grp: "disc2", ask: "how long the discussion lasted" },
      { id: "disc_interviewer", ref: S1 + ", item 5", label: "5. Name and Position of EN Interviewer", type: "text", pdf: "discussion_interviewer", req: true, grp: "disc2", ask: "the EN interviewer's name and position" },
    ],
  },
  {
    title: "Part Two: Documentation of EN-Ticketholder Discussion",
    sub: "Section 2: Ticketholder's Recent Work History",
    note: "1. Check all that apply. 2. List all work and earnings during the last 18 months (most recent employer first). Dates MM/DD/YYYY.",
    fields: [
      { id: "wh_current", ref: S2 + ", item 1", label: "Currently working", type: "check", pdf: "history_earnings1", group: "wh", ai: true },
      { id: "wh_none", ref: S2 + ", item 1", label: "No earnings in the past 18 months", type: "check", pdf: "history_earnings2", group: "wh" },
      { id: "wh_prior_month", ref: S2 + ", item 1", label: "Earnings in the month prior to the month Ticket assigned", type: "check", pdf: "history_earnings3", group: "wh" },
      { id: "wh_3of6", ref: S2 + ", item 1", label: "Earnings in 3 of the past 6 months", type: "check", pdf: "history_earnings4", group: "wh" },
      { id: "wh_6of12", ref: S2 + ", item 1", label: "Earnings in 6 of the past 12 months", type: "check", pdf: "history_earnings5", group: "wh" },
      { id: "wh_12of18", ref: S2 + ", item 1", label: "Earnings in 12 of the past 18 months", type: "check", pdf: "history_earnings6", group: "wh" },
    ],
    history: true,
  },
  {
    title: "Part Two: Documentation of EN-Ticketholder Discussion",
    sub: "Section 3: Ticketholder's Employment Goals",
    note: "Written by you with the Ticketholder, in your own words. Rough notes are fine: the ✨ buttons under each box (or the AI assistant) turn them into clear, professional sentences for you to check.",
    fields: [
      { id: "goal_long", ref: S3 + ", item 2", label: "2. Describe long-term goal", type: "textarea", pdf: "goals_long", req: true, write: true, grp: "goal_long", ask: "the long-term goal" },
      { id: "exp_long", ref: S3 + ", item 3", label: "3. Has the Ticketholder's previous employment provided any experience relative to the achievement of the Long-term goal above?", type: "yesno", req: true,
        pdf: yes("goals_achieve2-1", "goals_achieve2-2"), why: "exp_long_why", whyOn: "yes", grp: "exp_long", ask: "Has previous employment given experience toward the LONG-term goal? (Yes/No)" },
      { id: "exp_long_why", ref: S3 + ", item 3", label: "If \"Yes\" please explain (long-term goal)", type: "textarea", pdf: "goals_achieve2-1-1", sub: true, write: true, grp: "exp_long", ask: "what experience helps the long-term goal" },
      // Only the long-term items are used: the short-term goal (item 1) and
      // the short-term parts of items 3 and 4 are left out by the EN's choice
      // and stay blank on the PDF.
      // Item 4 is always answered with a written paragraph (no Yes/No in the
      // app). On the PDF the paragraph goes in the explanation box and "Yes"
      // is ticked for it.
      { id: "sup_long_why", ref: S3 + ", item 4", label: "4. Additional supports and services the Ticketholder requires to achieve the Long-term goal above (write a paragraph)", type: "textarea", req: true, fmt: "paragraph", write: true,
        pdf: "goals_support2-1-1", tickWhenFilled: "goals_support2-1", grp: "sup_long_why",
        ask: "Please write a paragraph on the additional supports and services the Ticketholder requires to achieve the LONG-term goal (what is needed, who provides it and how it helps). (for the staff member)" },
    ],
  },
  {
    title: "Part Two: Documentation of EN-Ticketholder Discussion",
    sub: "Section 4: EN Supports and Services",
    note: "1. Short-term (Initial Job Acquisition) and 2. Long-term (Ongoing Employment Support): check all blocks that apply and explain how each service contributes to the goal. Written by you - the ✨ buttons (or the AI assistant) help with the wording.",
    fields: [
      ...SERVICES_SHORT.flatMap(s => svc(s, S4 + ", item 1", "svc")),
      ...SERVICES_LONG.flatMap(s => svc(s, S4 + ", item 2", "lt", s[0] === "lt_followup" ? { mandatory: true } : {})),
      { id: "direct", ref: S4 + ", item 3", label: "3. Will the EN directly provide the supports and services above?", type: "yesno", req: true,
        pdf: yes("supports_direct1-1", "supports_direct1-2"), why: "providers", whyOn: "no", grp: "direct", ask: "Will the EN directly provide the supports and services above? (Yes/No - for the staff member)" },
      { id: "providers", ref: S4 + ", item 4", label: "4. If known, list the names of the provider(s) to whom you will refer the Ticketholder, along with the services provided", type: "textarea", pdf: "supports_direct1-2-1", sub: true, write: true, grp: "direct", ask: "the provider(s) the Ticketholder will be referred to, and their services" },
      { id: "coord", ref: S4 + ", item 5", label: "5. Will the EN coordinate or arrange for medical and/or related health services to the Ticketholder?", type: "yesno", req: true,
        pdf: yes("supports_coordinate1-1", "supports_coordinate1-2"), why: "coord_why", whyOn: "yes", grp: "coord", ask: "Will the EN coordinate or arrange medical and/or related health services? (Yes/No - for the staff member)" },
      { id: "coord_why", ref: S4 + ", item 5", label: "If \"Yes,\" please explain", type: "textarea", pdf: "supports_coordinate1-1-1", sub: true, write: true, grp: "coord", ask: "which medical/health services the EN will coordinate" },
    ],
  },
  {
    title: "Part Three: IWP Terms and Conditions",
    note: "Terms 1-14 are printed on the form. The Ticketholder and the EN Representative sign by hand on the exported PDF.",
    fields: [
      { id: "terms_other", ref: P3 + ", item 15", label: "15. Are there any other terms and conditions relating to the implementation and administration of this IWP?", type: "yesno", req: true,
        pdf: yes("terms_other-1", "terms_other-2"), why: "terms_text", whyOn: "yes", grp: "terms", ask: "Are there any other terms and conditions for this IWP? (Yes/No)" },
      { id: "terms_text", ref: P3 + ", item 15", label: "If \"Yes,\" list additional terms and conditions", type: "textarea", pdf: "terms_other-1-1", sub: true, grp: "terms", ask: "the additional terms and conditions" },
      { id: "th_sign_date", ref: P3 + ", signatures", label: "Date signed by Ticketholder (optional - can be written by hand)", type: "date", pdf: "ticketholder_date" },
      { id: "rep_sign_date", ref: P3 + ", signatures", label: "Date signed by EN Representative (optional - can be written by hand)", type: "date", pdf: "representative_date" },
    ],
  },
];

const ALL = SECTIONS.flatMap(s => s.fields);
const BY_ID = new Map(ALL.map(f => [f.id, f]));
const HIST_FMT = { start: "date", end: "enddate", wage: "money", hours: "hours" };
const HISTORY_FIELDS = [];
for (let n = 1; n <= MAX_JOBS; n++) {
  for (const [col, label, pdf] of HISTORY_COLS) {
    HISTORY_FIELDS.push({ id: historyId(n, col), ref: S2 + ", item 2", label: "Job " + n + " - " + label, type: "text", pdf: pdf + n, hist: n, col, fmt: HIST_FMT[col], grp: "job" + n });
  }
}
for (const f of HISTORY_FIELDS) BY_ID.set(f.id, f);
export const fieldById = id => BY_ID.get(id);
export const EN_IDS = ALL.filter(f => f.en).map(f => f.id);

export function schema() {
  return { sections: SECTIONS, historyCols: HISTORY_COLS.map(([col, label]) => ({ col, label })), maxJobs: MAX_JOBS };
}

// ---------------------------------------------------------------------------
// SSN: never stored, never sent to AI.
// ---------------------------------------------------------------------------
const SSN_RE = /\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/;
export const looksLikeSSN = s => SSN_RE.test(String(s || ""));
export function normalizeSSN(s) {
  const d = String(s || "").replace(/\D/g, "");
  if (d.length !== 9) return null;
  // Never-issued numbers (000/666/9xx area, 00 group, 0000 serial).
  if (/^(000|666|9)/.test(d) || d.slice(3, 5) === "00" || d.slice(5) === "0000") return null;
  return d.slice(0, 3) + "-" + d.slice(3, 5) + "-" + d.slice(5);
}

// ---------------------------------------------------------------------------
// Formats the form asks for. tidy() fixes what can be fixed safely (it never
// invents a missing part, e.g. a day); check() says what is still wrong.
// ---------------------------------------------------------------------------
const STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP".split(" "));
const MDY_RE = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/;
const pad = n => String(n).padStart(2, "0");
function validMDY(m, d, y) {
  const dt = new Date(+y, +m - 1, +d);
  return dt.getFullYear() === +y && dt.getMonth() === +m - 1 && dt.getDate() === +d;
}
const FORMATS = {
  phone: {
    tidy: v => { let d = v.replace(/\D/g, ""); if (d.length === 11 && d[0] === "1") d = d.slice(1); return d.length === 10 ? d.slice(0, 3) + "-" + d.slice(3, 6) + "-" + d.slice(6) : v; },
    check: v => /^\d{3}-\d{3}-\d{4}$/.test(v) ? null : "needs a 10-digit phone number with area code",
  },
  // A DUNS is 9 digits like an SSN, so a plain one was refused as an SSN.
  // Kept in the usual DUNS style 12-345-6789; 123-45-6789 is still refused.
  duns: { tidy: v => /^\d{9}$/.test(v) ? v.slice(0, 2) + "-" + v.slice(2, 5) + "-" + v.slice(5) : v, check: () => null },
  email: { tidy: v => v, check: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : "is not a valid email address" },
  state: { tidy: v => v.toUpperCase(), check: v => STATES.has(v) ? null : "needs the 2-letter state (e.g. TX)" },
  zip: { tidy: v => v, check: v => /^\d{5}(-\d{4})?$/.test(v) ? null : "needs a 5-digit ZIP code" },
  date: {
    tidy: v => { const m = MDY_RE.exec(v); return m ? pad(m[1]) + "/" + pad(m[2]) + "/" + m[3] : v; },
    check: v => { const m = MDY_RE.exec(v); if (m && validMDY(m[1], m[2], m[3])) return null; return /^\d{1,2}\/\d{4}$/.test(v) ? "needs the exact day - the form asks for MM/DD/YYYY" : "needs a date as MM/DD/YYYY"; },
  },
  enddate: {
    tidy: v => /^(present|current|now|ongoing|today)$/i.test(v) ? "Present" : FORMATS.date.tidy(v),
    check: v => v === "Present" ? null : FORMATS.date.check(v),
  },
  money: {
    tidy: v => { const m = /^\$?\s*(\d+(?:\.\d{1,2})?)\s*(\/\s*(hr|hour)|per hour|an hour|hourly)?$/i.exec(v.replace(/,/g, "")); return m ? m[1] : v; },
    check: v => /^\d+(\.\d{1,2})?$/.test(v) && +v > 0 && +v < 1000 ? null : "needs an hourly wage in dollars (e.g. 15.50)",
  },
  paragraph: {
    tidy: v => v.replace(/[ \t]+/g, " ").trim(),
    check: v => v.split(/\s+/).filter(Boolean).length >= 15 ? null : "needs a written paragraph (a few full sentences), not a short answer",
  },
  hours: {
    tidy: v => { const m = /^(\d+(?:\.\d+)?)\s*(hrs?|hours?)?(\s*(per|a|\/)\s*(week|wk))?$/i.exec(v); return m ? m[1] : v; },
    check: v => /^\d+(\.\d+)?$/.test(v) && +v > 0 && +v <= 168 ? null : "needs the number of hours per week (e.g. 40)",
  },
};
export function formatProblem(id, v) {
  const f = BY_ID.get(id);
  if (!f || !f.fmt || v == null || String(v).trim() === "") return null;
  return FORMATS[f.fmt].check(String(v).trim());
}

// Cleans values coming from the browser or from Claude. Unknown ids, the SSN,
// and anything that looks like an SSN in free text are dropped.
export function cleanValues(obj) {
  const out = {};
  for (const [id, raw] of Object.entries(obj || {})) {
    const f = BY_ID.get(id);
    if (!f || f.type === "ssn" || f.fixed) continue;
    let v = raw == null ? "" : String(raw).trim();
    if (f.type === "check") v = /^(1|true|yes|on)$/i.test(v) ? "1" : "";
    else if (f.type === "radio" || f.type === "yesno") {
      const opts = f.type === "yesno" ? ["yes", "no"] : f.options.map(o => o[0]);
      v = v.toLowerCase();
      if (v && !opts.includes(v)) continue;
    } else if (f.type === "date") {
      const m = MDY_RE.exec(v);
      if (m && validMDY(m[1], m[2], m[3])) v = m[3] + "-" + pad(m[1]) + "-" + pad(m[2]);
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) continue;
    } else {
      if (f.fmt && v) v = FORMATS[f.fmt].tidy(v);
      // An SSN typed into the wrong box is not saved (dates, ZIP+4 and
      // phone numbers can look alike, so those are checked by format).
      if (looksLikeSSN(v) && !["date", "enddate", "phone"].includes(f.fmt) && !(f.fmt === "zip" && /^\d{5}-\d{4}$/.test(v))) continue;
    }
    out[id] = v.slice(0, 3000);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Earnings boxes (Section 2, item 1) worked out from the job chart.
// "Earnings in the month prior to the month Ticket assigned" needs the Ticket
// assignment date, which is not on the form, so it is never ticked here.
// Returns null when a date in the chart cannot be read.
// ---------------------------------------------------------------------------
function monthIndex(s) {
  let m = MDY_RE.exec(s || "");
  if (m) return +m[3] * 12 + (+m[1] - 1);
  m = /^(\d{1,2})\/(\d{4})$/.exec(s || "");
  return m ? +m[2] * 12 + (+m[1] - 1) : null;
}
export function deriveEarnings(v, refISO) {
  const ref = /^\d{4}-\d{2}-\d{2}$/.test(refISO || "") ? refISO : (/^\d{4}-\d{2}-\d{2}$/.test(v.disc_date || "") ? v.disc_date : new Date().toISOString().slice(0, 10));
  const now = +ref.slice(0, 4) * 12 + (+ref.slice(5, 7) - 1);
  const worked = new Set();
  let current = false, rows = 0;
  for (let n = 1; n <= MAX_JOBS; n++) {
    if (!v[historyId(n, "employer")]) continue;
    rows++;
    const s = monthIndex(v[historyId(n, "start")]);
    const endRaw = v[historyId(n, "end")];
    const e = endRaw === "Present" ? now : monthIndex(endRaw);
    if (s == null || e == null) return null;
    if (endRaw === "Present") current = true;
    for (let k = Math.max(s, now - 18); k <= Math.min(e, now); k++) worked.add(k);
  }
  const past = k => { let c = 0; for (let i = 1; i <= k; i++) if (worked.has(now - i)) c++; return c; };
  return {
    wh_current: current ? "1" : "",
    wh_none: rows === 0 || past(18) === 0 && !current ? "1" : "",
    wh_3of6: past(6) >= 3 ? "1" : "",
    wh_6of12: past(12) >= 6 ? "1" : "",
    wh_12of18: past(18) >= 12 ? "1" : "",
  };
}

// ---------------------------------------------------------------------------
// What is still missing, in form order. ssnGiven: whether the SSN box is
// filled (only the browser knows). Each item: { id, label, ref, section, problem }
// ---------------------------------------------------------------------------
const filled = (v, id) => v[id] != null && String(v[id]).trim() !== "";
export function missing(v, { ssnGiven = false } = {}) {
  const out = [];
  const add = (id, problem, label) => {
    const f = BY_ID.get(id) || {};
    out.push({ id, label: label || f.label || id, ref: f.ref || "", problem: problem || "missing", section: f.ref || "" });
  };
  const fmt = id => { const p = formatProblem(id, v[id]); if (p) add(id, p); };
  for (const s of SECTIONS) {
    for (const f of s.fields) {
      if (f.fixed) continue;
      if (f.type === "ssn") { if (!ssnGiven) add(f.id, "must be typed by the person - never by AI"); continue; }
      if (f.req && !filled(v, f.id)) add(f.id);
      else fmt(f.id);
      if (f.mandatory && v[f.id] !== "1") add(f.id, "must be ticked (mandatory on the form)");
      if (f.why) {
        const on = f.type === "check" ? v[f.id] === "1" : (v[f.id] || "") === f.whyOn;
        if (on && !filled(v, f.why)) add(f.why);
      }
    }
    if (s.fields.some(f => f.group === "svc") && !s.fields.some(f => f.group === "svc" && v[f.id] === "1")) {
      add("svc_search", "tick at least one short-term service", "Section 4, item 1: Short-term (Initial Job Acquisition) services");
    }
    if (s.fields.some(f => f.group === "wh") && !s.fields.some(f => f.group === "wh" && v[f.id] === "1")) {
      add("wh_current", "tick at least one box", "Section 2, item 1: Check all that apply");
    }
    if (s.history) {
      const rows = [];
      for (let n = 1; n <= MAX_JOBS; n++) if (HISTORY_COLS.some(([c]) => filled(v, historyId(n, c)))) rows.push(n);
      if (!rows.length && v.wh_none !== "1") add(historyId(1, "employer"), "list each job in the last 18 months, or tick \"No earnings in the past 18 months\"", "Section 2, item 2: Work and earnings in the last 18 months");
      for (const n of rows) for (const [c, label] of HISTORY_COLS) {
        const id = historyId(n, c), who = "Job " + n + " (" + (v[historyId(n, "employer")] || "employer?") + ") - " + label;
        if (!filled(v, id)) add(id, "missing", who);
        else { const p = formatProblem(id, v[id]); if (p) add(id, p, who); }
      }
      const d = deriveEarnings(v);
      if (d && v.wh_none === "1" && rows.length && (d.wh_3of6 || d.wh_current)) add("wh_none", "is ticked, but the chart shows earnings in the past 18 months");
      if (d && v.wh_current === "1" && !d.wh_current && rows.length) add("wh_current", "is ticked, but no job in the chart ends \"Present\"");
    }
  }
  return out;
}

// The next question: the first missing item and the other missing items of
// the same group (up to 4), in form order.
export function nextQuestion(v, { ssnGiven = false } = {}) {
  const miss = missing(v, { ssnGiven }).filter(m => m.id !== "ssn");
  if (!miss.length) {
    return { ids: [], total: 0, text: ssnGiven ? "Everything on the SSA-1370 is filled in. Export the PDF."
      : "Everything is filled in except the SSN. Please have the Ticketholder type it themselves into the SSN box - then export the PDF." };
  }
  const first = miss[0], f0 = BY_ID.get(first.id) || {};
  const grp = f0.grp;
  const group = grp ? miss.filter(m => (BY_ID.get(m.id) || {}).grp === grp).slice(0, 4) : [first];
  if (!group.includes(first)) group.unshift(first);
  const fs0 = group.map(m => BY_ID.get(m.id) || {});
  const ask = (m, f) => {
    const base = f.hist ? f.label.replace(/^Job \d+ - /, "").replace(/\s*\(.*\)$/, "").toLowerCase() : (f.ask || m.label);
    return m.problem && m.problem !== "missing" ? base + " (" + m.problem + ")" : base;
  };
  let text;
  if (f0.hist) {
    const n = f0.hist, emp = v[historyId(n, "employer")];
    const parts = group.map((m, i) => ask(m, fs0[i]));
    text = (emp ? "Job " + n + " - " + emp + (v[historyId(n, "title")] ? " (" + v[historyId(n, "title")] + ")" : "") + ": what is the " : "Job " + n + ": what is the ") + join(parts) + "?";
  } else if (group.length === 1 && (f0.type === "yesno" || f0.type === "radio") && first.problem === "missing") {
    text = f0.ask.replace(/\s*\(Yes\/No[^)]*\)/, "") + (f0.type === "radio" ? ": " + f0.options.map(o => o[1]).join(", ") + "?" : "");
    if (!/\?$/.test(text)) text += "?";
  } else if (group.length === 1 && /\?|^Please /.test(f0.ask || "")) {
    text = ask(first, f0);
  } else {
    text = "Please give " + join(group.map((m, i) => ask(m, fs0[i]))) + ".";
  }
  return {
    ids: group.map(m => m.id), total: miss.length, ref: first.ref,
    text: first.ref ? "[" + first.ref + "] " + text : text,
    options: group.length === 1 && (f0.type === "yesno" || f0.type === "radio") ? (f0.type === "yesno" ? [["yes", "Yes"], ["no", "No"]] : f0.options) : null,
  };
}
const join = a => a.length <= 1 ? (a[0] || "") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------
function ensureDir() { fs.mkdirSync(DIR, { recursive: true }); }
const fileOf = id => path.join(DIR, String(id).replace(/[^a-f0-9]/gi, "") + ".json");
export const newId = () => crypto.randomBytes(8).toString("hex");

export function save(rec) {
  ensureDir();
  rec.updatedAt = Date.now();
  const tmp = fileOf(rec.id) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 1));
  fs.renameSync(tmp, fileOf(rec.id));
  return rec;
}
export function load(id) {
  try { return JSON.parse(fs.readFileSync(fileOf(id), "utf8")); } catch { return null; }
}
export function list(owner) {
  ensureDir();
  const out = [];
  for (const f of fs.readdirSync(DIR)) {
    if (!/^[a-f0-9]+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
      if (owner && r.owner !== owner) continue;
      out.push(summary(r));
    } catch {}
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}
export function remove(id) {
  try { fs.unlinkSync(fileOf(id)); return true; } catch { return false; }
}
export function summary(r) {
  return {
    id: r.id, name: (r.values && r.values.th_name) || "(no name yet)", status: r.status,
    createdBy: r.createdBy, createdAt: r.createdAt, updatedAt: r.updatedAt,
    exportedAt: r.exportedAt || null, sentAt: r.sentAt || null, approvedAt: r.approvedAt || null,
    approvedBy: r.approvedBy || null, transferredAt: r.transferredAt || null,
    resume: r.resume ? r.resume.originalName : null,
    missing: missing(r.values || {}, { ssnGiven: true }).length,
  };
}
// How much of the form was filled for the staff member (resume, saved EN
// details, meeting defaults) versus typed by hand or still to do.
export function fillStats(rec) {
  const v = rec.values || {};
  const has = id => v[id] != null && String(v[id]).trim() !== "";
  const auto = new Set([...(rec.aiFilled || []), ...(rec.prefilled || []), ...EN_IDS].filter(has));
  for (const id of Object.keys(FIXED_EN)) auto.add(id);
  const answered = Object.keys(v).filter(id => has(id) && BY_ID.has(id));
  const typed = answered.filter(id => !auto.has(id)).length;
  const left = missing(v, { ssnGiven: true }).length;
  const total = auto.size + typed + left;
  return { auto: auto.size, typed, left, pct: total ? Math.round(100 * auto.size / total) : 0 };
}
export function log(rec, who, event) {
  rec.log = rec.log || [];
  rec.log.push({ t: Date.now(), who, event });
  if (rec.log.length > 200) rec.log = rec.log.slice(-200);
}

export function enDefaults() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(EN_FILE, "utf8")) || {}; } catch {}
  return { ...saved, ...FIXED_EN };
}

// What every new IWP starts with, so staff do not type it each time. Each
// one is outlined for the staff member to check with the client.
//   - meeting: today, face to face, at the EN office
//   - the staff member's own name/position and usual meeting length (from
//     their last IWP)
//   - the answers almost every IWP has (EN provides the services itself, no
//     medical coordination, no extra terms, mandatory follow-up ticked)
const STAFF_FILE = path.join(DIR, "_staff_defaults.json");
const STAFF_IDS = ["disc_interviewer", "disc_duration"];
function readStaff() { try { return JSON.parse(fs.readFileSync(STAFF_FILE, "utf8")) || {}; } catch { return {}; } }
export function rememberStaff(user, values) {
  if (!user || !values) return;
  const all = readStaff(), mine = { ...(all[user] || {}) };
  let changed = false;
  for (const id of STAFF_IDS) if (values[id] && values[id] !== mine[id]) { mine[id] = values[id]; changed = true; }
  if (!changed) return;
  all[user] = mine;
  ensureDir();
  fs.writeFileSync(STAFF_FILE, JSON.stringify(all, null, 1));
}
export function newPlanDefaults(user) {
  const mine = readStaff()[user] || {};
  return {
    disc_date: today(), disc_modality: "face", disc_location: FIXED_EN.en_name + ", " + FIXED_EN.en_address,
    ...mine,
    lt_followup: "1", direct: "yes", coord: "no", terms_other: "no",
  };
}
export function saveEnDefaults(values) {
  ensureDir();
  const out = {};
  for (const id of EN_IDS) if (values[id]) out[id] = values[id];
  fs.writeFileSync(EN_FILE, JSON.stringify(out, null, 1));
  return out;
}

// ---------------------------------------------------------------------------
// The official PDF, filled. The SSN goes in here and nowhere else.
// ---------------------------------------------------------------------------
const toMDY = v => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ""); return m ? m[2] + "/" + m[3] + "/" + m[1] : (v || ""); };
// Text has to FIT its box on the printed form. The form's boxes use a fixed
// 10 pt font, and some are only 3 lines tall, so longer text is set smaller
// (down to 6 pt). What still does not fit is reported (overflow) so the
// staff member can shorten it - nothing is cut off silently.
const MIN_PT = 6, MAX_PT = 10;
function linesNeeded(font, text, size, width) {
  let lines = 0;
  for (const para of String(text).split(/\r?\n/)) {
    let line = "";
    lines++;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? line + " " + word : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) lines++;
      line = word;
    }
  }
  return lines;
}
function fitSize(font, text, field) {
  const r = field.acroField.getWidgets()[0].getRectangle();
  const w = r.width - 6, h = r.height - 4;
  for (let size = MAX_PT; size >= MIN_PT; size -= 0.5) {
    const fits = field.isMultiline()
      ? linesNeeded(font, text, size, w) * font.heightAtSize(size) * 1.05 <= h
      : !/\n/.test(text) && font.widthOfTextAtSize(String(text), size) <= w;
    if (fits) return size;
  }
  return null;
}

// The form's font prints Western letters only. One other character anywhere (an
// emoji, an arrow, a Word non-breaking hyphen, "Nguyễn") used to make the whole
// export fail. Look-alikes are swapped, accents the font lacks are dropped
// (Nguyễn -> Nguyen), symbols are left out. Letters with no Western form
// (Chinese, Arabic, Cyrillic...) are returned in `bad`: the staff member must
// type them in English letters - they are never dropped silently.
const SWAP = { "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2015": "-", "\u2212": "-", "\u2192": "->", "\u2190": "<-", "\u2265": ">=", "\u2264": "<=",
  "\u2260": "not equal to", "\u2032": "'", "\u2033": '"', "\u02bc": "'", "\u25cf": "\u2022", "\u25aa": "\u2022", "\u25cb": "\u2022", "\u2713": "", "\u2714": "",
  "\u0141": "L", "\u0142": "l", "\u0110": "D", "\u0111": "d", "\u0131": "i", "\u0126": "H", "\u0127": "h" };
export function printableText(text, canPrint) {
  let out = "", bad = "";
  const src = String(text || "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/[\t\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
  for (const ch of src) {
    if (ch === "\n" || canPrint(ch)) { out += ch; continue; }
    if (ch in SWAP) { out += SWAP[ch]; continue; }
    const plain = [...ch.normalize("NFKD").replace(/\p{M}/gu, "")];
    if (plain.length && plain.every(c => canPrint(c))) { out += plain.join(""); continue; }
    if (/[\p{L}\p{N}]/u.test(ch)) bad += ch;
  }
  return { text: out, bad };
}

// overflow (optional array): ids of the form items too long for their box.
// opts.unprintable (array): ids with letters the form cannot print.
// opts.readOnly: the on-screen preview - nobody can type into it.
export async function fillPdf(values, ssn, overflow, opts = {}) {
  const { PDFDocument, StandardFonts, PDFName, PDFNumber } = await import("pdf-lib");
  const pdf = await PDFDocument.load(fs.readFileSync(FORM_PATH));
  const form = pdf.getForm();
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const codes = new Set(helv.getCharacterSet());
  const failed = [];
  const setText = (name, val, id) => {
    try {
      const { text, bad } = printableText(val, ch => codes.has(ch.codePointAt(0)));
      if (bad && opts.unprintable) opts.unprintable.push(id || name);
      const field = form.getTextField(name);
      field.setText(text);
      if (!text) return;
      // The official form HIDES its explanation boxes until a person clicks
      // "Yes" / ticks the service (the form's own script shows them). We fill
      // the form directly, so the script never runs: show every box we fill,
      // or the text would be invisible on screen and on paper.
      for (const w of field.acroField.getWidgets()) {
        const F = w.dict.get(PDFName.of("F"));
        const flags = F ? F.asNumber() : 0;
        if (flags & (2 | 32) || !(flags & 4)) w.dict.set(PDFName.of("F"), PDFNumber.of((flags & ~2 & ~32) | 4));
      }
      const size = fitSize(helv, text, field);
      field.setFontSize(size || MIN_PT);
      if (!size && overflow) overflow.push(id || name);
    } catch (e) { failed.push(id || name); console.error("[iwp] text field " + name + ": " + e.message); }
  };
  const tick = name => { try { form.getCheckBox(name).check(); } catch (e) { failed.push(name); console.error("[iwp] checkbox " + name + ": " + e.message); } };
  const v = values || {};
  for (const f of [...ALL, ...HISTORY_FIELDS]) {
    if (!f.pdf) continue;
    const val = f.fixed || (f.type === "ssn" ? ssn : v[f.id]);
    if (f.type === "check") { if (val === "1") tick(f.pdf); continue; }
    if (f.type === "radio" || f.type === "yesno") { if (val && f.pdf[val]) tick(f.pdf[val]); continue; }
    if (!val) continue;
    if (f.tickWhenFilled) tick(f.tickWhenFilled);
    setText(f.pdf, f.type === "date" ? toMDY(val) : (f.fmt === "money" ? "$" + val : val), f.id);
  }
  const addr = [v.th_street, [v.th_city, [v.th_state, v.th_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).join(", ");
  if (addr) setText("ticketholder_address", addr, "th_street");
  // Never hand out a form with a box quietly left empty.
  if (failed.length) throw new Error("these boxes could not be written: " + failed.map(id => (fieldById(id) || {}).label || id).join("; "));
  if (opts.readOnly) for (const f of form.getFields()) f.enableReadOnly();
  form.updateFieldAppearances(helv);
  return Buffer.from(await pdf.save());
}

// ---------------------------------------------------------------------------
// Claude: resume -> draft IWP
// ---------------------------------------------------------------------------
const today = () => new Date().toISOString().slice(0, 10);
const AI_FIELDS = () => [...ALL.filter(f => f.ai), ...HISTORY_FIELDS.filter(f => f.col !== "wage" && f.col !== "hours")];

const EXTRACT_SYSTEM = `You help an Employment Network (EN) staff member prepare Form SSA-1370, the Ticket to Work Individual Work Plan (IWP), from a Ticketholder's resume.

Rules:
- Use only what the resume says. Never guess contact details, dates, employers or titles.
- Never output a Social Security Number or any part of one, even if the resume contains one.
- Leave out any field the resume does not support.
- Work history (h1_..h9_): ONLY jobs that overlap the 18 months before today's date, most recent first (h1 = most recent). Write each job title in full.
- Job dates: MM/DD/YYYY when the resume gives the day. When it gives only month and year, write MM/YYYY (the staff member will ask for the day). A current job ends "Present". Never invent a day.
- Leave out wages and hours (the staff member asks the Ticketholder).
- "wh_current": "1" only when a job is marked current/present.
- "th_state": two-letter US state abbreviation. "th_phone": 10 digits as 512-555-0100.
- "target_roles": 1-3 realistic job titles to search for, comma separated, based on the resume's most recent and strongest experience.
- Do not write the goals or anything in Part Two, Sections 3 and 4: the staff member writes those with the Ticketholder.
- Keep values plain - no commentary.`;

const FIELDS_SCHEMA = {
  type: "object",
  properties: {
    fields: { type: "array", items: { type: "object", properties: { id: { type: "string" }, value: { type: "string" } }, required: ["id", "value"], additionalProperties: false } },
  },
  required: ["fields"], additionalProperties: false,
};

async function callClaude({ system, content, schema: outSchema, maxTokens = 8000 }) {
  const c = getClient();
  if (!c) throw new Error("Claude is not set up on this server (no ANTHROPIC_API_KEY).");
  const response = await c.beta.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    output_config: { effort: "low", format: { type: "json_schema", schema: outSchema } },
    messages: [{ role: "user", content }],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined this request. Please fill the form by hand.");
  if (response.stop_reason === "max_tokens") throw new Error("Claude's answer was cut short. Please try again.");
  const tb = (response.content || []).find(b => b.type === "text");
  try { return JSON.parse(tb ? tb.text : ""); }
  catch { throw new Error("Claude's answer could not be read. Please try again."); }
}

function describe(f) {
  let s = "- " + f.id + ": " + f.label;
  if (f.type === "radio") s += "  [one of: " + f.options.map(o => '"' + o[0] + '" (' + o[1] + ")").join(", ") + "]";
  else if (f.type === "yesno") s += '  ["yes" or "no"]';
  else if (f.type === "check") s += '  ["1" = ticked, "" = not ticked]';
  else if (f.type === "date") s += "  [YYYY-MM-DD]";
  else if (f.fmt === "date") s += "  [MM/DD/YYYY]";
  else if (f.fmt === "enddate") s += '  [MM/DD/YYYY or "Present"]';
  else if (f.fmt === "paragraph") s += "  [a written paragraph, in the staff member's full words]";
  else if (f.fmt === "money") s += "  [dollars per hour, number only, e.g. 15.50]";
  else if (f.fmt === "hours") s += "  [hours per week, number only, e.g. 40]";
  else if (f.fmt === "phone") s += "  [10-digit phone, 512-555-0100]";
  return s;
}

// resume: { path, text }
export async function extractFromResume(resume) {
  const content = [];
  if (resume.path && /\.pdf$/i.test(resume.path) && fs.existsSync(resume.path)) {
    content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: fs.readFileSync(resume.path).toString("base64") } });
  } else if (resume.text && resume.text.trim()) {
    content.push({ type: "text", text: "RESUME:\n" + resume.text.slice(0, 200000) });
  } else throw new Error("The resume could not be read. Upload a PDF or .txt file.");
  content.push({ type: "text", text: "Today's date: " + today() + "\n\nIWP fields (id: label [format]):\n" + AI_FIELDS().map(describe).join("\n") + "\n\nReturn the fields the resume supports, using the ids above." });
  const parsed = await callClaude({ system: EXTRACT_SYSTEM, content, schema: FIELDS_SCHEMA });
  const allowed = new Set(AI_FIELDS().map(f => f.id));
  const raw = {};
  for (const it of (parsed && Array.isArray(parsed.fields) ? parsed.fields : [])) {
    if (it && allowed.has(String(it.id))) raw[it.id] = it.value;
  }
  return cleanValues(raw);
}

// ---------------------------------------------------------------------------
// Claude reads the staff member's answer to the question just asked.
// Returns { updates } - which questions to ask next is decided by
// nextQuestion(), not by Claude.
// ---------------------------------------------------------------------------
const READ_SYSTEM = `You record answers on Form SSA-1370 (Ticket to Work Individual Work Plan). An Employment Network staff member was asked a question about specific form fields and typed an answer (usually the Ticketholder's own words).

Return "fields": values for the fields the answer actually gives - mainly the fields that were just asked, plus any other listed field the answer clearly states.
- Never invent anything the answer does not say. Never complete a date's missing day. If the answer is unclear, leave the field out.
- Use the exact format in [brackets] for each field. Yes/no fields: "yes" or "no". Radio fields: the option value. Checkboxes: "1" to tick, "" to untick.
- Paragraph fields: keep the staff member's full wording as one paragraph (fix only obvious typos); never shorten it or add to it.
- Never record a Social Security Number.`;

export async function readAnswer(values, askedIds, message) {
  const asked = (askedIds || []).map(id => BY_ID.get(id)).filter(Boolean);
  const others = [...ALL.filter(f => f.type !== "ssn"), ...HISTORY_FIELDS].filter(f => !asked.includes(f));
  const shown = {};
  for (const [k, v] of Object.entries(values || {})) if (v) shown[k] = v;
  const text =
    "Today's date: " + today() +
    "\n\nJUST ASKED ABOUT:\n" + (asked.length ? asked.map(describe).join("\n") : "(nothing specific)") +
    "\n\nOTHER FIELDS:\n" + others.map(describe).join("\n") +
    "\n\nCURRENT VALUES:\n" + JSON.stringify(shown) +
    "\n\nSTAFF MEMBER'S ANSWER:\n" + String(message || "").slice(0, 4000);
  const parsed = await callClaude({ system: READ_SYSTEM, content: [{ type: "text", text }], schema: FIELDS_SCHEMA, maxTokens: 4000 });
  const raw = {};
  for (const it of (parsed && Array.isArray(parsed.fields) ? parsed.fields : [])) if (it && it.id) raw[it.id] = it.value;
  return cleanValues(raw);
}

// ---------------------------------------------------------------------------
// Hand-off to Apply: the Dashboard's saved-client fields.
// ---------------------------------------------------------------------------
export function applyFields(v) {
  const roles = String(v.target_roles || "").split(",").map(s => s.trim()).filter(Boolean);
  const out = {
    role: roles[0] || "",
    searchQuery: roles.join(", "),
    location: [v.th_city, v.th_state].filter(Boolean).join(", "),
    phone: v.th_phone || "",
    email: v.th_email || "",
    address: v.th_street || "",
    zip: v.th_zip || "",
    state: (v.th_state || "").toUpperCase(),
    country: "United States",
  };
  if (v.wh_current === "1" && v.h1_employer) {
    out.currentlyEmployed = "yes";
    out.currentEmployer = v.h1_employer;
    if (v.h1_title) out.currentTitle = v.h1_title;
  }
  const jobs = [];
  for (let n = 1; n <= MAX_JOBS; n++) {
    const e = v[historyId(n, "employer")];
    if (!e) continue;
    jobs.push([e, v[historyId(n, "title")] || "", [v[historyId(n, "start")], v[historyId(n, "end")]].filter(Boolean).join(" - ")].join(" | "));
  }
  if (jobs.length) out.employmentHistory = jobs.join("\n");
  for (const k of Object.keys(out)) if (!out[k]) delete out[k];
  return out;
}

// ---------------------------------------------------------------------------
// Writing help for Part Two, Sections 3 and 4 (the boxes marked write: true).
// The staff member writes in their own words; Claude turns rough notes into
// clear, professional sentences, or changes a draft as asked (longer,
// shorter, "add that..."). It never adds facts the staff member or the
// form does not give. The staff member always accepts the result.
// ---------------------------------------------------------------------------
export const isWriteField = id => !!(BY_ID.get(id) || {}).write;

const WRITE_SYSTEM = `You are a writing assistant for staff at ${FIXED_EN.en_name}, an Employment Network (EN) in Social Security's Ticket to Work program. A staff member is meeting a Ticketholder in person and filling in Form SSA-1370, the Individual Work Plan (IWP). They give you their own words for one box on the form; you write the text for that box.

Rules:
- Keep every fact the staff member gave. NEVER add facts of your own: no new employers, job titles, dates, numbers, places, services, providers, training, disabilities, diagnoses, health needs or accommodations that the staff member's words or the form details below do not state.
- You may turn notes into full sentences, put ideas in a clear order, and say how something helps the Ticketholder's goal - using only the facts given.
- Tone: professional, warm and respectful. Person-first, strengths-based language. Plain English a Ticketholder can read. Refer to the Ticketholder by first name (from the form details) or as "the Ticketholder"; do not guess gender - use their name or "they".
- Length: goals 1-3 sentences; "explain" boxes 1-3 sentences; paragraph boxes 3-5 sentences - unless the staff member asks for longer or shorter.
- When the staff member asks for a change to the current draft, change only what they ask and keep the rest.
- Never write a Social Security Number.
- "text": only the words for the box - no heading, quotes or commentary. "note": one short sentence naming anything important that seems to be missing for this box (or "" if nothing).`;

const WRITE_SCHEMA = {
  type: "object",
  properties: { text: { type: "string" }, note: { type: "string" } },
  required: ["text", "note"], additionalProperties: false,
};

export const WRITE_MODES = {
  polish: "Write this up clearly and professionally.",
  longer: "Make it longer and more detailed - full sentences, explaining how it helps the goal - but still add no new facts.",
  shorter: "Make it shorter and simpler, keeping the key facts.",
  again: "Write it again in a different way.",
};

// values: the form; id: the box; words: the staff member's text (notes or
// the current draft); instruction: what to do (a WRITE_MODES key or their
// own words, e.g. "add that she takes the bus").
export async function writeHelp({ values, id, words, instruction }) {
  const f = BY_ID.get(id);
  if (!f || !f.write) throw new Error("The writing help is for the Section 3 and 4 boxes.");
  if (looksLikeSSN(words) || looksLikeSSN(instruction)) throw new Error("That looks like a Social Security Number - it is never sent to the AI.");
  const v = values || {};
  const ctx = [];
  const add = (label, val) => { if (val && !looksLikeSSN(val)) ctx.push("- " + label + ": " + String(val).slice(0, 1500)); };
  add("Ticketholder's name", v.th_name);
  add("Jobs to apply for", v.target_roles);
  for (let n = 1; n <= MAX_JOBS; n++) {
    const e = v[historyId(n, "employer")], t = v[historyId(n, "title")];
    if (e || t) add("Recent job " + n, [t, e].filter(Boolean).join(" at ") + (v[historyId(n, "end")] === "Present" ? " (current)" : ""));
  }
  if (id !== "goal_long") add("Long-term goal", v.goal_long);
  const ticked = ALL.filter(x => x.type === "check" && (x.group === "svc" || x.group === "lt") && v[x.id] === "1").map(x => x.label);
  if (ticked.length) add("EN services ticked", ticked.join("; "));
  const text =
    "FORM BOX: " + f.label + " (" + f.ref + ")" +
    "\n\nFORM DETAILS (facts you may use):\n" + (ctx.join("\n") || "(none yet)") +
    "\n\nSTAFF MEMBER'S WORDS:\n" + String(words || "").slice(0, 6000) +
    "\n\nWHAT TO DO: " + (WRITE_MODES[instruction] || String(instruction || WRITE_MODES.polish).slice(0, 1000));
  const out = await callClaude({ system: WRITE_SYSTEM, content: [{ type: "text", text }], schema: WRITE_SCHEMA, maxTokens: 2000 });
  const t = String(out.text || "").trim();
  if (!t) throw new Error("Claude did not return any text. Please try again.");
  if (looksLikeSSN(t)) throw new Error("The draft contained something that looks like an SSN, so it was not used.");
  return { text: t, note: String(out.note || "").trim() };
}
