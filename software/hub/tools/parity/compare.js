// Replay recordings through both the JavaScript hub and the on-board C++ tracker against every test layout,
// and report whether they agree exactly.
//   npm run parity                         generated scenarios, samples/ and recordings/
//   npm run parity -- path/to/a.jsonl ...  specific recordings
import fs from "node:fs";
import path from "node:path";
import { LAYOUTS } from "./layouts.js";
import { ROOT, buildCpp, runCpp, runJs, diff } from "./parity.js";
import { writeScenarios } from "./synthetic.js";

let files = process.argv.slice(2);
if (!files.length) {
  files.push(...writeScenarios());
  for (const dir of ["samples", "recordings"]) {
    const d = path.join(ROOT, dir);
    if (fs.existsSync(d)) files.push(...fs.readdirSync(d).filter((f) => f.endsWith(".jsonl")).sort().map((f) => path.join(d, f)));
  }
}
const bin = buildCpp();
let failed = 0;
for (const file of files) {
  for (const layout of LAYOUTS) {
    const js = await runJs(file, layout), cpp = runCpp(bin, file, layout), d = diff(js, cpp);
    if (d) failed++;
    const label = `${path.basename(file)} × ${layout.name}`.padEnd(42);
    console.log(`${d ? "DIFF" : "ok  "}  ${label} ${String(js.visits.length).padStart(4)} visits, occupied ${(js.occupiedMs / 60000).toFixed(1)} min${d ? `\n      ${d}` : ""}`);
  }
}
console.log(failed ? `\n${failed} mismatch(es)` : "\nC++ and JavaScript agree on every recording and layout.");
process.exit(failed ? 1 : 0);
