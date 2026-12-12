// Public address for units on networks that block device-to-device traffic (UTD CometNet): a Cloudflare quick
// tunnel to the hub's unit-only gateway (127.0.0.1:8770: upload + layout fetch, ingest key required).
//   npm run tunnel        (needs `brew install cloudflared`; the hub must run with PRESENCE_INGEST_KEY)
// Writes the address to data/public-url; the hub hands it to any unit plugged in over USB ("PHUB" line), and the
// unit keeps it after it is unplugged. The address changes each time this restarts: plug the unit in once after.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const file = process.env.PRESENCE_PUBLIC_URL_FILE ?? path.join(root, "data/public-url");
const port = Number(process.env.PRESENCE_GATEWAY_PORT ?? 8770);
const bin = ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"].find((p) => fs.existsSync(p)) ?? "cloudflared";

// A quick tunnel dies for good after a laptop sleep or a long idle ("Tunnel not found"): start a fresh one, whose
// new address the hub hands to any unit on USB.
let cf = null, stopping = false;
function start() {
  let found = false, lost = 0;
  cf = spawn(bin, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  const scan = (chunk) => {
    const text = String(chunk);
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !found) {
      found = true;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, m[0] + "\n");
      console.log(`${new Date().toISOString()} tunnel: ${m[0]} -> 127.0.0.1:${port} (saved to ${file})`);
    }
    if (/Tunnel not found/.test(text) && ++lost >= 2) {
      console.log(`${new Date().toISOString()} tunnel: expired, starting a new one (plug units into USB to hand them the new address)`);
      cf.kill("SIGTERM");
    }
    if (/ERR|error/i.test(text)) process.stderr.write(chunk);
  };
  cf.stdout.on("data", scan);
  cf.stderr.on("data", scan);
  cf.on("exit", (code) => {
    try { fs.unlinkSync(file); } catch {}
    if (stopping) { console.log(`tunnel: stopped`); process.exit(0); }
    console.log(`${new Date().toISOString()} tunnel: cloudflared exited (${code}); restarting`);
    setTimeout(start, 3000);
  });
}
start();
const stop = () => { stopping = true; cf?.kill("SIGTERM"); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
