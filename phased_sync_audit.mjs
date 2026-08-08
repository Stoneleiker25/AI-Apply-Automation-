// Dashboard / server.js / automation.js synchronization audit.
//
// The Dashboard profile is meant to be the ONLY source of truth for applicant
// data. This checks that claim mechanically rather than by reading: it extracts
// every profile field each layer actually mentions and cross-references them,
// so a field the automation reads but nobody can set, or a Dashboard input that
// reaches nothing, shows up as a fact instead of an assumption.
//
// Read-only. Parses source; runs nothing.
import fs from "fs";

const log = (...a) => console.log(...a);
const AUTO = fs.readFileSync("automation.js", "utf8");
const SERVER = fs.readFileSync("server.js", "utf8");

// ---------------------------------------------------------------- extract ---

// Fields automation.js reads off the applicant profile. It reaches the profile
// through several names, so all of them count.
function automationFields(src) {
  const out = new Map();          // field -> sample of how it is read
  const pats = [
    /\bpr\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /\bprofile\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /\b_pr\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /\bcl\.profile\.([A-Za-z_][A-Za-z0-9_]*)/g
  ];
  for (const re of pats) {
    let m;
    while ((m = re.exec(src))) {
      const f = m[1];
      if (!out.has(f)) {
        const line = src.slice(0, m.index).split("\n").length;
        out.set(f, line);
      }
    }
  }
  // Fields read through a lookup table - `for (const f of CHAIN[intent]) pr[f]`
  // - are invisible to the patterns above, so every one of them would be
  // reported as an orphan the automation never reads. Pick the names out of the
  // table itself.
  const chain = src.match(/const CHAIN = \{[\s\S]*?\n  \};/);
  if (chain) {
    const line = src.slice(0, src.indexOf(chain[0])).split("\n").length;
    let m2; const re2 = /["']([A-Za-z_][A-Za-z0-9_]*)["']/g;
    while ((m2 = re2.exec(chain[0]))) if (!out.has(m2[1])) out.set(m2[1], line);
    const keys = chain[0].match(/^\s{4}([A-Za-z_][A-Za-z0-9_]*):/gm) || [];
    for (const k of keys) { const n = k.trim().replace(":", ""); if (!out.has(n)) out.set(n, line); }
  }
  return out;
}

// The object the Dashboard posts to /api/start.
function dashboardProfileFields(src) {
  const i = src.indexOf("profile: {");
  if (i < 0) return new Map();
  let depth = 0, j = src.indexOf("{", i), end = j;
  for (; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (!depth) { end = j; break; } }
  }
  const body = src.slice(src.indexOf("{", i) + 1, end);
  const out = new Map();
  let m; const re = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/gm;
  while ((m = re.exec(body))) out.set(m[1], src.slice(0, i).split("\n").length);
  return out;
}

// Dashboard form controls, by element id.
function dashboardInputIds(src) {
  const out = new Set();
  let m;
  const re = /<(?:input|select|textarea)[^>]*\bid=["']([A-Za-z0-9_-]+)["']/g;
  while ((m = re.exec(src))) out.add(m[1]);
  return out;
}

// Which ids the Dashboard reads when it builds the profile.
// The Dashboard declares many at once - `const a = f('x'), b = f('y'), ...` -
// so anchoring on const/let/var only catches the first of each line and reports
// every other field as having no input. Match every `name = f('id')` pair.
function dashboardReadIds(src) {
  const out = new Map();          // varName -> id
  let m;
  const re = /([A-Za-z0-9_]+)\s*=\s*f\(['"]([A-Za-z0-9_-]+)['"]\)/g;
  while ((m = re.exec(src))) out.set(m[1], m[2]);
  return out;
}

// How the Dashboard maps ids into profile keys: `fieldName: varName`.
function profileKeyToVar(src) {
  const i = src.indexOf("profile: {");
  if (i < 0) return new Map();
  let depth = 0, j = src.indexOf("{", i), end = j;
  for (; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") { depth--; if (!depth) { end = j; break; } }
  }
  const body = src.slice(src.indexOf("{", i) + 1, end);
  const out = new Map();
  let m; const re = /([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z0-9_]+)\s*[,}\n]/g;
  while ((m = re.exec(body))) out.set(m[1], m[2]);
  return out;
}

// Does server.js persist and restore the profile?
function serverProfileHandling(src) {
  return {
    acceptsFromRequest: /const\s*\{[^}]*\bprofile\b[^}]*\}\s*=\s*req\.body/.test(src),
    passesToClient: /profile:\s*profile\s*\|\|\s*\{\}/.test(src),
    savesToDisk: /saveProfile|writeFileSync[^\n]*profile/i.test(src),
    loadsFromDisk: /loadProfile|readFileSync[^\n]*profile/i.test(src),
    returnedByApi: /\/api\/(client|profile)s?\b/.test(src)
  };
}

