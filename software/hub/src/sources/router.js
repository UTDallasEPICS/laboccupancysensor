// Turns raw lines from any transport into per-sensor frames. Each transport connection is a
// "source" (a serial port, a UDP sender, a replay file); the firmware announces which sensor is on
// the other end with an RDID line. A source that never announces itself gets a stable fallback id.
import { parseLine } from "../../../shared/tracker.js";

const ANNOUNCE_WAIT_MS = 5000;

export class LineRouter {
  // onFrame(sensorId, kind, dets, now); onLine(sensorId, line, now) sees every line, for recording;
  // onBatch(batch, now, reply) gets the upload batches a radar unit also prints over USB ("PBATCH {json}");
  // reply(line) writes back to that unit when the transport can (serial), else is null
  constructor({ onFrame, onLine = () => {}, onBatch = () => {} }) {
    this.onFrame = onFrame;
    this.onLine = onLine;
    this.onBatch = onBatch;
    this.sources = new Map();   // sourceKey -> { sensorId, kind, since }
  }

  line(sourceKey, line, now, reply = null) {
    let src = this.sources.get(sourceKey);
    if (!src) { src = { sensorId: null, kind: "rd03d", since: now }; this.sources.set(sourceKey, src); }
    const b = line.indexOf("PBATCH ");
    if (b >= 0) {
      let batch = null;
      try { batch = JSON.parse(line.slice(b + 7).replace(/\x1b\[[0-9;]*m/g, "").trim()); } catch { /* torn line */ }
      if (batch) this.onBatch(batch, now, reply);
      return;
    }
    const msg = parseLine(line);
    if (!msg) return;
    if (msg.type === "id") { src.sensorId = msg.id; src.kind = msg.kind; return; }
    if (!src.sensorId) {
      if (now - src.since < ANNOUNCE_WAIT_MS) return;     // give the firmware a moment to say who it is
      src.sensorId = `src:${sourceKey}`;
    }
    this.onLine(src.sensorId, line, now);
    this.onFrame(src.sensorId, src.kind, msg.dets, now);
  }

  drop(sourceKey) { this.sources.delete(sourceKey); }
}
