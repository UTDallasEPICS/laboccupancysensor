// Person tracking on top of motion-based mmWave detections. Pure logic: no I/O, no clocks.

// RD-03D speed is cm/s on the wire (mm/s after the firmware's ×10); ±248 and ±256 cm/s are
// "no Doppler" sentinels, not real speeds.
const SENTINELS = new Set([2480, 2560]);
export const isMoving = (speed) => Number.isFinite(speed) && speed !== 0 && !SENTINELS.has(Math.abs(speed));

// Line protocol from the sensor firmware (anything else on the line, e.g. a log prefix, is ignored):
//   RDID,<id>,<kind>                         who is talking
//   RD03R,x1,y1,s1,x2,y2,s2,x3,y3,s3         raw frame, sensor frame mm and mm/s, empty slot = nan
//   RD03D,count,x1,y1,s1,...                 older filtered stream
const ANSI = /\x1b\[[0-9;]*m/g;   // ESPHome colours its log lines

export function parseLine(raw) {
  const line = raw.replace(ANSI, "");
  let i = line.indexOf("RDID,");
  if (i >= 0) {
    const [id, kind] = line.slice(i + 5).trim().split(",");
    return id ? { type: "id", id, kind: kind || "rd03d" } : null;
  }
  let off = 0;
  i = line.indexOf("RD03R,");
  if (i < 0) { i = line.indexOf("RD03D,"); off = 1; }
  if (i < 0) return null;
  const f = line.slice(i + 6).trim().split(",").map((v) => (v === "nan" ? NaN : Number(v)));
  if (f.length < off + 9) return null;
  const dets = [];
  for (let s = 0; s < 3; s++) {
    const [x, y, speed] = f.slice(off + s * 3, off + 3 + s * 3);
    if (Number.isFinite(x) && Number.isFinite(y) && !(x === 0 && y === 0)) dets.push({ x, y, speed });
  }
  return { type: "frame", dets };
}

export const TRACKER_DEFAULTS = {
  gateMm: 700,              // a detection this close to where a known person should be is that person
  reacquireMmPerS: 1800,    // ...and the gate widens by this much per second they've been missing
  maxGateMm: 3000,
  maxSpeedMmS: 3000,        // velocity estimates are capped at a fast walk
  birthGateMm: 600,         // a new person's detections must stay this close together while being confirmed
  birthHits: 4,             // moving detections (~0.4 s) before a new person is reported
  crowdedMm: 1500,          // a new person this close to someone already walking is often a reflection,
  crowdedBirthHits: 8,      // ...so needs this many detections instead
  birthHitRatio: 0.6,       // and a new person must show up in this share of frames (reflections flicker)
  mergeMm: 450,             // closer than this = one person seen twice (also by two sensors)
  mergeMs: 1500,
  duplicateAfterMs: 300,    // a walker unseen this long while another detected walker is within reach is a duplicate
  lostWalkingMs: 4000,      // lost while walking and never reported stopped: gone after this
  stoppedHits: 5,           // consecutive still reports (~0.5 s) before someone counts as having stopped
  stillBirthMs: 5000,       // someone already sitting still is counted after this long of live still reports
  clutterCellMm: 300,       // static-clutter map resolution
  clutterMs: 45000,         // a spot whose reports stay frozen (exact repeats) this long is furniture; a real
                            // person's coordinates wobble frame to frame even when sitting still
  exitGraceMs: 2500,        // lost at an exit for this long = left
  maxHoldMs: 1800000,       // forget a still person never seen again (0 = never)
};

// Tracks people from frames of detections.
//  - A person is created from movement, or from several seconds of *live* still reports: a real person's
//    coordinates wobble frame to frame even when sitting still, while furniture and the radar's own
//    "hold" of a lost target repeat exactly (measured: 1–3% exact repeats at a desk, 91% for a held target).
//  - People are followed with a constant-velocity estimate so brief radar dropouts don't spawn new people.
//  - Someone lost is held in place only if the radar saw them stop; the RD-03D keeps reporting a stopped
//    person (speed 0) for ~37 s, so someone lost mid-walk didn't sit down.
//  - A spot that only ever reports frozen coordinates is learned as clutter and ignored.
export class Tracker {
  constructor(opts = {}) {
    this.o = { ...TRACKER_DEFAULTS, ...opts };
    this.tracks = []; this.nextId = 0; this.clutter = new Map(); this.prev = [];
  }

  // dets: [{x, y, speed}]; isExit(x, y): is this spot a way out. Returns [{type: "enter"|"leave", track, reason?}].
  step(allDets, now, isExit) {
    const o = this.o, events = [], pairs = [];
    // A detection identical to one in the previous frame is the radar repeating itself, not a new measurement.
    for (const d of allDets) d.frozen = this.prev.some((p) => p.x === d.x && p.y === d.y);
    this.prev = allDets.map((d) => ({ x: d.x, y: d.y }));
    const dets = this.#learnClutter(allDets, now);
    this.tracks.forEach((t, ti) => {
      const p = this.#predict(t, now);
      // Measure against both where they should be and where they were last seen: someone turning a corner
      // ends up between the two.
      const gate = t.confirmed
        ? Math.min(o.maxGateMm, o.gateMm + (o.reacquireMmPerS * Math.max(0, now - t.lastSeen - 100)) / 1000)
        : o.birthGateMm;
      dets.forEach((d, di) => {
        const dist = Math.min(Math.hypot(d.x - p.x, d.y - p.y), Math.hypot(d.x - t.x, d.y - t.y));
        // Only movement can be far from where someone was last seen; a person who stopped is where they were.
        if (dist <= (isMoving(d.speed) ? gate : Math.min(gate, o.gateMm))) pairs.push([dist, ti, di]);
      });
    });
    pairs.sort((a, b) => a[0] - b[0]);
    const usedT = new Set(), usedD = new Set();
    for (const [, ti, di] of pairs) {
      if (usedT.has(ti) || usedD.has(di)) continue;
      usedT.add(ti); usedD.add(di);
      this.#update(this.tracks[ti], dets[di], now, events);
    }

    const survivors = [];
    this.tracks.forEach((t, ti) => {
      if (usedT.has(ti)) { survivors.push(t); return; }
      t.detected = false;
      if (!t.confirmed) {
        t.frames++;
        this.#maybeConfirm(t, now, events);   // a still candidate can qualify on time alone
        if (t.confirmed || ++t.misses <= (t.still ? 5 : 2)) survivors.push(t);
        return;
      }
      const lostFor = now - t.lastSeen;
      if (lostFor >= o.exitGraceMs && isExit(t.x, t.y)) { events.push({ type: "leave", track: t, reason: "exit" }); return; }
      if (!t.lastStill && lostFor >= o.lostWalkingMs) { events.push({ type: "leave", track: t, reason: "lost" }); return; }
      if (o.maxHoldMs > 0 && lostFor >= o.maxHoldMs) { events.push({ type: "leave", track: t, reason: "timeout" }); return; }
      if (this.#isClutter(t.x, t.y, now)) { events.push({ type: "leave", track: t, reason: "clutter" }); return; }
      survivors.push(t);
    });

    // A walker gone unseen while another walking track is being detected within their reach is that same
    // person followed twice (the two would otherwise take turns grabbing detections). Keep the detected one.
    for (let i = survivors.length - 1; i >= 0; i--) {
      const t = survivors[i];
      if (!t.confirmed || t.detected || t.lastStill || now - t.lastSeen < o.duplicateAfterMs) continue;
      const reach = o.gateMm + (o.maxSpeedMmS * (now - t.lastSeen)) / 1000;
      if (survivors.some((u) => u !== t && u.confirmed && u.detected && !u.lastStill && Math.hypot(u.x - t.x, u.y - t.y) <= reach)) {
        events.push({ type: "leave", track: t, reason: "duplicate" });
        survivors.splice(i, 1);
      }
    }

    dets.forEach((d, di) => {
      if (usedD.has(di)) return;
      if (!isMoving(d.speed)) {
        // A live (wobbling) still report away from everyone known: maybe someone already sitting there.
        if (d.frozen || survivors.some((t) => Math.hypot(d.x - t.x, d.y - t.y) < o.gateMm)) return;
        survivors.push({ id: this.nextId++, x: d.x, y: d.y, vx: 0, vy: 0, speed: d.speed, confirmed: false, still: true,
                         hits: 1, live: 1, movingHits: 0, frames: 1, needHits: o.birthHits, misses: 0, stillHits: 1,
                         born: now, lastSeen: now, lastStill: false, detected: true, closeSince: null });
        return;
      }
      // A walker the radar lost is about to be dropped anyway; a new moving detection they could have
      // reached in the meantime is far more likely them than a new arrival.
      const lost = survivors
        .filter((t) => t.confirmed && !t.detected && !t.lastStill)
        .map((t) => ({ t, dist: Math.hypot(d.x - t.x, d.y - t.y), reach: o.gateMm + (o.maxSpeedMmS * (now - t.lastSeen)) / 1000 }))
        .filter((c) => c.dist <= c.reach)
        .sort((a, b) => a.dist - b.dist)[0];
      if (lost) { this.#update(lost.t, d, now, events); return; }
      const near = survivors.filter((t) => t.confirmed).map((t) => Math.hypot(d.x - t.x, d.y - t.y));
      if (near.some((m) => m < o.mergeMm)) return;                         // that person seen twice
      const crowded = survivors.some((t) => t.confirmed && t.detected && isMoving(t.speed) && Math.hypot(d.x - t.x, d.y - t.y) < o.crowdedMm);
      survivors.push({ id: this.nextId++, x: d.x, y: d.y, vx: 0, vy: 0, speed: d.speed, confirmed: false,
                       hits: 1, movingHits: 1, live: 1, frames: 1, needHits: crowded ? o.crowdedBirthHits : o.birthHits, misses: 0,
                       born: now, lastSeen: now, lastStill: false, detected: true, closeSince: null });
    });
    this.tracks = survivors;
    this.#mergeDuplicates(now, events);
    return events;
  }

  // Drop everyone (e.g. the room's sensors went offline long enough that nothing can be inferred).
  clear(reason = "reset") {
    const events = this.people.map((t) => ({ type: "leave", track: t, reason }));
    this.tracks = [];
    return events;
  }

  get people() { return this.tracks.filter((t) => t.confirmed); }

  // Static-clutter map. Each cell remembers since when it has reported only still detections; any movement
  // nearby restarts that. Returns the detections that aren't clutter.
  #learnClutter(dets, now) {
    const o = this.o, c = o.clutterCellMm, key = (x, y) => `${Math.floor(x / c)},${Math.floor(y / c)}`;
    for (const d of dets) {
      if (isMoving(d.speed) || !d.frozen) {   // movement or a live wobble: something real is here
        const r = isMoving(d.speed) ? 2 : 0;
        for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) this.clutter.delete(key(d.x + dx * c, d.y + dy * c));
        continue;
      }
      const k = key(d.x, d.y), cell = this.clutter.get(k);
      if (!cell || now - cell.last > 2000) this.clutter.set(k, { since: now, last: now });
      else cell.last = now;
    }
    if (this.clutter.size > 2000) for (const [k, v] of this.clutter) if (now - v.last > 600000) this.clutter.delete(k);
    return dets.filter((d) => isMoving(d.speed) || !this.#isClutter(d.x, d.y, now));
  }

  #isClutter(x, y, now) {
    const c = this.o.clutterCellMm;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const cell = this.clutter.get(`${Math.floor(x / c) + dx},${Math.floor(y / c) + dy}`);
      if (cell && now - cell.last < 2000 && now - cell.since >= this.o.clutterMs) return true;
    }
    return false;
  }

  // Where a track should be now: coast along its velocity, fading out over the first second of absence
  // (people turn and stop; a straight-line guess is only good briefly).
  #predict(t, now) {
    const dt = Math.min(now - t.lastSeen, 1000) / 1000, coast = dt - (dt * dt) / 2;
    return { x: t.x + (t.vx || 0) * coast, y: t.y + (t.vy || 0) * coast };
  }

  // Alpha-beta update: position follows the measurement, velocity follows the prediction error.
  #update(t, d, now, events) {
    const moving = isMoving(d.speed), dt = Math.max(0.05, (now - t.lastSeen) / 1000), p = this.#predict(t, now);
    const rx = d.x - p.x, ry = d.y - p.y;
    if (moving) {
      t.x = p.x + 0.6 * rx; t.y = p.y + 0.6 * ry;
      t.vx = (t.vx || 0) + (0.1 * rx) / dt; t.vy = (t.vy || 0) + (0.1 * ry) / dt;
      const v = Math.hypot(t.vx, t.vy);
      if (v > this.o.maxSpeedMmS) { t.vx *= this.o.maxSpeedMmS / v; t.vy *= this.o.maxSpeedMmS / v; }
    } else {
      t.x = p.x + 0.3 * rx; t.y = p.y + 0.3 * ry;      // damp jitter while still
      t.vx = (t.vx || 0) * 0.5; t.vy = (t.vy || 0) * 0.5;
    }
    t.stillHits = moving ? 0 : (t.stillHits ?? 0) + 1;
    t.speed = d.speed; t.lastSeen = now; t.detected = true; t.misses = 0;
    // "Stopped" takes sustained still reports: one stray match to a static reflection doesn't count.
    t.lastStill = t.stillHits >= this.o.stoppedHits;
    if (t.confirmed) return;
    t.frames++;
    if (!d.frozen) t.live = (t.live ?? 0) + 1;
    if (moving) t.movingHits = (t.movingHits ?? 0) + 1;
    t.hits++;
    this.#maybeConfirm(t, now, events);
  }

  // A candidate becomes a person by moving consistently, or by staying put for several seconds with live
  // (wobbling, not frozen) reports — whichever comes first; a seated person's occasional twitch counts too.
  #maybeConfirm(t, now, events) {
    const o = this.o, seenRatio = t.hits / t.frames;
    const byMovement = t.movingHits >= t.needHits && seenRatio >= o.birthHitRatio;
    const byStillness = now - t.born >= o.stillBirthMs && seenRatio >= o.birthHitRatio && t.live >= 0.5 * t.hits;
    if (!byMovement && !byStillness) return;
    t.confirmed = true; t.born = now;
    t.lastStill = byStillness || t.lastStill;
    events.push({ type: "enter", track: t });
  }

  #mergeDuplicates(now, events) {
    const conf = this.people, drop = new Set();
    for (let i = 0; i < conf.length; i++) for (let j = i + 1; j < conf.length; j++) {
      const a = conf[i], b = conf[j], young = a.born <= b.born ? b : a;
      if (Math.hypot(a.x - b.x, a.y - b.y) >= this.o.mergeMm) { young.closeSince = null; continue; }
      young.closeSince ??= now;
      if (now - young.closeSince >= this.o.mergeMs) drop.add(young);
    }
    for (const t of drop) events.push({ type: "leave", track: t, reason: "duplicate" });
    if (drop.size) this.tracks = this.tracks.filter((t) => !drop.has(t));
  }
}

export const stateOf = (t) => (!t.detected ? "unseen" : isMoving(t.speed) ? "moving" : "still");