// automation.js accepts several spellings for the same concept -
// `pr.linkedin || pr.linkedinUrl || pr.linkedin_url`. Those alternates are not
// missing fields: setting any ONE of them satisfies the whole group. Counting
// them separately turns a handful of real gaps into a scary, useless number.
function aliasGroups(src) {
  const groups = [];
  // The first term is often wrapped too - `raw(pr.willingToRelocate) ||
  // raw(pr.relocate)` - and anchoring on a bare `pr.` missed the whole chain,
  // reporting settable fields' aliases as unreachable.
  const re = /(?:raw\(|yesNoOrNull\()?(?:pr|profile|_pr)\.([A-Za-z0-9_]+)\)?(?:\s*\|\|\s*(?:raw\(|yesNoOrNull\()?(?:pr|profile|_pr)\.([A-Za-z0-9_]+)\)?)+/g;
  let m;
  while ((m = re.exec(src))) {
    const names = (m[0].match(/(?:pr|profile|_pr)\.([A-Za-z0-9_]+)/g) || [])
      .map(x => x.split(".")[1]);
    if (names.length > 1) groups.push(new Set(names));
  }
  // Merge groups that overlap, so a chain split across two expressions joins up.
  const merged = [];
  for (const g of groups) {
    const hit = merged.find(m2 => [...g].some(x => m2.has(x)));
    if (hit) for (const x of g) hit.add(x);
    else merged.push(new Set(g));
  }
  return merged;
}

// Values baked into automation.js that ought to come from the profile.
function hardcodedApplicantValues(src) {
  const finds = [];
  const rules = [
    [/val\s*=\s*"Indeed"/g, '"Indeed" as the job source'],
    [/\|\|\s*"20"/g, '"20" as a salary/rate fallback'],
    [/\|\|\s*"N\/A"/g, '"N/A" as a required-field fallback'],
    [/new Date\(\)[^\n]*getFullYear\(\)/g, "today's date built inline"],
    [/return\s+"Yes";/g, 'a hardcoded "Yes" answer'],
    [/return\s+"No";/g, 'a hardcoded "No" answer']
  ];
  for (const [re, what] of rules) {
    const n = (src.match(re) || []).length;
    if (n) finds.push({ what, count: n });
  }
  return finds;
}

// ------------------------------------------------------------------ audit ---
const autoFields = automationFields(AUTO);
const dashProfile = dashboardProfileFields(SERVER);
const inputIds = dashboardInputIds(SERVER);
const readIds = dashboardReadIds(SERVER);
const keyToVar = profileKeyToVar(SERVER);
const server = serverProfileHandling(SERVER);

// Fields automation reads that are NOT applicant data (run plumbing, job info).
const NOT_PROFILE = new Set([
  "company", "name", "title", "url", "source", "status", "reason", "durationMs",
  "timestamp", "jobTitle", "client", "profile", "length", "map", "filter",
  "forEach", "push", "slice", "join", "some", "every", "find", "toLowerCase",
  "trim", "split", "replace", "includes", "test", "exec", "match"
]);

const applicantFields = [...autoFields.keys()].filter(f => !NOT_PROFILE.has(f)).sort();

log("DASHBOARD / SERVER / AUTOMATION SYNCHRONIZATION AUDIT");
log("=====================================================");
log("");
log("The Dashboard profile is the intended single source of truth for applicant");
log("data. Each field below is traced through every layer.");
log("");

log("server.js profile plumbing");
for (const [k, v] of Object.entries(server))
  log("  " + (v ? "OK   " : "MISS ") + k);
log("");

// ---- the trace table -------------------------------------------------------
const rows = [];
for (const f of applicantFields) {
  const inDash = dashProfile.has(f);
  const varName = keyToVar.get(f);
  const inputId = varName ? readIds.get(varName) : null;
  const hasInput = inputId ? inputIds.has(inputId) : false;
  rows.push({ field: f, inDash, inputId: inputId || "", hasInput, autoLine: autoFields.get(f) });
}

const pad = (s, n) => String(s).padEnd(n);
log("Fields automation.js reads from the applicant profile");
log("  " + pad("field", 26) + pad("dashboard UI", 14) + pad("posted", 8) + pad("server", 8) + "automation");
for (const r of rows) {
  log("  " + pad(r.field, 26) +
      pad(r.hasInput ? "#" + r.inputId : (r.inDash ? "(no input)" : "MISSING"), 14) +
      pad(r.inDash ? "yes" : "NO", 8) +
      pad(server.passesToClient ? "pass" : "NO", 8) +
      "line " + r.autoLine);
}
log("");

// ---- findings --------------------------------------------------------------
const missing = rows.filter(r => !r.inDash);
const noInput = rows.filter(r => r.inDash && !r.hasInput);
const orphans = [...dashProfile.keys()].filter(f => !autoFields.has(f)).sort();

log("FINDINGS");
log("--------");
log("");
// Split the missing list into concepts that are genuinely unreachable and
// spellings that a settable sibling already covers.
const groups = aliasGroups(AUTO);
const settable = new Set(rows.filter(r => r.inDash).map(r => r.field));
const coveredByAlias = new Set();
for (const g of groups) if ([...g].some(x => settable.has(x)))
  for (const x of g) if (!settable.has(x)) coveredByAlias.add(x);

const trulyMissing = missing.filter(r => !coveredByAlias.has(r.field));

log("1. Fields the automation reads that the Dashboard never sends");
log("   " + trulyMissing.length + " genuinely unreachable, " +
    coveredByAlias.size + " covered by a settable alias");
log("");
// Collapse the unreachable list into CONCEPTS. "dateOfBirth / dob / birthDate /
// birthdate" is one thing a user would add to the Dashboard, not four, and the
// concept count is the number that tells them how much work this actually is.
const unreachable = new Set(trulyMissing.map(r => r.field));
const concepts = [];
for (const g of groups) {
  const members = [...g].filter(x => unreachable.has(x));
  if (members.length) { concepts.push(members); members.forEach(x => unreachable.delete(x)); }
}
for (const f of unreachable) concepts.push([f]);
concepts.sort((a, b) => a[0].localeCompare(b[0]));

log("   1a. GENUINELY UNREACHABLE - no spelling of these can be set");
log("       " + concepts.length + " concept(s), " + trulyMissing.length + " field name(s)");
if (!concepts.length) log("       none");
for (const c of concepts) {
  const line = trulyMissing.find(r => r.field === c[0]);
  log("       - " + pad(c[0], 22) + (c.length > 1 ? "(also " + c.slice(1).join(", ") + ")" : "") +
      (line ? "   automation.js:" + line.autoLine : ""));
}
log("");
log("   1b. Alternate spellings, satisfied by a field that IS settable (" + coveredByAlias.size + ")");
if (!coveredByAlias.size) log("       none");
for (const g of groups) {
  const s = [...g].filter(x => settable.has(x));
  const u = [...g].filter(x => !settable.has(x));
  if (s.length && u.length) log("       " + pad(s.join(", "), 22) + " also accepts: " + u.join(", "));
}
log("");

log("2. Fields the Dashboard sends that no input populates (" + noInput.length + ")");
if (!noInput.length) log("   none");
for (const r of noInput) log("   - " + r.field);
log("");

log("3. Orphan fields - sent by the Dashboard, never read by the automation (" + orphans.length + ")");
if (!orphans.length) log("   none");
for (const f of orphans) log("   - " + f);
log("");

log("4. Hardcoded applicant values in automation.js");
const hard = hardcodedApplicantValues(AUTO);
if (!hard.length) log("   none");
for (const h of hard) log("   - " + pad(h.count + "x", 6) + h.what);
log("");

log("SUMMARY");
log("  profile fields traced ............ " + rows.length);
log("  genuinely unreachable ............ " + trulyMissing.length);
log("  alternate spellings (covered) .... " + coveredByAlias.size);
log("  dashboard fields with no input ... " + noInput.length);
log("  orphan fields .................... " + orphans.length);
log("");
log(trulyMissing.length === 0
  ? "  The Dashboard can set every concept the automation reads."
  : "  The Dashboard CANNOT set " + trulyMissing.length + " concept(s) the automation reads.");

process.exit(0);
