// Read-only: lists what Indeed's My Jobs shows as APPLIED, so an unintended
// submission can be confirmed rather than guessed at. Clicks nothing.
import { chromium } from "playwright";

const PROFILE_DIR = process.env.SH_PROFILE || "profiles/stone_leiker";
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false, channel: "chrome", viewport: { width: 1280, height: 900 },
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run"]
  });
  const pg = ctx.pages()[0] || await ctx.newPage();
  try {
    for (const url of ["https://myjobs.indeed.com/applied", "https://myjobs.indeed.com/saved"]) {
      await pg.goto(url, { timeout: 60000, waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(5000);
      const txt = await pg.evaluate(() => (document.body.innerText || "").slice(0, 3000)).catch(() => "");
      console.log("\n=========== " + url + " ===========");
      console.log(txt.split("\n").filter(l => l.trim()).slice(0, 45).join("\n"));
    }
  } catch (e) { console.log("error: " + e.message); }
  finally { await ctx.close().catch(() => {}); }
  process.exit(0);
})();
