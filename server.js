import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import net from "net";
import dotenv from "dotenv";
import { WebSocketServer } from "ws";
import { runAutomation, listProfiles, deleteProfile } from "./automation.js"; // Pointing exactly to core engine file name
import "./contmem.js"; // container memory monitor — inert unless MEMWATCH=1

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

// --- State ---
let isRunning = false;
let logs = [];
let currentClient = "";
let stopRequested = false;
let setupPending = false;
let setupClient = "";
let setupContinueRequested = false;

// Live browser viewer / manual control state
let pauseRequested = false;
let mode = "idle";            // idle | auto | paused | manual-login
let browserStatus = "closed"; // closed | launching | running
let viewerCount = 0;

// x11vnc (Docker) listens here, localhost only; the viewer is unavailable
// on local Windows dev where the headed Chrome window is directly visible.
const VNC_PORT = 5900;
const VIEWER_AVAILABLE = process.platform !== "win32" && !!process.env.DISPLAY;

// Per-client resume storage: { clientKey: { path, text } }
const clientResumes = {};

const PORT = process.argv[2] || process.env.PORT || 3000;

// --- Helper ---
function clientKey(name) {
  return (name || "default").replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
}

// --- Auth ---
// Enabled by setting DASHBOARD_PASSWORD (Render env var). Without it the
// server runs open so local Windows dev via START.bat needs no config.
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
const AUTH_ENABLED = !!DASHBOARD_PASSWORD;
// Deterministic token: no session store, logins survive restarts/deploys.
const AUTH_TOKEN = AUTH_ENABLED
  ? crypto.createHmac("sha256", DASHBOARD_PASSWORD).update("dash-session-v1").digest("hex")
  : "";
if (!AUTH_ENABLED) {
  console.warn("WARNING: DASHBOARD_PASSWORD is not set - dashboard and browser viewer are UNPROTECTED.");
}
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

