// The live model of the building: which sensor is in which room, a tracker per room, and the
// accounting that turns tracks into visits, zone/room time and heat. Pure with respect to time:
// every entry point takes `now`, so recordings can be replayed deterministically.
import { Tracker, stateOf, TRACKER_DEFAULTS } from "../../shared/tracker.js";
import { sensorToRoom, roomToSensor, inPolygon, distToPolygon, reanchor } from "../../shared/geometry.js";

export const DEFAULT_POSE = { x: 0, y: 0, phi: Math.PI / 2 };   // room frame = sensor frame
const FOV_RAD = (60 * Math.PI) / 180, RANGE_MM = 8000;           // RD-03D: ±60°, 8 m
const FRESH_MS = 300;          // a sensor's last frame counts toward the room's picture for this long
const LIVE_MS = 2000;          // no frame from any of a room's sensors for this long = room is blind
const BLIND_RESET_MS = 60000;  // blind this long = nothing can be inferred any more; end everyone's visit
const MAX_TICK_MS = 5000;      // longer gaps between ticks (process stalled, Mac asleep) are not counted
const MIN_VISIT_MS = 3000;     // shorter zone visits are noise (walking through)
const ROOM_MARGIN_MM = 400;    // detections this far outside the walls still count (walls aren't exact)
export const HEAT_CELL_MM = 200;

export const dayKey = (t) => new Date(t).toLocaleDateString("en-CA");   // local YYYY-MM-DD

export class Building {
  constructor(store) {
    this.store = store;
    this.rooms = new Map();     // id -> runtime
    this.sensors = new Map();   // id -> runtime
    this.pending = emptyPending();
    this.trackerOpts = { ...TRACKER_DEFAULTS, maxHoldMs: store.setting("maxHoldMs", TRACKER_DEFAULTS.maxHoldMs) };
    this.reload(0);
  }

  // ---- layout ----

  // Re-read rooms/sensors/zones. Tracks survive layout edits: wall changes leave them as they are, and when a
  // room's only sensor gets a corrected pose/mirror they are re-expressed through it. Only a change in which
  // sensors a room has (or a pose change in a multi-sensor room) starts the room's tracking over. Zone visits
  // for changed or deleted zones are closed.
  reload(now) {
    const rooms = this.store.rooms(), sensors = this.store.sensors(), zones = this.store.zones();
    const seen = new Set();
    for (const r of rooms) {
      seen.add(r.id);
      const mine = sensors.filter((s) => s.roomId === r.id);
      const setup = mine.map((s) => ({ id: s.id, pose: s.pose, mirror: s.mirror }));
      let rt = this.rooms.get(r.id);
      if (rt) {
        const before = rt.setup, sameSet = JSON.stringify(before.map((s) => s.id)) === JSON.stringify(setup.map((s) => s.id));
        const posesChanged = JSON.stringify(before) !== JSON.stringify(setup);
        if (!sameSet || (posesChanged && setup.length > 1) || (posesChanged && (!before[0]?.pose || !setup[0]?.pose))) {
          this.#endAll(rt, now, "reconfigured");
          rt.latest.clear();
        } else if (posesChanged) {
          for (const t of rt.tracker.tracks) Object.assign(t, reanchor(t, before[0], setup[0]));
          rt.latest.clear();
        }
        rt.setup = setup;
      } else {
        rt = { id: r.id, tracker: new Tracker(this.trackerOpts), latest: new Map(), open: new Map(),
               lastFrameAt: -Infinity, lastTick: null, setup };
        this.rooms.set(r.id, rt);
      }
      const newZones = zones.filter((z) => z.roomId === r.id);
      for (const [trackId, open] of rt.open) for (const [zoneId, start] of open.zones) {
        const before = rt.zones?.find((z) => z.id === zoneId), after = newZones.find((z) => z.id === zoneId);
        if (!after || JSON.stringify(after.polygon) !== JSON.stringify(before?.polygon)) {
          this.#closeVisit(rt, open.person, zoneId, start, now);
          open.zones.delete(zoneId);
        }
      }
      Object.assign(rt, { name: r.name, polygon: r.polygon, zones: newZones, sensorIds: mine.map((s) => s.id) });
    }
    for (const [id, rt] of this.rooms) if (!seen.has(id)) { this.#endAll(rt, now, "deleted"); this.rooms.delete(id); }
    for (const s of sensors) {
      const rt = this.sensors.get(s.id) ?? { lastFrameAt: -Infinity, frameTimes: [], raw: [], lastPersist: 0 };
      this.sensors.set(s.id, Object.assign(rt, s));
    }
  }

  setMaxHold(ms) {
    this.trackerOpts.maxHoldMs = ms;
    for (const rt of this.rooms.values()) rt.tracker.o.maxHoldMs = ms;
  }

  // A sensor reported in for the first time: remember it, and put it in a room if that's unambiguous
  // (no rooms yet, or exactly one room and it has no sensor). Otherwise it waits to be assigned.
  #register(id, kind, now) {
    let roomId = null;
    const rooms = this.store.rooms(), sensors = this.store.sensors();
    if (!rooms.length) roomId = this.store.addRoom("Room 1");
    else if (rooms.length === 1 && !sensors.some((s) => s.roomId === rooms[0].id)) roomId = rooms[0].id;
    this.store.addSensor({ id, name: id, kind, roomId, pose: roomId ? DEFAULT_POSE : null });
    this.reload(now);
  }

