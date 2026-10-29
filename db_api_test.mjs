// The store, through the real server and the real HTTP API.
//
// db_test.mjs proves the SQL semantics in isolation. This proves the wiring:
// a real server.js process, booted against a throwaway database, answering the
// real routes the Dashboard calls. No browser and no run is started - seeding
// the store directly is exactly what a finished run would have written.

import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";

const PORT = 3100 + Math.floor(Math.random() * 300);
const DB = path.join(os.tmpdir(), "dbapitest_" + Date.now() + ".db");
process.env.APPDB_PATH = DB;

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

const db = await import("./db.js");

// ---- seed: one finished run, as a real run would leave it -----------------
const USER = "stone";
const runId = db.startRun({ runId: "api-r1", user: USER, client: "alex" });
db.recordResults(USER, runId, [
  { client: "alex", url: "https://indeed.com/j/OK1", jobTitle: "Forklift", status: "submitted", durationMs: 900 },
  { client: "alex", url: "https://indeed.com/j/BAD", jobTitle: "Picker", status: "error",
    error: "click timeout", lastStep: "click", lastSelector: "Continue" },
  { client: "alex", url: "https://indeed.com/j/NEA", jobTitle: "Driver", status: "not_easy_apply" },
]);
db.finishRun(runId, { total: 3, submitted: 1, status: "done" });

// ---- boot the real server -------------------------------------------------
const srv = spawn(process.execPath, ["server.js", String(PORT)], {
  env: { ...process.env, APPDB_PATH: DB },
  stdio: ["ignore", "pipe", "pipe"],
});
srv.stdout.on("data", () => {});
srv.stderr.on("data", () => {});

const get = async (p) => {
  const r = await fetch("http://localhost:" + PORT + p);
  return { code: r.status, body: await r.json().catch(() => ({})) };
};

// wait for listen
let up = false;
for (let i = 0; i < 60; i++) {
  try { const r = await get("/api/health"); if (r.code === 200) { up = true; break; } } catch {}
  await new Promise(r => setTimeout(r, 250));
}
check("server booted", up);

try {
  const health = await get("/api/health");
  check("health reports the store as available", health.body.store?.available === true, health.body.store?.path === DB ? "same db" : health.body.store?.path);

  const apps = await get("/api/applications");
  check("/api/applications returns all three", apps.body.applications?.length === 3, apps.body.applications?.length);
  const bad = apps.body.applications.find(a => a.job_url.endsWith("/BAD"));
  check("the failure kept its step and selector", bad?.last_step === "click" && bad?.last_selector === "Continue", [bad?.last_step, bad?.last_selector]);
  check("the failure kept last_error", bad?.last_error === "click timeout", bad?.last_error);

  const filtered = await get("/api/applications?status=submitted");
  check("status filter works", filtered.body.applications?.length === 1, filtered.body.applications?.map(a => a.status));

  const q = await get("/api/retry-queue");
  check("retry queue holds only the retryable failure", q.body.queue?.length === 1 && q.body.queue[0].job_url.endsWith("/BAD"), q.body.queue?.map(r => r.job_url));
  check("retry queue reports the budget", q.body.maxRetries === 3, q.body.maxRetries);

  const hist = await get("/api/history");
  check("history now comes from the store, not files", hist.body.source === "db", hist.body.source);
  // The company-site posting (not_easy_apply) was passed over, not applied
  // to: it is reported on its own and kept out of the total.
  check("history shows the run with its counts", hist.body.runs?.[0]?.total === 2 && hist.body.runs?.[0]?.submitted === 1, hist.body.runs?.[0]);
  check("history reports the company-site posting separately", hist.body.runs?.[0]?.companySite === 1, hist.body.runs?.[0]?.companySite);

  const ev = await get("/api/applications/" + bad.id + "/events");
  check("events route answers for an owned application", ev.code === 200, ev.code);
  const missing = await get("/api/applications/999999/events");
  check("events route 404s for an application you do not own", missing.code === 404, missing.code);
} finally {
  srv.kill();
  try { fs.rmSync(DB, { force: true }); fs.rmSync(DB + "-wal", { force: true }); fs.rmSync(DB + "-shm", { force: true }); } catch {}
}

log("\n[DB API TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
