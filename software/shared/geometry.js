// Geometry shared by the hub and the web UI. All lengths are millimetres.
//
// Frames:
//   sensor frame  +y = straight out of the radar, +x = to the radar's right (as it looks out)
//   room frame    a floor plan, +y up on screen. A sensor's pose {x, y, phi} places it in the
//                 room: phi is the direction of the sensor's +y, in radians.

export function sensorToRoom(p, pose) {
  const fx = Math.cos(pose.phi), fy = Math.sin(pose.phi);
  return { x: pose.x + p.x * fy + p.y * fx, y: pose.y - p.x * fx + p.y * fy };
}

export function roomToSensor(p, pose) {
  const fx = Math.cos(pose.phi), fy = Math.sin(pose.phi), dx = p.x - pose.x, dy = p.y - pose.y;
  return { x: dx * fy - dy * fx, y: dx * fx + dy * fy };
}

// A room-frame point seen through a sensor, re-expressed after that sensor's pose or mirror setting is
// corrected: back into the sensor's view with the old setup, out again with the new one.
export function reanchor(p, from, to) {
  const s = roomToSensor(p, from.pose);
  return sensorToRoom({ x: from.mirror !== to.mirror ? -s.x : s.x, y: s.y }, to.pose);
}

export function inPolygon(poly, x, y) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

// Nearest point on the polygon's edges, with that edge's normal pointing into the polygon.
export function nearestWall(poly, p) {
  let best = null;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (len * len)));
    const q = { x: a.x + t * dx, y: a.y + t * dy }, d = Math.hypot(p.x - q.x, p.y - q.y);
    if (!best || d < best.d) best = { q, d, nx: -dy / len, ny: dx / len };
  }
  const c = centroid(poly);
  if ((c.x - best.q.x) * best.nx + (c.y - best.q.y) * best.ny < 0) { best.nx = -best.nx; best.ny = -best.ny; }
  return best;
}

export const distToPolygon = (poly, x, y) => nearestWall(poly, { x, y }).d;

export function centroid(poly) {
  return { x: poly.reduce((s, v) => s + v.x, 0) / poly.length, y: poly.reduce((s, v) => s + v.y, 0) / poly.length };
}

export function bounds(points) {
  return {
    minX: Math.min(...points.map((p) => p.x)), maxX: Math.max(...points.map((p) => p.x)),
    minY: Math.min(...points.map((p) => p.y)), maxY: Math.max(...points.map((p) => p.y)),
  };
}

export const rectangle = (w, d) => [{ x: 0, y: d }, { x: w, y: d }, { x: w, y: 0 }, { x: 0, y: 0 }];

// Walk-the-corners calibration. Corners are captured in the sensor frame, in the order
// 1 far-left, 2 far-right, 3 near-right, 4 near-left; a skipped near corner (null) is assumed to be
// on the sensor's own wall, i.e. on the line through the sensor parallel to the far wall.
// Returns the room polygon in a room frame with the far wall along +x, the sensor's pose in that
// frame, and toRoom() for converting other captured points (such as a doorway).
export function roomFromCorners(c) {
  if (!c[0] || !c[1]) return null;
  const len = Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y);
  if (len < 1000) return null;
  const u = { x: (c[1].x - c[0].x) / len, y: (c[1].y - c[0].y) / len };
  const onSensorWall = (p) => { const k = u.x * p.x + u.y * p.y; return { x: u.x * k, y: u.y * k }; };
  const sensorPoly = [c[0], c[1], c[2] ?? onSensorWall(c[1]), c[3] ?? onSensorWall(c[0])];

  // Rotate so the far wall is horizontal, then shift so the room starts at the origin.
  const rot = (p) => ({ x: u.x * p.x + u.y * p.y, y: -u.y * p.x + u.x * p.y });
  const rotated = sensorPoly.map(rot), origin = rot({ x: 0, y: 0 }), fwd = rot({ x: 0, y: 1 });
  const { minX, minY } = bounds(rotated.concat([origin]));
  const shift = (p) => ({ x: p.x - minX, y: p.y - minY });
  const toRoom = (p) => shift(rot(p));
  const o = shift(origin);
  return { polygon: rotated.map(shift), pose: { x: o.x, y: o.y, phi: Math.atan2(fwd.y, fwd.x) }, toRoom };
}

// Robust centre of a capture: median, then the median of the points within 1 m of it.
export function captureCentre(points, minSamples = 8) {
  if (points.length < minSamples) return null;
  const med = (a) => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };
  const m = { x: med(points.map((p) => p.x)), y: med(points.map((p) => p.y)) };
  const near = points.filter((p) => Math.hypot(p.x - m.x, p.y - m.y) < 1000);
  return near.length >= minSamples ? { x: med(near.map((p) => p.x)), y: med(near.map((p) => p.y)) } : null;
}
