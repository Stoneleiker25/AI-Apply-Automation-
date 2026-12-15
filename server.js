import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import net from "net";
import childProc from "child_process";
import dotenv from "dotenv";
import { WebSocketServer } from "ws";
// The engine itself now runs inside worker.js child processes; the API server
// only needs the profile helpers.
import { listProfiles, deleteProfile, contactFromResume, extractPdfLinks } from "./automation.js"; // Pointing exactly to core engine file name
import { bgcEnabled, bgcTestMode, runCheck, listChecks, allowsApply, blockMessage, decideCheck } from "./backgroundcheck.js";
import "./contmem.js"; // container memory monitor — inert unless MEMWATCH=1
// Durable run/application store. Every function is a no-op when SQLite is
// unavailable, so the JSON-file paths below stay as the fallback.
import * as db from "./db.js";
// Claude reads an uploaded resume and fills the Dashboard (needs ANTHROPIC_API_KEY).
import * as resumeAI from "./resume_autofill.js";
// Individual Work Plan (SSA-1370): the step before Apply.
import { mountIwp } from "./iwp_routes.js";

dotenv.config();

// Keep the single-process server alive through stray async failures — e.g.
// a pending Playwright promise rejecting after Stop closes the browser.
// If the process died here, the container would restart and every dashboard
// fetch would fail ("Failed to fetch") until it came back.
process.on("unhandledRejection", (reason) => {
  console.error("UnhandledRejection (server kept alive):", reason);
});
process.on("uncaughtException", (err) => {
  console.error("UncaughtException (server kept alive):", err);
});

const app = express();
app.use(express.json({ limit: "5mb" }));
const upload = multer({ dest: "uploads/", limits: { fileSize: 10 * 1024 * 1024 } });

// --- Version / uptime (health + agent update checks) ---
const SERVER_STARTED = Date.now();
let SERVER_VERSION = "dev", PLAYWRIGHT_VERSION = null;
try {
  const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  SERVER_VERSION = pkg.version || "dev";
  PLAYWRIGHT_VERSION = (pkg.dependencies && pkg.dependencies.playwright) || null;
} catch {}

// --- Users ---
// Multi-user: set USERS on the server to a JSON array, e.g.
//   [{"user":"stone","password":"...","agentToken":"...","admin":true},
//    {"user":"chris","password":"...","agentToken":"..."}]
// Fallback (no USERS set): single "stone" admin using the legacy
// DASHBOARD_PASSWORD/AGENT_TOKEN env vars — exactly the Phase 1 behavior.
// With neither set, the server runs open as a single default user (local dev).
function loadUsers() {
  const raw = process.env.USERS || "";
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length) {
        return arr.map(u => ({
          user: String(u.user || "").toLowerCase(),
          password: String(u.password || ""),
          agentToken: String(u.agentToken || ""),
          admin: !!u.admin,
          role: String(u.role || "").toLowerCase()
        })).filter(u => u.user && u.password);
      }
    } catch (e) { console.error("USERS env var is not valid JSON:", e.message); }
  }
  return [{
    user: "stone",
    password: process.env.DASHBOARD_PASSWORD || "",
    agentToken: process.env.AGENT_TOKEN || "",
    admin: true
  }];
}
const USERS = loadUsers();

