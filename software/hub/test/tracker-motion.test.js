// Realistic motion scenarios for the tracker: fast walking with radar dropouts, noise and gaps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Tracker } from "../../shared/tracker.js";

// Deterministic noise (mulberry32).
function rng(seed) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const inRoom = () => false;   // no exits: anything removed must be removed by the tracker's own judgement

// A person walking a 3 m × 2.5 m loop at `speed` mm/s, observed at 10 Hz. Returns the detection for frame i
// (or null when the radar drops them).
function walker({ speed = 1800, seed = 1, dropRate = 0.25, gapEvery = 37, gapLen = 6, noise = 80, cx = 0, cy = 2500 } = {}) {
  const r = rng(seed), perimeter = 2 * (3000 + 2500);
  const at = (d) => {
    d %= perimeter;
    if (d < 3000) return { x: cx - 1500 + d, y: cy - 1250, dx: 1, dy: 0 };
    if ((d -= 3000) < 2500) return { x: cx + 1500, y: cy - 1250 + d, dx: 0, dy: 1 };
    if ((d -= 2500) < 3000) return { x: cx + 1500 - d, y: cy + 1250, dx: -1, dy: 0 };
    d -= 3000; return { x: cx - 1500, y: cy + 1250 - d, dx: 0, dy: -1 };
  };
  return (i) => {
    if (i % gapEvery < gapLen && i > gapEvery) return null;          // radar loses them for ~0.6 s
    if (r() < dropRate) return null;                                    // random dropped frames
    const p = at((i * speed) / 10), n = () => (r() - 0.5) * 2 * noise;
    // radial speed as the radar sees it (sign = away from the sensor at the origin)
    const radial = (p.dx * p.x + p.dy * p.y) / Math.hypot(p.x, p.y) * speed;
    return { x: p.x + n(), y: p.y + n(), speed: Math.round(radial) || 10 };
  };
}

function run(frames, n) {
  const tr = new Tracker();
  let now = 0, maxPeople = 0;
  for (let i = 0; i < n; i++) {
    now += 100;
    tr.step(frames(i).filter(Boolean), now, inRoom);
    maxPeople = Math.max(maxPeople, tr.people.length);
  }
  return { tr, maxPeople, now };
}

for (const seed of [1, 2, 3]) {
  test(`fast walker (1.8 m/s, dropouts and gaps) stays one person, seed ${seed}`, () => {
    const w = walker({ seed });
    const { tr, maxPeople } = run((i) => [w(i)], 600);           // 60 s of brisk laps
    assert.equal(maxPeople, 1, `peak ${maxPeople} people`);
    assert.equal(tr.people.length, 1);
  });
}

test("very fast walker (2.5 m/s) stays one person", () => {
  const w = walker({ speed: 2500, seed: 7, dropRate: 0.3 });
  const { maxPeople } = run((i) => [w(i)], 600);
  assert.equal(maxPeople, 1, `peak ${maxPeople} people`);
});

test("a seated person who fidgets now and then is never mistaken for furniture", () => {
  const tr = new Tracker();
  let now = 0;
  for (let i = 0; i < 20; i++) { now += 100; tr.step([{ x: 0, y: 1500 + i * 50, speed: 300 }], now, inRoom); }
  // 10 minutes at a desk: still reports, with a small movement every ~20 s (typing, shifting)
  for (let i = 0; i < 6000; i++) {
    now += 100;
    tr.step([{ x: 10 * Math.sin(i), y: 2450, speed: i % 200 === 0 ? 120 : 0 }], now, inRoom);
  }
  assert.equal(tr.people.length, 1);
});

test("someone who walks in and stops is still held long after the radar gives up", () => {
  const w = walker({ seed: 4 });
  const tr = new Tracker();
  let now = 0;
  for (let i = 0; i < 100; i++) { now += 100; tr.step([w(i)].filter(Boolean), now, inRoom); }
  const p = tr.people[0];
  // the radar reports them still (speed 0) for ~37 s, then nothing at all for 10 minutes
  for (let i = 0; i < 370; i++) { now += 100; tr.step([{ x: p.x + 20, y: p.y, speed: 0 }], now, inRoom); }
  for (let i = 0; i < 6000; i++) { now += 100; tr.step([], now, inRoom); }
  assert.equal(tr.people.length, 1);
});

test("someone lost mid-walk (never seen to stop) is not held as a still person", () => {
  const w = walker({ seed: 5 });
  const tr = new Tracker();
  let now = 0;
  for (let i = 0; i < 100; i++) { now += 100; tr.step([w(i)].filter(Boolean), now, inRoom); }
  for (let i = 0; i < 300; i++) { now += 100; tr.step([], now, inRoom); }   // 30 s of nothing
  assert.equal(tr.people.length, 0);
});

