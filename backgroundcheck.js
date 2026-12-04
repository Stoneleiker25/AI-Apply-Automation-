// Sex offender registry check (Offenders.io) for clients, before any job
// applications are sent for them.
//
// - Turned ON by setting OFFENDERS_IO_API_KEY. With no key the check is OFF
//   and nothing about starting a run changes.
// - Searches every US registry (all 50 states, DC, territories, tribal) by the
//   client's first + last name, then narrows by date of birth here.
// - A possible match never rejects anyone on its own: it becomes "review" and
//   automation stays blocked until an admin confirms it on the official state
//   registry and marks the client "cleared" (not the same person) or
//   "rejected". Offenders.io says its standard results must not be used alone
//   for eligibility decisions.
// - Fails closed: if the check cannot run (API down, bad key, partial
//   results), the client is blocked with status "error" until it runs.
//
// Results are kept in data/background_checks.json, next to applications.db
// (data/ is a persistent volume on the server).

import fs from "fs";
import path from "path";

const API_URL = "https://api.offenders.io/sexoffender";
const RECHECK_AFTER_DAYS = 30;          // an automatic "clear" is re-run after this
const MAX_RESULTS_PER_CALL = 50;        // Regular Search returns at most 50 records
const REQUEST_TIMEOUT_MS = 20000;

// Statuses
//   clear      no possible match found (automatic)
//   cleared    admin reviewed a possible match: not the same person
//   review     possible match - blocked until an admin decides
//   rejected   admin confirmed the match - blocked
//   error      the check could not run - blocked until it does
//   incomplete first + last name missing - blocked
export const ALLOWED_STATUSES = new Set(["clear", "cleared"]);

function apiKey() { return (process.env.OFFENDERS_IO_API_KEY || "").trim(); }
export function bgcEnabled() { return !!apiKey(); }
// Offenders.io testing keys return synthetic records only.
export function bgcTestMode() { return /^SSTest/i.test(apiKey()); }

// --- storage -----------------------------------------------------------------
function storePath() {
  return process.env.BACKGROUND_CHECK_STORE ||
    path.join(process.cwd(), "data", "background_checks.json");
}
function loadStore() {
  try { return JSON.parse(fs.readFileSync(storePath(), "utf8")) || {}; }
  catch { return {}; }
}
function saveStore(store) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
}
function recKey(user, clientKey) { return String(user) + "::" + String(clientKey); }

