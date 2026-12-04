// Smart widening: the client's own area first; 25, then 50 miles only when
// there are too few Easy Apply postings to fill the run. Fake searches stand
// in for Indeed so every case is checked without the network.
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const job = (id, ea = true) => ({ url: "https://www.indeed.com/viewjob?jk=" + id + "&from=x", title: "Job " + id, easyApply: ea });
const many = (prefix, n, ea = true) => Array.from({ length: n }, (_, i) => job(prefix + i, ea));

async function run(start, current, goal, byMiles) {
  const jobs = [...start], asked = [], logs = [];
  await E.widenSearch(jobs, { goal, location: "Arlington, TX", current, log: m => logs.push(m),
    search: async (miles, keepNew) => { asked.push(miles); return (byMiles[miles] || []).filter(keepNew); } });
  return { jobs, asked, logs };
}

// Enough nearby: no widening at all.
let r = await run(many("a", 12), 0, 10, { 50: many("f", 5) });
check("enough jobs nearby -> stays in the area", r.asked.length === 0 && r.jobs.length === 12, r.asked);

// Empty distance (Indeed's ~25-mile default) with too few -> widens to 50 only.
r = await run(many("a", 9), 0, 50, { 25: many("x", 5), 50: [...many("a", 9), ...many("b", 20)] });
check("empty distance widens to 50 (not 25 again)", JSON.stringify(r.asked) === "[50]", r.asked);
check("only NEW postings are added (no repeats)", r.jobs.length === 29, r.jobs.length);
check("the log says why it widened", r.logs.some(l => /Only 9 Easy Apply job\(s\).*widening the search to 50 miles/.test(l)), r.logs[0]);

// A 10-mile client with too few -> 25, then 50.
r = await run(many("a", 3), 10, 30, { 25: many("b", 10), 50: many("c", 30) });
check("10-mile client widens to 25, then 50", JSON.stringify(r.asked) === "[25,50]", r.asked);

// Stops widening as soon as the goal is reached.
r = await run(many("a", 3), 10, 10, { 25: many("b", 10), 50: many("c", 30) });
check("stops at 25 once there are enough", JSON.stringify(r.asked) === "[25]", r.asked);

// Already searching 50 miles: nothing further.
r = await run(many("a", 2), 50, 30, { 50: many("c", 30) });
check("a 50-mile client is never widened further", r.asked.length === 0, r.asked);

// Postings without Easy Apply do not count towards the goal.
r = await run([...many("a", 5), ...many("n", 40, false)], 0, 20, { 50: many("b", 20) });
check("company-site postings do not stop the widening", JSON.stringify(r.asked) === "[50]", r.asked);

// The distance override is only active during the widened search.
let seenMiles = null;
await E.withRadius(50, async () => { seenMiles = E.radiusMiles(); });
check("search uses the widened distance", seenMiles === 50, seenMiles);
check("distance goes back afterwards", E.radiusMiles() === 0, E.radiusMiles());

console.log("[WIDEN SEARCH TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
