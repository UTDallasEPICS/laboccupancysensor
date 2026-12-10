import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Store } from "../src/db.js";
import { Building } from "../src/building.js";
import { ingestBatch, unitConfig } from "../src/central.js";
import { readRecording } from "../src/sources/recording.js";
import { parseLine } from "../../shared/tracker.js";
import { findCompiler, ROOT } from "../tools/parity/parity.js";
import { unitBatches } from "../tools/unit-sim.js";

const T = 1796300000000;
const rect = (x0, y0, x1, y1) => [{ x: x0, y: y1 }, { x: x1, y: y1 }, { x: x1, y: y0 }, { x: x0, y: y0 }];
const batch = (o = {}) => ({ v: 1, unit: "U1", boot: 7, seq: 0, sent: T, layout: "x",
  visits: [{ zone: 0, person: 3, start: T, end: T + 60000 }],
  minutes: [{ t: T, occupiedMs: 60000, personMs: 90000, peak: 2, zones: {} }],
  heat: [{ t: T, cx: 1, cy: 2, ms: 60000 }], ...o });

test("a unit's first upload registers it, and its batch lands in the central tables", () => {
  const store = new Store(":memory:"), b = new Building(store);
  assert.deepEqual(ingestBatch(store, b, batch(), T), { ok: true });
  const s = store.sensors().find((x) => x.id === "U1");
  assert.equal(s.kind, "unit");
  assert.equal(store.visits(0, 9e15)[0].person, "U1-7-3");
  const day = new Date(T).toLocaleDateString("en-CA");
  assert.deepEqual(store.stats(day, s.roomId).roomTime.map((r) => [r.occupiedMs, r.personMs]), [[60000, 90000]]);
  assert.equal(store.db.prepare("SELECT peak FROM occupancy").get().peak, 2);
});

test("a retried batch counts once; a new seq counts again", () => {
  const store = new Store(":memory:"), b = new Building(store);
  ingestBatch(store, b, batch(), T);
  assert.deepEqual(ingestBatch(store, b, batch(), T + 5000), { ok: true, duplicate: true });
  ingestBatch(store, b, batch({ seq: 1, visits: [] }), T + 5000);
  assert.equal(store.db.prepare("SELECT occupied_ms AS o FROM room_time").get().o, 120000);
  assert.equal(store.visits(0, 9e15).length, 1);
});

test("bad batches are rejected, and a unit without a room is told to retry later", () => {
  const store = new Store(":memory:"), b = new Building(store);
  store.addRoom("A"); store.addRoom("B");                 // two rooms: a new unit isn't guessed into one
  assert.throws(() => ingestBatch(store, b, batch(), T), { status: 409 });
  assert.throws(() => ingestBatch(store, b, batch({ unit: "bad unit!" }), T), { status: 400 });
  assert.throws(() => ingestBatch(store, b, batch({ visits: [{ zone: 0, person: 1, start: 1000, end: 2000 }] }), T), { status: 400 });   // clock not set
  assert.equal(store.visits(0, 9e15).length, 0);
});

test("zone time for zones outside the unit's room is ignored", () => {
  const store = new Store(":memory:"), b = new Building(store);
  ingestBatch(store, b, batch(), T);
  const roomId = store.sensors()[0].roomId, other = store.addRoom("Other");
  const mine = store.addZone({ roomId, name: "Desk", kind: "area", polygon: rect(0, 0, 1000, 1000) });
  const theirs = store.addZone({ roomId: other, name: "X", kind: "area", polygon: rect(0, 0, 1000, 1000) });
  ingestBatch(store, b, batch({ seq: 1, visits: [], minutes: [{ t: T, occupiedMs: 1000, personMs: 1000, peak: 1, zones: { [mine]: [1000, 1000], [theirs]: [1000, 1000] } }] }), T);
  assert.deepEqual(store.db.prepare("SELECT zone_id AS z FROM zone_time").all().map((r) => r.z), [mine]);
});

