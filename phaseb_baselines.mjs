// Regenerates the A/B baselines the probes compare against.
//
// Each probe measures a specific change, so each needs the engine as it was
// immediately BEFORE that change - not HEAD, which now contains all of them and
// would compare a fix against itself. Run this after committing:
//
//   node phaseb_baselines.mjs
//
// The generated files are gitignored: they are copies of committed history.
import { execSync } from "child_process";
import fs from "fs";

const BASELINES = [
  { file: "phaseb_prephaseb_engine.mjs", ref: "8849303",
    why: "last commit before Phase B - for phaseb_probe.mjs (dynamic forms)" },
  { file: "phaseb_preaq_engine.mjs", ref: "380a080",
    why: "before the age / country-code fixes - for phaseb_answer_quality_probe.mjs" },
  { file: "phaseb_baseline_engine.mjs", ref: "372b356",
    why: "before the high-stakes audit - for phaseb_highstakes_probe.mjs" },
  { file: "phaseb_preselfid_engine.mjs", ref: "895a7bd",
    why: "before the self-identification fix - for phaseb_selfid_probe.mjs" },
  { file: "phasec_preagree_engine.mjs", ref: "238c396",
    why: "before the agreement/consent work - for phasec_agreement_probe.mjs" }
];

let bad = 0;
for (const b of BASELINES) {
  try {
    const src = execSync("git show " + b.ref + ":automation.js", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    fs.writeFileSync(b.file, src);
    console.log("  wrote " + b.file.padEnd(32) + " from " + b.ref + "  (" + b.why + ")");
  } catch (e) {
    console.log("  FAILED " + b.file + " from " + b.ref + ": " + String(e.message).slice(0, 100));
    bad++;
  }
}
console.log(bad ? "\n" + bad + " baseline(s) could not be generated" : "\nall baselines regenerated");
process.exit(bad ? 1 : 0);
