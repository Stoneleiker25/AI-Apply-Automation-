// Phase 3 live verification — boots the REAL server as a subprocess and drives
// it through the reliability/monitoring paths with a fake desktop agent.
// No fixtures for the automation engine; this exercises the actual protocol.
import { spawn } from "child_process";
import WebSocket from "ws";

const PORT = 3987;
const BASE = "http://localhost:" + PORT;
const WSBASE = "ws://localhost:" + PORT;
const USERS = [
  { user: "stone", password: "pw-stone", agentToken: "tok-stone-aaaaaaaaaaaaaaaa", admin: true },
  { user: "chris", password: "pw-chris", agentToken: "tok-chris-bbbbbbbbbbbbbbbb" }
];

let pass = 0, fail = 0;
const results = [];
function ok(name, cond, detail) {
  if (cond) { pass++; results.push("  PASS  " + name); }
  else { fail++; results.push("  FAIL  " + name + (detail ? "  :: " + detail : "")); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function login(user, password) {
  const r = await fetch(BASE + "/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, password })
  });
  const setCookie = r.headers.get("set-cookie") || "";
  const cookie = (setCookie.split(";")[0]) || "";
  return { ok: r.ok, cookie };
}
async function status(cookie) {
  const r = await fetch(BASE + "/api/status", { headers: { Cookie: cookie } });
  return r.json();
}
async function health(cookie) {
  const r = await fetch(BASE + "/api/health", { headers: { Cookie: cookie } });
  return { code: r.status, body: await r.json() };
}
async function uploadResume(cookie, clientName) {
  const fd = new FormData();
  fd.append("clientName", clientName);
  fd.append("resume", new Blob(["John Doe\nSoftware Engineer\nExperience: lots."], { type: "text/plain" }), "resume.txt");
  const r = await fetch(BASE + "/api/upload-resume", { method: "POST", headers: { Cookie: cookie }, body: fd });
  return r.json();
}

// A fake desktop agent: connects with x-agent-token, speaks the wire protocol.
function fakeAgent(token, opts = {}) {
  const ws = new WebSocket(WSBASE + "/ws/agent", { headers: { "x-agent-token": token } });
  const api = {
    ws,
    opened: new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); }),
    messages: [],
    send: (o) => ws.send(JSON.stringify(o))
  };
  ws.on("message", (d, isBinary) => { if (!isBinary) { try { api.messages.push(JSON.parse(d)); } catch {} } });
  return api;
}

