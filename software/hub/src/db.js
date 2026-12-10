// Central store. One SQLite file holds the building layout (rooms, sensors, zones) and everything
// measured (visits, time per zone/room per day, heatmap cells). Polygons and poses are JSON in mm.
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, polygon TEXT, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sensors (
  id TEXT PRIMARY KEY, name TEXT, kind TEXT NOT NULL, room_id INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  pose TEXT, mirror INTEGER NOT NULL DEFAULT 0, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS zones (
  id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('area', 'exit', 'ignore')), polygon TEXT NOT NULL);
-- zone_id NULL = time in the room itself
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL, zone_id INTEGER, person TEXT NOT NULL,
  start INTEGER NOT NULL, end INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS visits_start ON visits(start);
-- occupied_ms: time with at least one person; person_ms: summed over people
CREATE TABLE IF NOT EXISTS zone_time (
  day TEXT NOT NULL, zone_id INTEGER NOT NULL, occupied_ms INTEGER NOT NULL, person_ms INTEGER NOT NULL,
  PRIMARY KEY (day, zone_id));
CREATE TABLE IF NOT EXISTS room_time (
  day TEXT NOT NULL, room_id INTEGER NOT NULL, occupied_ms INTEGER NOT NULL, person_ms INTEGER NOT NULL,
  PRIMARY KEY (day, room_id));
