// Walk-the-corners room setup: stand in each corner while the sensor watches; the corners give the
// walls and, from where they appear, the sensor's own position and heading in the room.
import { roomFromCorners, captureCentre, sensorToRoom } from "/shared/geometry.js";
import { css } from "./plan.js";

const STEPS = [
  { title: "Corner 1", where: "far left", required: true },
  { title: "Corner 2", where: "far right", required: true },
  { title: "Corner 3", where: "near right — skip if it's on the sensor's wall" },
  { title: "Corner 4", where: "near left — skip if it's on the sensor's wall" },
  { title: "Doorway", where: "skip if there's no door in view" },
];
const GO_MS = 6000, HOLD_MS = 5000, DOOR_HALF_MM = 600;

export function createCalibration(app) {
  const { $ } = app;
  let cal = null;   // { sensor, step, phase: "go" | "hold" | "done" | "failed", until, points, result, msg, lastT }

  function start() {
    const sensors = app.roomSensors().filter((s) => app.liveSensor(s.id)?.live);
    if (!sensors.length) { alert("No live sensor in this room."); return; }
    cal = { sensor: sensors[0], step: 0, phase: "go", until: Date.now() + GO_MS, points: [], result: [], msg: "", lastT: 0 };
    $("cal-panel").hidden = false;
    app.setMode("calibrate");
  }

  function stop() { cal = null; $("cal-panel").hidden = true; app.setMode(null); }

  // Called with every live snapshot: collect the calibrating sensor's raw detections while holding.
  function feed(snap) {
    if (!cal || cal.phase !== "hold" || snap.t === cal.lastT) return;
    cal.lastT = snap.t;
    const dets = snap.sensors.find((s) => s.id === cal.sensor.id)?.raw ?? [];
    if (!dets.length) return;
    const flip = (d) => ({ x: cal.sensor.mirror ? -d.x : d.x, y: d.y });
    let pick = dets[0];
    if (cal.points.length) {   // follow the person being calibrated, not someone else or a reflection
      const c = cal.points.at(-1), dist = (d) => Math.hypot(flip(d).x - c.x, d.y - c.y);
      pick = dets.reduce((b, d) => (dist(d) < dist(b) ? d : b));
    }
    cal.points.push(flip(pick));
  }

  function next(captured) {
    cal.result[cal.step] = captured;
    cal.step++;
    if (cal.step < STEPS.length) Object.assign(cal, { phase: "go", until: Date.now() + GO_MS, points: [], msg: "" });
    else finish();
  }

  async function finish() {
    const r = roomFromCorners(cal.result.slice(0, 4));
    if (!r) { Object.assign(cal, { step: 0, result: [], phase: "failed", msg: "Corners 1 and 2 must be at least 1 m apart." }); return; }
    const { sensor } = cal, door = cal.result[4], roomId = app.state.roomId;
    stop();
    await app.act(async () => {
      await app.api("PUT", `/api/rooms/${roomId}`, { polygon: r.polygon });
      await app.api("PUT", `/api/sensors/${encodeURIComponent(sensor.id)}`, { pose: r.pose });
      if (door) {
        for (const z of app.roomZones()) if (z.kind === "exit" && z.name === "Door") await app.api("DELETE", `/api/zones/${z.id}`);
        const c = r.toRoom(door), h = DOOR_HALF_MM;
        await app.api("POST", "/api/zones", { roomId, name: "Door", kind: "exit",
          polygon: [{ x: c.x - h, y: c.y - h }, { x: c.x + h, y: c.y - h }, { x: c.x + h, y: c.y + h }, { x: c.x - h, y: c.y + h }] });
      }
    });
  }

  function tick() {
    if (!cal) return;
    const now = Date.now(), s = STEPS[cal.step];
    if ((cal.phase === "go" || cal.phase === "hold") && now >= cal.until) {
      if (cal.phase === "go") Object.assign(cal, { phase: "hold", until: now + HOLD_MS, points: [] });
      else {
        const c = captureCentre(cal.points);
        if (c) {
          Object.assign(cal, { phase: "done", msg: `${(Math.hypot(c.x, c.y) / 1000).toFixed(2)} m from the sensor` });
          setTimeout(() => cal?.phase === "done" && next(c), 900);
        } else Object.assign(cal, { phase: "failed", msg: "Not detected. Shift around a bit while standing there." });
      }
    }
    if (!cal) return;
    const left = Math.max(0, cal.until - now), timed = cal.phase === "go" || cal.phase === "hold";
    $("cal-step").textContent = `Step ${cal.step + 1} of ${STEPS.length}`;
    $("cal-title").textContent = `${s.title} — ${s.where}`;
    $("cal-count").textContent = timed ? Math.ceil(left / 1000) : cal.phase === "done" ? "✓" : "–";
    $("cal-msg").textContent = cal.phase === "go" ? "Walk there" : cal.phase === "hold" ? `Stay, shifting slightly · ${cal.points.length} samples` : cal.msg;
    $("cal-bar").style.width = (timed ? 100 * (1 - left / (cal.phase === "go" ? GO_MS : HOLD_MS)) : 100) + "%";
    $("cal-retry").hidden = cal.phase !== "failed";
    $("cal-skip").hidden = s.required || !(cal.phase === "failed" || cal.phase === "go");
  }

  // Show the samples being collected, in the room frame of the sensor's current pose.
  function draw(ctx, view) {
    if (!cal?.sensor.pose) return;
    ctx.fillStyle = css("--accent");
    for (const p of cal.points.slice(-80)) { const [x, y] = view.toS(sensorToRoom(p, cal.sensor.pose)); ctx.fillRect(x - 1.5, y - 1.5, 3, 3); }
  }

  setInterval(tick, 100);
  $("cal-retry").onclick = () => Object.assign(cal, { phase: "go", until: Date.now() + GO_MS, points: [], msg: "" });
  $("cal-skip").onclick = () => next(null);
  $("cal-cancel").onclick = stop;

  return { start, feed, draw };
}
