// Presence live view: the floor plan with people, zones and room setup. All data comes from the hub; the top bar,
// room choice, live stream and settings come from the shared shell.
import { View, gridStep, drawGrid, pathPoly, drawSensor, drawScale, prepareCanvas, css } from "./plan.js";
import { createEditor } from "./editor.js";
import { createCalibration } from "./calibrate.js";
import { initShell, api, local, esc, icon, fmtDur } from "./shell.js";
import { fmtLen } from "/shared/units.js";
import { sensorToRoom } from "/shared/geometry.js";

const $ = (id) => document.getElementById(id);
const HEAT_CELL_MM = 200, FOV = Math.PI / 3, RANGE_MM = 8000;   // RD-03D: ±60°, 8 m
const shell = initShell("live");

// ---- state ----
const state = {
  get layout() { return shell.layout; },
  get snap() { return shell.snap; },
  get roomId() { return shell.roomId; },
  stats: null, error: null,
  mode: null,            // null | "zone" | "editor" | "calibrate"
  layers: local.get("layers", { heat: true, trails: true, raw: true }),
};
const imperial = () => shell.units === "imperial";
const room = () => shell.room();
const roomSensors = () => state.layout?.sensors.filter((s) => s.roomId === state.roomId) ?? [];
const roomZones = () => state.layout?.zones.filter((z) => z.roomId === state.roomId) ?? [];
const liveRoom = () => state.snap?.rooms.find((r) => r.id === state.roomId);
const liveSensor = (id) => state.snap?.sensors.find((s) => s.id === id);

async function reload() {
  try { await shell.reload(); await loadStats(); state.error = null; }
  catch (e) { state.error = e.message; }
}
async function loadStats() {
  if (state.roomId == null) { state.stats = null; return; }
  try { state.stats = await api("GET", `/api/stats?room=${state.roomId}`); } catch { /* keep the last numbers */ }
}
async function act(fn) {
  try { await fn(); } catch (e) { alert(e.message); }
  await reload();
}

const app = { state, api, act, reload, room, roomSensors, roomZones, liveSensor, imperial, $ };
const editor = createEditor(app);
const calibration = createCalibration(app);

shell.onLive((snap) => {
  if (state.layout && snap.sensors.some((s) => !state.layout.sensors.find((l) => l.id === s.id))) reload();   // a new sensor appeared
  calibration.feed(snap);
});
addEventListener("presence:room", () => { state.stats = null; loadStats(); });
addEventListener("presence:changed", () => reload());
addEventListener("presence:prefs", () => editor.unitsChanged());

// ---- floor plan ----
const canvas = $("map"), view = new View();
let drag = null;   // zone being drawn: [start, now] in screen px

function areaOf(sensors, r) {
  if (r?.polygon) return r.polygon;
  const pts = [];
  for (const s of sensors) if (s.pose) {
    pts.push(s.pose);
    for (const a of [-FOV, 0, FOV]) pts.push(sensorToRoom({ x: shell.range * Math.sin(a), y: shell.range * Math.cos(a) }, s.pose));
  }
  return pts.length ? pts : [{ x: -3000, y: 0 }, { x: 3000, y: 5000 }];
}

// People as drawn: eased toward the hub's 10 Hz positions so markers glide instead of jumping, with a fading
// trail of where each has been. Keyed by the hub's person key, which is stable for the length of a visit.
const TRAIL_MS = 10000;
const shown = new Map();   // key -> { x, y, trail: [{ x, y, t }] }
let lastDraw = performance.now();

function easePeople(people, dt) {
  const k = 1 - Math.exp(-dt * 12), now = performance.now();
  for (const p of people) {
    let d = shown.get(p.key);
    if (!d) { d = { x: p.x, y: p.y, trail: [] }; shown.set(p.key, d); }
    d.x += (p.x - d.x) * k; d.y += (p.y - d.y) * k;
    const last = d.trail[d.trail.length - 1];
    if (!last || Math.hypot(d.x - last.x, d.y - last.y) > 40) d.trail.push({ x: d.x, y: d.y, t: now });
    while (d.trail.length && now - d.trail[0].t > TRAIL_MS) d.trail.shift();
  }
  for (const key of shown.keys()) if (!people.some((p) => p.key === key)) shown.delete(key);
}

