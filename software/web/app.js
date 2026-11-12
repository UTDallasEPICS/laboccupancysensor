// Presence UI: live floor plan, people, zones and room setup. All data comes from the hub.
import { View, gridStep, drawGrid, pathPoly, drawSensor, drawScale, prepareCanvas, css } from "./plan.js";
import { createEditor } from "./editor.js";
import { createCalibration } from "./calibrate.js";
import { fmtLen, fmtDuration, MM_PER_FT } from "/shared/units.js";
import { sensorToRoom } from "/shared/geometry.js";

const $ = (id) => document.getElementById(id);
const HEAT_CELL_MM = 200, FOV = Math.PI / 3;
const local = {
  get(k, d) { try { const v = localStorage.getItem("presence." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("presence." + k, JSON.stringify(v)); } catch {} },
};

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || res.statusText);
  return json;
}

// ---- state ----
const state = {
  layout: null, snap: null, stats: null, connected: false, error: null,
  roomId: local.get("room", null), mode: null,            // mode: null | "zone" | "editor" | "calibrate"
  units: local.get("units", "metric"), heat: local.get("heat", "on"), range: local.get("range", 6000),
};
const imperial = () => state.units === "imperial";
const room = () => state.layout?.rooms.find((r) => r.id === state.roomId);
const roomSensors = () => state.layout?.sensors.filter((s) => s.roomId === state.roomId) ?? [];
const roomZones = () => state.layout?.zones.filter((z) => z.roomId === state.roomId) ?? [];
const liveRoom = () => state.snap?.rooms.find((r) => r.id === state.roomId);
const liveSensor = (id) => state.snap?.sensors.find((s) => s.id === id);

