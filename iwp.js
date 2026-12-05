// Individual Work Plan (IWP) - Form SSA-1370, Ticket to Work.
//
// The IWP comes BEFORE any job applications: the EN meets the Ticketholder,
// fills this plan in, exports the official SSA-1370 PDF and emails it to the
// admin. Once the admin approves it, the plan and the resume are handed to
// Apply (the Saved Clients store) and the RPA run can start.
//
// - Claude reads the resume and drafts what the resume supports.
// - Claude then asks for what is still missing (address, wages, goals...).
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
// The form. One flat list of fields; each knows its SSA-1370 PDF field(s).
//   type: text | email | tel | date | textarea | radio | yesno | check | ssn
//   pdf:  PDF text field name, or for radio/yesno { option: checkboxName }
//   req:  needed before the plan can be completed
//   why:  id of the explanation field that becomes required (yesno: when the
//         answer equals whyOn; check: when ticked)
//   ai:   Claude may draft this from the resume
//   en:   Employment Network detail, remembered as the team default
// ---------------------------------------------------------------------------
const yes = (y, n) => ({ yes: y, no: n });
const SERVICES_SHORT = [
  ["svc_benefits", "Career planning: Benefits counseling", "supports_career1-1"],
  ["svc_goals", "Career planning: Goal setting", "supports_career2-1"],
  ["svc_coaching", "Career planning: Job coaching", "supports_career3-1"],
  ["svc_development", "Career planning: Job development", "supports_career4-1"],
  ["svc_training", "Career planning: Training (specify)", "supports_career5-1"],
  ["svc_career_other", "Career planning: Other (specify)", "supports_career6-1"],
  ["svc_search", "Job placement assistance: Job search", "supports_placement1-1"],
  ["svc_accommodation", "Job placement assistance: Job accommodation", "supports_placement2-1"],
  ["svc_placement", "Job placement assistance: Job placement", "supports_placement3-1"],
  ["svc_placement_other", "Job placement assistance: Other (specify)", "supports_placement4-1"],
];
const SERVICES_LONG = [
  ["lt_followup", "Regular follow-up with Ticketholder (mandatory)", "supports_long1-1"],
  ["lt_retention", "Job stabilization and retention", "supports_long2-1"],
  ["lt_advancement", "Career advancement counseling", "supports_long3-1"],
  ["lt_other", "Other (specify)", "supports_long4-1"],
];
const svc = ([id, label, pdf], extra = {}) => [
  { id, label, type: "check", pdf, why: id + "_why", ...extra },
  { id: id + "_why", label: "Explain: " + label, type: "textarea", pdf: pdf + "-1", sub: true },
];

export const MAX_JOBS = 9;
const HISTORY_COLS = [
  ["employer", "Employer", "history_employer"],
  ["title", "Job title", "history_title"],
  ["start", "Start date (MM/DD/YYYY)", "history_start"],
  ["end", "End date (MM/DD/YYYY or Present)", "history_date"],
  ["wage", "Hourly wage ($)", "history_wage"],
  ["hours", "Weekly hours", "history_hours"],
];
export const historyId = (n, col) => "h" + n + "_" + col;

