// The app shell every page shares: top bar (room switcher, page tabs, live status, settings), the live stream,
// the icon set and preferences. Pages call initShell() and listen for:
//   presence:room     the selected room changed (detail: room id)
//   presence:prefs    a display preference changed (units, view range)
//   presence:changed  something on the hub changed (reload layout and stats)
const ICONS = {
  logo: '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19 5a10 10 0 0 1 0 14M5 19A10 10 0 0 1 5 5"/>',
  chevron: '<path d="M6 9l6 6 6-6"/>',
  settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  heat: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  trails: '<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h7.5a3.5 3.5 0 0 0 0-7h-7a3.5 3.5 0 0 1 0-7H16"/>',
  target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  walls: '<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><path d="M3.5 10h7v10.5"/>',
  corners: '<path d="M5 17V5h12"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/><path d="M15 19h4v-4"/>',
  zone: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  flip: '<path d="M12 3v18M8 7l-5 5 5 5M16 7l5 5-5 5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
};
export const icon = (name, cls = "") => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;

export const local = {
  get(k, d) { try { const v = localStorage.getItem("presence." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("presence." + k, JSON.stringify(v)); } catch {} },
};
export const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || res.statusText);
  return json;
}

const PAGES = [["live", "/", "Live"], ["insights", "/web/insights.html", "Insights"], ["devices", "/web/devices.html", "Devices"]];
const RANGES = [3000, 4000, 6000, 8000];
const HOLDS = [[300000, "5 min"], [1800000, "30 min"], [7200000, "2 hours"], [0, "Never"]];
const MM_PER_FT = 304.8;

