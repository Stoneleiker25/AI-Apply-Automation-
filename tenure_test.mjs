// Live (Darin Murphy, Green Cleaning DFW): "How long did you work at your most
// recent job?" -> "No prior work history", though his latest job ran
// 08/2011-09/2013. The answer now comes from Employment History.
import { __testables as E } from "./automation.js";
let fails = 0;
const check = (n, c, x) => { console.log((c ? "  PASS " : "  FAIL ") + n + (x !== undefined ? " -> " + JSON.stringify(x) : "")); if (!c) fails++; };
const PR = { employmentHistory: "Caterpillar Co | Welder | 08/2011-09/2013\nBath Iron Works | Welder | 12/2010-08/2011" };
check("08/2011-09/2013 is 26 months", E.tenureMonths(PR) === 26, E.tenureMonths(PR));
const opts = ["No prior work history", "Less than 6 months", "6 months - 1 year", "1-2 years", "2-5 years", "5+ years"];
check('picks "2-5 years"', E.decideAnswer("How long did you work at your most recent job?", opts, PR) === "2-5 years", E.decideAnswer("How long did you work at your most recent job?", opts, PR));
check('"How long have you been at your current employer?" also recognised', E.decideAnswer("How long have you been at your current employer?", opts, PR) === "2-5 years");
check('"Less than 1 year" for 6 months', E.tenureOptionIndex(["Less than 1 year", "1-3 years", "3+ years"], 6) === 0);
check('"3+ years" for 40 months', E.tenureOptionIndex(["Less than 1 year", "1-3 years", "3+ years"], 40) === 2);
check("never picks 'No prior work history'", E.tenureOptionIndex(["No prior work history"], 26) === -1);
check("no history -> no rule", E.tenureMonths({}) === null);
console.log(fails ? "\n" + fails + " FAILED" : "\nALL PASS");
process.exit(fails ? 1 : 0);
