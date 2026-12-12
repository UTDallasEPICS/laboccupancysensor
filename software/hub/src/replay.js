// Replay a raw recording through the full pipeline using the recording's own timestamps, and print
// what the hub would have concluded. Layout (rooms, sensor poses, zones) comes from the live database
// unless --empty is given; results go to a throwaway in-memory copy, never the live data.
//   node src/replay.js recordings/2026-10-14.jsonl [--empty]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./db.js";
import { Building } from "./building.js";
import { readRecording } from "./sources/recording.js";
import { parseLine } from "../../shared/tracker.js";
import { fmtDuration } from "../../shared/units.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const [file, ...flags] = process.argv.slice(2);
if (!file) { console.error("usage: node src/replay.js <recording.jsonl> [--empty]"); process.exit(1); }

const store = new Store(":memory:");
if (!flags.includes("--empty")) {
  const live = new Store(process.env.PRESENCE_DB ?? path.join(root, "data/presence.db"));
  const roomMap = new Map();
  for (const r of live.rooms()) roomMap.set(r.id, store.addRoom(r.name, r.polygon));
  for (const s of live.sensors()) {
    store.addSensor({ ...s, roomId: roomMap.get(s.roomId) ?? null });
    store.updateSensor(s.id, { ...s, roomId: roomMap.get(s.roomId) ?? null });
  }
  for (const z of live.zones()) store.addZone({ ...z, roomId: roomMap.get(z.roomId) });
  live.close();
}

const building = new Building(store);
let next = null, frames = 0, first = null, last = null;
for await (const { t, s, l } of readRecording(file)) {
  first ??= t; last = t;
  next ??= t;
  while (next <= t) { building.tick(next); next += 100; }
  const msg = parseLine(l);
  if (msg?.type === "frame") { building.ingest(s, "rd03d", msg.dets, t); frames++; }
}
if (last != null) { building.tick(last + 100); building.shutdown(last + 100); }

console.log(`${frames} frames over ${fmtDuration((last ?? 0) - (first ?? 0))}`);
const zones = store.zones(), rooms = store.rooms();
for (const day of new Set(store.db.prepare("SELECT day FROM room_time UNION SELECT day FROM zone_time").all().map((r) => r.day))) {
  const st = store.stats(day, null);
  console.log(`\n${day}`);
  for (const r of st.roomTime) console.log(`  room ${rooms.find((x) => x.id === r.roomId)?.name}: occupied ${fmtDuration(r.occupiedMs)}, person-time ${fmtDuration(r.personMs)}`);
  for (const z of st.zoneTime) console.log(`  zone ${zones.find((x) => x.id === z.zoneId)?.name}: occupied ${fmtDuration(z.occupiedMs)}`);
}
const visits = store.visits(0, Number.MAX_SAFE_INTEGER);
console.log(`\n${visits.length} visits`);
for (const v of visits) console.log(`  ${v.person.padEnd(8)} ${(v.zone ?? "(room)").padEnd(12)} ${new Date(v.start).toLocaleTimeString()}–${new Date(v.end).toLocaleTimeString()}  ${fmtDuration(v.end - v.start)}`);
