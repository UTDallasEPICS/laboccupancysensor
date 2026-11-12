import { test } from "node:test";
import assert from "node:assert/strict";
import { Tracker, parseLine, isMoving } from "../../shared/tracker.js";
import { sensorToRoom, roomToSensor, roomFromCorners, captureCentre, inPolygon, nearestWall } from "../../shared/geometry.js";
import { parseLen, fmtLen, MM_PER_IN } from "../../shared/units.js";

const close = (a, b, tol = 1e-6) => Math.abs(a - b) < tol;
const exitByEdge = (x, y) => Math.abs((Math.atan2(x, y) * 180) / Math.PI) > 50 || Math.hypot(x, y) > 7300;
function sim(opts) {
  const tr = new Tracker(opts);
  let now = 0;
  return {
    tr,
    run(dets, n = 1) { for (let i = 0; i < n; i++) { now += 100; tr.step(typeof dets === "function" ? dets(i) : dets, now, exitByEdge); } },
  };
}

test("tracker: a static reflector never becomes a person", () => {
  const s = sim(); s.run([{ x: 1500, y: 4500, speed: 0 }], 600);
  assert.equal(s.tr.people.length, 0);
});
test("tracker: sentinel speeds are not movement", () => {
  const s = sim(); s.run([{ x: 300, y: 2000, speed: 2480 }], 50);
  assert.equal(s.tr.people.length, 0);
  assert.equal(isMoving(-2560), false);
});
test("tracker: a walking person is confirmed after 4 moving frames", () => {
  const s = sim();
  s.run((i) => [{ x: 0, y: 2000 + i * 40, speed: 400 }], 3); assert.equal(s.tr.people.length, 0);
  s.run([{ x: 0, y: 2140, speed: 400 }], 1); assert.equal(s.tr.people.length, 1);
});
test("tracker: someone who stops mid-room is kept while unseen", () => {
  const s = sim();
  s.run((i) => [{ x: -800, y: 1500 + i * 50, speed: -400 }], 20);
  s.run([{ x: -800, y: 2450, speed: 0 }], 370);   // the radar reports a stopped person at speed 0 for ~37 s
  s.run([], 12000);                                // then nothing for 20 min
  assert.equal(s.tr.people.length, 1);
});
test("tracker: still (speed 0) detections keep the same person", () => {
  const s = sim();
  s.run((i) => [{ x: -800, y: 1500 + i * 50, speed: -400 }], 20);
  const id = s.tr.people[0].id;
  // seated: intermittent still reports with a small movement every few seconds, as the real radar does
  // (longest still-only stretch in a real desk recording was 13 s)
  s.run((i) => (i % 20 < 5 ? [{ x: -800 + (i % 3) * 40, y: 2450, speed: i % 60 === 0 ? 80 : 0 }] : []), 600);
  assert.deepEqual(s.tr.people.map((t) => t.id), [id]);
});
test("tracker: someone lost mid-walk, never reported stopped, is dropped", () => {
  const s = sim();
  s.run((i) => [{ x: -800, y: 1500 + i * 50, speed: -400 }], 20);
  s.run([], 50);
  assert.equal(s.tr.people.length, 0);
});
test("tracker: walking out past the edge removes the person", () => {
  const s = sim();
  s.run((i) => [{ x: 1000 + i * 150, y: 2000, speed: 300 }], 25);
  s.run([], 30);
  assert.equal(s.tr.people.length, 0);
});
test("tracker: two people stay separate; one person seen twice is merged", () => {
  const a = sim();
  a.run((i) => [{ x: -1500, y: 2000 + i * 30, speed: 200 }, { x: 1500, y: 3000 - i * 30, speed: -200 }], 30);
  assert.equal(a.tr.people.length, 2);
  const b = sim();
  b.run((i) => [{ x: 0, y: 2000 + i * 30, speed: 200 }], 10);
  b.run([{ x: 0, y: 2300, speed: 200 }, { x: 250, y: 2350, speed: 200 }], 30);
  assert.equal(b.tr.people.length, 1);
});
test("tracker: maxHold forgets a never-seen-again person", () => {
  const s = sim({ maxHoldMs: 60000 });
  s.run((i) => [{ x: 0, y: 1000 + i * 100, speed: 300 }], 20);
  s.run([{ x: 0, y: 2900, speed: 0 }], 10);
  s.run([], 601);
  assert.equal(s.tr.people.length, 0);
});

