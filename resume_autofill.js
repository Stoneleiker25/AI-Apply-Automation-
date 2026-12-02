// Resume -> Dashboard autofill with Claude.
//
// The browser sends the Dashboard's own list of client fields (id, label,
// type, allowed options), so this always matches whatever the form holds.
// Claude reads the resume and returns values ONLY for fields the resume
// actually states. Everything is validated here before it reaches the form:
// unknown ids, select values that are not an option, and bad dates are dropped.
//
// Needs ANTHROPIC_API_KEY on the server. Without it, available() is false and
// the Dashboard simply does not offer the feature.
import fs from "fs";
import path from "path";
import Anthropic from "@anthropic-ai/sdk";

// Sonnet: the owner's choice, to keep per-resume cost down.
const MODEL = "claude-sonnet-5-5";

// Created on first use: server.js loads .env only after its imports run.
let client = null;
function getClient() {
  if (!client && process.env.ANTHROPIC_API_KEY) client = new Anthropic();
  return client;
}
export const available = () => !!getClient();

// Never inferred from a resume: legal / self-identification answers and
// run settings. The person (or the operator) must give these.
export const NEVER_INFER = new Set([
  "gender", "ethnicity", "veteran", "disability", "dateOfBirth",
  "usCitizen", "citizenshipStatus", "sponsorship", "criminalHistory", "drugUse",
  "referred", "canLift", "availabilityAllDays", "willingToRelocate", "willingToTravel",
  "searchRadius", "skipCompanies", "skipTitles", "customAnswers",
  "coverLetterPath", "portfolioPath", "certificationPath", "licensePath", "transcriptPath",
  "desiredSalary", "desiredHourlyRate", "noticePeriod", "startDate", "dateAvailable",
  "shiftMorning", "shiftAfternoon", "shiftNight", "shiftOvernight", "shiftAny",
  "dayMon", "dayTue", "dayWed", "dayThu", "dayFri", "daySat", "daySun",
]);

const SYSTEM = `You fill out a job-application profile form from a job seeker's resume.

Rules:
- Use only what the resume actually says. Never guess, assume, or invent anything.
- If the resume does not clearly state a field, leave that field out of your answer.
- For a field with allowed options, answer with exactly one of the listed option values, or leave it out.
- Dates for date fields: YYYY-MM-DD. If the resume gives only a month and year, use the 1st of that month. If it gives only a year, leave the date field out.
- "currentlyEmployed": answer "yes" only when a job is marked current (e.g. "Present", "Current"); otherwise leave it out.
- Follow the format written in each field's label (for example "one per line: Employer | Title | Dates", or "comma separated").
- Employment history: newest job first, one job per line.
- Phone numbers: digits with dashes, e.g. 512-555-0143.
- "state" is the two-letter US state abbreviation when the address is in the US.
- "location" is the job-search location: the person's city and state, e.g. "Austin, TX".
- Keep values short and plain - no commentary.`;

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    fields: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          value: { type: "string" },
        },
        required: ["id", "value"],
        additionalProperties: false,
      },
    },
  },
  required: ["fields"],
  additionalProperties: false,
};

function describeField(f) {
  let line = `- ${f.id}: ${f.label || f.id}`;
  if (f.type === "select" && Array.isArray(f.options) && f.options.length) {
    line += `  [options: ${f.options.filter(o => o !== "").map(o => JSON.stringify(o)).join(", ")}]`;
  } else if (f.type === "date") line += "  [date YYYY-MM-DD]";
  else if (f.type === "checkbox") line += '  [answer "1" for yes, or leave out]';
  else if (f.type === "textarea") line += "  [multi-line]";
  return line;
}

// fieldList: [{ id, label, type, options }] from the Dashboard.
// resume: { path, text } as kept by server.js.
export async function readResume(resume, fieldList) {
  const client = getClient();
  if (!client) throw new Error("Claude is not set up on this server (no ANTHROPIC_API_KEY).");

  const fields = (Array.isArray(fieldList) ? fieldList : [])
    .filter(f => f && typeof f.id === "string" && /^[A-Za-z0-9_]+$/.test(f.id) && !NEVER_INFER.has(f.id))
    .slice(0, 200);
  if (!fields.length) return { values: {}, count: 0 };
  const byId = new Map(fields.map(f => [f.id, f]));

  // A PDF goes to Claude as the document itself (layout and all); a text
  // resume, or a PDF we cannot read from disk, goes as its extracted text.
  const content = [];
  const p = resume && resume.path;
  if (p && path.extname(p).toLowerCase() === ".pdf" && fs.existsSync(p)) {
    content.push({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: fs.readFileSync(p).toString("base64") },
    });
  } else if (resume && resume.text && resume.text.trim()) {
    content.push({ type: "text", text: "RESUME:\n" + resume.text.slice(0, 200000) });
  } else {
    throw new Error("No readable resume found for this client. Upload a PDF or .txt resume first.");
  }
  content.push({
    type: "text",
    text: "Form fields (id: label [format]):\n" + fields.map(describeField).join("\n") +
      "\n\nReturn the fields the resume supports, using the ids above.",
  });

  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    output_config: { effort: "low", format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
    messages: [{ role: "user", content }],
  });

  if (response.stop_reason === "refusal") {
    throw new Error("Claude declined to read this resume. Please fill the form by hand.");
  }
  if (response.stop_reason === "max_tokens") {
    throw new Error("The resume was too long to finish reading. Please try again or fill the rest by hand.");
  }
  const textBlock = response.content.find(b => b.type === "text");
  let parsed;
  try { parsed = JSON.parse(textBlock ? textBlock.text : ""); }
  catch { throw new Error("Claude's answer could not be read. Please try again."); }

  // Validate every value against the Dashboard's own field definitions.
  const values = {};
  for (const item of (parsed && Array.isArray(parsed.fields) ? parsed.fields : [])) {
    const f = byId.get(String(item && item.id));
    if (!f) continue;
    let v = String(item.value == null ? "" : item.value).trim();
    if (!v) continue;
    if (f.type === "select") {
      const opts = Array.isArray(f.options) ? f.options : [];
      const hit = opts.find(o => o === v) || opts.find(o => o.toLowerCase() === v.toLowerCase());
      if (!hit) continue;
      v = hit;
    } else if (f.type === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) continue;
    } else if (f.type === "checkbox") {
      if (!/^(1|true|yes)$/i.test(v)) continue;
      v = "1";
    }
    values[f.id] = v.slice(0, 4000);
  }
  return { values, count: Object.keys(values).length, model: response.model };
}
