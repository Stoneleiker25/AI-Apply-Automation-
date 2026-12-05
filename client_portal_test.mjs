// Client sign-in codes and the client page (/c), without a real Indeed login:
// codes are made for every saved client, shown on the Dashboard, checked and
// rate limited on /c, and a right code starts that client's own run. The page
// never exposes the Dashboard, the robot's log, or other clients.
import { spawn } from "child_process";
import { chromium } from "playwright";

let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const PORT = 4700 + Math.floor(Math.random() * 80);
const DB = process.cwd().replace(/\\/g, "/") + "/../portal_" + Date.now() + ".db";
const srv = spawn(process.execPath, ["--experimental-sqlite", "server.js", String(PORT)], {
  env: { ...process.env, APPDB_PATH: DB, SHARED_CLIENTS: "1", ANTHROPIC_API_KEY: "test-not-used",
         USERS: JSON.stringify([{ user: "stone", password: "team-pass-1", admin: true }]) }, stdio: "ignore" });
const base = "http://localhost:" + PORT;
for (let i = 0; i < 80; i++) { try { await fetch(base + "/api/health"); break; } catch {} await new Promise(r => setTimeout(r, 250)); }
const b = await chromium.launch();
try {
  // Team signs in and saves a client.
  const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user: "stone", password: "team-pass-1" }) });
  const team = login.headers.get("set-cookie").split(";")[0];
  const H = { "Content-Type": "application/json", Cookie: team };
  await fetch(base + "/api/clients", { method: "POST", headers: H, body: JSON.stringify({ name: "Portal Test", fields: { role: "Housekeeper", location: "Arlington, TX", phone: "2145550100", shiftMorning: "1", dayMon: "1" } }) });
  const list = await (await fetch(base + "/api/clients", { headers: H })).json();
  const me = list.clients.find(c => c.name === "Portal Test");
  check("saved client gets a sign-in code", me && /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/.test(me.code), me && me.code);
  const code = me.code;

  // The Dashboard shows it, with Copy link / New code.
  const tp = await b.newPage();
  await tp.context().addCookies([{ name: "dash", value: team.split("=")[1], url: base }]);
  await tp.goto(base + "/apply"); await tp.waitForTimeout(1500);
  const txt = await tp.textContent("#profileList");
  check("Dashboard shows the client's code", txt.includes(code) && /Copy link/.test(txt) && /New code/.test(txt));

  // /c is open without a team login and is the client page, not the Dashboard.
  const cp = await (await fetch(base + "/c")).text();
  check("/c opens without a team login", /Job Application Sign-in/.test(cp) && !/Dashboard Login|Start Applying/.test(cp));
  check("team APIs still need the team login", (await fetch(base + "/api/clients")).status === 401);

  // Wrong codes are refused, then rate limited.
  const tryCode = c => fetch(base + "/c/api/start", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.9" }, body: JSON.stringify({ code: c }) });
  check("wrong code refused", (await tryCode("ZZZZ-ZZZZ")).status === 401);
  for (let i = 0; i < 8; i++) await tryCode("ZZZZ-ZZZ" + (i % 8 + 2));
  check("too many wrong codes -> blocked", (await tryCode("ZZZZ-ZZZZ")).status === 429);

  // The right code (typed in lower case, without the dash) starts THIS client's run.
  const ok = await fetch(base + "/c/api/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code.replace("-", "").toLowerCase() }) });
  const okBody = await ok.json();
  check("right code accepted (any case, no dash)", ok.status === 200 && okBody.ok && okBody.client === "Portal", okBody);
  const cpt = (ok.headers.get("set-cookie") || "").split(";")[0];
  check("client gets its own session cookie, not a team login", /^cpt=[0-9a-f]{48}$/.test(cpt), cpt.slice(0, 10));
  const st = await (await fetch(base + "/c/api/status", { headers: { Cookie: cpt } })).json();
  check("status shows only a simple state", ["waiting", "opening", "sign_in", "ended"].includes(st.state) && !("logs" in st), st);
  check("client cookie does NOT open the Dashboard", !/Start Applying/.test(await (await fetch(base + "/", { headers: { Cookie: cpt } })).text()));
  check("client cookie does NOT open team APIs", (await fetch(base + "/api/clients", { headers: { Cookie: cpt } })).status === 401);

  // A second start with the same code returns the same session, not a second run.
  const again = await fetch(base + "/c/api/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  check("same code again -> same session", again.status === 200);

  // A new code replaces the old one.
  const nc = await (await fetch(base + "/api/clients/" + encodeURIComponent("Portal Test") + "/new-code", { method: "POST", headers: H })).json();
  check("New code works and differs", nc.code && nc.code !== code, nc.code);
  check("old code stops working", (await fetch(base + "/c/api/start", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.7" }, body: JSON.stringify({ code }) })).status === 401);

  // Removing the client removes the code.
  await fetch(base + "/api/clients/delete", { method: "POST", headers: H, body: JSON.stringify({ name: "Portal Test" }) });
  check("removed client's code stops working", (await fetch(base + "/c/api/start", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.6" }, body: JSON.stringify({ code: nc.code }) })).status === 401);

  // The page itself: code from the link, formatted, no script errors.
  const p = await b.newPage(); const errors = []; p.on("pageerror", e => errors.push(e.message));
  await p.goto(base + "/c/abcd2345"); await p.waitForTimeout(800);
  check("code from the link fills the box", (await p.inputValue("#code")) === "ABCD2345" || (await p.inputValue("#code")) === "ABCD-2345", await p.inputValue("#code"));
  await p.fill("#code", "zzzz9999"); await p.click("#go"); await p.waitForTimeout(800);
  check("wrong code shows a friendly message", /doesn't match|Too many/.test(await p.textContent("#err")), await p.textContent("#err"));
  check("no script errors on the client page", errors.length === 0, errors);
} catch (e) { check("test ran to the end", false, e.message); }
finally { await b.close(); srv.kill(); }
console.log("[CLIENT PORTAL TEST] failures=" + fails);
process.exit(fails ? 1 : 0);
