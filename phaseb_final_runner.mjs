// Outer runner for the Phase B final verification.
//
// SimplyHired stops serving its Quick Apply handoff after the first couple of
// applications in a browser session, and discovery starts returning empty
// after a while too. So one process cannot produce 30 applications: this
// restarts phaseb_final_verification.mjs in a fresh browser session, with a
// cooldown between sessions, until the target is reached.
//
// State (and therefore progress) lives in screenshots/phaseb-final-state.json,
// so stopping and restarting this runner is safe.
import { spawn } from "child_process";
import fs from "fs";

const TARGET   = Number(process.env.PHASEB_TARGET || 30);
const COOLDOWN = Number(process.env.PHASEB_COOLDOWN_MS || 45000);
const MAX_SESSIONS = Number(process.env.PHASEB_MAX_SESSIONS || 60);
const STATE = "screenshots/phaseb-final-state.json";
const sleep = ms => new Promise(r => setTimeout(r, ms));

const progress = () => {
  try {
    const s = JSON.parse(fs.readFileSync(STATE, "utf8"));
    const counted = s.results.filter(r => r.counted);
    return { done: counted.length,
             completed: counted.filter(r => r.status === "reached_submit_dryrun" || r.status === "submitted").length,
             blocked: counted.length - counted.filter(r => r.status === "reached_submit_dryrun" || r.status === "submitted").length,
             skipped: s.results.length - counted.length, submitted: s.submitted };
  } catch { return { done: 0, completed: 0, blocked: 0, skipped: 0, submitted: 0 }; }
};

function runSession(n) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, ["phaseb_final_verification.mjs"], {
      env: { ...process.env, PHASEB_TARGET: String(TARGET) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const out = fs.createWriteStream("screenshots/phaseb-final-session-" + String(n).padStart(2, "0") + ".log");
    p.stdout.pipe(out); p.stderr.pipe(out);
    // A wedged session must not stall the whole run - but the cap has to clear
    // a full session's real work. Applications take 60-180s each, so four of
    // them plus discovery can legitimately run past fifteen minutes; that cap
    // was killing healthy sessions. Results are also persisted per application
    // now, so a kill here costs at most the application in flight.
    const kill = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 30 * 60 * 1000);
    p.on("exit", code => { clearTimeout(kill); out.end(); resolve(code); });
    p.on("error", () => { clearTimeout(kill); out.end(); resolve(-1); });
  });
}

(async () => {
  fs.mkdirSync("screenshots", { recursive: true });
  let stalled = 0;
  for (let n = 1; n <= MAX_SESSIONS; n++) {
    const before = progress();
    if (before.done >= TARGET) break;
    console.log("[runner] session " + n + " | " + before.done + "/" + TARGET +
                " (" + before.completed + " completed, " + before.blocked + " blocked, " +
                before.skipped + " skipped, " + before.submitted + " submitted)");
    await runSession(n);
    const after = progress();
    if (after.done === before.done) {
      stalled++;
      console.log("[runner]   no application produced this session (stall " + stalled + "/8)");
      // Discovery throttling eases off with time, so back off progressively.
      if (stalled >= 8) { console.log("[runner] giving up: 8 sessions in a row produced nothing"); break; }
      await sleep(COOLDOWN * Math.min(stalled, 4));
    } else {
      stalled = 0;
      console.log("[runner]   +" + (after.done - before.done) + " -> " + after.done + "/" + TARGET);
      await sleep(COOLDOWN);
    }
  }
  const f = progress();
  console.log("[runner] FINISHED " + f.done + "/" + TARGET +
              " (" + f.completed + " completed, " + f.blocked + " blocked, " +
              f.skipped + " skipped, " + f.submitted + " really submitted)");
  process.exit(0);
})();
