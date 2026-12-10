// Presence hub: reads every sensor, tracks people per room, stores everything in SQLite, serves the UI.
//   node src/index.js                         serve on http://127.0.0.1:8765
//   PRESENCE_HOST=0.0.0.0 node src/index.js   also reachable from other devices on the network
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Store } from "./db.js";
import { Building } from "./building.js";
import { createApi } from "./api.js";
import { ingestBatch, unitConfig } from "./central.js";
import { LineRouter } from "./sources/router.js";
import { SerialSource } from "./sources/serial.js";
import { UdpSource } from "./sources/udp.js";
import { Recorder } from "./sources/recording.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const env = (k, d) => process.env[k] ?? d;
const config = {
  db: env("PRESENCE_DB", path.join(root, "data/presence.db")),
  host: env("PRESENCE_HOST", "127.0.0.1"),
  port: Number(env("PRESENCE_PORT", 8765)),
  udpPort: Number(env("PRESENCE_UDP_PORT", 5170)),
  recordings: env("PRESENCE_RECORDINGS", path.join(root, "recordings")),
  ingestKey: env("PRESENCE_INGEST_KEY", null),   // units must send it as a bearer token (set it when the hub is reachable from a network)
};
const log = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), "WARN", ...a),
  error: (...a) => console.error(new Date().toISOString(), "ERROR", ...a),
};

fs.mkdirSync(path.dirname(config.db), { recursive: true });
const store = new Store(config.db);
const building = new Building(store);
const recorder = new Recorder(config.recordings);
recorder.enabled = store.setting("record", false);
const router = new LineRouter({
  onFrame: (id, kind, dets, now) => building.ingest(id, kind, dets, now),
  // A unit plugged in over USB prints its upload batches too: apply them like an HTTP upload.
  onBatch: (batch, now, reply) => {
    try { ingestBatch(store, building, batch, now); }
    catch (e) { if (e.status !== 409) log.warn("serial batch rejected:", e.message); }
    if (reply) pushLayout(batch, now, reply);
  },
  onLine: (id, line, now) => recorder.write(id, line, now),
});

// A unit on USB can't reach the hub over the network for its layout, so hand it over the same cable whenever
// its batches say it is tracking with an older one.
const pushedAt = new Map();
function pushLayout(batch, now, reply) {
  if (typeof batch?.unit !== "string" || now - (pushedAt.get(batch.unit) ?? 0) < 10000) return;
  let cfg;
  try { cfg = unitConfig(store, batch.unit, building.trackerOpts.maxHoldMs); } catch { return; }
  if (!cfg.room || cfg.layout === batch.layout) return;
  pushedAt.set(batch.unit, now);
  reply(`PCONFIG ${JSON.stringify(cfg)}\n`);
  log.info(`unit ${batch.unit}: sent layout ${cfg.layout} over USB`);
}

const serial = new SerialSource({ router, log });
const udp = new UdpSource({ router, log, port: config.udpPort });
serial.start();
udp.start();

const tick = setInterval(() => building.tick(Date.now()), 100);
const flush = setInterval(() => { try { building.flush(); } catch (e) { log.error("flush failed:", e); } }, 5000);

const api = createApi({ store, building, recorder, root, log, ingestKey: config.ingestKey });
api.server.listen(config.port, config.host, () => log.info(`hub: http://${config.host}:${config.port}  db: ${config.db}`));
api.server.on("error", (e) => {
  log.error(e.code === "EADDRINUSE" ? `port ${config.port} is already in use (another hub running?)` : e.message);
  stop(1);
});

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  log.info("hub: shutting down");
  clearInterval(tick); clearInterval(flush);
  serial.stop(); udp.stop(); api.close(); recorder.close();
  try { building.shutdown(Date.now()); } catch (e) { log.error("final flush failed:", e); }
  store.close();
  process.exit(code);
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
