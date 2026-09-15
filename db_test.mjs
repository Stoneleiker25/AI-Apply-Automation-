process.env.APPDB_PATH = "C:/Users/stone/AppData/Local/Temp/claude/dbtest_" + Date.now() + ".db";
const db = await import("./db.js");
let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };

check("store is available", db.available(), db.status().path.split(/[\/]/).pop());

const run1 = db.startRun({ runId: "r1", user: "stone", client: "alex" });
check("startRun returns an id", typeof run1 === "number" && run1 > 0, run1);

// A run: one submitted, one hard error, one not-easy-apply.
const A = { client: "alex", url: "https://indeed.com/j/AAA", jobTitle: "Forklift", status: "submitted", durationMs: 1200 };
const B = { client: "alex", url: "https://indeed.com/j/BBB", jobTitle: "Picker", status: "error", error: "click timeout", lastStep: "Continue", lastSelector: "button[data-x]" };
const C = { client: "alex", url: "https://indeed.com/j/CCC", jobTitle: "Driver", status: "not_easy_apply" };
check("recordResults persists 3", db.recordResults("stone", run1, [A,B,C]) === 3);
db.finishRun(run1, { total: 3, submitted: 1, status: "done" });

// Dedup: submitted + dead-end are skipped, the retryable failure is NOT.
const skip = db.appliedUrls("stone", "alex");
check("submitted URL is skipped", skip.includes(A.url));
check("not_easy_apply URL is skipped", skip.includes(C.url));
check("retryable failure is NOT skipped", !skip.includes(B.url), skip.length);

// Retry queue
const q = db.retryQueue("stone", { client: "alex" });
check("retry queue holds exactly the failure", q.length === 1 && q[0].job_url === B.url, q.map(r=>r.job_url));
check("failure kept its selector", q[0].last_selector === "button[data-x]", q[0].last_selector);
check("retry_count starts at 0", q[0].retry_count === 0);

// Re-recording the SAME run's results (the end-of-run backstop after each
// result already streamed in) must NOT look like a retry.
db.recordResults("stone", run1, [A,B,C]);
const bSame = db.applications("stone", { client: "alex" }).find(r => r.job_url === B.url);
check("same-run re-record does not inflate retry_count", bSame.retry_count === 0, bSame.retry_count);
check("same-run re-record creates no duplicate", db.applications("stone", { client: "alex" }).length === 3);

// Re-attempt the failure -> retry_count increments, no duplicate row
const run2 = db.startRun({ runId: "r2", user: "stone", client: "alex" });
db.recordResult("stone", run2, { ...B, status: "error", error: "second failure" });
const all = db.applications("stone", { client: "alex" });
check("no duplicate row for the same URL", all.length === 3, all.length);
const bRow = all.find(r => r.job_url === B.url);
check("retry_count incremented to 1", bRow.retry_count === 1, bRow.retry_count);
check("last_error updated", bRow.last_error === "second failure", bRow.last_error);

// Exhaust the budget -> URL becomes skippable. Each attempt is its own run,
// which is what a genuine retry looks like.
const run3 = db.startRun({ runId: "r3", user: "stone", client: "alex" });
db.recordResult("stone", run3, { ...B, status: "error" });
const run4 = db.startRun({ runId: "r4", user: "stone", client: "alex" });
db.recordResult("stone", run4, { ...B, status: "error" });
const bRow2 = db.applications("stone", { client: "alex" }).find(r => r.job_url === B.url);
check("retry_count now at the max (3)", bRow2.retry_count === 3, bRow2.retry_count);
check("exhausted URL is now skipped", db.appliedUrls("stone", "alex").includes(B.url));
check("exhausted URL leaves the retry queue", db.retryQueue("stone", { client: "alex" }).length === 0);

// Events
const appId = db.recordResult("stone", run2, B);
db.recordEvent(appId, { level: "error", step: "Continue", selector: "button[data-x]", message: "not visible" });
const evs = db.eventsFor(appId);
check("event stored with step + selector", evs.length === 1 && evs[0].selector === "button[data-x]", evs[0] && evs[0].step);

// Isolation between users and clients
check("another user sees nothing", db.appliedUrls("chris", "alex").length === 0);
check("another client sees nothing", db.appliedUrls("stone", "bob").length === 0);

// History
const h = db.history("stone");
check("history lists every run, newest first", h.length === 4 && h[0].run_id === "r4", h.map(r => r.run_id));
check("history counts submitted", h.find(r => r.run_id === "r1").submitted === 1);

console.log("\n[DB STORE TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
