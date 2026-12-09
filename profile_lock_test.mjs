// A Chrome profile lock left by an earlier server start (old container =
// other hostname, or a dead process) is cleared before Chrome launches; a lock
// held by a Chrome that is still running here is kept. Linux only (the server).
import fs from "fs";
import os from "os";
import path from "path";
import { clearStaleProfileLock } from "./automation.js";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
if (process.platform === "win32") { console.log("Linux only - skipped on Windows\nALL PASSED"); process.exit(0); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plock-"));
const lock = path.join(dir, "SingletonLock");
const put = target => {
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) fs.rmSync(path.join(dir, f), { force: true });
  fs.symlinkSync(target, lock); fs.symlinkSync("12345", path.join(dir, "SingletonCookie")); fs.symlinkSync("/tmp/x/SingletonSocket", path.join(dir, "SingletonSocket"));
};
const has = f => { try { fs.lstatSync(path.join(dir, f)); return true; } catch { return false; } };

put("bde2e3c042c5-869");
check("lock from another computer (old container) is cleared", clearStaleProfileLock(dir) === true && !has("SingletonLock") && !has("SingletonCookie") && !has("SingletonSocket"));
put(os.hostname() + "-999999");
check("lock from a process here that is no longer running is cleared", clearStaleProfileLock(dir) === true && !has("SingletonLock"));
put(os.hostname() + "-" + process.pid);
check("lock held by a live process here is KEPT", clearStaleProfileLock(dir) === false && has("SingletonLock"));
fs.rmSync(dir, { recursive: true, force: true });
check("no profile / no lock: nothing to do", clearStaleProfileLock(path.join(os.tmpdir(), "no-such-profile-xyz")) === false);
console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASSED");
process.exit(fails ? 1 : 0);