test("unit config carries the room frame layout and a version that changes with it", () => {
  const store = new Store(":memory:"), b = new Building(store);
  ingestBatch(store, b, batch(), T);
  const a = unitConfig(store, "U1", 300000);
  assert.equal(a.room.name, "Room 1");
  store.addZone({ roomId: a.room.id, name: "Fan", kind: "ignore", polygon: rect(0, 0, 500, 500) });
  const c = unitConfig(store, "U1", 300000);
  assert.notEqual(a.layout, c.layout);
  assert.equal(c.zones[0].kind, "ignore");
});

// The whole path: a recording through the firmware's C++ (Room + Batcher) into the central tables must store
// exactly what the hub stores when it tracks the same recording itself.
test("unit uploads store exactly what the hub's own tracking stores", { skip: !findCompiler() && "no C++ compiler" }, async () => {
  const recording = path.join(ROOT, "samples/rd03d-2026-11-03.jsonl");
  const setup = (kind) => {
    const store = new Store(":memory:");
    const roomId = store.addRoom("Lab", rect(-2500, -100, 2500, 4000));
    const pose = { x: 0, y: 0, phi: Math.PI / 2 };
    store.addSensor({ id: "U", name: "U", kind, roomId, pose }); store.updateSensor("U", { name: "U", roomId, pose, mirror: false });
    store.addZone({ roomId, name: "Desk", kind: "area", polygon: rect(-1500, 1500, 1500, 3000) });
    store.addZone({ roomId, name: "Door", kind: "exit", polygon: rect(500, 3200, 1500, 4100) });
    store.addZone({ roomId, name: "Glare", kind: "ignore", polygon: rect(-600, -100, 600, 500) });
    return { store, building: new Building(store) };
  };
  const local = setup("rd03d");
  let next = null, last = null;
  for await (const { t, l } of readRecording(recording)) {
    last = t; next ??= t;
    while (next <= t) { local.building.tick(next); next += 100; }
    const m = parseLine(l); if (m?.type === "frame") local.building.ingest("U", "rd03d", m.dets, t);
  }
  local.building.tick(last + 100); local.building.shutdown(last + 100);

  const central = setup("unit");
  const cfg = unitConfig(central.store, "U", central.building.trackerOpts.maxHoldMs);
  const batches = unitBatches(recording, cfg, { unit: "U", every: 60000 });
  assert.ok(batches.length > 10);
  for (const bt of batches) ingestBatch(central.store, central.building, bt, T);

  const q = (s, sql) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  for (const sql of ["SELECT day, room_id, occupied_ms, person_ms FROM room_time ORDER BY day",
                     "SELECT day, zone_id, occupied_ms, person_ms FROM zone_time ORDER BY day, zone_id",
                     "SELECT day, cx, cy, ms FROM heat ORDER BY day, cx, cy",
                     "SELECT minute, occupied_ms, person_ms, peak FROM occupancy ORDER BY minute",
                     "SELECT zone_id, start, end FROM visits ORDER BY start, zone_id, end"])
    assert.deepEqual(q(central.store, sql), q(local.store, sql), sql);
  assert.ok(q(local.store, "SELECT * FROM visits").length > 0);
});

test("a batch on the unit's uptime clock (USB, no Wi-Fi yet) is shifted to the receiver's time", () => {
  const store = new Store(":memory:"), b = new Building(store);
  const up = batch({ clock: "uptime", sent: 600000, visits: [{ zone: 0, person: 1, start: 400000, end: 590000 }],
    minutes: [{ t: 540000, occupiedMs: 50000, personMs: 50000, peak: 1, zones: {} }], heat: [] });
  ingestBatch(store, b, up, T);
  const v = store.visits(0, 9e15)[0];
  assert.deepEqual([v.start, v.end], [T - 200000, T - 10000]);
  assert.equal(store.db.prepare("SELECT minute FROM occupancy").get().minute, Math.floor((T - 60000) / 60000) * 60000);
});

test("a batch without health keeps the unit's last health report", () => {
  const store = new Store(":memory:"), b = new Building(store);
  ingestBatch(store, b, batch({ health: { fps: 9.8 } }), T);
  ingestBatch(store, b, batch({ seq: 1, visits: [] }), T + 1000);
  assert.deepEqual(store.unitStatus()[0].health, { fps: 9.8 });
  assert.equal(store.unitStatus()[0].seq, 1);
});
