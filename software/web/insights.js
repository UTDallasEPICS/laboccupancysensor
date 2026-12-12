// Insights: where and when a room is used, from /api/insights (the central tables, whichever wrote them).
import { initShell, fmtDur } from "./shell.js";
const shell = initShell("insights");
const CELL = 200;   // building.js HEAT_CELL_MM
const $ = (id) => document.getElementById(id);
const NS = "http://www.w3.org/2000/svg";
const state = { room: null, days: 7, layout: null };

const hours = (ms) => ms / 3.6e6;
const fmtH = (h) => (h >= 10 ? h.toFixed(0) : h >= 1 ? h.toFixed(1) : h.toFixed(2));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

// ---- tooltip ----
const tip = $("tip");
function showTip(html, ev) {
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14, y = ev.clientY - r.height - 10;
  if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - 14;
  if (y < 8) y = ev.clientY + 16;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}
const hideTip = () => { tip.hidden = true; };

// Rounded-top bar from the baseline (4px data-end, square at the baseline).
function barPath(x, y0, w, h) {
  if (h <= 0) return "";
  const r = Math.min(4, w / 2, h);
  return `M${x},${y0}V${y0 - h + r}Q${x},${y0 - h} ${x + r},${y0 - h}H${x + w - r}Q${x + w},${y0 - h} ${x + w},${y0 - h + r}V${y0}Z`;
}
// Axis ticks at round steps (1, 2, 2.5, 5 x 10^n), about four of them, from zero.
function niceTicks(v, target = 5) {
  if (!(v > 0)) return { max: 1, step: 0.25, ticks: [0, 0.25, 0.5, 0.75, 1] };
  const raw = v / target, p = 10 ** Math.floor(Math.log10(raw)), n = raw / p;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  const max = Math.ceil(v / step - 1e-9) * step, ticks = [];
  for (let t = 0; t <= max + step / 2; t += step) ticks.push(+t.toFixed(10));
  return { max, step, ticks };
}
const fmtTick = (v, step) => {
  if (v === 0) return "0";
  let dec = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  if (Math.abs(step * 10 ** dec - Math.round(step * 10 ** dec)) > 1e-9) dec++;   // 2.5, 0.25
  return v.toFixed(dec);
};

// Vertical bars, one series. items: [{ label, value, tip }]; ticks: which labels to print.
function bars(host, items, { showLabel = () => true, height = 200, unit = "" }) {
  host.replaceChildren();
  if (!items.some((d) => d.value > 0)) { host.innerHTML = `<div class="empty-chart">No data in this range yet.</div>`; return; }
  const W = Math.max(320, host.clientWidth || 600), H = height, L = 52, B = 22, T = 10;
  const { max, step, ticks } = niceTicks(Math.max(...items.map((d) => d.value)));
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, host);
  const plotW = W - L - 4, plotH = H - B - T, bw = plotW / items.length, gap = Math.min(2, bw * 0.2);
  for (const v of ticks) {
    const y = T + plotH - (plotH * v) / max;
    if (v) el("line", { x1: L, x2: W - 4, y1: y, y2: y, class: "gridline" }, svg);
    el("text", { x: L - 8, y: y + 4, "text-anchor": "end", class: "axis" }, svg).textContent = fmtTick(v, step) + (v === max && unit ? ` ${unit}` : "");
  }
  el("line", { x1: L, x2: W - 4, y1: T + plotH, y2: T + plotH, class: "baseline" }, svg);
  items.forEach((d, i) => {
    const x = L + i * bw, h = (plotH * d.value) / max;
    const g = el("g", {}, svg);
    const hit = el("rect", { x, y: T, width: bw, height: plotH + B, class: "hit" }, g);
    const w = Math.min(bw - gap, 28);   // few bars: keep them bars, not slabs
    el("path", { d: barPath(x + (bw - w) / 2, T + plotH, w, h), class: "mark" }, g);
    if (showLabel(i)) el("text", { x: x + bw / 2, y: H - 6, "text-anchor": "middle", class: "axis" }, svg).textContent = d.label;
    hit.addEventListener("mousemove", (ev) => { g.classList.add("on"); showTip(d.tip, ev); });
    hit.addEventListener("mouseleave", () => { g.classList.remove("on"); hideTip(); });
  });
}