// --- input normalisation -----------------------------------------------------
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);
export function splitName(full) {
  const parts = String(full || "")
    .replace(/[^A-Za-zÀ-ɏ' -]/g, " ")
    .split(/\s+/).filter(Boolean);
  while (parts.length > 2 && SUFFIXES.has(parts[parts.length - 1].toLowerCase().replace(/\./g, ""))) parts.pop();
  if (parts.length < 2) return null;
  return { firstName: parts[0], lastName: parts[parts.length - 1] };
}

// Accepts YYYY-MM-DD (the dashboard's date input) or MM/DD/YYYY.
export function normDob(s) {
  const v = String(s || "").trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0");
  m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0");
  return "";
}

// --- matching ----------------------------------------------------------------
// A registry record is a POSSIBLE match for a client with a known DOB when any
// of its dates agrees at the precision the registry stored, or when it has no
// usable date at all (we cannot rule it out).
function recordDates(rec) {
  const out = [];
  if (rec.dob) out.push({ dob: rec.dob, precision: rec.dobPrecision || "exact" });
  for (const d of Array.isArray(rec.additionalDobs) ? rec.additionalDobs : []) {
    if (typeof d === "string") out.push({ dob: d, precision: "exact" });
    else if (d && d.dob) out.push({ dob: d.dob, precision: d.dobPrecision || d.precision || "exact" });
  }
  return out.filter(d => /^\d{4}/.test(String(d.dob)));
}
export function dobCouldMatch(rec, dob) {
  const dates = recordDates(rec);
  if (!dates.length) return true;
  return dates.some(d => {
    const iso = String(d.dob).slice(0, 10);
    if (d.precision === "year") return iso.slice(0, 4) === dob.slice(0, 4);
    if (d.precision === "year_month") return iso.slice(0, 7) === dob.slice(0, 7);
    return iso === dob;
  });
}

function slim(rec) {
  return {
    name: rec.name || [rec.firstName, rec.middleName, rec.lastName].filter(Boolean).join(" "),
    dob: rec.dob ? String(rec.dob).slice(0, 10) : null,
    dobPrecision: rec.dobPrecision || null,
    city: rec.city || null,
    state: rec.state || null,
    jurisdiction: rec.jurisdiction || null,
    crime: rec.crime ? String(rec.crime).slice(0, 500) : null,
    riskLevel: rec.riskLevel || null,
    offenderUrl: rec.offenderUrl || null,
    sources: Array.isArray(rec.sources) ? rec.sources.map(s => ({ name: s.name || s.id, url: s.url || null })).slice(0, 5) : [],
    uuid: rec.uuid || null,
    synthetic: Array.isArray(rec.sources) && rec.sources.some(s => s && s.id === "synthetic")
  };
}

// --- API ---------------------------------------------------------------------
const HTTP_ERRORS = {
  400: "Offenders.io rejected the search (bad or missing fields)",
  401: "Offenders.io API key is missing or invalid",
  403: "Offenders.io account or billing restriction",
  429: "Offenders.io usage or rate limit reached",
  503: "Offenders.io is temporarily unavailable"
};

// Overridable in tests.
let fetchImpl = (...a) => fetch(...a);
export function _setFetch(fn) { fetchImpl = fn; }

async function search(body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let r;
  try {
    r = await fetchImpl(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": apiKey() },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } catch (e) {
    throw new Error(e && e.name === "AbortError" ? "Offenders.io did not respond in time" : "Could not reach Offenders.io: " + (e && e.message));
  } finally { clearTimeout(timer); }
  let d = null;
  try { d = await r.json(); } catch {}
  if (!r.ok) {
    const msg = HTTP_ERRORS[r.status] || ("Offenders.io error (HTTP " + r.status + ")");
    throw new Error(msg + (d && d.message ? ": " + d.message : ""));
  }
  if (!d || !Array.isArray(d.offenders)) throw new Error("Offenders.io returned an unexpected response");
  // HTTP 200 can still carry errors, e.g. some registries failed to answer.
  if (Array.isArray(d.errors) && d.errors.length) {
    throw new Error("Offenders.io returned partial results: " + d.errors.map(e => e && (e.message || e.code)).join("; "));
  }
  return d.offenders;
}

// --- public API --------------------------------------------------------------
export function getCheck(user, clientKey) {
  return loadStore()[recKey(user, clientKey)] || null;
}

export function listChecks(user, { all = false } = {}) {
  const store = loadStore();
  return Object.values(store)
    .filter(r => all || r.user === user)
    .sort((a, b) => String(b.checkedAt || "").localeCompare(String(a.checkedAt || "")));
}

export function allowsApply(rec) { return !!rec && ALLOWED_STATUSES.has(rec.status); }

export function blockMessage(rec) {
  if (!rec) return "Sex offender check has not run for this client.";
  switch (rec.status) {
    case "review": return "Sex offender check: possible registry match for " + rec.name + ". An admin must confirm it on the official state registry and clear or reject this client before applying.";
    case "rejected": return "Sex offender check: " + rec.name + " was rejected by an admin. Applications are blocked.";
    case "error": return "Sex offender check could not run (" + (rec.error || "unknown error") + "). Applications are blocked until it runs - try again shortly.";
    case "incomplete": return "Sex offender check needs the client's first AND last name.";
    default: return "Sex offender check status: " + rec.status;
  }
}

// Run (or reuse) the check for one client. Never throws: failures are stored
// as status "error" so the run stays blocked.
export async function runCheck({ user, clientKey, name, dob, force = false }) {
  if (!bgcEnabled()) return { status: "off" };
  const k = recKey(user, clientKey);
  const store = loadStore();
  const prev = store[k];
  const dobN = normDob(dob);
  const sameInputs = prev && prev.name === String(name).trim() && (prev.dob || "") === dobN;

  // A rejection sticks to the client, whatever is typed later.
  if (prev && prev.status === "rejected") return prev;
  // Human decisions and open reviews hold while the name and DOB are unchanged.
  if (sameInputs && !force && (prev.status === "cleared" || prev.status === "review")) return prev;
  if (sameInputs && !force && prev.status === "clear" &&
      Date.now() - Date.parse(prev.checkedAt) < RECHECK_AFTER_DAYS * 86400000) return prev;

  const rec = {
    user: String(user), clientKey: String(clientKey), name: String(name).trim(), dob: dobN,
    checkedAt: new Date().toISOString(), testMode: bgcTestMode(),
    status: "error", matches: [], searched: 0, note: null, error: null
  };
  const nm = splitName(name);
  if (!nm) {
    rec.status = "incomplete";
  } else {
    try {
      // history:true - name searches otherwise only cover records updated in
      // the past year. DOB is NOT sent here, because the API then drops
      // records that have no stored DOB; it is applied below instead.
      let offenders = await search({ ...nm, history: true });
      // Regular Search caps at 50. For a common name, a second search WITH the
      // DOB makes sure an exact-DOB record is not cut off by the cap.
      if (offenders.length >= MAX_RESULTS_PER_CALL && dobN) {
        rec.capped = true;
        const more = await search({ ...nm, dob: dobN, history: true });
        const seen = new Set(offenders.map(o => o.uuid).filter(Boolean));
        for (const o of more) if (!o.uuid || !seen.has(o.uuid)) offenders.push(o);
      } else if (offenders.length >= MAX_RESULTS_PER_CALL) {
        rec.capped = true;
      }
      rec.searched = offenders.length;
      const possible = dobN ? offenders.filter(o => dobCouldMatch(o, dobN)) : offenders;
      rec.matches = possible.slice(0, 25).map(slim);
      rec.matchCount = possible.length;
      rec.status = possible.length ? "review" : "clear";
      if (!dobN && possible.length) rec.note = "No date of birth on the dashboard, so every registry record with this name counts as a possible match. Add the client's date of birth to narrow it.";
    } catch (e) {
      rec.status = "error";
      rec.error = String(e && e.message || e).slice(0, 300);
    }
  }
  store[k] = rec;
  saveStore(store);
  return rec;
}

// Admin decision on a check: "cleared" (not the same person), "rejected"
// (confirmed match) or "reset" (forget the result; the next start re-checks).
export function decideCheck({ user, clientKey, decision, by, note }) {
  const k = recKey(user, clientKey);
  const store = loadStore();
  const rec = store[k];
  if (!rec) throw new Error("No check on file for this client.");
  if (decision === "reset") { delete store[k]; saveStore(store); return null; }
  if (decision !== "cleared" && decision !== "rejected") throw new Error("Decision must be cleared, rejected or reset.");
  rec.status = decision;
  rec.decidedBy = String(by || "");
  rec.decidedAt = new Date().toISOString();
  rec.decisionNote = note ? String(note).slice(0, 500) : null;
  store[k] = rec;
  saveStore(store);
  return rec;
}
