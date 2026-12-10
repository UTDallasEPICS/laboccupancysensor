// Parity between the hub's JavaScript tracker and the on-board C++ port (esphome/components/presence):
// replay the same recording against the same room layout through both and compare visits and occupied
// time exactly. Used by test/parity.test.js and by compare.js.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../../src/db.js";
import { Building } from "../../src/building.js";
import { readRecording } from "../../src/sources/recording.js";
import { parseLine } from "../../../shared/tracker.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CORE = path.join(ROOT, "esphome/components/presence");
const SOURCES = [path.join(ROOT, "hub/tools/parity/replay.cpp"), ...["tracker.cpp", "room.cpp", "batcher.cpp"].map((f) => path.join(CORE, f))];
const HEADERS = ["geometry.h", "tracker.h", "room.h", "batcher.h"].map((f) => path.join(CORE, f));

// No fused multiply-add: JavaScript rounds every operation, and a position computed as 1999.9999 instead of
// 2000 lands in a different heatmap cell.
const CXXFLAGS = ["-std=c++17", "-O2", "-Wall", "-ffp-contract=off"];

export function findCompiler() {
  for (const cc of [process.env.CXX, "c++", "clang++", "g++"].filter(Boolean)) {
    try { execFileSync(cc, ["--version"], { stdio: "ignore" }); return cc; } catch { /* next */ }
  }
  return null;
}

// Compile the C++ replay tool (cached by source hash). Returns the binary's path.
export function buildCpp(cc = findCompiler()) {
  if (!cc) throw new Error("no C++ compiler found (set CXX)");
  const hash = crypto.createHash("sha1").update(CXXFLAGS.join(" "));
  for (const f of [...SOURCES, ...HEADERS]) hash.update(fs.readFileSync(f));
  const bin = path.join(os.tmpdir(), `presence-replay-${hash.digest("hex").slice(0, 12)}`);
  if (!fs.existsSync(bin)) {
    execFileSync(cc, [...CXXFLAGS, "-I", CORE, ...SOURCES, "-o", bin], { stdio: "inherit" });
  }
  return bin;
}

const fmtPoints = (pts) => pts.map((p) => `${p.x} ${p.y}`).join(" ");
function layoutText(layout) {
  const lines = [layout.pose ? `pose ${layout.pose.x} ${layout.pose.y} ${layout.pose.phi}` : "nopose", `mirror ${layout.mirror ? 1 : 0}`];
  if (layout.maxHoldMs !== undefined) lines.push(`maxHoldMs ${layout.maxHoldMs}`);
  if (layout.walls) lines.push(`walls ${fmtPoints(layout.walls)}`);
  layout.zones.forEach((z, i) => lines.push(`zone ${i + 1} ${z.kind} ${fmtPoints(z.polygon)}`));
  return lines.join("\n") + "\n";
}

export function runCpp(bin, recording, layout) {
  const file = path.join(os.tmpdir(), `presence-layout-${process.pid}-${layout.name}.txt`);
  fs.writeFileSync(file, layoutText(layout));
  try {
    return normalize(JSON.parse(execFileSync(bin, [file, recording], { encoding: "utf8", maxBuffer: 64 << 20 })));
  } finally { fs.rmSync(file, { force: true }); }
}

// The hub itself (Building + Store), driven exactly like src/replay.js.
export async function runJs(recording, layout) {
  const store = new Store(":memory:");
  if (layout.maxHoldMs !== undefined) store.setSetting("maxHoldMs", layout.maxHoldMs);
  const roomId = store.addRoom("Room", layout.walls ?? null);
  const sensor = { id: "S", name: "S", kind: "rd03d", roomId, pose: layout.pose ?? null, mirror: !!layout.mirror };
  store.addSensor(sensor);
  store.updateSensor("S", sensor);
  for (const z of layout.zones) store.addZone({ roomId, name: z.kind, kind: z.kind, polygon: z.polygon });
  const building = new Building(store);

  let next = null, last = null, frames = 0;
  for await (const { t, l } of readRecording(recording)) {
    last = t;
    next ??= t;
    while (next <= t) { building.tick(next); next += 100; }
    const msg = parseLine(l);
    if (msg?.type === "frame") { building.ingest("S", "rd03d", msg.dets, t); frames++; }
  }
  if (last != null) { building.tick(last + 100); building.shutdown(last + 100); }

  const db = store.db;
  const room = db.prepare("SELECT COALESCE(SUM(occupied_ms), 0) AS o, COALESCE(SUM(person_ms), 0) AS p FROM room_time").get();
  const zones = {};
  for (const z of db.prepare("SELECT zone_id, SUM(occupied_ms) AS o, SUM(person_ms) AS p FROM zone_time GROUP BY zone_id").all())
    zones[z.zone_id] = [z.o, z.p];
  const heat = {};
  for (const h of db.prepare("SELECT cx, cy, SUM(ms) AS ms FROM heat GROUP BY cx, cy").all()) heat[`${h.cx},${h.cy}`] = h.ms;
  const visits = db.prepare("SELECT person, zone_id, start, end FROM visits ORDER BY id").all()
    .map((v) => [Number(v.person.split("-").at(-1)), v.zone_id ?? 0, v.start, v.end]);
  store.close();
  return normalize({ frames, occupiedMs: room.o, personMs: room.p, zones, visits, heat });
}

function normalize(r) {
  const zones = Object.fromEntries(Object.entries(r.zones).sort(([a], [b]) => a - b));
  const visits = [...r.visits].sort((a, b) => a[2] - b[2] || a[3] - b[3] || a[1] - b[1] || a[0] - b[0]);
  const heat = Object.fromEntries(Object.entries(r.heat ?? {}).filter(([, ms]) => ms > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { frames: r.frames, occupiedMs: r.occupiedMs, personMs: r.personMs, zones, visits, heat };
}

// First difference between two results, as a readable string (null if identical).
export function diff(js, cpp) {
  for (const k of ["frames", "occupiedMs", "personMs"]) if (js[k] !== cpp[k]) return `${k}: js ${js[k]} vs c++ ${cpp[k]}`;
  if (JSON.stringify(js.zones) !== JSON.stringify(cpp.zones)) return `zone time: js ${JSON.stringify(js.zones)} vs c++ ${JSON.stringify(cpp.zones)}`;
  if (JSON.stringify(js.heat) !== JSON.stringify(cpp.heat)) {
    const k = [...new Set([...Object.keys(js.heat), ...Object.keys(cpp.heat)])].find((c) => js.heat[c] !== cpp.heat[c]);
    return `heat cell ${k}: js ${js.heat[k]} vs c++ ${cpp.heat[k]}`;
  }
  const n = Math.max(js.visits.length, cpp.visits.length);
  for (let i = 0; i < n; i++) {
    if (JSON.stringify(js.visits[i]) !== JSON.stringify(cpp.visits[i]))
      return `visit #${i} [person, zone, start, end]: js ${JSON.stringify(js.visits[i])} vs c++ ${JSON.stringify(cpp.visits[i])} ` +
        `(js ${js.visits.length} visits, c++ ${cpp.visits.length})`;
  }
  return null;
}
