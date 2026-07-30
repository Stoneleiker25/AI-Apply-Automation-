import { chromium } from "playwright";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const profileName = "stone_leiker";
const userDataDir = path.join(__dirname, "profiles", profileName);

const report = { timestamp: new Date().toISOString(), steps: [], findings: {} };

function addStep(name, status, details) {
  report.steps.push({ name, status, details });
  console.log("[" + status.toUpperCase() + "] " + name);
}

let browser = null;
try {
  addStep("Launch browser with profile", "start");
  browser = await chromium.launchPersistentContext(userDataDir, { headless: false, slowMo: 50 });
  addStep("Browser ready", "success");

  const page = await browser.newPage();

  addStep("Go to SimplyHired", "start");
  await page.goto("https://www.simplyhired.com/search?q=software+engineer&l=US", {
    waitUntil: "domcontentloaded",
    timeout: 20000
  });
  await page.waitForTimeout(2000);
  addStep("Search page loaded", "success");

  addStep("Find Quick Apply job", "start");
  const jobLinks = await page.$$("h2 a[href*='\''/job/'\'']");
  addStep("Found " + jobLinks.length + " jobs", "info");

  let jobFound = false;
  for (let i = 0; i < Math.min(jobLinks.length, 15) && !jobFound; i++) {
    const href = await jobLinks[i].getAttribute("href");
    const fullUrl = href.startsWith("http") ? href : "https://www.simplyhired.com" + href;
    
    await page.goto(fullUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForTimeout(500);

    const quickApplyBtn = await page.$("a[data-testid='\''viewJobHeaderFooterApplyButton'\'']");
    if (quickApplyBtn) {
      const btnText = await quickApplyBtn.textContent();
      if (btnText && btnText.includes("Quick Apply")) {
        jobFound = true;
        addStep("Found Quick Apply: " + fullUrl.substring(0, 60), "success");
        
        addStep("Click Quick Apply", "start");
        await quickApplyBtn.click();
        await page.waitForTimeout(3000);
        addStep("Clicked", "success");

        const authModal = await page.$("[data-testid='\''applyGateSignUpButton'\'']");
        addStep("Auth modal: " + (authModal ? "YES" : "NO"), authModal ? "info" : "success");

        await page.waitForTimeout(3000);
        const currentUrl = page.url();
        addStep("Current URL: " + currentUrl.substring(0, 100), "info");

        const analysis = await page.evaluate(() => {
          return {
            formFound: !!document.querySelector("form"),
            inputs: document.querySelectorAll("input").length,
            selects: document.querySelectorAll("select").length,
            radios: document.querySelectorAll("input[type='\''radio'\'']").length,
            buttons: document.querySelectorAll("button").length,
            fileInputs: document.querySelectorAll("input[type='\''file'\'']").length,
            title: document.title
          };
        });

        addStep("Form analysis", "success", analysis);
        report.findings.formAnalysis = analysis;

        const patterns = {
          "HTML Form": analysis.formFound,
          "Text Inputs": analysis.inputs > 0,
          "Radio Questions": analysis.radios > 0,
          "Select Dropdowns": analysis.selects > 0,
          "File Upload": analysis.fileInputs > 0,
          "Submit Buttons": analysis.buttons > 0
        };

        console.log("\nPattern Match Results:");
        let allMatch = true;
        for (const [p, found] of Object.entries(patterns)) {
          console.log("  [" + (found ? "YES" : "NO") + "] " + p);
          if (!found) allMatch = false;
        }

        if (allMatch) {
          console.log("\n*** RECOMMENDATION: 100% CODE REUSE FEASIBLE ***");
          report.findings.recommendation = "100% code reuse possible";
        } else {
          console.log("\n*** RECOMMENDATION: SOME MODIFICATIONS NEEDED ***");
          report.findings.recommendation = "May need modifications";
        }

        break;
      }
    }
  }

  if (!jobFound) throw new Error("No Quick Apply found");

  await browser.close();
  fs.writeFileSync("smartapply_analysis.json", JSON.stringify(report, null, 2));
  console.log("\nReport saved to smartapply_analysis.json");

} catch (err) {
  console.error("ERROR: " + err.message);
  if (browser) await browser.close();
  process.exit(1);
}
