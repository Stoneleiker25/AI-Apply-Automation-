// One plain-English sentence explaining why an application did not go
// through, from Claude looking at the screenshot and the engine's own reason.
// Shown on the Dashboard under the result. Without ANTHROPIC_API_KEY, or on
// any error or timeout, it returns "" and nothing else changes.
import fs from "fs";
import Anthropic from "@anthropic-ai/sdk";

const MODEL = "claude-sonnet-5-5";   // the owner's choice: Sonnet, not Opus, for cost
const TIMEOUT_MS = 25000;

let client = null;
function getClient() {
  if (!client && process.env.ANTHROPIC_API_KEY) client = new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 1 });
  return client;
}
export const available = () => !!getClient();

const SYSTEM = `You help the staff of a job-placement agency. A robot fills out job applications on Indeed and SimplyHired for their clients. When an application does not go through, you explain why to a non-technical staff member.

Write ONE short sentence (at most 30 words) in plain English:
- what the form wanted that the robot could not do (name the exact field or question when the screenshot shows it),
- and, if useful, what the staff member can do (e.g. "add the end year to the client's Employment History", "finish it by hand on Indeed").
No technical words (no "selector", "dropdown index", "DOM", "validation"). Do not guess beyond what the screenshot and the reason show.`;

// { imagePath, status, error, step, jobTitle, company }
export async function explainFailure(info) {
  const c = getClient();
  if (!c || !info) return "";
  try {
    const content = [];
    if (info.imagePath && fs.existsSync(info.imagePath)) {
      const data = fs.readFileSync(info.imagePath);
      if (data.length < 4.5 * 1024 * 1024) {
        content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: data.toString("base64") } });
      }
    }
    content.push({ type: "text", text:
      "Job: " + (info.jobTitle || "?") + (info.company ? " at " + info.company : "") +
      "\nResult: " + (info.status || "?") +
      (info.step ? "\nStep: " + info.step : "") +
      (info.error ? "\nRobot's reason: " + String(info.error).slice(0, 600) : "") +
      "\n\nExplain in one sentence why this application did not go through." });
    const response = await c.beta.messages.create({
      model: MODEL,
      max_tokens: 2000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      output_config: { effort: "low" },
      messages: [{ role: "user", content }],
    });
    if (response.stop_reason !== "end_turn") return "";
    const text = response.content.filter(b => b.type === "text").map(b => b.text).join(" ").replace(/\s+/g, " ").trim();
    return text.slice(0, 300);
  } catch (e) {
    console.error("[explain] " + ((e && e.message) || e));
    return "";
  }
}
