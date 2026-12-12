// HTTP: the web UI (static), a JSON API for layout and stats, and a live stream (server-sent events).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { dayKey, HEAT_CELL_MM } from "./building.js";
import { reanchor } from "../../shared/geometry.js";
import { ingestBatch, unitConfig, BatchError } from "./central.js";
import { insights } from "./insights.js";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".json": "application/json" };
const LIVE_MS = 100;

// ingestKey: when set, units must send "Authorization: Bearer <key>" to upload or fetch their config.
export function createApi({ store, building, recorder, root, log = console, ingestKey = null }) {
  const clients = new Set();
  const live = setInterval(() => {
    if (!clients.size) return;
    const msg = `data: ${JSON.stringify(building.snapshot(Date.now()))}\n\n`;
    for (const res of clients) res.write(msg);
  }, LIVE_MS);

  const layout = () => ({
    rooms: store.rooms(), sensors: store.sensors(), zones: store.zones(),
    settings: { maxHoldMs: building.trackerOpts.maxHoldMs, record: recorder.enabled },
  });
  const changed = () => building.reload(Date.now());

  const unitAuth = (req) => {
    if (ingestKey && req.headers.authorization !== `Bearer ${ingestKey}`) throw new HttpError(401, "missing or wrong ingest key");
  };
  const routes = [
    ["GET", /^\/api\/layout$/, () => layout()],

    // ---- radar units (central database) ----
    ["POST", /^\/api\/ingest$/, (_, b, __, req) => {
      unitAuth(req);
      try { const r = ingestBatch(store, building, b, Date.now()); return r; }
      catch (e) { if (e instanceof BatchError) throw new HttpError(e.status, e.message); throw e; }
    }],
    ["GET", /^\/api\/units\/([\w:.-]+)\/config$/, ([id], _, __, req) => {
      unitAuth(req);
      try { return unitConfig(store, id, building.trackerOpts.maxHoldMs); }
      catch (e) { if (e instanceof BatchError) throw new HttpError(e.status, e.message); throw e; }
    }],
    // Live frames from a unit over Wi-Fi: {"frames":[[ageMs, x, y, speed, ...], ...]}, a few posts a second.
    // Replayed with their original spacing so the live view moves smoothly (a fraction of a second behind).
    ["POST", /^\/api\/units\/([\w:.-]+)\/live$/, ([id], b, __, req) => {
      unitAuth(req);
      if (!building.sensors.has(id)) throw new HttpError(404, "unknown unit");
      const frames = Array.isArray(b?.frames) ? b.frames.slice(-50) : [];
      const ok = frames.filter((f) => Array.isArray(f) && f.length % 3 === 1 && f.length <= 10 && f.every(Number.isFinite));
      const oldest = Math.max(...ok.map((f) => f[0]));
      for (const f of ok) {
        const dets = [];
        for (let i = 1; i < f.length; i += 3) dets.push({ x: f[i], y: f[i + 1], speed: f[i + 2] });
        const delay = Math.min(2000, Math.max(0, oldest - f[0]));   // the oldest frame now, the rest as they were spaced
        setTimeout(() => building.ingest(id, "unit", dets, Date.now(), "wifi"), delay);
      }
      return { ok: true, frames: ok.length };
    }],
    ["GET", /^\/api\/units$/, () => store.unitStatus()],
    ["GET", /^\/api\/insights$/, (_, __, q) => {
      const room = find(store.rooms(), Number(q.get("room")));
      const to = Number(q.get("to")) || Date.now(), from = Number(q.get("from")) || to - 7 * 864e5;
      building.flush();
      return insights(store, room.id, from, to);
    }],

    ["POST", /^\/api\/rooms$/, (_, b) => { const id = store.addRoom(str(b.name, "Room")); changed(); return { id }; }],
    ["PUT", /^\/api\/rooms\/(\d+)$/, ([id], b) => {
      const r = find(store.rooms(), +id);
      store.updateRoom(+id, { name: b.name !== undefined ? str(b.name, r.name) : r.name, polygon: b.polygon !== undefined ? poly(b.polygon, true) : r.polygon });
      changed(); return { ok: true };
    }],
    ["DELETE", /^\/api\/rooms\/(\d+)$/, ([id]) => { find(store.rooms(), +id); store.deleteRoom(+id); changed(); return { ok: true }; }],
    ["POST", /^\/api\/rooms\/(\d+)\/reset-stats$/, ([id]) => { building.resetRoom(+id); return { ok: true }; }],

    ["PUT", /^\/api\/sensors\/([\w:.\-/]+)$/, ([id], b) => {
      const s = find(store.sensors(), decodeURIComponent(id));
      const roomId = b.roomId !== undefined ? (b.roomId === null ? null : find(store.rooms(), +b.roomId).id) : s.roomId;
      const next = { name: b.name !== undefined ? str(b.name, s.name) : s.name, roomId,
        pose: b.pose !== undefined ? pose(b.pose) : s.pose, mirror: b.mirror !== undefined ? !!b.mirror : s.mirror };
      // Correcting where a room's only sensor is (or its mirror setting) re-expresses what it has already
      // recorded — zones, heat, current tracks — in the corrected frame, so they stay where they physically are.
      const alone = s.roomId != null && store.sensors().filter((x) => x.roomId === s.roomId).length === 1;
      const moved = JSON.stringify([s.pose, s.mirror]) !== JSON.stringify([next.pose, next.mirror]);
      building.flush();
      if (alone && moved && roomId === s.roomId && s.pose && next.pose)
        store.reanchorRoom(s.roomId, (p) => reanchor(p, s, next), HEAT_CELL_MM);
      store.updateSensor(s.id, next);
      changed(); return { ok: true };
    }],

    ["POST", /^\/api\/zones$/, (_, b) => {
      const room = find(store.rooms(), +b.roomId);
      const id = store.addZone({ roomId: room.id, name: str(b.name, "Zone"), kind: kind(b.kind), polygon: poly(b.polygon) });
      changed(); return { id };
    }],
    ["PUT", /^\/api\/zones\/(\d+)$/, ([id], b) => {
      const z = find(store.zones(), +id);
      store.updateZone(z.id, { name: b.name !== undefined ? str(b.name, z.name) : z.name, kind: b.kind !== undefined ? kind(b.kind) : z.kind,
        polygon: b.polygon !== undefined ? poly(b.polygon) : z.polygon });
      changed(); return { ok: true };
    }],
    ["DELETE", /^\/api\/zones\/(\d+)$/, ([id]) => { find(store.zones(), +id); store.deleteZone(+id); changed(); return { ok: true }; }],

    ["PUT", /^\/api\/settings$/, (_, b) => {
      if (b.maxHoldMs !== undefined) {
        const ms = Number(b.maxHoldMs);
        if (!(ms >= 0)) throw new HttpError(400, "maxHoldMs must be ≥ 0");
        store.setSetting("maxHoldMs", ms); building.setMaxHold(ms);
      }
      if (b.record !== undefined) { recorder.enabled = !!b.record; store.setSetting("record", recorder.enabled); if (!recorder.enabled) recorder.close(); }
      return { ok: true };
    }],

    ["GET", /^\/api\/stats$/, (_, __, q) => building.stats(q.get("day") || dayKey(Date.now()), q.has("room") ? +q.get("room") : null)],
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (url.pathname === "/api/live") return openStream(req, res);
      if (url.pathname === "/api/visits.csv") return sendCsv(res, url.searchParams);
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (!m || req.method !== method) continue;
        const body = method === "GET" ? {} : await readJson(req);
        return sendJson(res, 200, fn(m.slice(1), body, url.searchParams, req));
      }
      if (req.method === "GET") return sendStatic(res, url.pathname);
      sendJson(res, 404, { error: "not found" });
    } catch (e) {
      if (!(e instanceof HttpError)) log.error(e);
      sendJson(res, e.status || 500, { error: e instanceof HttpError ? e.message : "internal error" });
    }
  });

  function openStream(req, res) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify(building.snapshot(Date.now()))}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
  }

  function sendCsv(res, q) {
    const to = Number(q.get("to")) || Date.now(), from = Number(q.get("from")) || to - 7 * 864e5;
    const rows = [["person", "room", "zone", "start", "end", "minutes"]];
    for (const v of store.visits(from, to))
      rows.push([v.person, v.room ?? "", v.zone ?? "(room)", new Date(v.start).toISOString(), new Date(v.end).toISOString(), ((v.end - v.start) / 60000).toFixed(1)]);
    res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="visits-${dayKey(to)}.csv"` });
    res.end(rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n"));
  }

  function sendStatic(res, pathname) {
    const rel = pathname === "/" ? "web/index.html" : pathname.replace(/^\/+/, "");
    const file = path.resolve(root, rel);
    const allowed = ["web", "shared"].some((d) => file.startsWith(path.join(root, d) + path.sep));
    if (!allowed || !fs.existsSync(file) || !fs.statSync(file).isFile()) return sendJson(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    fs.createReadStream(file).pipe(res);
  }

  return {
    server,
    close() { clearInterval(live); for (const res of clients) res.end(); server.close(); },
  };
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const find = (list, id) => { const x = list.find((v) => v.id === id); if (!x) throw new HttpError(404, "not found"); return x; };
const str = (v, fallback) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 60) : fallback);
const ZONE_KINDS = ["area", "exit", "ignore"];
const kind = (k) => { if (!ZONE_KINDS.includes(k)) throw new HttpError(400, "kind must be area, exit or ignore"); return k; };
const finite = (...v) => v.every(Number.isFinite);
function poly(p, nullable = false) {
  if (p === null && nullable) return null;
  if (!Array.isArray(p) || p.length < 3 || p.length > 64 || !p.every((v) => v && finite(v.x, v.y)))
    throw new HttpError(400, "polygon must be 3–64 {x, y} points");
  return p.map((v) => ({ x: Math.round(v.x), y: Math.round(v.y) }));
}
function pose(p) {
  if (p === null) return null;
  if (!p || !finite(p.x, p.y, p.phi)) throw new HttpError(400, "pose must be {x, y, phi}");
  return { x: Math.round(p.x), y: Math.round(p.y), phi: p.phi };
}
async function readJson(req) {
  let s = "";
  for await (const chunk of req) { s += chunk; if (s.length > 1e6) throw new HttpError(413, "body too large"); }
  if (!s) return {};
  try { return JSON.parse(s); } catch { throw new HttpError(400, "invalid JSON"); }
}
function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}
