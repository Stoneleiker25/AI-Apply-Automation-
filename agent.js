// Desktop agent: runs the existing automation engine on THIS computer,
// against a local Chrome window with a local profile, coordinated by the
// Render dashboard over one outbound WebSocket.
//
// Privacy: only logs, run state, metrics, screencast frames (while a
// teammate watches) and the results JSON cross the wire. Cookies, passwords
// and the Chrome profile never leave this machine. Screenshot timelines are
// stored LOCALLY under screenshots/<runId>/ and are never uploaded.
//
// Config (.env or environment):
//   RENDER_URL  = https://your-app.onrender.com   (or http://localhost:3000)
//   AGENT_TOKEN = your personal agent token (matches your USERS entry)
//   AGENT_NAME  = display name shown in the dashboard (optional)
import fs from "fs";
import path from "path";
import os from "os";
import { config } from "dotenv";
import WebSocket from "ws";
import { runAutomation, listProfiles, deleteProfile } from "./automation.js";

config();

const RENDER_URL = (process.env.RENDER_URL || "http://localhost:3000").replace(/\/+$/, "");
const TOKEN = process.env.AGENT_TOKEN || "";
const NAME = process.env.AGENT_NAME || os.userInfo().username || "agent";
const WS_URL = RENDER_URL.replace(/^http/, "ws") + "/ws/agent";
let VERSION = "dev";
try { VERSION = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "dev"; } catch {}

if (!TOKEN) {
  console.error("AGENT_TOKEN is not set. Add it to .env (your personal token from the server's USERS entry).");
  process.exit(1);
}

let ws = null;
let running = false;
let pauseRequested = false;
let stopRequested = false;
let screencastOn = false;
let cdp = null;
let page = null;
let chromeVersion = null;
let currentRun = null; // { runId, client, startedAt } — lets the server re-adopt after ITS restart

