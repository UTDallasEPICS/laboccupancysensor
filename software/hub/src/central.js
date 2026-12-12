// The central side of the radar units: each unit tracks people on board (esphome/components/presence) and
// uploads what it concluded in batches (presence::Batcher). This applies those batches to the same tables
// the hub's own tracking writes, so every unit's data lands in one database, and hands each unit the room
// layout it should track with.
//
// Batch (v1), all times Unix ms:
//   { v: 1, unit, boot, seq, sent, layout, health?: {...},
//     visits:  [{ zone, person, start, end }]                 zone 0 = the room itself
//     minutes: [{ t, occupiedMs, personMs, peak, zones: { <zoneId>: [occupiedMs, personMs] } }]
//     heat:    [{ t, cx, cy, ms }] }                          cells of HEAT_CELL_MM in the room frame
// Everything is additive; (unit, boot, seq) makes a retried upload count once.
// clock: "uptime" marks a batch from a unit that doesn't know the time yet (no Wi-Fi, so no SNTP): its times are
// milliseconds since boot. Only valid for a batch delivered the moment it was made (over USB): the receiver
// shifts every time by (its own time - sent).
import { dayKey, DEFAULT_POSE } from "./building.js";

export class BatchError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const MAX_ITEMS = 2000;
const isInt = (v) => Number.isSafeInteger(v);
const isTime = (v) => isInt(v) && v > 1.5e12 && v < 4.2e12;   // 2017..2103: a unit with an unset clock is rejected

function validate(b) {
  const bad = (m) => { throw new BatchError(400, m); };
  if (!b || typeof b !== "object") bad("batch must be a JSON object");
  if (b.v !== 1) bad("unsupported batch version");
  if (typeof b.unit !== "string" || !/^[\w:.-]{1,64}$/.test(b.unit)) bad("unit must be 1-64 of [A-Za-z0-9_:.-]");
  if (!isInt(b.boot) || b.boot < 0 || !isInt(b.seq) || b.seq < 0) bad("boot and seq must be non-negative integers");
  for (const k of ["visits", "minutes", "heat"]) {
    if (b[k] === undefined) b[k] = [];
    if (!Array.isArray(b[k]) || b[k].length > MAX_ITEMS) bad(`${k} must be an array of at most ${MAX_ITEMS}`);
  }
  for (const v of b.visits)
    if (!isInt(v?.zone) || !isInt(v.person) || !isTime(v.start) || !isTime(v.end) || v.end < v.start) bad("bad visit");
  for (const m of b.minutes) {
    if (!isTime(m?.t) || !isInt(m.occupiedMs) || !isInt(m.personMs) || !isInt(m.peak ?? 0) || m.occupiedMs < 0 || m.personMs < 0) bad("bad minute");
    if (m.zones !== undefined && (typeof m.zones !== "object" || Object.values(m.zones).some((z) => !Array.isArray(z) || !z.every(isInt)))) bad("bad minute zones");
  }
  for (const h of b.heat) if (!isTime(h?.t) || !isInt(h.cx) || !isInt(h.cy) || !isInt(h.ms) || h.ms < 0) bad("bad heat cell");
  if (b.layout !== undefined && typeof b.layout !== "string") bad("layout must be a string");
  return b;
}

// Apply one batch. Returns { ok, duplicate? }. Throws BatchError (4xx) for a batch that can never be applied,
// and 409 when the unit isn't in a room yet (the unit keeps it queued and retries).
export function ingestBatch(store, building, raw, now = Date.now()) {
  const b = validate(fromUptime(raw, now));
  if (store.batchSeen(b.unit, b.boot, b.seq)) return { ok: true, duplicate: true };
  const unit = building.ensureUnit(b.unit, now);
  store.setUnitStatus(b.unit, { received: now, boot: b.boot, seq: b.seq, layout: b.layout, health: b.health });
  building.unitReported?.(b.unit, now, b.health);
  if (unit.roomId == null) throw new BatchError(409, "unit is not assigned to a room yet");
  const roomId = unit.roomId;
  const zoneIds = new Set(store.zones().filter((z) => z.roomId === roomId && z.kind === "area").map((z) => z.id));
  const person = (p) => `${b.unit}-${b.boot}-${p}`;

  const visits = b.visits
    .filter((v) => v.zone === 0 || zoneIds.has(v.zone))
    .map((v) => ({ roomId, zoneId: v.zone === 0 ? null : v.zone, person: person(v.person), start: v.start, end: v.end }));
  const roomTime = new Map(), zoneTime = new Map(), occupancy = new Map(), heat = new Map();
  const add = (map, key, base, occ, per) => {
    const r = map.get(key) ?? { ...base, occupiedMs: 0, personMs: 0 };
    r.occupiedMs += occ; r.personMs += per; map.set(key, r);
  };
  for (const m of b.minutes) {
    const day = dayKey(m.t), minute = Math.floor(m.t / 60000) * 60000;
    add(roomTime, day, { day, roomId }, m.occupiedMs, m.personMs);
    const o = occupancy.get(minute) ?? { roomId, minute, occupiedMs: 0, personMs: 0, peak: 0 };
    o.occupiedMs += m.occupiedMs; o.personMs += m.personMs; o.peak = Math.max(o.peak, m.peak ?? 0);
    occupancy.set(minute, o);
    for (const [id, [occ, per]] of Object.entries(m.zones ?? {}))
      if (zoneIds.has(+id)) add(zoneTime, `${day}|${id}`, { day, zoneId: +id }, occ, per);
  }
  for (const h of b.heat) {
    const day = dayKey(h.t), k = `${day}|${h.cx}|${h.cy}`;
    const c = heat.get(k) ?? { roomId, day, cx: h.cx, cy: h.cy, ms: 0 };
    c.ms += h.ms; heat.set(k, c);
  }
  store.writeBatch({
    visits, roomTime: [...roomTime.values()], zoneTime: [...zoneTime.values()], occupancy: [...occupancy.values()],
    heat: [...heat.values()], batch: { unit: b.unit, boot: b.boot, seq: b.seq, received: now },
  });
  return { ok: true };
}

function fromUptime(b, now) {
  if (b?.clock !== "uptime") return b;
  if (!Number.isSafeInteger(b.sent)) throw new BatchError(400, "an uptime-clock batch needs sent");
  const d = now - b.sent, shift = (t) => (Number.isSafeInteger(t) ? t + d : t);
  return { ...b, clock: undefined, sent: now,
    visits: (b.visits ?? []).map((v) => ({ ...v, start: shift(v.start), end: shift(v.end) })),
    minutes: (b.minutes ?? []).map((m) => ({ ...m, t: shift(m.t) })),
    heat: (b.heat ?? []).map((h) => ({ ...h, t: shift(h.t) })) };
}

// What a unit needs to track its room, in the room frame. `layout` is a version string: the unit re-fetches
// when it changes and stamps its batches with the one it used.
export function unitConfig(store, unitId, maxHoldMs) {
  const s = store.sensors().find((x) => x.id === unitId);
  if (!s) throw new BatchError(404, "unknown unit (it registers with its first upload)");
  const room = store.rooms().find((r) => r.id === s.roomId);
  const body = {
    unit: s.id, room: room ? { id: room.id, name: room.name } : null,
    pose: s.pose ?? (room ? DEFAULT_POSE : null), mirror: s.mirror,
    walls: room?.polygon ?? null,
    zones: room ? store.zones().filter((z) => z.roomId === room.id).map((z) => ({ id: z.id, kind: z.kind, polygon: z.polygon })) : [],
    maxHoldMs,
  };
  return { layout: fnv1a(JSON.stringify(body)), ...body };
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}
