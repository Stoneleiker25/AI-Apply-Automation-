import { chromium } from "playwright";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const profileName = "stone_leiker";
const userDataDir = path.join(__dirname, "profiles", profileName);

console.log("[TEST] Starting Smart Apply verification");

let browser = null;
try {
  console.log("[1] Launching browser with profile: stone_leiker");
  browser = await chromium.launchPersistentContext(userDataDir, { headless: false });
  const page = await browser.newPage();

  console.log("[2] Going to SimplyHired search page...");
  await page.goto("https://www.simplyhired.com/search?q=software+engineer&l=US", {
    waitUntil: "domcontentloaded",
    timeout: 20000
  });
  await page.waitForTimeout(2000);

  console.log("[3] Finding Quick Apply job...");
  const jobLinks = await page.$$("h2 a[href*='/job/']");
  let found = false;

  for (let i = 0; i < Math.min(jobLinks.length, 10) && !found; i++) {
    const href = await jobLinks[i].getAttribute("href");
    const url = href.startsWith("http") ? href : "https://www.simplyhired.com" + href;
    
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForTimeout(500);

    const btn = await page.$("a[data-testid='viewJobHeaderFooterApplyButton']");
    if (btn && (await btn.textContent()).includes("Quick Apply")) {
      found = true;
      console.log("[4] Found it! Clicking Quick Apply...");
      await btn.click();
      await page.waitForTimeout(3000);

      const authModal = await page.$('[data-testid="applyGateSignUpButton"]');
      console.log("[5] Auth modal present: " + !!authModal);

      const analysis = await page.evaluate(() => {
        return {
          url: window.location.href.substring(0, 100),
          hasForm: !!document.querySelector("form"),
          inputs: document.querySelectorAll("input").length,
          selects: document.querySelectorAll("select").length,
          radios: document.querySelectorAll("input[type='radio']").length,
          buttons: document.querySelectorAll("button").length,
          fileInputs: document.querySelectorAll("input[type='file']").length
        };
      });

      console.log("[6] Form analysis:");
      for (const [key, val] of Object.entries(analysis)) {
        console.log("    " + key + ": " + val);
      }

      fs.writeFileSync("smartapply_analysis.json", JSON.stringify(analysis, null, 2));
      console.log("[7] Analysis saved!");
      break;
    }
  }

  if (!found) console.log("No Quick Apply found");

  await browser.close();
  console.log("[DONE]");

} catch (err) {
  console.error("ERROR: " + err.message);
  if (browser) await browser.close();
  process.exit(1);
}
