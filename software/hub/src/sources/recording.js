// Raw recordings: one JSON object per line, {"t": epoch ms, "s": sensor id, "l": raw line}.
// Written by the hub when recording is on; read back by replay (tests, tuning, demos).
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { dayKey } from "../building.js";

export class Recorder {
  constructor(dir) { this.dir = dir; this.stream = null; this.day = null; this.enabled = false; }

  write(sensorId, line, now) {
    if (!this.enabled) return;
    const day = dayKey(now);
    if (day !== this.day) {
      this.stream?.end();
      fs.mkdirSync(this.dir, { recursive: true });
      this.stream = fs.createWriteStream(path.join(this.dir, `${day}.jsonl`), { flags: "a" });
      this.day = day;
    }
    this.stream.write(JSON.stringify({ t: now, s: sensorId, l: line.replace(/\x1b\[[0-9;]*m/g, "").trim() }) + "\n");
  }

  close() { this.stream?.end(); this.stream = null; this.day = null; }
}

// Yields {t, s, l} in file order.
export async function* readRecording(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { /* skip a torn last line */ }
  }
}
