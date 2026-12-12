import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.js";
import { Building } from "../src/building.js";
import { createApi } from "../src/api.js";
import { Recorder } from "../src/sources/recording.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let api, base, store, building;

before(async () => {
  store = new Store(":memory:");
  building = new Building(store);
  building.ingest("S1", "rd03d", [], Date.now());
  api = createApi({ store, building, recorder: new Recorder("/tmp/unused"), root, log: { error() {} } });
  await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${api.server.address().port}`;
});
after(() => api.close());

const call = async (method, p, body) => {
  const res = await fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text() };
};
const square = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }];

test("layout lists the auto-created room and sensor", async () => {
  const { body } = await call("GET", "/api/layout");
  assert.equal(body.rooms.length, 1);
  assert.equal(body.sensors[0].id, "S1");
});

test("zones: create, update, delete, with validation", async () => {
  const { body: { id } } = await call("POST", "/api/zones", { roomId: 1, name: "Desk", kind: "area", polygon: square });
  assert.equal((await call("PUT", `/api/zones/${id}`, { kind: "exit" })).status, 200);
  assert.equal(store.zones()[0].kind, "exit");
  assert.equal((await call("POST", "/api/zones", { roomId: 1, name: "x", kind: "area", polygon: [{ x: 0 }] })).status, 400);
  assert.equal((await call("POST", "/api/zones", { roomId: 1, name: "x", kind: "bogus", polygon: square })).status, 400);
  assert.equal((await call("POST", "/api/zones", { roomId: 99, name: "x", kind: "area", polygon: square })).status, 404);
  assert.equal((await call("DELETE", `/api/zones/${id}`)).status, 200);
  assert.equal(store.zones().length, 0);
});

test("sensor pose and room walls can be set", async () => {
  assert.equal((await call("PUT", "/api/sensors/S1", { pose: { x: 100, y: 0, phi: 1.5 }, mirror: true })).status, 200);
  assert.deepEqual(store.sensors()[0].pose, { x: 100, y: 0, phi: 1.5 });
  assert.equal(store.sensors()[0].mirror, true);
  assert.equal((await call("PUT", "/api/rooms/1", { polygon: square })).status, 200);
  assert.equal((await call("PUT", "/api/rooms/1", { polygon: null })).status, 200);
  assert.equal(store.rooms()[0].polygon, null);
  assert.equal((await call("PUT", "/api/sensors/S1", { pose: { x: "a" } })).status, 400);
});

test("correcting the only sensor's pose re-anchors the room's zones and heat", async () => {
  await call("PUT", "/api/sensors/S1", { pose: { x: 0, y: 0, phi: Math.PI / 2 }, mirror: false });
  const { body: { id } } = await call("POST", "/api/zones", { roomId: 1, name: "Desk", kind: "area",
    polygon: [{ x: -1000, y: 2000 }, { x: 0, y: 2000 }, { x: 0, y: 3000 }] });
  store.writeBatch({ heat: [{ roomId: 1, day: "2026-10-14", cx: -3, cy: 12, ms: 5000 }] });   // cell centre (-500, 2500)
  await call("PUT", "/api/sensors/S1", { pose: { x: 2000, y: 0, phi: Math.PI / 2 } });
  const z = store.zones().find((q) => q.id === id);
  assert.deepEqual(z.polygon[0], { x: 1000, y: 2000 });
  assert.deepEqual(store.stats("2026-10-14", 1).heat, [{ cx: 7, cy: 12, ms: 5000 }]);       // (1500, 2500)
  await call("PUT", "/api/sensors/S1", { mirror: true });                                    // mirror flips about the sensor's axis
  assert.deepEqual(store.zones().find((q) => q.id === id).polygon[0], { x: 3000, y: 2000 });
  await call("DELETE", `/api/zones/${id}`);
  await call("PUT", "/api/sensors/S1", { mirror: false });
});

test("bad JSON is a 400, unknown API path a 404", async () => {
  const res = await fetch(base + "/api/zones", { method: "POST", body: "{nope" });
  assert.equal(res.status, 400);
  assert.equal((await call("GET", "/api/nope")).status, 404);
});

test("serves the UI and shared modules, nothing else", async () => {
  assert.equal((await call("GET", "/")).status, 200);
  assert.equal((await call("GET", "/shared/units.js")).status, 200);
  for (const p of ["/hub/src/db.js", "/web/../hub/src/db.js", "/%2e%2e/hub/package.json", "/esphome/secrets.yaml"])
    assert.equal((await call("GET", p)).status, 404, p);
});

test("live stream sends a snapshot immediately", async () => {
  const first = await new Promise((resolve, reject) => {
    const req = http.get(base + "/api/live", (res) => {
      res.setEncoding("utf8");
      res.once("data", (chunk) => { req.destroy(); resolve(chunk); });
    });
    req.on("error", reject);
  });
  const snap = JSON.parse(first.replace(/^data: /, ""));
  assert.ok(Array.isArray(snap.rooms) && Array.isArray(snap.sensors));
});

test("visits export is CSV", async () => {
  const { status, body } = await call("GET", "/api/visits.csv");
  assert.equal(status, 200);
  assert.match(body, /^"person","room","zone"/);
});