test("two people walking separate loops stay two", () => {
  const a = walker({ seed: 8, cx: -1800 }), b = walker({ seed: 9, cx: 1800, speed: 1400 });
  const { tr, maxPeople } = run((i) => [a(i), b(i)], 600);
  assert.equal(maxPeople, 2, `peak ${maxPeople} people`);
  assert.equal(tr.people.length, 2);
});

test("an intermittent reflection near a walker only ever causes brief blips", () => {
  // Simulated multipath (same bearing, ~1 m further, moving, in 30% of frames). Not yet seen in real
  // RD-03D data, so the bar is: a phantom never lasts more than 2 s, and is rare. Revisit with real recordings.
  for (const seed of [10, 20, 30]) {
    const w = walker({ seed }), r = rng(seed + 1), tr = new Tracker();
    let now = 0, extra = 0, run = 0, longest = 0;
    for (let i = 0; i < 600; i++) {
      now += 100;
      const d = w(i), k = d ? 1 + 1000 / Math.hypot(d.x, d.y) : 0;
      const dets = d && r() < 0.3 ? [d, { x: d.x * k, y: d.y * k, speed: d.speed }] : [d];
      tr.step(dets.filter(Boolean), now, inRoom);
      if (tr.people.length > 1) { extra++; run++; longest = Math.max(longest, run); } else run = 0;
    }
    assert.ok(longest <= 20, `seed ${seed}: a phantom lasted ${longest / 10} s`);
    assert.ok(extra / 600 < 0.05, `seed ${seed}: phantoms in ${((100 * extra) / 600).toFixed(1)}% of frames`);
  }
});

test("a walker passing a static reflection is not held as a seated person", () => {
  const w = walker({ seed: 12 }), tr = new Tracker();
  let now = 0;
  for (let i = 0; i < 200; i++) {
    now += 100;
    const d = w(i);
    // furniture at (1500, 1250) on the walker's loop: always reported, never moving
    tr.step([d, { x: 1500, y: 1250, speed: 0 }].filter(Boolean), now, inRoom);
  }
  // walker leaves view; the furniture keeps reporting. Within the clutter window it may briefly hold a
  // track, but never beyond it.
  for (let i = 0; i < 600; i++) { now += 100; tr.step([{ x: 1500, y: 1250, speed: 0 }], now, inRoom); }
  assert.equal(tr.people.length, 0, tr.people.map((p) => `(${p.x | 0},${p.y | 0}) still=${p.lastStill}`).join());
});

test("someone already sitting still when tracking starts is counted within seconds", () => {
  const tr = new Tracker(), r = rng(21);
  let now = 0, countedAt = null;
  for (let i = 0; i < 300; i++) {
    now += 100;
    // a seated person: mostly speed 0 with a small twitch now and then (as in real data), coordinates
    // wobbling by a few cm, occasionally missed
    const dets = r() < 0.9 ? [{ x: -1550 + Math.round((r() - 0.5) * 60), y: 2420 + Math.round((r() - 0.5) * 60), speed: r() < 0.05 ? 80 : 0 }] : [];
    tr.step(dets, now, inRoom);
    if (countedAt == null && tr.people.length) countedAt = now;
  }
  assert.ok(countedAt != null && countedAt <= 7000, `counted at ${countedAt} ms`);
  assert.equal(tr.people.length, 1);
});

test("frozen still reports (the radar repeating itself, or furniture) never become a person", () => {
  const tr = new Tracker();
  let now = 0;
  for (let i = 0; i < 1200; i++) { now += 100; tr.step([{ x: 1000, y: 5000, speed: 0 }], now, inRoom); }
  assert.equal(tr.people.length, 0);
});

test("one person seated and one walking are two people", () => {
  const w = walker({ seed: 22, cx: 1500 }), r = rng(23), tr = new Tracker();
  let now = 0, two = 0;
  for (let i = 0; i < 600; i++) {
    now += 100;
    const seated = { x: -2000 + Math.round((r() - 0.5) * 60), y: 2400 + Math.round((r() - 0.5) * 60), speed: r() < 0.05 ? 160 : 0 };
    tr.step([w(i), seated].filter(Boolean), now, inRoom);
    if (i > 100 && tr.people.length === 2) two++;
  }
  assert.ok(two / 499 > 0.95, `two people in ${((100 * two) / 499).toFixed(1)}% of frames`);
});