function isAuthed(req) {
  return !AUTH_ENABLED || safeEqual(getCookie(req, "dash"), AUTH_TOKEN);
}

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>AI Job Automation - Login</title>
<style>body{font-family:'Space Grotesk',sans-serif;background:#0a0a0f;color:#e0e0e0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#111118;border:1px solid #1e1e2e;border-radius:12px;padding:32px;width:320px}
h1{font-size:20px;color:#fff;margin:0 0 18px}
input{width:100%;box-sizing:border-box;background:#0a0a0f;border:1px solid #2a2a3a;border-radius:8px;padding:11px 13px;color:#fff;font-size:14px;outline:none;margin-bottom:12px}
input:focus{border-color:#4f8fff}
button{width:100%;padding:12px;border:none;border-radius:10px;background:linear-gradient(135deg,#4f8fff,#3366cc);color:#fff;font-size:15px;font-weight:700;cursor:pointer}
.err{color:#ff4444;font-size:13px;min-height:18px;margin-bottom:8px}</style></head>
<body><div class="card"><h1>Dashboard Login</h1>
<div class="err" id="err"></div>
<input type="password" id="pw" placeholder="Password" onkeydown="if(event.key==='Enter')go()" autofocus>
<button onclick="go()">Sign In</button></div>
<script>
async function go(){
  const pw = document.getElementById('pw').value;
  try {
    const r = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pw})});
    if (r.ok) location.reload();
    else document.getElementById('err').textContent = 'Wrong password';
  } catch(e) { document.getElementById('err').textContent = e.message; }
}
</script></body></html>`;

app.post("/api/login", (req, res) => {
  if (!AUTH_ENABLED) return res.json({ ok: true });
  const { password } = req.body || {};
  if (!password || !safeEqual(password, DASHBOARD_PASSWORD)) {
    return res.status(401).json({ error: "Wrong password" });
  }
  res.setHeader("Set-Cookie",
    "dash=" + AUTH_TOKEN + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800" + (req.secure ? "; Secure" : ""));
  res.json({ ok: true });
});

// Gate everything below (dashboard, all APIs, noVNC assets, uploads).
app.use((req, res, next) => {
  if (isAuthed(req)) return next();
  if (req.method === "GET" && req.path === "/") return res.status(401).send(LOGIN_PAGE);
  return res.status(401).json({ error: "Unauthorized" });
});

// noVNC client assets for the live browser viewer (auth-gated above)
app.use("/vendor/novnc", express.static(path.join(process.cwd(), "node_modules", "@novnc", "novnc")));

// --- UI ---
app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>AI Job Automation</title>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&family=Space+Grotesk:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    *{margin:0;padding:0;box-sizing:border-box}body{font-family:'Space Grotesk',sans-serif;background:#0a0a0f;color:#e0e0e0;min-height:100vh}.container{max-width:760px;margin:0 auto;padding:40px 24px}h1{font-size:28px;font-weight:700;color:#fff;margin-bottom:6px}.subtitle{color:#666;font-size:14px;margin-bottom:36px}.form-section{background:#111118;border:1px solid #1e1e2e;border-radius:12px;padding:28px;margin-bottom:20px}.section-title{font-size:14px;font-weight:700;color:#4f8fff;text-transform:uppercase;letter-spacing:1px;margin-bottom:14px;margin-top:10px;padding-bottom:8px;border-bottom:1px solid #1e1e2e}.form-row{display:flex;gap:12px;margin-bottom:14px}.form-group{flex:1;display:flex;flex-direction:column}label{font-size:11px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:1px;margin-bottom:5px}input,select{background:#0a0a0f;border:1px solid #2a2a3a;border-radius:8px;padding:11px 13px;color:#fff;font-family:'Space Grotesk',sans-serif;font-size:14px;outline:none}input:focus,select:focus{border-color:#4f8fff}input::placeholder{color:#444}.btn-row{display:flex;gap:10px;margin-top:4px}.btn{flex:1;padding:14px;border:none;border-radius:10px;font-family:'Space Grotesk',sans-serif;font-size:16px;font-weight:700;cursor:pointer;text-transform:uppercase;letter-spacing:1px}.btn-start{background:linear-gradient(135deg,#4f8fff,#3366cc);color:#fff}.btn-start:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(79,143,255,.3)}.btn-start:disabled{opacity:.4;cursor:not-allowed;transform:none}.btn-stop{background:linear-gradient(135deg,#ff4444,#cc2222);color:#fff;display:none}.btn-stop:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(255,68,68,.3)}.checkbox-row{display:flex;gap:16px;margin-bottom:14px}.checkbox-label{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:14px;color:#ccc}.checkbox-label input[type=checkbox]{width:18px;height:18px;accent-color:#4f8fff}.upload-area{border:2px dashed #2a2a3a;border-radius:10px;padding:18px;text-align:center;cursor:pointer;margin-bottom:14px;transition:all .2s}.upload-area:hover{border-color:#4f8fff}.upload-area.has-file{border-color:#4caf50;background:rgba(76,175,80,.08)}.upload-area input[type=file]{display:none}.upload-icon{font-size:28px;margin-bottom:6px}.upload-text{font-size:13px;color:#888}.upload-filename{font-size:13px;color:#4caf50;font-weight:600;margin-top:4px}.login-note{background:#1a1a2e;border:1px solid #2a2a4a;border-radius:8px;padding:14px;margin-bottom:14px;font-size:13px;color:#8888cc;line-height:1.5}.log-section{background:#111118;border:1px solid #1e1e2e;border-radius:12px;padding:20px;margin-top:20px}.log-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}.log-title{font-size:14px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:1px}.status-badge{font-size:12px;padding:4px 10px;border-radius:20px;font-weight:600}.status-idle{background:#1e1e2e;color:#666}.status-running{background:#1a3a1a;color:#4caf50;animation:pulse 1.5s infinite}.status-done{background:#1a2a3a;color:#4f8fff}@keyframes pulse{0%,100%{opacity:1}50%{opacity:.6}}#logBox{font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.5;color:#aaa;max-height:400px;overflow-y:auto;white-space:pre-wrap;word-break:break-all}#logBox .success{color:#4caf50}#logBox .error{color:#ff4444}#logBox .info{color:#4f8fff}#logBox .warn{color:#ff9800}.results-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:16px}.result-card{background:#0a0a0f;border:1px solid #1e1e2e;border-radius:8px;padding:14px;text-align:center}.result-number{font-size:28px;font-weight:700}.result-label{font-size:10px;color:#666;text-transform:uppercase;letter-spacing:1px;margin-top:4px}.result-number.green{color:#4caf50}.result-number.yellow{color:#ff9800}.result-number.red{color:#ff4444}.client-running{background:#1a2a1a;border:1px solid #2a4a2a;border-radius:8px;padding:10px 14px;margin-bottom:14px;font-size:13px;color:#4caf50;display:none}.hint{font-size:11px;color:#555;margin-top:4px}
    .btn-view{background:linear-gradient(135deg,#8a5cf5,#5c3ccc);color:#fff;display:none}.btn-view:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(138,92,245,.3)}.btn-takectl{background:linear-gradient(135deg,#ff9800,#cc7000);color:#fff;display:none}.btn-takectl:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(255,152,0,.3)}.btn-resume{background:linear-gradient(135deg,#1fa870,#177d54);color:#fff;display:none}.btn-resume:hover{transform:translateY(-1px);box-shadow:0 4px 20px rgba(31,168,112,.3)}.viewer-badge{font-size:11px;padding:3px 9px;border-radius:20px;background:#1e1e2e;color:#888;margin-left:6px}.viewer-badge.on{background:#1a3a1a;color:#4caf50}.viewer-badge.warn{background:#3a2a1a;color:#ff9800}.login-banner{background:#2a1f0a;border:1px solid #4a3a1a;border-radius:8px;padding:12px 14px;margin-bottom:12px;font-size:13px;color:#ffb74d;line-height:1.5;display:none}#viewerPanel{width:min(96vw,1460px);position:relative;left:50%;transform:translateX(-50%)}#vncScreen{aspect-ratio:16/9;background:#000;border-radius:8px;overflow:hidden}#vncScreen.actual{aspect-ratio:auto;height:72vh;overflow:auto}.mini-btn{background:#1a2a3a;color:#4f8fff;border:none;border-radius:6px;padding:6px 12px;cursor:pointer;font-size:11px;font-family:'Space Grotesk',sans-serif;font-weight:600}.mini-btn:hover{background:#22344a}
  </style>
</head>
<body>
  <div class="container">
    <h1>AI Job Automation</h1>
    <p class="subtitle">Port ${PORT} — Indeed + SimplyHired</p>
    <div id="clientRunning" class="client-running">&#9679; Running for: <strong id="runningName"></strong></div>
    
    <div class="form-section">
      <div class="section-title">Client Info</div>
      <div class="form-row"><div class="form-group"><label>Client Name *</label><input type="text" id="clientName" placeholder="e.g. John Smith" oninput="onNameChange()"></div></div>
      <div class="form-row"><div class="form-group"><label>Job Role *</label><input type="text" id="role" placeholder="e.g. warehouse associate"></div><div class="form-group"><label>Search Keywords *</label><input type="text" id="searchQuery" placeholder="e.g. warehouse"></div></div>
      <div class="form-row"><div class="form-group"><label>Location</label><input type="text" id="location" placeholder="e.g. Austin TX"></div></div>
      <div class="form-row">
        <div class="form-group"><label>Phone Number</label><input type="text" id="phone" placeholder="e.g. 512-368-8090"></div>
        <div class="form-group"><label>Email</label><input type="text" id="email" placeholder="e.g. name@gmail.com"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Street Address</label><input type="text" id="address" placeholder="e.g. 123 Main St"></div>
        <div class="form-group"><label>Zip Code</label><input type="text" id="zip" placeholder="e.g. 76248"></div>
      </div>

      <div class="section-title">Indeed Login</div>
      <div class="login-note">The bot reuses this client's saved Indeed session — no sign-in needed while it stays valid. If the session has expired, the live browser opens so you can sign in, and automation resumes automatically.</div>

      <div class="section-title">Client Profile (Demographics)</div>
      <div class="form-row">
        <div class="form-group"><label>Gender</label><select id="gender"><option value="Male">Male</option><option value="Female">Female</option><option value="decline" selected>Decline</option></select></div>
        <div class="form-group"><label>US Citizen</label><select id="usCitizen"><option value="yes" selected>Yes</option><option value="no">No</option></select></div>
        <div class="form-group"><label>Sponsorship</label><select id="sponsorship"><option value="no" selected>No</option><option value="yes">Yes</option></select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Race / Ethnicity</label><select id="ethnicity"><option value="decline" selected>Decline to identify</option><option value="Hispanic or Latino">Hispanic or Latino</option><option value="White">White</option><option value="Black or African American">Black or African American</option><option value="Asian">Asian</option><option value="American Indian or Alaska Native">American Indian / Alaska Native</option><option value="Native Hawaiian or Other Pacific Islander">Native Hawaiian / Pacific Islander</option><option value="Two or More Races">Two or More Races</option><option value="Not Hispanic or Latino">Not Hispanic or Latino</option></select></div>
        <div class="form-group"><label>Veteran</label><select id="veteran"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
      </div>

      <div class="section-title">Additional Profile (Optional)</div>
      <div class="form-row">
        <div class="form-group"><label>LinkedIn URL</label><input type="text" id="linkedin" placeholder="https://www.linkedin.com/in/..." /></div>
        <div class="form-group"><label>GitHub URL</label><input type="text" id="github" placeholder="https://github.com/..." /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Portfolio</label><input type="text" id="portfolio" placeholder="https://..." /></div>
        <div class="form-group"><label>Personal Website</label><input type="text" id="website" placeholder="https://..." /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Current Employer</label><input type="text" id="currentEmployer" placeholder="e.g. Acme Logistics" /></div>
        <div class="form-group"><label>Desired Salary</label><input type="text" id="desiredSalary" placeholder="e.g. 60000" /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Desired Hourly Rate</label><input type="text" id="desiredHourlyRate" placeholder="e.g. 25" /></div>
        <div class="form-group"><label>Earliest Start Date</label><input type="text" id="startDate" placeholder="e.g. 2025-09-01" /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Notice Period</label><input type="text" id="noticePeriod" placeholder="e.g. 2 weeks" /></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label>Driver's License</label><select id="driversLicense"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
        <div class="form-group"><label>Willing to Relocate</label><select id="willingToRelocate"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
        <div class="form-group"><label>Willing to Travel</label><select id="willingToTravel"><option value="decline" selected>Decline</option><option value="yes">Yes</option><option value="no">No</option></select></div>
      </div>

      <div class="section-title">Resume * <span id="resumeClientLabel" style="color:#555;font-size:10px;font-weight:400;text-transform:none;letter-spacing:0">(per client)</span></div>
      <div class="upload-area" id="uploadArea" onclick="document.getElementById('resumeFile').click()">
        <input type="file" id="resumeFile" accept=".pdf,.txt,.doc,.docx" onchange="uploadResume(this)">
        <div class="upload-icon" id="uploadIcon">&#128196;</div>
        <div class="upload-text" id="uploadText">Click to upload resume PDF for this client</div>
        <div class="upload-filename" id="uploadedName"></div>
      </div>

      <div class="section-title">Settings</div>
      <label>Job Boards</label>
      <div class="checkbox-row"><label class="checkbox-label"><input type="checkbox" id="cbIndeed" checked> Indeed</label><label class="checkbox-label"><input type="checkbox" id="cbSimplyHired" checked> SimplyHired</label></div>
      <div class="form-row">
        <div class="form-group"><label>Speed</label><select id="speed"><option value="fast">Fast - max throughput</option><option value="normal" selected>Normal - balanced</option><option value="safe">Safe - slowest, most human</option></select><span class="hint">Safe adds longer random gaps between jobs</span></div>
        <div class="form-group"><label>Max Jobs</label><select id="maxJobs"><option value="5">5</option><option value="10">10</option><option value="20">20</option><option value="30">30</option><option value="50" selected>50</option><option value="80">80</option></select></div>
      </div>
      <div class="btn-row">
        <button class="btn btn-start" id="startBtn" onclick="startApply()">&#9654; Start Applying</button>
        <button class="btn btn-stop" id="stopBtn" onclick="stopApply()">&#9632; Stop</button>
        <button class="btn btn-start" id="continueBtn" onclick="continueAutomation()" style="display:none;background:linear-gradient(135deg,#1fa870,#177d54)">Continue Automation</button>
      </div>
      <div class="btn-row">
        <button class="btn btn-view" id="viewBtn" onclick="toggleViewer()">View Browser</button>
        <button class="btn btn-takectl" id="controlBtn" onclick="takeControl()">Take Control</button>
        <button class="btn btn-resume" id="resumeBtn" onclick="resumeAI()">Resume AI</button>
      </div>
      <div id="uiMsg" style="display:none;margin-top:10px;padding:10px 12px;background:#2a1f0a;border:1px solid #4a3a1a;border-radius:8px;font-size:13px;color:#ffb74d"></div>
    </div>

    <div class="form-section" id="viewerPanel" style="display:none">
      <div class="section-title">Live Browser
        <span style="float:right;font-weight:400;text-transform:none;letter-spacing:0">
          <span class="viewer-badge" id="vbBrowser">browser: closed</span>
          <span class="viewer-badge" id="vbMode">mode: idle</span>
          <span class="viewer-badge" id="vbConn">viewer: off</span>
        </span>
      </div>
      <div class="login-banner" id="loginBanner">&#128272; <b>Please sign in to Indeed.</b> Automation will resume automatically after login. Email, password, 2FA, and CAPTCHA all work in the browser below.</div>
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:10px">
        <button class="mini-btn" id="scaleBtn" onclick="toggleScaleMode()">View: Fit</button>
        <button class="mini-btn" onclick="fullscreenViewer()">Fullscreen</button>
        <span style="font-size:11px;color:#555">Click inside the browser to type. Use 1:1 or Fullscreen for crisp text.</span>
      </div>
      <div id="vncScreen"></div>
    </div>

    <div class="form-section">
      <div class="section-title">Saved Clients <span style="float:right;font-size:11px;color:#555;cursor:pointer" onclick="loadProfiles()">refresh</span></div>
      <div id="profileList" style="font-size:13px;color:#888">Loading...</div>
    </div>

    <div class="form-section">
      <div class="section-title">Run History <span style="float:right;font-size:11px;color:#555;cursor:pointer" onclick="loadHistory()">refresh</span></div>
      <div id="historyList" style="font-size:13px;color:#888">Loading...</div>
    </div>

    <div class="log-section">
      <div class="log-header"><span class="log-title">Live Log</span><span class="status-badge status-idle" id="statusBadge">Idle</span></div>
      <div id="logBox">Ready.</div>
    </div>
    <div class="results-grid" id="resultsGrid" style="display:none">
      <div class="result-card"><div class="result-number green" id="resSubmitted">0</div><div class="result-label">Submitted</div></div>
      <div class="result-card"><div class="result-number yellow" id="resStuck">0</div><div class="result-label">Stuck</div></div>
      <div class="result-card"><div class="result-number red" id="resSkipped">0</div><div class="result-label">Skipped</div></div>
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
        text.textContent = 'Click to upload resume PDF for this client';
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
    }

    async function startApply() {
      const f = id => document.getElementById(id).value.trim();
      const name = f('clientName'), role = f('role'), sq = f('searchQuery'), loc = f('location');
      const mj = f('maxJobs'), spd = f('speed'), g = f('gender'), uc = f('usCitizen'), sp = f('sponsorship'), eth = f('ethnicity'), vet = f('veteran'), ph = f('phone'), em = f('email'), addr = f('address'), zp = f('zip');
      const li = f('linkedin'), gh = f('github'), pf = f('portfolio'), ws = f('website'), curr = f('currentEmployer'), sal = f('desiredSalary'), hr = f('desiredHourlyRate'), sd = f('startDate'), notice = f('noticePeriod'), dl = f('driversLicense'), relocate = f('willingToRelocate'), travel = f('willingToTravel');
      const src = [];
      if (document.getElementById('cbIndeed').checked) src.push('indeed');
      if (document.getElementById('cbSimplyHired').checked) src.push('simplyhired');
      if (!name || !role) { alert('Fill in Client Name and Job Role.'); return; }
      if (!src.length) { alert('Select at least one job board.'); return; }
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
        const r = await api('/api/start', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, role, searchQuery: sq || role, location: loc, maxJobs: +mj, sources: src, speed: spd,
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
              willingToTravel: travel
            }
          }) });
        if (!r.ok) { uiMsg(r.error); resetUI(); return; }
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
    async function pollLogs() {
      try {
        const r = await fetch('/api/status');
        const d = await r.json();
        if (pollFails >= 2) { // recovered from a server restart
          document.getElementById('statusBadge').className = 'status-badge status-running';
          document.getElementById('statusBadge').textContent = d.running ? 'Running' : 'Idle';
        }
        pollFails = 0;
        document.getElementById('logBox').innerHTML = d.logs.map(colorize).join('<br>');
        document.getElementById('logBox').scrollTop = 9999;
        if (d.running && d.setupPending) {
          document.getElementById('continueBtn').style.display = 'block';
          document.getElementById('statusBadge').className = 'status-badge status-running';
          document.getElementById('statusBadge').textContent = 'Setup Required';
        } else {
          document.getElementById('continueBtn').style.display = 'none';
        }
        updateViewerUI(d);
        if (!d.running) {
          clearInterval(poll);
          resetUI();
          if (window.hideViewer) window.hideViewer();
          if (d.results) showResults(d.results);
          loadHistory(); loadProfiles();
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

    let manualLoginShown = false;
    function updateViewerUI(d) {
      const avail = !!d.viewerAvailable;
      document.getElementById('viewBtn').style.display = (avail && d.running) ? 'block' : 'none';
      document.getElementById('controlBtn').style.display = (avail && d.running && d.mode === 'auto') ? 'block' : 'none';
      document.getElementById('resumeBtn').style.display = (d.running && d.mode === 'paused') ? 'block' : 'none';
      setBadge('vbBrowser', 'browser: ' + (d.browserStatus || 'closed'), d.browserStatus === 'running', false);
      setBadge('vbMode', 'mode: ' + (d.mode === 'auto' ? 'automatic' : (d.mode === 'paused' ? 'manual' : d.mode || 'idle')), d.mode === 'auto', d.mode === 'paused' || d.mode === 'manual-login');
      setBadge('vbConn', d.viewerConnected ? 'viewer: connected' : 'viewer: off', !!d.viewerConnected, false);
      const badge = document.getElementById('statusBadge');
      if (d.running && d.mode === 'paused') { badge.className = 'status-badge status-running'; badge.textContent = 'Paused - Manual Control'; }
      else if (d.running && d.mode === 'manual-login') { badge.className = 'status-badge status-running'; badge.textContent = 'Manual Login Required'; }
      else if (d.running && !d.setupPending) { badge.className = 'status-badge status-running'; badge.textContent = 'Running'; }
      if (d.mode === 'manual-login') {
        document.getElementById('loginBanner').style.display = 'block';
        if (avail && !manualLoginShown) { manualLoginShown = true; if (window.showViewer) window.showViewer(); }
      } else {
        document.getElementById('loginBanner').style.display = 'none';
        manualLoginShown = false;
      }
    }

    function setBadge(id, text, on, warn) {
      const el = document.getElementById(id);
      el.textContent = text;
      el.className = 'viewer-badge' + (on ? ' on' : '') + (warn ? ' warn' : '');
    }

    function toggleViewer() {
      const p = document.getElementById('viewerPanel');
      if (p.style.display === 'none') { if (window.showViewer) window.showViewer(); }
      else { if (window.hideViewer) window.hideViewer(); }
    }

    async function takeControl() {
      const r = await api('/api/pause', { method: 'POST' });
      if (!r.ok) { uiMsg('Could not pause: ' + r.error); return; }
      if (window.showViewer) window.showViewer();
    }

    async function resumeAI() {
      const r = await api('/api/resume', { method: 'POST' });
      if (!r.ok) uiMsg('Could not resume: ' + r.error);
    }

    function colorize(l) {
      if (l.includes('SUBMITTED')) return '<span class="success">' + esc(l) + '</span>';
      if (l.includes('+ ')) return '<span class="success">' + esc(l) + '</span>';
      if (l.includes('x ') || l.includes('Error')) return '<span class="error">' + esc(l) + '</span>';
      if (l.includes('!') || l.includes('Stuck') || l.includes('Stopping')) return '<span class="warn">' + esc(l) + '</span>';
      if (l.includes('===') || l.includes('Indeed') || l.includes('Collected') || l.includes('GO') || l.includes('Logged') || l.includes('Waiting') || l.includes('detected')) return '<span class="info">' + esc(l) + '</span>';
      return esc(l);
    }

    function esc(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

    function showResults(r) {
      document.getElementById('resSubmitted').textContent = r.filter(x => x.status === 'submitted').length;
      document.getElementById('resStuck').textContent = r.filter(x => x.status === 'stuck_in_form' || x.status === 'incomplete').length;
      document.getElementById('resSkipped').textContent = r.filter(x => x.status === 'no_apply_button' || x.status === 'error' || x.status === 'not_easy_apply' || x.status === 'captcha' || x.status === 'left_apply_flow').length;
      document.getElementById('resultsGrid').style.display = 'grid';
    }

    function resetUI() {
      document.getElementById('startBtn').disabled = false;
      document.getElementById('startBtn').style.display = 'block';
      document.getElementById('stopBtn').style.display = 'none';
      document.getElementById('continueBtn').style.display = 'none';
      document.getElementById('stopBtn').disabled = false;
      document.getElementById('stopBtn').innerHTML = '&#9632; Stop';
      document.getElementById('statusBadge').className = 'status-badge status-done';
      document.getElementById('statusBadge').textContent = 'Done';
      document.getElementById('clientRunning').style.display = 'none';
    }

    async function loadProfiles() {
      const box = document.getElementById('profileList');
      try {
        const d = await (await fetch('/api/profiles')).json();
        if (!d.profiles || !d.profiles.length) { box.innerHTML = '<span style="color:#555">No saved clients yet.</span>'; return; }
        box.innerHTML = '';
        for (const p of d.profiles) {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #1e1e2e';
          const left = document.createElement('span');
          const nm = document.createElement('b'); nm.style.color = '#ddd'; nm.textContent = p.name;
          left.appendChild(nm);
          if (p.lastUsed) {
            const when = document.createElement('span');
            when.style.cssText = 'color:#555;font-size:11px';
            when.textContent = ' - last used ' + new Date(p.lastUsed).toLocaleDateString();
            left.appendChild(when);
          }
          const right = document.createElement('span');
          const useBtn = document.createElement('button');
          useBtn.textContent = 'Use';
          useBtn.style.cssText = 'background:#1a2a3a;color:#4f8fff;border:none;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11px;margin-right:6px';
          useBtn.addEventListener('click', () => useProfile(p.name));
          const delBtn = document.createElement('button');
          delBtn.textContent = 'Remove';
          delBtn.style.cssText = 'background:#2a1a1a;color:#ff6666;border:none;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11px';
          delBtn.addEventListener('click', () => removeProfile(p.key, p.name));
          right.appendChild(useBtn); right.appendChild(delBtn);
          row.appendChild(left); row.appendChild(right);
          box.appendChild(row);
        }
      } catch { box.innerHTML = '<span style="color:#ff4444">Could not load</span>'; }
    }

    function useProfile(name) {
      document.getElementById('clientName').value = name;
      if (typeof onNameChange === 'function') onNameChange();
      window.scrollTo({ top: 0, behavior: 'smooth' });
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
        if (!d.runs || !d.runs.length) { box.innerHTML = '<span style="color:#555">No runs yet.</span>'; return; }
        box.innerHTML = '';
        const head = document.createElement('div');
        head.style.cssText = GRID + 'font-size:10px;color:#555;text-transform:uppercase;letter-spacing:1px;padding-bottom:6px;border-bottom:1px solid #1e1e2e';
        for (const h of ['Client', 'When', 'Sent', 'Stuck', 'Skip']) {
          const c = document.createElement('span'); c.textContent = h; head.appendChild(c);
        }
        box.appendChild(head);
        for (const r of d.runs) {
          const row = document.createElement('div');
          row.style.cssText = GRID + 'padding:7px 0;border-bottom:1px solid #141420';
          const cells = [
            { t: r.client, s: 'color:#ddd' },
            { t: r.when, s: 'color:#666;font-size:11px' },
            { t: String(r.submitted), s: 'color:#4caf50;font-weight:700' },
            { t: String(r.stuck), s: 'color:#ff9800' },
            { t: String(r.skipped), s: 'color:#ff4444' },
          ];
          for (const c of cells) {
            const el = document.createElement('span'); el.style.cssText = c.s; el.textContent = c.t; row.appendChild(el);
          }
          box.appendChild(row);
        }
      } catch { box.innerHTML = '<span style="color:#ff4444">Could not load</span>'; }
    }

    loadProfiles(); loadHistory();

    // If the page is (re)loaded while a run is in progress, reattach to it.
    (async function resumeIfRunning() {
      try {
        const d = await (await fetch('/api/status')).json();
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
  <script type="module">
    // Live browser viewer: noVNC RFB client over the authenticated
    // same-origin WebSocket bridge (/ws/vnc). If the noVNC assets are not
    // available (local Windows dev), window.showViewer stays undefined and
    // all callers no-op.
    import RFB from '/vendor/novnc/core/rfb.js';
    let rfb = null;
    let fitMode = true; // Fit = scale to panel; 1:1 = native pixels, scrollable

    function applyScale() {
      const screen = document.getElementById('vncScreen');
      screen.classList.toggle('actual', !fitMode);
      if (rfb) rfb.scaleViewport = fitMode;
      document.getElementById('scaleBtn').textContent = fitMode ? 'View: Fit' : 'View: 1:1';
    }

    window.toggleScaleMode = function () { fitMode = !fitMode; applyScale(); };

    window.fullscreenViewer = function () {
      const screen = document.getElementById('vncScreen');
      if (screen.requestFullscreen) screen.requestFullscreen();
    };

    window.showViewer = function () {
      const panel = document.getElementById('viewerPanel');
      panel.style.display = 'block';
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      if (rfb) return;
      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
      try {
        rfb = new RFB(document.getElementById('vncScreen'), proto + location.host + '/ws/vnc');
        // Tight encoding tuning: qualityLevel 8 (default 6) = far fewer JPEG
        // artifacts on images/gradients; compressionLevel 1 (default 2) =
        // less zlib work per frame, so lower latency for slightly more
        // bandwidth. Text areas use lossless palette encoding either way.
        rfb.qualityLevel = 8;
        rfb.compressionLevel = 1;
        rfb.addEventListener('connect', function () { if (rfb) rfb.focus(); });
        rfb.addEventListener('disconnect', function () { rfb = null; });
        applyScale();
      } catch (e) { rfb = null; }
    };

    window.hideViewer = function () {
      if (rfb) { try { rfb.disconnect(); } catch (e) {} rfb = null; }
      document.getElementById('viewerPanel').style.display = 'none';
    };
  </script>
</body>
</html>`);
});

