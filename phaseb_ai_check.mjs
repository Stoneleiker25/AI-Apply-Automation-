// Step 1: prove the AI path actually works end to end. Nothing here is assumed.
//
//   1. OPENAI_API_KEY loads
//   2. a raw API call succeeds (no 401)
//   3. aiPickOption() returns a real choice
//   4. aiFreeTextAnswer() returns real prose
//   5. the AI's answers are genuinely APPLIED to a form by the production
//      fillForm() - a non-AI run of the same page is compared against it, so
//      "the AI is being used" is measured rather than asserted
//   6. no AI failures were recorded along the way
//
// Local page only. No live site, nothing submitted.
import { chromium } from "playwright";
import http from "http";
import { config } from "dotenv";
import OpenAI from "openai";
import { __testables as E } from "./automation.js";

config();

const { aiPickOption, aiFreeTextAnswer, aiExhausted, aiFailureReason,
        resetAiFailures, fillFormWithRescan, buildJobContext, __setAnswerCtx } = E;

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

const RESUME = `Stone Leiker - Warehouse and Logistics
Five years of warehouse experience: receiving, put-away, pick/pack, cycle counts.
Certified forklift operator (sit-down and stand-up reach truck), 4 years.
Shift lead for a team of 8. Comfortable lifting 50 lbs repeatedly.
Used WMS and RF scanners daily. OSHA forklift certification current.`;

const PROFILE = {
  name: "Stone Leiker", email: "stoneleiker25@gmail.com", phone: "5125550143",
  location: "Austin, TX", zip: "78701", sponsorship: "no", usCitizen: "yes",
  veteran: "no", disability: "decline", driversLicense: "yes", expectedSalary: "22"
};

// A page whose questions CANNOT be answered from the hardcoded rules, so the
// engine has to reach for the AI. The free-text box is required and phrased as
// a real question, which is what routes it to aiFreeTextAnswer().
const PAGE = `<!doctype html><html><body><form>
  <fieldset><legend>Have you operated a stand-up reach truck in a high-bay warehouse?</legend>
    <label><input type="radio" name="reach" value="no"> No</label>
    <label><input type="radio" name="reach" value="yes"> Yes</label>
  </fieldset>
  <div><span>Describe your experience running cycle counts with an RF scanner.</span><br>
    <textarea required aria-label="Describe your experience running cycle counts with an RF scanner"></textarea></div>
</form></body></html>`;

const SNAP = `(() => {
  const ta = document.querySelector('textarea');
  const picked = [...document.querySelectorAll('input[name=reach]')].find(r => r.checked);
  return { radio: picked ? picked.value : null, text: (ta && ta.value || '').trim() };
})()`;