async function reload() {
  try {
    state.layout = await api("GET", "/api/layout");
    if (!room()) state.roomId = state.layout.rooms[0]?.id ?? null;
    local.set("room", state.roomId);
    $("maxhold").value = String(state.layout.settings.maxHoldMs);
    $("record").value = state.layout.settings.record ? "on" : "off";
    await loadStats();
    state.error = null;
  } catch (e) { state.error = e.message; }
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

// ---- live stream ----
function connect() {
  const es = new EventSource("/api/live");
  es.onmessage = (e) => {
    state.snap = JSON.parse(e.data);
    state.connected = true;
    if (state.layout && state.snap.sensors.some((s) => !state.layout.sensors.find((l) => l.id === s.id))) reload();   // a new sensor appeared
    calibration.feed(state.snap);
  };
  es.onerror = () => { state.connected = false; };   // EventSource reconnects by itself
}

// ---- floor plan ----
const canvas = $("map"), view = new View();
let drag = null;   // zone being drawn: [start, now] in screen px

function areaOf(sensors, r) {
  if (r?.polygon) return r.polygon;
  const pts = [];
  for (const s of sensors) if (s.pose) {
    pts.push(s.pose);
    for (const a of [-FOV, 0, FOV]) pts.push(sensorToRoom({ x: state.range * Math.sin(a), y: state.range * Math.cos(a) }, s.pose));
  }
  return pts.length ? pts : [{ x: -3000, y: 0 }, { x: 3000, y: 5000 }];
}

function draw() {
  const { ctx, w, h } = prepareCanvas(canvas);
  if (state.mode === "editor") { editor.draw(ctx, w, h); return; }
  const r = room(), sensors = roomSensors();
  view.fit(areaOf(sensors, r).concat(sensors.filter((s) => s.pose).map((s) => s.pose)), w, h);
  const step = gridStep(view, imperial());
  drawGrid(ctx, view, w, h, step);

  if (state.heat === "on" && state.stats?.heat.length) {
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

  ctx.font = "500 11px -apple-system, sans-serif";
  for (const z of roomZones()) {
    const color = css(z.kind === "exit" ? "--door" : "--ink");
    pathPoly(ctx, view, z.polygon);
    ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.setLineDash(z.kind === "exit" ? [4, 3] : []); ctx.stroke(); ctx.setLineDash([]);
    const pts = z.polygon.map((p) => view.toS(p));
    ctx.fillStyle = color; ctx.fillText(z.name, Math.min(...pts.map((p) => p[0])) + 5, Math.min(...pts.map((p) => p[1])) + 14);
  }
  if (drag) {
    ctx.strokeStyle = css("--ink"); ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
    ctx.strokeRect(drag[0][0], drag[0][1], drag[1][0] - drag[0][0], drag[1][1] - drag[0][1]); ctx.setLineDash([]);
  }

  for (const s of sensors) if (s.pose) drawSensor(ctx, view, s.pose, css(liveSensor(s.id)?.live ? "--ink" : "--muted"));
  calibration.draw(ctx, view);

  for (const p of liveRoom()?.people ?? []) {
    const [x, y] = view.toS(p);
    ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2);
    if (p.state === "unseen") { ctx.strokeStyle = css("--accent"); ctx.lineWidth = 1.5; ctx.stroke(); }
    else { ctx.fillStyle = css("--accent"); ctx.fill(); }
  }
  drawScale(ctx, view, h, step, imperial());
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
}
app.setMode = setMode;

// ---- sidebar ----
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const rendered = {};
function setHtml(id, html) {
  const el = $(id);
  if (rendered[id] === html || el.contains(document.activeElement)) return;   // don't clobber an input being edited
  el.innerHTML = html; rendered[id] = html;
}

function sidebar() {
  const now = state.snap?.t ?? Date.now(), lr = liveRoom();
  $("led").className = "led " + (!state.connected ? "bad" : lr?.live ? "ok" : "");
  $("link").textContent = state.error ? `Hub error: ${state.error}` : !state.connected ? "Hub offline" : lr?.live ? "Live" : roomSensors().length ? "No data from sensors" : "No sensor in this room";

  const rooms = state.layout?.rooms ?? [];
  $("room-select").hidden = rooms.length < 2;
  setHtml("room-select", rooms.map((r) => `<option value="${r.id}" ${r.id === state.roomId ? "selected" : ""}>${esc(r.name)}</option>`).join(""));

  const sensors = state.layout?.sensors ?? [];
  setHtml("sensors", sensors.length ? sensors.map((s) => {
    const l = liveSensor(s.id);
    const status = l?.live ? `${l.fps.toFixed(1)} fps` : "offline";
    const roomPick = rooms.length > 1 || s.roomId == null
      ? `<select data-sensor-room="${esc(s.id)}"><option value="">No room</option>${rooms.map((r) => `<option value="${r.id}" ${r.id === s.roomId ? "selected" : ""}>${esc(r.name)}</option>`).join("")}</select>` : "";
    return `<div class="grid4"><input class="name" data-sensor-name="${esc(s.id)}" value="${esc(s.name)}" title="${esc(s.id)}">
      <span class="sub">${status}</span>${roomPick || "<span></span>"}
      <button class="link ${s.mirror ? "active" : ""}" data-sensor-mirror="${esc(s.id)}" title="Swap left and right (sensor mounted upside down)">mirror</button></div>`;
  }).join("") : `<div class="empty">Waiting for a sensor</div>`);

  const zones = roomZones();
  // The radar can't identify anyone: number people by arrival, only while they're here.
  const people = [...(lr?.people ?? [])].sort((a, b) => a.since - b.since);
  setHtml("people", people.length ? people.map((p, i) => {
    const where = p.zones.map((z) => zones.find((q) => q.id === z.id)?.name).filter(Boolean).join(", ");
    const st = p.state === "unseen" ? "still, not detected" : p.state;
    return `<div class="row"><span>Person ${i + 1}${where ? " · " + esc(where) : ""}</span><span class="sub">${st} · ${fmtDuration(now - p.since)}</span></div>`;
  }).join("") : `<div class="empty">Nobody</div>`);

  const zt = state.stats?.zoneTime ?? [];
  setHtml("zones", zones.length ? zones.map((z) => {
    const here = (lr?.people ?? []).flatMap((p) => p.zones.filter((q) => q.id === z.id).map((q) => q.since));
    const total = zt.find((t) => t.zoneId === z.id)?.occupiedMs ?? 0;
    const right = z.kind === "exit" ? "" : (here.length ? `<span class="dot">●</span> ${fmtDuration(now - Math.min(...here))} · ` : "") + fmtDuration(total);
    return `<div class="grid4"><input class="name" data-zone-name="${z.id}" value="${esc(z.name)}">
      <span class="sub">${right}</span>
      <button class="link ${z.kind === "exit" ? "active" : ""}" data-zone-kind="${z.id}" title="Mark as a way out of the room">exit</button>
      <button class="link" data-zone-del="${z.id}" title="Delete">✕</button></div>`;
  }).join("") : `<div class="empty">None</div>`);

  const r = room();
  if (document.activeElement !== $("room-name")) $("room-name").value = r?.name ?? "";
  const rt = state.stats?.roomTime.find((t) => t.roomId === state.roomId);
  $("room-time").textContent = fmtDuration(rt?.occupiedMs ?? 0);
  const [a, b, c] = r?.polygon ?? [];
  $("room-size").textContent = r?.polygon
    ? `${fmtLen(Math.hypot(b.x - a.x, b.y - a.y), imperial(), 1)} × ${fmtLen(Math.hypot(c.x - b.x, c.y - b.y), imperial(), 1)}` : "no walls";
  $("draw-room").textContent = r?.polygon ? "Edit room" : "Draw room";
  $("clear-room").hidden = !r?.polygon;
  $("range-row").hidden = !!r?.polygon;
  for (const id of ["draw-room", "walk-room", "add-zone"]) $(id).disabled = !r || !!state.mode && state.mode !== "zone";
}

// ---- sidebar actions ----
$("sensors").addEventListener("change", (e) => {
  const id = e.target.dataset.sensorName ?? e.target.dataset.sensorRoom;
  if (e.target.dataset.sensorName) act(() => api("PUT", `/api/sensors/${encodeURIComponent(id)}`, { name: e.target.value }));
  if (e.target.dataset.sensorRoom !== undefined) act(() => api("PUT", `/api/sensors/${encodeURIComponent(id)}`, { roomId: e.target.value ? +e.target.value : null }));
});
$("sensors").addEventListener("click", (e) => {
  const id = e.target.dataset.sensorMirror;
  if (id) act(() => api("PUT", `/api/sensors/${encodeURIComponent(id)}`, { mirror: !state.layout.sensors.find((s) => s.id === id).mirror }));
});
$("zones").addEventListener("change", (e) => {
  if (e.target.dataset.zoneName) act(() => api("PUT", `/api/zones/${e.target.dataset.zoneName}`, { name: e.target.value }));
});
$("zones").addEventListener("click", (e) => {
  const kindId = e.target.dataset.zoneKind, delId = e.target.dataset.zoneDel;
  if (kindId) { const z = roomZones().find((q) => q.id === +kindId); act(() => api("PUT", `/api/zones/${kindId}`, { kind: z.kind === "exit" ? "area" : "exit" })); }
  if (delId && confirm(`Delete ${roomZones().find((q) => q.id === +delId)?.name}?`)) act(() => api("DELETE", `/api/zones/${delId}`));
});
$("room-select").addEventListener("change", (e) => { state.roomId = +e.target.value; local.set("room", state.roomId); loadStats(); });
$("room-name").addEventListener("change", (e) => act(() => api("PUT", `/api/rooms/${state.roomId}`, { name: e.target.value })));
$("add-room").onclick = () => {
  const name = prompt("Room name", `Room ${(state.layout?.rooms.length ?? 0) + 1}`);
  if (name) act(async () => { const { id } = await api("POST", "/api/rooms", { name }); state.roomId = id; local.set("room", id); });
};
$("add-zone").onclick = () => setMode(state.mode === "zone" ? null : "zone");
$("draw-room").onclick = () => editor.open();
$("walk-room").onclick = () => calibration.start();
$("clear-room").onclick = () => { if (confirm("Remove this room's walls?")) act(() => api("PUT", `/api/rooms/${state.roomId}`, { polygon: null })); };
$("reset").onclick = () => { if (confirm(`Clear all recorded time, visits and heat for ${room()?.name}?`)) act(() => api("POST", `/api/rooms/${state.roomId}/reset-stats`)); };
$("maxhold").addEventListener("change", (e) => act(() => api("PUT", "/api/settings", { maxHoldMs: +e.target.value })));
$("record").addEventListener("change", (e) => act(() => api("PUT", "/api/settings", { record: e.target.value === "on" })));
$("heat").value = state.heat;
$("heat").addEventListener("change", (e) => { state.heat = e.target.value; local.set("heat", state.heat); });
$("units").value = state.units;
function labelRange() {
  $("range").innerHTML = [3000, 4000, 6000, 8000].map((v) =>
    `<option value="${v}" ${v === state.range ? "selected" : ""}>${imperial() ? Math.round(v / MM_PER_FT) + " ft" : v / 1000 + " m"}</option>`).join("");
}
$("units").addEventListener("change", (e) => { state.units = e.target.value; local.set("units", state.units); labelRange(); editor.unitsChanged(); });
$("range").addEventListener("change", (e) => { state.range = +e.target.value; local.set("range", state.range); });
labelRange();

// ---- go ----
await reload();
connect();
setInterval(loadStats, 5000);
sidebar();
setInterval(sidebar, 250);
(function frame() { draw(); requestAnimationFrame(frame); })();
