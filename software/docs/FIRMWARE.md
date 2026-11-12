# Firmware

The ESP32 runs [ESPHome](https://esphome.io). The config is `esphome/rd03d.yaml`; `esphome/components/rawlog/`
is a small custom component it pulls in.

## What the firmware does

1. Reads the RD-03D over UART2 (GPIO16/17, 256000 baud) and puts it in multi-target mode.
2. **Raw tap:** for every 30-byte radar frame, prints one line on the USB console:
   ```
   RD03R,x1,y1,s1,x2,y2,s2,x3,y3,s3      mm, mm, mm/s; empty slot = nan
   ```
   This bypasses the stock ESPHome driver's filtering so stationary targets aren't thrown away.
3. Every 2 s prints `RDID,<mac>,rd03d` so the hub knows *which* board it's hearing, whatever port it's on.
4. Joins Wi-Fi (for the clock and the web page). If it can't, it opens a hotspot **`RD03D-Setup`** with a
   captive portal to pick another network.
5. Serves a small status page at `http://rd03d.local/` (ESPHome web server) with the stock driver's sensors.
6. **Raw frame log:** writes every frame to a 2.75 MB ring buffer in flash (`rawlog` component), so a unit
   can sit in a room unattended and you download the data later — see below.

The hub only needs (2) and (3). Everything else is for convenience and diagnostics.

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
| `api_key` | ESPHome native-API key; generate with `openssl rand -base64 32` |

**Flashing is USB-only.** The partition table (`partitions_rawlog.csv`) gives all spare flash to the raw log
and has a single app slot, so there's no over-the-air update.

Things that bite:

- **Only one program can hold the serial port.** Stop the hub (`Ctrl-C`) before flashing, or the upload fails
  with "port busy".
- If the upload can't connect, hold the board's **BOOT** button while it says "Connecting…".
- If the project folder is in iCloud/Dropbox/OneDrive, the build directory can get evicted mid-build. Point
  ESPHome's build dir elsewhere: `ESPHOME_DATA_DIR=~/.cache/esphome-presence uvx esphome@2026.9.1 run …`
- Use a data-capable USB cable. Charge-only cables power the board but no port appears.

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
| `rd03d_diag.yaml` | listen-only: dumps raw bytes on GPIO16 and GPIO17 to find the radar's TX pin |
| `rd03d_probe.yaml` | sends read-only config queries to the radar and logs the replies |
| `c1001*.yaml` | DFRobot C1001 evaluation (not used) |