test("parseLine: frames, ids, and noise", () => {
  assert.deepEqual(parseLine("[I][raw:042]: RD03R,-94,1813,0,57,374,0,nan,nan,nan"),
    { type: "frame", dets: [{ x: -94, y: 1813, speed: 0 }, { x: 57, y: 374, speed: 0 }] });
  assert.deepEqual(parseLine("[I][id:1]: RDID,4cc38220de00,rd03d"), { type: "id", id: "4cc38220de00", kind: "rd03d" });
  assert.deepEqual(parseLine("RD03D,1,10,20,30,nan,nan,nan,nan,nan,nan"), { type: "frame", dets: [{ x: 10, y: 20, speed: 30 }] });
  assert.equal(parseLine("[I][app]: boot"), null);
  // ESPHome wraps log lines in ANSI colour codes; a code glued to the last field must not break it
  assert.deepEqual(parseLine("\x1b[0;32m[I][raw:042]: RD03R,1,2,0,nan,nan,nan,5,6,70\x1b[0m"),
    { type: "frame", dets: [{ x: 1, y: 2, speed: 0 }, { x: 5, y: 6, speed: 70 }] });
  assert.deepEqual(parseLine("\x1b[0;32m[I][id:121]: RDID,4cc38220de00,rd03d\x1b[0m"), { type: "id", id: "4cc38220de00", kind: "rd03d" });
  assert.equal(parseLine("RD03R,1,2"), null);
});

test("geometry: sensorToRoom and roomToSensor are inverses", () => {
  const pose = { x: 1234, y: -567, phi: 2.1 };
  for (const p of [{ x: 0, y: 0 }, { x: 1000, y: 3000 }, { x: -2500, y: 800 }]) {
    const r = roomToSensor(sensorToRoom(p, pose), pose);
    assert.ok(close(r.x, p.x) && close(r.y, p.y));
  }
});
test("geometry: sensor on the bottom wall facing up sees the room as expected", () => {
  const pose = { x: 2000, y: 0, phi: Math.PI / 2 };
  const far = roomToSensor({ x: 0, y: 3500 }, pose);           // far-left corner
  assert.ok(close(far.x, -2000) && close(far.y, 3500));         // is to the sensor's left
  const p = sensorToRoom({ x: 500, y: 1000 }, pose);            // 0.5 m to the sensor's right
  assert.ok(close(p.x, 2500) && close(p.y, 1000));
});
test("geometry: roomFromCorners builds a room and a consistent sensor pose", () => {
  const c = [{ x: -2000, y: 3000 }, { x: 2000, y: 5000 }, null, null];          // sensor angled to the walls
  const r = roomFromCorners(c);
  assert.ok(close(r.polygon[0].y, r.polygon[1].y), "far wall is horizontal");
  for (const p of [c[0], c[1], { x: 300, y: 2000 }]) {
    const a = r.toRoom(p), b = sensorToRoom(p, r.pose);
    assert.ok(close(a.x, b.x, 1e-6) && close(a.y, b.y, 1e-6), "toRoom matches the pose");
  }
  // skipped near corners lie on the line through the sensor parallel to the far wall
  const near = roomToSensor(r.polygon[2], r.pose);
  const u = { x: 4000 / Math.hypot(4000, 2000), y: 2000 / Math.hypot(4000, 2000) };
  assert.ok(close(near.x * u.y - near.y * u.x, 0, 1e-6));
  assert.equal(roomFromCorners([null, { x: 1, y: 1 }]), null);
  assert.equal(roomFromCorners([{ x: 0, y: 3000 }, { x: 500, y: 3000 }]), null);
});
test("geometry: capture centre ignores a stray reflection", () => {
  const pts = Array.from({ length: 40 }, (_, i) => ({ x: -1500 + (i % 5) * 20, y: 3000 + (i % 3) * 25 }));
  pts.push({ x: 2500, y: 500 }, { x: 2500, y: 520 }, { x: 2510, y: 500 });
  const c = captureCentre(pts);
  assert.ok(Math.abs(c.x + 1460) < 50 && Math.abs(c.y - 3025) < 50);
  assert.equal(captureCentre(pts.slice(0, 5)), null);
});
test("geometry: inPolygon and nearestWall", () => {
  const sq = [{ x: 0, y: 3000 }, { x: 4000, y: 3000 }, { x: 4000, y: 0 }, { x: 0, y: 0 }];
  assert.ok(inPolygon(sq, 500, 500) && !inPolygon(sq, 4500, 500));
  const w = nearestWall(sq, { x: 1500, y: 200 });
  assert.ok(close(w.q.y, 0) && close(w.d, 200) && close(w.ny, 1));
});

test("units: parses metric and imperial input", () => {
  const cases = [["3.8", false, 3800], ["380 cm", false, 3800], ["3800mm", true, 3800], ["12", true, 3657.6],
    ["12'", false, 3657.6], ["12'6\"", false, 3810], ["12' 6", true, 3810], ["12 ft 6 in", true, 3810],
    ["12ft6in", true, 3810], ["150in", false, 3810], [" 4 M ", false, 4000]];
  for (const [s, imp, mm] of cases) assert.ok(close(parseLen(s, imp), mm, 0.01), `${s} -> ${parseLen(s, imp)}`);
  for (const bad of ["", "abc", "12 m 3", "-3", "3..2"]) assert.ok(Number.isNaN(parseLen(bad, true)), bad);
});
test("units: formats feet and inches", () => {
  assert.equal(fmtLen(3810, true), "12' 6\"");
  assert.equal(fmtLen(3955, true), "13' 0\"");
  assert.equal(fmtLen(4100, false), "4.10 m");
  assert.ok(Math.abs(parseLen(fmtLen(5000, true), true) - 5000) < MM_PER_IN / 2);
});
