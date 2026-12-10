// Run the hub without hardware: replays a recording in a loop as if the radar were live, against a throwaway
// copy of the database, so the UI can be shown or worked on while no sensor is plugged in. Never opens a serial
// port and never writes to the real database.
// Before serving, one pass of the recording is replayed instantly, ending now, so today's heatmap, zone times and
// visits already show what the recording contains (--no-prefill to skip).
//   node tools/preview.js [recording.jsonl] [--port 8766] [--db data/presence.db] [--no-prefill]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.js";
import { Building } from "../src/building.js";
import { createApi } from "../src/api.js";
import { readRecording } from "../src/sources/recording.js";
import { parseLine } from "../../shared/tracker.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : d; };
const port = Number(opt("--port", 8766));
const prefill = !args.includes("--no-prefill");
if (!prefill) args.splice(args.indexOf("--no-prefill"), 1);
const srcDb = opt("--db", path.join(root, "data/presence.db"));
const file = args[0] ?? path.join(root, "recordings", fs.readdirSync(path.join(root, "recordings")).filter((f) => f.endsWith(".jsonl")).sort().pop());

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "presence-preview-"));
const db = path.join(dir, "presence.db");
if (fs.existsSync(srcDb)) fs.copyFileSync(srcDb, db);
const store = new Store(db);
// The replay is raw radar frames, so the hub tracks and records them itself, even for a sensor that is a
// tracking unit on the real hub (that would otherwise leave today's stats empty).
for (const s of store.sensors()) if (s.kind === "unit") store.setSensorKind(s.id, "rd03d");
const building = new Building(store);
const recorder = { enabled: false, write() {}, close() {} };

const frames = [];
for await (const { t, s, l } of readRecording(file)) {
  const msg = parseLine(l);
  if (msg?.type === "frame") frames.push({ t, s, dets: msg.dets });
}
if (!frames.length) { console.error(`no radar frames in ${file}`); process.exit(1); }
const span = frames[frames.length - 1].t - frames[0].t + 100;

if (prefill) {
  const t0 = Date.now() - span;
  let k = 0;
  for (let t = t0; t <= t0 + span; t += 50) {
    while (frames[k] && frames[k].t - frames[0].t <= t - t0) { building.ingest(frames[k].s, "rd03d", frames[k].dets, t); k++; }
    building.tick(t);
  }
  building.flush();
}

// Frames are replayed at their recorded pace, the recording's start shifted to now and looped.
let start = Date.now(), i = 0;
setInterval(() => {
  const now = Date.now();
  while (frames[i] && frames[i].t - frames[0].t <= now - start) { building.ingest(frames[i].s, "rd03d", frames[i].dets, now); i++; }
  if (i >= frames.length) { i = 0; start = now; }
  building.tick(now);
}, 50);
setInterval(() => { try { building.flush(); } catch {} }, 5000);

const api = createApi({ store, building, recorder, root });
api.server.listen(port, "127.0.0.1", () =>
  console.log(`preview hub: http://127.0.0.1:${port}  replaying ${path.basename(file)} (${frames.length} frames, ${(span / 60000).toFixed(1)} min loop)  db copy: ${db}`));
const stop = () => { api.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
