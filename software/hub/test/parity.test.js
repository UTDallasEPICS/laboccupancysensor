// The on-board C++ tracker (esphome/components/presence) must reach exactly the same visits and occupied time
// as the hub's JavaScript tracker. Replays the published sample and the generated edge-case scenarios against
// every test layout through both. Run `npm run parity` to include your own recordings too.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { LAYOUTS } from "../tools/parity/layouts.js";
import { ROOT, findCompiler, buildCpp, runCpp, runJs, diff } from "../tools/parity/parity.js";
import { writeScenarios } from "../tools/parity/synthetic.js";

const cc = findCompiler();
const recordings = [path.join(ROOT, "samples/rd03d-2026-11-03.jsonl"), ...writeScenarios()];

test("C++ tracker matches the JavaScript tracker", { skip: !cc && "no C++ compiler (set CXX)" }, async (t) => {
  const bin = buildCpp(cc);
  for (const file of recordings) for (const layout of LAYOUTS) {
    await t.test(`${path.basename(file)} × ${layout.name}`, async () => {
      const js = await runJs(file, layout);
      assert.ok(js.visits.length > 0, "the scenario should produce visits");
      assert.equal(diff(js, runCpp(bin, file, layout)), null);
    });
  }
});
