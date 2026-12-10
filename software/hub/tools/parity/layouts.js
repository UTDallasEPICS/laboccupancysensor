// Room layouts the parity check replays every recording against. Between them they exercise the tracker
// with and without walls, the wall margin, exit zones, area zones, an ignore zone, a mirrored sensor, a rotated pose and
// different "forget still person" times. Coordinates are mm in the room frame; with the default pose
// (phi = 90°) the room frame is the sensor frame: +y straight out, +x to the side.
const DEFAULT_POSE = { x: 0, y: 0, phi: Math.PI / 2 };
const rect = (x0, y0, x1, y1) => [{ x: x0, y: y1 }, { x: x1, y: y1 }, { x: x1, y: y0 }, { x: x0, y: y0 }];

export const LAYOUTS = [
  // A freshly plugged-in sensor: no walls, no zones.
  { name: "fresh", pose: DEFAULT_POSE, mirror: false, walls: null, zones: [] },

  // The pose the lab sensor actually has (from data/presence.db, 2026-11-12), with a 5-minute hold.
  { name: "lab-pose", pose: { x: 4000, y: 195, phi: 2.3099845605435916 }, mirror: false, maxHoldMs: 300000, walls: null,
    zones: [{ kind: "area", polygon: rect(2800, 0, 3900, 900) }] },

  // Walls, a desk, a walkway and a door.
  { name: "walls-zones", pose: DEFAULT_POSE, mirror: false, walls: rect(-2500, -100, 2500, 4000),
    zones: [
      { kind: "area", polygon: rect(-900, 200, 100, 1200) },
      { kind: "area", polygon: rect(-1500, 1500, 1500, 3000) },
      { kind: "exit", polygon: rect(500, 3200, 1500, 4100) },
      { kind: "ignore", polygon: rect(-600, -100, 600, 500) },   // the RD-03D's fixed near-field reflection
    ] },

  // Mounted upside down in a small room with a door on the far wall; still people are never forgotten.
  { name: "mirrored-tight", pose: DEFAULT_POSE, mirror: true, maxHoldMs: 0, walls: rect(-1000, 0, 1000, 2500),
    zones: [
      { kind: "area", polygon: rect(-700, 200, 700, 1000) },
      { kind: "exit", polygon: rect(-1000, 2000, 1000, 2600) },
    ] },

  // Sensor in a corner of a room it sees diagonally, short hold.
  { name: "corner", pose: { x: 200, y: 200, phi: Math.PI / 4 }, mirror: false, maxHoldMs: 60000, walls: rect(0, 0, 4500, 4000),
    zones: [{ kind: "area", polygon: rect(300, 300, 1500, 1500) }, { kind: "exit", polygon: rect(3800, 0, 4500, 900) }] },
];
