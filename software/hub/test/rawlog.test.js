import { test } from "node:test";
import assert from "node:assert/strict";
import { SECTOR, decode, frameLine } from "../tools/rawlog/decode.js";
import { parseLine } from "../../shared/tracker.js";

// Builds a sector the way esphome/components/rawlog writes one.
function sector(seq, boot, records) {
  const b = Buffer.alloc(SECTOR, 0xff);
  b.writeUInt32LE(0x31474c52, 0); b.writeUInt32LE(seq, 4); b.writeUInt32LE(boot, 8);
  Buffer.from("4cc38220de00", "hex").copy(b, 12); b[18] = 1;
  let p = 20;
  for (const r of records) {
    if (r.epoch != null) {
      b[p] = 0xb0; b.writeUInt32LE(r.ms, p + 1); b.writeBigInt64LE(BigInt(r.epoch), p + 5); p += 13;
    } else {
      b[p] = 0xa0 | r.dets.length; b.writeUInt32LE(r.ms, p + 1);
      r.dets.forEach(([x, y, s], i) => { b.writeInt16LE(x, p + 5 + i * 6); b.writeInt16LE(y, p + 7 + i * 6); b.writeInt16LE(s, p + 9 + i * 6); });
      p += 5 + r.dets.length * 6;
    }
  }
  return b;
}
const T0 = 1_793_800_000_000;

test("sectors are read in seq order, not partition order, and times come from the anchor", () => {
  const buf = Buffer.concat([
    sector(8, 7, [{ ms: 5000, dets: [[100, 900, -40]] }]),
    Buffer.alloc(SECTOR, 0xff),   // erased
    sector(7, 7, [{ ms: 1000, epoch: T0 }, { ms: 1200, dets: [[-300, 1500, 0], [50, 60, 70]] }]),
  ]);
  const { mac, frames, sectors } = decode(buf);
  assert.equal(mac, "4cc38220de00");
  assert.equal(sectors, 2);
  assert.deepEqual(frames.map((f) => f.t), [T0 + 200, T0 + 4000]);
  assert.deepEqual(frames[0].dets[0], { x: -300, y: 1500, speed: 0 });
  assert.deepEqual(frames[1].dets, [{ x: 100, y: 900, speed: -40 }]);
});

test("an empty frame stands for empty frames until the next record, unless the gap means the sensor was gone", () => {
  const { frames } = decode(sector(1, 1, [
    { ms: 0, epoch: T0 }, { ms: 0, dets: [] }, { ms: 1000, dets: [[1, 2, 3]] },
    { ms: 2000, dets: [] }, { ms: 60_000, dets: [[1, 2, 3]] },
  ]));
  const empties = frames.filter((f) => f.dets.length === 0).map((f) => f.t - T0);
  assert.deepEqual(empties, [0, 200, 400, 600, 800, 2000]);   // 2 s → 60 s is a gap, not filled
});

test("a boot that never got the time is counted, not guessed", () => {
  const { frames, unanchored, boots } = decode(Buffer.concat([
    sector(1, 1, [{ ms: 10, dets: [[1, 2, 3]] }]),
    sector(2, 2, [{ ms: 10, epoch: T0 }, { ms: 20, dets: [[4, 5, 6]] }]),
  ]));
  assert.equal(boots, 2);
  assert.equal(unanchored, 1);
  assert.deepEqual(frames.map((f) => f.t), [T0 + 10]);
});

test("frames before the first anchor in a boot use it; ms since boot wrapping is handled", () => {
  const { frames } = decode(Buffer.concat([
    sector(1, 3, [{ ms: 2 ** 32 - 500, dets: [[1, 1, 1]] }, { ms: 2 ** 32 - 100, epoch: T0 }]),
    sector(2, 3, [{ ms: 300, dets: [[2, 2, 2]] }]),
  ]));
  assert.deepEqual(frames.map((f) => f.t - T0), [-400, 400]);
});

test("frameLine round-trips through the hub's parser", () => {
  const dets = [{ x: -432, y: 591, speed: 160 }];
  assert.equal(frameLine(dets), "RD03R,-432,591,160,nan,nan,nan,nan,nan,nan");
  assert.deepEqual(parseLine(frameLine(dets)), { type: "frame", dets });
  assert.deepEqual(parseLine(frameLine([])), { type: "frame", dets: [] });
});
