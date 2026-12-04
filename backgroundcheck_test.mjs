// Sex offender check (backgroundcheck.js) against a mocked Offenders.io API.
// Run: node backgroundcheck_test.mjs
import assert from "assert";
import os from "os";
import path from "path";
process.env.BACKGROUND_CHECK_STORE = path.join(os.tmpdir(), "bgc_store_test_" + Date.now() + ".json");
process.env.OFFENDERS_IO_API_KEY = "live_fake_key";
import fs from "fs";
try { fs.unlinkSync(process.env.BACKGROUND_CHECK_STORE); } catch {}
const m = await import("./backgroundcheck.js");
let calls = [], reply;
m._setFetch(async (url, opts) => { calls.push(JSON.parse(opts.body)); assert.equal(opts.headers["X-API-Key"], "live_fake_key"); return reply(JSON.parse(opts.body)); });
const ok = (offenders, extra={}) => ({ ok: true, status: 200, json: async () => ({ offenders, ...extra }) });
const rec = (dob, prec="exact", more={}) => ({ name: "John Smith", firstName: "John", lastName: "Smith", dob: dob && dob + "T00:00:00.000Z", dobPrecision: prec, state: "TX", crime: "X", offenderUrl: "https://x/1", uuid: Math.random()+"", sources: [{id:"tx",name:"TX DPS",url:"https://tx"}], ...more });
let n = 0; const t = (name, fn) => fn().then(() => { n++; console.log("ok  " + name); });

