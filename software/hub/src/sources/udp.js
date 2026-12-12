// Network sensors. Each datagram carries one or more newline-separated lines in the same protocol as
// the serial stream (RDID / RD03R). The sender's address:port is the source; its RDID names the sensor.
import dgram from "node:dgram";

export class UdpSource {
  constructor({ router, log = console, port = 5170, host = "0.0.0.0" }) {
    Object.assign(this, { router, log, port, host });
    this.sock = null;
  }

  start() {
    this.sock = dgram.createSocket("udp4");
    this.sock.on("message", (buf, rinfo) => {
      const key = `udp:${rinfo.address}:${rinfo.port}`, now = Date.now();
      for (const line of buf.toString("utf8").split("\n")) if (line.trim()) this.router.line(key, line, now);
    });
    this.sock.on("error", (e) => this.log.warn("udp:", e.message));
    this.sock.bind(this.port, this.host, () => this.log.info(`udp: listening on ${this.host}:${this.port}`));
  }

  stop() { this.sock?.close(); }
}
