import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.js";
import { Building, dayKey } from "../src/building.js";

const T0 = new Date(2026, 9, 14, 12, 0, 0).getTime();   // local noon, away from midnight
const DAY = dayKey(T0);

// Drives a building at 10 Hz: frames(i, t) returns {sensorId: dets} for each 100 ms step.
function harness() {
  const store = new Store(":memory:");
  const b = new Building(store);
  let t = T0;
  return {
    store, b, get t() { return t; },
    run(n, frames = () => ({})) {
      for (let i = 0; i < n; i++) {
        t += 100;
        for (const [id, dets] of Object.entries(frames(i, t) ?? {})) b.ingest(id, "rd03d", dets, t);
        b.tick(t);
      }
    },
    skip(ms) { t += ms; },
    stats(roomId = 1) { b.flush(); return store.stats(DAY, roomId); },
  };
}
const walkIn = (id, n = 20) => (i) => ({ [id]: [{ x: -800, y: 1500 + i * 50, speed: -400 }] });
const quiet = (id) => () => ({ [id]: [] });
// The RD-03D keeps reporting someone who has stopped, at speed 0, for ~37 s before going quiet.
const still = (id) => () => ({ [id]: [{ x: -800, y: 2450, speed: 0 }] });
const near = (a, b, tol) => Math.abs(a - b) <= tol;

test("first sensor creates Room 1 and is placed in it", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  const [room] = h.store.rooms(), [s] = h.store.sensors();
  assert.equal(room.name, "Room 1");
  assert.equal(s.roomId, room.id);
  assert.ok(s.pose);
});

test("a second sensor is not guessed into an occupied room", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.run(1, () => ({ S2: [] }));
  assert.equal(h.store.sensors().find((s) => s.id === "S2").roomId, null);
});

test("zone time and visits for someone who walks in and sits still", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.store.addZone({ roomId: 1, name: "Desk", kind: "area", polygon: [{ x: -1500, y: 2000 }, { x: 0, y: 2000 }, { x: 0, y: 3000 }, { x: -1500, y: 3000 }] });
  h.store.addZone({ roomId: 1, name: "Door", kind: "exit", polygon: [{ x: 2000, y: 1000 }, { x: 3500, y: 1000 }, { x: 3500, y: 2500 }, { x: 2000, y: 2500 }] });
  h.b.reload(h.t);
  h.run(20, walkIn("S1"));                 // ends at (-800, ~2450): inside Desk
  h.run(370, still("S1"));                 // sits down: reported still for 37 s...
  h.run(230, quiet("S1"));                 // ...then not detected at all
  const s = h.stats();
  const desk = s.zoneTime.find((z) => z.zoneId === 1);
  assert.ok(near(desk.occupiedMs, 60000, 1500), `desk ${desk.occupiedMs}`);
  // walk to the door and vanish there -> leaves, visits are written
  h.run(30, (i) => ({ S1: [{ x: -800 + i * 120, y: 2450 - i * 30, speed: 300 }] }));
  h.run(40, quiet("S1"));
  h.b.flush();
  const visits = h.store.visits(0, Number.MAX_SAFE_INTEGER);
  assert.ok(visits.some((v) => v.zone === "Desk" && v.end - v.start > 55000), JSON.stringify(visits));
  assert.ok(visits.some((v) => v.zone === null));
  assert.equal(h.b.snapshot(h.t).rooms[0].people.length, 0);
});

test("no time is counted while the sensor is offline, and a long outage ends visits", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.run(20, walkIn("S1"));
  h.run(100, still("S1"));                 // 10 s present
  const before = h.stats().roomTime[0].occupiedMs;
  h.run(300);                              // 30 s with no frames at all
  const during = h.stats().roomTime[0].occupiedMs;
  assert.ok(during - before <= 2100, `counted ${during - before} ms while blind`);   // only the 2 s before it's considered blind
  h.run(400);                              // past the 60 s blind limit
  h.b.flush();
  assert.equal(h.b.snapshot(h.t).rooms[0].people.length, 0);
  assert.ok(h.store.visits(0, Number.MAX_SAFE_INTEGER).length >= 1);
});

