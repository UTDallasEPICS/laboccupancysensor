// Room editor: walls (width/depth or dragged corners) and where each of the room's sensors sits and
// which way it faces. Works in the room frame, the same frame zones and tracks use.
import { View, gridStep, drawGrid, pathPoly, drawSensor, css } from "./plan.js";
import { nearestWall, centroid, rectangle, inPolygon } from "/shared/geometry.js";
import { parseLen, fmtLen, MM_PER_IN } from "/shared/units.js";

const SNAP_TO_WALL_MM = 400, AIM_MM = 700;

export function createEditor(app) {
  const { $ } = app;
  const view = new View();
  let ed = null;   // { corners, poses: {sensorId: pose}, active, stage: "place" | "aim" | "adjust", drag, hover }

  function open() {
    const sensors = app.roomSensors();
    if (!sensors.length) { alert("This room has no sensor yet. Plug one in, or assign one under Sensors."); return; }
    const r = app.room();
    ed = {
      corners: r.polygon ? r.polygon.map((p) => ({ ...p })) : rectangle(4000, 3500),
      poses: Object.fromEntries(sensors.map((s) => [s.id, s.pose && r.polygon ? { ...s.pose } : null])),
      active: sensors[0].id, drag: null, hover: null,
    };
    ed.stage = ed.poses[ed.active] ? "adjust" : "place";
    $("ed-sensor-row").hidden = sensors.length < 2;
    $("ed-sensor").innerHTML = sensors.map((s) => `<option value="${s.id}">${s.name}</option>`).join("");
    $("ed-panel").hidden = false;
    app.setMode("editor");
    syncInputs();
  }

  function close() { ed = null; $("ed-panel").hidden = true; app.setMode(null); }

  async function save() {
    if (!ed || Object.values(ed.poses).some((p) => !p) || ed.stage !== "adjust") return;
    const { corners, poses } = ed, roomId = app.state.roomId;
    close();
    await app.act(async () => {
      await app.api("PUT", `/api/rooms/${roomId}`, { polygon: corners });
      for (const [id, pose] of Object.entries(poses)) await app.api("PUT", `/api/sensors/${encodeURIComponent(id)}`, { pose });
    });
  }

  const width = () => Math.hypot(ed.corners[1].x - ed.corners[0].x, ed.corners[1].y - ed.corners[0].y);
  const depth = () => Math.hypot(ed.corners[2].x - ed.corners[1].x, ed.corners[2].y - ed.corners[1].y);
  function syncInputs() {
    if (!ed) return;
    $("ed-w").value = fmtLen(width(), app.imperial());
    $("ed-d").value = fmtLen(depth(), app.imperial());
  }
  function resize() {
    const clamp = (v, cur) => (Number.isFinite(v) ? Math.max(1000, Math.min(30000, v)) : cur);
    const w = clamp(parseLen($("ed-w").value, app.imperial()), width()), d = clamp(parseLen($("ed-d").value, app.imperial()), depth());
    const sx = w / width(), sy = d / depth();
    for (const p of Object.values(ed.poses)) if (p) { p.x *= sx; p.y *= sy; }
    ed.corners = rectangle(w, d);
    syncInputs();
  }

  // Click position for the active sensor: snaps onto the wall when clicked outside the room or near a wall,
  // facing into the room.
  function placeAt(p) {
    const wall = nearestWall(ed.corners, p);
    if (wall.d <= SNAP_TO_WALL_MM || !inPolygon(ed.corners, p.x, p.y)) return { x: wall.q.x, y: wall.q.y, phi: Math.atan2(wall.ny, wall.nx) };
    const c = centroid(ed.corners);
    return { x: p.x, y: p.y, phi: Math.atan2(c.y - p.y, c.x - p.x) };
  }
  const aimPoint = (pose) => ({ x: pose.x + AIM_MM * Math.cos(pose.phi), y: pose.y + AIM_MM * Math.sin(pose.phi) });
  const near = (a, b, px = 10) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= px;

  function down(pt) {
    if (!ed) return;
    const i = ed.corners.findIndex((c) => near(view.toS(c), pt));
    if (i >= 0) { ed.drag = { kind: "corner", i }; return; }
    for (const [id, pose] of Object.entries(ed.poses)) {
      if (!pose || ed.stage === "aim") continue;
      if (near(view.toS(aimPoint(pose)), pt)) { ed.active = id; ed.drag = { kind: "aim" }; return; }
      if (near(view.toS(pose), pt, 12)) { ed.active = id; ed.drag = { kind: "sensor" }; return; }
    }
    const p = view.toW(pt);
    if (ed.stage === "place") { ed.poses[ed.active] = placeAt(p); ed.stage = "aim"; }
    else if (ed.stage === "aim") {
      const pose = ed.poses[ed.active];
      pose.phi = Math.atan2(p.y - pose.y, p.x - pose.x);
      const next = Object.keys(ed.poses).find((id) => !ed.poses[id]);
      if (next) { ed.active = next; ed.stage = "place"; } else ed.stage = "adjust";
    }
  }

  function move(pt) {
    if (!ed) return;
    const p = view.toW(pt), q = app.imperial() ? MM_PER_IN * 3 : 50, snap = (v) => Math.round(v / q) * q;
    ed.hover = p;
    const pose = ed.poses[ed.active];
    if (ed.drag?.kind === "corner") { ed.corners[ed.drag.i] = { x: snap(p.x), y: snap(p.y) }; syncInputs(); }
    else if (ed.drag?.kind === "sensor") { const n = placeAt(p); pose.x = n.x; pose.y = n.y; }
    else if (ed.drag?.kind === "aim" || (ed.stage === "aim" && pose)) pose.phi = Math.atan2(p.y - pose.y, p.x - pose.x);
  }

  function up() { if (ed) ed.drag = null; }

  function draw(ctx, w, h) {
    if (!ed) return;
    const placed = Object.values(ed.poses).filter(Boolean);
    view.fit(ed.corners.concat(placed), w, h, { left: 320, right: 90, top: 70, bottom: 70 });
    drawGrid(ctx, view, w, h, gridStep(view, app.imperial()));

    pathPoly(ctx, view, ed.corners); ctx.strokeStyle = css("--wall"); ctx.lineWidth = 2; ctx.stroke();

    // wall lengths, just outside each wall
    const c = centroid(ed.corners);
    ctx.fillStyle = css("--muted"); ctx.font = "11px -apple-system, sans-serif"; ctx.textAlign = "center";
    ed.corners.forEach((a, i) => {
      const b = ed.corners[(i + 1) % ed.corners.length], m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const out = Math.hypot(m.x - c.x, m.y - c.y) || 1;
      const [sx, sy] = view.toS(m), ux = (m.x - c.x) / out, uy = -(m.y - c.y) / out;
      ctx.fillText(fmtLen(Math.hypot(b.x - a.x, b.y - a.y), app.imperial()), sx + ux * 34, sy + uy * 16 + 4);
    });
    ctx.textAlign = "start";

    ctx.fillStyle = css("--ink");
    for (const p of ed.corners) { const [x, y] = view.toS(p); ctx.fillRect(x - 4, y - 4, 8, 8); }

    for (const [id, pose] of Object.entries(ed.poses)) {
      if (!pose) continue;
      const color = css(id === ed.active ? "--accent" : "--ink");
      drawSensor(ctx, view, pose, color);
      const [x, y] = view.toS(pose), a = view.toS(aimPoint(pose));
      ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(...a); ctx.stroke();
      ctx.fillStyle = color; ctx.beginPath(); ctx.arc(a[0], a[1], 5, 0, Math.PI * 2); ctx.fill();
    }
    if (ed.stage === "place" && ed.hover) { ctx.globalAlpha = 0.4; drawSensor(ctx, view, placeAt(ed.hover), css("--accent")); ctx.globalAlpha = 1; }

    const name = app.roomSensors().find((s) => s.id === ed.active)?.name ?? "the sensor";
    $("ed-hint").textContent = ed.stage === "place" ? `Click where ${name} is mounted.`
      : ed.stage === "aim" ? `Click the direction ${name} faces.`
      : "Drag corners, sensors or their direction handles.";
    $("ed-save").disabled = ed.stage !== "adjust";
    $("ed-sensor").value = ed.active;
  }

  $("ed-w").addEventListener("change", () => ed && resize());
  $("ed-d").addEventListener("change", () => ed && resize());
  $("ed-sensor").addEventListener("change", (e) => { if (!ed) return; ed.active = e.target.value; if (!ed.poses[ed.active]) ed.stage = "place"; });
  $("ed-save").onclick = save;
  $("ed-cancel").onclick = close;

  return { open, draw, down, move, up, unitsChanged: syncInputs };
}
