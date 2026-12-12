// Fetch the board's frame log (or read a saved one) and write a recording that replay understands.
//   npm run rawlog -- http://192.168.1.50            download, keep the .bin, convert
//   npm run rawlog -- recordings/raw/x.bin [out.jsonl]
// Then: node src/replay.js ../recordings/rawlog-....jsonl
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, frameLine } from "./decode.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const recordings = process.env.PRESENCE_RECORDINGS ?? path.join(root, "recordings");
const [src, outArg] = process.argv.slice(2);
if (!src) { console.error("usage: npm run rawlog -- <board url | file.bin> [out.jsonl]"); process.exit(1); }

const stamp = (t) => new Date(t).toLocaleString("sv").replace(" ", "T").replace(/:/g, "").slice(0, 15);
let buf;
if (/^https?:\/\//.test(src) || !fs.existsSync(src)) {
  const base = /^https?:\/\//.test(src) ? src : `http://${src}`;
  const url = base.endsWith(".bin") ? base : `${base.replace(/\/$/, "")}/rawlog.bin`;
  console.log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) { console.error(`${res.status} ${res.statusText}`); process.exit(1); }
  buf = Buffer.from(await res.arrayBuffer());
  const saved = path.join(recordings, "raw", `rawlog-${stamp(Date.now())}.bin`);
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, buf);
  console.log(`saved ${(buf.length / 1024).toFixed(0)} KB to ${path.relative(process.cwd(), saved)}`);
} else {
  buf = fs.readFileSync(src);
}

const { mac, frames, unanchored, boots, sectors } = decode(buf);
console.log(`${sectors} sectors, ${boots} boot(s), ${frames.length} frames (empty time filled at 5/s)`);
if (unanchored) console.log(`${unanchored} frames skipped: logged in a boot that never got the time (no Wi-Fi)`);
if (!frames.length) process.exit(0);

const out = outArg ?? path.join(recordings, `rawlog-${stamp(frames[0].t)}.jsonl`);
fs.writeFileSync(out, frames.map((f) => JSON.stringify({ t: f.t, s: mac, l: frameLine(f.dets) })).join("\n") + "\n");
console.log(`${new Date(frames[0].t).toLocaleString()} → ${new Date(frames.at(-1).t).toLocaleString()}`);
console.log(`wrote ${path.relative(process.cwd(), out)}`);