// The sensor's field of view: ±60° out to its range (or the chosen view range while there are no walls).
function fovPolygon(pose, range) {
  const pts = [pose];
  for (let a = -FOV; a <= FOV + 1e-9; a += FOV / 12) pts.push(sensorToRoom({ x: range * Math.sin(a), y: range * Math.cos(a) }, pose));
  return pts;
}

const inPoly = (poly, x, y) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};

// Numbered by arrival, the same numbers as the People list.
const byArrival = (people) => [...people].sort((a, b) => a.since - b.since);

function draw() {
  const { ctx, w, h } = prepareCanvas(canvas);
  const t = performance.now(), dt = Math.min(0.1, (t - lastDraw) / 1000);
  lastDraw = t;
  if (state.mode === "editor") { editor.draw(ctx, w, h); return; }
  const r = room(), sensors = roomSensors(), zones = roomZones();
  view.fit(areaOf(sensors, r).concat(sensors.filter((s) => s.pose).map((s) => s.pose)), w, h, { top: 100, bottom: 60 });   // clear of the HUD and legend
  const step = gridStep(view, imperial());
  drawGrid(ctx, view, w, h, step);

  // Coverage first, under everything else.
  ctx.save();
  if (r?.polygon) { pathPoly(ctx, view, r.polygon); ctx.clip(); }
  ctx.fillStyle = `rgba(${css("--heat")}, 0.05)`;
  for (const s of sensors) if (s.pose) { pathPoly(ctx, view, fovPolygon(s.pose, r?.polygon ? RANGE_MM : shell.range)); ctx.fill(); }
  ctx.restore();

  if (state.layers.heat && state.stats?.heat.length) {
    const max = Math.max(...state.stats.heat.map((c) => c.ms)), rgb = css("--heat");
    ctx.save();
    if (r?.polygon) { pathPoly(ctx, view, r.polygon); ctx.clip(); }
    for (const c of state.stats.heat) {
      const [x, y] = view.toS({ x: c.cx * HEAT_CELL_MM, y: (c.cy + 1) * HEAT_CELL_MM });
      ctx.fillStyle = `rgba(${rgb}, ${(0.08 + 0.55 * Math.sqrt(c.ms / max)).toFixed(3)})`;
      ctx.fillRect(x, y, HEAT_CELL_MM * view.s + 0.5, HEAT_CELL_MM * view.s + 0.5);
    }
    ctx.restore();
  }

  if (r?.polygon) { pathPoly(ctx, view, r.polygon); ctx.strokeStyle = css("--wall"); ctx.lineWidth = 2; ctx.stroke(); }

  const people = liveRoom()?.people ?? [];
  ctx.font = "500 11px -apple-system, sans-serif";
  for (const z of zones) {
    const color = css(z.kind === "exit" ? "--door" : z.kind === "ignore" ? "--muted" : "--ink");
    pathPoly(ctx, view, z.polygon);
    if (z.kind === "ignore") { ctx.fillStyle = hatch(ctx); ctx.fill(); }
    else if (z.kind === "area" && people.some((p) => p.zones.some((q) => q.id === z.id))) { ctx.fillStyle = `rgba(${css("--heat")}, 0.12)`; ctx.fill(); }
    ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.setLineDash(z.kind === "area" ? [] : [4, 3]); ctx.stroke(); ctx.setLineDash([]);
    const pts = z.polygon.map((p) => view.toS(p));
    ctx.fillStyle = color;
    ctx.fillText(z.kind === "ignore" ? `${z.name} · ignored` : z.name, Math.min(...pts.map((p) => p[0])) + 5, Math.min(...pts.map((p) => p[1])) + 14);
  }
  if (drag) {
    ctx.strokeStyle = css("--ink"); ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
    ctx.strokeRect(drag[0][0], drag[0][1], drag[1][0] - drag[0][0], drag[1][1] - drag[0][1]); ctx.setLineDash([]);
  }

  for (const s of sensors) if (s.pose) drawSensor(ctx, view, s.pose, css(liveSensor(s.id)?.live || liveSensor(s.id)?.reporting ? "--ink" : "--muted"));
  calibration.draw(ctx, view);

  // What the radar itself reports this frame: small rings, crossed out where an ignore zone drops them.
  if (state.layers.raw) {
    const ignore = zones.filter((z) => z.kind === "ignore");
    ctx.strokeStyle = css("--muted"); ctx.lineWidth = 1;
    for (const s of sensors) if (s.pose) for (const d of liveSensor(s.id)?.raw ?? []) {
      const p = sensorToRoom({ x: s.mirror ? -d.x : d.x, y: d.y }, s.pose), [x, y] = view.toS(p);
      ctx.beginPath();
      if (ignore.some((z) => inPoly(z.polygon, p.x, p.y))) { ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4); }
      else ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  easePeople(people, dt);
  const accent = css("--accent"), rgb = css("--heat"), now = performance.now();
  if (state.layers.trails) for (const d of shown.values()) {
    ctx.lineWidth = 2; ctx.lineCap = "round";
    for (let i = 1; i < d.trail.length; i++) {
      const a = d.trail[i - 1], b = d.trail[i], age = (now - b.t) / TRAIL_MS;
      ctx.strokeStyle = `rgba(${rgb}, ${(0.45 * (1 - age)).toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(...view.toS(a)); ctx.lineTo(...view.toS(b)); ctx.stroke();
    }
  }
  ctx.font = "600 10px -apple-system, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  byArrival(people).forEach((p, i) => {
    const d = shown.get(p.key), [x, y] = view.toS(d ?? p);
    ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2);
    if (p.state === "unseen") {   // held where they were last seen: the radar can't see someone perfectly still
      ctx.fillStyle = css("--bg"); ctx.fill();
      ctx.setLineDash([3, 2]); ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = accent;
    } else {
      ctx.fillStyle = accent; ctx.fill();
      if (p.state === "still") { ctx.beginPath(); ctx.arc(x, y, 12, 0, Math.PI * 2); ctx.strokeStyle = `rgba(${rgb}, 0.35)`; ctx.lineWidth = 2; ctx.stroke(); }
      ctx.fillStyle = css("--bg");
    }
    ctx.fillText(String(i + 1), x, y + 0.5);
  });
  ctx.textAlign = "start"; ctx.textBaseline = "alphabetic";

  drawScale(ctx, view, h, step, imperial());
}

// Diagonal hatching for ignore zones (Aqara-style "this area is blanked out").
let hatchCache = null;
function hatch(ctx) {
  const color = css("--muted");
  if (hatchCache?.color === color) return hatchCache.pattern;
  const c = document.createElement("canvas"); c.width = c.height = 8;
  const g = c.getContext("2d"); g.strokeStyle = color; g.globalAlpha = 0.35; g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, 8); g.lineTo(8, 0); g.stroke();
  hatchCache = { color, pattern: ctx.createPattern(c, "repeat") };
  return hatchCache.pattern;
}

const localPt = (e) => { const b = canvas.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  if (state.mode === "editor") return editor.down(localPt(e));
  if (state.mode === "zone") drag = [localPt(e), localPt(e)];
});
canvas.addEventListener("pointermove", (e) => {
  if (state.mode === "editor") return editor.move(localPt(e));
  if (drag) drag[1] = localPt(e);
});
canvas.addEventListener("pointerup", () => {
  if (state.mode === "editor") return editor.up();
  if (!drag) return;
  const [[x0, y0], [x1, y1]] = drag;
  drag = null;
  setMode(null);
  if (Math.abs(x1 - x0) < 12 || Math.abs(y1 - y0) < 12) return;
  const polygon = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => view.toW(p));
  const n = roomZones().filter((z) => z.kind === "area").length + 1;
  act(() => api("POST", "/api/zones", { roomId: state.roomId, name: `Zone ${n}`, kind: "area", polygon }));
});

function setMode(mode) {
  state.mode = mode;
  $("add-zone").classList.toggle("on", mode === "zone");
  $("stage").classList.toggle("drawing", mode === "zone");
  $("zone-hint").hidden = mode !== "zone";
  for (const id of ["hud", "maptools", "legend"]) $(id).hidden = mode === "editor" || mode === "calibrate";
}
app.setMode = setMode;

// ---- inspector ----
const rendered = {};
function setHtml(id, html) {
  const el = $(id);
  if (rendered[id] === html || el.contains(document.activeElement)) return;   // don't clobber an input being edited
  el.innerHTML = html; rendered[id] = html;
}
const STATE_LABEL = { moving: "Moving", still: "Still", unseen: "Held" };
const STATE_TIP = { moving: "", still: "Detected, not moving", unseen: "Not detected right now: kept where last seen, because the radar can't see someone perfectly still" };

function render() {
  const now = state.snap?.t ?? Date.now(), lr = liveRoom(), r = room(), zones = roomZones();
  const people = [...(lr?.people ?? [])].sort((a, b) => a.since - b.since);   // numbered by arrival, as on the map
  const rt = state.stats?.roomTime.find((t) => t.roomId === state.roomId);

  // map HUD
  $("hud-room").textContent = r?.name ?? "No room";
  $("hud-count").textContent = String(people.length);
  $("hud-unit").textContent = people.length === 1 ? "person" : "people";
  $("hud-foot").textContent = state.error ? `Hub error: ${state.error}` : `Occupied ${fmtDur(rt?.occupiedMs ?? 0)} today`;
  for (const b of $("maptools").children) if (b.dataset.layer) b.setAttribute("aria-pressed", String(!!state.layers[b.dataset.layer]));
  $("legend-raw").hidden = !state.layers.raw;

  // people
  $("people-count").textContent = people.length ? String(people.length) : "";
  setHtml("people", people.length ? people.map((p, i) => {
    const where = p.zones.map((z) => zones.find((q) => q.id === z.id)?.name).filter(Boolean).join(", ");
    return `<div class="item"><span class="avatar ${p.state === "unseen" ? "unseen" : ""}">${i + 1}</span>
      <div class="grow"><div class="line1">Person ${i + 1}<span class="badge ${p.state === "unseen" ? "warn" : p.state === "moving" ? "accent" : ""}" title="${esc(STATE_TIP[p.state] ?? "")}">${STATE_LABEL[p.state] ?? esc(p.state)}</span></div>
      <div class="line2">${where ? esc(where) : "Not in a zone"}</div></div>
      <span class="end">${fmtDur(now - p.since)}</span></div>`;
  }).join("") : `<div class="empty-state">${r ? "Nobody here right now." : "No room yet."}</div>`);

  // zones
  const zt = state.stats?.zoneTime ?? [];
  setHtml("zones", zones.length ? zones.map((z) => {
    const here = people.flatMap((p) => p.zones.filter((q) => q.id === z.id).map((q) => q.since));
    const total = zt.find((t) => t.zoneId === z.id)?.occupiedMs ?? 0;
    const nowTxt = z.kind === "area" && here.length ? `<span class="live-time">${here.length} here · ${fmtDur(now - Math.min(...here))}</span>` : "";
    return `<div class="item"><span class="zone-kind ${z.kind} ${here.length && z.kind === "area" ? "active" : ""}"></span>
      <div class="grow"><input class="name" data-zone-name="${z.id}" value="${esc(z.name)}" aria-label="Zone name">
        <div class="line2"><select class="kind" data-zone-kind="${z.id}" title="Area: time is measured here. Exit: a way out. Ignore: nothing seen here is tracked (fan, curtain, reflection).">
          ${[["area", "Area"], ["exit", "Exit"], ["ignore", "Ignore"]].map(([k, l]) => `<option value="${k}" ${z.kind === k ? "selected" : ""}>${l}</option>`).join("")}</select> ${nowTxt}</div></div>
      <span class="end">${z.kind === "area" ? fmtDur(total) : ""}</span>
      <button class="ghost icon-btn sm del" data-zone-del="${z.id}" title="Delete zone" aria-label="Delete ${esc(z.name)}">${icon("trash")}</button></div>`;
  }).join("") : `<div class="empty-state"><b>No zones yet</b>Add one to measure time spent at a desk, sofa or doorway.</div>`);

  // room
  if (document.activeElement !== $("room-name")) $("room-name").value = r?.name ?? "";
  const [a, b, c] = r?.polygon ?? [];
  $("room-size").textContent = r?.polygon ? `${fmtLen(Math.hypot(b.x - a.x, b.y - a.y), imperial(), 1)} × ${fmtLen(Math.hypot(c.x - b.x, c.y - b.y), imperial(), 1)}` : "Walls not set";
  $("room-time").textContent = fmtDur(rt?.occupiedMs ?? 0);
  const sensors = roomSensors(), liveN = sensors.filter((s) => liveSensor(s.id)?.live || liveSensor(s.id)?.reporting).length;
  setHtml("room-sensors", sensors.length ? `${liveN} of ${sensors.length} live · <a href="/web/devices.html">Manage</a>` : `None · <a href="/web/devices.html">Assign</a>`);
  setHtml("draw-room", `${icon("walls")}${r?.polygon ? "Edit walls" : "Draw walls"}`);
  $("clear-room").hidden = !r?.polygon;
  for (const id of ["draw-room", "walk-room", "add-zone"]) $(id).disabled = !r || (!!state.mode && state.mode !== "zone");
}

// ---- actions ----
$("walk-room").innerHTML = `${icon("corners")}Walk corners`;
for (const b of $("maptools").children) if (b.dataset.layer) b.insertAdjacentHTML("afterbegin", icon({ heat: "heat", trails: "trails", raw: "target" }[b.dataset.layer]));
$("add-zone").innerHTML = `${icon("plus")}Add`;
$("to-insights").innerHTML = `${icon("chart")}Insights`;
$("export").innerHTML = `${icon("download")}Export CSV`;
$("zones").addEventListener("change", (e) => {
  if (e.target.dataset.zoneName) act(() => api("PUT", `/api/zones/${e.target.dataset.zoneName}`, { name: e.target.value }));
  if (e.target.dataset.zoneKind) act(() => api("PUT", `/api/zones/${e.target.dataset.zoneKind}`, { kind: e.target.value }));
});
$("zones").addEventListener("click", (e) => {
  const delId = e.target.closest("[data-zone-del]")?.dataset.zoneDel;
  if (delId && confirm(`Delete ${roomZones().find((q) => q.id === +delId)?.name}?`)) act(() => api("DELETE", `/api/zones/${delId}`));
});
$("room-name").addEventListener("change", (e) => act(() => api("PUT", `/api/rooms/${state.roomId}`, { name: e.target.value })));
$("add-zone").onclick = () => setMode(state.mode === "zone" ? null : "zone");
$("zone-cancel").onclick = () => setMode(null);
addEventListener("keydown", (e) => { if (e.key === "Escape" && state.mode === "zone") setMode(null); });
$("draw-room").onclick = () => editor.open();
$("walk-room").onclick = () => calibration.start();
$("clear-room").onclick = () => { if (confirm("Remove this room's walls?")) act(() => api("PUT", `/api/rooms/${state.roomId}`, { polygon: null })); };
$("maptools").addEventListener("click", (e) => {
  const k = e.target.closest("[data-layer]")?.dataset.layer;
  if (!k) return;
  state.layers[k] = !state.layers[k];
  local.set("layers", state.layers);
});

// ---- go ----
await reload();
setInterval(loadStats, 5000);
render();
setInterval(render, 250);
(function frame() { draw(); requestAnimationFrame(frame); })();
