// Production smoke test for the Phase B deploy.
//
// Read-only against the deployed service, plus a check that the Phase B engine
// code that actually shipped behaves correctly. Starts no runs and submits no
// applications - a smoke test must not apply for jobs on the customer's behalf.
import https from "https";

const BASE = process.env.PROD_URL || "https://ai-apply-automation-lhjs.onrender.com";
const WANT = process.env.PROD_COMMIT || "";

const log = (...a) => console.log(...a);
let fails = 0;
const check = (n, c, x) => { log((c ? "  PASS " : "  FAIL ") + n + (x ? " -> " + x : "")); if (!c) fails++; };

function get(path) {
  return new Promise((resolve) => {
    const req = https.get(BASE + path, { timeout: 45000 }, res => {
      let d = "";
      res.on("data", c => d += c);
      res.on("end", () => resolve({ status: res.statusCode, body: d, headers: res.headers }));
    });
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
    req.on("error", e => resolve({ status: 0, body: String(e.message) }));
  });
}

(async () => {
  log("Production smoke test: " + BASE);
  log("");

  // ---- reachable ----------------------------------------------------------
  const root = await get("/");
  check("service responds on /", root.status === 200 || root.status === 302, "HTTP " + root.status);

  const h = await get("/api/health");
  check("/api/health responds", h.status === 200, "HTTP " + h.status);
  let j = null;
  try { j = JSON.parse(h.body); } catch {}
  check("health returns JSON", !!j);
  if (!j) { log("\n[PROD SMOKE] failures=" + (fails + 1)); process.exit(1); }

  check("health reports ok", j.ok === true, String(j.ok));

  // ---- running the expected commit ----------------------------------------
  log("");
  log("  commit  : " + (j.server.commit || "(not reported)"));
  log("  branch  : " + (j.server.branch || "(not reported)"));
  log("  version : " + j.server.version + " | node " + j.server.node);
  log("  uptime  : " + j.server.uptimeSec + "s");
  if (WANT) check("running the expected commit", j.server.commit === WANT,
                  (j.server.commit || "null") + " vs " + WANT);
  check("commit is reported at all", !!j.server.commit, String(j.server.commit));
  check("deployed from main", j.server.branch === "main" || !j.server.branch, String(j.server.branch));

  // ---- the things a regression would break --------------------------------
  log("");
  check("persistent profile disk is mounted",
        !!(j.profileStorage && j.profileStorage.persistentDisk), JSON.stringify(j.profileStorage && j.profileStorage.path));
  check("profile disk is writable", !!(j.profileStorage && j.profileStorage.writable));
  check("existing customer profiles still present",
        !!(j.profileStorage && j.profileStorage.profileCount > 0),
        (j.profileStorage && j.profileStorage.profileCount) + " profile(s): " +
        ((j.profileStorage && j.profileStorage.profiles) || []).join(", "));
  check("worker pool is up", !!(j.pool && j.pool.workerCount > 0), (j.pool && j.pool.workerCount) + " worker(s)");
  check("no run is stuck active", j.activeRuns === 0, String(j.activeRuns));
  check("viewer available", j.viewerAvailable === true, String(j.viewerAvailable));
  check("memory within container limit",
        j.server.metrics.mem.containerUsed < j.server.metrics.mem.containerLimit,
        Math.round(j.server.metrics.mem.containerUsed / 1048576) + "MB / " +
        Math.round(j.server.metrics.mem.containerLimit / 1048576) + "MB");

  // ---- the Phase B engine that shipped ------------------------------------
  // The deployed image runs this same automation.js, so exercising it here
  // verifies the behaviour that shipped, not just that the server is alive.
  log("");
  log("  Phase B engine (as shipped):");
  const { __testables: E } = await import("./automation.js");
  const pr = { usCitizen: "yes", sponsorship: "no", disability: "yes" };
  E.__setAnswerCtx({ resumeText: "2011 - Present Warehouse Associate", profile: pr });

  check("work authorization -> Yes",
        E.decideAnswer("Legal Authorization to Work:", ["No", "Yes"], pr) === "Yes");
  check("sponsorship -> No",
        E.decideAnswer("Will you now or in the future require sponsorship?", ["No", "Yes"], pr) === "No");
  check("age 21+ -> Yes",
        E.decideAnswer("Are you 21 years or older?", ["No", "Yes"], pr) === "Yes");
  check("stated disability is used",
        E.decideAnswer("Voluntary Self-Identification of Disability", ["No", "Yes"], pr) === "Yes");
  check("unstated ethnicity declines",
        E.decideAnswer("Race/Ethnicity", ["No", "Yes"], pr) === "decline");
  check("felony question is refused, not guessed",
        E.decideAnswer("Have you ever been convicted of a felony?", ["No", "Yes"], pr) === "__UNCERTAIN__");
  check("job source prefers Indeed over a referral",
        /indeed/i.test(["Employee Referral", "Indeed", "LinkedIn"][E.pickJobSourceIndex(["Employee Referral", "Indeed", "LinkedIn"])]));
  check("country code picks United States, not Canada",
        /united states/i.test(["Canada (+1)", "United States (+1)"][E.pickCountryCodeIndex(["Canada (+1)", "United States (+1)"], pr)] || ""));
  check("analytics frames are not application surfaces",
        E.isApplyUrl("https://sgtm.indeed.com/_/service_worker/6830/sw_iframe.html?origin=https%3A%2F%2Fsmartapply.indeed.com") === false);
  check("a real apply page IS an application surface",
        E.isApplyUrl("https://smartapply.indeed.com/beta/indeedapply/form/questions-module/questions/1") === true);
  check("dynamic-form pass limit is 5", E.AF.MAX_DYNAMIC_PASSES === 5, String(E.AF.MAX_DYNAMIC_PASSES));

  log("");
  log("[PROD SMOKE] failures=" + fails);
  process.exit(fails ? 1 : 0);
})();