// ---- transport: exponential backoff + offline log buffering ----
const BACKOFF_MIN = 5000, BACKOFF_MAX = 80000;
let backoff = BACKOFF_MIN;
const logBuffer = []; // logs produced while disconnected; flushed on reconnect
function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); return; } catch {}
  }
  if (obj.type === "log") {
    logBuffer.push(obj);
    if (logBuffer.length > 500) logBuffer.shift(); // bounded: no leak on long outages
  }
}
function sendFrame(buf) {
  if (screencastOn && ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(buf); } catch {}
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Saved clients ON THIS MACHINE (profiles/ next to the agent) — names only,
// never the profile contents.
function sendProfiles() {
  try { send({ type: "profiles", profiles: listProfiles() }); } catch {}
}

// ---- screenshot timeline (LOCAL disk only) ----
// Captures the page at key run events, named <ts>-<event>.jpg under
// screenshots/<runId>/. Throttled so bursts don't hammer the browser.
const SHOT_MARKERS = [
  [/\+ Apply$/, "apply-clicked"],
  [/Resume Attached/, "resume-uploaded"],
  [/-> (Continue|Next|Save and continue)/, "questions"],
  [/-> (Review|Continue to review|Preview)/, "review"],
  [/\+\+\+ SUBMITTED \+\+\+/, "submitted"],
  [/save\/close recovery/, "save-close"],
  [/Application saved for manual completion/, "draft-saved"],
  [/PAUSED - you have control/, "paused"],
  [/Please sign in to Indeed/, "login-required"],
  [/^Fatal error|^  x |relaunching browser/, "error"]
];
let lastShotAt = 0;
function shotOnLog(m) {
  if (!page || !currentRun) return;
  for (const [re, tag] of SHOT_MARKERS) {
    if (!re.test(m)) continue;
    const now = Date.now();
    if (tag !== "error" && now - lastShotAt < 2500) return; // throttle non-errors
    lastShotAt = now;
    const dir = path.join(process.cwd(), "screenshots", currentRun.runId);
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const file = path.join(dir, new Date(now).toISOString().replace(/[:.]/g, "-") + "-" + tag + ".jpg");
    page.screenshot({ path: file, type: "jpeg", quality: 60 }).catch(() => {});
    return;
  }
}

// Housekeeping: screenshots older than 7 days are deleted at startup and daily.
function cleanupScreenshots() {
  try {
    const base = path.join(process.cwd(), "screenshots");
    if (!fs.existsSync(base)) return;
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    for (const entry of fs.readdirSync(base)) {
      const p = path.join(base, entry);
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}
cleanupScreenshots();
setInterval(cleanupScreenshots, 24 * 3600 * 1000);

// ---- metrics: node process CPU + system memory + uptime + Chrome version ----
let _lastCpu = process.cpuUsage(), _lastCpuTime = Date.now();
function metrics() {
  const now = Date.now();
  const cu = process.cpuUsage();
  const dUs = (cu.user + cu.system) - (_lastCpu.user + _lastCpu.system);
  const dMs = now - _lastCpuTime;
  _lastCpu = cu; _lastCpuTime = now;
  const cpuPct = dMs > 0 ? Math.round((dUs / (dMs * 1000)) * 1000) / 10 : null;
  return {
    mem: { rss: process.memoryUsage().rss, containerUsed: os.totalmem() - os.freemem(), containerLimit: os.totalmem() },
    cpuPct,
    uptimeSec: Math.floor(process.uptime()),
    chromeVersion
  };
}
setInterval(() => { if (ws && ws.readyState === WebSocket.OPEN) send({ type: "metrics", metrics: metrics() }); }, 5000);

// ---- screencast via the engine's onPage hook (watch-only live view) ----
async function attachScreencast(pg) {
  page = pg;
  try { chromeVersion = pg.context().browser() ? pg.context().browser().version() : null; } catch {}
  try {
    cdp = await pg.context().newCDPSession(pg);
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 900, everyNthFrame: 2 });
    cdp.on("Page.screencastFrame", (ev) => {
      try {
        sendFrame(Buffer.from(ev.data, "base64"));
        cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
      } catch {}
    });
    console.log("[agent] screencast attached (Chrome " + (chromeVersion || "?") + ")");
  } catch (e) {
    send({ type: "log", m: "! Live view unavailable on this run: " + e.message });
  }
}

// ---- run execution: same cfg/control plumbing the server uses in cloud mode ----
async function doRun(msg) {
  running = true;
  pauseRequested = false;
  stopRequested = false;
  currentRun = { runId: msg.runId || ("run-" + Date.now().toString(36)), client: msg.client && msg.client.name, startedAt: Date.now() };
  const { client, cfg, resumeB64, resumeName } = msg;
  try {
    if (resumeB64 && resumeName) {
      const dir = path.join(process.cwd(), "uploads");
      fs.mkdirSync(dir, { recursive: true });
      const p = path.join(dir, path.basename(resumeName));
      fs.writeFileSync(p, Buffer.from(resumeB64, "base64"));
      client.resumePath = p;
    }
    const control = {
      stopRequested: () => stopRequested,
      viewerConnected: () => screencastOn, // a teammate watching extends the login wait
      setMode: (m) => send({ type: "state", mode: m }),
      setBrowserStatus: (s) => send({ type: "state", browserStatus: s }),
      onPage: (pg) => attachScreencast(pg),
      pauseGate: async (log) => {
        if (!pauseRequested) return;
        send({ type: "state", mode: "paused" });
        log("|| PAUSED - you have control. Click Resume AI when done.");
        while (pauseRequested) {
          if (stopRequested) { send({ type: "state", mode: "auto" }); throw new Error("Stopped by user"); }
          await sleep(500);
        }
        send({ type: "state", mode: "auto" });
        log("> Resumed by user.");
      }
    };
    const onLog = (m) => {
      console.log(m);
      send({ type: "log", m });
      shotOnLog(m);
      if (stopRequested) throw new Error("Stopped by user");
    };
    const apiKey = cfg.apiKey || process.env.OPENAI_API_KEY;
    // Stream each finished application to the server as it completes, so a
    // desktop run that is interrupted keeps everything it already did.
    const onResult = async (r) => { send({ type: "result_one", runId: currentRun.runId, result: r }); };
    const results = await runAutomation(client, { ...cfg, apiKey, control, onResult }, onLog);
    send({ type: "result", runId: currentRun.runId, results: results || [] });
  } catch (e) {
    if (e && e.message === "Stopped by user") {
      send({ type: "log", m: "=== STOPPED ===" });
    } else {
      // full diagnostics: message + stack + run context + error screenshot
      send({ type: "log", m: "Fatal error: " + (e && e.message) });
      send({
        type: "error",
        runId: currentRun.runId,
        client: currentRun.client,
        message: String(e && e.message),
        stack: String((e && e.stack) || "").split("\n").slice(0, 8).join(" | "),
        at: Date.now()
      });
      if (page && currentRun) {
        const dir = path.join(process.cwd(), "screenshots", currentRun.runId);
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        await page.screenshot({ path: path.join(dir, Date.now() + "-fatal.jpg"), type: "jpeg", quality: 60 }).catch(() => {});
      }
    }
    send({ type: "result", runId: currentRun.runId, results: [] });
  } finally {
    running = false;
    cdp = null;
    page = null;
    currentRun = null;
    sendProfiles(); // the run may have created a new local profile
  }
}

// ---- connection loop (outbound only; exponential backoff, never restarts the app) ----
function connect() {
  console.log("[agent] connecting to " + WS_URL + " as '" + NAME + "'...");
  ws = new WebSocket(WS_URL, { headers: { "x-agent-token": TOKEN } });

  ws.on("open", () => {
    backoff = BACKOFF_MIN;
    console.log("[agent] connected");
    send({ type: "hello", name: NAME, version: VERSION, platform: process.platform, chromeVersion, running: currentRun });
    sendProfiles();
    if (running) send({ type: "log", m: "> Agent reconnected (run still in progress on this machine)." });
    while (logBuffer.length) { // flush logs produced while offline
      const entry = logBuffer.shift();
      try { ws.send(JSON.stringify(entry)); } catch { logBuffer.unshift(entry); break; }
    }
  });

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === "start") {
      if (running) { send({ type: "log", m: "! Agent is already running a job - start ignored." }); return; }
      doRun(msg);
    } else if (msg.type === "stop") {
      stopRequested = true;
    } else if (msg.type === "pause") {
      pauseRequested = true;
    } else if (msg.type === "resume") {
      pauseRequested = false;
    } else if (msg.type === "screencast") {
      screencastOn = !!msg.on;
      console.log("[agent] screencast " + (screencastOn ? "on" : "off"));
    } else if (msg.type === "deleteProfile") {
      try { deleteProfile(msg.key); console.log("[agent] deleted local profile: " + msg.key); } catch (e) { console.error(e.message); }
      sendProfiles();
    } else if (msg.type === "welcome") {
      if (msg.serverVersion && msg.serverVersion !== VERSION) {
        console.log("[agent] UPDATE AVAILABLE: server is v" + msg.serverVersion + ", this agent is v" + VERSION + ". Pull the latest code and restart AGENT.bat.");
        send({ type: "log", m: "! Agent version " + VERSION + " differs from server " + msg.serverVersion + " - consider updating the agent." });
      }
    }
  });

  ws.on("close", () => {
    const wait = Math.round(backoff * (0.8 + Math.random() * 0.4)); // jitter
    console.log("[agent] disconnected - retrying in " + Math.round(wait / 1000) + "s" + (running ? " (run continues locally; logs buffered)" : ""));
    ws = null;
    setTimeout(connect, wait);
    backoff = Math.min(backoff * 2, BACKOFF_MAX);
  });
  ws.on("error", (e) => { console.error("[agent] socket error:", e.message); });
}

console.log("");
console.log("  AI Job Automation - Desktop Agent v" + VERSION);
console.log("  Server: " + RENDER_URL);
console.log("  Name:   " + NAME);
console.log("  Chrome, profiles, cookies and passwords stay on THIS computer.");
console.log("");
connect();