test("a long gap between ticks (Mac asleep) is not counted", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.run(20, walkIn("S1"));
  h.run(10, still("S1"));
  const before = h.stats().roomTime[0].occupiedMs;
  h.skip(3600000);
  h.run(1, quiet("S1"));
  assert.ok(h.stats().roomTime[0].occupiedMs - before <= 5000);
});

test("mirror flips left and right", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.store.updateSensor("S1", { ...h.store.sensors()[0], mirror: true });
  h.b.reload(h.t);
  h.run(10, () => ({ S1: [{ x: 1000, y: 2000, speed: 300 }] }));
  assert.ok(h.b.snapshot(h.t).rooms[0].people[0].x < -900);
});

test("two sensors seeing the same person make one person", () => {
  const h = harness();
  h.run(1, () => ({ A: [] }));
  const roomId = h.store.rooms()[0].id;
  h.store.addSensor({ id: "B", name: "B", kind: "rd03d", roomId, pose: null });
  // B is 4 m to the right of A, facing back toward the left: room point (2000, 2000) is B-frame (-2000*sin.., ..)
  const poseB = { x: 4000, y: 0, phi: Math.PI / 2 };
  h.store.updateSensor("B", { name: "B", roomId, pose: poseB, mirror: false });
  h.b.reload(h.t);
  h.run(40, (i) => {
    const room = { x: 1000 + i * 20, y: 2000 };
    return { A: [{ ...room, speed: 200 }], B: [{ x: room.x - 4000 + 120, y: room.y + 80, speed: 200 }] };
  });
  assert.equal(h.b.snapshot(h.t).rooms[0].people.length, 1);
});

test("layout edits keep people: renaming a zone, redrawing walls", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  const zid = h.store.addZone({ roomId: 1, name: "Desk", kind: "area", polygon: [{ x: -1500, y: 2000 }, { x: 0, y: 2000 }, { x: 0, y: 3000 }, { x: -1500, y: 3000 }] });
  h.b.reload(h.t);
  h.run(20, walkIn("S1"));
  h.store.updateZone(zid, { name: "Work desk", kind: "area", polygon: h.store.zones()[0].polygon });
  h.b.reload(h.t);
  h.store.updateRoom(1, { name: "Room 1", polygon: [{ x: -3000, y: 5000 }, { x: 3000, y: 5000 }, { x: 3000, y: 0 }, { x: -3000, y: 0 }] });
  h.b.reload(h.t);
  assert.equal(h.b.snapshot(h.t).rooms[0].people.length, 1);
});

test("correcting the only sensor's pose moves current people with it", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.run(20, walkIn("S1"));                                 // ends near sensor-frame (-800, 2450)
  const before = h.b.snapshot(h.t).rooms[0].people[0];
  const s = h.store.sensors()[0];
  h.store.updateSensor("S1", { ...s, pose: { x: 2000, y: 0, phi: Math.PI / 2 } });   // sensor is actually 2 m along the wall
  h.b.reload(h.t);
  const after = h.b.snapshot(h.t).rooms[0].people[0];
  assert.ok(after, "still tracked");
  assert.ok(near(after.x, before.x + 2000, 2) && near(after.y, before.y, 2), JSON.stringify([before, after]));
});

test("adding a second sensor to a room restarts its tracking", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.run(20, walkIn("S1"));
  h.store.addSensor({ id: "S2", name: "S2", kind: "rd03d", roomId: 1, pose: { x: 3000, y: 0, phi: Math.PI / 2 } });
  h.b.reload(h.t);
  assert.equal(h.b.snapshot(h.t).rooms[0].people.length, 0);
});

test("detections outside the walls are ignored", () => {
  const h = harness();
  h.run(1, () => ({ S1: [] }));
  h.store.updateRoom(1, { name: "Room 1", polygon: [{ x: -2000, y: 4000 }, { x: 2000, y: 4000 }, { x: 2000, y: 0 }, { x: -2000, y: 0 }] });
  h.b.reload(h.t);
  h.run(30, (i) => ({ S1: [{ x: 0, y: 6000 + i * 30, speed: 300 }] }));   // someone in the next room
  assert.equal(h.b.snapshot(h.t).rooms[0].people.length, 0);
});
