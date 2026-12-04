// Durable application store.
//
// Before this, the only record a run left behind was results_<user>_<ts>.json,
// written ONCE when the run finished. A restart at job 40 of 50 lost all 40,
// nothing stopped the next run re-applying to the same posting, and a failed
// application could never be retried because nothing remembered it failed.
//
// Three tables fix those three things: runs, applications (UNIQUE per
// user+client+job_url, carrying retry_count/status/last_error) and events (the
// step-level trail, including the selector that broke).
//
// Uses node:sqlite - built into Node, so no dependency and no native build.
// It needs --experimental-sqlite on Node 22 and is a no-op flag on Node 24;
// the Dockerfile passes it. If the module is missing anyway, EVERY function
// here becomes a no-op and the caller falls back to the old JSON files. A
// storage layer must never be the reason an application run cannot start.

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { createRequire } from "module";

const DB_PATH = process.env.APPDB_PATH || path.join(process.cwd(), "data", "applications.db");

let db = null;
let failReason = "";

// Statuses that mean the application is finished and must never be re-tried
// or re-applied to.
// already_applied: SmartApply said this Indeed account applied before.
const DONE = new Set(["submitted", "reached_submit_dryrun", "already_applied"]);
// Statuses that mean this posting is not applicable through the automation at
// all. Re-visiting one wastes a slot on a job that will fail the same way.
// job_closed: Indeed said the posting no longer takes applications.
const DEAD = new Set(["not_easy_apply", "no_apply_button", "job_closed"]);

export const MAX_RETRIES = Number(process.env.APPDB_MAX_RETRIES || 3);

