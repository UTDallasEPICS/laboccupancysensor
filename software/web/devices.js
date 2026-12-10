// Devices: every sensor in the building, with its health. Live state comes from the stream; a radar unit that
// tracks on board also reports health (queue, storage, Wi-Fi) with each upload batch (/api/units).
import { initShell, api, esc, fmtDur } from "./shell.js";

const $ = (id) => document.getElementById(id);
const shell = initShell("devices");
let units = [];
const QUEUE = { flash: "flash", sd: "SD card", ram: "memory only" };

async function loadUnits() { try { units = await api("GET", "/api/units"); } catch { /* keep the last */ } }
async function act(fn) { try { await fn(); } catch (e) { alert(e.message); } await shell.reload(); render(true); }

function statusOf(s, live, unit, now) {
  if (live?.live) return ["ok", "Live"];
  const last = Math.max(s.lastSeen ?? 0, unit?.received ?? 0);
  if (unit && now - unit.received < 3 * 60000) return ["ok", "Reporting"];
  if (!last) return ["", "Never seen"];
  return [now - last < 864e5 ? "warn" : "bad", `Offline · ${fmtDur(now - last)}`];
}
function signal(rssi) {
  if (rssi == null || rssi <= -120) return `<span class="muted">USB only</span>`;
  const bars = rssi > -55 ? 4 : rssi > -65 ? 3 : rssi > -75 ? 2 : 1;
  return `<span class="signal s${bars}" aria-hidden="true"><i></i><i></i><i></i><i></i></span>${rssi} dBm`;
}

let lastHtml = "";
function render(force = false) {
  const layout = shell.layout, snap = shell.snap, now = snap?.t ?? Date.now();
  if (!layout) return;
  if (!force && document.activeElement?.closest?.("#table")) return;   // don't clobber an edit in progress
  const sensors = layout.sensors, rooms = layout.rooms;
  const rows = sensors.map((s) => {
    const live = snap?.sensors.find((l) => l.id === s.id), unit = units.find((u) => u.unit === s.id), h = unit?.health ?? {};
    const [cls, text] = statusOf(s, live, unit, now);
    const uptime = h.uptimeS != null && unit && now - unit.received < 10 * 60000 ? fmtDur(h.uptimeS * 1000 + (now - unit.received)) : "–";   // only from a recent report: it may have rebooted since
    const queue = unit ? `${h.queued ?? 0} batch${h.queued === 1 ? "" : "es"}${h.queue ? ` · ${QUEUE[h.queue] ?? esc(h.queue)}` : ""}${h.dropped ? ` · <span class="warn-text">${h.dropped} dropped</span>` : ""}` : `<span class="muted">–</span>`;
    return `<tr>
      <td><div class="cell-name"><input class="name" data-name="${esc(s.id)}" value="${esc(s.name === s.id ? "" : s.name)}" placeholder="Name this sensor" aria-label="Sensor name"><span class="mono">${esc(s.id)}</span></div></td>
      <td class="l"><select data-room="${esc(s.id)}" aria-label="Room"><option value="">No room</option>${rooms.map((r) => `<option value="${r.id}" ${r.id === s.roomId ? "selected" : ""}>${esc(r.name)}</option>`).join("")}</select></td>
      <td class="l"><span class="pill ${cls}">${esc(text)}</span></td>
      <td class="l">${s.kind === "unit" ? "On the unit" : "On the hub"}</td>
      <td>${live?.live ? live.fps.toFixed(1) : h.fps != null && cls === "ok" ? h.fps.toFixed(1) : "–"}</td>
      <td class="l">${queue}</td>
      <td class="l">${unit ? signal(h.rssi) : `<span class="muted">USB</span>`}</td>
      <td>${uptime}</td>
      <td class="l"><label class="switch" title="Swap left and right (sensor mounted upside down)"><input type="checkbox" data-mirror="${esc(s.id)}" ${s.mirror ? "checked" : ""}><span></span></label></td>
    </tr>`;
  });
  const html = sensors.length
    ? `<table class="data"><thead><tr><th>Sensor</th><th class="l">Room</th><th class="l">Status</th><th class="l" title="Where people are tracked: on the radar unit itself, or on the hub from raw frames">Tracking</th><th>Frames/s</th><th class="l" title="Upload batches waiting to be sent, and where they are kept">Upload queue</th><th class="l">Connection</th><th>Uptime</th><th class="l">Mirrored</th></tr></thead><tbody>${rows.join("")}</tbody></table>`
    : `<div class="empty-state" style="padding:24px 16px"><b>No sensors yet</b>Plug a radar unit into the hub over USB, or point one at the hub over Wi-Fi.</div>`;
  if (html !== lastHtml) { $("table").innerHTML = html; lastHtml = html; }
  $("count").textContent = sensors.length ? String(sensors.length) : "";

  const liveN = sensors.filter((s) => statusOf(s, snap?.sensors.find((l) => l.id === s.id), units.find((u) => u.unit === s.id), now)[0] === "ok").length;
  const roomsCovered = new Set(sensors.filter((s) => s.roomId != null).map((s) => s.roomId)).size;
  const queued = units.reduce((n, u) => n + (u.health?.queued ?? 0), 0), dropped = units.reduce((n, u) => n + (u.health?.dropped ?? 0), 0);
  const unassigned = sensors.filter((s) => s.roomId == null).length;
  $("tiles").innerHTML = [
    ["Online", `${liveN}<small>of ${sensors.length}</small>`, liveN === sensors.length ? "All sensors reporting" : `${sensors.length - liveN} not reporting`],
    ["Rooms covered", `${roomsCovered}<small>of ${rooms.length}</small>`, unassigned ? `${unassigned} sensor${unassigned === 1 ? "" : "s"} without a room` : "Every sensor has a room"],
    ["Waiting to upload", `${queued}<small>batch${queued === 1 ? "" : "es"}</small>`, dropped ? `${dropped} dropped (queue was full)` : "Nothing lost"],
  ].map(([l, v, n]) => `<div class="tile"><div class="label">${l}</div><div class="value">${v}</div><div class="note">${esc(n)}</div></div>`).join("");
}

$("table").addEventListener("change", (e) => {
  const t = e.target, d = t.dataset;
  if (d.name) act(() => api("PUT", `/api/sensors/${encodeURIComponent(d.name)}`, { name: t.value.trim() || d.name }));
  if (d.room !== undefined) act(() => api("PUT", `/api/sensors/${encodeURIComponent(d.room)}`, { roomId: t.value ? +t.value : null }));
  if (d.mirror) act(() => api("PUT", `/api/sensors/${encodeURIComponent(d.mirror)}`, { mirror: t.checked }));
});
addEventListener("presence:changed", async () => { await shell.reload(); render(true); });

await Promise.all([shell.reload(), loadUnits()]);
render(true);
setInterval(render, 1000);
setInterval(loadUnits, 10000);