async function main() {
  const srv = spawn(process.execPath, ["server.js", String(PORT)], {
    cwd: process.cwd(),
    env: { ...process.env, USERS: JSON.stringify(USERS), PORT: String(PORT), OPENAI_API_KEY: "sk-test-fake-key-for-verification-only" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let serverLog = "";
  srv.stdout.on("data", d => { serverLog += d; });
  srv.stderr.on("data", d => { serverLog += d; });

  try {
    // wait for boot
    let up = false;
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); if (r) { up = true; break; } } catch {}
      await sleep(250);
    }
    ok("server boots with USERS configured", up);
    if (!up) throw new Error("server never came up:\n" + serverLog);

    // --- auth ---
    const bad = await login("stone", "wrong");
    ok("login rejects wrong password", !bad.ok);
    const A = await login("stone", "pw-stone");
    const B = await login("chris", "pw-chris");
    ok("login accepts stone", A.ok && !!A.cookie);
    ok("login accepts chris", B.ok && !!B.cookie);

    // --- health endpoint (Req 9) ---
    const h = await health(A.cookie);
    ok("GET /api/health returns 200", h.code === 200);
    ok("health: server.version present", !!h.body.server?.version, h.body.server?.version);
    ok("health: server.node present", !!h.body.server?.node);
    ok("health: server.playwright present", h.body.server?.playwright !== undefined);
    ok("health: server.uptimeSec numeric", typeof h.body.server?.uptimeSec === "number");
    ok("health: server.metrics present", !!h.body.server?.metrics);
    ok("health: connectedAgents=0 initially", h.body.connectedAgents === 0, String(h.body.connectedAgents));
    ok("health: activeRuns=0 initially", h.body.activeRuns === 0);
    ok("health: users count = 2", h.body.users === 2, String(h.body.users));
    // admin sees both agents; non-admin sees only own
    ok("health(admin): agents lists both users", (h.body.agents || []).length === 2, String((h.body.agents||[]).length));
    const hChris = await health(B.cookie);
    ok("health(non-admin): agents lists only self", (hChris.body.agents || []).length === 1 && hChris.body.agents[0].user === "chris");

    // --- agent connect + hello + chromeVersion (Req 1, 6) ---
    const agentA = fakeAgent(USERS[0].agentToken);
    await agentA.opened;
    // server should send a welcome with serverVersion
    await sleep(200);
    const welcome = agentA.messages.find(m => m.type === "welcome");
    ok("agent receives welcome{serverVersion}", !!welcome && !!welcome.serverVersion, JSON.stringify(welcome));
    agentA.send({ type: "hello", name: "Stone-Laptop", version: "3.0.0", platform: "win32", chromeVersion: "141.0.7390.55" });
    await sleep(300);
    const sA = await status(A.cookie);
    ok("status: agent.connected true after hello", sA.agent?.connected === true);
    ok("status: agent.chromeVersion propagated", sA.agent?.chromeVersion === "141.0.7390.55", sA.agent?.chromeVersion);
    ok("status: agent.platform propagated", sA.agent?.platform === "win32");
    ok("status: serverVersion present", !!sA.serverVersion);

    const h2 = await health(A.cookie);
    ok("health: connectedAgents=1 after connect", h2.body.connectedAgents === 1, String(h2.body.connectedAgents));
    const agViewA = (h2.body.agents || []).find(a => a.user === "stone");
    ok("health: stone agent state=connected", agViewA?.state === "connected", agViewA?.state);
    ok("health: stone agent chromeVersion shown", agViewA?.chromeVersion === "141.0.7390.55");

    // --- agent update-available detection (Req 11) ---
    // hello reported version 3.0.0; if server version differs, flag is set. If equal, flag false.
    ok("status: agentUpdateAvailable is boolean", typeof sA.agentUpdateAvailable === "boolean");

    // --- isolation: chris cannot see stone's agent ---
    const sB = await status(B.cookie);
    ok("isolation: chris sees no agent (stone's is separate)", sB.agent?.connected === false);

    // --- simulate a desktop run + timeline + diagnostics (Req 3,4,7) ---
    // Kick off a desktop run for stone via /api/start with runOn=desktop.
    // The fake agent will receive a "start" and we reply with logs + result.
    const up1 = await uploadResume(A.cookie, "Acme Corp");
    ok("resume upload succeeds", up1.success === true, JSON.stringify(up1));
    const startRes = await fetch(BASE + "/api/start", {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: A.cookie },
      body: JSON.stringify({ name: "Acme Corp", role: "Software Engineer", runOn: "desktop" })
    }).then(r => r.json()).catch(e => ({ error: e.message }));
    ok("POST /api/start (desktop) accepted", !startRes.error, JSON.stringify(startRes));
    await sleep(300);
    const gotStart = agentA.messages.find(m => m.type === "start");
    ok("agent received start dispatch", !!gotStart, JSON.stringify(agentA.messages.map(m=>m.type)));
    ok("start dispatch carries resume bytes", !!gotStart?.resumeB64 && !!gotStart?.resumeName);
    const runId = gotStart?.runId || "run-verify";

    // agent streams the canonical log lines that drive progress + timeline
    const emit = (m) => agentA.send({ type: "log", m });
    emit("[1/3] Software Engineer at Acme Corp");
    emit("  + Apply");
    emit("  Resume Attached: resume.pdf");
    emit("  -> Continue");
    emit("  -> Review");
    emit("  +++ SUBMITTED +++");
    // metrics ingestion (Req 6) — only surfaces while the desktop run is active
    agentA.send({ type: "metrics", metrics: { mem: { rss: 123456789, containerUsed: 8e9, containerLimit: 16e9 }, cpuPct: 12.5, uptimeSec: 3600, chromeVersion: "141.0.7390.55" } });
    await sleep(400);
    const sRun = await status(A.cookie);
    ok("status: running during desktop run", sRun.running === true);
    ok("status: runLocation=desktop", sRun.runLocation === "desktop", sRun.runLocation);
    ok("status: submitted=1", sRun.submitted === 1, String(sRun.submitted));
    ok("status: progress tracked", sRun.progress?.current === 1 && sRun.progress?.total === 3);
    ok("metrics: agent metrics surfaced in status (cpuPct=12.5)", sRun.metrics?.cpuPct === 12.5, JSON.stringify(sRun.metrics));
    ok("metrics: agent uptime surfaced", sRun.metrics?.uptimeSec === 3600);
    const tl = sRun.timeline || [];
    const tlEvents = tl.map(e => e.event);
    ok("timeline: has 'Apply clicked'", tlEvents.some(e => /Apply clicked/.test(e)), tlEvents.join(" | "));
    ok("timeline: has 'Resume uploaded'", tlEvents.some(e => /Resume uploaded/.test(e)));
    ok("timeline: has 'Submitted'", tlEvents.some(e => /Submitted/.test(e)));
    ok("timeline: entries carry timestamps", tl.every(e => typeof e.t === "number"));

    // error diagnostics from the agent (Req 4)
    agentA.send({ type: "error", runId, client: "Acme Corp", message: "boom in step X", stack: "Error: boom | at foo | at bar", at: Date.now() });
    await sleep(300);
    const sErr = await status(A.cookie);
    ok("diagnostics: [DIAGNOSTIC] line in logs", (sErr.logs || []).some(l => /\[DIAGNOSTIC\].*boom in step X/.test(l)));
    ok("diagnostics: error added to timeline", (sErr.timeline || []).some(e => /Error: boom/.test(e.event)));
    ok("diagnostics: server logged to stderr", /\[agent:stone\].*boom in step X/.test(serverLog));

    // finish the run
    agentA.send({ type: "result", runId, results: [{ status: "submitted", title: "Software Engineer" }] });
    await sleep(400);
    const sDone = await status(A.cookie);
    ok("run completes: running false", sDone.running === false);
    ok("run completes: DONE in logs", (sDone.logs || []).some(l => /=== DONE ===/.test(l)));

    // --- disconnect grace window + reconnect + re-adoption (Req 1,3) ---
    // Start another desktop run, then hard-drop the agent socket mid-run.
    await uploadResume(A.cookie, "Beta LLC");
    await fetch(BASE + "/api/start", {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: A.cookie },
      body: JSON.stringify({ name: "Beta LLC", role: "Data Analyst", runOn: "desktop" })
    }).then(r => r.json());
    await sleep(200);
    agentA.messages.length = 0;
    // find the runId of this run
    const sMid = await status(A.cookie);
    ok("second run started", sMid.running === true);
    const midRunId = sMid.runId;
    // hard drop
    agentA.ws.terminate();
    await sleep(600);
    const sDrop = await status(A.cookie);
    ok("grace: run still marked running right after drop", sDrop.running === true, "running=" + sDrop.running);
    ok("grace: 'connection lost' message logged", (sDrop.logs || []).some(l => /Agent connection lost/.test(l)));
    ok("grace: agent.lastSeen persists after drop", !!sDrop.agent?.lastSeen);
    ok("grace: agent shows offline/reconnecting (connected=false)", sDrop.agent?.connected === false);

    // reconnect the same agent, announce the still-running run -> server re-adopts
    const agentA2 = fakeAgent(USERS[0].agentToken);
    await agentA2.opened;
    agentA2.send({ type: "hello", name: "Stone-Laptop", version: "3.0.0", platform: "win32", chromeVersion: "141.0.7390.55", running: { runId: midRunId, client: "Beta LLC", startedAt: Date.now() - 5000 } });
    await sleep(400);
    const sReattach = await status(A.cookie);
    ok("reconnect: agent.connected true again", sReattach.agent?.connected === true);
    ok("re-adoption: run still running after reconnect", sReattach.running === true);
    ok("re-adoption: runId preserved", sReattach.runId === midRunId, sReattach.runId + " vs " + midRunId);
    // finish it cleanly
    agentA2.send({ type: "result", runId: midRunId, results: [] });
    await sleep(300);

    // --- late results after server "gave up" (Req 3: never lose data) ---
    // Simulate: not a desktopRun anymore, agent sends results anyway.
    agentA2.send({ type: "result", runId: "orphan", results: [{ status: "submitted", title: "Late Job" }] });
    await sleep(300);
    const sLate = await status(A.cookie);
    ok("late results: recorded without an active run", (sLate.logs || []).some(l => /Late results received/.test(l)));

    // --- cleanup: log buffer cap sanity (indirect) + isolation final check ---
    const sBfinal = await status(B.cookie);
    ok("isolation: chris never saw stone's run", (sBfinal.logs || []).every(l => !/Acme Corp|Beta LLC/.test(l)) && sBfinal.submitted === 0);

    agentA2.ws.close();
    await sleep(200);
  } catch (e) {
    fail++;
    results.push("  FAIL  harness threw :: " + (e && e.stack || e));
  } finally {
    srv.kill();
    await sleep(300);
  }

  console.log("\n=== Phase 3 verification ===\n");
  console.log(results.join("\n"));
  console.log("\n" + pass + " passed, " + fail + " failed\n");
  process.exit(fail ? 1 : 0);
}
main();