  // ---- input ----

  // dets in the sensor's own frame (mm, mm/s)
  ingest(sensorId, kind, dets, now) {
    if (!this.sensors.has(sensorId)) this.#register(sensorId, kind, now);
    const s = this.sensors.get(sensorId);
    s.lastFrameAt = now;
    s.raw = dets;
    s.frameTimes.push(now);
    while (s.frameTimes.length && now - s.frameTimes[0] > 2000) s.frameTimes.shift();
    if (now - s.lastPersist > 30000) { this.store.sensorSeen(sensorId, now); s.lastPersist = now; }

    const room = this.rooms.get(s.roomId);
    if (!room || !s.pose) return;
    const inRoom = room.polygon
      ? (p) => inPolygon(room.polygon, p.x, p.y) || distToPolygon(room.polygon, p.x, p.y) < ROOM_MARGIN_MM
      : () => true;
    const roomDets = dets
      .map((d) => ({ ...sensorToRoom({ x: s.mirror ? -d.x : d.x, y: d.y }, s.pose), speed: d.speed }))
      .filter(inRoom);
    room.latest.set(sensorId, { dets: roomDets, at: now });
    room.lastFrameAt = now;
  }

  // ---- clock ----

  // Advance every room to `now`: run its tracker on the freshest detections from all of its sensors,
  // then account the elapsed time. Call ~10 Hz.
  tick(now) {
    for (const room of this.rooms.values()) {
      const live = now - room.lastFrameAt < LIVE_MS;
      const dt = room.lastTick == null ? 0 : Math.min(now - room.lastTick, MAX_TICK_MS);
      room.lastTick = now;
      if (!live) {
        if (room.tracker.people.length && now - room.lastFrameAt > BLIND_RESET_MS) {
          this.#endAll(room, room.lastFrameAt, "blind");
        }
        continue;
      }
      const dets = [];
      for (const { dets: d, at } of room.latest.values()) if (now - at <= FRESH_MS) dets.push(...d);
      for (const ev of room.tracker.step(dets, now, (x, y) => this.#isExit(room, x, y))) {
        if (ev.type === "enter") room.open.set(ev.track.id, { person: personKey(room, ev.track), start: now, zones: new Map() });
        else this.#endTrack(room, ev.track, ev.reason === "timeout" ? ev.track.lastSeen : now, ev.reason === "duplicate");
      }
      if (dt > 0) this.#account(room, now, dt);
    }
  }

  #isExit(room, x, y) {
    if (room.zones.some((z) => z.kind === "exit" && inPolygon(z.polygon, x, y))) return true;
    if (room.polygon) return !inPolygon(room.polygon, x, y);
    // No walls drawn: the edge of what the room's sensors can see is the way out.
    return !room.sensorIds.some((id) => {
      const s = this.sensors.get(id);
      if (!s?.pose) return false;
      const p = roomToSensor({ x, y }, s.pose);
      return Math.abs(Math.atan2(p.x, p.y)) < FOV_RAD - 0.17 && Math.hypot(p.x, p.y) < RANGE_MM - 700;
    });
  }

