// Container-level memory monitor. Enabled ONLY when MEMWATCH=1 is set as a
// real environment variable (e.g. in the Render dashboard). When disabled,
// importing this module does nothing — no interval, no reads, no output.
// Reads cgroup and /proc files directly: no dependencies, ~1-2ms per tick.

import fs from "fs";

const MB = (b) => Math.round(b / 1048576);

function readNum(p) {
  try {
    const v = fs.readFileSync(p, "ascii").trim();
    return v === "max" ? null : Number(v);
  } catch { return null; }
}

function readStatKey(p, key) {
  try {
    for (const line of fs.readFileSync(p, "ascii").split("\n")) {
      if (line.startsWith(key + " ")) return Number(line.slice(key.length + 1));
    }
  } catch {}
  return null;
}

// cgroup v2 first, then v1. Returns null when neither exists (non-Linux).
function containerMem() {
  let current = readNum("/sys/fs/cgroup/memory.current");
  if (current !== null) {
    return {
      current,
      limit: readNum("/sys/fs/cgroup/memory.max"),
      inactiveFile: readStatKey("/sys/fs/cgroup/memory.stat", "inactive_file") || 0
    };
  }
  current = readNum("/sys/fs/cgroup/memory/memory.usage_in_bytes");
  if (current !== null) {
    const limit = readNum("/sys/fs/cgroup/memory/memory.limit_in_bytes");
    return {
      current,
      // v1 reports a huge sentinel value when unlimited
      limit: limit && limit < 2 ** 60 ? limit : null,
      inactiveFile: readStatKey("/sys/fs/cgroup/memory/memory.stat", "total_inactive_file") || 0
    };
  }
  return null;
}

// Sum VmRSS per process name so Chrome's many processes show as one group.
function processGroups() {
  const groups = {};
  let pids;
  try { pids = fs.readdirSync("/proc").filter(d => /^\d+$/.test(d)); } catch { return []; }
  for (const pid of pids) {
    try {
      const s = fs.readFileSync("/proc/" + pid + "/status", "ascii");
      const name = (s.match(/^Name:\t?\s*(.+)$/m) || [])[1];
      const rss = Number((s.match(/^VmRSS:\t?\s*(\d+) kB$/m) || [])[1]);
      if (!name || !rss) continue;
      const g = groups[name] || (groups[name] = { name, count: 0, rssKb: 0 });
      g.count++;
      g.rssKb += rss;
    } catch {} // process exited mid-scan
  }
  return Object.values(groups).sort((a, b) => b.rssKb - a.rssKb);
}

let peak = 0;

function tick() {
  const lines = ["-------- CONTAINER MEMORY --------"];
  const mem = containerMem();
  if (mem) {
    if (mem.current > peak) peak = mem.current;
    const workingSet = Math.max(0, mem.current - mem.inactiveFile);
    lines.push("Used: " + MB(mem.current) + " MB" + (mem.limit ? " / " + MB(mem.limit) + " MB limit" : ""));
    lines.push("Working Set: " + MB(workingSet) + " MB");
    lines.push("Peak Used: " + MB(peak) + " MB");
  } else {
    lines.push("cgroup memory stats unavailable on this host");
  }
  const top = processGroups().slice(0, 5);
  if (top.length) {
    lines.push("Top processes:");
    for (const g of top) {
      lines.push("  " + g.name + " x" + g.count + ": " + Math.round(g.rssKb / 1024) + " MB");
    }
  }
  lines.push("----------------------------------");
  console.log(lines.join("\n"));
}

if (process.env.MEMWATCH === "1") {
  console.log("[contmem] container memory monitor enabled (every 30s)");
  tick();
  setInterval(tick, 30000).unref();
}
