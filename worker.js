// Browser worker — one Chrome, one run at a time.
//
// This is NOT a second automation engine. It is a thin process wrapper that
// calls the exact same runAutomation() from automation.js. Everything the
// engine does (Indeed, SimplyHired routing, AI answering, resume selection,
// Continue/Review/Submit, Save & Close, recovery) is unchanged and lives in
// automation.js only.
//
// The API server forks N of these. Each gets:
//   WORKER_ID   0..N-1
//   DISPLAY     its own X display, so its Chrome and its viewer are isolated
// and talks to the parent over Node IPC:
//   parent -> worker : start, control (stop/pause/continue)
//   worker -> parent : log, state, done, error
import { config } from "dotenv";
config();

import { runAutomation } from "./automation.js";

const WORKER_ID = process.env.WORKER_ID || "0";
const tag = "[worker " + WORKER_ID + "]";

// Control flags mirrored from the parent. The parent owns the truth (it serves
// the dashboard); the worker just reads the latest values it was told.
let stopRequested = false;
let pauseRequested = false;
let setupContinueRequested = false;
let viewerConnected = false;
let busy = false;

const send = (msg) => { try { if (process.send) process.send(msg); } catch {} };
const log = (m) => send({ type: "log", m: String(m) });

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "control") {
    if ("stopRequested" in msg) stopRequested = !!msg.stopRequested;
    if ("pauseRequested" in msg) pauseRequested = !!msg.pauseRequested;
    if ("setupContinueRequested" in msg) setupContinueRequested = !!msg.setupContinueRequested;
    if ("viewerConnected" in msg) viewerConnected = !!msg.viewerConnected;
    return;
  }

  if (msg.type === "start") {
    if (busy) { send({ type: "error", runId: msg.runId, message: "worker already busy" }); return; }
    busy = true;
    stopRequested = false; pauseRequested = false; setupContinueRequested = false;
    const { runId, client, cfg } = msg;
    send({ type: "state", runId, state: "running" });
    try {
      const results = await runAutomation(
        client,
        {
          ...cfg,
          // Hand each finished application to the server AS IT COMPLETES, so
          // an interrupted run keeps everything it already did. This hook
          // existed in automation.js all along but nothing ever passed it.
          onResult: async (r) => { send({ type: "result_one", runId, result: r }); },
          waitForSetupConfirmation: async (_ctx, l) => {
            send({ type: "setup", runId, pending: true, client: client.name });
            while (!setupContinueRequested) {
              if (stopRequested) {
                send({ type: "setup", runId, pending: false });
                throw new Error("Stopped by user");
              }
              await new Promise(r => setTimeout(r, 500));
            }
            send({ type: "setup", runId, pending: false });
            l("Continue confirmed by user.");
            return true;
          },
          control: {
            stopRequested: () => stopRequested,
            viewerConnected: () => viewerConnected,
            setMode: (m) => send({ type: "mode", runId, mode: m }),
            setBrowserStatus: (s) => send({ type: "browserStatus", runId, browserStatus: s }),
            // Identical semantics to the in-process version: while paused the
            // engine makes zero Playwright calls so the human can take over.
            pauseGate: async (l) => {
              if (!pauseRequested) return;
              send({ type: "mode", runId, mode: "paused" });
              l("|| PAUSED - you have control. Click Resume AI when done.");
              while (pauseRequested) {
                if (stopRequested) { send({ type: "mode", runId, mode: "auto" }); throw new Error("Stopped by user"); }
                await new Promise(r => setTimeout(r, 500));
              }
              send({ type: "mode", runId, mode: "auto" });
              l("> Resumed by user.");
            }
          }
        },
        (m) => {
          log(m);
          if (stopRequested) throw new Error("Stopped by user");
        }
      );
      send({ type: "done", runId, results: results || [] });
    } catch (e) {
      send({ type: "error", runId, message: (e && e.message) || String(e) });
    } finally {
      busy = false;
      send({ type: "state", runId, state: "idle" });
    }
  }
});

process.on("uncaughtException", (e) => {
  console.error(tag + " uncaught:", e && e.message);
  send({ type: "error", message: "worker crashed: " + ((e && e.message) || "unknown") });
  process.exit(1);
});

send({ type: "ready", workerId: WORKER_ID, display: process.env.DISPLAY || null });
console.log(tag + " ready (display " + (process.env.DISPLAY || "default") + ")");
