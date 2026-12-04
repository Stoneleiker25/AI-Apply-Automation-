// Similar job titles for a search that came up short, from Claude.
//
// Used only when the client's own roles, even widened to 50 miles, have too
// few Easy Apply postings to fill the run. Claude suggests a handful of
// closely related titles at the same level, which the run then searches too.
// Without ANTHROPIC_API_KEY it returns [] and the run behaves as before.
import Anthropic from "@anthropic-ai/sdk";

const MODEL = "claude-sonnet-5-5";   // the owner's choice: Sonnet, not Opus, for cost

let client = null;
function getClient() {
  if (!client && process.env.ANTHROPIC_API_KEY) client = new Anthropic();
  return client;
}
export const available = () => !!getClient();

const SYSTEM = `You help a job-application assistant find more job postings for a job seeker.
Given the roles they already searched, suggest other job titles that are very close to those roles:
- the same kind of work and the same skill level (never more senior, never a manager or lead unless they already search for one),
- jobs this person could realistically be hired for based on their roles and resume,
- common titles employers actually post on Indeed (short, 1-4 words),
- not a title they already searched, and not a near-duplicate spelling of one.`;

const SCHEMA = {
  type: "object",
  properties: { roles: { type: "array", items: { type: "string" } } },
  required: ["roles"],
  additionalProperties: false,
};

const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// searched: the titles already searched. resumeText: optional context.
export async function suggestSimilarRoles({ searched = [], resumeText = "", max = 4 } = {}) {
  const c = getClient();
  if (!c || !searched.length) return [];
  const response = await c.beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content:
      "Roles already searched: " + searched.join(", ") +
      (resumeText ? "\n\nResume (excerpt):\n" + String(resumeText).slice(0, 4000) : "") +
      "\n\nSuggest up to " + max + " similar job titles." }],
  });
  if (response.stop_reason !== "end_turn") return [];
  const text = (response.content.find(b => b.type === "text") || {}).text || "";
  let roles = [];
  try { roles = JSON.parse(text).roles || []; } catch { return []; }
  const seen = new Set(searched.map(norm));
  const out = [];
  for (const r of roles) {
    const t = String(r || "").trim().slice(0, 60);
    const k = norm(t);
    if (!t || !k || seen.has(k)) continue;
    seen.add(k); out.push(t);
    if (out.length >= max) break;
  }
  return out;
}