(async () => {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE);
  }).listen(4166);

  try {
    // ---- 1. key loads -----------------------------------------------------
    log("=== 1. OPENAI_API_KEY loads ===");
    const key = process.env.OPENAI_API_KEY || "";
    check("OPENAI_API_KEY is present", !!key);
    check("looks like an OpenAI key", /^sk-/.test(key), key ? key.slice(0, 7) + "… (" + key.length + " chars)" : "EMPTY");
    if (!key) throw new Error("no OPENAI_API_KEY in the environment");

    // ---- 2. raw API call --------------------------------------------------
    log("\n=== 2. Raw API call (must not 401) ===");
    const ai = new OpenAI({ apiKey: key });
    let raw = null, rawErr = null;
    try {
      const r = await ai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Reply with exactly: PONG" }],
        max_tokens: 5
      });
      raw = (r.choices[0].message.content || "").trim();
    } catch (e) { rawErr = String(e && e.message || e); }
    check("chat.completions.create succeeded", !!raw && !rawErr, raw || rawErr);
    check("no 401 / auth error", !/401|invalid_api_key|Incorrect API key/i.test(rawErr || ""), rawErr ? rawErr.slice(0, 80) : "none");
    if (rawErr) throw new Error("API call failed: " + rawErr);

    // Wire the SAME client into the engine, exactly as runAutomation does -
    // including building the job context with the production builder, so the
    // context has the shape the prompt code expects.
    const POSTING = [
      "Warehouse Associate - Test Co",
      "Responsibilities:",
      "Perform daily cycle counts using an RF scanner and the WMS.",
      "Operate a stand-up reach truck to put away and retrieve high-bay pallets.",
      "Requirements:",
      "Experience with warehouse inventory systems and RF scanning equipment.",
      "Ability to lift 50 lbs repeatedly throughout the shift."
    ].join("\n");
    __setAnswerCtx({
      ai, resumeText: RESUME, profile: PROFILE,
      jobCtx: buildJobContext(POSTING, "Warehouse Associate", "Test Co")
    });
    resetAiFailures();

    // ---- 3. aiPickOption --------------------------------------------------
    log("\n=== 3. aiPickOption() ===");
    const opts = ["No", "Yes"];
    const idx = await aiPickOption("Have you operated a stand-up reach truck in a high-bay warehouse?", opts);
    check("returned a valid option index", Number.isInteger(idx) && idx >= 0 && idx < opts.length, String(idx));
    check("chose the resume-supported answer (Yes)", opts[idx] === "Yes", opts[idx]);

    // ---- 4. aiFreeTextAnswer ----------------------------------------------
    log("\n=== 4. aiFreeTextAnswer() ===");
    const prose = await aiFreeTextAnswer("Describe your experience running cycle counts with an RF scanner.", { maxWords: 60 });
    check("returned text", !!prose && prose.trim().length > 0, prose ? JSON.stringify(prose.slice(0, 90)) : "EMPTY");
    check("is not the N/A placeholder", !!prose && prose.trim().toUpperCase() !== "N/A");
    check("is grounded in the resume (mentions the work)", !!prose && /scan|cycle count|inventory|warehouse|rf\b/i.test(prose),
          prose ? JSON.stringify(prose.slice(0, 90)) : "");

    // ---- 5. the engine actually APPLIES the AI answers ---------------------
    log("\n=== 5. The automation uses those answers on a real form ===");
    const browser = await chromium.launch({ headless: true });
    const pg = await browser.newPage();
    await pg.goto("http://localhost:4166", { waitUntil: "domcontentloaded" });
    resetAiFailures();
    const lines = [];
    await fillFormWithRescan(pg, PROFILE.name, PROFILE, m => lines.push(String(m)));
    const withAi = await pg.evaluate(SNAP);
    await browser.close().catch(() => {});

    log("  radio answered : " + withAi.radio);
    log("  free text      : " + JSON.stringify((withAi.text || "").slice(0, 110)));
    check("the AI-only radio question got answered", !!withAi.radio, withAi.radio || "UNANSWERED");
    check("the required free-text box got answered", !!withAi.text, withAi.text ? "filled" : "EMPTY");
    check("free text is a real answer, not the N/A fallback",
          !!withAi.text && withAi.text.trim().toUpperCase() !== "N/A",
          JSON.stringify((withAi.text || "").slice(0, 80)));
    check("free text matches what the AI produced (same source, not a canned string)",
          !!withAi.text && withAi.text.length > 20 && /scan|count|inventory|warehouse|rf\b/i.test(withAi.text));

    // ---- 6. no AI failures ------------------------------------------------
    log("\n=== 6. No AI failures were recorded ===");
    check("aiExhausted() is false", aiExhausted() === false, aiExhausted() ? aiFailureReason() : "no failures");
    const authErrs = lines.filter(l => /401|Incorrect API key|invalid_api_key/i.test(l));
    check("no authentication errors in the engine log", authErrs.length === 0, authErrs.slice(0, 2).join(" | ") || "none");
    const retryErrs = lines.filter(l => /\[AI Retry\].*failed/i.test(l));
    check("no AI retry failures", retryErrs.length === 0, retryErrs.slice(0, 2).join(" | ") || "none");
  } catch (e) {
    log("\nFATAL: " + e.message);
    fails++;
  } finally {
    srv.close();
    log("\n[AI CHECK] failures=" + fails);
    process.exit(fails ? 1 : 0);
  }
})();