// Who may open the Dashboard Report (home option 2): admins and the CEO only.
//   REPORT_USERS="stone,chris"  - exactly these logins (takes precedence)
//   otherwise a USERS entry with "role":"admin" or "role":"ceo"
//   otherwise (neither configured) the admin flag, as before.
const REPORT_USERS = String(process.env.REPORT_USERS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
function canReport(u) {
  if (!u) return false;
  if (REPORT_USERS.length) return REPORT_USERS.includes(u.user);
  if (u.role) return u.role === "admin" || u.role === "ceo";
  return !!u.admin;
}

// Shared team clients: with SHARED_CLIENTS=1 every login reads and writes ONE
// client list - saved answers, resumes, application history, reports and the
// already-applied check - stored under the owner "team". Unset (the default,
// e.g. local VS Code runs) keeps each login's clients separate as before.
const SHARED_CLIENTS = /^(1|true|yes)$/i.test(process.env.SHARED_CLIENTS || "");
function dataOwner(u) {
  const name = typeof u === "string" ? u : (u && u.user) || "";
  return SHARED_CLIENTS ? "team" : name;
}
const AUTH_ENABLED = USERS.some(u => u.password);
if (!AUTH_ENABLED) console.warn("WARNING: no user passwords configured (USERS/DASHBOARD_PASSWORD) - dashboard runs UNPROTECTED single-user.");
console.log("Users: " + USERS.map(u => u.user + (u.admin ? "(admin)" : "") + (u.agentToken ? "" : " [no agent token]")).join(", "));

function userByName(name) {
  const n = String(name || "").toLowerCase();
  return USERS.find(u => u.user === n) || null;
}
function userByAgentToken(tok) {
  // timing-safe scan across all users' agent tokens
  let hit = null;
  for (const u of USERS) {
    if (u.agentToken && safeEqual(tok, u.agentToken)) hit = u;
  }
  return hit;
}

// --- Per-user sessions: ALL run state lives here. Nothing is shared. ---
const sessions = new Map(); // user -> session
function sess(user) {
  const key = typeof user === "string" ? user : user.user;
  let S = sessions.get(key);
  if (!S) {
    S = {
      user: key,
      // run state
      isRunning: false, logs: [], currentClient: "", stopRequested: false,
      setupPending: false, setupClient: "", setupContinueRequested: false,
      pauseRequested: false, mode: "idle", browserStatus: "closed",
      runStartedAt: null, runEndedAt: null, runId: null,
      jobProgress: null, submittedCount: 0, stuckCount: 0, skippedCount: 0,
      recentSubmitted: [], lastResults: null,
      desktopRun: false, cloudRun: false,
      // per-user uploads: { clientKey: { path, text } }
      clientResumes: {},
      // this user's desktop agent
      agent: null,            // { ws, name, version, platform, chromeVersion, connectedAt, lastSeen }
      agentMetrics: null,
      agentProfiles: null,    // saved clients ON the user's laptop (sent by agent)
      agentLastSeen: null,    // persists after disconnect (dashboard "last seen")
      // run timeline: [{t, event}] for debugging (capped)
      timeline: [],
      // watch-only live view
      watchers: new Set(),
      lastFrame: null
    };
    sessions.set(key, S);
  }
  return S;
}

// Only one CLOUD run at a time (single container Chrome); desktop runs are
// per-agent and fully concurrent.
let cloudRunUser = null;

// --- Phase 2: worker pool + job queue ---------------------------------------
// Chrome is the memory hog, not Node: measured ~385 MB idle and ~521 MB on a
// real search page, with the same launch options automation.js uses. A Render
// Standard instance is 2048 MB, so the safe default is 2 concurrent workers.
// Raise WORKER_COUNT after moving to a larger instance (4 GB fits ~7).
// Workers are child processes in THIS container because a Render service with
// a disk attached cannot scale to multiple instances.
const WORKER_COUNT = Math.max(1, parseInt(process.env.WORKER_COUNT || "2", 10) || 2);
// Worker i uses display :(BASE+i) and VNC port (VNC_PORT+i). Worker 0 reuses
// the display and x11vnc the Dockerfile already starts, so the single-worker
// path is byte-for-byte the behaviour that shipped before.
const DISPLAY_BASE = 99;

const workers = [];        // { id, proc, state, runId, user, display, vncPort, startedAt }
const jobQueue = [];       // FIFO: { runId, user, client, cfg, name, queuedAt }
const runIndex = new Map();// runId -> { user, workerId, state, name, queuedAt, startedAt, endedAt }
let completedRuns = 0, failedRuns = 0;

// Shared by the cloud onLog wrapper and agents' log messages.
// Formats from automation.js:
//   "[3/50] Job Title"    -> progress + current job
//   "  +++ SUBMITTED +++" -> submitted counter + recent list
//   "  ! Stuck N"         -> stuck counter
//   "  x <reason>"        -> skipped/error counter
function ingestLog(S, m) {
  S.logs.push(m);
  if (S.logs.length > 4000) S.logs.splice(0, S.logs.length - 4000); // bounded: long runs can't grow memory forever
  const jm = /^\[(\d+)\/(\d+)\]\s+(.*)$/.exec(m);
  if (jm) S.jobProgress = { current: +jm[1], total: +jm[2], title: jm[3] };
  if (m.includes("+++ SUBMITTED +++")) {
    S.submittedCount++;
    if (S.jobProgress) S.recentSubmitted = [S.jobProgress.title, ...S.recentSubmitted].slice(0, 5);
  } else if (m.trim().startsWith("! Stuck")) {
    S.stuckCount++;
  } else if (m.startsWith("  ~ Company site") || m.startsWith("  ~ Already applied") || m.startsWith("  ~ Left Indeed for another website")) {
    // A company-site posting the run passed over: not the engine's to
    // complete, so neither skipped nor failed - counted on its own.
    const k = S.jobProgress ? S.jobProgress.current + "|" + S.jobProgress.title : null;
    if (k == null || S.externalJob !== k) { S.externalCount++; S.externalJob = k; }
  } else if (m.startsWith("  x ")) {
    // Once per JOB: a skipped job logs its reason on two or three "x" lines,
    // so 11 skipped jobs used to show as 25. Keyed on the title too, because a
    // passed-over company-site posting hands its number to the next posting.
    const k = S.jobProgress ? S.jobProgress.current + "|" + S.jobProgress.title : null;
    if (k == null || S.skippedJob !== k) { S.skippedCount++; S.skippedJob = k; }
  }
  timelineTap(S, m);
}

// Run timeline: timestamped key events, derived from the same log stream.
const TIMELINE_MARKERS = [
  [/^\[(\d+)\/(\d+)\]\s+(.*)$/, (mm) => "Job " + mm[1] + "/" + mm[2] + ": " + mm[3]],
  [/\+ Apply$/, () => "Apply clicked"],
  [/Resume Attached:/, () => "Resume uploaded"],
  [/-> (Continue|Next|Save and continue)/, () => "Questions / Continue"],
  [/-> (Review|Continue to review|Preview)/, () => "Review"],
  [/\+\+\+ SUBMITTED \+\+\+/, () => "Submitted"],
  [/save\/close recovery/, () => "Save & Close recovery"],
  [/Application saved for manual completion/, () => "Draft saved"],
  [/! Stuck/, () => "Stuck in form"],
  [/PAUSED - you have control/, () => "Paused (manual control)"],
  [/Resumed by user/, () => "Resumed"],
  [/Please sign in to Indeed/, () => "Login required"],
  [/Login detected!/, () => "Login detected"],
  [/relaunching browser/, () => "Chrome crash - relaunching"],
  [/Browser relaunched/, () => "Browser relaunched"],
  [/^Fatal error/, () => "Fatal error"],
  [/=== STOPPED ===/, () => "Stopped"],
  [/^  ~ Company site/, () => "Company site - passed over, not counted"],
  [/=== DONE ===/, () => "Run finished"]
];
function timelineTap(S, m) {
  for (const [re, fmt] of TIMELINE_MARKERS) {
    const mm = re.exec(m);
    if (!mm) continue;
    S.timeline.push({ t: Date.now(), event: fmt(mm) });
    if (S.timeline.length > 200) S.timeline.splice(0, S.timeline.length - 200);
    return;
  }
}

function resetRunState(S, name) {
  S.isRunning = true;
  S.stopRequested = false;
  S.setupPending = false;
  S.setupClient = "";
  S.setupContinueRequested = false;
  S.pauseRequested = false;
  S.mode = "auto";
  S.browserStatus = "closed";
  S.runStartedAt = Date.now();
  S.runEndedAt = null;
  S.runId = S.user + "-" + Date.now().toString(36) + "-" + crypto.randomBytes(3).toString("hex");
  S.jobProgress = null;
  S.submittedCount = 0;
  S.stuckCount = 0;
  S.skippedCount = 0;
  S.skippedJob = null;
  S.externalCount = 0;
  S.externalJob = null;
  S.recentSubmitted = [];
  S.logs = [];
  S.timeline = [{ t: Date.now(), event: "Run started (" + name + ")" }];
  S.currentClient = name;
  S.lastResults = [];
  // Open the durable run row. null when SQLite is unavailable, which every
  // db.* call below tolerates.
  S.runDbId = db.startRun({ runId: S.runId, user: dataOwner(S.user), client: name });
}

// End-of-run bookkeeping (used by the agent result path; the cloud path
// mirrors it inline). History files are per-user: results_<user>_<ts>.json
function finishRun(S, results) {
  if (Array.isArray(results)) {
    S.logs.push("");
    S.logs.push("=== DONE ===");
    // Company-site postings were passed over, not applied to.
    const counted = results.filter(r => r.status !== "not_easy_apply" && r.status !== "already_applied");
    const passedOver = results.length - counted.length;
    S.logs.push("Total: " + counted.length + " | Submitted: " + results.filter(r => r.status === "submitted").length +
                (passedOver ? " | Passed over - company site or already applied (not counted): " + passedOver : ""));
    try { fs.writeFileSync("results_" + S.user + "_" + Date.now() + ".json", JSON.stringify(results, null, 2)); } catch (e) { console.error("results write failed:", e.message); }
    S.lastResults = results;
    // Durable copy. Results already streamed in one-by-one via "result_one"
    // are upserted, not duplicated - the UNIQUE(user, client, job_url) key
    // makes this a safe backstop for anything that never streamed.
    db.recordResults(dataOwner(S.user), S.runDbId, results);
    db.finishRun(S.runDbId, {
      total: counted.length,
      submitted: results.filter(r => r.status === "submitted").length,
      status: "done"
    });
  } else {
    S.lastResults = [];
    // A run the operator stopped is not a failure, and must not read as one.
    db.finishRun(S.runDbId, { status: S.stopRequested ? "stopped" : "failed" });
  }
  S.runDbId = null;
  if (S.cloudRun && cloudRunUser === S.user) cloudRunUser = null;
  S.desktopRun = false;
  S.cloudRun = false;
  S.isRunning = false;
  S.currentClient = "";
  S.stopRequested = false;
  S.pauseRequested = false;
  S.mode = "idle";
  S.browserStatus = "closed";
  S.runEndedAt = Date.now();
}

// --- worker pool ------------------------------------------------------------
// Each worker is a child process running worker.js, which calls the SAME
// runAutomation() from automation.js. No second engine exists: worker.js has
// no browser logic of its own, it only relays control flags and log lines.
function spawnDisplay(display, vncPort) {
  // Worker 0 reuses the Xvfb/x11vnc the Dockerfile already starts, so the
  // single-worker path is unchanged. Extra workers get their own display so
  // their Chrome - and their viewer - are fully isolated from each other.
  if (process.platform === "win32") return;      // local dev: no X server
  try {
    // Same size as the Dockerfile's display (SCREEN_SIZE): smaller than full HD
    // so the live viewer streams fewer pixels and Chrome fills the screen.
    childProc.spawn("Xvfb", [display, "-screen", "0", (process.env.SCREEN_SIZE || "1440x900") + "x24", "-nolisten", "tcp"],
      { stdio: "ignore", detached: true }).unref();
    setTimeout(() => {
      try {
        childProc.spawn("fluxbox", ["-display", display], { stdio: "ignore", detached: true }).unref();
        childProc.spawn("x11vnc", ["-display", display, "-localhost", "-rfbport", String(vncPort),
          "-forever", "-shared", "-nopw", "-quiet", "-loop", "-xkb", "-add_keysyms",
          "-clear_mods", "-skip_dups", "-noxrecord", "-wait", "5", "-defer", "5"],
          { stdio: "ignore", detached: true }).unref();
      } catch (e) { console.error("x11vnc spawn failed for " + display + ":", e.message); }
    }, 1200);
  } catch (e) { console.error("Xvfb spawn failed for " + display + ":", e.message); }
}

function workerById(id) { return workers.find(w => w.id === id); }

function startWorker(i) {
  const display = ":" + (DISPLAY_BASE + i);
  const vncPort = VNC_PORT + i;
  if (i > 0) spawnDisplay(display, vncPort);          // worker 0 already has one

  const proc = childProc.fork(path.join(process.cwd(), "worker.js"), [], {
    env: { ...process.env, WORKER_ID: String(i), DISPLAY: display },
    stdio: ["ignore", "inherit", "inherit", "ipc"]
  });

  const w = { id: i, proc, state: "idle", runId: null, user: null, display, vncPort, startedAt: null };
  const existing = workerById(i);
  if (existing) Object.assign(existing, w); else workers.push(w);

  proc.on("message", (msg) => onWorkerMessage(i, msg));
  proc.on("exit", (code) => {
    const ww = workerById(i);
    console.error("worker " + i + " exited (code " + code + ")");
    // A crash must fail only THIS job. Other workers and the API keep running.
    if (ww && ww.runId) {
      const S = sess(ww.user);
      S.logs.push("Fatal error: worker crashed (exit " + code + ")");
      finishRun(S, null);
      const r = runIndex.get(ww.runId); if (r) { r.state = "failed"; r.endedAt = Date.now(); }
      failedRuns++;
    }
    if (ww) { ww.state = "idle"; ww.runId = null; ww.user = null; }
    setTimeout(() => { try { startWorker(i); } catch (e) { console.error("worker respawn failed:", e.message); } }, 2000);
    setImmediate(dispatchQueue);
  });
  return w;
}

function onWorkerMessage(id, msg) {
  const w = workerById(id);
  if (!w || !msg || typeof msg !== "object") return;
  if (msg.type === "ready") return;
  const S = w.user ? sess(w.user) : null;
  if (!S) return;

  switch (msg.type) {
    case "log":            ingestLog(S, msg.m); break;
    case "mode":           S.mode = msg.mode; break;
    case "browserStatus":  S.browserStatus = msg.browserStatus; break;
    case "setup":
      S.setupPending = !!msg.pending;
      S.setupClient = msg.pending ? (msg.client || S.currentClient) : "";
      if (!msg.pending) S.setupContinueRequested = false;
      break;
    case "state":
      if (msg.state === "running") w.state = "busy";
      break;
    // One finished application, streamed as it completes. This is what makes a
    // run crash-safe: before this, a restart at job 40 of 50 lost all 40,
    // because results were only written when the whole run finished.
    case "result_one": {
      const appId = db.recordResult(dataOwner(S.user), S.runDbId, msg.result || {});
      if (appId && msg.result && msg.result.error) {
        db.recordEvent(appId, {
          level: "error",
          step: msg.result.lastStep,
          selector: msg.result.lastSelector,
          message: msg.result.error
        });
      }
      break;
    }
    case "done": {
      finishRun(S, msg.results || []);
      const r = runIndex.get(msg.runId); if (r) { r.state = "done"; r.endedAt = Date.now(); }
      completedRuns++;
      releaseWorker(w);
      break;
    }
    case "error": {
      if (String(S.user).startsWith("client:")) console.log("[client page] run for " + S.user + " ended: " + msg.message);
      if (msg.message === "Stopped by user") { S.logs.push("! Stopping..."); S.logs.push("=== STOPPED ==="); }
      else S.logs.push("Fatal error: " + msg.message);
      finishRun(S, null);
      const r = runIndex.get(msg.runId); if (r) { r.state = "failed"; r.endedAt = Date.now(); }
      failedRuns++;
      releaseWorker(w);
      break;
    }
  }
}

function releaseWorker(w) {
  w.state = "idle"; w.runId = null; w.user = null; w.startedAt = null;
  setImmediate(dispatchQueue);
}

// Push the latest control flags to the worker running this user's job.
function syncWorkerControl(S) {
  const w = workers.find(x => x.user === S.user && x.runId);
  if (!w) return false;
  try {
    w.proc.send({
      type: "control",
      stopRequested: !!S.stopRequested,
      pauseRequested: !!S.pauseRequested,
      setupContinueRequested: !!S.setupContinueRequested,
      viewerConnected: vncViewerCount > 0
    });
    return true;
  } catch { return false; }
}

// FIFO: the oldest queued job goes to the first idle worker.
function dispatchQueue() {
  for (;;) {
    if (!jobQueue.length) return;
    const w = workers.find(x => x.state === "idle" && x.proc && x.proc.connected);
    if (!w) return;                       // everyone busy: the job waits, never rejected
    const job = jobQueue.shift();
    const S = sess(job.user);
    w.state = "busy"; w.runId = job.runId; w.user = job.user; w.startedAt = Date.now();
    const r = runIndex.get(job.runId);
    if (r) { r.state = "running"; r.workerId = w.id; r.startedAt = Date.now(); }
    S.workerId = w.id;
    S.logs.push("Assigned to worker " + w.id + " (display " + w.display + ")");
    try {
      w.proc.send({ type: "start", runId: job.runId, client: job.client, cfg: job.cfg });
    } catch (e) {
      S.logs.push("Fatal error: could not hand the job to worker " + w.id + ": " + e.message);
      finishRun(S, null);
      if (r) { r.state = "failed"; r.endedAt = Date.now(); }
      failedRuns++;
      releaseWorker(w);
    }
  }
}

function queueView() {
  return {
    workerCount: WORKER_COUNT,
    workers: workers.map(w => ({
      id: w.id, state: w.state, runId: w.runId, user: w.user,
      display: w.display, vncPort: w.vncPort,
      runtimeSec: w.startedAt ? Math.floor((Date.now() - w.startedAt) / 1000) : null
    })),
    waiting: jobQueue.length,
    running: workers.filter(w => w.state === "busy").length,
    idle: workers.filter(w => w.state === "idle").length,
    completed: completedRuns,
    failed: failedRuns
  };
}

// Container memory/CPU snapshot (cgroup v2 with v1 fallbacks; all nulls on
// Windows/local dev where cgroups don't exist).
function cgNum(p) {
  try {
    const v = fs.readFileSync(p, "utf8").trim();
    if (v === "max") return null;
    const n = Number(v);
    return Number.isFinite(n) && n < 1e15 ? n : null;
  } catch { return null; }
}
let _lastCpu = null;
function sampleMetrics() {
  const mem = {
    rss: process.memoryUsage().rss,
    containerUsed: cgNum("/sys/fs/cgroup/memory.current") ?? cgNum("/sys/fs/cgroup/memory/memory.usage_in_bytes"),
    containerLimit: cgNum("/sys/fs/cgroup/memory.max") ?? cgNum("/sys/fs/cgroup/memory/memory.limit_in_bytes")
  };
  let cpuPct = null;
  try {
    const m = /usage_usec (\d+)/.exec(fs.readFileSync("/sys/fs/cgroup/cpu.stat", "utf8"));
    if (m) {
      const usec = Number(m[1]), now = Date.now();
      if (_lastCpu && now > _lastCpu.time) {
        cpuPct = Math.round(((usec - _lastCpu.usec) / ((now - _lastCpu.time) * 1000)) * 1000) / 10;
      }
      _lastCpu = { usec, time: now };
    }
  } catch {}
  return { mem, cpuPct };
}

// x11vnc (Docker) listens here, localhost only; the viewer is unavailable
// on local Windows dev where the headed Chrome window is directly visible.
const VNC_PORT = 5900;
const VIEWER_AVAILABLE = process.platform !== "win32" && !!process.env.DISPLAY;
let vncViewerCount = 0; // cloud VNC viewer connections (shared container desktop)

const PORT = process.argv[2] || process.env.PORT || 3000;

// --- Helper ---
// The client's resume: from memory, else the file saved by the last upload
// (uploads/<user>__<client>.pdf or .txt) - so a restart does not lose it.
async function resumeFor(S, user, name) {
  const key = clientKey(name);
  if (S.clientResumes[key] && S.clientResumes[key].path && fs.existsSync(S.clientResumes[key].path)) return S.clientResumes[key];
  for (const ext of [".pdf", ".txt"]) {
    const file = path.join("uploads", user + "__" + key + ext);
    if (!fs.existsSync(file)) continue;
    let text = "";
    try {
      if (ext === ".txt") text = fs.readFileSync(file, "utf-8");
      else { const pp = (await import("pdf-parse")).default; text = (await pp(fs.readFileSync(file))).text; }
    } catch {}
    S.clientResumes[key] = { path: path.resolve(file), text, originalName: path.basename(file) };
    return S.clientResumes[key];
  }
  return { path: null, text: "" };
}

function clientKey(name) {
  return (name || "default").replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
}

// --- Auth (per user) ---
app.set("trust proxy", 1); // Render's proxy: req.secure reflects the client connection

function getCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Cookie: dash=<user>.<hmac(password, "dash-v2:"+user)> — deterministic (no
// session store, survives restarts), revocable per user by changing their
// password, and unforgeable without it.
function cookieTokenFor(u) {
  return crypto.createHmac("sha256", u.password || "open").update("dash-v2:" + u.user).digest("hex");
}
function cookieFor(u) {
  return u.user + "." + cookieTokenFor(u);
}
// Returns the authenticated user object, or null. In open mode (no
// passwords configured) every request is the first (default) user.
function isAuthed(req) {
  if (!AUTH_ENABLED) return USERS[0];
  const c = getCookie(req, "dash");
  const dot = c.indexOf(".");
  if (dot < 1) return null;
  const u = userByName(c.slice(0, dot));
  if (!u || !u.password) return null;
  return safeEqual(c.slice(dot + 1), cookieTokenFor(u)) ? u : null;
}

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>AI Job Automation - Login</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet">
<style>body{font-family:'Inter',sans-serif;background:#0b1120;color:#e6eaf2;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#121a2c;border:1px solid #233049;border-radius:12px;padding:32px;width:320px}
h1{font-size:20px;color:#fff;margin:0 0 18px}
input{width:100%;box-sizing:border-box;background:#0b1120;border:1px solid #2c3a55;border-radius:8px;padding:11px 13px;color:#fff;font-size:14px;outline:none;margin-bottom:12px}
input:focus{border-color:#5b8cff}
button{width:100%;padding:12px;border:none;border-radius:10px;background:linear-gradient(135deg,#5b8cff,#3f6fe0);color:#fff;font-size:15px;font-weight:700;cursor:pointer}
.err{color:#f05d5d;font-size:13px;min-height:18px;margin-bottom:8px}</style><link rel="stylesheet" href="/theme.css"></head>
<body><div class="card"><h1>Dashboard Login</h1>
<div class="err" id="err"></div>
<input type="text" id="un" placeholder="Username" autocomplete="username" autofocus>
<input type="password" id="pw" placeholder="Password" autocomplete="current-password" onkeydown="if(event.key==='Enter')go()">
<button onclick="go()">Sign In</button></div>
<script>
async function go(){
  const un = document.getElementById('un').value.trim();
  const pw = document.getElementById('pw').value;
  try {
    const r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:un,password:pw})});
    if (r.ok) location.reload();
    else document.getElementById('err').textContent = 'Wrong username or password';
  } catch(e) { document.getElementById('err').textContent = e.message; }
}
</script></body></html>`;

app.post("/api/login", (req, res) => {
  if (!AUTH_ENABLED) return res.json({ ok: true, user: USERS[0].user });
  const { user, password } = req.body || {};
  const u = userByName(user);
  if (!u || !password || !u.password || !safeEqual(password, u.password)) {
    return res.status(401).json({ error: "Wrong username or password" });
  }
  res.setHeader("Set-Cookie",
    "dash=" + cookieFor(u) + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800" + (req.secure ? "; Secure" : ""));
  res.json({ ok: true, user: u.user, admin: u.admin });
});

app.post("/api/logout", (req, res) => {
  res.setHeader("Set-Cookie", "dash=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
  res.json({ ok: true });
});

// ============================================================================
// Client sign-in page (/c) - outside the team login.
// A client types the sign-in code from their row on the Dashboard. That starts
// the SAME run the Dashboard's Start button would (their saved details), and
// shows the client ONLY their own Chrome while Indeed asks them to sign in.
// The moment they are signed in, their view is cut and the robot applies in
// the background; results land in the team's list as usual. The client never
// sees the Dashboard, the robot's log, or anyone else.
// ============================================================================
const PORTAL_TTL_MS = 30 * 60 * 1000;
const portalTokens = new Map();   // token -> { key, client, owner, runId, expires, signedIn, sockets:Set }
const portalTries = new Map();    // ip -> { n, resetAt }
const PORTAL_MAX_TRIES = 8;       // wrong codes per IP per 15 minutes

function portalProfileFrom(fields) {
  // The same profile the Dashboard's startApply() builds from the form.
  const f = Object.assign({}, fields || {});
  const p = {};
  for (const [k, v] of Object.entries(f)) if (!/^(shift|day)[A-Z]/.test(k)) p[k] = v;
  p.earliestStartDate = f.startDate || "";
  const ticked = pairs => pairs.filter(([id]) => f[id]).map(([, label]) => label).join(", ");
  p.availableShifts = ticked([["shiftMorning", "Morning"], ["shiftAfternoon", "Afternoon"], ["shiftNight", "Night"], ["shiftOvernight", "Overnight"], ["shiftAny", "Any shift"]]);
  p.availableDays = ticked([["dayMon", "Monday"], ["dayTue", "Tuesday"], ["dayWed", "Wednesday"], ["dayThu", "Thursday"], ["dayFri", "Friday"], ["daySat", "Saturday"], ["daySun", "Sunday"]]);
  return p;
}
function portalSignedIn(S) {
  return (S.logs || []).some(l => /Login detected!|Logged in with saved session|Indeed is open and signed in/.test(String(l)));
}
function portalToken(req) {
  const t = getCookie(req, "cpt");
  const tok = t && portalTokens.get(t);
  if (!tok || tok.expires < Date.now()) return null;
  return tok;
}
function portalCloseView(tok) {
  for (const ws of tok.sockets) { try { ws.close(); } catch {} }
  tok.sockets.clear();
}
setInterval(() => {
  const now = Date.now();
  for (const [t, tok] of portalTokens) {
    const S = sess(tok.key);
    if (!tok.signedIn && S.isRunning && portalSignedIn(S)) { tok.signedIn = true; portalCloseView(tok); }
    if (tok.expires < now) {
      // Never signed in and the page was left: stop the waiting run.
      if (!tok.signedIn && S.isRunning && S.runId === tok.runId) { S.stopRequested = true; syncWorkerControl(S); }
      portalCloseView(tok);
      portalTokens.delete(t);
    }
  }
}, 2000).unref();

app.get(["/c", "/c/:code"], (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(process.cwd(), "client_portal.html"), { dotfiles: "allow" });
});
app.use("/c/novnc", express.static(path.join(process.cwd(), "node_modules", "@novnc", "novnc")));

app.post("/c/api/start", async (req, res) => {
  const ip = req.ip || "?";
  const tries = portalTries.get(ip);
  if (tries && tries.resetAt > Date.now() && tries.n >= PORTAL_MAX_TRIES)
    return res.status(429).json({ error: "Too many tries. Please wait 15 minutes, or ask your coordinator for your code." });
  const hit = db.clientForAccessCode((req.body || {}).code);
  if (!hit) {
    const t = tries && tries.resetAt > Date.now() ? tries : { n: 0, resetAt: Date.now() + 15 * 60 * 1000 };
    t.n++; portalTries.set(ip, t);
    return res.status(401).json({ error: "That code doesn't match. Check it and try again." });
  }
  portalTries.delete(ip);
  if (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY)
    return res.status(503).json({ error: "Sign-in is not available right now. Please contact your coordinator." });
  const name = hit.client, owner = hit.user, key = "client:" + clientKey(name);
  const S = sess(key);

  // Already started from this page: hand back the same session.
  for (const [t, tok] of portalTokens) {
    if (tok.key === key && tok.expires > Date.now() && S.isRunning && S.runId === tok.runId) {
      res.setHeader("Set-Cookie", "cpt=" + t + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=1800" + (req.secure ? "; Secure" : ""));
      return res.json({ ok: true, client: name.split(" ")[0] });
    }
  }
  // The same client's Chrome is already in use (the team is running them):
  // two Chromes cannot share one saved login.
  const ck = clientKey(name);
  const busy = [...runIndex.values()].some(r => (r.state === "running" || r.state === "queued") && clientKey(r.name) === ck);
  if (busy) return res.status(409).json({ error: "Your account is busy with an application right now. Please try again in a little while." });

  const row = db.getClient(owner, name);
  const fields = (row && row.data) || {};
  const role = String(fields.role || "").trim();
  const resumeInfo = await resumeFor(S, owner, name);

  // Sex offender check: a rejected client cannot use this page; any other
  // non-clear result (possible match awaiting review, check failed) still lets
  // the client sign in to Indeed, but nothing is applied to. The page never
  // says why - the team reviews it on the Dashboard.
  let bgcHold = false;
  if (bgcEnabled()) {
    const chk = await runCheck({ user: owner, clientKey: clientKey(name), name, dob: fields.dateOfBirth });
    if (chk.status === "rejected") {
      console.log("[client page] " + name + ": refused - sex offender check rejected");
      return res.status(403).json({ error: "Sign-in is not available for this code. Please contact your coordinator." });
    }
    if (!allowsApply(chk)) {
      bgcHold = true;
      console.log("[client page] " + name + ": sex offender check " + chk.status + " - sign-in only, no applications");
    }
  }
  resetRunState(S, name);
  S.cloudRun = true;
  const job = {
    runId: S.runId, user: key, name,
    client: { name, role, searchQuery: fields.searchQuery || role, location: fields.location || "",
              resumeText: resumeInfo.text, resumePath: resumeInfo.path, profile: portalProfileFrom(fields) },
    cfg: { apiKey: process.env.OPENAI_API_KEY || "", maxJobs: 50, sources: ["indeed"], speed: "normal",
           // Not set up for applying yet (no Job Role or no resume saved): the
           // client just signs in, and the team starts the applications later.
           signInOnly: bgcHold || !role || !resumeInfo.path, skipUrls: db.appliedUrls(owner, name) },
    queuedAt: Date.now()
  };
  S.logs.push("=== Started by the client from the sign-in page ===");
  console.log("[client page] " + name + " signed in with their code - run " + job.runId + (job.cfg.signInOnly ? " (sign-in only: no Job Role or resume saved yet)" : ""));
  runIndex.set(job.runId, { user: key, workerId: null, state: "queued", name, queuedAt: job.queuedAt, startedAt: null, endedAt: null });
  jobQueue.push(job);
  dispatchQueue();

  const token = crypto.randomBytes(24).toString("hex");
  portalTokens.set(token, { key, client: name, owner, runId: job.runId, expires: Date.now() + PORTAL_TTL_MS, signedIn: false, sockets: new Set() });
  res.setHeader("Set-Cookie", "cpt=" + token + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=1800" + (req.secure ? "; Secure" : ""));
  res.json({ ok: true, client: name.split(" ")[0] });
});

// What the client's page shows - never the robot's log.
app.get("/c/api/status", (req, res) => {
  const tok = portalToken(req);
  if (!tok) return res.json({ state: "expired" });
  const S = sess(tok.key);
  const w = workers.find(x => x.runId === tok.runId);
  if (tok.signedIn || (S.runId === tok.runId && portalSignedIn(S))) {
    if (!tok.signedIn) { tok.signedIn = true; portalCloseView(tok); }
    return res.json({ state: "signed_in", applying: S.isRunning && !S.setupPending });
  }
  if (!S.isRunning || S.runId !== tok.runId) return res.json({ state: "ended" });
  if (!w) {
    const pos = jobQueue.findIndex(j => j.runId === tok.runId);
    return res.json({ state: "waiting", position: pos >= 0 ? pos + 1 : 0 });
  }
  res.json({ state: S.browserStatus === "running" ? "sign_in" : "opening" });
});

// A sign-in-only session (no Job Role saved yet) waits for this.
app.post("/c/api/done", (req, res) => {
  const tok = portalToken(req);
  if (!tok) return res.json({ ok: false });
  const S = sess(tok.key);
  if (S.runId === tok.runId && S.setupPending) { S.setupContinueRequested = true; syncWorkerControl(S); }
  res.json({ ok: true });
});

// Shared look for the staff pages. Public: the login page uses it too, and it
// holds nothing but styles.
app.get("/theme.css", (req, res) => {
  // no-cache = the browser re-checks each time (a quick 304 when unchanged),
  // so a new look shows right after a deploy.
  res.sendFile(path.join(process.cwd(), "theme.css"), { dotfiles: "allow", cacheControl: false, headers: { "Cache-Control": "no-cache" } });
});

// Gate everything below (dashboard, all APIs, noVNC assets, uploads) and
// attach the authenticated user to the request.
app.use((req, res, next) => {
  const u = isAuthed(req);
  if (u) { req.user = u; return next(); }
  if (req.method === "GET" && (req.path === "/" || req.path === "/apply" || req.path === "/iwp" || req.path === "/report" || req.path === "/viewer" || req.path.startsWith("/viewer/") || req.path === "/viewer-live")) return res.status(401).send(LOGIN_PAGE);
  return res.status(401).json({ error: "Unauthorized" });
});

// noVNC client assets for the live browser viewer (auth-gated above)
app.use("/vendor/novnc", express.static(path.join(process.cwd(), "node_modules", "@novnc", "novnc")));

// --- Dedicated full-window viewer ---
// Connects to the SAME /ws/vnc bridge (and therefore the same Xvfb desktop
// and the same Chrome the automation drives). Opening or closing this page
// never touches Chrome or the run — it is only another pair of eyes/hands.
const VIEWER_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Live Browser - AI Job Automation</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet">
<style>
html,body{margin:0;height:100%;background:radial-gradient(1200px 700px at 50% -10%,#18264a 0%,#0d1529 50%,#070b16 100%) fixed;font-family:'Inter','Segoe UI',sans-serif}
#topbar{position:fixed;top:0;left:0;right:0;height:40px;background:rgba(11,17,32,.88);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border-bottom:1px solid #233049;color:#c9d1df;display:flex;align-items:center;gap:14px;padding:0 14px;z-index:10;font-size:13px}
#topbar b{color:#5b8cff;white-space:nowrap}
#connStatus{padding:2px 10px;border-radius:12px;font-size:12px;background:#233049;color:#8e9ab0;white-space:nowrap}
#connStatus.on{background:#1a3a1a;color:#34c77b}
#connStatus.err{background:#3a1a1a;color:#f47a7a}
.tbtn{background:#172a4d;color:#5b8cff;border:none;border-radius:6px;padding:6px 12px;cursor:pointer;font-size:12px;font-family:inherit;font-weight:600;white-space:nowrap}
.tbtn:hover{background:#1e3561}
#hint{color:#6a7690;margin-left:auto;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1 1 0}
/* Fit: the remote screen sits centred on the dashboard background in a soft
   frame, with room below for the status label. 1:1 uses the whole area. */
#screen{position:absolute;top:54px;bottom:58px;left:16px;right:16px;overflow:hidden}
#screen.actual{overflow:auto;top:40px;bottom:0;left:0;right:0}
#screen:not(.actual) canvas{border-radius:10px;box-shadow:0 0 0 1px rgba(91,140,255,.22),0 24px 64px rgba(0,0,0,.6)}
/* Progress overlay: the VNC desktop is genuinely black whenever no Chrome
   window exists (before launch, between jobs, after a run ends). Rather than
   leave the user staring at nothing, say what the run is doing. */
#phase{position:absolute;top:40px;bottom:0;left:0;right:0;display:none;flex-direction:column;
  align-items:center;justify-content:center;gap:14px;color:#8aa;z-index:5;pointer-events:none;
  background:radial-gradient(ellipse at center,rgba(20,22,32,.92) 0%,rgba(0,0,0,.97) 70%)}
#phase.show{display:flex}
#phaseSpin{width:34px;height:34px;border:3px solid #1e2a3a;border-top-color:#5b8cff;border-radius:50%;
  animation:sp 1s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
#phaseText{font-size:15px;color:#cfe0ff;font-weight:600;letter-spacing:.3px;text-align:center;padding:0 20px}
#phaseSub{font-size:12px;color:#667;text-align:center;padding:0 20px;max-width:70ch}
#phasePill{position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:11;max-width:calc(100% - 32px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;box-shadow:0 6px 20px rgba(0,0,0,.45);background:rgba(16,22,38,.94);
  border:1px solid #223046;border-radius:20px;padding:6px 14px;font-size:12px;color:#a9b6cc;display:none}
#phasePill.show{display:block}
/* Last-good-frame keeper: when x11vnc legitimately paints an empty desktop
   (Chrome not up yet, mid-relaunch, window gone) cover it with the last frame
   that actually had content, so the view never flashes to black. */
#holdWrap{position:absolute;top:54px;bottom:58px;left:16px;right:16px;display:none;
  align-items:center;justify-content:center;background:transparent;z-index:4}
#holdWrap.show{display:flex}
#holdCanvas{max-width:100%;max-height:100%;filter:saturate(.85) brightness(.8);border-radius:10px;box-shadow:0 0 0 1px rgba(91,140,255,.22),0 24px 64px rgba(0,0,0,.6)}
/* Folded into #phasePill - one status label, never two on top of each other. */
#holdNote{display:none;position:absolute;bottom:16px;left:50%;transform:translateX(-50%);
  background:rgba(16,18,26,.92);border:1px solid #223046;border-radius:20px;
  padding:6px 14px;font-size:12px;color:#a9b6cc;white-space:nowrap}
</style><link rel="stylesheet" href="/theme.css"></head>
<body>
<div id="topbar">
  <b>Live Automation Browser</b>
  <span id="connStatus">connecting...</span>
  <button class="tbtn" id="scaleBtn" onclick="toggleScale()">View: Fit</button>
  <button class="tbtn" onclick="pasteToRemote()" title="Send your local clipboard to the remote browser and press Ctrl+V there">Paste</button>
  <button class="tbtn" onclick="typeClipboard()" title="Type your clipboard into the focused remote field, key by key (for fields that block pasting)">Type clip</button>
  <button class="tbtn" onclick="goFullscreen()" title="Fullscreen + capture all shortcuts (Esc, Ctrl+W...) like a local session">Fullscreen</button>
  <button class="tbtn" onclick="reconnect()">Reconnect</button>
  <span id="clipNote" style="color:#34c77b;font-size:11px"></span>
  <span id="hint">Same Chrome the AI drives &mdash; closing this tab never stops the automation.</span>
</div>
<div id="screen"></div>
<div id="holdWrap"><canvas id="holdCanvas"></canvas><div id="holdNote">Chrome is painting - showing the last frame</div></div>
<div id="phase"><div id="phaseSpin"></div><div id="phaseText">Connecting to the automation browser...</div><div id="phaseSub"></div></div>
<div id="phasePill"></div>
<script type="module">
import RFB from '/vendor/novnc/core/rfb.js';
let rfb = null, fit = true, retry = null;
let lastLocalClip = "", lastRemoteClip = "";
let clipTimer = null, noteTimer = null;

function status(text, cls) {
  const el = document.getElementById('connStatus');
  el.textContent = text;
  el.className = cls || '';
}
function clipNote(text) {
  const el = document.getElementById('clipNote');
  el.textContent = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(function () { el.textContent = ''; }, 2500);
}

// ---- clipboard sync: local computer <-> remote Chrome ----
// Local -> remote: push the local clipboard into the container's X
// clipboard whenever it changes, so Ctrl+V inside the remote Chrome pastes
// what you copied locally (passwords, emails, OTP codes).
async function pushLocalClipboard() {
  if (!rfb || !document.hasFocus()) return;
  try {
    const t = await navigator.clipboard.readText();
    if (t && t !== lastLocalClip && t !== lastRemoteClip) {
      lastLocalClip = t;
      rfb.clipboardPasteFrom(t);
      clipNote('clipboard: local → remote');
    }
  } catch (e) { /* permission not granted yet - the Paste button grants it */ }
}
window.addEventListener('focus', pushLocalClipboard);
document.addEventListener('visibilitychange', function () { if (!document.hidden) pushLocalClipboard(); });

// X keysym for a character (Latin-1 direct, Unicode via 0x01000000 rule).
function keysymOf(ch) {
  const c = ch.codePointAt(0);
  return c < 0x100 ? c : (0x01000000 | c);
}
function pressKey(ks, code) {
  rfb.sendKey(ks, code, true);
  rfb.sendKey(ks, code, false);
}
async function typeText(t) {
  if (!rfb) return;
  rfb.focus();
  for (const ch of t) {
    if (ch === '\\r') continue;
    if (ch === '\\n') { pressKey(0xFF0D, 'Enter'); continue; }
    pressKey(keysymOf(ch), null); // x11vnc -xkb -add_keysyms handles shift/symbols
    await new Promise(function (r) { setTimeout(r, 12); });
  }
}

// One-click paste: sync clipboard, then send Ctrl+V to the focused remote field.
window.pasteToRemote = async function () {
  if (!rfb) return;
  try {
    const t = await navigator.clipboard.readText();
    if (!t) { clipNote('local clipboard is empty'); return; }
    lastLocalClip = t;
    rfb.clipboardPasteFrom(t);
    rfb.focus();
    setTimeout(function () {
      rfb.sendKey(0xFFE3, 'ControlLeft', true);   // Ctrl down
      rfb.sendKey(0x76, 'KeyV', true);            // V down
      rfb.sendKey(0x76, 'KeyV', false);           // V up
      rfb.sendKey(0xFFE3, 'ControlLeft', false);  // Ctrl up - never left stuck
      clipNote('pasted into remote');
    }, 200);
  } catch (e) { clipNote('clipboard blocked - allow access and retry'); }
};

// Fallback for fields that block Ctrl+V: type the clipboard key by key.
window.typeClipboard = async function () {
  if (!rfb) return;
  try {
    const t = await navigator.clipboard.readText();
    if (!t) { clipNote('local clipboard is empty'); return; }
    clipNote('typing ' + t.length + ' chars...');
    await typeText(t);
    clipNote('typed into remote');
  } catch (e) { clipNote('clipboard blocked - allow access and retry'); }
};

// Fullscreen + Keyboard Lock: captures Esc, Ctrl+W, Ctrl+T, Alt+arrows etc.
// so every shortcut goes to the remote Chrome like a local session.
window.goFullscreen = async function () {
  try {
    await document.documentElement.requestFullscreen();
    if (navigator.keyboard && navigator.keyboard.lock) await navigator.keyboard.lock();
  } catch (e) {}
  if (rfb) rfb.focus();
};
document.addEventListener('fullscreenchange', function () {
  if (!document.fullscreenElement && navigator.keyboard && navigator.keyboard.unlock) {
    try { navigator.keyboard.unlock(); } catch (e) {}
  }
  if (rfb) rfb.focus();
});

function connect() {
  if (rfb) return;
  clearTimeout(retry);
  status('connecting...', '');
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  try {
    const runSeg = location.pathname.split('/viewer/')[1] || '';
    const vncUrl = proto + location.host + '/ws/vnc' + (runSeg ? '?run=' + encodeURIComponent(runSeg) : '');
    rfb = new RFB(document.getElementById('screen'), vncUrl);
    rfb.qualityLevel = 8;
    rfb.compressionLevel = 1;
    rfb.scaleViewport = fit;
    rfb.background = 'transparent';  // show the dashboard background, not noVNC grey
    rfb.focusOnClick = true;
    rfb.addEventListener('connect', function () {
      status('connected', 'on');
      if (window.__setVncConnected) window.__setVncConnected(true);
      if (rfb) rfb.focus();
      pushLocalClipboard();
      clearInterval(clipTimer);
      clipTimer = setInterval(pushLocalClipboard, 2000);
    });
    // Remote -> local: text copied inside the remote Chrome (Ctrl+C there)
    // lands on your local clipboard.
    rfb.addEventListener('clipboard', function (e) {
      const t = (e.detail && e.detail.text) || '';
      if (!t) return;
      lastRemoteClip = t;
      if (document.hasFocus()) {
        navigator.clipboard.writeText(t).then(function () { clipNote('clipboard: remote → local'); }).catch(function () {});
      }
    });
    rfb.addEventListener('disconnect', function () {
      rfb = null;
      clearInterval(clipTimer);
      if (window.__setVncConnected) window.__setVncConnected(false);
      status('disconnected - retrying...', 'err');
      retry = setTimeout(connect, 4000);
    });
  } catch (e) {
    rfb = null;
    status('error: ' + e.message, 'err');
    retry = setTimeout(connect, 4000);
  }
}
window.toggleScale = function () {
  fit = !fit;
  document.getElementById('screen').classList.toggle('actual', !fit);
  if (rfb) { rfb.scaleViewport = fit; rfb.focus(); }
  document.getElementById('scaleBtn').textContent = fit ? 'View: Fit' : 'View: 1:1';
};
window.reconnect = function () {
  if (rfb) { try { rfb.disconnect(); } catch (e) {} rfb = null; }
  connect();
};
// Keep keyboard focus on the remote screen, not on toolbar buttons.
document.getElementById('screen').addEventListener('mousedown', function () { if (rfb) rfb.focus(); });

// --- progress overlay -------------------------------------------------
// The VNC desktop is genuinely black whenever Chrome has no window up (before
// launch, between jobs, after a run ends) - VNC is incremental, so there is no
// frame to "refresh". Say what the run is doing instead of showing nothing.
// While a run IS live the picture is never covered: only a small corner pill.
const phaseEl = document.getElementById('phase');
const phaseText = document.getElementById('phaseText');
const phaseSub = document.getElementById('phaseSub');
const phasePill = document.getElementById('phasePill');

function phaseFromLog(line) {
  const s = String(line || '').toLowerCase();
  const has = (t) => s.indexOf(t) >= 0;
  if (has('launching browser') || has('runautomation entered')) return 'Opening Chrome...';
  if (has('relaunching browser')) return 'Chrome restarting...';
  if (has('please sign in to indeed')) return 'Waiting for you to sign in to Indeed...';
  if (has('login detected')) return 'Signed in - continuing...';
  if (has('simplyhired-only run')) return 'Opening SimplyHired...';
  if (has('simplyhired...')) return 'Loading SimplyHired search results...';
  if (has('  sh p')) return 'Reading SimplyHired results...';
  if (has('quick apply - clicking')) return 'Clicking Quick Apply...';
  if (has('handing off to the indeed')) return 'Redirecting to Indeed SmartApply...';
  if (has('indeed...')) return 'Loading Indeed search results...';
  if (has('got ') && has(' jobs')) return 'Opening job...';
  if (has('radio check')) return 'Answering screener questions...';
  if (has('[ai retry]')) return 'Waiting for AI response...';
  if (has('resume')) return 'Waiting for resume selection...';
  if (has('submitted')) return 'Submitting...';
  if (has('save recovery') || has('save and close') || has('saving draft')) return 'Saving draft...';
  if (has('waiting')) return 'Waiting for the page...';
  if (has('=== done ===')) return 'Run finished.';
  if (has('+ apply')) return 'Opening the application...';
  return '';
}

// --- last-good-frame keeper -------------------------------------------
// noVNC paints into its own canvas. x11vnc legitimately sends an empty desktop
// whenever Chrome has no window up, which reads to a human as "frozen black".
// Sample the live canvas cheaply (downscaled to 64x36); whenever it has real
// content, cache it. When it goes blank, show the cached frame instead of the
// blank desktop, and only swap back once a newer frame with content arrives.
const holdWrap = document.getElementById('holdWrap');
const holdCanvas = document.getElementById('holdCanvas');
const holdNote = document.getElementById('holdNote');
const hctx = holdCanvas.getContext('2d');
const probe = document.createElement('canvas'); probe.width = 64; probe.height = 36;
const pctx = probe.getContext('2d', { willReadFrequently: true });
let haveGoodFrame = false, blankSince = 0;

function liveCanvas() { return document.querySelector('#screen canvas'); }

function frameHasContent(cv) {
  try {
    if (!cv || !cv.width || !cv.height) return false;
    pctx.drawImage(cv, 0, 0, probe.width, probe.height);
    const d = pctx.getImageData(0, 0, probe.width, probe.height).data;
    let lit = 0;
    const total = probe.width * probe.height;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] > 24 || d[i + 1] > 24 || d[i + 2] > 24) lit++;
    }
    return (lit / total) > 0.02; // >2% of sampled pixels are not near-black
  } catch (e) { return false; }
}

function keepFrame() {
  const cv = liveCanvas();
  if (!cv) return;
  if (frameHasContent(cv)) {
    try {
      if (holdCanvas.width !== cv.width || holdCanvas.height !== cv.height) {
        holdCanvas.width = cv.width; holdCanvas.height = cv.height;
      }
      hctx.drawImage(cv, 0, 0);
      haveGoodFrame = true;
    } catch (e) {}
    blankSince = 0;
    holdWrap.classList.remove('show');   // live picture is good - show the real thing
  } else if (haveGoodFrame) {
    // Blank desktop but we have something better: hold it. Small delay avoids
    // reacting to a single transient repaint.
    if (!blankSince) blankSince = Date.now();
    if (Date.now() - blankSince > 400) holdWrap.classList.add('show');
  }
}
setInterval(keepFrame, 400);

let vncConnected = false;
async function pollPhase() {
  let st = null;
  try {
    const r = await fetch('/api/status', { credentials: 'same-origin' });
    if (r.ok) st = await r.json();
  } catch (e) {}
  const logs = (st && st.logs) || [];
  const last = logs.length ? logs[logs.length - 1] : '';
  const running = !!(st && st.running);
  const bs = (st && st.browserStatus) || '';
  // Chrome lifecycle first (the engine reports it), then the log-derived phase.
  const chromeLabel = bs === 'launching' ? 'Launching Chrome...'
                    : bs === 'closed'    ? 'Chrome closed - automation finished.'
                    : '';
  const label = chromeLabel || phaseFromLog(last) || (running ? 'Working...' : '');
  const p = st && st.progress;
  const sub = p ? ('Job ' + p.current + ' of ' + p.total + (p.title ? ' - ' + p.title : '')) : String(last || '').trim().slice(0, 140);
  holdNote.textContent = label ? (label + ' - showing the last frame') : 'Chrome is painting - showing the last frame';

  if (!vncConnected) {
    phaseText.textContent = running ? (label || 'Connecting to the automation browser...') : 'Connecting to the automation browser...';
    phaseSub.textContent = sub;
    phaseEl.classList.add('show'); phasePill.classList.remove('show');
  } else if (!running && !haveGoodFrame) {
    phaseText.textContent = bs === 'closed' ? 'Chrome closed - automation finished.' : 'No run in progress';
    phaseSub.textContent = 'This screen stays black until a run starts - there is no Chrome window to show yet. Start a run from the dashboard.';
    phaseEl.classList.add('show'); phasePill.classList.remove('show');
  } else {
    // Either a run is live, or we still have a good frame worth keeping on
    // screen after it ended - never cover the picture, just annotate it.
    phaseEl.classList.remove('show');
    const held = holdWrap.classList.contains('show');
    const text = (label || (held ? 'Chrome is painting' : '')) + (sub ? '  -  ' + sub : '') + (held ? '  (showing the last frame)' : '');
    phasePill.textContent = text;
    phasePill.classList.toggle('show', !!text.trim());
  }
}
window.__setVncConnected = function (v) { vncConnected = v; pollPhase(); };
setInterval(pollPhase, 1500);
pollPhase();

connect();
</script>
</body></html>`;

app.get("/viewer", (req, res) => res.send(VIEWER_PAGE));
// Per-run viewer: /viewer/<runId> shows only that run's worker.
app.get("/viewer/:runId", (req, res) => res.send(VIEWER_PAGE));

// --- Watch-only live view for desktop-agent runs ---
// Streams JPEG frames of the run owner's local Chrome (CDP screencast
// relayed through the agent). No input: the owner drives their own Chrome.
const VIEWER_LIVE_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Live View - AI Job Automation</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet">
<style>
html,body{margin:0;height:100%;background:radial-gradient(1200px 700px at 50% -10%,#18264a 0%,#0d1529 50%,#070b16 100%) fixed;font-family:'Inter','Segoe UI',sans-serif}
#topbar{position:fixed;top:0;left:0;right:0;height:40px;background:rgba(11,17,32,.88);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border-bottom:1px solid #233049;color:#c9d1df;display:flex;align-items:center;gap:14px;padding:0 14px;z-index:10;font-size:13px}
#topbar b{color:#5b8cff;white-space:nowrap}
#connStatus{padding:2px 10px;border-radius:12px;font-size:12px;background:#233049;color:#8e9ab0;white-space:nowrap}
#connStatus.on{background:#1a3a1a;color:#34c77b}
#connStatus.err{background:#3a1a1a;color:#f47a7a}
#hint{color:#6a7690;margin-left:auto;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1 1 0}
#wrap{position:absolute;top:54px;bottom:58px;left:16px;right:16px;display:flex;align-items:center;justify-content:center}
canvas{max-width:100%;max-height:100%;border-radius:10px;box-shadow:0 0 0 1px rgba(91,140,255,.22),0 24px 64px rgba(0,0,0,.6)}
/* Shown only until the first frame arrives, or when no run is active. Once
   frames flow the canvas keeps the last good frame, so gaps during navigation
   never blank the picture - we just annotate it with a corner pill. */
#phase{position:absolute;top:40px;bottom:0;left:0;right:0;display:none;flex-direction:column;
  align-items:center;justify-content:center;gap:14px;z-index:5;pointer-events:none;
  background:radial-gradient(ellipse at center,rgba(20,22,32,.92) 0%,rgba(0,0,0,.97) 70%)}
#phase.show{display:flex}
#phaseSpin{width:34px;height:34px;border:3px solid #1e2a3a;border-top-color:#5b8cff;border-radius:50%;animation:sp 1s linear infinite}
@keyframes sp{to{transform:rotate(360deg)}}
#phaseText{font-size:15px;color:#cfe0ff;font-weight:600;text-align:center;padding:0 20px}
#phaseSub{font-size:12px;color:#667;text-align:center;padding:0 20px;max-width:70ch}
#phasePill{position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:11;max-width:calc(100% - 32px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;box-shadow:0 6px 20px rgba(0,0,0,.45);background:rgba(16,22,38,.94);
  border:1px solid #223046;border-radius:20px;padding:6px 14px;font-size:12px;color:#a9b6cc;display:none}
#phasePill.show{display:block}
</style><link rel="stylesheet" href="/theme.css"></head>
<body>
<div id="topbar">
  <b>Desktop Run - Live View</b>
  <span id="connStatus">connecting...</span>
  <span id="hint">Watch-only &mdash; the run owner drives Chrome on their own computer.</span>
</div>
<div id="wrap"><canvas id="cv" width="1280" height="900"></canvas></div>
<div id="phase"><div id="phaseSpin"></div><div id="phaseText">Connecting...</div><div id="phaseSub"></div></div>
<div id="phasePill"></div>
<script>
(function () {
  var cv = document.getElementById('cv');
  var ctx = cv.getContext('2d');
  var statusEl = document.getElementById('connStatus');
  var phaseEl = document.getElementById('phase');
  var phaseText = document.getElementById('phaseText');
  var phaseSub = document.getElementById('phaseSub');
  var phasePill = document.getElementById('phasePill');
  var haveFrame = false, lastFrameAt = 0;
  function setStatus(t, c) { statusEl.textContent = t; statusEl.className = c || ''; }

  function phaseFromLog(line) {
    var s = String(line || '').toLowerCase();
    function has(t) { return s.indexOf(t) >= 0; }
    if (has('launching browser') || has('runautomation entered')) return 'Opening Chrome...';
    if (has('relaunching browser')) return 'Chrome restarting...';
    if (has('please sign in to indeed')) return 'Waiting for you to sign in to Indeed...';
    if (has('login detected')) return 'Signed in - continuing...';
    if (has('simplyhired-only run')) return 'Opening SimplyHired...';
    if (has('simplyhired...')) return 'Loading SimplyHired search results...';
    if (has('  sh p')) return 'Reading SimplyHired results...';
    if (has('quick apply - clicking')) return 'Clicking Quick Apply...';
    if (has('handing off to the indeed')) return 'Redirecting to Indeed SmartApply...';
    if (has('indeed...')) return 'Loading Indeed search results...';
    if (has('radio check')) return 'Answering screener questions...';
    if (has('[ai retry]')) return 'Waiting for AI response...';
    if (has('resume')) return 'Waiting for resume selection...';
    if (has('submitted')) return 'Submitting...';
    if (has('save recovery') || has('save and close')) return 'Saving draft...';
    if (has('waiting')) return 'Waiting for the page...';
    if (has('=== done ===')) return 'Run finished.';
    if (has('+ apply')) return 'Opening the application...';
    return '';
  }

  function pollPhase() {
    fetch('/api/status', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (st) {
      var logs = (st && st.logs) || [];
      var last = logs.length ? logs[logs.length - 1] : '';
      var running = !!(st && st.running);
      var label = phaseFromLog(last) || (running ? 'Working...' : '');
      var p = st && st.progress;
      var sub = p ? ('Job ' + p.current + ' of ' + p.total + (p.title ? ' - ' + p.title : '')) : String(last || '').trim().slice(0, 140);
      // Once a frame has arrived we never cover it again: gaps in the CDP
      // screencast (navigation, renderer swaps) simply leave the last good
      // frame on screen, annotated by the pill.
      if (haveFrame) {
        phaseEl.classList.remove('show');
        phasePill.textContent = label + (sub ? '  -  ' + sub : '');
        phasePill.classList.add('show');
        if (Date.now() - lastFrameAt > 4000) setStatus(running ? 'live (page busy)' : 'idle', 'on');
      } else {
        phaseText.textContent = running ? (label || 'Starting...') : 'No run in progress';
        phaseSub.textContent = running ? sub : 'Start a run from the dashboard to see the browser here.';
        phaseEl.classList.add('show');
        phasePill.classList.remove('show');
      }
    }).catch(function () {});
  }

  function connect() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var ws = new WebSocket(proto + location.host + '/ws/watch');
    ws.binaryType = 'blob';
    ws.onopen = function () { setStatus('connected - waiting for frames...', 'on'); };
    ws.onmessage = function (ev) {
      if (typeof ev.data === 'string') return;
      createImageBitmap(ev.data).then(function (img) {
        if (cv.width !== img.width || cv.height !== img.height) { cv.width = img.width; cv.height = img.height; }
        ctx.drawImage(img, 0, 0);
        haveFrame = true; lastFrameAt = Date.now();
        phaseEl.classList.remove('show');
        setStatus('live', 'on');
      }).catch(function () {});
    };
    ws.onclose = function () { setStatus('disconnected - retrying...', 'err'); setTimeout(connect, 4000); };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }
  setInterval(pollPhase, 1500);
  pollPhase();
  connect();
})();
</script>
</body></html>`;

app.get("/viewer-live", (req, res) => res.send(VIEWER_LIVE_PAGE));

// --- UI ---
// Home after sign-in: the three routes (IWP -> Apply; Report for admin/CEO).
app.get("/", (req, res) => {
  res.sendFile(path.join(process.cwd(), "home.html"), { dotfiles: "allow" });
});
app.get("/api/me", (req, res) => {
  res.json({ user: req.user.user, admin: !!req.user.admin, canReport: canReport(req.user) });
});

// Option 1: apply to jobs for clients (the dashboard that used to be at "/").
app.get("/apply", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>AI Job Automation</title>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    *{margin:0;padding:0;box-sizing:border-box}body{font-family:'Inter',sans-serif;background:#0b1120;color:#e6eaf2;min-height:100vh}.container{max-width:760px;margin:0 auto;padding:40px 24px}h1{font-size:28px;font-weight:700;color:#fff;margin-bottom:6px}.subtitle{color:#7b87a0;font-size:14px;margin-bottom:36px}.form-section{background:#121a2c;border:1px solid #233049;border-radius:12px;padding:28px;margin-bottom:20px}.section-title{font-size:14px;font-weight:700;color:#5b8cff;text-transform:uppercase;letter-spacing:1px;margin-bottom:14px;margin-top:10px;padding-bottom:8px;border-bottom:1px solid #233049}.form-row{display:flex;gap:12px;margin-bottom:14px}.form-group{flex:1;display:flex;flex-direction:column}label{font-size:11px;font-weight:600;color:#8e9ab0;text-transform:uppercase;letter-spacing:1px;margin-bottom:5px}input,select{background:#0b1120;border:1px solid #2c3a55;border-radius:8px;padding:11px 13px;color:#fff;font-family:'Inter',sans-serif;font-size:14px;outline:none}input:focus,select:focus{border-color:#5b8cff}input::placeholder{color:#4f5b73}.btn-row{display:flex;gap:10px;margin-top:4px}.btn{flex:1;padding:14px;border:none;border-radius:10px;font-family:'Inter',sans-serif;font-size:16px;font-weight:700;cursor:pointer;text-transform:uppercase;letter-spacing:1px}.btn-start{background:linear-gradient(135deg,#5b8cff,#3f6fe0);color:#fff}.btn-start:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(79,143,255,.3)}.btn-start:disabled{opacity:.4;cursor:not-allowed;transform:none}.btn-stop{background:linear-gradient(135deg,#f05d5d,#cc2222);color:#fff;display:none}.btn-stop:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(255,68,68,.3)}.checkbox-row{display:flex;gap:16px;margin-bottom:14px}.checkbox-label{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:14px;color:#c9d1df}.checkbox-label input[type=checkbox]{width:18px;height:18px;accent-color:#5b8cff}.upload-area{border:2px dashed #2c3a55;border-radius:10px;padding:18px;text-align:center;cursor:pointer;margin-bottom:14px;transition:all .2s}.upload-area:hover{border-color:#5b8cff}.upload-area.has-file{border-color:#34c77b;background:rgba(76,175,80,.08)}.upload-area input[type=file]{display:none}.upload-icon{font-size:28px;margin-bottom:6px}.upload-text{font-size:13px;color:#8e9ab0}.upload-filename{font-size:13px;color:#34c77b;font-weight:600;margin-top:4px}.login-note{background:#18223a;border:1px solid #2c3a5c;border-radius:8px;padding:14px;margin-bottom:14px;font-size:13px;color:#8888cc;line-height:1.5}.log-section{background:#121a2c;border:1px solid #233049;border-radius:12px;padding:20px;margin-top:20px}.log-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}.log-title{font-size:14px;font-weight:600;color:#8e9ab0;text-transform:uppercase;letter-spacing:1px}.status-badge{font-size:12px;padding:4px 10px;border-radius:20px;font-weight:600}.status-idle{background:#233049;color:#7b87a0}.status-running{background:#1a3a1a;color:#34c77b;animation:pulse 1.5s infinite}.status-done{background:#172a4d;color:#5b8cff}@keyframes pulse{0%,100%{opacity:1}50%{opacity:.6}}#logBox{font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.5;color:#a9b3c6;max-height:400px;overflow-y:auto;white-space:pre-wrap;word-break:break-all}#logBox .success{color:#34c77b}#logBox .error{color:#f05d5d}#logBox .info{color:#5b8cff}#logBox .warn{color:#f5a524}.results-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:16px}.result-card{background:#0b1120;border:1px solid #233049;border-radius:8px;padding:14px;text-align:center}.result-number{font-size:28px;font-weight:700}.result-label{font-size:10px;color:#7b87a0;text-transform:uppercase;letter-spacing:1px;margin-top:4px}.result-number.green{color:#34c77b}.result-number.yellow{color:#f5a524}.result-number.red{color:#f05d5d}.client-running{background:#1a2a1a;border:1px solid #2a4a2a;border-radius:8px;padding:10px 14px;margin-bottom:14px;font-size:13px;color:#34c77b;display:none}.hint{font-size:11px;color:#6a7690;margin-top:4px}
    .btn-view{background:linear-gradient(135deg,#8a5cf5,#5c3ccc);color:#fff;display:none}.btn-view:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(138,92,245,.3)}.btn-takectl{background:linear-gradient(135deg,#f5a524,#d4870f);color:#fff;display:none}.btn-takectl:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(255,152,0,.3)}.btn-resume{background:linear-gradient(135deg,#1fa870,#177d54);color:#fff;display:none}.btn-resume:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(31,168,112,.3)}.viewer-badge{font-size:11px;padding:3px 9px;border-radius:20px;background:#233049;color:#8e9ab0;margin-left:6px}.viewer-badge.on{background:#1a3a1a;color:#34c77b}.viewer-badge.warn{background:#3a2a1a;color:#f5a524}.login-banner{background:#2a1f0a;border:1px solid #4a3a1a;border-radius:8px;padding:12px 14px;margin-bottom:12px;font-size:13px;color:#ffb74d;line-height:1.5;display:none}.stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:10px;margin-bottom:14px}.progress-track{height:6px;background:#233049;border-radius:3px;overflow:hidden;margin-top:8px}.progress-fill{height:100%;background:linear-gradient(90deg,#5b8cff,#3f6fe0);width:0%;transition:width .4s}.btn-glow{animation:pulse 1.5s infinite}.cur-job{font-size:13px;color:#a9b3c6;margin-bottom:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.stat-small{font-size:18px !important;line-height:28px}.mini-btn{background:#172a4d;color:#5b8cff;border:none;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11px;font-family:'Inter',sans-serif;font-weight:600}.mini-btn:hover{background:#1e3561}#timelineBox{font-family:'JetBrains Mono',monospace;font-size:11px;color:#8e9ab0;max-height:170px;overflow-y:auto;line-height:1.7}#healthGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;font-size:12px;color:#a9b3c6}.health-card{background:#0b1120;border:1px solid #233049;border-radius:8px;padding:12px;line-height:1.7}.health-card b{color:#5b8cff;display:block;margin-bottom:4px;font-size:11px;text-transform:uppercase;letter-spacing:1px}
    /* Compact layout: form on the left, run controls on the right. Comes after
       the base rules above, so it only overrides sizes and spacing. */
    .container{max-width:1240px;padding:16px 16px 40px}h1{font-size:20px;margin-bottom:2px}.subtitle{font-size:12px;margin-bottom:10px}
    .tabs{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap}.tabs a{padding:5px 12px;border-radius:8px;text-decoration:none;font-size:13px;font-weight:600;background:#121a2c;border:1px solid #233049;color:#a9b6cc}.tabs a.on{background:#172a4d;border-color:#172a4d;color:#5b8cff;font-weight:700}
    .apply-layout{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:8px;align-items:start}.apply-side{position:sticky;top:10px}
    @media(max-width:980px){.apply-layout{grid-template-columns:minmax(0,1fr) 220px}}@media(max-width:680px){.apply-layout{grid-template-columns:minmax(0,1fr)}.apply-side{position:static}}
    .form-section,.log-section{border-radius:10px;padding:10px 12px;margin:0 0 8px}
    .section-title,.log-title{font-size:13px;color:#fff;text-transform:none;letter-spacing:0;margin:0 0 6px;padding:0;border:0;font-weight:700}.log-header{margin-bottom:6px;gap:8px;flex-wrap:wrap}
    .form-row{flex-wrap:wrap;gap:7px 10px;margin-bottom:7px;align-items:flex-end}.form-row:last-child{margin-bottom:0}
    .form-group{flex:1 1 150px;max-width:220px;min-width:0}.form-group.sm{flex:0 1 118px}.form-group.xs{flex:0 1 66px}.form-group.md{flex:0 1 160px}.form-group.long{flex:1 1 220px;max-width:340px}.form-group.full{flex:1 1 100%;max-width:560px}.form-group.auto{flex:0 1 auto;max-width:none}
    label{font-size:10.5px;font-weight:700;color:#9aa6bd;text-transform:none;letter-spacing:0;margin-bottom:2px}
    input,select,textarea{border-radius:6px;padding:5px 8px;font-size:12px;min-width:0;color-scheme:dark}.form-group input:not([type=checkbox]),.form-group select,.form-group textarea{width:100%}.form-group textarea{padding:5px 8px;font-size:12px;min-height:44px}
    .avail-hint{font-size:10.5px;color:#7d8aa5;font-weight:400;margin-left:3px}.hint{font-size:10.5px;margin-top:3px}
    .avail-chips{display:flex;flex-wrap:wrap;gap:5px}.form-group .avail-chips label.avchip{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;margin:0;border:1px solid #2a3a5a;border-radius:14px;background:#0a0f1a;color:#dfe6f3;font-size:11.5px;font-weight:600;cursor:pointer;user-select:none}
    .form-group .avail-chips label.avchip input{width:13px;height:13px;margin:0;accent-color:#5b8cff;cursor:pointer}.form-group .avail-chips label.avchip:has(input:checked){background:#132544;border-color:#5b8cff;color:#fff}
    details.grp>summary{cursor:pointer;list-style:none;margin:0;display:flex;align-items:center;gap:8px}details.grp>summary::-webkit-details-marker{display:none}details.grp>summary::before{content:'\\25B8';color:#5b8cff}details.grp[open]>summary::before{content:'\\25BE'}details.grp[open]>summary{margin-bottom:6px}
    details.grp>summary>span:not(.cnt){margin-left:auto}.cnt{font-size:10.5px;font-weight:600;color:#5fd38d}
    .folds{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:0 8px;align-items:start}.folds details[open]{grid-column:1/-1}@media(max-width:680px){.folds{grid-template-columns:minmax(0,1fr)}}
    .checkbox-row{gap:14px;margin-bottom:7px}.checkbox-label{font-size:12px;gap:6px;margin:0}.checkbox-label input[type=checkbox]{width:14px;height:14px}
    .btn-row{flex-wrap:wrap;gap:6px;margin-top:6px}.btn{flex:1 1 auto;padding:7px 12px;border-radius:8px;font-size:12.5px;text-transform:none;letter-spacing:0}
    .res-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.res-row .btn{flex:0 0 auto}.upload-area{flex:1 1 220px;padding:6px 12px;margin:0;display:flex;gap:8px;align-items:center;justify-content:center;border-radius:8px;border-width:1px}.upload-icon{font-size:14px;margin:0}.upload-text,.upload-filename{font-size:12px;margin:0}
    .cm-actions{display:flex;gap:6px;flex-wrap:wrap}.cm-actions select{flex:1 1 180px;max-width:300px}.cm-btn{padding:5px 11px;border-radius:7px;font-family:'Inter',sans-serif;font-size:12px;font-weight:700;cursor:pointer}
    .cm-load{background:#132544;color:#cfe0ff;border:1px solid #2b4a7a}.cm-save{background:linear-gradient(135deg,#1fa870,#177d54);color:#fff;border:1px solid #27c483}.cm-new{background:#141821;color:#c9d1e0;border:1px solid #3a4560}
    .cm-status{margin-top:6px;font-size:12px;font-weight:600;color:#34c77b;line-height:1.4}.cm-status:empty{display:none}.cm-status.warn{color:#ffb74d}.cm-status.err{color:#ff6b6b}
    .cr-wrap{margin-top:8px;padding-top:8px;border-top:1px solid #23395e}.cr-title{font-size:12px;font-weight:700;color:#8fb4ff}details.cr-list>summary{cursor:pointer}
    .cr-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:6px;margin-bottom:6px}.cr-tile{background:#0a0f1a;border:1px solid #23395e;border-radius:8px;padding:5px 6px;text-align:center}.cr-num{font-size:17px;font-weight:700;line-height:1.2}.cr-lbl{font-size:10.5px;color:#8a93a8}
    .cr-row{display:flex;justify-content:space-between;gap:10px;align-items:flex-start;padding:5px 0;border-bottom:1px solid #1a2438;font-size:12px}.cr-job{color:#e6ebf5;font-weight:600}.cr-co{color:#8a93a8;font-size:11px}.cr-why{color:#b98a8a;font-size:11px;margin-top:1px}.cr-when{color:#6d7890;font-size:10.5px;margin-top:1px}.cr-badge{flex-shrink:0;font-size:10.5px;font-weight:700;padding:2px 8px;border-radius:20px;white-space:nowrap}
    .stat-grid,.results-grid{grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:6px;margin:0 0 8px}.result-card{padding:6px}.result-number{font-size:18px}.stat-small{font-size:13px !important;line-height:22px}.result-label{font-size:10.5px;text-transform:none;letter-spacing:0;margin-top:0}
    .cur-job{font-size:12px;margin-bottom:6px}.viewer-badge{font-size:10.5px;padding:2px 7px;margin-left:3px}.login-banner,.client-running{padding:7px 11px;font-size:12px;margin-bottom:8px}.status-badge{font-size:11px;padding:2px 9px}
    .health-card{padding:7px 9px;line-height:1.5;font-size:11px}.health-card b{font-size:11px;text-transform:none;letter-spacing:0;margin-bottom:1px}#healthGrid{gap:6px}#logBox{font-size:11px;max-height:300px}
  </style>
<link rel="stylesheet" href="/theme.css"></head>
<body>
  <div class="container">
    <div class="tabs"><a href="/">&#8592; Home</a><a href="/apply" class="on">1. Apply</a><a href="/iwp">3. IWP</a></div>
    <div id="iwpHandoff" style="display:none;background:#132544;border:1px solid #23395e;border-radius:8px;padding:7px 11px;margin-bottom:8px;font-size:12px;color:#8fb4ff;line-height:1.5"></div>
    <h1>Apply to jobs</h1>
    <p class="subtitle">Indeed + SimplyHired <span style="float:right"><span id="userChip" style="color:#5b8cff;font-weight:600"></span> <span id="logoutLink" style="color:#6a7690;cursor:pointer;display:none" onclick="logout()">sign out</span></span></p>
    <div id="clientRunning" class="client-running">&#9679; Running for: <strong id="runningName"></strong></div>
    
    <div class="apply-layout">
    <div class="apply-main">
      <div class="form-section" id="clientMemory">
        <div class="section-title">Saved clients</div>
        <div class="cm-actions">
          <select id="savedClientPicker" onchange="loadPickedClient()"><option value="">Choose a saved client...</option></select>
          <button type="button" class="cm-btn cm-load" onclick="loadPickedClient()">Load client</button>
          <button type="button" class="cm-btn cm-save" onclick="saveClientDetails()">Save details</button>
          <button type="button" class="cm-btn cm-new" onclick="newClient()">New client</button>
          <button type="button" class="cm-btn cm-load" onclick="checkAgainstResume()" title="Compare the contact details with the resume">Check against resume</button>
        </div>
        <div class="cm-status" id="savedHint"></div>
        <div id="clientResults"></div>
      </div>
      <div class="form-section">
        <div class="section-title">Client Info</div>
        <div class="form-row">
          <div class="form-group"><label title="Client Name *" data-full="Client Name *">Client name *</label><input type="text" id="clientName" placeholder="e.g. John Smith" oninput="onNameChange()" list="savedClients"><datalist id="savedClients"></datalist></div>
          <div class="form-group"><label title="Job Role *" data-full="Job Role *">Job role *</label><input type="text" id="role" placeholder="e.g. warehouse associate"></div>
          <div class="form-group long"><label title="Search Keywords * several roles: separate with commas" data-full="Search Keywords * several roles: separate with commas">Search keywords * <span class="avail-hint">comma separated</span></label><input type="text" id="searchQuery" placeholder="e.g. Housekeeper, Dishwasher, Food Preparation"></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label title="Location" data-full="Location">Location</label><input type="text" id="location" placeholder="e.g. Austin TX or a zip code like 75240"></div>
          <div class="form-group md"><label title="Search distance" data-full="Search distance">Distance</label><select id="searchRadius"><option value="">Any distance</option><option value="5">Within 5 miles</option><option value="10">Within 10 miles</option><option value="15">Within 15 miles</option><option value="25">Within 25 miles</option><option value="50">Within 50 miles</option></select></div>
          <div class="form-group sm"><label title="Phone Number" data-full="Phone Number">Phone</label><input type="text" id="phone" placeholder="e.g. 512-368-8090"></div>
          <div class="form-group"><label title="Email" data-full="Email">Email</label><input type="text" id="email" placeholder="e.g. name@gmail.com"></div>
          <div class="form-group sm"><label title="Date of Birth" data-full="Date of Birth">Date of birth</label><input type="date" id="dateOfBirth" /></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label title="Street Address" data-full="Street Address">Street address</label><input type="text" id="address" placeholder="e.g. 123 Main St"></div>
          <div class="form-group xs"><label title="Zip Code" data-full="Zip Code">ZIP</label><input type="text" id="zip" placeholder="e.g. 76248"></div>
          <div class="form-group xs"><label title="State / Province" data-full="State / Province">State</label><input type="text" id="state" placeholder="e.g. TX" /></div>
          <div class="form-group sm"><label title="Country" data-full="Country">Country</label><input type="text" id="country" placeholder="e.g. United States" /></div>
        </div>
        <div class="form-row">
          <div class="form-group long"><label title="Skip companies comma separated - never applied to. Staffing agencies are BANNED - never applied to, always." data-full="Skip companies comma separated - never applied to. Staffing agencies are BANNED - never applied to, always.">Skip companies <span class="avail-hint">staffing agencies always skipped</span></label><input type="text" id="skipCompanies" value="DataAnnotation" placeholder="e.g. DataAnnotation, Outlier"></div>
          <div class="form-group long"><label title="Skip job titles containing comma separated" data-full="Skip job titles containing comma separated">Skip job titles with <span class="avail-hint">comma separated</span></label><input type="text" id="skipTitles" placeholder="e.g. AI Trainer, Behavior Analyst, Tutor"></div>
        </div>
      </div>
      <div class="form-section">
        <div class="section-title">Resume * <span id="resumeClientLabel" style="display:none"></span></div>
        <div class="res-row">
        <div class="upload-area" id="uploadArea" onclick="document.getElementById('resumeFile').click()">
        <input type="file" id="resumeFile" accept=".pdf,.txt,.doc,.docx" onchange="uploadResume(this)">
        <div class="upload-icon" id="uploadIcon">&#128196;</div>
        <div class="upload-text" id="uploadText">Upload resume (PDF)</div>
        <div class="upload-filename" id="uploadedName"></div>
      </div>
        <button class="btn" id="aiFillBtn" onclick="aiFillFromResume()" style="display:none;background:linear-gradient(135deg,#7a4fd6,#5b36a8);color:#fff" title="Claude reads this client's resume and fills in the form. Nothing is saved until you press Yes, save.">&#10024; Fill from resume</button>
        </div>
        <div id="aiFillPanel" style="display:none;margin-top:8px;padding:10px 12px;background:#151026;border:1px solid #3d2d6b;border-radius:12px;font-size:12px;color:#e6e0f5;line-height:1.5"></div>
      </div>
      <details class="form-section grp">
        <summary class="section-title">Demographics <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group sm"><label title="Gender" data-full="Gender">Gender</label><select id="gender"><option value="Male">Male</option><option value="Female">Female</option><option value="decline" selected>Decline</option></select></div>
          <div class="form-group sm"><label title="US Citizen" data-full="US Citizen">US citizen</label><select id="usCitizen"><option value="yes" selected>Yes</option><option value="no">No</option></select></div>
          <div class="form-group md"><label title="Citizenship status" data-full="Citizenship status">Citizenship status</label><select id="citizenshipStatus"><option value="citizen" selected>U.S. citizen or national</option><option value="resident">Permanent resident (green card)</option><option value="refugee">Refugee</option><option value="asylee">Asylee</option><option value="visa">Work visa / needs sponsorship</option></select></div>
          <div class="form-group sm"><label title="Sponsorship" data-full="Sponsorship">Sponsorship</label><select id="sponsorship"><option value="no" selected>No</option><option value="yes">Yes</option></select></div>
          <div class="form-group md"><label title="Race / Ethnicity" data-full="Race / Ethnicity">Race / ethnicity</label><select id="ethnicity"><option value="decline" selected>Decline to identify</option><option value="Hispanic or Latino">Hispanic or Latino</option><option value="White">White</option><option value="Black or African American">Black or African American</option><option value="Asian">Asian</option><option value="American Indian or Alaska Native">American Indian / Alaska Native</option><option value="Native Hawaiian or Other Pacific Islander">Native Hawaiian / Pacific Islander</option><option value="Two or More Races">Two or More Races</option><option value="Not Hispanic or Latino">Not Hispanic or Latino</option></select></div>
          <div class="form-group sm"><label title="Veteran" data-full="Veteran">Veteran</label><select id="veteran"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          <div class="form-group md"><label title="Disability Status" data-full="Disability Status">Disability</label><select id="disability"><option value="decline">Prefer not to answer</option><option value="yes" selected>Yes, I have a disability</option><option value="no">No</option></select></div>
        </div>
      </details>
      <details class="form-section grp">
        <summary class="section-title">Screening answers <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group sm"><label title="Driver's License" data-full="Driver's License">Driver's license</label><select id="driversLicense"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          <div class="form-group sm"><label title="Professional License" data-full="Professional License">Professional license</label><select id="professionalLicense"><option value="" selected>Not specified</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          <div class="form-group"><label title="Licenses / Certifications" data-full="Licenses / Certifications">Licenses / certifications</label><input type="text" id="licenses" placeholder="e.g. Forklift, OSHA 10" /></div>
          <div class="form-group md"><label title="Security clearance" data-full="Security clearance">Security clearance</label><select id="securityClearance"><option value="none" selected>No clearance</option><option value="public trust">Public Trust</option><option value="confidential">Confidential</option><option value="secret">Secret</option><option value="top secret">Top Secret</option><option value="ts/sci">TS/SCI</option></select></div>
          <div class="form-group sm"><label title="Felony / criminal conviction?" data-full="Felony / criminal conviction?">Felony / conviction</label><select id="criminalHistory"><option value="" selected>Not specified</option><option value="no">No</option><option value="yes">Yes</option></select></div>
          <div class="form-group sm"><label title="Illegal Drug Use" data-full="Illegal Drug Use">Illegal drug use</label><select id="drugUse"><option value="" selected>Not specified</option><option value="no">No</option><option value="yes">Yes</option></select></div>
          <div class="form-group sm"><label title="Can Lift 50 lbs" data-full="Can Lift 50 lbs">Can lift 50 lbs</label><select id="canLift"><option value="decline" selected>Not specified</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          <div class="form-group sm"><label title="Currently Employed" data-full="Currently Employed">Employed now</label><select id="currentlyEmployed"><option value="" selected>Not specified</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          <div class="form-group sm"><label title="Referred by an Employee" data-full="Referred by an Employee">Employee referral</label><select id="referred"><option value="" selected>Not specified</option><option value="no">No</option><option value="yes">Yes</option></select></div>
          <div class="form-group sm"><label title="Willing to Relocate always Yes - use Custom answers for an exception" data-full="Willing to Relocate always Yes - use Custom answers for an exception">Relocate</label><select id="willingToRelocate" disabled><option value="yes" selected>Yes - always</option></select></div>
          <div class="form-group sm"><label title="Willing to Travel" data-full="Willing to Travel">Travel</label><select id="willingToTravel"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
        </div>
      </details>
      <details class="form-section grp">
        <summary class="section-title">Shifts and days <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group auto"><label data-full="Shifts this client can work">Shifts <span class="avail-hint">none ticked = any</span></label>
          <div class="avail-chips">
            <label class="avchip"><input type="checkbox" id="shiftMorning"> Morning</label>
            <label class="avchip"><input type="checkbox" id="shiftAfternoon"> Afternoon</label>
            <label class="avchip"><input type="checkbox" id="shiftNight"> Night</label>
            <label class="avchip"><input type="checkbox" id="shiftOvernight"> Overnight</label>
            <label class="avchip"><input type="checkbox" id="shiftAny"> Any shift (flexible)</label>
            </div></div>
          <div class="form-group auto"><label data-full="Days this client can work">Days <span class="avail-hint">none ticked = any</span></label>
          <div class="avail-chips">
            <label class="avchip"><input type="checkbox" id="dayMon"> Mon</label>
            <label class="avchip"><input type="checkbox" id="dayTue"> Tue</label>
            <label class="avchip"><input type="checkbox" id="dayWed"> Wed</label>
            <label class="avchip"><input type="checkbox" id="dayThu"> Thu</label>
            <label class="avchip"><input type="checkbox" id="dayFri"> Fri</label>
            <label class="avchip"><input type="checkbox" id="daySat"> Sat</label>
            <label class="avchip"><input type="checkbox" id="daySun"> Sun</label>
            </div></div>
          <div class="form-group sm"><label title="Available All Days / Shifts" data-full="Available All Days / Shifts">All days / shifts</label><select id="availabilityAllDays"><option value="decline" selected>Not specified</option><option value="yes">Yes</option><option value="no">No</option></select></div>
        </div>
      </details>
      <details class="form-section grp">
        <summary class="section-title">Pay and dates <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group sm"><label title="Desired Salary" data-full="Desired Salary">Salary</label><input type="text" id="desiredSalary" placeholder="e.g. 60000" /></div>
          <div class="form-group sm"><label title="Desired Hourly Rate" data-full="Desired Hourly Rate">Hourly rate</label><input type="text" id="desiredHourlyRate" placeholder="e.g. 25" /></div>
          <div class="form-group sm"><label title="Earliest Start Date" data-full="Earliest Start Date">Earliest start</label><input type="text" id="startDate" placeholder="e.g. 2025-09-01" /></div>
          <div class="form-group sm"><label title="Notice Period" data-full="Notice Period">Notice period</label><input type="text" id="noticePeriod" placeholder="e.g. 2 weeks" /></div>
          <div class="form-group sm"><label title="Date Available" data-full="Date Available">Date available</label><input type="date" id="dateAvailable" /></div>
          <div class="form-group sm"><label title="Graduation Date" data-full="Graduation Date">Graduation</label><input type="date" id="graduationDate" /></div>
          <div class="form-group sm"><label title="License Expiration" data-full="License Expiration">License expires</label><input type="date" id="licenseExpiration" /></div>
          <div class="form-group sm"><label title="Certification Expiration" data-full="Certification Expiration">Certification expires</label><input type="date" id="certificationExpiration" /></div>
        </div>
      </details>
      <details class="form-section grp">
        <summary class="section-title">Jobs, education and skills <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group"><label title="Current Employer" data-full="Current Employer">Current employer</label><input type="text" id="currentEmployer" placeholder="e.g. Acme Logistics" /></div>
          <div class="form-group"><label title="Current Job Title" data-full="Current Job Title">Current title</label><input type="text" id="currentTitle" placeholder="e.g. Warehouse Associate" /></div>
          <div class="form-group"><label title="Desired Job Title" data-full="Desired Job Title">Desired title</label><input type="text" id="desiredTitle" placeholder="e.g. Shift Lead" /></div>
          <div class="form-group md"><label title="Highest Education" data-full="Highest Education">Highest education</label><select id="education"><option value="" selected>Not specified</option><option value="High school diploma">High school diploma / GED</option><option value="Associate degree">Associate degree</option><option value="Bachelor's degree">Bachelor's degree</option><option value="Master's degree">Master's degree</option><option value="Doctorate">Doctorate / PhD</option></select></div>
        </div>
        <div class="form-row">
          <div class="form-group long"><label title="Employment History (one per line: Employer | Title | Dates)" data-full="Employment History (one per line: Employer | Title | Dates)">Past jobs <span class="avail-hint">one per line: Employer | Title | Dates</span></label><textarea id="employmentHistory" rows="3" placeholder="Gulf Distribution | Forklift Operator | 2015-2020"></textarea></div>
          <div class="form-group long"><label title="Education History (one per line: School | Degree | Year)" data-full="Education History (one per line: School | Degree | Year)">Schools <span class="avail-hint">School | Degree | Year</span></label><textarea id="educationHistory" rows="3" placeholder="Austin High School | High school diploma | 2011"></textarea></div>
          <div class="form-group long"><label title="References (one per line: Name | Relationship | Contact)" data-full="References (one per line: Name | Relationship | Contact)">References <span class="avail-hint">Name | Relationship | Contact</span></label><textarea id="references" rows="3" placeholder="Jane Smith | Former supervisor | jane@example.com"></textarea></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label title="Skills (comma separated)" data-full="Skills (comma separated)">Skills</label><input type="text" id="skills" placeholder="e.g. Forklift, RF Scanner, Cycle Counting" /></div>
          <div class="form-group"><label title="Languages (comma separated)" data-full="Languages (comma separated)">Languages</label><input type="text" id="languages" placeholder="e.g. English, Spanish" /></div>
          <div class="form-group"><label title="Software (comma separated)" data-full="Software (comma separated)">Software</label><input type="text" id="software" placeholder="e.g. Excel, SAP, WMS" /></div>
          <div class="form-group"><label title="Industries (comma separated)" data-full="Industries (comma separated)">Industries</label><input type="text" id="industries" placeholder="e.g. Warehousing, Logistics" /></div>
          <div class="form-group"><label title="Job Categories (comma separated)" data-full="Job Categories (comma separated)">Job categories</label><input type="text" id="jobCategories" placeholder="e.g. Warehouse, Operations" /></div>
          <div class="form-group"><label title="Work Locations (comma separated)" data-full="Work Locations (comma separated)">Work locations</label><input type="text" id="workLocations" placeholder="e.g. Austin, Round Rock" /></div>
        </div>
      </details>
      <details class="form-section grp">
        <summary class="section-title">Links and files <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group"><label title="LinkedIn URL" data-full="LinkedIn URL">LinkedIn</label><input type="text" id="linkedin" placeholder="https://www.linkedin.com/in/..." /></div>
          <div class="form-group"><label title="GitHub URL" data-full="GitHub URL">GitHub</label><input type="text" id="github" placeholder="https://github.com/..." /></div>
          <div class="form-group"><label title="Portfolio" data-full="Portfolio">Portfolio</label><input type="text" id="portfolio" placeholder="https://..." /></div>
          <div class="form-group"><label title="Personal Website" data-full="Personal Website">Website</label><input type="text" id="website" placeholder="https://..." /></div>
        </div>
        <div class="form-row">
          <div class="form-group"><label title="Cover Letter file path (optional)" data-full="Cover Letter file path (optional)">Cover letter file</label><input type="text" id="coverLetterPath" placeholder="uploads/cover-letter.pdf" /></div>
          <div class="form-group"><label title="Portfolio / work samples file path (optional)" data-full="Portfolio / work samples file path (optional)">Work samples file</label><input type="text" id="portfolioPath" placeholder="uploads/portfolio.pdf" /></div>
          <div class="form-group"><label title="Certification file path (optional)" data-full="Certification file path (optional)">Certification file</label><input type="text" id="certificationPath" placeholder="uploads/forklift-cert.pdf" /></div>
          <div class="form-group"><label title="Licence file path (optional)" data-full="Licence file path (optional)">License file</label><input type="text" id="licensePath" placeholder="uploads/cdl.pdf" /></div>
          <div class="form-group"><label title="Transcript file path (optional)" data-full="Transcript file path (optional)">Transcript file</label><input type="text" id="transcriptPath" placeholder="uploads/transcript.pdf" /></div>
        </div>
      </details>
      <details class="form-section grp">
        <summary class="section-title">Custom answers <span class="cnt"></span></summary>
        <div class="form-row">
          <div class="form-group full"><label title="Custom answers one per line: words from the question | the answer - these win over everything else" data-full="Custom answers one per line: words from the question | the answer - these win over everything else">One per line <span class="avail-hint">words from the question | the answer - these win over everything else</span></label><textarea id="customAnswers" rows="5" placeholder="felony | No
drug test | Yes
background check | Yes
how did you hear | Indeed
are you a veteran | No"></textarea></div>
        </div>
      </details>
    </div>

    <div class="apply-side">
      <div class="form-section">
        <div class="section-title">Settings</div>
        <div class="checkbox-row"><label class="checkbox-label"><input type="checkbox" id="cbIndeed" checked> Indeed</label><label class="checkbox-label"><input type="checkbox" id="cbSimplyHired"> SimplyHired</label></div>
        <div class="form-row">
          <div class="form-group md"><label title="Speed" data-full="Speed">Speed</label><select id="speed"><option value="fast">Fast - max throughput</option><option value="normal" selected>Normal - balanced</option><option value="safe">Safe - slowest, most human</option></select></div>
          <div class="form-group xs"><label title="Max Jobs" data-full="Max Jobs">Max jobs</label><select id="maxJobs"><option value="5">5</option><option value="10">10</option><option value="20">20</option><option value="30">30</option><option value="50" selected>50</option><option value="80">80</option></select></div>
          <div class="form-group md" id="runOnGroup" style="display:none"><label title="Run On" data-full="Run On">Run on</label><select id="runOn"><option value="desktop" selected>My computer (agent)</option><option value="cloud">Cloud (Render)</option></select></div>
        </div>
        <div class="btn-row">
        <button class="btn" id="signInBtn" onclick="signInIndeed()" style="display:block;background:linear-gradient(135deg,#2557a7,#1b3f7a);color:#fff" title="Opens this client's Chrome on Indeed so you can sign in. Nothing is applied to.">&#128273; Sign in to Indeed</button>
        <button class="btn btn-start" id="startBtn" onclick="startApply()">&#9654; Start Applying</button>
        <button class="btn btn-stop" id="stopBtn" onclick="stopApply()">&#9632; Stop</button>
        <button class="btn btn-start" id="continueBtn" onclick="continueAutomation()" style="display:none;background:linear-gradient(135deg,#1fa870,#177d54)">Continue Automation</button>
      </div>
      <div class="btn-row">
        <button class="btn btn-view" id="openBtn" onclick="openBrowser()">&#128421; Open Browser</button>
        <button class="btn btn-takectl" id="pauseBtn" onclick="pauseAI()">&#10074;&#10074; Pause AI</button>
        <button class="btn btn-resume" id="resumeBtn" onclick="resumeAI()">&#9654; Resume AI</button>
      </div>
        <div id="uiMsg" style="display:none;margin-top:10px;padding:10px 12px;background:#2a1f0a;border:1px solid #4a3a1a;border-radius:8px;font-size:13px;color:#ffb74d"></div>
      </div>
      <div class="form-section">
        <div class="section-title">Sex Offender Check</div>
        <button class="btn btn-view" id="bgcBtn" style="display:block" onclick="runBgCheck()" title="Searches every US registry by Client Name and Date of Birth. Start Applying runs it automatically; a possible match blocks applying until an admin reviews it.">&#128269; Run Sex Offender Check</button>
        <div class="hint" id="bgcHint">Also runs by itself at Start.</div>
        <div id="bgcResult"></div>
      </div>
    </div>
    </div>

    <div class="form-section" id="opsPanel" style="display:none">
      <div class="section-title">Operations
        <span style="float:right;font-weight:400;text-transform:none;letter-spacing:0">
          <span class="viewer-badge" id="vbAgent">agent: off</span>
          <span class="viewer-badge" id="vbBrowser">browser: closed</span>
          <span class="viewer-badge" id="vbMode">mode: idle</span>
          <span class="viewer-badge" id="vbConn">viewer: off</span>
        </span>
      </div>
      <div class="login-banner" id="loginBanner">&#128272; <b>Login required.</b> Click "Open Browser" and sign in. It continues by itself.</div>
      <div class="stat-grid">
        <div class="result-card"><div class="result-number" id="stProgress" style="color:#5b8cff">-</div><div class="result-label">Jobs</div><div class="progress-track"><div class="progress-fill" id="stBar"></div></div></div>
        <div class="result-card"><div class="result-number green" id="stSubmitted">0</div><div class="result-label">Submitted</div></div>
        <div class="result-card"><div class="result-number yellow" id="stStuck">0</div><div class="result-label">Stuck</div></div>
        <div class="result-card"><div class="result-number red" id="stSkipped">0</div><div class="result-label">Skipped</div></div>
        <div class="result-card"><div class="result-number" id="stRuntime" style="color:#8a5cf5">0:00</div><div class="result-label">Runtime</div></div>
        <div class="result-card"><div class="result-number stat-small" id="stMem" style="color:#5b8cff">-</div><div class="result-label">Memory</div></div>
        <div class="result-card"><div class="result-number stat-small" id="stCpu" style="color:#5b8cff">-</div><div class="result-label">CPU</div></div>
        <div class="result-card" title="External company websites and jobs already applied to. Passed over - they do not use a job slot and never count."><div class="result-number stat-small" id="stExternal" style="color:#93a0b8">0</div><div class="result-label">Not counted</div></div>
      </div>
      <div class="cur-job" id="curJob"></div>
      <div id="recentSub" style="font-size:12px;color:#34c77b;line-height:1.7"></div>
      <div class="section-title" style="margin-top:16px">Run Timeline</div>
      <div id="timelineBox"></div>
    </div>





    <div class="log-section">
      <div class="log-header"><span class="log-title">Live Log</span>
        <span style="display:flex;gap:8px;align-items:center">
          <input id="logFilter" placeholder="filter logs..." style="width:140px;padding:5px 9px;font-size:11px">
          <button class="mini-btn" onclick="downloadLogs('txt')" title="Download logs as text">.txt</button>
          <button class="mini-btn" onclick="downloadLogs('json')" title="Export run data as JSON">.json</button>
          <span class="status-badge status-idle" id="statusBadge">Idle</span>
        </span>
      </div>
      <div id="logBox">Ready.</div>
    </div>
    <div class="results-grid" id="resultsGrid" style="display:none">
      <div class="result-card"><div class="result-number green" id="resSubmitted">0</div><div class="result-label">Submitted</div></div>
      <div class="result-card"><div class="result-number yellow" id="resStuck">0</div><div class="result-label">Stuck</div></div>
      <div class="result-card"><div class="result-number red" id="resSkipped">0</div><div class="result-label">Skipped</div></div>
      <div class="result-card"><div class="result-number" id="resExternal" style="color:#93a0b8">0</div><div class="result-label">Not counted</div></div>
    </div>
    <div class="log-section" id="poolSection">
      <div class="log-header"><span class="log-title">Workers</span>
        <span class="log-title" id="poolSummary" style="color:#7b87a0">-</span>
      </div>
      <div id="poolBox" style="font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.7;color:#a9b3c6"></div>
    </div>
    <div class="folds">
    <details class="form-section grp">
      <summary class="section-title">Saved Clients <span style="float:right;font-size:11px;color:#6a7690;cursor:pointer" onclick="event.preventDefault();loadProfiles()">refresh</span></summary>
      <div id="profileList" style="font-size:13px;color:#8e9ab0">Loading...</div>
    </details>
    <details class="form-section grp">
      <summary class="section-title">Run History <span style="float:right;font-size:11px;color:#6a7690;cursor:pointer" onclick="event.preventDefault();loadHistory()">refresh</span></summary>
      <div id="historyList" style="font-size:13px;color:#8e9ab0">Loading...</div>
    </details>
    <details class="form-section grp">
      <summary class="section-title">Sex Offender Record <span style="float:right;font-size:11px;color:#6a7690;cursor:pointer" onclick="event.preventDefault();loadBgChecks()">refresh</span></summary>
      <div id="bgcList" style="font-size:13px;color:#8e9ab0">Loading...</div>
    </details>
    <details class="form-section grp">
      <summary class="section-title">Health <span style="float:right;font-size:11px;color:#6a7690;cursor:pointer" onclick="event.preventDefault();loadHealth()">refresh</span></summary>
      <div id="healthGrid">Loading...</div>
    </details>
    </div>
  </div>
  <script>
    let poll;
    const clientResumeMap = {};

    // All API calls go through here: network failures and non-JSON/non-2xx
    // responses come back as {ok:false, error} instead of throwing, so the
    // UI never surfaces a raw "Failed to fetch" alert.
    async function api(path, opts) {
      let r;
      try { r = await fetch(path, opts); }
      catch (e) { return { ok: false, netError: true, error: 'Cannot reach the server (it may be restarting). Please try again.' }; }
      let d = null;
      try { d = await r.json(); } catch {}
      if (!r.ok) return { ok: false, status: r.status, error: (d && d.error) || ('Server error (HTTP ' + r.status + ')') };
      return { ok: true, data: d || {} };
    }

    let uiMsgTimer;
    function uiMsg(text) {
      const el = document.getElementById('uiMsg');
      el.textContent = text;
      el.style.display = 'block';
      clearTimeout(uiMsgTimer);
      uiMsgTimer = setTimeout(function () { el.style.display = 'none'; }, 6000);
    }

    function onNameChange() {
      showClientBgc();
      const name = document.getElementById('clientName').value.trim();
      const key = name.replace(/[^a-zA-Z0-9]/g,'_').toLowerCase();
      const info = clientResumeMap[key];
      const area = document.getElementById('uploadArea');
      const icon = document.getElementById('uploadIcon');
      const text = document.getElementById('uploadText');
      const fname = document.getElementById('uploadedName');
      if (info) {
        area.classList.add('has-file');
        icon.innerHTML = '&#9989;';
        text.textContent = '';
        fname.textContent = 'Uploaded: ' + info;
      } else {
        area.classList.remove('has-file');
        icon.innerHTML = '&#128196;';
        text.textContent = 'Upload resume (PDF)';
        fname.textContent = '';
      }
    }

    async function uploadResume(input) {
      if (!input.files.length) return;
      const name = document.getElementById('clientName').value.trim();
      if (!name) { alert('Enter client name first before uploading resume.'); return; }
      const fd = new FormData();
      fd.append('resume', input.files[0]);
      fd.append('clientName', name);
      const r = await api('/api/upload-resume', { method: 'POST', body: fd });
      if (!r.ok || !r.data.success) { uiMsg('Upload failed: ' + (r.error || r.data.error || 'unknown error')); return; }
      const key = name.replace(/[^a-zA-Z0-9]/g,'_').toLowerCase();
      clientResumeMap[key] = input.files[0].name;
      onNameChange();
      if (AI_FILL) aiFillFromResume();
    }

    // ---- Resume autofill (Claude) ------------------------------------------
    // Upload -> Claude reads the resume -> fills EMPTY fields only (anything
    // already typed is kept) -> asks about important fields still missing,
    // each with Skip -> "Save this client?" Yes/No. Start stays a manual click.
    let AI_FILL = false;
    fetch('/api/resume-autofill/status').then(r => r.json()).then(d => {
      AI_FILL = !!(d && d.available);
      const b = document.getElementById('aiFillBtn');
      if (b) b.style.display = AI_FILL ? 'block' : 'none';
    }).catch(() => {});

    // Asked when still empty after the resume is read. Yes/no legal answers are
    // never taken from a resume, so they are always asked (Skip keeps the form's value).
    const AI_ASK = [
      ['role', 'What job should we apply for? (e.g. Cashier)'],
      ['searchQuery', 'Search keywords? (several roles: separate with commas)'],
      ['location', 'Where should we search for jobs? (City, State)'],
      ['phone', 'Phone number?'],
      ['email', 'Email address?'],
      ['address', 'Street address?'],
      ['zip', 'ZIP code?'],
      ['state', 'State? (e.g. TX)'],
      ['usCitizen', 'Is the client a US citizen?', true],
      ['sponsorship', 'Will they need visa sponsorship?', true],
      // Asked only while still unanswered ("Decline" / blank): a saved Yes or No is never asked again.
      ['driversLicense', "Do they have a driver's license?"],
      ['canLift', 'Can the client lift 50 lbs?'],
      ['criminalHistory', 'Any felony / criminal conviction?'],
      ['drugUse', 'Any illegal drug use?']
    ];

    function fieldLabelOf(el) {
      const g = el.closest('.form-group, .checkbox-label');
      const l = (el.labels && el.labels[0]) || (g && g.querySelector('label'));
      return ((l && (l.dataset.full || l.textContent)) || el.placeholder || el.id).replace(/\\s+/g, ' ').trim();
    }

    function aiPanel() { const p = document.getElementById('aiFillPanel'); p.style.display = 'block'; p.innerHTML = ''; return p; }
    function aiEl(tag, text, css) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (css) e.style.cssText = css; return e; }
    function aiBtn(text, bg, onClick) {
      const b = aiEl('button', text, 'padding:5px 11px;margin:5px 6px 0 0;border:none;font-size:12px;border-radius:8px;font-weight:700;cursor:pointer;color:#fff;background:' + bg);
      b.type = 'button'; b.onclick = onClick; return b;
    }

    async function aiFillFromResume() {
      const name = document.getElementById('clientName').value.trim();
      if (!name) { uiMsg('Type the Client Name first, then upload the resume.'); return; }
      const controls = clientControls();
      const fields = controls.map(el => ({
        id: el.id,
        label: fieldLabelOf(el),
        type: el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : el.type,
        options: el.tagName === 'SELECT' ? Array.from(el.options).map(o => o.value) : undefined
      }));
      const p = aiPanel();
      p.appendChild(aiEl('div', '✨ Claude is reading ' + name + "'s resume... (about 10-30 seconds)", 'font-weight:700'));
      const btn = document.getElementById('aiFillBtn'); if (btn) btn.disabled = true;
      const r = await api('/api/resume-autofill', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientName: name, fields: fields }) });
      if (btn) btn.disabled = false;
      if (!r.ok) {
        const e = aiPanel();
        e.appendChild(aiEl('div', '⚠ ' + (r.error || 'Could not read the resume.'), 'color:#ffb4b4;font-weight:700'));
        e.appendChild(aiBtn('Close', '#4f5b73', () => { e.style.display = 'none'; }));
        return;
      }
      const byId = {}; for (const el of controls) byId[el.id] = el;
      let filled = 0;
      for (const [id, v] of Object.entries(r.data.values || {})) {
        const el = byId[id];
        if (!el) continue;
        if (valueOf(el) !== '' && valueOf(el) !== defaultOf(el)) continue;   // keep what was already typed
        if (el.type === 'checkbox') el.checked = true; else el.value = v;
        el.style.boxShadow = '0 0 0 2px #8f6cf0';
        filled++;
      }
      const ask = AI_ASK.filter(([id, , always]) => {
        const el = byId[id];
        if (!el || el.disabled) return false;
        return always || valueOf(el) === '' || valueOf(el) === defaultOf(el);
      });
      aiAsk(ask, 0, { filled: filled, answered: 0, skipped: 0 }, byId);
    }

    function aiAsk(list, i, tally, byId) {
      const p = aiPanel();
      if (i >= list.length) return aiSummary(tally);
      const [id, question] = list[i];
      const el = byId[id];
      p.appendChild(aiEl('div', '✓ Claude filled ' + tally.filled + ' field(s) from the resume (outlined in purple). A few details are missing:', 'color:#b9a6f0;font-size:12px;margin-bottom:8px'));
      p.appendChild(aiEl('div', 'Question ' + (i + 1) + ' of ' + list.length, 'color:#8a80a8;font-size:12px'));
      p.appendChild(aiEl('div', question, 'font-size:13px;font-weight:700;margin:4px 0 10px'));
      const next = answered => { if (answered) { tally.answered++; el.style.boxShadow = '0 0 0 2px #5fd38d'; } else tally.skipped++; aiAsk(list, i + 1, tally, byId); };
      if (el.tagName === 'SELECT') {
        for (const o of Array.from(el.options)) {
          if (o.value === '' || o.value === 'decline') continue;
          p.appendChild(aiBtn(o.textContent.trim(), el.value === o.value ? '#2f6f4f' : '#2c3e66', () => { el.value = o.value; next(true); }));
        }
      } else {
        const inp = aiEl('input', null, 'width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #3d2d6b;background:#0d0a18;color:#fff;font-size:14px');
        inp.value = el.value || '';
        inp.onkeydown = e => { if (e.key === 'Enter' && inp.value.trim()) { el.value = inp.value.trim(); next(true); } };
        p.appendChild(inp);
        p.appendChild(document.createElement('br'));
        p.appendChild(aiBtn('Save answer', '#2f6f4f', () => { if (!inp.value.trim()) { inp.focus(); return; } el.value = inp.value.trim(); next(true); }));
        setTimeout(() => inp.focus(), 0);
      }
      p.appendChild(aiBtn('Skip', '#4f5b73', () => next(false)));
    }

    function aiSummary(tally) {
      updateCounts(true);
      const p = aiPanel();
      const name = document.getElementById('clientName').value.trim();
      p.appendChild(aiEl('div', 'All done for ' + name + '.', 'font-size:16px;font-weight:700;margin-bottom:6px'));
      p.appendChild(aiEl('div', '• Filled from the resume: ' + tally.filled + '   • You answered: ' + tally.answered + '   • Skipped: ' + tally.skipped, 'color:#b9a6f0;margin-bottom:6px'));
      p.appendChild(aiEl('div', 'Please look over the form, then: Save this client?', 'margin-bottom:4px'));
      p.appendChild(aiBtn('✅ Yes, save', '#2f6f4f', async () => {
        await saveClientDetails();
        const d = aiPanel();
        d.appendChild(aiEl('div', '✅ Saved ' + name + '. Press ▶ Start Applying when you are ready.', 'font-weight:700;color:#8ee6b0'));
        for (const el of clientControls()) el.style.boxShadow = '';
      }));
      p.appendChild(aiBtn('✏️ No, let me edit', '#6a7690', () => {
        const d = aiPanel();
        d.appendChild(aiEl('div', 'OK - change anything in the form, then press Save Client.', 'color:#b9a6f0'));
        d.appendChild(aiBtn('Close', '#4f5b73', () => { d.style.display = 'none'; }));
      }));
    }

    // Opens the client's own Chrome on Indeed and waits for the sign-in -
    // no search, no applying. Use Open Browser to see it and sign in.
    let signingIn = false;
    async function signInIndeed() {
      const name = document.getElementById('clientName').value.trim();
      signingIn = true;
      if (!name) { alert('Type or load the Client Name first.'); return; }
      const runOnSel = document.getElementById('runOnGroup').style.display !== 'none' ? document.getElementById('runOn').value : 'cloud';
      document.getElementById('startBtn').disabled = true;
      document.getElementById('signInBtn').disabled = true;
      document.getElementById('stopBtn').style.display = 'block';
      document.getElementById('statusBadge').className = 'status-badge status-running';
      document.getElementById('statusBadge').textContent = 'Signing in';
      document.getElementById('logBox').innerHTML = '';
      try {
        const r = await api('/api/start', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, signInOnly: true, sources: ['indeed'], runOn: runOnSel }) });
        if (!r.ok) { uiMsg(r.error); resetUI(); return; }
        uiMsg('Opening ' + name + "'s Chrome on Indeed. Click Open Browser to sign in - it closes by itself once you are signed in.");
        poll = setInterval(pollLogs, 800);
      } catch (e) { uiMsg(e.message); resetUI(); }
    }

    async function startApply() {
      const f = id => document.getElementById(id).value.trim();
      const name = f('clientName'), role = f('role'), sq = f('searchQuery'), loc = f('location');
      const mj = f('maxJobs'), spd = f('speed'), g = f('gender'), uc = f('usCitizen'), sp = f('sponsorship'), eth = f('ethnicity'), vet = f('veteran'), ph = f('phone'), em = f('email'), addr = f('address'), zp = f('zip');
      const li = f('linkedin'), gh = f('github'), pf = f('portfolio'), ws = f('website'), curr = f('currentEmployer'), sal = f('desiredSalary'), hr = f('desiredHourlyRate'), sd = f('startDate'), notice = f('noticePeriod'), dl = f('driversLicense'), relocate = f('willingToRelocate'), travel = f('willingToTravel');
      const dAvail = f('dateAvailable'), dGrad = f('graduationDate'), dBirth = f('dateOfBirth'), dLic = f('licenseExpiration'), dCert = f('certificationExpiration');
      const edu = f('education'), curTitle = f('currentTitle'), desTitle = f('desiredTitle'), curEmp = f('currentlyEmployed');
      const st = f('state'), ctry = f('country'), proLic = f('professionalLicense'), lics = f('licenses');
      const crim = f('criminalHistory'), drug = f('drugUse'), disab = f('disability'), refd = f('referred');
      const lift = f('canLift'), allDays = f('availabilityAllDays'), customAns = document.getElementById('customAnswers') ? document.getElementById('customAnswers').value : '';
      // The ticked shifts and days, as the comma lists the engine reads.
      const ticked = pairs => pairs.filter(p => { const e = document.getElementById(p[0]); return e && e.checked; }).map(p => p[1]).join(', ');
      const shiftsAvail = ticked([['shiftMorning', 'Morning'], ['shiftAfternoon', 'Afternoon'], ['shiftNight', 'Night'], ['shiftOvernight', 'Overnight'], ['shiftAny', 'Any shift']]);
      const daysAvail = ticked([['dayMon', 'Monday'], ['dayTue', 'Tuesday'], ['dayWed', 'Wednesday'], ['dayThu', 'Thursday'], ['dayFri', 'Friday'], ['daySat', 'Saturday'], ['daySun', 'Sunday']]);
      const sk = f('skills'), langs = f('languages'), sw = f('software'), inds = f('industries');
      const jcat = f('jobCategories'), wloc = f('workLocations');
      const empHist = f('employmentHistory'), eduHist = f('educationHistory'), refs = f('references'), covLtr = f('coverLetterPath');
      const portPath = f('portfolioPath'), certPath = f('certificationPath'), licPath = f('licensePath'), transPath = f('transcriptPath');
      const src = [];
      if (document.getElementById('cbIndeed').checked) src.push('indeed');
      if (document.getElementById('cbSimplyHired').checked) src.push('simplyhired');
      if (!name || !role) { alert('Fill in Client Name and Job Role.'); return; }
      if (!src.length) { alert('Select at least one job board.'); return; }
      // The form was loaded for a different client. Starting would apply as
      // this client using the other person's address and background answers,
      // and the auto-save would then store those answers under this name.
      if (typeof loadedClient !== 'undefined' && loadedClient && loadedClient.toLowerCase() !== name.toLowerCase() &&
          !confirm('The form still holds ' + loadedClient + "'s details, but the Client Name is " + name + '. Start anyway with these details?')) return;
      document.getElementById('startBtn').disabled = true;
      document.getElementById('startBtn').style.display = 'none';
      document.getElementById('stopBtn').style.display = 'block';
      document.getElementById('continueBtn').style.display = 'none';
      document.getElementById('statusBadge').className = 'status-badge status-running';
      document.getElementById('statusBadge').textContent = 'Running';
      document.getElementById('logBox').innerHTML = '';
      document.getElementById('resultsGrid').style.display = 'none';
      document.getElementById('clientRunning').style.display = 'block';
      document.getElementById('runningName').textContent = name;
      try {
        const runOnSel = document.getElementById('runOnGroup').style.display !== 'none' ? f('runOn') : 'cloud';
        const r = await api('/api/start', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, role, searchQuery: sq || role, location: loc, maxJobs: +mj, sources: src, speed: spd, runOn: runOnSel,
          // The raw form, so the server can remember this client without the
          // operator having to press save.
          fields: collectFields(),
            profile: {
              gender: g,
              usCitizen: uc,
              sponsorship: sp,
              ethnicity: eth,
              veteran: vet,
              phone: ph,
              email: em,
              address: addr,
              zip: zp,
              location: loc,
              linkedin: li,
              github: gh,
              portfolio: pf,
              website: ws,
              currentEmployer: curr,
              desiredSalary: sal,
              desiredHourlyRate: hr,
              earliestStartDate: sd,
              noticePeriod: notice,
              driversLicense: dl,
              willingToRelocate: relocate,
              willingToTravel: travel,
              // Dates the engine may be asked for. Blank means "not stated" -
              // the engine then leaves the form field blank and reports it.
              dateAvailable: dAvail,
              graduationDate: dGrad,
              dateOfBirth: dBirth,
              licenseExpiration: dLic,
              certificationExpiration: dCert,
              // Read by automation.js. Blank means "not stated": the engine
              // then refuses the question and saves the application for a
              // human, rather than guessing an answer for the applicant.
              education: edu,
              currentTitle: curTitle,
              desiredTitle: desTitle,
              currentlyEmployed: curEmp,
              state: st,
              country: ctry,
              professionalLicense: proLic,
              licenses: lics,
              criminalHistory: crim,
              drugUse: drug,
              disability: disab,
              referred: refd,
              canLift: lift,
              availabilityAllDays: allDays,
              // Which shifts and days, for "select all shifts you can work"
              // questions. Blank means not restricted.
              availableShifts: shiftsAvail,
              // The operator's own per-client answers, checked before any rule.
              customAnswers: customAns,
              // Postings never to apply to, by employer or by title words.
              skipCompanies: f('skipCompanies'),
              // Miles from the Location box; empty = any distance.
              searchRadius: f('searchRadius'),
              // Clearance held, for "Do you have an active security clearance?"
              securityClearance: f('securityClearance'),
              // For "Please select if you are a (i) U.S. citizen or national ..."
              citizenshipStatus: f('citizenshipStatus'),
              skipTitles: f('skipTitles'),
              availableDays: daysAvail,
              // Multi-select answers, comma separated.
              skills: sk,
              languages: langs,
              software: sw,
              industries: inds,
              jobCategories: jcat,
              workLocations: wloc,
              // Repeatable sections, one entry per line.
              employmentHistory: empHist,
              educationHistory: eduHist,
              references: refs,
              // Document uploads. uploadPathFor() in automation.js looks for
              // exactly these names.
              coverLetterPath: covLtr,
              portfolioPath: portPath,
              certificationPath: certPath,
              licensePath: licPath,
              transcriptPath: transPath
            }
          }) });
        if (!r.ok) { uiMsg(r.error); resetUI(); if (r.status === 403) loadBgChecks(true); return; }
        poll = setInterval(pollLogs, 800);
      } catch(e) { uiMsg(e.message); resetUI(); }
    }

    async function stopApply() {
      if (!confirm('Stop the current automation run?')) return;
      const stopBtn = document.getElementById('stopBtn');
      stopBtn.textContent = 'Stopping...';
      stopBtn.disabled = true;
      let r = await api('/api/stop', { method: 'POST' });
      if (!r.ok && r.netError) {
        // Server may be mid-restart; give it a moment and retry once.
        await new Promise(function (res) { setTimeout(res, 1500); });
        r = await api('/api/stop', { method: 'POST' });
      }
      stopBtn.disabled = false;
      if (!r.ok) {
        uiMsg('Stop failed: ' + r.error);
        stopBtn.innerHTML = '&#9632; Stop';
      }
    }

    async function continueAutomation() {
      const r = await api('/api/continue-automation', { method: 'POST' });
      if (!r.ok) { uiMsg(r.error); return; }
      document.getElementById('continueBtn').style.display = 'none';
      document.getElementById('statusBadge').className = 'status-badge status-running';
      document.getElementById('statusBadge').textContent = 'Running';
    }

    let pollFails = 0;
    let lastLogs = [], lastStatus = null;
    function renderLogs() {
      const q = (document.getElementById('logFilter').value || '').toLowerCase();
      const rows = q ? lastLogs.filter(function (l) { return l.toLowerCase().includes(q); }) : lastLogs;
      document.getElementById('logBox').innerHTML = rows.map(colorize).join('<br>');
      document.getElementById('logBox').scrollTop = 99999;
    }
    function downloadLogs(fmt) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let blob, name;
      if (fmt === 'json') {
        const payload = { exportedAt: new Date().toISOString(), user: lastStatus && lastStatus.user, runId: lastStatus && lastStatus.runId, client: lastStatus && lastStatus.currentClient, logs: lastLogs, timeline: (lastStatus && lastStatus.timeline) || [], results: (lastStatus && lastStatus.results) || null };
        blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        name = 'run-' + stamp + '.json';
      } else {
        // NOTE: backslash escapes must be DOUBLED here. This string lives
        // inside the server's HTML template literal, so a single-backslash
        // newline escape gets turned into a REAL line break by the server and
        // ships an unterminated string literal to the browser, which kills the
        // whole dashboard script (upload, health, saved clients, start).
        blob = new Blob([lastLogs.join('\\r\\n')], { type: 'text/plain' });
        name = 'logs-' + stamp + '.txt';
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    }
    // Worker pool + queue panel. Each worker owns one Chrome; a run's viewer
    // link goes to /viewer/<runId>, which connects only to that worker.
    function renderPool(pool, myWorkerId) {
      const box = document.getElementById('poolBox');
      const sum = document.getElementById('poolSummary');
      if (!pool || !pool.workers) { document.getElementById('poolSection').style.display = 'none'; return; }
      document.getElementById('poolSection').style.display = '';
      sum.textContent = 'Waiting: ' + pool.waiting + '  |  Running: ' + pool.running +
                        '  |  Idle: ' + pool.idle + '  |  Completed: ' + pool.completed +
                        (pool.failed ? '  |  Failed: ' + pool.failed : '');
      box.innerHTML = pool.workers.map(function (w) {
        const busy = w.state === 'busy';
        const dot = busy ? '#34c77b' : '#6a7690';
        const who = busy ? (w.user || '') : 'Idle';
        const secs = w.runtimeSec != null ? ' (' + Math.floor(w.runtimeSec / 60) + 'm' + (w.runtimeSec % 60) + 's)' : '';
        const link = (busy && w.runId && (w.id === myWorkerId))
          ? ' <a href="/viewer/' + encodeURIComponent(w.runId) + '" target="_blank" style="color:#5b8cff">view</a>' : '';
        return '<div><span style="color:' + dot + '">&#9679;</span> Worker ' + w.id +
               ' &mdash; ' + (busy ? 'Running' : 'Idle') +
               (busy ? ' &middot; ' + who + secs : '') + link + '</div>';
      }).join('');
    }

    async function pollLogs() {
      try {
        const r = await fetch('/api/status');
        const d = await r.json();
        if (pollFails >= 2) { // recovered from a server restart
          document.getElementById('statusBadge').className = 'status-badge status-running';
          document.getElementById('statusBadge').textContent = d.running ? 'Running' : 'Idle';
        }
        pollFails = 0;
        renderPool(d.pool, d.workerId);
        lastStatus = d;
        lastLogs = d.logs;
        renderLogs();
        if (d.running && d.setupPending) {
          document.getElementById('continueBtn').style.display = 'block';
          document.getElementById('continueBtn').textContent = signingIn ? 'Done - I am signed in' : 'Continue Automation';
          document.getElementById('statusBadge').className = 'status-badge status-running';
          document.getElementById('statusBadge').textContent = 'Setup Required';
        } else {
          document.getElementById('continueBtn').style.display = 'none';
        }
        updateOps(d);
        setUserChip(d);
        if (!d.running) {
          clearInterval(poll);
          resetUI();
          if (d.results) showResults(d.results);
          loadHistory(); loadProfiles(); refreshClientResults();
        }
      } catch {
        // Server unreachable (restart/deploy) — keep polling and say so
        // instead of failing silently or popping an alert.
        pollFails++;
        if (pollFails >= 2) {
          document.getElementById('statusBadge').className = 'status-badge status-idle';
          document.getElementById('statusBadge').textContent = 'Reconnecting...';
        }
      }
    }

    let lastRunLocation = null;
    function updateOps(d) {
      const avail = !!d.viewerAvailable;
      lastRunLocation = d.runLocation || null;
      const agentOn = !!(d.agent && d.agent.connected);
      if (d.running) document.getElementById('opsPanel').style.display = 'block';
      document.getElementById('runOnGroup').style.display = (agentOn && !d.running) ? '' : 'none';
      const openBtn = document.getElementById('openBtn');
      // Open Browser: available for cloud runs (VNC) and desktop runs (live view)
      openBtn.style.display = (d.running && (avail || d.runLocation === 'desktop')) ? 'block' : 'none';
      openBtn.classList.toggle('btn-glow', d.mode === 'manual-login');
      document.getElementById('pauseBtn').style.display = (d.running && d.mode === 'auto') ? 'block' : 'none';
      document.getElementById('resumeBtn').style.display = (d.running && d.mode === 'paused') ? 'block' : 'none';
      // agent badge: connected / reconnecting (seen <3min ago) / offline
      let agentLabel = 'agent: off', agentWarn = false;
      if (agentOn) agentLabel = 'agent: ' + (d.agent.name || 'connected');
      else if (d.agent && d.agent.lastSeen) {
        const ago = Date.now() - d.agent.lastSeen;
        agentLabel = ago < 180000 ? 'agent: reconnecting...' : 'agent: offline';
        agentWarn = ago < 180000;
      }
      setBadge('vbAgent', agentLabel, agentOn, agentWarn);
      document.getElementById('vbAgent').title = (d.agent && d.agent.lastSeen) ? ('last seen ' + new Date(d.agent.lastSeen).toLocaleTimeString() + (d.agent.version ? ' | v' + d.agent.version : '')) : '';
      if (d.agentUpdateAvailable && !window.__updateNoted) { window.__updateNoted = true; uiMsg('Agent update available: agent v' + d.agent.version + ' vs server v' + d.serverVersion + ' - update the laptop and restart AGENT.bat.'); }
      setBadge('vbBrowser', 'browser: ' + (d.browserStatus || 'closed'), d.browserStatus === 'running', false);
      setBadge('vbMode', 'mode: ' + (d.mode === 'auto' ? 'automatic' : (d.mode === 'paused' ? 'manual' : d.mode || 'idle')), d.mode === 'auto', d.mode === 'paused' || d.mode === 'manual-login');
      setBadge('vbConn', d.viewerConnected ? 'viewer: connected' : 'viewer: off', !!d.viewerConnected, false);
      const badge = document.getElementById('statusBadge');
      if (d.running && d.mode === 'paused') { badge.className = 'status-badge status-running'; badge.textContent = 'Paused - Manual Control'; }
      else if (d.running && d.mode === 'manual-login') { badge.className = 'status-badge status-running'; badge.textContent = 'Login Required'; }
      else if (d.running && !d.setupPending) { badge.className = 'status-badge status-running'; badge.textContent = 'Running'; }
      document.getElementById('loginBanner').style.display = (d.mode === 'manual-login') ? 'block' : 'none';
      // Stats
      if (d.progress && d.progress.total) {
        document.getElementById('stProgress').textContent = d.progress.current + '/' + d.progress.total;
        document.getElementById('stBar').style.width = Math.min(100, Math.round(100 * (d.progress.current - 1) / d.progress.total)) + '%';
        document.getElementById('curJob').textContent = 'Current job: ' + d.progress.title;
      }
      document.getElementById('stSubmitted').textContent = d.submitted || 0;
      document.getElementById('stStuck').textContent = d.stuck || 0;
      document.getElementById('stSkipped').textContent = d.skipped || 0;
      document.getElementById('stExternal').textContent = d.external || 0;
      if (typeof d.runtimeSec === 'number') {
        const mns = Math.floor(d.runtimeSec / 60), s = d.runtimeSec % 60;
        document.getElementById('stRuntime').textContent = mns + ':' + String(s).padStart(2, '0');
      }
      if (d.metrics) {
        const mm = d.metrics.mem || {};
        const used = mm.containerUsed || mm.rss;
        const mb = used ? Math.round(used / 1048576) : null;
        const lim = mm.containerLimit ? Math.round(mm.containerLimit / 1048576) : null;
        document.getElementById('stMem').textContent = mb ? (mb + (lim ? '/' + lim : '') + ' MB') : '-';
        document.getElementById('stCpu').textContent = (d.metrics.cpuPct == null) ? '-' : d.metrics.cpuPct + '%';
      }
      const rs = document.getElementById('recentSub');
      rs.innerHTML = '';
      for (const t of (d.recentSubmitted || [])) {
        const div = document.createElement('div');
        div.textContent = '✓ ' + t;
        rs.appendChild(div);
      }
      // run timeline
      const tb = document.getElementById('timelineBox');
      if (d.timeline && d.timeline.length) {
        tb.innerHTML = '';
        for (const e of d.timeline.slice(-40)) {
          const row = document.createElement('div');
          row.textContent = new Date(e.t).toLocaleTimeString() + '  ' + e.event;
          tb.appendChild(row);
        }
        tb.scrollTop = 99999;
      }
    }

    async function loadHealth() {
      const grid = document.getElementById('healthGrid');
      const r = await api('/api/health');
      if (!r.ok) { grid.textContent = 'Health unavailable: ' + r.error; return; }
      const h = r.data;
      grid.innerHTML = '';
      const card = (title, lines) => {
        const c = document.createElement('div');
        c.className = 'health-card';
        const b = document.createElement('b'); b.textContent = title; c.appendChild(b);
        for (const ln of lines) { const p = document.createElement('div'); p.textContent = ln; c.appendChild(p); }
        grid.appendChild(c);
      };
      const mb = v => v ? Math.round(v / 1048576) + ' MB' : '-';
      const upt = s => s >= 3600 ? Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm' : Math.floor(s / 60) + 'm';
      card('Server', [
        'version ' + h.server.version + ' | node ' + h.server.node,
        'playwright ' + (h.server.playwright || '-'),
        'uptime ' + upt(h.server.uptimeSec),
        'mem ' + mb(h.server.metrics.mem.containerUsed || h.server.metrics.mem.rss) + (h.server.metrics.cpuPct != null ? ' | cpu ' + h.server.metrics.cpuPct + '%' : '')
      ]);
      card('Platform', [
        'agents connected: ' + h.connectedAgents,
        'active runs: ' + h.activeRuns,
        'cloud browser: ' + (h.cloudBusy ? 'busy (' + h.cloudBusy + ')' : (h.viewerAvailable ? 'idle' : 'n/a locally')),
        'users: ' + h.users
      ]);
      for (const a of (h.agents || [])) {
        card('Agent: ' + a.user, [
          a.state + (a.running ? ' | RUNNING' : ''),
          'last seen ' + (a.lastSeen ? new Date(a.lastSeen).toLocaleTimeString() : 'never'),
          'v' + (a.version || '?') + ' | ' + (a.platform || '?'),
          'chrome ' + (a.chromeVersion || '-') + ' | watchers ' + a.watchers
        ]);
      }
    }
    setInterval(loadHealth, 15000);

    function setBadge(id, text, on, warn) {
      const el = document.getElementById(id);
      el.textContent = text;
      el.className = 'viewer-badge' + (on ? ' on' : '') + (warn ? ' warn' : '');
    }

    function openBrowser() {
      window.open(lastRunLocation === 'desktop' ? '/viewer-live' : '/viewer', '_blank');
    }

    async function pauseAI() {
      const r = await api('/api/pause', { method: 'POST' });
      if (!r.ok) uiMsg('Could not pause: ' + r.error);
    }

    async function resumeAI() {
      const r = await api('/api/resume', { method: 'POST' });
      if (!r.ok) uiMsg('Could not resume: ' + r.error);
    }

    function setUserChip(d) {
      if (!d || !d.user) return;
      document.getElementById('userChip').textContent = d.user.name + (d.user.admin ? ' (admin)' : '');
      document.getElementById('logoutLink').style.display = '';
    }

    async function logout() {
      await api('/api/logout', { method: 'POST' });
      location.reload();
    }

    function colorize(l) {
      if (l.includes('SUBMITTED')) return '<span class="success">' + esc(l) + '</span>';
      if (l.includes('+ ')) return '<span class="success">' + esc(l) + '</span>';
      if (l.includes('x ') || l.includes('Error')) return '<span class="error">' + esc(l) + '</span>';
      if (l.includes('!') || l.includes('Stuck') || l.includes('Stopping')) return '<span class="warn">' + esc(l) + '</span>';
      if (l.includes('===') || l.includes('Indeed') || l.includes('Collected') || l.includes('GO') || l.includes('Logged') || l.includes('Waiting') || l.includes('detected')) return '<span class="info">' + esc(l) + '</span>';
      return esc(l);
    }

    // --- Sex offender check (Offenders.io) ---------------------------------
    let BGC_ME = null, BGC_ADMIN = false, BGC_CHECKS = [], BGC_READY = false;
    const BGC_LABEL = {
      clear: ['Clear - no registry match', '#34c77b'],
      cleared: ['Cleared by admin', '#34c77b'],
      review: ['Possible match - needs review', '#ffb74d'],
      rejected: ['Rejected', '#f05d5d'],
      error: ['Check failed - blocked', '#f05d5d'],
      incomplete: ['Needs first and last name', '#ffb74d']
    };
    function bgcEl(tag, css, text) {
      const e = document.createElement(tag);
      if (css) e.style.cssText = css;
      if (text != null) e.textContent = text;
      return e;
    }
    function bgcLink(url, text) {
      const u = String(url || '');
      if (u.indexOf('https://') !== 0 && u.indexOf('http://') !== 0) return null;
      const a = bgcEl('a', 'color:#5b8cff;margin-right:10px', text);
      a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer';
      return a;
    }
    function bgcKey(name) { return String(name || '').trim().replace(/[^a-zA-Z0-9]/g,'_').toLowerCase(); }
    function renderBgc(c) {
      const box = bgcEl('div', 'padding:10px;border:1px solid #2c3a55;border-radius:8px;margin:6px 0;font-size:13px;color:#bbb');
      const lab = BGC_LABEL[c.status] || [c.status, '#bbb'];
      const head = bgcEl('div', 'display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap');
      const who = bgcEl('span');
      who.appendChild(bgcEl('b', 'color:#dde3ee', c.name));
      who.appendChild(bgcEl('span', 'color:#7b87a0;font-size:11px', ' DOB ' + (c.dob || 'not given') +
        (BGC_ADMIN && c.user !== BGC_ME ? ' - user ' + c.user : '') +
        ' - checked ' + (c.checkedAt ? new Date(c.checkedAt).toLocaleString() : '?')));
      head.appendChild(who);
      head.appendChild(bgcEl('b', 'color:' + lab[1], lab[0]));
      box.appendChild(head);
      if (c.testMode) box.appendChild(bgcEl('div', 'color:#f5a524;font-size:11px;margin-top:4px', 'TEST KEY - these are fake records, not real registry data.'));
      if (c.error) box.appendChild(bgcEl('div', 'color:#f47a7a;margin-top:4px', c.error));
      if (c.note) box.appendChild(bgcEl('div', 'color:#ffb74d;margin-top:4px', c.note));
      if (c.capped) box.appendChild(bgcEl('div', 'color:#8e9ab0;font-size:11px;margin-top:4px', 'Common name: the registry returned its maximum of 50 records for this name.'));
      if (c.decidedBy) box.appendChild(bgcEl('div', 'color:#8e9ab0;font-size:11px;margin-top:4px', 'Decided by ' + c.decidedBy + ' on ' + new Date(c.decidedAt).toLocaleString() + (c.decisionNote ? ' - ' + c.decisionNote : '')));
      const ms = c.matches || [];
      if (ms.length) {
        box.appendChild(bgcEl('div', 'color:#8e9ab0;margin-top:6px', 'Possible matches (' + (c.matchCount || ms.length) + ') - confirm on the official state registry before deciding:'));
        for (const m of ms) {
          const row = bgcEl('div', 'border-left:3px solid #ffb74d;padding:4px 8px;margin:4px 0');
          row.appendChild(bgcEl('div', 'color:#dde3ee', m.name + ' - DOB ' + (m.dob || 'unknown') + (m.dobPrecision && m.dobPrecision !== 'exact' ? ' (' + m.dobPrecision + ')' : '') +
            ' - ' + [m.city, m.state || m.jurisdiction].filter(Boolean).join(', ')));
          if (m.crime) row.appendChild(bgcEl('div', 'color:#a9b3c6;font-size:12px', m.crime));
          if (m.riskLevel) row.appendChild(bgcEl('div', 'color:#8e9ab0;font-size:11px', 'Risk level: ' + m.riskLevel));
          const links = bgcEl('div', 'font-size:12px');
          const l1 = bgcLink(m.offenderUrl, 'Record'); if (l1) links.appendChild(l1);
          for (const src of (m.sources || [])) { const l = bgcLink(src.url, src.name || 'Source'); if (l) links.appendChild(l); }
          row.appendChild(links);
          box.appendChild(row);
        }
      }
      if (BGC_ADMIN && c.status !== 'clear') {
        const btns = bgcEl('div', 'margin-top:8px;display:flex;gap:6px;flex-wrap:wrap');
        const mk = function (txt, bg, fg, decision) {
          const b = bgcEl('button', 'background:' + bg + ';color:' + fg + ';border:none;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:11px', txt);
          b.addEventListener('click', function () { decideBgc(c, decision); });
          btns.appendChild(b);
        };
        if (c.status !== 'cleared' && c.status !== 'incomplete') mk('Not the same person - clear', '#1a3a2a', '#34c77b', 'cleared');
        if (c.status !== 'rejected' && c.status !== 'incomplete') mk('Confirmed match - reject', '#3a1a1a', '#f47a7a', 'rejected');
        mk('Reset (check again)', '#172a4d', '#5b8cff', 'reset');
        box.appendChild(btns);
      }
      return box;
    }
    function showBgcResult(c) {
      const out = document.getElementById('bgcResult');
      out.innerHTML = '';
      // Never under another client's name (the form may have moved on meanwhile).
      if (c && c.clientKey === openBgcKey()) out.appendChild(renderBgc(c));
    }
    function openBgcKey() { return bgcKey(document.getElementById('clientName').value); }
    // One client's record is only ever shown while THAT client is open.
    function showClientBgc() {
      const key = openBgcKey(), side = document.getElementById('bgcResult');
      if (side.dataset.key !== key) { side.innerHTML = ''; side.dataset.key = key; }
      if (!BGC_READY) return;
      const box = document.getElementById('bgcList');
      box.innerHTML = '';
      const mine = key ? BGC_CHECKS.filter(function (c) { return c.clientKey === key; }) : [];
      for (const c of mine) box.appendChild(renderBgc(c));
      if (!mine.length) box.appendChild(bgcEl('div', 'color:#8e9ab0', key ? 'Not checked yet.' : 'Open a client to see their check.'));
      // Names of clients waiting for an admin: only with no client open.
      const waiting = BGC_ADMIN ? BGC_CHECKS.filter(function (c) { return c.status === 'review' && c.clientKey !== key; }) : [];
      if (!waiting.length) return;
      const line = bgcEl('div', 'color:#ffb74d;margin-top:6px', key ? waiting.length + ' other client(s) need an admin review. Press New client to see who.' : 'Needs admin review: ');
      if (!key) for (const c of waiting) {
        const b = bgcEl('button', 'background:#2a1f0a;color:#ffb74d;border:1px solid #4a3a1a;border-radius:6px;padding:2px 9px;margin:0 4px 4px 0;cursor:pointer;font-size:12px', c.name);
        b.type = 'button'; b.addEventListener('click', function () { useProfile(c.name); });
        line.appendChild(b);
      }
      box.appendChild(line);
    }
    async function runBgCheck() {
      const name = document.getElementById('clientName').value.trim();
      const dob = document.getElementById('dateOfBirth').value.trim();
      if (!name) { alert('Fill in Client Name first.'); return; }
      if (!dob && !confirm('No Date of Birth entered. Without it, anyone on a registry with the same name counts as a possible match. Run anyway?')) return;
      const btn = document.getElementById('bgcBtn');
      btn.disabled = true; btn.textContent = 'Checking...';
      const r = await api('/api/background-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name, dateOfBirth: dob }) });
      btn.disabled = false; btn.innerHTML = '&#128269; Run Sex Offender Check';
      if (!r.ok) { uiMsg(r.error); return; }
      showBgcResult(r.data.check);
      loadBgChecks();
    }
    async function decideBgc(c, decision) {
      const words = { cleared: 'CLEAR ' + c.name + ' (not the same person as the registry record)', rejected: 'REJECT ' + c.name + ' (confirmed registry match)', reset: 'reset the check for ' + c.name };
      if (!confirm('Confirm: ' + words[decision] + '?')) return;
      let note = null;
      if (decision !== 'reset') note = prompt('Optional note (e.g. how you confirmed it):', '') || null;
      const r = await api('/api/background-check/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: c.user, clientKey: c.clientKey, decision: decision, note: note }) });
      if (!r.ok) { uiMsg(r.error); return; }
      await loadBgChecks(true);
    }
    async function loadBgChecks(showCurrent) {
      const box = document.getElementById('bgcList');
      const r = await api('/api/background-checks');
      if (!r.ok) { box.innerHTML = '<span style="color:#f05d5d">Could not load</span>'; return; }
      const d = r.data;
      BGC_ADMIN = !!d.admin; BGC_ME = d.me || BGC_ME; BGC_CHECKS = d.checks || [];
      box.innerHTML = '';
      if (!d.enabled) {
        box.appendChild(bgcEl('span', 'color:#8e9ab0', 'Check is OFF - set OFFENDERS_IO_API_KEY on the server to turn it on.'));
        // Keep the button, but never let staff think clients are being checked.
        const btn = document.getElementById('bgcBtn'), hint = document.getElementById('bgcHint');
        btn.disabled = true; btn.textContent = 'Check is OFF';
        hint.textContent = 'Not set up on the server. Clients are NOT being checked.'; hint.style.color = '#ffb74d';
        return;
      }
      BGC_READY = true;
      showClientBgc();
      const curKey = openBgcKey();
      const cur = BGC_CHECKS.find(function (c) { return c.clientKey === curKey && c.user === BGC_ME; });
      if (showCurrent || (cur && document.getElementById('bgcResult').children.length)) showBgcResult(cur || null);
    }



    function esc(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

    function showResults(r) {
      document.getElementById('resSubmitted').textContent = r.filter(x => x.status === 'submitted').length;
      document.getElementById('resStuck').textContent = r.filter(x => x.status === 'stuck_in_form' || x.status === 'incomplete').length;
      document.getElementById('resSkipped').textContent = r.filter(x => x.status === 'no_apply_button' || x.status === 'error' || x.status === 'captcha' || x.status === 'left_apply_flow').length;
      document.getElementById('resExternal').textContent = r.filter(x => x.status === 'not_easy_apply' || x.status === 'already_applied').length;
      document.getElementById('resultsGrid').style.display = 'grid';
    }

    function resetUI() {
      signingIn = false;
      document.getElementById('startBtn').disabled = false;
      if (document.getElementById('signInBtn')) document.getElementById('signInBtn').disabled = false;
      document.getElementById('startBtn').style.display = 'block';
      document.getElementById('stopBtn').style.display = 'none';
      document.getElementById('continueBtn').style.display = 'none';
      document.getElementById('stopBtn').disabled = false;
      document.getElementById('stopBtn').innerHTML = '&#9632; Stop';
      document.getElementById('statusBadge').className = 'status-badge status-done';
      document.getElementById('statusBadge').textContent = 'Done';
      document.getElementById('clientRunning').style.display = 'none';
    }

    // ---- Client memory -----------------------------------------------------
    // What belongs to a CLIENT, as opposed to a run. Settings (job boards,
    // speed, max jobs, run-on) and the log filter are deliberately excluded:
    // restoring them per client would quietly re-tick SimplyHired or change
    // the run's budget, which is not what loading a client means.
    // Scoped by section rather than by a written list of fields, so a field
    // added to a client section later is remembered without touching this.
    const NOT_CLIENT_SECTION = /^(settings|operations|run timeline|health|saved clients|run history|resume|workers)/i;
    const NOT_CLIENT_ID = new Set(['clientName', 'savedClientPicker']);

    // Whose answers the form is currently showing. Used to stop one client's
    // address or background answers being run, or saved, under another name.
    var loadedClient = null;

    function clientControls() {
      const titles = Array.from(document.querySelectorAll('.section-title'));
      return Array.from(document.querySelectorAll('input[id], select[id], textarea[id]')).filter(el => {
        if (NOT_CLIENT_ID.has(el.id)) return false;
        if (el.type === 'file' || el.type === 'button' || el.type === 'submit') return false;
        let sec = '';
        for (const h of titles) {
          if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) sec = h.textContent.trim();
          else break;
        }
        return !!sec && !NOT_CLIENT_SECTION.test(sec);
      });
    }

    function defaultOf(el) {
      if (el.type === 'checkbox' || el.type === 'radio') return el.defaultChecked ? '1' : '';
      if (el.tagName === 'SELECT') {
        const d = Array.from(el.options).find(o => o.defaultSelected);
        return d ? d.value : (el.options[0] ? el.options[0].value : '');
      }
      return el.defaultValue || '';
    }
    function valueOf(el) {
      if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? '1' : '';
      return typeof el.value === 'string' ? el.value : '';
    }

    function collectFields() {
      const out = {};
      for (const el of clientControls()) {
        const v = valueOf(el);
        if (v !== '') out[el.id] = v;
      }
      return out;
    }

    // Back to the form's own defaults, so loading one client after another
    // never leaves the first client's answer in a field the second never set.
    function resetClientFields() {
      for (const el of clientControls()) {
        const d = defaultOf(el);
        if (el.type === 'checkbox' || el.type === 'radio') el.checked = d === '1';
        else el.value = d;
      }
    }

    // Returns how many fields now hold something other than their default.
    function applyFields(obj) {
      const allowed = {};
      for (const el of clientControls()) allowed[el.id] = el;
      let filled = 0;
      for (const [id, v] of Object.entries(obj || {})) {
        const el = allowed[id];
        if (!el) continue;                 // an old record's run settings are ignored
        try {
          if (el.type === 'checkbox' || el.type === 'radio') el.checked = !!v;
          else el.value = v;
          if (valueOf(el) !== defaultOf(el)) filled++;
        } catch {}
      }
      return filled;
    }

    // "3 filled" beside each folded section. With open=true, also unfolds the
    // sections Claude just filled, so they are looked over before saving.
    function updateCounts(open) {
      for (const d of document.querySelectorAll('.apply-main details.grp')) {
        const els = Array.from(d.querySelectorAll('input[id], select[id], textarea[id]'));
        const n = els.filter(el => !el.disabled && valueOf(el) !== '' && valueOf(el) !== defaultOf(el)).length;
        d.querySelector('.cnt').textContent = n ? n + ' filled' : '';
        if (open === true && els.some(el => el.style.boxShadow)) d.open = true;
      }
    }
    document.querySelector('.apply-main').addEventListener('input', updateCounts);
    document.querySelector('.apply-main').addEventListener('change', updateCounts);

    function setStatus(msg, kind) {
      updateCounts();
      const h = document.getElementById('savedHint');
      if (!h) return;
      h.className = 'cm-status' + (kind ? ' ' + kind : '');
      h.textContent = msg;
    }

    async function saveClientDetails() {
      const name = document.getElementById('clientName').value.trim();
      if (!name) { setStatus('Type the Client Name first, then save their details.', 'warn'); document.getElementById('clientName').focus(); return; }
      const fields = collectFields();
      const filled = clientControls().filter(el => valueOf(el) !== '' && valueOf(el) !== defaultOf(el)).length;
      const r = await api('/api/clients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, fields: fields }) });
      if (!r.ok) { setStatus('Could not save: ' + (r.error || 'unknown error'), 'err'); return; }
      await loadSavedClients(name);
      loadedClient = name;
      loadProfiles();
      renderClientResults(name);
      setStatus('\u2713 Saved ' + name + ' - ' + filled + ' field(s) filled in. Pick them from the list above any time.');
    }

    async function loadClientDetails(name) {
      if (!name) return false;
      let res;
      try { res = await fetch('/api/clients/' + encodeURIComponent(name)); } catch { setStatus('Could not reach the server.', 'err'); return false; }
      if (res.status === 404) {
        setStatus('No saved details for ' + name + ' yet - fill in the form and press Save.', 'warn');
        return false;
      }
      if (!res.ok) { setStatus('Could not load ' + name + '.', 'err'); return false; }
      const c = await res.json();
      document.getElementById('clientName').value = c.name;
      resetClientFields();
      const filled = applyFields(c.data);
      if (typeof onNameChange === 'function') onNameChange();   // brings their resume back too
      const pick = document.getElementById('savedClientPicker');
      if (pick) pick.value = c.name;
      loadedClient = c.name;
      renderClientResults(c.name);
      setStatus('\u2713 Loaded ' + c.name + ' - ' + filled + ' field(s) filled in.');
      return true;
    }

    function newClient() {
      resetClientFields();
      document.getElementById('clientName').value = '';
      const pick = document.getElementById('savedClientPicker');
      if (pick) pick.value = '';
      loadedClient = null;
      if (typeof onNameChange === 'function') onNameChange();
      setStatus('Form cleared - type the new client name and fill in their details.');
      document.getElementById('clientName').focus();
    }

    // ---- One client's results ----------------------------------------------
    // What each status means to the operator.
    const RESULT_KIND = {
      submitted: 'sent', reached_submit_dryrun: 'sent',
      validation_saved: 'saved', saved_for_manual_completion: 'saved', validation_saved_unconfirmed: 'saved',
      not_easy_apply: 'external', no_apply_button: 'external', left_application_flow: 'external', left_apply_flow: 'external', login_required: 'skipped',
      already_applied: 'external', job_closed: 'external', interrupted: 'external'
    };
    const KIND_LOOK = {
      sent:    { label: 'Submitted',              colour: '#5fd38d', bg: '#12321f' },
      saved:   { label: 'Saved - finish by hand', colour: '#8fb4ff', bg: '#132544' },
      skipped: { label: 'Skipped - Indeed sign-in needed', colour: '#e0b85a', bg: '#2e2610' },
      problem: { label: 'Failed on Indeed / SimplyHired', colour: '#ff8a8a', bg: '#2a1418' },
      external: { label: 'Not counted', colour: '#93a0b8', bg: '#1c2029' }
    };
    const kindOf = st => RESULT_KIND[st] || 'problem';

    // Which site an application ran on: Indeed or SimplyHired.
    const siteOf = s => /^sh$|simply/i.test(String(s || '')) ? 'SimplyHired' : 'Indeed';
    let crFilter = 'all', crShowAll = false, crOpen = false;
    try { crFilter = localStorage.getItem('crFilter') || 'all'; } catch {}

    async function renderClientResults(name) {
      const box = document.getElementById('clientResults');
      if (!box) return;
      name = String(name || '').trim();
      if (!name) { box.innerHTML = ''; return; }
      let d;
      try { d = await (await fetch('/api/clients/' + encodeURIComponent(name) + '/results')).json(); } catch { return; }
      if (!d || !d.available) { box.innerHTML = ''; return; }
      const inFilter = src => crFilter === 'all' || siteOf(src) === crFilter;
      const siteWord = crFilter === 'all' ? 'Indeed / SimplyHired' : crFilter;

      // Totals for one site, or both. External websites, jobs already applied
      // to and interrupted jobs never enter the totals or the success rate.
      const count = site => {
        const t = { sent: 0, saved: 0, skipped: 0, problem: 0, external: 0, all: 0 };
        for (const r of (d.byStatus || [])) {
          if (site !== 'all' && siteOf(r.source) !== site) continue;
          const k = kindOf(r.status);
          t[k] += r.n;
          if (k !== 'external') t.all += r.n;
        }
        return t;
      };
      const totals = count(crFilter);
      const all = totals.all;

      box.innerHTML = '';
      const wrap = document.createElement('div');
      wrap.className = 'cr-wrap';
      const top = document.createElement('div');
      top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px';
      const title = document.createElement('div');
      title.className = 'cr-title';
      title.style.marginBottom = '0';
      title.textContent = 'Results for ' + name + (all ? '' : ' - no applications yet');
      const sel = document.createElement('select');
      sel.id = 'crFilter';
      sel.title = 'Show results for one site or both';
      sel.style.cssText = 'padding:3px 8px;font-size:11.5px;width:auto';
      [['all', 'All sites'], ['Indeed', 'Indeed only'], ['SimplyHired', 'SimplyHired only']].forEach(o => {
        const op = document.createElement('option'); op.value = o[0]; op.textContent = o[1];
        if (o[0] === crFilter) op.selected = true;
        sel.appendChild(op);
      });
      sel.onchange = () => { crFilter = sel.value; crShowAll = false; try { localStorage.setItem('crFilter', crFilter); } catch {} renderClientResults(name); };
      top.appendChild(title); top.appendChild(sel);
      wrap.appendChild(top);

      const note = n => {
        const el = document.createElement('div');
        el.className = 'cr-co';
        el.style.marginBottom = '8px';
        el.textContent = n;
        return el;
      };
      const extNote = () => note(totals.external + ' not counted (external sites, already applied, closed or stopped)');
      if (!all) { if (totals.external) wrap.appendChild(extNote()); box.appendChild(wrap); return; }

      const tiles = document.createElement('div');
      tiles.className = 'cr-tiles';
      const tile = (n, label, colour) => {
        const t = document.createElement('div'); t.className = 'cr-tile';
        const x = document.createElement('div'); x.className = 'cr-num'; x.style.color = colour; x.textContent = String(n);
        const y = document.createElement('div'); y.className = 'cr-lbl'; y.textContent = label;
        t.appendChild(x); t.appendChild(y); return t;
      };
      const rate = t => t.all > 0 ? Math.round(100 * t.sent / t.all) + '%' : '-';
      tiles.appendChild(tile(totals.sent, 'Submitted', KIND_LOOK.sent.colour));
      tiles.appendChild(tile(totals.saved, 'Saved to finish', KIND_LOOK.saved.colour));
      tiles.appendChild(tile(totals.skipped, 'Skipped - sign-in needed', KIND_LOOK.skipped.colour));
      tiles.appendChild(tile(totals.problem, 'Failed on ' + siteWord, KIND_LOOK.problem.colour));
      tiles.appendChild(tile(all, 'All applications', '#cfd6e4'));
      const rateTile = tile(rate(totals), 'Success rate', KIND_LOOK.sent.colour);
      rateTile.title = 'Submitted out of applications tried. External websites and jobs already applied to are not counted.';
      tiles.appendChild(rateTile);
      wrap.appendChild(tiles);

      // Indeed and SimplyHired side by side (only when showing both).
      if (crFilter === 'all') {
        const grid = document.createElement('div');
        grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:6px;margin-bottom:6px';
        for (const site of ['Indeed', 'SimplyHired']) {
          const t = count(site);
          const c = document.createElement('div');
          c.className = 'cr-tile';
          c.style.cssText = 'text-align:left;padding:5px 9px;cursor:pointer;font-size:12px';
          c.title = 'Show ' + site + ' only';
          c.onclick = () => { sel.value = site; sel.onchange(); };
          const h = document.createElement('div'); h.style.cssText = 'font-weight:700;color:#cfd6e4;margin-bottom:4px'; h.textContent = site + '  -  ' + rate(t) + ' success';
          const l = document.createElement('div'); l.className = 'cr-lbl'; l.style.textTransform = 'none';
          l.textContent = t.sent + ' submitted, ' + t.saved + ' saved, ' + t.problem + ' failed, ' + t.skipped + ' skipped  (' + t.all + ' tried, ' + t.external + ' not counted)';
          c.appendChild(h); c.appendChild(l);
          grid.appendChild(c);
        }
        wrap.appendChild(grid);
      }
      if (totals.external) wrap.appendChild(extNote());

      const last = (d.runs || [])[0];
      if (last && crFilter === 'all') {
        wrap.appendChild(note('Last run ' + new Date(last.started_at).toLocaleString() + ' - ' + last.submitted + ' submitted of ' + last.total +
          (last.status === 'stopped' ? ' (stopped by you)' : last.status === 'running' ? ' (still running)' : '')));
      }

      const list = (d.recent || []).filter(a => inFilter(a.source));
      const fold = document.createElement('details'); fold.className = 'cr-list'; fold.open = crShowAll || crOpen;
      fold.ontoggle = () => { crOpen = fold.open; };
      wrap.appendChild(fold);
      const head = document.createElement('summary');
      head.className = 'cr-title';
      head.textContent = (crShowAll ? 'All applications' : 'Recent applications') + ' (' + list.length + ')';
      fold.appendChild(head);
      const shown = crShowAll ? list : list.slice(0, 15);
      for (const a of shown) {
        const k = kindOf(a.status), look = KIND_LOOK[k];
        const row = document.createElement('div'); row.className = 'cr-row';
        const left = document.createElement('div');
        const job = document.createElement('div'); job.className = 'cr-job'; job.textContent = a.job_title || '(untitled job)';
        const co = document.createElement('div'); co.className = 'cr-co'; co.textContent = (a.company || '') + '  -  ' + siteOf(a.source);
        const when = document.createElement('div'); when.className = 'cr-when'; when.textContent = new Date(a.updated_at).toLocaleString();
        left.appendChild(job); left.appendChild(co);
        if (k === 'problem' || k === 'saved') {
          const why = document.createElement('div'); why.className = 'cr-why';
          why.textContent = a.last_error ? String(a.last_error).slice(0, 140)
            : a.status === 'stuck_in_form' ? 'A required question on the ' + siteOf(a.source) + ' form could not be answered, so it would not continue.'
            : a.status === 'abandoned_no_draft_support' ? 'Stuck on a question, and ' + siteOf(a.source) + ' offers no way to save a draft.'
            : k === 'saved' ? 'Saved as a draft on ' + siteOf(a.source) + ' - open it there to finish.' : '';
          if (why.textContent) left.appendChild(why);
        }
        if (a.ai_note && (k === 'problem' || k === 'saved')) {
          const note = document.createElement('div');
          note.textContent = '\u{1F916} ' + a.ai_note;
          note.title = 'Explained by Claude from the screenshot';
          note.style.cssText = 'margin-top:2px;font-size:11px;color:#d6c8ff;line-height:1.4';
          left.appendChild(note);
        }
        if (a.screenshot_path) {
          const shot = document.createElement('a');
          shot.href = '/api/screenshots/' + encodeURIComponent(a.screenshot_path);
          shot.target = '_blank'; shot.rel = 'noopener';
          shot.textContent = '\u{1F4F7} View screenshot';
          shot.style.cssText = 'display:inline-block;margin-top:2px;font-size:11px;color:#8fb4ff;text-decoration:underline';
          left.appendChild(shot);
        }
        left.appendChild(when);
        const badge = document.createElement('span'); badge.className = 'cr-badge';
        badge.style.color = look.colour; badge.style.background = look.bg;
        badge.textContent = k === 'problem' ? 'Failed on ' + siteOf(a.source) : k === 'saved' ? 'Saved on ' + siteOf(a.source) : look.label;
        row.appendChild(left); row.appendChild(badge);
        fold.appendChild(row);
      }
      if (list.length > 15) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'mini-btn';
        more.style.marginTop = '10px';
        more.textContent = crShowAll ? 'Show only the latest 15' : 'Show all ' + list.length;
        more.onclick = () => { crShowAll = !crShowAll; renderClientResults(name); };
        fold.appendChild(more);
      }
      box.appendChild(wrap);
    }

    function refreshClientResults() {
      const n = (loadedClient || (document.getElementById('clientName') || {}).value || '').trim();
      if (n) renderClientResults(n);
    }

    // Fill empty or junk contact fields from the client's resume, and point out
    // any field where the Dashboard and the resume disagree - never silently
    // overwriting a real value.
    async function checkAgainstResume() {
      const name = document.getElementById('clientName').value.trim();
      if (!name) { setStatus('Type or load the client first.', 'warn'); return; }
      let d;
      try { d = await (await fetch('/api/clients/' + encodeURIComponent(name) + '/resume-check')).json(); } catch { setStatus('Could not reach the server.', 'err'); return; }
      if (!d.found) { setStatus('No resume uploaded for ' + name + ' yet - upload it in the Resume section first.', 'warn'); return; }
      const looks = {
        phone: v => String(v).replace(/[^0-9]/g, '').length >= 10,
        email: v => /^[^@ ]+@[^@ ]+[.][a-z]{2,}$/i.test(String(v).trim()),
        linkedin: v => /linkedin[.]com[/]/i.test(v), github: v => /github[.]com[/]/i.test(v),
        portfolio: v => /^(https?:[/][/])?[^ ]+[.][a-z]{2,}/i.test(String(v).trim()), website: v => /^(https?:[/][/])?[^ ]+[.][a-z]{2,}/i.test(String(v).trim())
      };
      const label = { phone: 'Phone', email: 'Email', linkedin: 'LinkedIn', github: 'GitHub', portfolio: 'Portfolio', website: 'Website' };
      const norm = (k, v) => k === 'phone' ? String(v).replace(/[^0-9]/g, '').slice(-10) : String(v).trim().toLowerCase().replace(/^https?:[/][/](www[.])?/, '').replace(/[/]$/, '');
      const filled = [], fixed = [], differ = [];
      for (const k of Object.keys(label)) {
        const el = document.getElementById(k);
        const fromResume = (d.contact || {})[k];
        if (!el || !fromResume) continue;
        const cur = el.value.trim();
        if (!cur) { el.value = fromResume; filled.push(label[k]); }
        else if (!looks[k](cur)) { el.value = fromResume; fixed.push(label[k] + ' ("' + cur + '")'); }
        else if (norm(k, cur) !== norm(k, fromResume)) differ.push(label[k] + ': Dashboard ' + cur + ' vs resume ' + fromResume);
      }
      const parts = [];
      if (filled.length) parts.push('Filled from resume: ' + filled.join(', ') + '.');
      if (fixed.length) parts.push('Replaced invalid: ' + fixed.join(', ') + '.');
      if (differ.length) parts.push('Check these - they differ: ' + differ.join('; ') + '.');
      if (!parts.length) parts.push('Contact details match ' + d.file + '.');
      if (filled.length || fixed.length) parts.push('Press SAVE DETAILS to keep the changes.');
      setStatus(parts.join(' '), differ.length ? 'warn' : '');
    }

    function loadPickedClient() {
      const pick = document.getElementById('savedClientPicker');
      const name = pick ? pick.value : '';
      if (!name) { setStatus('Choose a client from the list first.', 'warn'); return; }
      loadClientDetails(name);
    }

    // Fills both the picker and the type-ahead on the Client Name box.
    async function loadSavedClients(select) {
      let clients = [];
      try { clients = ((await (await fetch('/api/clients')).json()).clients) || []; } catch {}
      const dl = document.getElementById('savedClients');
      if (dl) {
        dl.innerHTML = '';
        for (const c of clients) { const o = document.createElement('option'); o.value = c.name; dl.appendChild(o); }
      }
      const pick = document.getElementById('savedClientPicker');
      if (pick) {
        const keep = select || pick.value;
        pick.innerHTML = '';
        const first = document.createElement('option');
        first.value = '';
        first.textContent = clients.length ? 'Choose a saved client...' : 'No saved clients yet';
        pick.appendChild(first);
        for (const c of clients) {
          const o = document.createElement('option');
          o.value = c.name;
          o.textContent = c.name + (c.updatedAt ? '  -  saved ' + new Date(c.updatedAt).toLocaleDateString() : '');
          pick.appendChild(o);
        }
        if (keep && clients.some(c => c.name === keep)) pick.value = keep;
      }
      return clients;
    }

    async function loadProfiles() {
      const box = document.getElementById('profileList');
      try {
        const d = await (await fetch('/api/profiles')).json();

        // The saved ANSWERS, merged in beside the saved LOGINS. getProfileDir()
        // in automation.js derives the profile directory from the client name
        // with exactly this rule, which is what ties the two together.
        const keyOf = n => String(n || '').replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
        let saved = [];
        try { saved = (await (await fetch('/api/clients')).json()).clients || []; } catch {}
        const detailsByKey = {};
        for (const c of saved) detailsByKey[keyOf(c.name)] = c;

        // Start from the logins, then add any client who has answers saved but
        // has not signed in yet - they are still a client worth showing.
        const rows = (d.profiles || []).map(p => ({ key: p.key, name: p.name, loginUsed: p.lastUsed, login: true }));
        const seen = {};
        for (const r of rows) seen[r.key] = true;
        for (const c of saved) {
          const k = keyOf(c.name);
          if (!seen[k]) rows.push({ key: k, name: c.name, loginUsed: null, login: false });
        }
        // Keep the two dates apart: when the ANSWERS were saved, and when the
        // LOGIN was last used. One unlabeled date showed the login's last use,
        // so details saved today read as if they had been saved weeks ago.
        for (const r of rows) {
          const c = detailsByKey[r.key];
          r.details = !!c;
          if (c) { r.name = c.name; r.savedAt = c.updatedAt; r.code = c.code; }
        }
        // Most recently touched first, so the client you just saved is on top.
        rows.sort((a, b) => Math.max(b.savedAt || 0, b.loginUsed || 0) - Math.max(a.savedAt || 0, a.loginUsed || 0));

        if (!rows.length) { box.innerHTML = '<span style="color:#8a93a8;font-size:15px">No saved clients yet.</span>'; return; }
        box.innerHTML = '';
        const when = ts => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
        for (const p of rows) {
          const row = document.createElement('div');
          row.className = 'client-row';
          row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding:7px 10px;margin-bottom:6px;background:#0d1526;border:1px solid #23395e;border-radius:8px';

          const left = document.createElement('div');
          left.style.cssText = 'min-width:0;flex:1';
          const nm = document.createElement('div');
          nm.style.cssText = 'color:#f2f5fb;font-size:13px;font-weight:700;display:inline-block;margin-right:8px;word-break:break-word';
          nm.textContent = p.name;
          left.appendChild(nm);

          const tag = document.createElement('span');
          tag.className = 'client-tag';
          const full = p.login && p.details;
          tag.style.cssText = 'display:inline-block;font-size:10.5px;font-weight:700;padding:1px 8px;border-radius:20px;' +
            (full ? 'background:#12321f;color:#5fd38d;border:1px solid #1f6b3e'
                  : p.details ? 'background:#132544;color:#8fb4ff;border:1px solid #2b4a7a'
                  : 'background:#2e2610;color:#e0b85a;border:1px solid #5a4a1a');
          tag.textContent = full ? 'Login + details' : p.details ? 'Details only' : 'Login only';
          left.appendChild(tag);

          const dates = document.createElement('div');
          dates.className = 'client-dates';
          dates.style.cssText = 'font-size:11px;color:#9aa4b8;margin-top:2px;line-height:1.5';
          const parts = [];
          parts.push(p.savedAt ? 'Details saved ' + when(p.savedAt) : 'No saved details yet');
          if (p.loginUsed) parts.push('Login last used ' + when(p.loginUsed));
          else if (p.details) parts.push('Signs in to Indeed on the first run');
          dates.textContent = parts.join('   |   ');
          left.appendChild(dates);

          // The client's own sign-in code: they type it at /c to sign in to
          // Indeed themselves; the robot then applies without them seeing it.
          if (p.code) {
            const acc = document.createElement('div');
            acc.style.cssText = 'margin-top:3px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:#cfd6e4';
            const lbl = document.createElement('span'); lbl.textContent = '\u{1F511} Client sign-in code:';
            const code = document.createElement('code'); code.textContent = p.code;
            code.style.cssText = 'font-size:12px;font-weight:700;letter-spacing:1px;color:#fff;background:#1a2440;padding:1px 7px;border-radius:5px';
            const link = location.origin + '/c/' + p.code;
            const copy = document.createElement('button'); copy.textContent = 'Copy link';
            copy.style.cssText = 'background:#172a4d;color:#8fb4ff;border:1px solid #2b4a7a;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:11px';
            copy.onclick = async () => { try { await navigator.clipboard.writeText(link); copy.textContent = 'Copied!'; } catch { prompt('Copy this link:', link); } setTimeout(() => { copy.textContent = 'Copy link'; }, 1500); };
            const renew = document.createElement('button'); renew.textContent = 'New code';
            renew.title = 'Make a new code - the old one stops working at once';
            renew.style.cssText = 'background:transparent;color:#9aa4b8;border:1px solid #333c4d;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:11px';
            renew.onclick = async () => {
              if (!confirm('Make a new sign-in code for ' + p.name + '? The old code stops working.')) return;
              const r = await api('/api/clients/' + encodeURIComponent(p.name) + '/new-code', { method: 'POST' });
              if (r.ok) loadProfiles(); else alert(r.error || 'Could not make a new code');
            };
            acc.appendChild(lbl); acc.appendChild(code); acc.appendChild(copy); acc.appendChild(renew);
            left.appendChild(acc);
          }

          const right = document.createElement('div');
          right.style.cssText = 'display:flex;gap:10px;flex-shrink:0';
          const useBtn = document.createElement('button');
          useBtn.textContent = p.details ? 'Load' : 'Use';
          useBtn.style.cssText = 'background:#132544;color:#cfe0ff;border:1.5px solid #5b8cff;border-radius:7px;padding:4px 12px;cursor:pointer;font-size:12px;font-weight:700';
          useBtn.addEventListener('click', () => useProfile(p.name));
          const delBtn = document.createElement('button');
          delBtn.textContent = 'Remove';
          delBtn.style.cssText = 'background:#2a1418;color:#ff8a8a;border:1.5px solid #6b2a33;border-radius:7px;padding:4px 12px;cursor:pointer;font-size:12px;font-weight:700';
          delBtn.addEventListener('click', () => removeClient(p));
          right.appendChild(useBtn); right.appendChild(delBtn);
          row.appendChild(left); row.appendChild(right);
          box.appendChild(row);
        }
      } catch { box.innerHTML = '<span style="color:#f05d5d">Could not load</span>'; }
    }

    async function useProfile(name) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      const ok = await loadClientDetails(name);
      if (ok) return;
      // Nothing saved for this client. If the form is still showing someone
      // ELSE's answers, clear them: running this client with another person's
      // address or background answers is the one outcome to avoid here.
      if (loadedClient && loadedClient.toLowerCase() !== String(name).toLowerCase()) resetClientFields();
      document.getElementById('clientName').value = name;
      if (typeof onNameChange === 'function') onNameChange();
      loadedClient = null;
      setStatus('No saved details for ' + name + ' yet - fill in the form and press SAVE DETAILS.', 'warn');
    }

    async function removeClient(p) {
      const what = p.login && p.details ? 'saved Indeed login AND saved details'
                 : p.details ? 'saved details' : 'saved Indeed login';
      const after = p.login ? ' They will need to sign in to Indeed again.' : '';
      if (!confirm('Remove the ' + what + ' for ' + p.name + '?' + after)) return;
      if (p.details) {
        const r = await api('/api/clients/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: p.name }) });
        if (!r.ok) { uiMsg(r.error); return; }
      }
      if (p.login) {
        const r = await api('/api/profiles/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: p.key }) });
        if (!r.ok) { uiMsg(r.error); return; }
      }
      if (loadedClient && loadedClient.toLowerCase() === String(p.name).toLowerCase()) loadedClient = null;
      loadProfiles();
      loadSavedClients();
    }

    async function removeProfile(key, name) {
      if (!confirm('Remove the saved login for ' + name + '? They will need to sign in again next run.')) return;
      const r = await api('/api/profiles/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: key }) });
      if (!r.ok) { uiMsg(r.error); return; }
      loadProfiles();
    }

    async function loadHistory() {
      const box = document.getElementById('historyList');
      const GRID = 'display:grid;grid-template-columns:1.6fr 1fr .6fr .6fr .6fr;gap:6px;';
      try {
        const d = await (await fetch('/api/history')).json();
        if (!d.runs || !d.runs.length) { box.innerHTML = '<span style="color:#6a7690">No runs yet.</span>'; return; }
        box.innerHTML = '';
        const head = document.createElement('div');
        head.style.cssText = GRID + 'font-size:10px;color:#6a7690;text-transform:uppercase;letter-spacing:1px;padding-bottom:6px;border-bottom:1px solid #233049';
        for (const h of ['Client', 'When', 'Sent', 'Stuck', 'Skip']) {
          const c = document.createElement('span'); c.textContent = h; head.appendChild(c);
        }
        box.appendChild(head);
        for (const r of d.runs) {
          const row = document.createElement('div');
          row.style.cssText = GRID + 'padding:7px 0;border-bottom:1px solid #151e32';
          const cells = [
            { t: r.client, s: 'color:#dde3ee' },
            { t: r.when, s: 'color:#7b87a0;font-size:11px' },
            { t: String(r.submitted), s: 'color:#34c77b;font-weight:700' },
            { t: String(r.stuck), s: 'color:#f5a524' },
            { t: String(r.skipped), s: 'color:#f05d5d' },
          ];
          for (const c of cells) {
            const el = document.createElement('span'); el.style.cssText = c.s; el.textContent = c.t; row.appendChild(el);
          }
          box.appendChild(row);
        }
      } catch { box.innerHTML = '<span style="color:#f05d5d">Could not load</span>'; }
    }

    loadProfiles(); loadHistory(); loadHealth(); loadSavedClients(); loadBgChecks();

    // Typing a name that has saved details OFFERS them - it never overwrites
    // what is on screen by itself. Restoring the moment the box lost focus
    // raced the operator: the restore could land on top of whatever they had
    // just started typing in the next field.
    (function () {
      const el = document.getElementById('clientName');
      if (!el) return;
      let last = '';
      const offer = async () => {
        const v = el.value.trim();
        if (!v || v === last) return;
        last = v;
        const clients = await loadSavedClients();
        const hit = clients.find(c => c.name.toLowerCase() === v.toLowerCase());
        const pick = document.getElementById('savedClientPicker');
        if (hit) {
          if (pick) pick.value = hit.name;
          setStatus('Saved details found for ' + hit.name + ' - press LOAD CLIENT to fill them in.', 'warn');
        } else if (loadedClient && loadedClient.toLowerCase() !== v.toLowerCase()) {
          setStatus('These fields still hold ' + loadedClient + "'s details. Press NEW CLIENT to start clean, or pick a client to load.", 'warn');
        }
      };
      el.addEventListener('change', offer);
      el.addEventListener('blur', offer);
    })();
    document.getElementById('logFilter').addEventListener('input', renderLogs);

    // Hand-off from the IWP (home option 3): /apply?client=<name>&iwp=<id>
    // loads the client the IWP saved, shows their resume, and lets Claude fill
    // the rest of the form from that resume (nothing saved until Yes, save).
    (async function iwpHandoff() {
      const q = new URLSearchParams(location.search);
      const name = q.get('client');
      if (!name) return;
      history.replaceState(null, '', '/apply');
      await loadSavedClients(name);
      await loadClientDetails(name);
      const iwpId = q.get('iwp');
      if (!iwpId) return;
      let rec = null;
      try { rec = await (await fetch('/api/iwp/' + encodeURIComponent(iwpId))).json(); } catch {}
      if (rec && rec.resume) {
        clientResumeMap[name.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase()] = rec.resume.originalName;
        onNameChange();
      }
      let ai = false;
      try { ai = !!(await (await fetch('/api/resume-autofill/status')).json()).available; } catch {}
      const box = document.getElementById('iwpHandoff');
      box.textContent = '✓ ' + name + "'s IWP and resume were transferred from the IWP step. " +
        (ai ? 'Claude is now filling the rest of the form from the resume - check it, save, then press Start Applying.'
            : 'Check the details, then press Start Applying.');
      box.style.display = 'block';
      if (ai && rec && rec.resume) aiFillFromResume();
    })();

    // If the page is (re)loaded while a run is in progress, reattach to it.
    (async function resumeIfRunning() {
      try {
        const d = await (await fetch('/api/status')).json();
        setUserChip(d);
        updateOps(d);
        if (!d.running) return;
        document.getElementById('startBtn').disabled = true;
        document.getElementById('startBtn').style.display = 'none';
        document.getElementById('stopBtn').style.display = 'block';
        document.getElementById('statusBadge').className = 'status-badge status-running';
        document.getElementById('statusBadge').textContent = 'Running';
        document.getElementById('clientRunning').style.display = 'block';
        document.getElementById('runningName').textContent = d.currentClient || '';
        poll = setInterval(pollLogs, 800);
      } catch {}
    })();
  </script>
</body>
</html>`);
});

// --- Upload resume (per user, per client) ---
app.post("/api/upload-resume", upload.single("resume"), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: "No file" });
    const S = sess(req.user);
    const name = req.body.clientName || "default";
    const key = clientKey(name);
    const ext = path.extname(req.file.originalname).toLowerCase();
    const dest = path.join("uploads", dataOwner(req.user) + "__" + key + ext);
    fs.renameSync(req.file.path, dest);
    const absPath = path.resolve(dest);
    let text = "";
    if (ext === ".txt") {
      text = fs.readFileSync(dest, "utf-8");
    } else if (ext === ".pdf") {
      try { const pp = (await import("pdf-parse")).default; text = (await pp(fs.readFileSync(dest))).text; } catch {}
    }
    S.clientResumes[key] = { path: absPath, text, originalName: req.file.originalname };
    res.json({ success: true, filename: req.file.originalname });
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

// --- Screenshots of applications that did not go through ---
// Taken by the engine (screenshots/<client>-<time>.png) and linked to the
// application; shown from the Dashboard's results. Kept 14 days.
const SHOT_DIR = path.join(process.cwd(), "screenshots");
app.get("/api/screenshots/:file", (req, res) => {
  const f = path.basename(String(req.params.file || ""));
  if (!/^[\w .()-]+\.png$/i.test(f) || f.startsWith(".")) return res.status(400).json({ error: "bad name" });
  const full = path.join(SHOT_DIR, f);
  if (!fs.existsSync(full)) return res.status(404).send("This screenshot is no longer available (kept 14 days).");
  // The name is checked above; "allow" only lets a parent folder whose name
  // starts with a dot (a local checkout under .claude/) be served.
  res.sendFile(full, { dotfiles: "allow" });
});
function pruneScreenshots() {
  try {
    const cutoff = Date.now() - 14 * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(SHOT_DIR)) {
      const p = path.join(SHOT_DIR, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}
pruneScreenshots();
setInterval(pruneScreenshots, 12 * 3600 * 1000).unref();

// --- Resume autofill (Claude) ---
// The Dashboard sends its own field list; Claude returns values only for what
// the resume states. Nothing is saved here - the operator reviews, then saves.
app.get("/api/resume-autofill/status", (req, res) => {
  res.json({ available: resumeAI.available() });
});
app.post("/api/resume-autofill", async (req, res) => {
  if (!resumeAI.available()) return res.status(503).json({ error: "Claude is not set up on this server." });
  const name = String((req.body && req.body.clientName) || "").trim();
  if (!name) return res.status(400).json({ error: "Type the Client Name first." });
  try {
    const S = sess(req.user);
    const resume = await resumeFor(S, dataOwner(req.user), name);
    if (!resume || !resume.path) return res.status(404).json({ error: "Upload this client's resume first." });
    const r = await resumeAI.readResume(resume, req.body.fields);
    res.json({ ok: true, values: r.values, count: r.count });
  } catch (e) {
    console.error("[resume-autofill] " + e.message);
    res.status(500).json({ error: e.message });
  }
});

// --- Profiles API (saved clients) ---
// Desktop users see the profiles on THEIR laptop (reported by their agent).
// The server-disk list (cloud mode) is admin-only.
app.get("/api/profiles", (req, res) => {
  const S = sess(req.user);
  if (S.agent && Array.isArray(S.agentProfiles)) return res.json({ profiles: S.agentProfiles, source: "agent" });
  if (req.user.admin) {
    try { return res.json({ profiles: listProfiles(), source: "server" }); }
    catch (e) { return res.json({ profiles: [], error: e.message }); }
  }
  res.json({ profiles: [], source: "none" });
});

app.post("/api/profiles/delete", (req, res) => {
  const S = sess(req.user);
  if (S.isRunning) return res.status(400).json({ error: "Stop the current run first." });
  const { key } = req.body || {};
  if (!key) return res.status(400).json({ error: "Missing key" });
  if (S.agent) {
    try { S.agent.ws.send(JSON.stringify({ type: "deleteProfile", key })); } catch {}
    if (Array.isArray(S.agentProfiles)) S.agentProfiles = S.agentProfiles.filter(p => p.key !== key);
    return res.json({ ok: true, via: "agent" });
  }
  if (!req.user.admin) return res.status(403).json({ error: "Connect your desktop agent to manage its saved clients." });
  try { res.json({ ok: deleteProfile(key) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// --- History API (per user) ---
app.get("/api/history", (req, res) => {
  // Preferred source: the durable store. It survives the results_*.json files
  // being cleaned up, which the old implementation did not.
  if (db.available()) {
    try {
      const runs = db.history(dataOwner(req.user), 20).map(r => ({
        file: r.run_id || String(r.id),
        when: new Date(r.started_at).toLocaleString(),
        ts: r.started_at,
        client: r.client || "?",
        total: r.total,
        submitted: r.submitted,
        stuck: r.stuck,
        skipped: Math.max(0, r.total - r.submitted - r.stuck),
        companySite: r.company_site || 0,
        status: r.status,
      }));
      if (runs.length) return res.json({ runs, source: "db" });
      // Empty store: fall through to the legacy files so an existing install
      // still shows its history on the first run after this upgrade.
    } catch (e) { console.error("[db] history route: " + e.message); }
  }
  try {
    const mineRe = new RegExp("^results_" + req.user.user + "_(\\d+)\\.json$");
    const legacyRe = /^results_(\d+)\.json$/; // pre-multi-user files: admin only
    const files = fs.readdirSync(process.cwd()).filter(f => mineRe.test(f) || (req.user.admin && legacyRe.test(f)));
    const runs = files.map(f => {
      try {
        const rows = JSON.parse(fs.readFileSync(f, "utf-8"));
        const ts = Number((f.match(/_(\d+)\.json$/) || [])[1]);
        const count = st => rows.filter(r => r.status === st).length;
        return {
          file: f,
          when: new Date(ts).toLocaleString(),
          ts,
          client: rows[0]?.client || "?",
          total: rows.length - count("not_easy_apply"),
          submitted: count("submitted"),
          stuck: count("stuck_in_form") + count("incomplete"),
          skipped: rows.length - count("not_easy_apply") - count("submitted") - count("stuck_in_form") - count("incomplete"),
          companySite: count("not_easy_apply"),
        };
      } catch { return null; }
    }).filter(Boolean).sort((a,b) => b.ts - a.ts).slice(0, 20);
    res.json({ runs, source: "files" });
  } catch (e) { res.json({ runs: [], error: e.message }); }
});

// --- Saved clients (per user) -----------------------------------------------
// The Dashboard form for a client, kept so the same person can be run again
// next week without typing their address, licences and history a second time.
// profiles/ keeps the Chrome LOGIN; this keeps the answers.

// ---- Reports tab (home option 2: admin and CEO only) -------------------------
const NO_REPORT_PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Dashboard Report</title><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet"><link rel="stylesheet" href="/theme.css"></head>
<body style="font-family:'Inter',sans-serif;background:#0b1120;color:#e6eaf2;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="background:#121a2c;border:1px solid #233049;border-radius:12px;padding:32px;max-width:380px;text-align:center"><h1 style="font-size:20px;color:#fff;margin:0 0 10px">Admins and CEO only</h1>
<p style="color:#93a0b8;font-size:14px;line-height:1.5">The Dashboard Report is only available to admin and CEO accounts.</p><p><a href="/" style="color:#5b8cff">&#8592; Back to Home</a></p></div></body></html>`;
app.get("/api/report", (req, res) => {
  if (!canReport(req.user)) return res.status(403).json({ error: "The Dashboard Report is for admins and the CEO only." });
  if (!db.available()) return res.json({ available: false, rows: [], clients: [] });
  const r = db.reportData(dataOwner(req.user));
  res.json(r ? { available: true, ...r } : { available: false, rows: [], clients: [] });
});
app.get("/report", (req, res) => {
  if (!canReport(req.user)) return res.status(403).send(NO_REPORT_PAGE);
  res.sendFile(path.join(process.cwd(), "report.html"), { dotfiles: "allow" });
});

app.get("/api/clients", (req, res) => {
  if (!db.available()) return res.json({ clients: [], available: false });
  const owner = dataOwner(req.user);
  // Each client's sign-in code for the client page (/c), made on first view.
  res.json({ clients: db.listClients(owner).map(c => ({ ...c, code: db.accessCodeFor(owner, c.name) })), available: true });
});

// A new sign-in code for one client; the old one stops working at once.
app.post("/api/clients/:name/new-code", (req, res) => {
  if (!db.available()) return res.status(503).json({ error: "store unavailable" });
  const owner = dataOwner(req.user), name = String(req.params.name || "").trim();
  if (!db.getClient(owner, name)) return res.status(404).json({ error: "no saved client by that name" });
  res.json({ code: db.renewAccessCode(owner, name) });
});

app.get("/api/clients/:name", (req, res) => {
  if (!db.available()) return res.status(503).json({ error: "store unavailable" });
  const c = db.getClient(dataOwner(req.user), req.params.name);
  if (!c) return res.status(404).json({ error: "no saved details for that client" });
  res.json(c);
});

// One client's results - shown when the client is pulled up, so their score is
// there whether this is a new run or an old one, and survives a restart.
// What this client's uploaded resume says about their contact details, so the
// Dashboard can be checked against it.
app.get("/api/clients/:name/resume-check", async (req, res) => {
  const S = sess(req.user);
  const info = await resumeFor(S, dataOwner(req.user), String(req.params.name || ""));
  if (!info || !info.path) return res.json({ found: false });
  let links = [];
  try { links = extractPdfLinks(info.path); } catch {}
  res.json({ found: true, file: path.basename(info.originalName || info.path), contact: contactFromResume(info.text || "", links) });
});

app.get("/api/clients/:name/results", (req, res) => {
  if (!db.available()) return res.json({ available: false });
  const r = db.clientResults(dataOwner(req.user), req.params.name);
  res.json(r ? { available: true, ...r } : { available: true, byStatus: [], recent: [], runs: [] });
});

app.post("/api/clients", (req, res) => {
  if (!db.available()) return res.status(503).json({ error: "store unavailable" });
  const { name, fields } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: "Client name is required" });
  if (!fields || typeof fields !== "object") return res.status(400).json({ error: "Nothing to save" });
  const ok = db.saveClient(dataOwner(req.user), name, fields);
  res.json({ saved: ok, name: String(name).trim() });
});

app.post("/api/clients/delete", (req, res) => {
  if (!db.available()) return res.status(503).json({ error: "store unavailable" });
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: "Client name is required" });
  res.json({ deleted: db.deleteClient(dataOwner(req.user), name) });
});

// --- Applications store (per user) ------------------------------------------
// Every application the automation has ever attempted for this user, with the
// status, retry_count and last_error that make a later retry safe.

app.get("/api/applications", (req, res) => {
  if (!db.available()) return res.json({ applications: [], available: false });
  const { client, status } = req.query;
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  res.json({ applications: db.applications(dataOwner(req.user), { client, status, limit }), available: true });
});

// Failed applications still inside the retry budget - the queue a retry pass
// would read. Nothing here is retried automatically; that stays a deliberate act.
app.get("/api/retry-queue", (req, res) => {
  if (!db.available()) return res.json({ queue: [], available: false });
  const limit = Math.min(Number(req.query.limit) || 100, 1000);
  res.json({
    queue: db.retryQueue(dataOwner(req.user), { client: req.query.client, limit }),
    maxRetries: db.MAX_RETRIES,
    available: true
  });
});

// The step-level trail for one application: which step, which selector, what broke.
app.get("/api/applications/:id/events", (req, res) => {
  if (!db.available()) return res.json({ events: [], available: false });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad id" });
  // Scoped to the caller: never let one user read another's trail.
  const owned = db.applications(dataOwner(req.user), { limit: 1000 }).some(a => Number(a.id) === id);
  if (!owned) return res.status(404).json({ error: "not found" });
  res.json({ events: db.eventsFor(id), available: true });
});

// One-time migration of the legacy results_<user>_<ts>.json files into the store.
app.post("/api/applications/import-legacy", (req, res) => {
  if (!db.available()) return res.status(503).json({ error: "store unavailable" });
  res.json(db.importLegacyFiles(dataOwner(req.user)));
});

// --- Start automation ---
// --- Sex offender check (Offenders.io) ---
// Checks are stored under dataOwner(), so with SHARED_CLIENTS the whole team
// sees the same results. Only admins can clear or reject a client.
app.get("/api/background-checks", (req, res) => {
  try {
    const me = dataOwner(req.user);
    res.json({ enabled: bgcEnabled(), testMode: bgcTestMode(), admin: !!req.user.admin, me,
               checks: listChecks(me, { all: !!req.user.admin }) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/background-check", async (req, res) => {
  if (!bgcEnabled()) return res.status(400).json({ error: "Sex offender check is off: set OFFENDERS_IO_API_KEY on the server." });
  const S = sess(req.user);
  const { name, dateOfBirth } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: "Enter the client's name first." });
  if (S.bgcChecking) return res.status(400).json({ error: "A check is already running - wait a moment." });
  S.bgcChecking = true;
  try {
    const chk = await runCheck({ user: dataOwner(req.user), clientKey: clientKey(name), name, dob: dateOfBirth, force: true });
    res.json({ check: chk, allowed: allowsApply(chk), message: allowsApply(chk) ? null : blockMessage(chk) });
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { S.bgcChecking = false; }
});

app.post("/api/background-check/decide", (req, res) => {
  if (!req.user.admin) return res.status(403).json({ error: "Only an admin can clear or reject a client." });
  const { user, clientKey: ck, decision, note } = req.body || {};
  if (!user || !ck || !decision) return res.status(400).json({ error: "Missing user, clientKey or decision" });
  try { res.json({ ok: true, check: decideCheck({ user, clientKey: ck, decision, by: req.user.user, note }) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/start", async (req, res) => {
  const S = sess(req.user);
  if (S.isRunning) return res.status(400).json({ error: "Already running! Wait for current job to finish." });
  const { name, role, searchQuery, location, maxJobs, sources, speed, profile, fields } = req.body;
  // "Sign in to Indeed": only opens the client's Chrome on Indeed. Nothing is
  // saved (the form may be half filled in) and no role is needed.
  const signInOnly = !!req.body.signInOnly;

  // Remember this client's answers automatically. Saving only when someone
  // remembers to press a button is how the details get lost; starting a run is
  // proof the form was filled in properly.
  if (!signInOnly && name && fields && typeof fields === "object") {
    try { db.saveClient(dataOwner(req.user), name, fields); } catch {}
  }
  if (!name || (!role && !signInOnly)) return res.status(400).json({ error: signInOnly ? "Type the Client Name first." : "Missing required fields" });
  // Form answers use Claude when ANTHROPIC_API_KEY is set; OpenAI is only the
  // fallback, so either key is enough to start a run.
  const ak = process.env.OPENAI_API_KEY || "";
  if (!process.env.ANTHROPIC_API_KEY && (!ak || ak.includes("yourkey")))
    return res.status(400).json({ error: "Set ANTHROPIC_API_KEY (or OPENAI_API_KEY) on the server." });

  const key = clientKey(name);
  const resumeInfo = await resumeFor(S, dataOwner(req.user), name);

  // Sex offender registry check (backgroundcheck.js). Only active when
  // OFFENDERS_IO_API_KEY is set; blocks applying unless the client is clear.
  // "Sign in to Indeed" applies to nothing, so it is not checked.
  if (bgcEnabled() && !signInOnly) {
    if (S.bgcChecking) return res.status(400).json({ error: "Sex offender check already running - wait a moment." });
    S.bgcChecking = true;
    let chk;
    try { chk = await runCheck({ user: dataOwner(req.user), clientKey: key, name, dob: (profile || {}).dateOfBirth }); }
    finally { S.bgcChecking = false; }
    if (S.isRunning) return res.status(400).json({ error: "Already running! Wait for current job to finish." });
    if (!allowsApply(chk)) return res.status(403).json({ error: blockMessage(chk), backgroundCheck: chk });
    S.logs.push("Sex offender check: " + chk.status + (chk.testMode ? " (TEST key - synthetic data)" : "") + ".");
  }

  const client = {
    name, role,
    searchQuery: searchQuery || role,
    location,
    resumeText: resumeInfo.text,
    resumePath: resumeInfo.path,
    profile: profile || {}
  };

  // --- Desktop run: hand the job to THIS USER's agent ---
  const runOn = req.body.runOn === "desktop" ? "desktop" : "cloud";
  if (runOn === "desktop") {
    if (!S.agent) return res.status(400).json({ error: "No desktop agent connected for your account." });
    if (!resumeInfo.path) return res.status(400).json({ error: "Upload a resume for this client first." });
    let resumeB64 = null, resumeName = null;
    try {
      resumeB64 = fs.readFileSync(resumeInfo.path).toString("base64");
      resumeName = path.basename(resumeInfo.originalName || resumeInfo.path);
    } catch (e) {
      return res.status(400).json({ error: "Could not read the uploaded resume: " + e.message });
    }
    resetRunState(S, name);
    S.desktopRun = true;
    S.logs.push("=== Run dispatched to desktop agent (" + (S.agent.name || "agent") + ") ===");
    try {
      S.agent.ws.send(JSON.stringify({
        type: "start",
        runId: S.runId,
        client,
        // skipUrls: postings this client already finished, hit a dead end on,
        // or exhausted its retries against. Without it a second run re-applies
        // to everything the first run already did.
        cfg: { apiKey: ak, maxJobs: maxJobs || 50, sources: sources || ["indeed"], speed: speed || "normal", signInOnly,
               skipUrls: db.appliedUrls(dataOwner(req.user), name) },
        resumeB64, resumeName
      }));
    } catch (e) {
      finishRun(S, null);
      return res.status(500).json({ error: "Failed to reach the agent: " + e.message });
    }
    return res.json({ status: "started", runOn: "desktop", runId: S.runId });
  }

  // --- Cloud run: queued onto the worker pool -------------------------------
  // Previously this ran runAutomation() in-process, so a second customer was
  // rejected outright. Now the job is queued and handed to the first idle
  // worker; if every worker is busy it WAITS instead of being refused.
  resetRunState(S, name);
  S.cloudRun = true;

  const job = {
    runId: S.runId,
    user: req.user.user,
    name,
    client,
    cfg: {
      apiKey: ak,
      maxJobs: maxJobs || 50,
      sources: sources || ["indeed"],
      speed: speed || "normal",
      signInOnly,
      // See the desktop path above: this is what stops a second run
      // re-applying to postings this client has already been through.
      skipUrls: db.appliedUrls(dataOwner(req.user), name)
    },
    queuedAt: Date.now()
  };
  runIndex.set(job.runId, { user: job.user, workerId: null, state: "queued", name, queuedAt: job.queuedAt, startedAt: null, endedAt: null });
  jobQueue.push(job);

  const idleNow = workers.some(w => w.state === "idle");
  const position = idleNow ? 0 : jobQueue.length;
  if (!idleNow) S.logs.push("All " + WORKER_COUNT + " workers busy - queued at position " + position + ".");
  res.json({ status: "started", runOn: "cloud", runId: S.runId, queuePosition: position, workers: WORKER_COUNT });

  dispatchQueue();
});

app.post("/api/continue-automation", (req, res) => {
  const S = sess(req.user);
  if (!S.isRunning || !S.setupPending) return res.status(400).json({ error: "No setup confirmation is pending." });
  S.setupContinueRequested = true;
  S.logs.push("Continue Automation clicked.");
  syncWorkerControl(S);
  res.json({ status: "continuing" });
});

// --- Stop automation (own run only) ---
app.post("/api/stop", (req, res) => {
  const S = sess(req.user);
  S.stopRequested = true;
  S.logs.push("! Stop requested — finishing current application...");
  if (S.desktopRun && S.agent) { try { S.agent.ws.send(JSON.stringify({ type: "stop" })); } catch {} }
  // Drop it from the queue if it has not started yet.
  const qi = jobQueue.findIndex(j => j.user === S.user);
  if (qi >= 0) {
    const [j] = jobQueue.splice(qi, 1);
    const r = runIndex.get(j.runId); if (r) { r.state = "cancelled"; r.endedAt = Date.now(); }
    S.logs.push("Removed from the queue before it started.");
    finishRun(S, null);
  }
  syncWorkerControl(S);
  res.json({ status: "stopping" });
});

// --- Manual control: pause / resume (own run only) ---
app.post("/api/pause", (req, res) => {
  const S = sess(req.user);
  if (!S.isRunning) return res.status(400).json({ error: "Not running" });
  S.pauseRequested = true;
  S.logs.push("|| Pause requested - AI will pause at the next safe point...");
  if (S.desktopRun && S.agent) { try { S.agent.ws.send(JSON.stringify({ type: "pause" })); } catch {} }
  syncWorkerControl(S);
  res.json({ status: "pausing" });
});

app.post("/api/resume", (req, res) => {
  const S = sess(req.user);
  if (!S.isRunning) return res.status(400).json({ error: "Not running" });
  S.pauseRequested = false;
  S.logs.push("> Resume requested.");
  if (S.desktopRun && S.agent) { try { S.agent.ws.send(JSON.stringify({ type: "resume" })); } catch {} }
  syncWorkerControl(S);
  res.json({ status: "resuming" });
});

// --- Status (own session only) ---
app.get("/api/status", (req, res) => {
  const S = sess(req.user);
  const out = {
    running: S.isRunning,
    currentClient: S.currentClient,
    setupPending: S.setupPending,
    setupClient: S.setupClient,
    logs: S.logs,
    mode: S.mode,
    browserStatus: S.browserStatus,
    viewerConnected: S.desktopRun ? S.watchers.size > 0 : vncViewerCount > 0,
    workerId: S.workerId != null ? S.workerId : null,
    pool: queueView(),
    viewerAvailable: VIEWER_AVAILABLE,
    progress: S.jobProgress,
    submitted: S.submittedCount,
    stuck: S.stuckCount,
    skipped: S.skippedCount,
    external: S.externalCount || 0,
    recentSubmitted: S.recentSubmitted,
    runtimeSec: S.runStartedAt ? Math.floor(((S.runEndedAt || Date.now()) - S.runStartedAt) / 1000) : null,
    metrics: (S.desktopRun && S.agentMetrics) ? S.agentMetrics : sampleMetrics(),
    agent: {
      connected: !!S.agent,
      name: S.agent ? S.agent.name : null,
      version: S.agent ? S.agent.version : null,
      platform: S.agent ? S.agent.platform : null,
      chromeVersion: S.agent ? S.agent.chromeVersion : null,
      lastSeen: S.agent ? S.agent.lastSeen : S.agentLastSeen
    },
    serverVersion: SERVER_VERSION,
    agentUpdateAvailable: !!(S.agent && S.agent.version && S.agent.version !== SERVER_VERSION),
    timeline: S.timeline,
    runLocation: S.isRunning ? (S.desktopRun ? "desktop" : "cloud") : null,
    runId: S.runId,
    user: { name: req.user.user, admin: !!req.user.admin, canReport: canReport(req.user) },
    results: S.isRunning ? null : S.lastResults || null
  };
  // Admins additionally see who's connected and running (management view)
  if (req.user.admin) {
    out.overview = [];
    for (const [uname, us] of sessions) {
      out.overview.push({
        user: uname,
        agentConnected: !!us.agent,
        agentName: us.agent ? us.agent.name : null,
        running: us.isRunning,
        runLocation: us.isRunning ? (us.desktopRun ? "desktop" : "cloud") : null,
        client: us.currentClient || null
      });
    }
    for (const u of USERS) if (!sessions.has(u.user)) out.overview.push({ user: u.user, agentConnected: false, running: false });
  }
  res.json(out);
});

// --- Admin: stop any user's run ---
app.post("/api/admin/stop", (req, res) => {
  if (!req.user.admin) return res.status(403).json({ error: "Admins only" });
  const target = userByName((req.body || {}).user);
  if (!target) return res.status(400).json({ error: "Unknown user" });
  const S = sess(target);
  if (!S.isRunning) return res.status(400).json({ error: "That user is not running" });
  S.stopRequested = true;
  S.logs.push("! Stop requested by admin (" + req.user.user + ")...");
  if (S.desktopRun && S.agent) { try { S.agent.ws.send(JSON.stringify({ type: "stop" })); } catch {} }
  res.json({ status: "stopping", user: target.user });
});

// --- Health ---
app.get("/api/health", (req, res) => {
  const agentsView = [];
  for (const u of USERS) {
    if (!req.user.admin && u.user !== req.user.user) continue;
    const us = sessions.get(u.user);
    agentsView.push({
      user: u.user,
      connected: !!(us && us.agent),
      state: us && us.agent ? "connected" : (us && us.agentLastSeen ? "offline" : "never-connected"),
      lastSeen: us ? (us.agent ? us.agent.lastSeen : us.agentLastSeen) : null,
      version: us && us.agent ? us.agent.version : null,
      platform: us && us.agent ? us.agent.platform : null,
      chromeVersion: us && us.agent ? us.agent.chromeVersion : null,
      running: !!(us && us.isRunning),
      watchers: us ? us.watchers.size : 0
    });
  }
  let activeRuns = 0, connectedAgents = 0;
  for (const [, us] of sessions) { if (us.isRunning) activeRuns++; if (us.agent) connectedAgents++; }
  res.json({
    ok: true,
    time: Date.now(),
    server: {
      version: SERVER_VERSION,
      node: process.version,
      playwright: PLAYWRIGHT_VERSION,
      uptimeSec: Math.floor((Date.now() - SERVER_STARTED) / 1000),
      // Which commit is actually running. Render injects these at build time.
      // Without them "does production match GitHub?" cannot be answered without
      // reading deploy logs - package.json's version is the same string across
      // every deploy, so it tells you nothing about what shipped.
      commit: process.env.RENDER_GIT_COMMIT || null,
      commitShort: (process.env.RENDER_GIT_COMMIT || "").slice(0, 7) || null,
      branch: process.env.RENDER_GIT_BRANCH || null,
      metrics: sampleMetrics()
    },
    connectedAgents,
    activeRuns,
    cloudBusy: cloudRunUser,
    users: USERS.length,
    viewerAvailable: VIEWER_AVAILABLE,
    // Whether Chrome profiles (and therefore Indeed logins) are on a persistent
    // disk. Exposed so the mount can be confirmed without reading deploy logs.
    profileStorage: profileStorageInfo(),
    store: db.status(),
    pool: queueView(),
    agents: agentsView
  });
});

// --- Reliability housekeeping ---
// Heartbeat sweep: terminate sockets that stopped answering pings so dead
// watchers/agents never accumulate.
const liveSockets = new Set();
function trackSocket(ws) {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  liveSockets.add(ws);
  ws.on("close", () => liveSockets.delete(ws));
}
setInterval(() => {
  for (const ws of liveSockets) {
    if (ws.readyState !== ws.OPEN) { liveSockets.delete(ws); continue; }
    if (ws.isAlive === false) { try { ws.terminate(); } catch {} liveSockets.delete(ws); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 45000);

// Hourly cleanup: cap history files, drop stale frames, remove multer temp
// files that never got renamed (crash between upload and rename).
setInterval(() => {
  try {
    const files = fs.readdirSync(process.cwd())
      .filter(f => /^results_.*\.json$/.test(f))
      .map(f => ({ f, ts: Number((f.match(/_(\d+)\.json$/) || [])[1] || 0) }))
      .sort((a, b) => b.ts - a.ts);
    for (const { f } of files.slice(300)) { try { fs.unlinkSync(f); } catch {} }
  } catch {}
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const f of fs.readdirSync("uploads")) {
      if (path.extname(f)) continue; // real uploads have extensions; multer temps don't
      const p = path.join("uploads", f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
    }
  } catch {}
  for (const [, us] of sessions) {
    if (!us.agent && us.watchers.size === 0) us.lastFrame = null; // release frame buffers
  }
}, 3600 * 1000);

// Unknown API paths and thrown route errors must come back as JSON, never
// Express's default HTML pages, so the dashboard can always parse responses.
mountIwp(app, { upload, dataOwner, canReport, sess, clientKey, db });

app.use("/api", (req, res) => res.status(404).json({ error: "Not found: " + req.path }));
app.use((err, req, res, next) => {
  console.error("Express error:", err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || "Server error" });
});

if (!fs.existsSync("uploads")) fs.mkdirSync("uploads");

// Chrome profiles hold each client's Indeed session. automation.js keeps them
// at <cwd>/profiles, so on Render a persistent disk mounted at /app/profiles
// makes logins survive restarts and deploys. Without that mount the container
// filesystem is ephemeral and every deploy silently forces a fresh sign-in, so
// report at boot which of the two is actually in effect.
function profileStorageInfo() {
  const dir = path.join(process.cwd(), "profiles");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  let mounted = false, device = null;
  try {
    // A disk shows up as its own mount point in /proc/mounts (Linux only).
    const line = fs.readFileSync("/proc/mounts", "utf8").split("\n")
      .find(l => (l.split(" ")[1] || "") === dir);
    if (line) { mounted = true; device = line.split(" ")[0]; }
  } catch {}
  let profiles = [], writable = false;
  try { profiles = fs.readdirSync(dir).filter(n => !n.startsWith(".")); } catch {}
  try { const p = path.join(dir, ".writetest"); fs.writeFileSync(p, "ok"); fs.unlinkSync(p); writable = true; } catch {}
  return { path: dir, persistentDisk: mounted, device, writable, profileCount: profiles.length, profiles: profiles.slice(0, 25) };
}

function profileStorageReport() {
  const i = profileStorageInfo();
  console.log("  Profiles: " + i.path);
  console.log("  Persistent Disk: " + (i.persistentDisk ? "YES" : "NO") +
              " | Writable: " + (i.writable ? "YES" : "NO") +
              " | Existing profiles: " + i.profileCount);
  if (!i.persistentDisk && process.env.RENDER) {
    console.log("  WARNING : no disk mounted at " + i.path + " - Indeed logins will be lost on every deploy/restart.");
  }
}

const server = app.listen(PORT, () => {
  console.log("");
  console.log("  Stone AI Job Automation");
  console.log("  Port: " + PORT);
  console.log("  Open: http://localhost:" + PORT);
  profileStorageReport();
  // Bring the worker pool up. Each worker owns one Chrome on its own X display,
  // so customers never share a browser, a profile or a viewer.
  for (let i = 0; i < WORKER_COUNT; i++) {
    try { startWorker(i); } catch (e) { console.error("worker " + i + " failed to start:", e.message); }
  }
  console.log("  Workers : " + WORKER_COUNT + " (displays :" + DISPLAY_BASE + "-:" + (DISPLAY_BASE + WORKER_COUNT - 1) +
              ", vnc " + VNC_PORT + "-" + (VNC_PORT + WORKER_COUNT - 1) + ")");
  console.log("");
});

// --- Live browser viewer: WebSocket <-> VNC bridge ---
// noVNC in the dashboard connects to wss://<host>/ws/vnc; we bridge that to
// x11vnc on 127.0.0.1:5900 (Render routes only one HTTP port, so the VNC
// stream must ride the same server). Express never sees upgrades — handle
// them on the raw http.Server.
// VNC frames are already Tight/zlib-compressed; WS deflate would only add
// CPU and latency per frame.
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on("upgrade", (req, socket, head) => {
  let pathname = "";
  try { pathname = new URL(req.url, "http://localhost").pathname; } catch {}

  // --- Desktop agent connection (per-user token, outbound from laptop) ---
  if (pathname === "/ws/agent") {
    const owner = userByAgentToken(String(req.headers["x-agent-token"] || ""));
    if (!owner) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    wss.handleUpgrade(req, socket, head, (ws) => {
      trackSocket(ws);
      const S = sess(owner);
      if (S.agent) { try { S.agent.ws.close(); } catch {} } // replace stale connection
      S.agent = { ws, name: owner.user, version: null, platform: null, chromeVersion: null, connectedAt: Date.now(), lastSeen: Date.now() };
      S.agentLastSeen = Date.now();
      console.log("[agent] connected: " + owner.user);
      try { ws.send(JSON.stringify({ type: "welcome", serverVersion: SERVER_VERSION })); } catch {}
      ws.isAlive = true;
      ws.on("pong", () => { ws.isAlive = true; if (S.agent && S.agent.ws === ws) { S.agent.lastSeen = Date.now(); S.agentLastSeen = Date.now(); } });
      ws.on("message", (data, isBinary) => {
        if (S.agent && S.agent.ws === ws) { S.agent.lastSeen = Date.now(); S.agentLastSeen = Date.now(); }
        if (isBinary) { // JPEG screencast frame -> relay to THIS USER's watchers
          S.lastFrame = data;
          for (const w of S.watchers) { if (w.readyState === w.OPEN) { try { w.send(data); } catch {} } }
          return;
        }
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === "hello") {
          if (msg.name) S.agent.name = String(msg.name).slice(0, 40);
          S.agent.version = String(msg.version || "").slice(0, 20) || null;
          S.agent.platform = String(msg.platform || "").slice(0, 20) || null;
          S.agent.chromeVersion = String(msg.chromeVersion || "").slice(0, 40) || null;
          // Run re-adoption: the agent kept a run alive through a server
          // restart/deploy - never silently abandon it.
          if (msg.running && msg.running.runId && !S.isRunning) {
            S.isRunning = true;
            S.desktopRun = true;
            S.runId = String(msg.running.runId).slice(0, 60);
            S.currentClient = String(msg.running.client || "").slice(0, 80);
            S.runStartedAt = Number(msg.running.startedAt) || Date.now();
            S.runEndedAt = null;
            S.logs.push("> Server re-attached to the run still in progress on the agent (" + S.runId + ").");
            S.timeline.push({ t: Date.now(), event: "Run re-adopted after server restart" });
          }
          if (S.watchers.size > 0) { try { ws.send(JSON.stringify({ type: "screencast", on: true })); } catch {} }
        } else if (msg.type === "log") {
          if (S.desktopRun && typeof msg.m === "string") ingestLog(S, msg.m);
        } else if (msg.type === "state") {
          if (S.desktopRun) {
            if (msg.mode) S.mode = msg.mode;
            if (msg.browserStatus) S.browserStatus = msg.browserStatus;
          }
        } else if (msg.type === "metrics") {
          S.agentMetrics = msg.metrics || null;
          if (msg.metrics && msg.metrics.chromeVersion && S.agent) S.agent.chromeVersion = msg.metrics.chromeVersion;
        } else if (msg.type === "profiles") {
          S.agentProfiles = Array.isArray(msg.profiles) ? msg.profiles.slice(0, 100) : null;
        } else if (msg.type === "error") {
          // Full diagnostics from the agent: user/run/client/stack, timestamped.
          const line = "[DIAGNOSTIC] run=" + (msg.runId || "?") + " client=" + (msg.client || "?") + " :: " + (msg.message || "?") + (msg.stack ? " :: " + msg.stack : "");
          console.error("[agent:" + owner.user + "] " + line);
          if (S.desktopRun) { S.logs.push(line); S.timeline.push({ t: Date.now(), event: "Error: " + (msg.message || "?") }); }
        } else if (msg.type === "result_one") {
          // Same crash-safe streaming as the worker path, for desktop runs.
          const appId = db.recordResult(dataOwner(S.user), S.runDbId, msg.result || {});
          if (appId && msg.result && msg.result.error) {
            db.recordEvent(appId, {
              level: "error",
              step: msg.result.lastStep,
              selector: msg.result.lastSelector,
              message: msg.result.error
            });
          }
        } else if (msg.type === "result") {
          if (S.desktopRun) {
            finishRun(S, Array.isArray(msg.results) ? msg.results : []);
          } else if (Array.isArray(msg.results) && msg.results.length) {
            // Late results from a run the server already gave up on
            // (restart/grace expiry) - still record them, never lose data.
            try { fs.writeFileSync("results_" + S.user + "_" + Date.now() + ".json", JSON.stringify(msg.results, null, 2)); } catch {}
            S.lastResults = msg.results;
            S.logs.push("> Late results received from the agent (" + msg.results.length + " jobs) - saved to history.");
          }
        }
      });
      const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); else clearInterval(ping); }, 30000);
      if (S.agentGraceTimer) { clearTimeout(S.agentGraceTimer); S.agentGraceTimer = null; }
      ws.on("close", () => {
        clearInterval(ping);
        if (S.agent && S.agent.ws === ws) { S.agent = null; S.agentMetrics = null; console.log("[agent] disconnected: " + owner.user); }
        if (S.desktopRun) {
          // Never abandon silently: the run continues on the laptop and the
          // agent reconnects with backoff - give it a grace window first.
          S.logs.push("! Agent connection lost - run continues on the laptop; waiting up to 3 min for reconnect...");
          S.timeline.push({ t: Date.now(), event: "Agent connection lost (grace window)" });
          if (S.agentGraceTimer) clearTimeout(S.agentGraceTimer);
          S.agentGraceTimer = setTimeout(() => {
            S.agentGraceTimer = null;
            if (S.desktopRun && !S.agent) {
              S.logs.push("Fatal error: agent did not reconnect within 3 min - marking the run as ended here. It may still finish on the laptop; its results will appear when the agent returns.");
              finishRun(S, null);
            }
          }, 3 * 60 * 1000);
        }
      });
      ws.on("error", () => {});
    });
    return;
  }

  // --- Watch-only live view: each user sees only THEIR agent's frames ---
  if (pathname === "/ws/watch") {
    const u = isAuthed(req);
    if (!u) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      trackSocket(ws);
      const S = sess(u);
      S.watchers.add(ws);
      if (S.lastFrame) { try { ws.send(S.lastFrame); } catch {} }
      if (S.watchers.size === 1 && S.agent) { try { S.agent.ws.send(JSON.stringify({ type: "screencast", on: true })); } catch {} }
      const drop = () => {
        S.watchers.delete(ws);
        if (S.watchers.size === 0 && S.agent) { try { S.agent.ws.send(JSON.stringify({ type: "screencast", on: false })); } catch {} }
      };
      ws.on("close", drop);
      ws.on("error", drop);
    });
    return;
  }

  if (pathname !== "/ws/vnc") { socket.destroy(); return; }
  // Each worker owns its own X display and x11vnc port, so a viewer is bound
  // to exactly one worker and can never show another customer's browser.
  // Pick the worker by ?run=<runId>, else the caller's own active run.
  const vu = isAuthed(req);
  // A client on the sign-in page: their OWN run's screen only, and only until
  // they are signed in to Indeed.
  if (!vu) {
    const tok = portalToken(req);
    const pw = tok && !tok.signedIn ? workers.find(w => w.runId === tok.runId) : null;
    if (!pw) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    wss.handleUpgrade(req, socket, head, (ws) => {
      trackSocket(ws);
      tok.sockets.add(ws);
      const tcp = net.connect(pw.vncPort, "127.0.0.1");
      tcp.setNoDelay(true);
      const teardown = () => { tok.sockets.delete(ws); tcp.destroy(); try { ws.close(); } catch {} };
      tcp.on("data", (d) => { if (ws.readyState === ws.OPEN) ws.send(d); });
      tcp.on("close", teardown); tcp.on("error", teardown);
      ws.on("message", (m) => { if (!tcp.destroyed) tcp.write(m); });
      ws.on("close", teardown); ws.on("error", teardown);
      const ping = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); else clearInterval(ping); }, 30000);
      ws.on("close", () => clearInterval(ping));
    });
    return;
  }
  let wantRun = null;
  try { wantRun = new URL(req.url, "http://x").searchParams.get("run"); } catch {}
  let target = wantRun ? workers.find(w => w.runId === wantRun)
                       : workers.find(w => w.user === vu.user && w.runId);
  if (target && !vu.admin && target.user !== vu.user) target = null;  // not your run
  if (!target && !vu.admin) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const vncPort = target ? target.vncPort : VNC_PORT;
  socket.setNoDelay(true); // flush key/mouse events immediately (no Nagle)
  wss.handleUpgrade(req, socket, head, (ws) => {
    trackSocket(ws);
    const tcp = net.connect(vncPort, "127.0.0.1");
    tcp.setNoDelay(true);
    let counted = false;
    const teardown = () => {
      if (counted) { counted = false; vncViewerCount = Math.max(0, vncViewerCount - 1); }
      tcp.destroy();
      try { ws.close(); } catch {}
    };
    tcp.on("connect", () => { counted = true; vncViewerCount++; });
    tcp.on("data", (d) => { if (ws.readyState === ws.OPEN) ws.send(d); });
    tcp.on("close", teardown);
    tcp.on("error", teardown);
    ws.on("message", (m) => { if (!tcp.destroyed) tcp.write(m); });
    ws.on("close", teardown);
    ws.on("error", teardown);
    // Render's proxy drops idle connections; keep the stream alive while
    // the screen is static (e.g. user reading a CAPTCHA).
    const ping = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping(); else clearInterval(ping);
    }, 30000);
    ws.on("close", () => clearInterval(ping));
  });
});