export const SECTIONS = [
  {
    title: "Part 1 - Employment Network (EN)",
    note: "Your organization's details. Saved once as the team default.",
    fields: [
      { id: "en_name", label: "Employment Network name", type: "text", pdf: "en_name", req: true, en: true },
      { id: "en_duns", label: "DUNS / UEI", type: "text", pdf: "employment_duns", en: true },
      { id: "en_address", label: "EN address", type: "text", pdf: "employment_address", req: true, en: true },
      { id: "en_phone", label: "EN telephone", type: "tel", pdf: "employment_phone", req: true, en: true },
      { id: "en_email", label: "EN email", type: "email", pdf: "employment_email", en: true },
      { id: "en_model", label: "Business model (select one)", type: "radio", req: true, en: true,
        options: [["traditional", "Traditional Services"], ["consumer", "Consumer Directed Services"], ["employer", "Employer or Employer Agent"], ["administrative", "Administrative"]],
        pdf: { traditional: "employment_model-1", consumer: "employment_model-2", employer: "employment_model-3", administrative: "employment_model-4" } },
    ],
  },
  {
    title: "Part 1 - Ticketholder (client)",
    fields: [
      { id: "th_name", label: "Ticketholder's full name", type: "text", pdf: "ticketholder_name", req: true, ai: true },
      { id: "ssn", label: "Social Security Number", type: "ssn", pdf: "ticketholder_ssn", req: true },
      { id: "th_street", label: "Street address", type: "text", req: true, ai: true },
      { id: "th_city", label: "City", type: "text", req: true, ai: true },
      { id: "th_state", label: "State (2 letters)", type: "text", req: true, ai: true },
      { id: "th_zip", label: "ZIP code", type: "text", req: true, ai: true },
      { id: "th_phone", label: "Telephone", type: "tel", pdf: "ticketholder_phone", req: true, ai: true },
      { id: "th_email", label: "Email", type: "email", pdf: "ticketholder_email", ai: true },
      { id: "target_roles", label: "Jobs to apply for (comma separated - used by Apply)", type: "text", req: true, ai: true, app: true },
    ],
  },
  {
    title: "Part 1 - Alternate contact (optional)",
    fields: [
      { id: "alt_name", label: "Alternate contact name", type: "text", pdf: "ticketholder_alternate_name" },
      { id: "alt_relation", label: "Relationship to Ticketholder", type: "text", pdf: "ticketholder_alternate_relation" },
      { id: "alt_address", label: "Address", type: "text", pdf: "ticketholder_alternate_address" },
      { id: "alt_phone", label: "Telephone", type: "tel", pdf: "ticketholder_alternate_phone" },
      { id: "alt_email", label: "Email", type: "email", pdf: "ticketholder_alternate_email" },
    ],
  },
  {
    title: "Part 2, Section 1 - Discussion arrangement",
    fields: [
      { id: "disc_date", label: "Date of discussion", type: "date", pdf: "discussion_date", req: true },
      { id: "disc_modality", label: "Discussion modality", type: "radio", req: true,
        options: [["face", "Face to face"], ["phone", "Telephone"], ["other", "Other"]],
        pdf: { face: "discussion_modality-1", phone: "discussion_modality-2", other: "discussion_modality-3" },
        why: "disc_other", whyOn: "other" },
      { id: "disc_other", label: "Other modality - explain", type: "text", pdf: "discussion_modality-3-1", sub: true },
      { id: "disc_location", label: "Location", type: "text", pdf: "discussion_location", req: true },
      { id: "disc_duration", label: "Duration (e.g. 1 hour)", type: "text", pdf: "discussion_duration", req: true },
      { id: "disc_interviewer", label: "Name and position of EN interviewer", type: "text", pdf: "discussion_interviewer", req: true },
    ],
  },
  {
    title: "Part 2, Section 2 - Recent work history",
    note: "Tick everything that applies (at least one). Then list all work in the last 18 months, most recent first.",
    fields: [
      { id: "wh_current", label: "Currently working", type: "check", pdf: "history_earnings1", group: "wh", ai: true },
      { id: "wh_none", label: "No earnings in the past 18 months", type: "check", pdf: "history_earnings2", group: "wh" },
      { id: "wh_prior_month", label: "Earnings in the month prior to the month Ticket assigned", type: "check", pdf: "history_earnings3", group: "wh" },
      { id: "wh_3of6", label: "Earnings in 3 of the past 6 months", type: "check", pdf: "history_earnings4", group: "wh" },
      { id: "wh_6of12", label: "Earnings in 6 of the past 12 months", type: "check", pdf: "history_earnings5", group: "wh" },
      { id: "wh_12of18", label: "Earnings in 12 of the past 18 months", type: "check", pdf: "history_earnings6", group: "wh" },
    ],
    history: true,
  },
  {
    title: "Part 2, Section 3 - Employment goals",
    fields: [
      { id: "goal_short", label: "Short-term goal (next 3-18 months)", type: "textarea", pdf: "goals_short", req: true, ai: true },
      { id: "goal_long", label: "Long-term goal", type: "textarea", pdf: "goals_long", req: true, ai: true },
      { id: "exp_short", label: "Has previous employment given experience toward the SHORT-term goal?", type: "yesno", req: true, ai: true,
        pdf: yes("goals_achieve1-1", "goals_achieve1-2"), why: "exp_short_why", whyOn: "yes" },
      { id: "exp_short_why", label: "If yes, explain (short-term)", type: "textarea", pdf: "goals_achieve1-1-1", sub: true, ai: true },
      { id: "exp_long", label: "Has previous employment given experience toward the LONG-term goal?", type: "yesno", req: true, ai: true,
        pdf: yes("goals_achieve2-1", "goals_achieve2-2"), why: "exp_long_why", whyOn: "yes" },
      { id: "exp_long_why", label: "If yes, explain (long-term)", type: "textarea", pdf: "goals_achieve2-1-1", sub: true, ai: true },
      { id: "sup_short", label: "Does the Ticketholder need additional supports/services for the SHORT-term goal?", type: "yesno", req: true,
        pdf: yes("goals_support1-1", "goals_support1-2"), why: "sup_short_why", whyOn: "yes" },
      { id: "sup_short_why", label: "If yes, explain (short-term supports)", type: "textarea", pdf: "goals_support1-1-1", sub: true },
      { id: "sup_long", label: "Does the Ticketholder need additional supports/services for the LONG-term goal?", type: "yesno", req: true,
        pdf: yes("goals_support2-1", "goals_support2-2"), why: "sup_long_why", whyOn: "yes" },
      { id: "sup_long_why", label: "If yes, explain (long-term supports)", type: "textarea", pdf: "goals_support2-1-1", sub: true },
    ],
  },
  {
    title: "Part 2, Section 4 - EN supports and services",
    note: "Short-term (initial job acquisition): tick all that apply and explain how each helps the short-term goal.",
    fields: [
      ...SERVICES_SHORT.flatMap(s => svc(s)),
      ...SERVICES_LONG.flatMap(s => svc(s, s[0] === "lt_followup" ? { mandatory: true } : {})),
      { id: "direct", label: "Will the EN directly provide the supports and services above?", type: "yesno", req: true,
        pdf: yes("supports_direct1-1", "supports_direct1-2"), why: "providers", whyOn: "no" },
      { id: "providers", label: "If no: provider(s) you will refer the Ticketholder to, and their services", type: "textarea", pdf: "supports_direct1-2-1", sub: true },
      { id: "coord", label: "Will the EN coordinate or arrange medical and/or related health services?", type: "yesno", req: true,
        pdf: yes("supports_coordinate1-1", "supports_coordinate1-2"), why: "coord_why", whyOn: "yes" },
      { id: "coord_why", label: "If yes, explain", type: "textarea", pdf: "supports_coordinate1-1-1", sub: true },
    ],
  },
  {
    title: "Part 3 - Terms and conditions",
    note: "Terms 1-14 are printed on the form. Signatures are signed by hand on the printed/exported PDF.",
    fields: [
      { id: "terms_other", label: "Any other terms and conditions for this IWP?", type: "yesno", req: true,
        pdf: yes("terms_other-1", "terms_other-2"), why: "terms_text", whyOn: "yes" },
      { id: "terms_text", label: "If yes, list the additional terms", type: "textarea", pdf: "terms_other-1-1", sub: true },
      { id: "th_sign_date", label: "Date signed by Ticketholder (optional - can be written by hand)", type: "date", pdf: "ticketholder_date" },
      { id: "rep_sign_date", label: "Date signed by EN representative (optional)", type: "date", pdf: "representative_date" },
    ],
  },
];

