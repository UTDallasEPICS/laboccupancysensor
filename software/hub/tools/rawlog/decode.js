// Decodes the RD-03D board's flash frame log (esphome/components/rawlog) into timed frames.
// The board writes a ring of 4 KB sectors; each starts with a header and holds records:
//   header: u32 "RLG1", u32 seq, u32 boot id, u8 mac[6], u8 version, u8 0xff
//   0xA0|n: u32 ms since boot, n x (i16 x, i16 y, i16 speed)   — mm, mm/s
//   0xB0:   u32 ms since boot, i64 unix epoch ms                — clock anchor (from SNTP)
// Empty frames are logged only when targets disappear and then every ~10 s, so the time after an
// empty frame is filled with empty frames until the next record.

export const SECTOR = 4096;
const MAGIC = 0x31474c52;
const HEADER = 20;

export function parseSectors(buf) {
  const sectors = [];
  for (let off = 0; off + SECTOR <= buf.length; off += SECTOR) {
    const b = buf.subarray(off, off + SECTOR);
    if (b.readUInt32LE(0) !== MAGIC || b[18] !== 1) continue;
    const records = [];
    let p = HEADER;
    while (p < SECTOR) {
      const tag = b[p];
      if ((tag & 0xf0) === 0xa0 && (tag & 0x0f) <= 3) {
        const n = tag & 0x0f;
        if (p + 5 + n * 6 > SECTOR) break;
        const dets = [];
        for (let i = 0; i < n; i++) {
          const q = p + 5 + i * 6;
          dets.push({ x: b.readInt16LE(q), y: b.readInt16LE(q + 2), speed: b.readInt16LE(q + 4) });
        }
        records.push({ type: "frame", ms: b.readUInt32LE(p + 1), dets });
        p += 5 + n * 6;
      } else if (tag === 0xb0) {
        if (p + 13 > SECTOR) break;
        records.push({ type: "time", ms: b.readUInt32LE(p + 1), epoch: Number(b.readBigInt64LE(p + 5)) });
        p += 13;
      } else {
        break;   // 0xff = unwritten; anything else = torn write at power loss
      }
    }
    sectors.push({
      seq: b.readUInt32LE(4),
      boot: b.readUInt32LE(8),
      mac: b.subarray(12, 18).toString("hex"),
      records,
    });
  }
  return sectors.sort((a, b) => a.seq - b.seq);
}

// → { mac, frames: [{t, dets}] in time order, unanchored: frames dropped for lack of a clock, boots }
export function decode(buf, { fillMs = 200, maxFillMs = 12000 } = {}) {
  const sectors = parseSectors(buf);
  const boots = [];
  for (const s of sectors) {
    const last = boots.at(-1);
    if (last && last.boot === s.boot) last.records.push(...s.records);
    else boots.push({ boot: s.boot, mac: s.mac, records: [...s.records] });
  }

  const frames = [];
  let unanchored = 0;
  for (const b of boots) {
    // ms since boot is a u32 that wraps after 49.7 days.
    let wraps = 0, prev = null;
    for (const r of b.records) {
      if (prev != null && r.ms < prev - 2 ** 31) wraps++;
      prev = r.ms;
      r.t = r.ms + wraps * 2 ** 32;
    }
    const anchors = b.records.filter((r) => r.type === "time");
    if (!anchors.length) {
      unanchored += b.records.filter((r) => r.type === "frame").length;
      continue;
    }
    let a = 0;
    const toEpoch = (t) => {
      while (a + 1 < anchors.length && anchors[a + 1].t <= t) a++;
      return anchors[a].epoch + (t - anchors[a].t);
    };
    const fr = b.records.filter((r) => r.type === "frame");
    fr.forEach((r, i) => {
      frames.push({ t: toEpoch(r.t), dets: r.dets });
      const next = fr[i + 1];
      if (r.dets.length === 0 && next && next.t - r.t <= maxFillMs) {
        for (let t = r.t + fillMs; t < next.t; t += fillMs) frames.push({ t: toEpoch(t), dets: [] });
      }
    });
  }
  return { mac: boots[0]?.mac ?? null, frames, unanchored, boots: boots.length, sectors: sectors.length };
}

// Same line the board prints over USB, so replay and the hub parse it unchanged.
export function frameLine(dets) {
  const slots = [0, 1, 2].map((i) => (dets[i] ? `${dets[i].x},${dets[i].y},${dets[i].speed}` : "nan,nan,nan"));
  return `RD03R,${slots.join(",")}`;
}
