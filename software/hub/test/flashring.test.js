// The radar unit's upload queue in flash (esphome/components/presence/flash_ring.*), exercised on the host
// against a simulated NOR flash that loses power mid-write: see tools/parity/flashring_test.cpp.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findCompiler, ROOT } from "../tools/parity/parity.js";

const cc = findCompiler();
test("flash upload queue survives power cuts without losing or reordering batches", { skip: !cc && "no C++ compiler" }, () => {
  const core = path.join(ROOT, "esphome/components/presence");
  const bin = path.join(os.tmpdir(), `presence-flashring-${process.pid}`);
  try {
    execFileSync(cc, ["-std=c++17", "-O2", "-Wall", "-I", core, path.join(ROOT, "hub/tools/parity/flashring_test.cpp"),
      path.join(core, "flash_ring.cpp"), "-o", bin], { stdio: "inherit" });
    const out = execFileSync(bin, ["400"], { encoding: "utf8" });
    assert.match(out, /^OK /, out);
  } finally { fs.rmSync(bin, { force: true }); }
});