// --- Upload resume (per client) ---
app.post("/api/upload-resume", upload.single("resume"), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: "No file" });
    const name = req.body.clientName || "default";
    const key = clientKey(name);
    const ext = path.extname(req.file.originalname).toLowerCase();
    const dest = path.join("uploads", key + ext);
    fs.renameSync(req.file.path, dest);
    const absPath = path.resolve(dest);
    let text = "";
    if (ext === ".txt") {
      text = fs.readFileSync(dest, "utf-8");
    } else if (ext === ".pdf") {
      try { const pp = (await import("pdf-parse")).default; text = (await pp(fs.readFileSync(dest))).text; } catch {}
    }
    clientResumes[key] = { path: absPath, text };
    res.json({ success: true, filename: req.file.originalname });
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

// --- Profiles API ---
app.get("/api/profiles", (req, res) => {
  try { res.json({ profiles: listProfiles() }); }
  catch (e) { res.json({ profiles: [], error: e.message }); }
});

app.post("/api/profiles/delete", (req, res) => {
  if (isRunning) return res.status(400).json({ error: "Stop the current run first." });
  const { key } = req.body || {};
  if (!key) return res.status(400).json({ error: "Missing key" });
  try { res.json({ ok: deleteProfile(key) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// --- History API ---
app.get("/api/history", (req, res) => {
  try {
    const files = fs.readdirSync(process.cwd()).filter(f => /^results_\d+\.json$/.test(f));
    const runs = files.map(f => {
      try {
        const rows = JSON.parse(fs.readFileSync(f, "utf-8"));
        const count = st => rows.filter(r => r.status === st).length;
        return {
          file: f,
          when: new Date(Number(f.match(/\d+/)[0])).toLocaleString(),
          ts: Number(f.match(/\d+/)[0]),
          client: rows[0]?.client || "?",
          total: rows.length,
          submitted: count("submitted"),
          stuck: count("stuck_in_form") + count("incomplete"),
          skipped: rows.length - count("submitted") - count("stuck_in_form") - count("incomplete"),
        };
      } catch { return null; }
    }).filter(Boolean).sort((a,b) => b.ts - a.ts).slice(0, 20);
    res.json({ runs });
  } catch (e) { res.json({ runs: [], error: e.message }); }
});

// --- Start automation ---
app.post("/api/start", async (req, res) => {
  if (isRunning) return res.status(400).json({ error: "Already running! Wait for current job to finish." });
  const { name, role, searchQuery, location, maxJobs, sources, speed, profile } = req.body;
  if (!name || !role) return res.status(400).json({ error: "Missing required fields" });
  const ak = process.env.OPENAI_API_KEY;
  if (!ak || ak.includes("yourkey")) return res.status(400).json({ error: "Set your OpenAI key in .env!" });

  const key = clientKey(name);
  const resumeInfo = clientResumes[key] || { path: null, text: "" };

  isRunning = true;
  stopRequested = false;
  setupPending = false;
  setupClient = "";
  setupContinueRequested = false;
  pauseRequested = false;
  mode = "auto";
  browserStatus = "closed";
  logs = [];
  currentClient = name;
  app._lastResults = [];
  res.json({ status: "started" });

  const client = {
    name, role,
    searchQuery: searchQuery || role,
    location,
    resumeText: resumeInfo.text,
    resumePath: resumeInfo.path,
    profile: profile || {}
  };

  try {
    const results = await runAutomation(
      client,
      {
        apiKey: ak,
        maxJobs: maxJobs || 50,
        sources: sources || ["indeed"],
        speed: speed || "normal",
        waitForSetupConfirmation: async (_ctx, log) => {
          setupPending = true;
          setupClient = name;
          setupContinueRequested = false;
          while (!setupContinueRequested) {
            if (stopRequested) {
              setupPending = false;
              setupClient = "";
              throw new Error("Stopped by user");
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          setupPending = false;
          setupClient = "";
          setupContinueRequested = false;
          log("Continue confirmed by user.");
          return true;
        },
        control: {
          stopRequested: () => stopRequested,
          viewerConnected: () => viewerCount > 0,
          setMode: (m) => { mode = m; },
          setBrowserStatus: (s) => { browserStatus = s; },
          // Awaited by automation.js at safe points (between jobs / form steps).
          // While paused, automation makes zero Playwright calls, so the user
          // can drive the browser without fighting the AI.
          pauseGate: async (log) => {
            if (!pauseRequested) return;
            mode = "paused";
            log("|| PAUSED - you have control. Click Resume AI when done.");
            while (pauseRequested) {
              // The normal stop path throws from the log callback, but a
              // paused run logs nothing — check stop here too.
              if (stopRequested) { mode = "auto"; throw new Error("Stopped by user"); }
              await new Promise((r) => setTimeout(r, 500));
            }
            mode = "auto";
            log("> Resumed by user.");
          }
        }
      },
      (m) => {
        logs.push(m);
        if (stopRequested) throw new Error("Stopped by user");
      }
    );
    logs.push("");
    logs.push("=== DONE ===");
    logs.push("Total: " + results.length + " | Submitted: " + results.filter(r => r.status === "submitted").length);
    fs.writeFileSync("results_" + Date.now() + ".json", JSON.stringify(results, null, 2));
    app._lastResults = results;
  } catch (e) {
    if (e.message === "Stopped by user") {
      logs.push("! Stopping...");
      logs.push("=== STOPPED ===");
    } else {
      logs.push("Fatal error: " + e.message);
    }
    app._lastResults = [];
  }

  isRunning = false;
  currentClient = "";
  stopRequested = false;
  setupPending = false;
  setupClient = "";
  setupContinueRequested = false;
  pauseRequested = false;
  mode = "idle";
  browserStatus = "closed";
});

app.post("/api/continue-automation", (req, res) => {
  if (!isRunning || !setupPending) return res.status(400).json({ error: "No setup confirmation is pending." });
  setupContinueRequested = true;
  logs.push("Continue Automation clicked.");
  res.json({ status: "continuing" });
});

// --- Stop automation ---
app.post("/api/stop", (req, res) => {
  stopRequested = true;
  logs.push("! Stop requested — finishing current application...");
  res.json({ status: "stopping" });
});

// --- Manual control: pause / resume ---
app.post("/api/pause", (req, res) => {
  if (!isRunning) return res.status(400).json({ error: "Not running" });
  pauseRequested = true;
  logs.push("|| Pause requested - AI will pause at the next safe point...");
  res.json({ status: "pausing" });
});

app.post("/api/resume", (req, res) => {
  if (!isRunning) return res.status(400).json({ error: "Not running" });
  pauseRequested = false;
  logs.push("> Resume requested.");
  res.json({ status: "resuming" });
});

// --- Status ---
app.get("/api/status", (req, res) => {
  res.json({
    running: isRunning,
    currentClient,
    setupPending,
    setupClient,
    logs,
    mode,
    browserStatus,
    viewerConnected: viewerCount > 0,
    viewerAvailable: VIEWER_AVAILABLE,
    results: isRunning ? null : app._lastResults || null
  });
});

// Unknown API paths and thrown route errors must come back as JSON, never
// Express's default HTML pages, so the dashboard can always parse responses.
app.use("/api", (req, res) => res.status(404).json({ error: "Not found: " + req.path }));
app.use((err, req, res, next) => {
  console.error("Express error:", err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || "Server error" });
});

if (!fs.existsSync("uploads")) fs.mkdirSync("uploads");
const server = app.listen(PORT, () => {
  console.log("");
  console.log("  Stone AI Job Automation");
  console.log("  Port: " + PORT);
  console.log("  Open: http://localhost:" + PORT);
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
  if (pathname !== "/ws/vnc") { socket.destroy(); return; }
  if (!isAuthed(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  socket.setNoDelay(true); // flush key/mouse events immediately (no Nagle)
  wss.handleUpgrade(req, socket, head, (ws) => {
    const tcp = net.connect(VNC_PORT, "127.0.0.1");
    tcp.setNoDelay(true);
    let counted = false;
    const teardown = () => {
      if (counted) { counted = false; viewerCount = Math.max(0, viewerCount - 1); }
      tcp.destroy();
      try { ws.close(); } catch {}
    };
    tcp.on("connect", () => { counted = true; viewerCount++; });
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