function init() {
  if (db || failReason) return db;
  try {
    // Not a static import: on a Node without node:sqlite that would abort the
    // whole module graph, taking server.js down with it.
    const { DatabaseSync } = process.getBuiltinModule
      ? process.getBuiltinModule("node:sqlite")
      : createRequire(import.meta.url)("node:sqlite");
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec("PRAGMA journal_mode = WAL");   // survives an abrupt container kill
    db.exec("PRAGMA foreign_keys = ON");
    migrate();
    return db;
  } catch (e) {
    failReason = (e && e.message) || String(e);
    console.error("[db] SQLite unavailable, falling back to JSON files: " + failReason);
    return null;
  }
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id      TEXT,
      user        TEXT NOT NULL,
      client      TEXT NOT NULL,
      started_at  INTEGER NOT NULL,
      finished_at INTEGER,
      total       INTEGER NOT NULL DEFAULT 0,
      submitted   INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL DEFAULT 'running'
    );

    CREATE TABLE IF NOT EXISTS applications (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user            TEXT NOT NULL,
      client          TEXT NOT NULL,
      job_url         TEXT NOT NULL,
      job_title       TEXT,
      company         TEXT,
      source          TEXT,
      status          TEXT NOT NULL DEFAULT 'unknown',
      retry_count     INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      last_step       TEXT,
      last_selector   TEXT,
      screenshot_path TEXT,
      duration_ms     INTEGER,
      run_db_id       INTEGER,
      first_seen      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      UNIQUE(user, client, job_url)
    );

    CREATE TABLE IF NOT EXISTS events (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id  INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      ts              INTEGER NOT NULL,
      level           TEXT,
      step            TEXT,
      selector        TEXT,
      message         TEXT,
      screenshot_path TEXT
    );

    -- Everything typed into the Dashboard for one client, so the same person
    -- can be run again next week without filling the form in a second time.
    -- Keyed on the client NAME, which is what the operator types and what the
    -- Chrome profile directory is already derived from.
    CREATE TABLE IF NOT EXISTS clients (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user       TEXT NOT NULL,
      name       TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user, name)
    );

    CREATE INDEX IF NOT EXISTS idx_clients     ON clients(user, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_app_lookup  ON applications(user, client, status);
    CREATE INDEX IF NOT EXISTS idx_app_run     ON applications(run_db_id);
    CREATE INDEX IF NOT EXISTS idx_events_app  ON events(application_id, ts);
    CREATE INDEX IF NOT EXISTS idx_runs_user   ON runs(user, started_at DESC);
  `);
  // Added later: Claude's one-sentence explanation of a failed application.
  const appCols = db.prepare("PRAGMA table_info(applications)").all().map(c => c.name);
  if (!appCols.includes("ai_note")) db.exec("ALTER TABLE applications ADD COLUMN ai_note TEXT");
  // One sign-in code per client: the client types it on /c to sign in to
  // Indeed themselves, seeing nothing but the Indeed sign-in.
  db.exec(`
    CREATE TABLE IF NOT EXISTS client_access (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user       TEXT NOT NULL,
      client     TEXT NOT NULL,
      code       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      UNIQUE(user, client)
    );
  `);
}

// ------------------------------------------------------ client sign-in codes ---
// 8 characters from an alphabet without look-alikes (no 0/O, 1/I/L), shown as
// XXXX-XXXX: about 10^12 combinations, and the login page is rate limited.
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function newCode() {
  const bytes = crypto.randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s.slice(0, 4) + "-" + s.slice(4);
}
export function normalizeCode(c) {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s.length === 8 ? s.slice(0, 4) + "-" + s.slice(4) : "";
}
/** The client's sign-in code, created the first time it is asked for. */
export function accessCodeFor(user, client, { create = true } = {}) {
  if (!init() || !user || !client) return null;
  const name = String(client).trim();
  try {
    const row = db.prepare("SELECT code FROM client_access WHERE user = ? AND client = ?").get(user, name);
    if (row) return row.code;
    if (!create) return null;
    for (let i = 0; i < 5; i++) {
      try {
        const code = newCode();
        db.prepare("INSERT INTO client_access (user, client, code, created_at) VALUES (?, ?, ?, ?)").run(user, name, code, Date.now());
        return code;
      } catch {}   // a clash with another client's code: draw again
    }
  } catch (e) { console.error("[db] accessCodeFor: " + e.message); }
  return null;
}
/** A fresh code for the client; the old one stops working. */
export function renewAccessCode(user, client) {
  if (!init() || !user || !client) return null;
  try { db.prepare("DELETE FROM client_access WHERE user = ? AND client = ?").run(user, String(client).trim()); } catch {}
  return accessCodeFor(user, client);
}
/** { user, client } for a code, or null. */
export function clientForAccessCode(code) {
  const c = normalizeCode(code);
  if (!init() || !c) return null;
  try {
    const row = db.prepare("SELECT user, client FROM client_access WHERE code = ?").get(c);
    return row ? { user: row.user, client: row.client } : null;
  } catch (e) { console.error("[db] clientForAccessCode: " + e.message); return null; }
}

/** True when the store is usable. Callers keep their JSON fallback for false. */
export function available() {
  return !!init();
}

export function status() {
  return { available: available(), path: DB_PATH, error: failReason || null, maxRetries: MAX_RETRIES };
}

// ---------------------------------------------------------------- runs ---

/** Opens a run row. Returns its id, or null when the store is unavailable. */
export function startRun({ runId, user, client }) {
  if (!init()) return null;
  try {
    const r = db.prepare(
      "INSERT INTO runs (run_id, user, client, started_at, status) VALUES (?, ?, ?, ?, 'running')"
    ).run(runId || null, user, client, Date.now());
    return Number(r.lastInsertRowid);
  } catch (e) { console.error("[db] startRun: " + e.message); return null; }
}

/** Closes a run row. `status` is 'done', 'failed' or 'stopped'. */
export function finishRun(runDbId, { total = 0, submitted = 0, status: st = "done" } = {}) {
  if (!init() || !runDbId) return;
  try {
    db.prepare(
      "UPDATE runs SET finished_at = ?, total = ?, submitted = ?, status = ? WHERE id = ?"
    ).run(Date.now(), total, submitted, st, runDbId);
  } catch (e) { console.error("[db] finishRun: " + e.message); }
}

// -------------------------------------------------------- applications ---

/**
 * Upserts one application result. Safe to call repeatedly for the same job:
 * the UNIQUE(user, client, job_url) key turns a second call into an update and
 * bumps retry_count, which is what makes a later retry pass safe.
 * Returns the application row id.
 */
// A job cut off because the browser closed (Stop pressed, server restarted)
// did not fail - it was interrupted, is not counted, and is tried again.
const INTERRUPTED_RE = /target page, context or browser has been closed|browser has been closed|target closed|browser has disconnected/i;
export function normalStatus(status, error) {
  return status === "error" && INTERRUPTED_RE.test(String(error || "")) ? "interrupted" : status;
}
// Statuses left out of every total and success rate: company-site postings,
// jobs already applied to, closed postings, and interrupted ones.
export const NOT_COUNTED = ["not_easy_apply", "already_applied", "no_apply_button", "job_closed", "interrupted", "left_application_flow", "left_apply_flow"];

export function recordResult(user, runDbId, r) {
  if (!init() || !r || !r.url) return null;
  r = { ...r, status: normalStatus(r.status, r.error) };
  const now = Date.now();
  try {
    db.prepare(`
      INSERT INTO applications
        (user, client, job_url, job_title, company, source, status, retry_count,
         last_error, last_step, last_selector, screenshot_path, duration_ms,
         run_db_id, first_seen, updated_at, ai_note)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user, client, job_url) DO UPDATE SET
        status          = excluded.status,
        job_title       = COALESCE(excluded.job_title, applications.job_title),
        company         = COALESCE(excluded.company, applications.company),
        last_error      = excluded.last_error,
        last_step       = COALESCE(excluded.last_step, applications.last_step),
        last_selector   = COALESCE(excluded.last_selector, applications.last_selector),
        screenshot_path = COALESCE(excluded.screenshot_path, applications.screenshot_path),
        ai_note         = CASE WHEN excluded.status = applications.status
                               THEN COALESCE(excluded.ai_note, applications.ai_note)
                               ELSE excluded.ai_note END,
        duration_ms     = excluded.duration_ms,
        run_db_id       = excluded.run_db_id,
        -- A second sighting from a DIFFERENT run is a genuine retry. A repeat
        -- within the SAME run is just the end-of-run backstop re-recording
        -- what already streamed in, and must not inflate the count.
        -- ("IS" is SQLite's null-safe equality, so two NULL run ids match.)
        retry_count     = CASE WHEN applications.run_db_id IS excluded.run_db_id
                               THEN applications.retry_count
                               ELSE applications.retry_count + 1 END,
        updated_at      = excluded.updated_at
    `).run(
      user, r.client || "", r.url, r.jobTitle || null, r.company || null,
      r.source || null, r.status || "unknown", r.error || null,
      r.lastStep || null, r.lastSelector || null, r.screenshotPath || null,
      r.durationMs == null ? null : Number(r.durationMs), runDbId || null, now, now,
      r.aiNote || null
    );
    const row = db.prepare(
      "SELECT id FROM applications WHERE user = ? AND client = ? AND job_url = ?"
    ).get(user, r.client || "", r.url);
    return row ? Number(row.id) : null;
  } catch (e) { console.error("[db] recordResult: " + e.message); return null; }
}

/** Persists a whole run's results in ONE transaction. */
export function recordResults(user, runDbId, results) {
  if (!init() || !Array.isArray(results) || !results.length) return 0;
  let n = 0;
  try {
    db.exec("BEGIN");
    for (const r of results) { if (recordResult(user, runDbId, r)) n++; }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    console.error("[db] recordResults: " + e.message);
  }
  return n;
}

/** The step-level trail: which step, which selector, what broke. */
export function recordEvent(applicationId, { level, step, selector, message, screenshotPath } = {}) {
  if (!init() || !applicationId) return;
  try {
    db.prepare(
      "INSERT INTO events (application_id, ts, level, step, selector, message, screenshot_path) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(applicationId, Date.now(), level || "info", step || null, selector || null,
          message == null ? null : String(message).slice(0, 2000), screenshotPath || null);
  } catch (e) { console.error("[db] recordEvent: " + e.message); }
}

// ------------------------------------------------------------- queries ---

/**
 * Job URLs this client must NOT be sent to again: already applied, or dead
 * ends, or retried to exhaustion. Handed to the engine at run start, which is
 * what stops a second run re-applying to Tuesday's postings.
 */
export function appliedUrls(user, client, maxRetries = MAX_RETRIES) {
  if (!init()) return [];
  try {
    const done = [...DONE, ...DEAD];
    const marks = done.map(() => "?").join(",");
    return db.prepare(
      `SELECT job_url FROM applications
        WHERE user = ? AND client = ?
          AND (status IN (${marks}) OR retry_count >= ?)`
    ).all(user, client, ...done, maxRetries).map(r => r.job_url);
  } catch (e) { console.error("[db] appliedUrls: " + e.message); return []; }
}

/** Failed applications still inside the retry budget. */
export function retryQueue(user, { client, maxRetries = MAX_RETRIES, limit = 100 } = {}) {
  if (!init()) return [];
  try {
    const skip = [...DONE, ...DEAD];
    const marks = skip.map(() => "?").join(",");
    const args = [user];
    let sql = `SELECT id, client, job_url, job_title, company, source, status,
                      retry_count, last_error, last_step, last_selector, updated_at
                 FROM applications
                WHERE user = ? AND status NOT IN (${marks}) AND retry_count < ?`;
    // NOTE: the status marks bind before maxRetries, so build args in order.
    args.push(...skip, maxRetries);
    if (client) { sql += " AND client = ?"; args.push(client); }
    sql += " ORDER BY updated_at ASC LIMIT ?";
    args.push(limit);
    return db.prepare(sql).all(...args);
  } catch (e) { console.error("[db] retryQueue: " + e.message); return []; }
}

export function applications(user, { client, status: st, limit = 200 } = {}) {
  if (!init()) return [];
  try {
    const args = [user];
    let sql = "SELECT * FROM applications WHERE user = ?";
    if (client) { sql += " AND client = ?"; args.push(client); }
    if (st)     { sql += " AND status = ?"; args.push(st); }
    sql += " ORDER BY updated_at DESC LIMIT ?";
    args.push(limit);
    return db.prepare(sql).all(...args);
  } catch (e) { console.error("[db] applications: " + e.message); return []; }
}

export function eventsFor(applicationId, limit = 200) {
  if (!init()) return [];
  try {
    return db.prepare(
      "SELECT * FROM events WHERE application_id = ? ORDER BY ts ASC LIMIT ?"
    ).all(applicationId, limit);
  } catch (e) { console.error("[db] eventsFor: " + e.message); return []; }
}

/** Run history, shaped like the old file-scanning /api/history payload. */
export function history(user, limit = 20) {
  if (!init()) return [];
  try {
    return db.prepare(`
      SELECT r.id, r.run_id, r.client, r.started_at, r.finished_at, r.status,
             -- Company-site postings and jobs already applied to are passed
             -- over, not applied to: counted on their own, never in the total.
             (SELECT COUNT(*) FROM applications a WHERE a.run_db_id = r.id
                AND a.status NOT IN ('not_easy_apply','already_applied','no_apply_button','job_closed','interrupted','left_application_flow','left_apply_flow'))    AS total,
             (SELECT COUNT(*) FROM applications a WHERE a.run_db_id = r.id
                AND a.status IN ('submitted','reached_submit_dryrun'))       AS submitted,
             (SELECT COUNT(*) FROM applications a WHERE a.run_db_id = r.id
                AND a.status IN ('stuck_in_form','incomplete'))              AS stuck,
             (SELECT COUNT(*) FROM applications a WHERE a.run_db_id = r.id
                AND a.status IN ('not_easy_apply','already_applied','no_apply_button','job_closed','interrupted','left_application_flow','left_apply_flow'))        AS company_site
        FROM runs r
       WHERE r.user = ?
       ORDER BY r.started_at DESC
       LIMIT ?
    `).all(user, limit);
  } catch (e) { console.error("[db] history: " + e.message); return []; }
}

// ------------------------------------------------------------- clients ---
// The saved Dashboard form for a client. Chrome profiles under profiles/ keep
// the LOGIN; this keeps the typed answers, which were previously re-entered by
// hand on every run.

/** Creates or replaces the saved form for one client. */
export function saveClient(user, name, data) {
  if (!init() || !user || !name) return false;
  const clean = String(name).trim();
  if (!clean) return false;
  try {
    const now = Date.now();
    db.prepare(`
      INSERT INTO clients (user, name, data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user, name) DO UPDATE SET
        data = excluded.data,
        updated_at = excluded.updated_at
    `).run(user, clean, JSON.stringify(data || {}), now, now);
    accessCodeFor(user, clean);   // every saved client gets a sign-in code
    return true;
  } catch (e) { console.error("[db] saveClient: " + e.message); return false; }
}

/** The saved form for one client, or null. */
export function getClient(user, name) {
  if (!init() || !user || !name) return null;
  try {
    const row = db.prepare("SELECT name, data, updated_at FROM clients WHERE user = ? AND name = ?")
      .get(user, String(name).trim());
    if (!row) return null;
    let data = {};
    try { data = JSON.parse(row.data) || {}; } catch {}
    return { name: row.name, data, updatedAt: row.updated_at };
  } catch (e) { console.error("[db] getClient: " + e.message); return null; }
}

/** Saved client names, most recently updated first. */
/** Everything the Reports tab needs: every application row, and each client's
 *  gender / date of birth / state / location from their saved details. */
export function reportData(user) {
  if (!init() || !user) return null;
  try {
    const rows = db.prepare(
      "SELECT client, source, status, updated_at FROM applications WHERE user = ?"
    ).all(user).map(r => ({ client: r.client, source: r.source, status: r.status, at: r.updated_at }));
    const clients = db.prepare("SELECT name, data FROM clients WHERE user = ?").all(user).map(r => {
      let d = {}; try { d = JSON.parse(r.data) || {}; } catch {}
      return { name: r.name, gender: d.gender || "", dateOfBirth: d.dateOfBirth || "", state: d.state || "", location: d.location || "" };
    });
    return { rows, clients };
  } catch (e) { console.error("[db] reportData: " + e.message); return null; }
}

export function listClients(user, limit = 100) {
  if (!init() || !user) return [];
  try {
    return db.prepare(
      "SELECT name, updated_at FROM clients WHERE user = ? ORDER BY updated_at DESC LIMIT ?"
    ).all(user, limit).map(r => ({ name: r.name, updatedAt: r.updated_at }));
  } catch (e) { console.error("[db] listClients: " + e.message); return []; }
}

export function deleteClient(user, name) {
  if (!init() || !user || !name) return false;
  try {
    db.prepare("DELETE FROM clients WHERE user = ? AND name = ?").run(user, String(name).trim());
    db.prepare("DELETE FROM client_access WHERE user = ? AND client = ?").run(user, String(name).trim());
    return true;
  } catch (e) { console.error("[db] deleteClient: " + e.message); return false; }
}

/**
 * Everything one client has been through: counts by status, the most recent
 * applications, and their recent runs. Matched case-insensitively, because the
 * same person is often typed "Stone Leiker" one day and "Stone leiker" the next.
 */
export function clientResults(user, name, recent = 500) {
  if (!init() || !user || !name) return null;
  const n = String(name).trim().toLowerCase();
  try {
    const byStatus = db.prepare(
      "SELECT status, source, COUNT(*) AS n FROM applications WHERE user = ? AND lower(client) = ? GROUP BY status, source"
    ).all(user, n);
    const apps = db.prepare(
      "SELECT job_title, company, job_url, source, status, last_error, last_step, screenshot_path, ai_note, updated_at FROM applications " +
      "WHERE user = ? AND lower(client) = ? AND status NOT IN ('not_easy_apply','already_applied','no_apply_button','job_closed','interrupted','left_application_flow','left_apply_flow') ORDER BY updated_at DESC LIMIT ?"
    ).all(user, n, recent);
    const runs = db.prepare(`
      SELECT r.run_id, r.started_at, r.finished_at, r.status,
             (SELECT COUNT(*) FROM applications a WHERE a.run_db_id = r.id
                AND a.status NOT IN ('not_easy_apply','already_applied','no_apply_button','job_closed','interrupted','left_application_flow','left_apply_flow')) AS total,
             (SELECT COUNT(*) FROM applications a WHERE a.run_db_id = r.id
                AND a.status IN ('submitted','reached_submit_dryrun')) AS submitted
        FROM runs r WHERE r.user = ? AND lower(r.client) = ?
       ORDER BY r.started_at DESC LIMIT 5`).all(user, n);
    return { byStatus, recent: apps, runs };
  } catch (e) { console.error("[db] clientResults: " + e.message); return null; }
}

/** One-time import of the legacy results_<user>_<ts>.json files. */
export function importLegacyFiles(user, dir = process.cwd()) {
  if (!init()) return { runs: 0, applications: 0 };
  let runs = 0, apps = 0;
  try {
    const re = new RegExp("^results_" + user.replace(/[^a-zA-Z0-9_]/g, "") + "_(\\d+)\\.json$");
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(re);
      if (!m) continue;
      let rows;
      try { rows = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")); } catch { continue; }
      if (!Array.isArray(rows) || !rows.length) continue;
      const ts = Number(m[1]);
      const id = db.prepare(
        "INSERT INTO runs (run_id, user, client, started_at, finished_at, total, submitted, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'done')"
      ).run("legacy-" + ts, user, rows[0]?.client || "?", ts, ts, rows.length,
            rows.filter(r => r.status === "submitted").length);
      runs++;
      apps += recordResults(user, Number(id.lastInsertRowid), rows);
    }
  } catch (e) { console.error("[db] importLegacyFiles: " + e.message); }
  return { runs, applications: apps };
}