  #account(room, now, dt) {
    const day = dayKey(now), people = room.tracker.people;
    if (people.length) bump(this.pending.roomTime, `${day}|${room.id}`, { day, roomId: room.id }, dt, dt * people.length);
    const perZone = new Map();
    for (const t of people) {
      const cx = Math.floor(t.x / HEAT_CELL_MM), cy = Math.floor(t.y / HEAT_CELL_MM);
      const hk = `${room.id}|${day}|${cx}|${cy}`;
      const h = this.pending.heat.get(hk) ?? { roomId: room.id, day, cx, cy, ms: 0 };
      h.ms += dt;
      this.pending.heat.set(hk, h);

      const open = room.open.get(t.id);
      for (const z of room.zones) {
        if (z.kind !== "area") continue;
        const inside = inPolygon(z.polygon, t.x, t.y);
        if (inside) perZone.set(z.id, (perZone.get(z.id) ?? 0) + 1);
        if (!open) continue;
        if (inside && !open.zones.has(z.id)) open.zones.set(z.id, now);
        else if (!inside && open.zones.has(z.id)) { this.#closeVisit(room, open.person, z.id, open.zones.get(z.id), now); open.zones.delete(z.id); }
      }
    }
    for (const [zoneId, n] of perZone) bump(this.pending.zoneTime, `${day}|${zoneId}`, { day, zoneId }, dt, dt * n);
  }

  #endTrack(room, track, end, discard = false) {
    const open = room.open.get(track.id);
    if (!open) return;
    room.open.delete(track.id);
    if (discard) return;
    for (const [zoneId, start] of open.zones) this.#closeVisit(room, open.person, zoneId, start, end);
    this.#closeVisit(room, open.person, null, open.start, end);
  }

  #endAll(room, end, reason) {
    for (const ev of room.tracker.clear(reason)) this.#endTrack(room, ev.track, end);
  }

  #closeVisit(room, person, zoneId, start, end) {
    if (end - start >= MIN_VISIT_MS) this.pending.visits.push({ roomId: room.id, zoneId, person, start, end });
  }

  // ---- output ----

  flush() {
    const p = this.pending;
    this.pending = emptyPending();
    this.store.writeBatch({ visits: p.visits, zoneTime: [...p.zoneTime.values()], roomTime: [...p.roomTime.values()], heat: [...p.heat.values()] });
  }

  shutdown(now) {
    for (const room of this.rooms.values()) for (const t of room.tracker.people) this.#endTrack(room, t, now);
    this.flush();
  }

  // Today's totals including what hasn't been flushed yet.
  stats(day, roomId) {
    const s = this.store.stats(day, roomId);
    const add = (rows, key, pend) => {
      for (const v of pend.values()) {
        if (v.day !== day) continue;
        const row = rows.find((r) => r[key] === v[key]);
        if (row) { row.occupiedMs += v.occupiedMs; row.personMs += v.personMs; } else rows.push({ [key]: v[key], occupiedMs: v.occupiedMs, personMs: v.personMs });
      }
    };
    add(s.zoneTime, "zoneId", this.pending.zoneTime);
    add(s.roomTime, "roomId", this.pending.roomTime);
    for (const h of this.pending.heat.values()) {
      if (h.roomId !== roomId || h.day !== day) continue;
      const row = s.heat.find((r) => r.cx === h.cx && r.cy === h.cy);
      if (row) row.ms += h.ms; else s.heat.push({ cx: h.cx, cy: h.cy, ms: h.ms });
    }
    return s;
  }

  snapshot(now) {
    return {
      t: now,
      rooms: [...this.rooms.values()].map((r) => ({
        id: r.id,
        live: now - r.lastFrameAt < LIVE_MS,
        people: r.tracker.people.map((t) => ({
          key: personKey(r, t), x: Math.round(t.x), y: Math.round(t.y), state: stateOf(t),
          since: r.open.get(t.id)?.start ?? t.born, lastSeen: t.lastSeen,
          zones: [...(r.open.get(t.id)?.zones ?? new Map())].map(([id, since]) => ({ id, since })),
        })),
      })),
      sensors: [...this.sensors.values()].map((s) => ({
        id: s.id, live: now - s.lastFrameAt < LIVE_MS,
        fps: s.frameTimes.length > 1 ? (s.frameTimes.length - 1) / ((s.frameTimes.at(-1) - s.frameTimes[0]) / 1000) : 0,
        raw: s.raw,
      })),
    };
  }
}

// Anonymous, unique across restarts: the radar can't tell who anyone is, only that it's the same track.
const SESSION = Date.now().toString(36);
const personKey = (room, t) => `${SESSION}-${room.id}-${t.id}`;
const emptyPending = () => ({ visits: [], zoneTime: new Map(), roomTime: new Map(), heat: new Map() });
function bump(map, key, base, occupiedMs, personMs) {
  const row = map.get(key) ?? { ...base, occupiedMs: 0, personMs: 0 };
  row.occupiedMs += occupiedMs; row.personMs += personMs;
  map.set(key, row);
}
