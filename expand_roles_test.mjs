// Similar roles: only when still short after widening; only new postings;
// stops once there are enough; a failed suggestion never breaks the run.
import { __testables as E } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const job = (id, ea = true) => ({ url: "https://www.indeed.com/viewjob?jk=" + id, title: "Job " + id, easyApply: ea });
const many = (p, n, ea = true) => Array.from({ length: n }, (_, i) => job(p + i, ea));

async function run(start, goal, roles, byRole, suggestThrows) {
  const jobs = [...start], asked = [], logs = []; let suggested = 0;
  await E.expandRoles(jobs, { goal, terms: ["Housekeeper"], log: m => logs.push(m),
    suggest: async () => { suggested++; if (suggestThrows) throw new Error("network down"); return roles; },
    search: async (role, keepNew) => { asked.push(role); return (byRole[role] || []).filter(keepNew); } });
  return { jobs, asked, logs, suggested };
}

let r = await run(many("a", 20), 10, ["Janitor"], { Janitor: many("j", 5) });
check("enough jobs -> Claude is not even asked", r.suggested === 0 && r.asked.length === 0);

r = await run(many("a", 4), 20, ["Room Attendant", "Janitor", "Laundry Attendant"],
  { "Room Attendant": [...many("a", 4), ...many("r", 6)], Janitor: many("j", 20), "Laundry Attendant": many("l", 5) });
check("short -> searches similar roles in order", JSON.stringify(r.asked) === '["Room Attendant","Janitor"]', r.asked);
check("stops once there are enough (Laundry Attendant not needed)", !r.asked.includes("Laundry Attendant"));
check("only new postings added", r.jobs.length === 4 + 6 + 20, r.jobs.length);
check("each added posting remembers its similar role", r.jobs.filter(j => j.similarRole === "Janitor").length === 20);
check("the log names the similar roles", r.logs.some(l => /also searching similar roles: Room Attendant, Janitor, Laundry Attendant/.test(l)), r.logs[0]);

r = await run(many("a", 2), 20, [], {});
check("no suggestions -> nothing searched", r.asked.length === 0 && r.jobs.length === 2);

r = await run(many("a", 2), 20, ["X"], {}, true);
check("suggestion failure is logged, run continues", r.jobs.length === 2 && r.logs.some(l => /Could not get similar roles/.test(l)), r.logs);

console.log("[EXPAND ROLES TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