function table(host, head, rows) {
  host.innerHTML = `<table class="data"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

// ---- sections ----
function kpis(d) {
  const t = d.totals, n = Math.max(1, d.daysWithData);
  const busiest = d.byHour.reduce((a, b) => (b.occupiedMs > (a?.occupiedMs ?? 0) ? b : a), null);
  const hh = (h) => `${String(h).padStart(2, "0")}:00`;
  const tiles = [
    ["Occupied", fmtDur(t.occupiedMs), d.daysWithData ? `${fmtDur(t.occupiedMs / n)} a day on average` : "No data yet"],
    ["Busiest hour", busiest ? hh(busiest.hour) : "–", busiest ? `${hh(busiest.hour)}–${hh((busiest.hour + 1) % 24)}` : "No hourly data yet"],
    ["Peak occupancy", t.peak ? `${t.peak}<small>${t.peak === 1 ? "person" : "people"}</small>` : "–", "Most people at once"],
    ["Visits", String(t.visits), t.medianVisitMs != null ? `Median stay ${fmtDur(t.medianVisitMs)}` : ""],
    ["Person-hours", fmtH(hours(t.personMs)), "Time summed over everyone"],
  ];
  $("kpis").innerHTML = tiles.map(([l, v, n2]) => `<div class="tile"><div class="label">${l}</div><div class="value">${v}</div><div class="note">${esc(n2)}</div></div>`).join("");
}

function byHour(d) {
  const n = Math.max(1, d.hourDays);
  const items = d.byHour.map((h) => ({
    label: `${String(h.hour).padStart(2, "0")}:00`, value: h.occupiedMs / n / 60000,
    tip: `<b>${String(h.hour).padStart(2, "0")}:00–${String((h.hour + 1) % 24).padStart(2, "0")}:00</b><br>${(h.occupiedMs / n / 60000).toFixed(1)} min occupied on average${h.peak ? `<br>up to ${h.peak} at once` : ""}`,
  }));
  $("hour-sub").textContent = `average minutes occupied in each hour, over ${d.hourDays} day${d.hourDays === 1 ? "" : "s"} with data`;
  bars($("by-hour"), items, { showLabel: (i) => i % 3 === 0, unit: "min" });
  table($("by-hour-table"), ["Hour", "Avg min occupied", "Peak people"], d.byHour.map((h) => [`${String(h.hour).padStart(2, "0")}:00`, (h.occupiedMs / n / 60000).toFixed(1), h.peak]));
}

function byDay(d) {
  const days = [];
  for (let t = d.from; t <= d.to; t += 864e5) days.push(new Date(t).toLocaleDateString("en-CA"));
  const unique = [...new Set(days)].slice(-31);
  const map = new Map(d.byDay.map((x) => [x.day, x]));
  const items = unique.map((day) => {
    const x = map.get(day), dt = new Date(`${day}T12:00`);
    const label = dt.toLocaleDateString(undefined, { weekday: unique.length <= 7 ? "short" : undefined, day: "numeric" });
    return { label, value: x ? hours(x.occupiedMs) : 0,
      tip: `<b>${dt.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}</b><br>` +
        (x ? `${fmtDur(x.occupiedMs)} occupied · ${x.visits} visit${x.visits === 1 ? "" : "s"}${x.peak ? ` · up to ${x.peak} at once` : ""}` : "no data") };
  });
  bars($("by-day"), items, { showLabel: (i) => unique.length <= 14 || i % Math.ceil(unique.length / 10) === 0, height: 170, unit: "h" });
  table($("by-day-table"), ["Day", "Occupied", "Person-hours", "Visits", "Peak"],
    d.byDay.map((x) => [x.day, fmtDur(x.occupiedMs), fmtH(hours(x.personMs)), x.visits, x.peak ?? "–"]));
}

function zones(d) {
  const host = $("zones");
  if (!d.zones.length) { host.innerHTML = `<div class="empty-chart">No zones in this room yet. <a href="/">Add one in the live view</a>.</div>`; return; }
  const max = Math.max(...d.zones.map((z) => z.personMs), 1);
  host.innerHTML = d.zones.map((z) => `<div class="zone-row">
      <div class="name" title="${esc(z.name)}">${esc(z.name)}</div>
      <div class="track"><div class="fill" style="width:${((z.personMs / max) * 100).toFixed(1)}%"></div></div>
      <div class="val">${fmtH(hours(z.personMs))} h</div>
      <div class="meta">${z.visits} visit${z.visits === 1 ? "" : "s"}${z.medianVisitMs != null ? ` · median ${fmtDur(z.medianVisitMs)}` : ""}</div>
    </div>`).join("");
}

// Heatmap in the room frame, sensor at the bottom (y away from it), walls drawn over.
function heat(d) {
  const host = $("heat");
  host.replaceChildren();
  const room = state.layout?.rooms.find((r) => r.id === d.roomId);
  const sensors = (state.layout?.sensors ?? []).filter((s) => s.roomId === d.roomId && s.pose);
  if (!d.heat.length) { host.innerHTML = `<div class="empty-chart">No time recorded in this range yet.</div>`; $("heat-ramp").innerHTML = ""; return; }
  const xs = [], ys = [];
  for (const c of d.heat) { xs.push(c.cx * CELL, (c.cx + 1) * CELL); ys.push(c.cy * CELL, (c.cy + 1) * CELL); }
  for (const p of room?.polygon ?? []) { xs.push(p.x); ys.push(p.y); }
  for (const s of sensors) { xs.push(s.pose.x); ys.push(s.pose.y); }
  const x0 = Math.min(...xs) - 200, x1 = Math.max(...xs) + 200, y0 = Math.min(...ys) - 200, y1 = Math.max(...ys) + 200;
  const W = Math.max(280, host.clientWidth || 400), s = Math.min(W / (x1 - x0), 360 / (y1 - y0)), H = (y1 - y0) * s;
  const px = (x) => (x - x0) * s + (W - (x1 - x0) * s) / 2, py = (y) => H - (y - y0) * s;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Heatmap of time spent across the room" }, host);
  const max = Math.max(...d.heat.map((c) => c.ms));
  const cs = getComputedStyle(document.body), lo = cs.getPropertyValue("--seq-lo").trim(), hi = cs.getPropertyValue("--seq-hi").trim();
  const mix = (t) => {
    const a = lo.match(/\w\w/g).map((h) => parseInt(h, 16)), b = hi.match(/\w\w/g).map((h) => parseInt(h, 16));
    return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(",")})`;
  };
  for (const c of d.heat) {
    const t = Math.sqrt(c.ms / max);   // sqrt: a few hot spots shouldn't wash out everything else
    const r = el("rect", { x: px(c.cx * CELL) + 0.5, y: py((c.cy + 1) * CELL) + 0.5, width: CELL * s - 1, height: CELL * s - 1, rx: 2, fill: mix(t) }, svg);
    r.addEventListener("mousemove", (ev) => showTip(`<b>${fmtDur(c.ms)}</b> of person-time<br>around ${(((c.cx + 0.5) * CELL) / 1000).toFixed(1)} m across, ${(((c.cy + 0.5) * CELL) / 1000).toFixed(1)} m out`, ev));
    r.addEventListener("mouseleave", hideTip);
  }
  if (room?.polygon) el("polygon", { points: room.polygon.map((p) => `${px(p.x)},${py(p.y)}`).join(" "), class: "wall" }, svg);
  for (const sn of sensors) el("circle", { cx: px(sn.pose.x), cy: py(sn.pose.y), r: 4, class: "sensor" }, svg);
  $("heat-ramp").innerHTML = `<span>less</span><i></i><span>more (up to ${fmtDur(max)} in one ${CELL / 10} cm square)</span>`;
}