CREATE TABLE IF NOT EXISTS heat (
  room_id INTEGER NOT NULL, day TEXT NOT NULL, cx INTEGER NOT NULL, cy INTEGER NOT NULL, ms INTEGER NOT NULL,
  PRIMARY KEY (room_id, day, cx, cy));
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- per-minute occupancy (minute = Unix ms of the minute's start): when in the day rooms are used
CREATE TABLE IF NOT EXISTS occupancy (
  room_id INTEGER NOT NULL, minute INTEGER NOT NULL, occupied_ms INTEGER NOT NULL, person_ms INTEGER NOT NULL,
  peak INTEGER NOT NULL, PRIMARY KEY (room_id, minute));
-- upload batches already applied, so a unit retrying an upload is counted once
CREATE TABLE IF NOT EXISTS ingest_batches (
  unit TEXT NOT NULL, boot INTEGER NOT NULL, seq INTEGER NOT NULL, received INTEGER NOT NULL,
  PRIMARY KEY (unit, boot, seq));
-- the last report from each radar unit
CREATE TABLE IF NOT EXISTS unit_status (
  unit TEXT PRIMARY KEY, received INTEGER NOT NULL, boot INTEGER, seq INTEGER, layout TEXT, health TEXT);
`;

const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (v) => (v == null ? null : JSON.parse(v));
const roundPt = (p) => ({ x: Math.round(p.x), y: Math.round(p.y) });

export class Store {
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    this.#migrate();
    this.q = Object.fromEntries(Object.entries({
      rooms: "SELECT * FROM rooms ORDER BY id",
      addRoom: "INSERT INTO rooms (name, polygon, created) VALUES (?, ?, ?)",
      updRoom: "UPDATE rooms SET name = ?, polygon = ? WHERE id = ?",
      delRoom: "DELETE FROM rooms WHERE id = ?",
      sensors: "SELECT * FROM sensors ORDER BY id",
      addSensor: "INSERT INTO sensors (id, name, kind, room_id, pose, mirror, last_seen) VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT(id) DO NOTHING",
      updSensor: "UPDATE sensors SET name = ?, room_id = ?, pose = ?, mirror = ? WHERE id = ?",
      seenSensor: "UPDATE sensors SET last_seen = ? WHERE id = ?",
      zones: "SELECT * FROM zones ORDER BY id",
      addZone: "INSERT INTO zones (room_id, name, kind, polygon) VALUES (?, ?, ?, ?)",
      updZone: "UPDATE zones SET name = ?, kind = ?, polygon = ? WHERE id = ?",
      delZone: "DELETE FROM zones WHERE id = ?",
      addVisit: "INSERT INTO visits (room_id, zone_id, person, start, end) VALUES (?, ?, ?, ?, ?)",
      bumpZone: `INSERT INTO zone_time VALUES (?, ?, ?, ?) ON CONFLICT(day, zone_id)
                 DO UPDATE SET occupied_ms = occupied_ms + excluded.occupied_ms, person_ms = person_ms + excluded.person_ms`,
      bumpRoom: `INSERT INTO room_time VALUES (?, ?, ?, ?) ON CONFLICT(day, room_id)
                 DO UPDATE SET occupied_ms = occupied_ms + excluded.occupied_ms, person_ms = person_ms + excluded.person_ms`,
      bumpHeat: `INSERT INTO heat VALUES (?, ?, ?, ?, ?) ON CONFLICT(room_id, day, cx, cy) DO UPDATE SET ms = ms + excluded.ms`,
      bumpOcc: `INSERT INTO occupancy VALUES (?, ?, ?, ?, ?) ON CONFLICT(room_id, minute)
                DO UPDATE SET occupied_ms = occupied_ms + excluded.occupied_ms, person_ms = person_ms + excluded.person_ms,
                              peak = MAX(peak, excluded.peak)`,
      setKind: "UPDATE sensors SET kind = ? WHERE id = ?",
      batchSeen: "SELECT 1 FROM ingest_batches WHERE unit = ? AND boot = ? AND seq = ?",
      addBatch: "INSERT INTO ingest_batches VALUES (?, ?, ?, ?)",
      setStatus: `INSERT INTO unit_status VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(unit) DO UPDATE SET
                  received = excluded.received, boot = excluded.boot, seq = excluded.seq, layout = excluded.layout,
                  health = COALESCE(excluded.health, health)`,
      getSetting: "SELECT value FROM settings WHERE key = ?",
      setSetting: "INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    }).map(([k, sql]) => [k, this.db.prepare(sql)]));
  }

  // ---- layout ----
  // Zones gained the 'ignore' kind. SQLite can't change a CHECK constraint, so rebuild the table once.
  #migrate() {
    const sql = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'zones'").get()?.sql ?? "";
    if (sql.includes("'ignore'")) return;
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.db.exec(`BEGIN;
        CREATE TABLE zones_new (
          id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
          name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('area', 'exit', 'ignore')), polygon TEXT NOT NULL);
        INSERT INTO zones_new (id, room_id, name, kind, polygon) SELECT id, room_id, name, kind, polygon FROM zones;
        DROP TABLE zones;
        ALTER TABLE zones_new RENAME TO zones;
        COMMIT;`);
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    finally { this.db.exec("PRAGMA foreign_keys = ON"); }
  }

  rooms() { return this.q.rooms.all().map((r) => ({ id: r.id, name: r.name, polygon: parse(r.polygon) })); }
  addRoom(name, polygon = null) { return Number(this.q.addRoom.run(name, json(polygon), Date.now()).lastInsertRowid); }
  updateRoom(id, { name, polygon }) { this.q.updRoom.run(name, json(polygon), id); }
  deleteRoom(id) { this.q.delRoom.run(id); }

  sensors() {
    return this.q.sensors.all().map((s) => ({ id: s.id, name: s.name, kind: s.kind, roomId: s.room_id,
      pose: parse(s.pose), mirror: !!s.mirror, lastSeen: s.last_seen }));
  }
  addSensor({ id, name, kind, roomId, pose }) { this.q.addSensor.run(id, name, kind, roomId ?? null, json(pose), Date.now()); }
  updateSensor(id, { name, roomId, pose, mirror }) { this.q.updSensor.run(name, roomId ?? null, json(pose), mirror ? 1 : 0, id); }
  sensorSeen(id, t) { this.q.seenSensor.run(t, id); }
  setSensorKind(id, kind) { this.q.setKind.run(kind, id); }

  // ---- radar units uploading their own results ----
  batchSeen(unit, boot, seq) { return !!this.q.batchSeen.get(unit, boot, seq); }
  setUnitStatus(unit, { received, boot, seq, layout, health }) {
    this.q.setStatus.run(unit, received, boot, seq, layout ?? null, health && typeof health === "object" ? JSON.stringify(health) : null);
  }
  unitStatus() {
    return this.db.prepare("SELECT * FROM unit_status ORDER BY unit").all()
      .map((u) => ({ unit: u.unit, received: u.received, boot: u.boot, seq: u.seq, layout: u.layout, health: parse(u.health) }));
  }

  zones() {
    return this.q.zones.all().map((z) => ({ id: z.id, roomId: z.room_id, name: z.name, kind: z.kind, polygon: parse(z.polygon) }));
  }
  addZone({ roomId, name, kind, polygon }) { return Number(this.q.addZone.run(roomId, name, kind, json(polygon)).lastInsertRowid); }
  updateZone(id, { name, kind, polygon }) { this.q.updZone.run(name, kind, json(polygon), id); }
  deleteZone(id) { this.q.delZone.run(id); }

  setting(key, fallback) { const r = this.q.getSetting.get(key); return r ? JSON.parse(r.value) : fallback; }
  setSetting(key, value) { this.q.setSetting.run(key, JSON.stringify(value)); }

  // ---- measurements (batched by the caller) ----
  // `batch` ({unit, boot, seq, received}): an upload being applied; recorded in the same transaction.
  writeBatch({ visits = [], zoneTime = [], roomTime = [], heat = [], occupancy = [], batch = null }) {
    if (!batch && !visits.length && !zoneTime.length && !roomTime.length && !heat.length && !occupancy.length) return;
    this.db.exec("BEGIN");
    try {
      if (batch) this.q.addBatch.run(batch.unit, batch.boot, batch.seq, batch.received);
      for (const o of occupancy) this.q.bumpOcc.run(o.roomId, o.minute, Math.round(o.occupiedMs), Math.round(o.personMs), o.peak);
      for (const v of visits) this.q.addVisit.run(v.roomId, v.zoneId ?? null, v.person, v.start, v.end);
      for (const z of zoneTime) this.q.bumpZone.run(z.day, z.zoneId, Math.round(z.occupiedMs), Math.round(z.personMs));
      for (const r of roomTime) this.q.bumpRoom.run(r.day, r.roomId, Math.round(r.occupiedMs), Math.round(r.personMs));
      for (const h of heat) this.q.bumpHeat.run(h.roomId, h.day, h.cx, h.cy, Math.round(h.ms));
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  stats(day, roomId) {
    const zoneTime = this.db.prepare(
      "SELECT zone_id AS zoneId, occupied_ms AS occupiedMs, person_ms AS personMs FROM zone_time WHERE day = ?").all(day);
    const roomTime = this.db.prepare(
      "SELECT room_id AS roomId, occupied_ms AS occupiedMs, person_ms AS personMs FROM room_time WHERE day = ?").all(day);
    const heat = roomId == null ? [] : this.db.prepare(
      "SELECT cx, cy, ms FROM heat WHERE room_id = ? AND day = ?").all(roomId, day);
    const plain = (rows) => rows.map((r) => ({ ...r }));   // node:sqlite rows have a null prototype
    return { day, zoneTime: plain(zoneTime), roomTime: plain(roomTime), heat: plain(heat) };
  }

  visits(from, to) {
    return this.db.prepare(`
      SELECT v.person, v.start, v.end, r.name AS room, z.name AS zone FROM visits v
      LEFT JOIN rooms r ON r.id = v.room_id LEFT JOIN zones z ON z.id = v.zone_id
      WHERE v.start < ? AND v.end > ? ORDER BY v.start`).all(to, from);
  }

  resetStats(roomId) {
    const zoneIds = this.zones().filter((z) => z.roomId === roomId).map((z) => z.id);
    this.db.exec("BEGIN");
    this.db.prepare("DELETE FROM visits WHERE room_id = ?").run(roomId);
    this.db.prepare("DELETE FROM room_time WHERE room_id = ?").run(roomId);
    this.db.prepare("DELETE FROM heat WHERE room_id = ?").run(roomId);
    this.db.prepare("DELETE FROM occupancy WHERE room_id = ?").run(roomId);
    for (const id of zoneIds) this.db.prepare("DELETE FROM zone_time WHERE zone_id = ?").run(id);
    this.db.exec("COMMIT");
  }

  // Re-express a room's zones and heat through mapPoint (see geometry.reanchor). Heat cells are re-binned
  // by their centres.
  reanchorRoom(roomId, mapPoint, cellMm) {
    const zones = this.zones().filter((z) => z.roomId === roomId);
    const heat = this.db.prepare("SELECT day, cx, cy, ms FROM heat WHERE room_id = ?").all(roomId);
    this.db.exec("BEGIN");
    try {
      for (const z of zones) this.q.updZone.run(z.name, z.kind, json(z.polygon.map((p) => roundPt(mapPoint(p)))), z.id);
      this.db.prepare("DELETE FROM heat WHERE room_id = ?").run(roomId);
      for (const h of heat) {
        const c = mapPoint({ x: (h.cx + 0.5) * cellMm, y: (h.cy + 0.5) * cellMm });
        this.q.bumpHeat.run(roomId, h.day, Math.floor(c.x / cellMm), Math.floor(c.y / cellMm), h.ms);
      }
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  close() { this.db.close(); }
}
