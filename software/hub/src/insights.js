// Where and when a room is used, over a date range, from the central tables (whatever wrote them: the hub's
// own tracking or units' uploads). All durations in ms; hours and days in the hub's local time.
import { dayKey } from "./building.js";

export function insights(store, roomId, from, to) {
  const db = store.db, d0 = dayKey(from), d1 = dayKey(to);
  const plain = (rows) => rows.map((r) => ({ ...r }));
  const zones = store.zones().filter((z) => z.roomId === roomId);

  // Per minute → hour of day and per day. Days with any data count toward hourly averages.
  const occ = db.prepare("SELECT minute, occupied_ms AS o, person_ms AS p, peak FROM occupancy WHERE room_id = ? AND minute >= ? AND minute < ?")
    .all(roomId, from, to);
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, occupiedMs: 0, personMs: 0, peak: 0 }));
  // Daily totals come from room_time (complete for every day); per-minute rows (newer) add the hours and peaks.
  const days = new Map();
  for (const r of db.prepare("SELECT day, occupied_ms AS o, person_ms AS p FROM room_time WHERE room_id = ? AND day BETWEEN ? AND ?").all(roomId, d0, d1))
    days.set(r.day, { day: r.day, occupiedMs: r.o, personMs: r.p, peak: null, visits: 0 });
  const hourDays = new Set();
  for (const m of occ) {
    const d = new Date(m.minute), h = byHour[d.getHours()];
    h.occupiedMs += m.o; h.personMs += m.p; h.peak = Math.max(h.peak, m.peak);
    const k = dayKey(m.minute);
    hourDays.add(k);
    const day = days.get(k);
    if (day) day.peak = Math.max(day.peak ?? 0, m.peak);
  }

  const visits = db.prepare("SELECT zone_id, start, end FROM visits WHERE room_id = ? AND start >= ? AND start < ?").all(roomId, from, to);
  const roomVisits = visits.filter((v) => v.zone_id == null);
  for (const v of roomVisits) { const day = days.get(dayKey(v.start)); if (day) day.visits++; }
  const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

  const zt = db.prepare(`SELECT zone_id, SUM(occupied_ms) AS o, SUM(person_ms) AS p FROM zone_time WHERE day BETWEEN ? AND ? GROUP BY zone_id`).all(d0, d1);
  const zoneStats = zones.filter((z) => z.kind === "area").map((z) => {
    const t = zt.find((r) => r.zone_id === z.id), vs = visits.filter((v) => v.zone_id === z.id).map((v) => v.end - v.start);
    return { zoneId: z.id, name: z.name, occupiedMs: t?.o ?? 0, personMs: t?.p ?? 0, visits: vs.length, medianVisitMs: median(vs) };
  }).sort((a, b) => b.personMs - a.personMs);

  const heat = plain(db.prepare("SELECT cx, cy, SUM(ms) AS ms FROM heat WHERE room_id = ? AND day BETWEEN ? AND ? GROUP BY cx, cy").all(roomId, d0, d1));
  const dayList = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  const units = store.sensors().filter((s) => s.roomId === roomId).map((s) => {
    const st = store.unitStatus().find((u) => u.unit === s.id);
    return { id: s.id, name: s.name, kind: s.kind, lastSeen: Math.max(s.lastSeen ?? 0, st?.received ?? 0), health: st?.health ?? null, layout: st?.layout ?? null };
  });
  return {
    roomId, from, to, daysWithData: dayList.length, hourDays: hourDays.size,
    totals: {
      occupiedMs: dayList.reduce((a, d) => a + d.occupiedMs, 0), personMs: dayList.reduce((a, d) => a + d.personMs, 0),
      visits: roomVisits.length, medianVisitMs: median(roomVisits.map((v) => v.end - v.start)),
      peak: Math.max(0, ...dayList.map((d) => d.peak ?? 0)),
    },
    byHour, byDay: dayList, zones: zoneStats, heat, units,
  };
}