// ---- data ----
async function load() {
  if (state.room == null) return;
  const to = Date.now(), from = new Date(new Date().toDateString()).getTime() - (state.days - 1) * 864e5;
  const r = await fetch(`/api/insights?room=${state.room}&from=${from}&to=${to}`);
  if (!r.ok) return;
  const d = await r.json();
  kpis(d); byHour(d); byDay(d); zones(d); heat(d);
  $("title").textContent = `${shell.room()?.name ?? "Room"} insights`;
  $("range-note").textContent = state.days === 1 ? "Today so far." : `The last ${state.days} days, today included.`;
}

async function init() {
  state.layout = await shell.reload();
  state.room = shell.roomId;
  addEventListener("presence:room", (e) => { state.room = e.detail; load(); });
  addEventListener("presence:changed", async () => { state.layout = await shell.reload(); load(); });
  for (const b of document.querySelectorAll(".seg button"))
    b.addEventListener("click", () => {
      document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
      state.days = +b.dataset.days; load();
    });
  if (state.room == null) { $("kpis").innerHTML = `<div class="empty-chart">No rooms yet: plug in a sensor.</div>`; return; }
  load();
  setInterval(load, 60000);
  let t; addEventListener("resize", () => { clearTimeout(t); t = setTimeout(load, 200); });
}
init();
