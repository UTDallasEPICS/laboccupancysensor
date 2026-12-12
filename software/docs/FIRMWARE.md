# Firmware

The ESP32 runs [ESPHome](https://esphome.io). The config is `esphome/rd03d.yaml`; it pulls in two custom
components from `esphome/components/`: `presence` (tracking on the board, uploads, the offline queue) and
`rawlog` (a raw frame log in flash).

## What the firmware does

1. Reads the RD-03D over UART2 at 256000 baud and puts it in multi-target mode. On the team's PCB (rev 1) the
   radar's TX is on GPIO19 and its RX on GPIO18 (see [HARDWARE.md](HARDWARE.md)); on a bare dev board wire it
   the same way, or change `rx_pin`/`tx_pin` under `uart:` in `rd03d.yaml`.
2. **Raw tap:** for every 30-byte radar frame, prints one line on the USB console:
   ```
   RD03R,x1,y1,s1,x2,y2,s2,x3,y3,s3      mm, mm, mm/s; empty slot = nan
   ```
   This bypasses the stock ESPHome driver's filtering so stationary targets aren't thrown away.
3. Every 2 s prints `RDID,<mac>,rd03d` so the hub knows *which* board it's hearing, whatever port it's on.
4. Joins Wi-Fi: CometNet first (NetID sign-in), then `wifi_ssid`. If neither works it opens a hotspot
   **`RD03D-Setup`** with a captive portal to pick another network.
5. **Tracks people on the board** (`presence` component): the same tracker as the hub, run in C++. Every
   minute it packages what it concluded (visits, time per room and zone, a heatmap) into a *batch*.
6. **Uploads batches** to the hub's `POST /api/ingest` over Wi-Fi, and also prints them on USB (`PBATCH` lines).
   A batch stays queued in flash (256 KB, about 250 busy hours, survives power cuts) until the hub confirms it.
   The hub counts each batch exactly once, so retries are harmless.
7. **Live stream:** about 4 times a second it posts its latest radar frames to the hub, so the live floor plan
   moves while the board runs on battery. These are for display only; the batches are the record.
8. Fetches its room layout (where it is, walls, zones) from the hub and keeps it in NVS. Over USB the hub also
   pushes the layout (`PCONFIG` line) and its public address (`PHUB` line, see below).
9. Serves a small status page at `http://rd03d.local/` (ESPHome web server).
10. **Raw frame log:** writes every frame to a ring buffer in flash (`rawlog` component), so you can download
    what the radar saw and replay it later — see below.

Over USB the hub needs only (2) and (3); it does the tracking itself. On Wi-Fi the unit does it.

## Build and flash

Prerequisites: [uv](https://docs.astral.sh/uv/) (`brew install uv` or the installer on their site). `uvx`
fetches the pinned ESPHome version on first run — no global install needed.

```sh
cd esphome
cp secrets.example.yaml secrets.yaml    # then edit it
# find the board's port:  ls /dev/cu.usbserial* /dev/cu.SLAB* /dev/cu.wchusbserial*   (Linux: /dev/ttyUSB*)
uvx esphome@2026.9.1 run rd03d.yaml --device /dev/cu.usbserial-0001
```

`run` = compile + upload + follow the logs. The first build takes a few minutes (it downloads the ESP-IDF
toolchain); rebuilds take about a minute. Press Ctrl-C to stop following logs.

`secrets.yaml` keys:

| key | |
|---|---|
| `wifi_ssid`, `wifi_password` | the network the board should join |
| `ap_password` | password for the fallback `RD03D-Setup` hotspot (8+ chars) |
| `cometnet_identity`, `cometnet_password` | a UTD NetID for CometNet; leave the placeholders off campus |
| `api_key` | ESPHome native-API key; generate with `openssl rand -base64 32` |
| `presence_key` | upload key; any long random string. The hub must run with the same `PRESENCE_INGEST_KEY` |

Every key has to be present (ESPHome refuses to build otherwise), so keep the placeholders for what you don't use.
**Flashing is USB-only.** The partition table (`partitions_rawlog.csv`) gives all spare flash to the raw log
and has a single app slot, so there's no over-the-air update.

Things that bite:

- **Only one program can hold the serial port.** Stop the hub (`Ctrl-C`) before flashing, or the upload fails
  with "port busy".
- If the upload can't connect, hold the board's **BOOT** button while it says "Connecting…".
- `Invalid key format, please check it's using base64` means `api_key` in `secrets.yaml` is still the
  placeholder: generate one with `openssl rand -base64 32`.
- If the project folder is in iCloud/Dropbox/OneDrive, the build directory can get evicted mid-build. Point
  ESPHome's build dir elsewhere: `ESPHOME_DATA_DIR=~/.cache/esphome-presence uvx esphome@2026.9.1 run …`
- Use a data-capable USB cable. Charge-only cables power the board but no port appears.

## Uploading over Wi-Fi

Set where the board sends its data in `rd03d.yaml`, under `presence:`:

```yaml
presence:
  upload_url: http://192.168.1.20:8765/api/ingest   # the hub computer's address on that network
  api_key: !secret presence_key
```

and start the hub so other devices can reach it, with the same key:

```sh
cd hub
PRESENCE_HOST=0.0.0.0 PRESENCE_INGEST_KEY=<presence_key> npm start
```

Then flash, unplug and power the board from its battery. In the web UI, the module shows **Connected over
Wi-Fi** and its *Devices* card fills in (signal, queue, last report). The first time, assign the module to a
room on the *Devices* page; until then the hub answers 409 and the board keeps its batches queued.

### On UTD CometNet

CometNet signs devices in with a NetID and doesn't let them reach each other, so the board can't reach a
laptop's address directly. Instead the laptop opens a public tunnel to a small gateway inside the hub that only
accepts uploads (not the UI or settings), and only with the key:

```sh
brew install cloudflared                      # once
cd hub
PRESENCE_INGEST_KEY=<presence_key> npm start  # terminal 1 (the hub can stay on 127.0.0.1)
npm run tunnel                                # terminal 2: prints https://<random>.trycloudflare.com
```

Plug the board into the laptop over USB for about a minute. The hub sends it the tunnel's address (`PHUB`), the
board saves it and uses it from then on, also after you unplug it. A quick tunnel's address changes whenever it
restarts (the script restarts it on its own if Cloudflare drops it, e.g. after the laptop sleeps); plug the
board in again after that. The laptop has to stay awake for uploads to arrive; missed batches wait on the board.

For a permanent install, run the hub on a computer on a network that lets devices talk (TheLab.ms's own Wi-Fi)
and use a plain `upload_url`; no tunnel needed.

### Is it uploading?

Every 30 s the board logs a line like this (view it with `esphome logs`, below):

```
PNET ip=10.159.40.12 rssi=-70 clock=set upload=200 hub=https://….trycloudflare.com/api/ingest
```

| you see | meaning |
|---|---|
| `PNET not connected` | not on Wi-Fi: check `secrets.yaml`, or join `RD03D-Setup` to pick a network |
| `clock=NOT SET` | no internet time yet; batches wait until the clock is set |
| `upload=0` | nothing sent yet (the first batch goes out about a minute after boot) |
| `upload=200` | working |
| `upload=401` | the key differs from the hub's `PRESENCE_INGEST_KEY` |
| `upload=409` | the module isn't in a room yet: assign it on the *Devices* page |
| `upload=502`/`530` | the tunnel is up but the hub isn't running, or the tunnel address is stale |
| `upload=-1 err=…` | couldn't connect at all: wrong address, hub not reachable from that network, or DNS; `err` says which |

## Check it works

```sh
uvx esphome@2026.9.1 logs rd03d.yaml --device /dev/cu.usbserial-0001
```

Walk in front of the radar. You should see ~10 lines a second like:

![RD03R lines on the serial console](../screenshots/rd03d-serial.png)

and an `RDID,…` line every 2 s. No `RD03R` lines at all usually means TX/RX are swapped or the radar has no 5 V.

## The on-board raw log

With Wi-Fi up, `http://<board>/rawlog` shows the log status and `http://<board>/rawlog.bin` downloads it.
Convert and replay it through the hub:

```sh
cd hub
npm run rawlog -- http://192.168.1.50         # downloads, keeps the .bin, writes recordings/rawlog-….jsonl
npm run replay -- ../recordings/rawlog-….jsonl
```

The board logs milliseconds-since-boot plus a clock anchor whenever SNTP syncs; the decoder converts
everything to wall-clock time from those anchors. **A boot that never reached the internet has no anchor, and
its frames are dropped** (the CLI reports how many) — so the unit needs Wi-Fi with internet at least once per
power-up. Format details are at the top of `components/rawlog/rawlog.h`.

## Other configs in `esphome/`

| file | purpose |
|---|---|
| `rd03d.yaml` | **the firmware** |
| `rd03d_diag.yaml` | listen-only: dumps raw bytes on two pins to find the radar's TX pin |
| `rd03d_probe.yaml` | sends read-only config queries to the radar and logs the replies |
| `rd03d_txprobe.yaml`, `rd03d_pinscan.yaml`, `rd03d_pullscan.yaml` | PCB bring-up: found which pins the radar landed on (rev 1's mirrored header) |
| `rd03d_sdborrow.yaml` | PCB bring-up: tried to reach the microSD card on rev 1 (it can't be used) |
| `rd03d_wifiscan.yaml` | lists the Wi-Fi networks the board can see, with signal strength |
| `c1001*.yaml` | DFRobot C1001 evaluation (not used) |