const ALL = SECTIONS.flatMap(s => s.fields);
const BY_ID = new Map(ALL.map(f => [f.id, f]));
const HISTORY_FIELDS = [];
for (let n = 1; n <= MAX_JOBS; n++) {
  for (const [col, label, pdf] of HISTORY_COLS) {
    HISTORY_FIELDS.push({ id: historyId(n, col), label: "Job " + n + " - " + label, type: "text", pdf: pdf + n, hist: n, col });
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

// Cleans values coming from the browser or from Claude. Unknown ids, the SSN,
// and anything that looks like an SSN in free text are dropped.
export function cleanValues(obj) {
  const out = {};
  for (const [id, raw] of Object.entries(obj || {})) {
    const f = BY_ID.get(id);
    if (!f || f.type === "ssn") continue;
    let v = raw == null ? "" : String(raw).trim();
    if (f.type === "check") v = /^(1|true|yes|on)$/i.test(v) ? "1" : "";
    else if (f.type === "radio" || f.type === "yesno") {
      const opts = f.type === "yesno" ? ["yes", "no"] : f.options.map(o => o[0]);
      v = v.toLowerCase();
      if (v && !opts.includes(v)) continue;
    } else if (f.type === "date") {
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) continue;
    } else if (looksLikeSSN(v) && !/^h\d_(start|end)$/.test(id) && !(id === "th_zip" && /^\d{5}-\d{4}$/.test(v))) {
      continue;   // an SSN typed into the wrong box is not saved
    }
    out[id] = v.slice(0, 3000);
  }
  return out;
}

// ---------------------------------------------------------------------------
// What is still missing. ssnGiven: whether the SSN box is filled (browser).
// ---------------------------------------------------------------------------
const filled = (v, id) => v[id] != null && String(v[id]).trim() !== "";
export function missing(v, { ssnGiven = false } = {}) {
  const out = [];
  const add = (id, label, section) => out.push({ id, label: label || (BY_ID.get(id) || {}).label || id, section });
  for (const s of SECTIONS) {
    for (const f of s.fields) {
      if (f.type === "ssn") { if (!ssnGiven) add(f.id, f.label + " (typed by the person - never by AI)", s.title); continue; }
      if (f.req && !filled(v, f.id)) add(f.id, f.label, s.title);
      if (f.mandatory && v[f.id] !== "1") add(f.id, f.label + " - must be ticked", s.title);
      if (f.why) {
        const on = f.type === "check" ? v[f.id] === "1" : (v[f.id] || "") === f.whyOn;
        if (on && !filled(v, f.why)) add(f.why, BY_ID.get(f.why).label, s.title);
      }
    }
    if (s.fields.some(f => f.group === "wh") && !s.fields.some(f => f.group === "wh" && v[f.id] === "1")) {
      add("wh_current", "Recent work history: tick at least one box", s.title);
    }
    if (s.history) {
      const rows = [];
      for (let n = 1; n <= MAX_JOBS; n++) if (HISTORY_COLS.some(([c]) => filled(v, historyId(n, c)))) rows.push(n);
      if (!rows.length && v.wh_none !== "1") add(historyId(1, "employer"), "Work in the last 18 months (or tick \"No earnings in the past 18 months\")", s.title);
      for (const n of rows) for (const [c, label] of HISTORY_COLS) {
        if (!filled(v, historyId(n, c))) add(historyId(n, c), "Job " + n + " (" + (v[historyId(n, "employer")] || "?") + ") - " + label, s.title);
      }
    }
  }
  return out;
}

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
export function log(rec, who, event) {
  rec.log = rec.log || [];
  rec.log.push({ t: Date.now(), who, event });
  if (rec.log.length > 200) rec.log = rec.log.slice(-200);
}

export function enDefaults() {
  try { return JSON.parse(fs.readFileSync(EN_FILE, "utf8")) || {}; } catch { return {}; }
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
export async function fillPdf(values, ssn) {
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.load(fs.readFileSync(FORM_PATH));
  const form = pdf.getForm();
  const setText = (name, val) => { try { form.getTextField(name).setText(String(val || "")); } catch (e) { console.error("[iwp] text field " + name + ": " + e.message); } };
  const tick = name => { try { form.getCheckBox(name).check(); } catch (e) { console.error("[iwp] checkbox " + name + ": " + e.message); } };
  const v = values || {};
  for (const f of [...ALL, ...HISTORY_FIELDS]) {
    if (!f.pdf) continue;
    const val = f.type === "ssn" ? ssn : v[f.id];
    if (f.type === "check") { if (val === "1") tick(f.pdf); continue; }
    if (f.type === "radio" || f.type === "yesno") { if (val && f.pdf[val]) tick(f.pdf[val]); continue; }
    if (!val) continue;
    setText(f.pdf, f.type === "date" ? toMDY(val) : val);
  }
  const addr = [v.th_street, [v.th_city, [v.th_state, v.th_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")].filter(Boolean).join(", ");
  if (addr) setText("ticketholder_address", addr);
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
- Work history (h1_..h9_): ONLY jobs that overlap the 18 months before today's date, most recent first. Dates as MM/DD/YYYY; when the resume gives only month and year use MM/YYYY; a current job ends "Present". Leave out wages and hours.
- "wh_current": "1" only when a job is marked current/present.
- "th_state": two-letter US state abbreviation.
- "target_roles": 1-3 realistic job titles to search for, comma separated, based on the resume's most recent and strongest experience.
- "goal_short"/"goal_long": a short, plain first draft the staff member will review with the Ticketholder (short-term: the kind of job to get in the next 3-18 months; long-term: where that leads). Write them in the third person ("Obtain ...").
- "exp_short"/"exp_long": "yes" or "no" - whether past jobs on the resume give relevant experience for that goal; when "yes", explain in one sentence in "exp_short_why"/"exp_long_why".
- Keep values short and plain - no commentary.`;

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
// Claude: the assistant that asks for what is missing.
//   values: current form (no SSN); chat: [{role:'user'|'assistant', text}]
// Returns { reply, updates }
// ---------------------------------------------------------------------------
const ASSIST_SYSTEM = `You are the IWP assistant. An Employment Network staff member is completing Form SSA-1370 (Ticket to Work Individual Work Plan) together with the Ticketholder (client), and you help them finish it.

Each turn you get: the form fields, the current values, the list of fields still missing, and the conversation so far. Do two things:
1. "updates": take values ONLY from what the staff member wrote in their latest message (the client's answers). Never invent values. Use the field ids given. Radio/yes-no fields take the exact option value. Dates: YYYY-MM-DD for date fields; MM/DD/YYYY (or MM/YYYY, or "Present") for job start/end dates. Wages: a number only (e.g. 15.50). Hours: a number only.
2. "reply": a short, friendly message. Briefly confirm what you recorded, then ask about the NEXT one to three missing items (group related ones, e.g. street, city, state and ZIP together). Plain language the client understands. If nothing is missing except the SSN, say the form is complete apart from the SSN.

Never ask for, repeat, or record a Social Security Number. If the SSN comes up, say: the person must type it themselves into the SSN box on the form. For EN-only items (services, business model) address the staff member, not the client. Do not give legal or benefits advice.`;

const ASSIST_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string" },
    updates: FIELDS_SCHEMA.properties.fields,
  },
  required: ["reply", "updates"], additionalProperties: false,
};

export async function assist(values, chat, { ssnGiven = false } = {}) {
  const miss = missing(values, { ssnGiven }).filter(m => m.id !== "ssn");
  const fields = [...ALL.filter(f => f.type !== "ssn"), ...HISTORY_FIELDS];
  const shown = {};
  for (const [k, v] of Object.entries(values || {})) if (v) shown[k] = v;
  const convo = (Array.isArray(chat) ? chat : []).slice(-16)
    .map(m => (m.role === "assistant" ? "ASSISTANT: " : "STAFF: ") + String(m.text || "").slice(0, 2000)).join("\n");
  const text =
    "Today's date: " + today() + "\n\nFORM FIELDS:\n" + fields.map(describe).join("\n") +
    "\n\nCURRENT VALUES:\n" + JSON.stringify(shown, null, 1) +
    "\n\nSTILL MISSING (in form order):\n" + (miss.length ? miss.map(m => "- " + m.id + ": " + m.label).join("\n") : "(nothing)") +
    (ssnGiven ? "" : "\n\n(The SSN box is still empty - only the person may type it there.)") +
    "\n\nCONVERSATION:\n" + (convo || "(none yet - start by asking for the first missing items)");
  const parsed = await callClaude({ system: ASSIST_SYSTEM, content: [{ type: "text", text }], schema: ASSIST_SCHEMA, maxTokens: 4000 });
  const raw = {};
  for (const it of (parsed && Array.isArray(parsed.updates) ? parsed.updates : [])) if (it && it.id) raw[it.id] = it.value;
  const updates = cleanValues(raw);
  let reply = String((parsed && parsed.reply) || "").trim();
  if (looksLikeSSN(reply)) reply = "Noted. (Reminder: the SSN is typed by the person into the SSN box - never here.)";
  return { reply, updates };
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
