// Guadalupe's Dashboard: "Skipped 2" were postings with no apply button, and 3
// of "Did not go through 5" were jobs cut off when the browser closed (Stop /
// restart). Neither is a failed application: both are now "not counted".
import * as db from "./db.js";
let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
check("browser-closed error -> interrupted", db.normalStatus("error", "page.waitForTimeout: Target page, context or browser has been closed") === "interrupted");
check("a real error stays an error", db.normalStatus("error", "Timeout 30000ms exceeded") === "error");
check("submitted untouched", db.normalStatus("submitted", "") === "submitted");
for (const s of ["no_apply_button", "interrupted", "not_easy_apply", "already_applied", "job_closed", "left_application_flow", "left_apply_flow"]) check(s + " is not counted", db.NOT_COUNTED.includes(s));
check("abandoned is still counted (it really did not go through)", !db.NOT_COUNTED.includes("abandoned_no_draft_support"));
console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASS");
process.exit(fails ? 1 : 0);
