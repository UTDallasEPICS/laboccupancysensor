// Simulated radar unit: replays a recording through the firmware's own C++ (Room + Batcher, the same code that
// runs on the ESP32) and uploads the batches to a hub, exactly as a unit would over Wi-Fi.
//   node tools/unit-sim.js <recording.jsonl> [--url http://127.0.0.1:8765] [--unit SIM-1] [--every 60000] [--key K]
// The unit takes its room layout from the hub (GET /api/units/<unit>/config); before its first upload the
// hub doesn't know it yet, so that one runs with the default layout (sensor at the origin, no walls).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCpp } from "./parity/parity.js";

const pts = (ps) => ps.map((p) => `${p.x} ${p.y}`).join(" ");
export function layoutFromConfig(cfg) {
  const lines = [cfg?.pose ? `pose ${cfg.pose.x} ${cfg.pose.y} ${cfg.pose.phi}` : "pose 0 0 1.5707963267948966", `mirror ${cfg?.mirror ? 1 : 0}`];
  if (cfg?.maxHoldMs != null) lines.push(`maxHoldMs ${cfg.maxHoldMs}`);
  if (cfg?.walls) lines.push(`walls ${pts(cfg.walls)}`);
  for (const z of cfg?.zones ?? []) lines.push(`zone ${z.id} ${z.kind} ${pts(z.polygon)}`);
  return lines.join("\n") + "\n";
}

// The batches a unit with this config would upload for the recording, in order.
export function unitBatches(recording, cfg, { unit = "SIM-1", every = 60000 } = {}) {
  const file = path.join(os.tmpdir(), `presence-unit-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(file, layoutFromConfig(cfg));
  try {
    const out = execFileSync(buildCpp(), [file, recording, "--batches", unit, String(every)], { encoding: "utf8", maxBuffer: 256 << 20 });
    return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } finally { fs.rmSync(file, { force: true }); }
}

async function main() {
  const args = process.argv.slice(2), opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const recording = args[0];
  if (!recording || recording.startsWith("--")) { console.error("usage: node tools/unit-sim.js <recording.jsonl> [--url U] [--unit ID] [--every MS] [--key K]"); process.exit(1); }
  const url = opt("--url", "http://127.0.0.1:8765"), unit = opt("--unit", "SIM-1"), every = Number(opt("--every", 60000)), key = opt("--key");
  const headers = { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const res = await fetch(`${url}/api/units/${encodeURIComponent(unit)}/config`, { headers });
  const cfg = res.ok ? await res.json() : null;
  console.log(cfg ? `layout ${cfg.layout} (room ${cfg.room?.name ?? "none"})` : "unit unknown to the hub: default layout");
  const batches = unitBatches(recording, cfg, { unit, every });
  let sent = 0, dup = 0;
  for (const b of batches) {
    if (cfg) b.layout = cfg.layout;
    const r = await fetch(`${url}/api/ingest`, { method: "POST", headers, body: JSON.stringify(b) });
    const body = await r.json().catch(() => ({}));
    if (r.status === 409) { console.log("the hub has no room for this unit yet: assign it in the UI and run again"); break; }
    if (!r.ok) throw new Error(`ingest failed (${r.status}): ${body.error}`);
    body.duplicate ? dup++ : sent++;
  }
  console.log(`${batches.length} batches: ${sent} applied, ${dup} already there`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
