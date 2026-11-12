// C1001 panel: drives a C1001 through an ESP32 running esphome/c1001_bridge.yaml and serves a page
// to watch and configure it at http://127.0.0.1:8766. Stop the hub first — both want the USB port.
//   npm run c1001                     (C1001_PORT=/dev/cu.xxx to pick a port, C1001_PANEL_PORT for http)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SerialPort } from "serialport";
import { frame, FrameParser, decode, hex, POLL } from "./protocol.js";

const HTTP_PORT = Number(process.env.C1001_PANEL_PORT || 8766);
const BRIDGE_VENDORS = new Set(["10c4", "1a86", "0403"]);   // CP210x, CH34x, FTDI
const POLL_MS = 200;
const RESTART_MS = 10000;   // the sensor restarts after a mode change or reset
const page = path.join(path.dirname(fileURLToPath(import.meta.url)), "panel.html");

const clients = new Set();
const state = { port: null, open: false, polling: true, mode: "unknown", busyUntil: 0, busy: "", dropped: 0, lastRx: 0 };
let port = null, pollIndex = 0;
const parser = new FrameParser(onFrame);

function send(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(line);
}
const status = () => send({ type: "status", ...state, dropped: parser.dropped, now: Date.now() });

function onFrame(f) {
  state.lastRx = Date.now();
  const d = decode(f);
  if (d?.field === "mode") state.mode = d.value;
  send({ type: "rx", t: state.lastRx, con: hex(f.con), cmd: hex(f.cmd), data: f.data.map(hex).join(""), ...d });
}

function write(con, cmd, data) {
  if (!state.open) throw new Error("sensor port not open");
  port.write(frame(con, cmd, data));
  send({ type: "tx", t: Date.now(), con: hex(con), cmd: hex(cmd), data: (data ?? [0x0f]).map(hex).join("") });
}

// Commands that make the sensor restart: send, then stay quiet while it comes back. Overlapping
// restarts (e.g. clicking the mode button repeatedly) left the sensor silent, so only one at a time.
let pending = null;
function busy(label, ms = RESTART_MS) { state.busyUntil = Date.now() + ms; state.busy = label; status(); }
function later(ms, fn) {
  clearTimeout(pending);
  pending = setTimeout(() => { pending = null; try { fn(); } catch (e) { console.warn(e.message); } }, ms);
}
function idle() { if (pending || Date.now() < state.busyUntil) throw new Error("sensor is restarting — wait for it to finish"); }
function resetSensor(label = "resetting") { write(0x01, 0x02); busy(label); }

const ACTIONS = {
  // DFRobot: "must perform sensorRet after setting data, otherwise the sensor may not be usable".
  mode({ mode }) {
    const m = { fall: 1, sleep: 2 }[mode];
    if (!m) throw new Error("mode must be sleep or fall");
    idle();
    write(0x02, 0x08, [m]); busy(`switching to ${mode}`);
    state.mode = "unknown";
    later(RESTART_MS, () => resetSensor("resetting"));
  },
  reset() { idle(); resetSensor(); },
  monitoring({ which, on }) {
    const con = { breath: 0x81, heart: 0x85 }[which];
    if (!con) throw new Error("which must be breath or heart");
    write(con, 0x00, [on ? 1 : 0]);
  },
  height({ cm }) {
    cm = Math.round(Number(cm));
    if (!(cm >= 200 && cm <= 300)) throw new Error("height must be 200–300 cm (MicRadar's supported range)");
    idle();
    write(0x06, 0x02, [cm >> 8, cm & 0xff]);
    later(500, () => resetSensor("resetting to apply height"));
  },
  raw({ con, cmd, data }) {
    const b = (s) => { const v = parseInt(s, 16); if (!(v >= 0 && v <= 255)) throw new Error(`bad byte "${s}"`); return v; };
    const bytes = String(data ?? "0f").replace(/[^0-9a-f]/gi, "").match(/../g) ?? [];
    write(b(con), b(cmd), bytes.map(b));
  },
  poll({ on }) { state.polling = !!on; status(); },
};

function poll() {
  if (!state.open || !state.polling || Date.now() < state.busyUntil) return;
  if (state.busy) { state.busy = ""; status(); }
  const list = POLL[state.mode] ?? POLL.unknown;
  const [con, cmd] = list[pollIndex++ % list.length];
  try { write(con, cmd); } catch {}
}

async function connect() {
  if (port) return;
  let path = process.env.C1001_PORT;
  if (!path) {
    const ports = await SerialPort.list().catch(() => []);
    path = ports.find((p) => BRIDGE_VENDORS.has((p.vendorId || "").toLowerCase()))?.path?.replace(/^\/dev\/tty\./, "/dev/cu.");
  }
  if (!path) { state.port = null; status(); return; }
  port = new SerialPort({ path, baudRate: 115200, autoOpen: false });
  port.open((err) => {
    if (err) {
      console.warn(`${path}: ${err.message}${/busy|lock/i.test(err.message) ? " — is the hub running? stop it first" : ""}`);
      port = null; state.port = `${path} (${err.message})`; status(); return;
    }
    port.set({ dtr: false, rts: false }, () => {});   // release the ESP32's auto-reset lines
    Object.assign(state, { port: path, open: true, mode: "unknown" });
    console.log(`sensor: opened ${path}`);
    status();
    port.on("data", (chunk) => parser.push(chunk));
    port.on("close", () => { console.log(`sensor: closed ${path}`); port = null; state.open = false; status(); });
    port.on("error", (e) => console.warn(`${path}: ${e.message}`));
  });
}

const server = http.createServer((req, res) => {
  if (req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return status();
  }
  if (req.method === "POST" && req.url === "/action") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const a = JSON.parse(body || "{}");
        if (!ACTIONS[a.action]) throw new Error(`unknown action ${a.action}`);
        ACTIONS[a.action](a);
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return fs.createReadStream(page).pipe(res);
  }
  res.writeHead(404).end();
});

server.listen(HTTP_PORT, "127.0.0.1", () => console.log(`C1001 panel: http://127.0.0.1:${HTTP_PORT}`));
setInterval(poll, POLL_MS);
setInterval(() => { connect(); status(); }, 3000);
connect();
