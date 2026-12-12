// Generated recordings that push the tracker into situations real recordings rarely reach: furniture that
// blinks out for about the clutter memory's 2 s window, still candidates that come and go, sentinel speeds,
// crowds crossing paths, and the sensor going offline long enough for the room to go blind. Deterministic
// (seeded) so the parity check is repeatable. Frames arrive at ~11 fps with jitter, like the real radar.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function rng(seed) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const T0 = Date.UTC(2026, 10, 12, 15, 0, 0);
const line = (t, slots) => JSON.stringify({ t, s: "S", l: "RD03R," + [0, 1, 2].map((i) => slots[i] ? slots[i].join(",") : "nan,nan,nan").join(",") });

// sources: (i, t, r) => [x, y, speed] | null, for each radar slot. offline(t) skips frames entirely.
function generate(seed, seconds, sources, offline = () => false) {
  const r = rng(seed), out = [];
  let t = T0, i = 0;
  while (t < T0 + seconds * 1000) {
    t += 85 + Math.floor(r() * 10);
    i++;
    if (offline(t - T0)) continue;
    const slots = sources.map((s) => s(i, t - T0, r)).filter(Boolean).slice(0, 3).map(([x, y, s]) => [Math.round(x), Math.round(y), Math.round(s / 10) * 10]);
    out.push(line(t, slots));
  }
  return out.join("\n") + "\n";
}

// Walks a closed path (array of points) at mm/s, starting after `from` s, for `laps` laps.
function walker(points, speed, { from = 0, laps = 1, drop = 0.2, noise = 60 } = {}) {
  const segs = points.slice(1).map((p, k) => ({ a: points[k], b: p, len: Math.hypot(p.x - points[k].x, p.y - points[k].y) }));
  const total = segs.reduce((s, g) => s + g.len, 0);
  return (i, ms, r) => {
    const d = ((ms / 1000) - from) * speed;
    if (d < 0 || d > total * laps || r() < drop) return null;
    let rest = d % total;
    for (const g of segs) {
      if (rest > g.len) { rest -= g.len; continue; }
      const f = rest / g.len, x = g.a.x + (g.b.x - g.a.x) * f, y = g.a.y + (g.b.y - g.a.y) * f;
      const radial = ((g.b.x - g.a.x) * x + (g.b.y - g.a.y) * y) / g.len / (Math.hypot(x, y) || 1) * speed;
      return [x + (r() - 0.5) * noise, y + (r() - 0.5) * noise, radial || 10];
    }
    return null;
  };
}

export const SCENARIOS = {
  // A chair the radar reports with frozen coordinates, blinking out for 1.6–2.6 s at a time, while people
  // walk past it and one sits down next to it.
  "furniture": () => {
    let gapUntil = 0;
    const chair = (i, ms, r) => {
      if (ms < gapUntil) return null;
      if (r() < 0.004) { gapUntil = ms + 1600 + r() * 1000; return null; }
      return [800, 2000, 0];
    };
    const sitter = (i, ms, r) => (ms > 90000 && ms < 200000 && r() > 0.3 ? [1000 + (r() - 0.5) * 40, 2300 + (r() - 0.5) * 40, r() < 0.05 ? 80 : 0] : null);
    return generate(11, 300, [chair, walker([{ x: -1500, y: 600 }, { x: 1500, y: 3200 }, { x: -1500, y: 600 }], 1200, { laps: 6 }), sitter]);
  },

  // Brief still reports popping up at random spots (reflections, a bag on a chair) for 1–12 frames, plus a
  // person who walks in, sits and fidgets with dropouts, then leaves through the far side.
  "flicker": () => {
    let spot = null;
    const ghost = (i, ms, r) => {
      if (!spot && r() < 0.03) spot = { x: (r() - 0.5) * 4000, y: 500 + r() * 4000, left: 1 + Math.floor(r() * 12) };
      if (!spot) return null;
      const p = [spot.x + (r() - 0.5) * 50, spot.y + (r() - 0.5) * 50, r() < 0.1 ? 2480 : 0];
      if (--spot.left <= 0) spot = null;
      return r() < 0.15 ? null : p;
    };
    const person = (i, ms, r) => {
      const s = ms / 1000;
      if (s < 10) return null;
      if (s < 14) return [-500, 4000 - (s - 10) * 625, -1250];
      if (s < 180) return r() < 0.35 ? null : [-500 + (r() - 0.5) * 60, 1500 + (r() - 0.5) * 60, r() < 0.04 ? -60 : r() < 0.02 ? 2560 : 0];
      if (s < 184) return [-500 + (s - 180) * 500, 1500 + (s - 180) * 700, 1100];
      return null;
    };
    return generate(23, 240, [ghost, person]);
  },

  // Two people already sitting still when the sensor starts, whom the radar keeps losing for 4–8 frames at a
  // time while they're still unconfirmed candidates (the "how many misses before a candidate is dropped" edge).
  "seated-start": () => {
    const seated = (cx, cy, seed) => {
      let run = 0;
      const rr = rng(seed);
      return (i, ms, r) => {
        if (run > 0) { run--; return null; }
        if (rr() < 0.12) { run = 3 + Math.floor(rr() * 5); return null; }
        return [cx + (r() - 0.5) * 50, cy + (r() - 0.5) * 50, r() < 0.03 ? 70 : 0];
      };
    };
    return generate(41, 180, [seated(-300, 1800, 5), seated(900, 2600, 6)]);
  },

  // Three people crossing each other's paths, heavy dropouts, then the sensor goes offline for 70 s (room
  // goes blind and everyone's visit is closed), comes back, and drops out again for 3 s.
  "crowd-blind": () => generate(37, 260, [
    walker([{ x: -2000, y: 1000 }, { x: 2000, y: 3000 }, { x: -2000, y: 1000 }], 1400, { laps: 20, drop: 0.3 }),
    walker([{ x: 2000, y: 1000 }, { x: -2000, y: 3000 }, { x: 2000, y: 1000 }], 1100, { laps: 20, drop: 0.3, from: 3 }),
    walker([{ x: 0, y: 500 }, { x: 0, y: 4000 }, { x: 0, y: 500 }], 900, { laps: 20, drop: 0.4, from: 8 }),
  ], (ms) => (ms > 60000 && ms < 130000) || (ms > 200000 && ms < 203000)),
};

// Writes every scenario to a temp directory and returns the file paths.
export function writeScenarios(dir = fs.mkdtempSync(path.join(os.tmpdir(), "presence-synthetic-"))) {
  return Object.entries(SCENARIOS).map(([name, make]) => {
    const file = path.join(dir, `synthetic-${name}.jsonl`);
    fs.writeFileSync(file, make());
    return file;
  });
}