export function initShell(page) {
  const shell = {
    layout: null, snap: null, connected: false,
    roomId: local.get("room", null),
    units: local.get("units", "metric"),
    range: local.get("range", 6000),
    room() { return this.layout?.rooms.find((r) => r.id === this.roomId) ?? null; },
  };
  const emit = (name, detail) => dispatchEvent(new CustomEvent(name, { detail }));
  const liveListeners = [];
  shell.onLive = (fn) => liveListeners.push(fn);

  // ---- top bar ----
  const bar = document.getElementById("topbar");
  bar.className = "topbar";
  bar.innerHTML = `
    <a class="brand" href="/"><span class="logo">${icon("logo")}</span>Presence</a>
    <span class="crumb-sep">/</span>
    <label class="room-switch"><select id="shell-room" aria-label="Room"></select>${icon("chevron")}</label>
    <nav class="tabs">${PAGES.map(([id, href, label]) => `<a href="${href}" ${id === page ? 'aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
    <span class="spacer"></span>
    <span class="pill" id="shell-status">Connecting</span>
    <button class="ghost icon-btn" id="shell-settings" title="Settings" aria-label="Settings">${icon("settings")}</button>`;
  const roomSel = bar.querySelector("#shell-room");
  roomSel.addEventListener("change", async () => {
    if (roomSel.value === "new") {
      const name = prompt("Name of the new room", `Room ${(shell.layout?.rooms.length ?? 0) + 1}`);
      if (name) {
        try { const { id } = await api("POST", "/api/rooms", { name }); selectRoom(id); emit("presence:changed"); await shell.reload(); }
        catch (e) { alert(e.message); }
      }
      renderRooms();
      return;
    }
    selectRoom(+roomSel.value);
  });
  function selectRoom(id) {
    shell.roomId = id;
    local.set("room", id);
    renderRooms();
    emit("presence:room", id);
  }
  function renderRooms() {
    const rooms = shell.layout?.rooms ?? [];
    roomSel.innerHTML = rooms.map((r) => `<option value="${r.id}" ${r.id === shell.roomId ? "selected" : ""}>${esc(r.name)}</option>`).join("") +
      `<option value="new">+ New room…</option>`;
    if (!rooms.length) roomSel.insertAdjacentHTML("afterbegin", `<option selected disabled>No rooms</option>`);
  }

  shell.setLayout = (layout) => {
    shell.layout = layout;
    if (!shell.room()) { shell.roomId = layout.rooms[0]?.id ?? null; local.set("room", shell.roomId); }
    renderRooms();
    syncSettings();
  };
  shell.reload = async () => { shell.setLayout(await api("GET", "/api/layout")); return shell.layout; };

  // ---- live stream and status ----
  const status = bar.querySelector("#shell-status");
  function renderStatus() {
    const lr = shell.snap?.rooms.find((r) => r.id === shell.roomId);
    const mine = (shell.layout?.sensors ?? []).filter((s) => s.roomId === shell.roomId);
    const liveN = mine.filter((s) => shell.snap?.sensors.find((l) => l.id === s.id)?.live).length;
    let cls = "", text;
    if (!shell.connected) { cls = "bad"; text = "Hub offline"; }
    else if (!mine.length) text = "No sensor in this room";
    else if (lr?.live) { cls = "ok live"; text = mine.length > 1 ? `Live · ${liveN} of ${mine.length} sensors` : "Live"; }
    else if (lr?.reporting) { cls = "ok"; text = "Connected over Wi-Fi · updates each minute"; }
    else { cls = "warn"; text = "No data from sensors"; }
    status.className = `pill ${cls}`;
    status.textContent = text;
  }
  const es = new EventSource("/api/live");
  es.onmessage = (e) => {
    shell.snap = JSON.parse(e.data);
    shell.connected = true;
    for (const fn of liveListeners) fn(shell.snap);
  };
  es.onerror = () => { shell.connected = false; };   // EventSource reconnects by itself
  setInterval(renderStatus, 500);

  // ---- settings ----
  const dlg = document.createElement("dialog");
  dlg.className = "sheet";
  dlg.innerHTML = `
    <header><h2 tabindex="-1" autofocus>Settings</h2><button class="ghost icon-btn" value="close" aria-label="Close">${icon("close")}</button></header>
    <div class="group">
      <h3>Display</h3>
      <div class="row"><span class="label">Units</span>
        <span class="seg" id="set-units"><button data-v="metric">Metric</button><button data-v="imperial">Imperial</button></span></div>
      <div class="row" id="set-range-row"><span class="label">View range<small>How far out to draw until walls are set</small></span><select id="set-range"></select></div>
    </div>
    <div class="group">
      <h3>Tracking</h3>
      <div class="row"><span class="label">Forget a still person after<small>The radar can't see someone perfectly still</small></span>
        <select id="set-hold">${HOLDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></div>
      <div class="row"><span class="label">Record raw radar data<small>Saved on the hub, for replay and tuning</small></span>
        <label class="switch"><input type="checkbox" id="set-record"><span></span></label></div>
    </div>
    <div class="group">
      <h3>Data</h3>
      <div class="row"><span class="label">Visits as CSV<small>Every visit to every zone</small></span><a class="button sm" href="/api/visits.csv">${icon("download")}Export</a></div>
      <div class="row"><span class="label"><span id="set-reset-title">Reset room</span><small>Clears people shown now and all recorded time, visits and heat</small></span>
        <button class="sm danger" id="set-reset">Reset…</button></div>
    </div>`;
  document.body.appendChild(dlg);
  const $d = (id) => dlg.querySelector("#" + id);
  bar.querySelector("#shell-settings").onclick = () => { syncSettings(); dlg.showModal(); };
  dlg.querySelector('[value="close"]').onclick = () => dlg.close();
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });   // click on the backdrop

  function syncSettings() {
    for (const b of $d("set-units").children) b.setAttribute("aria-pressed", String(b.dataset.v === shell.units));
    $d("set-range").innerHTML = RANGES.map((v) => `<option value="${v}" ${v === shell.range ? "selected" : ""}>${shell.units === "imperial" ? Math.round(v / MM_PER_FT) + " ft" : v / 1000 + " m"}</option>`).join("");
    $d("set-range-row").hidden = !!shell.room()?.polygon;
    if (shell.layout) {
      $d("set-hold").value = String(shell.layout.settings.maxHoldMs);
      $d("set-record").checked = !!shell.layout.settings.record;
    }
    $d("set-reset-title").textContent = shell.room() ? `Reset ${shell.room().name}` : "Reset room";
    $d("set-reset").disabled = !shell.room();
  }
  $d("set-units").addEventListener("click", (e) => {
    const v = e.target.closest("button")?.dataset.v;
    if (!v) return;
    shell.units = v; local.set("units", v); syncSettings(); emit("presence:prefs");
  });
  $d("set-range").addEventListener("change", (e) => { shell.range = +e.target.value; local.set("range", shell.range); emit("presence:prefs"); });
  const save = async (body) => {
    try { await api("PUT", "/api/settings", body); await shell.reload(); emit("presence:changed"); } catch (e) { alert(e.message); }
  };
  $d("set-hold").addEventListener("change", (e) => save({ maxHoldMs: +e.target.value }));
  $d("set-record").addEventListener("change", (e) => save({ record: e.target.checked }));
  $d("set-reset").onclick = async () => {
    const r = shell.room();
    if (!r || !confirm(`Clear the people shown now and all recorded time, visits and heat for ${r.name}? This can't be undone.`)) return;
    try { await api("POST", `/api/rooms/${r.id}/reset-stats`); dlg.close(); emit("presence:changed"); } catch (e) { alert(e.message); }
  };

  return shell;
}

// Durations as people read them: "45 s", "12 min", "2 h 5 min".
export function fmtDur(ms) {
  if (ms == null || !Number.isFinite(ms)) return "–";
  if (ms < 60000) return `${Math.max(0, Math.round(ms / 1000))} s`;
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