await t("no records -> clear, history:true, no dob sent", async () => {
  reply = () => ok([]); calls = [];
  const r = await m.runCheck({ user: "u", clientKey: "a", name: "Ann Lee", dob: "1990-01-02" });
  assert.equal(r.status, "clear"); assert.equal(calls[0].history, true); assert.equal(calls[0].dob, undefined);
  assert.deepEqual([calls[0].firstName, calls[0].lastName], ["Ann", "Lee"]);
});
await t("clear is cached (no second API call)", async () => {
  calls = []; const r = await m.runCheck({ user: "u", clientKey: "a", name: "Ann Lee", dob: "1990-01-02" });
  assert.equal(r.status, "clear"); assert.equal(calls.length, 0);
});
await t("same name, different DOB -> clear", async () => {
  reply = () => ok([rec("1975-03-04")]);
  const r = await m.runCheck({ user: "u", clientKey: "b", name: "John Smith", dob: "1990-01-02" });
  assert.equal(r.status, "clear"); assert.equal(r.searched, 1);
});
await t("exact DOB match -> review with slim match", async () => {
  reply = () => ok([rec("1990-01-02"), rec("1975-03-04")]);
  const r = await m.runCheck({ user: "u", clientKey: "c", name: "John A. Smith Jr.", dob: "01/02/1990" });
  assert.equal(r.status, "review"); assert.equal(r.matches.length, 1); assert.equal(r.matches[0].dob, "1990-01-02"); assert.equal(r.dob, "1990-01-02");
  assert.deepEqual([calls.at(-1).firstName, calls.at(-1).lastName], ["John", "Smith"]);
  assert.ok(!m.allowsApply(r));
});
await t("year precision / year_month / no dob / additionalDobs", async () => {
  reply = () => ok([rec("1990-06-01","year"), rec("1990-01-30","year_month"), rec(null), rec("1950-01-01","exact",{additionalDobs:["1990-01-02"]}), rec("1991-01-02","year")]);
  const r = await m.runCheck({ user: "u", clientKey: "d", name: "John Smith", dob: "1990-01-02" });
  assert.equal(r.matchCount, 4);
});
await t("no client DOB -> any name hit is review with note", async () => {
  reply = () => ok([rec("1975-03-04")]);
  const r = await m.runCheck({ user: "u", clientKey: "e", name: "John Smith", dob: "" });
  assert.equal(r.status, "review"); assert.ok(r.note);
});
await t("401 -> error, blocked; error re-runs next time", async () => {
  reply = () => ({ ok: false, status: 401, json: async () => ({ code: 401, message: "Invalid API key" }) });
  const r = await m.runCheck({ user: "u", clientKey: "f", name: "Zed Q", dob: "" });
  assert.equal(r.status, "error"); assert.match(r.error, /invalid/i); assert.ok(!m.allowsApply(r));
  reply = () => ok([]); calls = [];
  const r2 = await m.runCheck({ user: "u", clientKey: "f", name: "Zed Q", dob: "" });
  assert.equal(r2.status, "clear"); assert.equal(calls.length, 1);
});
await t("200 with errors[] -> error (fail closed)", async () => {
  reply = () => ok([], { errors: [{ code: 424, message: "Some requests failed" }] });
  const r = await m.runCheck({ user: "u", clientKey: "g", name: "Amy Fox", dob: "" });
  assert.equal(r.status, "error");
});
await t("network failure -> error", async () => {
  reply = () => { throw new Error("ECONNRESET"); };
  const r = await m.runCheck({ user: "u", clientKey: "h", name: "Amy Fox", dob: "" });
  assert.equal(r.status, "error"); assert.match(r.error, /reach/);
});
await t("one-word name -> incomplete, no API call", async () => {
  calls = []; const r = await m.runCheck({ user: "u", clientKey: "i", name: "Cher", dob: "" });
  assert.equal(r.status, "incomplete"); assert.equal(calls.length, 0);
});
await t("capped at 50 with DOB -> second call with dob, merged", async () => {
  calls = [];
  reply = (b) => b.dob ? ok([rec("1990-01-02")]) : ok(Array.from({length:50}, () => rec("1960-01-01")));
  const r = await m.runCheck({ user: "u", clientKey: "j", name: "John Smith", dob: "1990-01-02" });
  assert.equal(calls.length, 2); assert.equal(calls[1].dob, "1990-01-02"); assert.equal(r.status, "review"); assert.equal(r.matchCount, 1); assert.ok(r.capped);
});
await t("review holds without re-calling; admin clear allows; cleared holds", async () => {
  calls = []; let r = await m.runCheck({ user: "u", clientKey: "c", name: "John A. Smith Jr.", dob: "01/02/1990" });
  assert.equal(r.status, "review"); assert.equal(calls.length, 0);
  r = m.decideCheck({ user: "u", clientKey: "c", decision: "cleared", by: "boss", note: "different person" });
  assert.ok(m.allowsApply(r));
  r = await m.runCheck({ user: "u", clientKey: "c", name: "John A. Smith Jr.", dob: "01/02/1990" });
  assert.equal(r.status, "cleared"); assert.equal(calls.length, 0);
});
await t("cleared is redone when DOB changes", async () => {
  reply = () => ok([rec("1991-01-02")]);
  const r = await m.runCheck({ user: "u", clientKey: "c", name: "John A. Smith Jr.", dob: "1991-01-02" });
  assert.equal(r.status, "review");
});
await t("rejected sticks even if name/DOB change or force", async () => {
  m.decideCheck({ user: "u", clientKey: "c", decision: "rejected", by: "boss" });
  calls = [];
  const r = await m.runCheck({ user: "u", clientKey: "c", name: "John Smith", dob: "2000-01-01", force: true });
  assert.equal(r.status, "rejected"); assert.equal(calls.length, 0); assert.ok(!m.allowsApply(r));
});
await t("reset forgets; users are separate; listChecks filters", async () => {
  m.decideCheck({ user: "u", clientKey: "c", decision: "reset", by: "boss" });
  assert.equal(m.getCheck("u", "c"), null);
  assert.equal(m.getCheck("other", "a"), null);
  assert.ok(m.listChecks("u").length > 0); assert.equal(m.listChecks("nobody").length, 0);
  assert.ok(m.listChecks("nobody", { all: true }).length > 0);
});
await t("bad decision rejected", async () => {
  assert.throws(() => m.decideCheck({ user: "u", clientKey: "a", decision: "approve" }));
});
await t("no key -> off", async () => {
  delete process.env.OFFENDERS_IO_API_KEY;
  assert.equal(m.bgcEnabled(), false);
  assert.equal((await m.runCheck({ user: "u", clientKey: "z", name: "A B" })).status, "off");
});
console.log("\nALL " + n + " TESTS PASSED");
