// Desktop agent: runs the existing automation engine on THIS computer,
// against a local Chrome window with a local profile, coordinated by the
// Render dashboard over one outbound WebSocket.
//
// Privacy: only logs, run state, metrics, screencast frames (while a
// teammate watches) and the results JSON cross the wire. Cookies, passwords
// and the Chrome profile never leave this machine.
//
// Config (.env or environment):
//   RENDER_URL  = https://your-app.onrender.com   (or http://localhost:3000)
//   AGENT_TOKEN = same value as the AGENT_TOKEN env var on the server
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
  console.error("AGENT_TOKEN is not set. Add it to .env (same value as on the server).");
  process.exit(1);
}

let ws = null;
let running = false;
let pauseRequested = false;
let stopRequested = false;
let screencastOn = false;
let cdp = null;

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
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

// ---- metrics (this machine's node process + total RAM as the "limit") ----
let _lastCpu = process.cpuUsage(), _lastCpuTime = Date.now();
function metrics() {
  const now = Date.now();
  const cu = process.cpuUsage();
  const dUs = (cu.user + cu.system) - (_lastCpu.user + _lastCpu.system);
  const dMs = now - _lastCpuTime;
  _lastCpu = cu; _lastCpuTime = now;
  const cpuPct = dMs > 0 ? Math.round((dUs / (dMs * 1000)) * 1000) / 10 : null;
  return { mem: { rss: process.memoryUsage().rss, containerUsed: null, containerLimit: os.totalmem() }, cpuPct };
}
setInterval(() => { if (ws && ws.readyState === WebSocket.OPEN) send({ type: "metrics", metrics: metrics() }); }, 5000);

// ---- screencast via the engine's onPage hook (watch-only live view) ----
async function attachScreencast(pg) {
  try {
    cdp = await pg.context().newCDPSession(pg);
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 900, everyNthFrame: 2 });
    cdp.on("Page.screencastFrame", (ev) => {
      try {
        sendFrame(Buffer.from(ev.data, "base64"));
        cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
      } catch {}
    });
    console.log("[agent] screencast attached");
  } catch (e) {
    send({ type: "log", m: "! Live view unavailable on this run: " + e.message });
  }
}

// ---- run execution: same cfg/control plumbing the server uses in cloud mode ----
async function doRun(msg) {
  running = true;
  pauseRequested = false;
  stopRequested = false;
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
      if (stopRequested) throw new Error("Stopped by user");
    };
    const apiKey = cfg.apiKey || process.env.OPENAI_API_KEY;
    const results = await runAutomation(client, { ...cfg, apiKey, control }, onLog);
    send({ type: "result", results: results || [] });
  } catch (e) {
    if (e && e.message === "Stopped by user") {
      send({ type: "log", m: "=== STOPPED ===" });
    } else {
      send({ type: "log", m: "Fatal error: " + (e && e.message) });
    }
    send({ type: "result", results: [] });
  } finally {
    running = false;
    cdp = null;
    sendProfiles(); // the run may have created a new local profile
  }
}

// ---- connection loop (outbound only; reconnects forever) ----
function connect() {
  console.log("[agent] connecting to " + WS_URL + " as '" + NAME + "'...");
  ws = new WebSocket(WS_URL, { headers: { "x-agent-token": TOKEN } });

  ws.on("open", () => {
    console.log("[agent] connected");
    send({ type: "hello", name: NAME, version: VERSION, platform: process.platform });
    sendProfiles();
    if (running) send({ type: "log", m: "> Agent reconnected (run still in progress on this machine)." });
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
    }
  });

  ws.on("close", () => {
    console.log("[agent] disconnected - retrying in 5s" + (running ? " (run continues locally)" : ""));
    ws = null;
    setTimeout(connect, 5000);
  });
  ws.on("error", (e) => { console.error("[agent] socket error:", e.message); });
}

console.log("");
console.log("  AI Job Automation - Desktop Agent");
console.log("  Server: " + RENDER_URL);
console.log("  Name:   " + NAME);
console.log("  Chrome, profiles, cookies and passwords stay on THIS computer.");
console.log("");
connect();
