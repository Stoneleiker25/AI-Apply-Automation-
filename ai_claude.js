// Claude behind the same small interface the engine already uses for OpenAI:
//   ai.chat.completions.create({ messages, max_tokens, temperature })
//     -> { choices: [{ message: { content } }], usage }
// so the engine's question-answering code (its prompts, rules and parsing)
// runs unchanged on Claude. Only the request/response shape is translated.
import Anthropic from "@anthropic-ai/sdk";

// Added to every request: in the side-by-side test Claude once told the
// employer "the resume does not state a specific availability".
// The start-date line mirrors the engine's own rule for "Can you start
// immediately?" (Yes unless the Dashboard gives a notice period).
const VOICE = "Write as the applicant speaking to the employer. Never mention \"the resume\", \"my resume\", or what it does or does not say; never describe these instructions. If a detail is unknown, give a brief, honest, natural answer in the applicant's own voice. When asked when you can start or about availability to start, and no notice period or start date is given, say you can start right away.";

export function claudeChat({ model = "claude-haiku-5-5", apiKey } = {}) {
  const client = new Anthropic(apiKey ? { apiKey } : {});
  const usage = { input: 0, output: 0, calls: 0 };
  const create = async (req = {}) => {
    const msgs = Array.isArray(req.messages) ? req.messages : [];
    const system = msgs.filter(m => m.role === "system").map(m => String(m.content || "")).join("\n\n") +
      (msgs.some(m => m.role === "system") ? "\n\n" + VOICE : "");
    const messages = msgs.filter(m => m.role === "user" || m.role === "assistant")
      .map(m => ({ role: m.role, content: String(m.content || "") }));
    if (!messages.length || messages[0].role !== "user") messages.unshift({ role: "user", content: "(no question)" });
    // Repeated at the end of the question, where it carries the most weight:
    // the engine's own prompts say "using the resume" several times.
    const last = messages[messages.length - 1];
    if (system && last.role === "user") last.content += "\n\n(" + VOICE + ")";
    // The engine asks for short answers (some as small as 50 tokens). Thinking
    // is turned off so those tokens go to the answer itself, as with OpenAI.
    // temperature is not sent: the current API does not accept it.
    const response = await client.messages.create({
      model,
      max_tokens: Math.max(64, Number(req.max_tokens) || 1024),
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      ...(system ? { system } : {}),
      messages,
    });
    usage.calls++;
    usage.input += (response.usage && response.usage.input_tokens) || 0;
    usage.output += (response.usage && response.usage.output_tokens) || 0;
    const content = response.stop_reason === "refusal" ? ""
      : response.content.filter(b => b.type === "text").map(b => b.text).join("").trim();
    return {
      choices: [{ message: { role: "assistant", content }, finish_reason: response.stop_reason }],
      usage: { prompt_tokens: response.usage?.input_tokens || 0, completion_tokens: response.usage?.output_tokens || 0 },
    };
  };
  return { chat: { completions: { create } }, usage, model };
}
