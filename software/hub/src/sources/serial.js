// USB serial sensors. Watches for ESP32 USB-serial bridges, opens each one, and reconnects when a
// board is unplugged and plugged back in. Several boards on a USB hub are just several sources.
import { SerialPort } from "serialport";
import { ReadlineParser } from "@serialport/parser-readline";

// Silicon Labs CP210x, WCH CH34x, FTDI — the bridges on common ESP32 dev boards.
const BRIDGE_VENDORS = new Set(["10c4", "1a86", "0403"]);
const SCAN_MS = 3000;

export class SerialSource {
  constructor({ router, log = console, baudRate = 115200, paths = null }) {
    Object.assign(this, { router, log, baudRate, paths });
    this.open = new Map();   // path -> port
    this.timer = null;
  }

  start() { this.#scan(); this.timer = setInterval(() => this.#scan(), SCAN_MS); }

  stop() {
    clearInterval(this.timer);
    for (const port of this.open.values()) port.close(() => {});
    this.open.clear();
  }

  status() { return [...this.open.keys()]; }

  async #scan() {
    let ports;
    try { ports = await SerialPort.list(); } catch (e) { this.log.warn("serial: list failed:", e.message); return; }
    // macOS lists /dev/tty.*; open the matching /dev/cu.* (tty.* blocks waiting for a modem carrier).
    const wanted = ports
      .filter((p) => this.paths ? this.paths.includes(p.path) : BRIDGE_VENDORS.has((p.vendorId || "").toLowerCase()))
      .map((p) => p.path.replace(/^\/dev\/tty\./, "/dev/cu."));
    for (const path of wanted) if (!this.open.has(path)) this.#open(path);
  }

  #open(path) {
    const port = new SerialPort({ path, baudRate: this.baudRate, autoOpen: false });
    this.open.set(path, port);
    port.open((err) => {
      if (err) { this.log.warn(`serial: ${path}: ${err.message}`); this.open.delete(path); return; }
      // DTR/RTS drive the dev board's auto-reset circuit; release both so the ESP32 runs.
      port.set({ dtr: false, rts: false }, () => {});
      this.log.info(`serial: opened ${path}`);
      const key = `serial:${path}`;
      const reply = (text) => port.write(text);
      port.pipe(new ReadlineParser({ delimiter: "\n" })).on("data", (line) => this.router.line(key, line, Date.now(), reply));
      port.on("close", () => { this.log.info(`serial: closed ${path}`); this.open.delete(path); this.router.drop(key); });
      port.on("error", (e) => this.log.warn(`serial: ${path}: ${e.message}`));
    });
  }
}
