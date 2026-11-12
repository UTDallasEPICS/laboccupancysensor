# Presence

Track where people are in a room, and how long they stay, using a **$3 Ai-Thinker RD-03D mmWave radar** on an
**ESP32**. A small Node service (the *hub*) reads every sensor, tracks people per room, stores the results in
one SQLite database and serves a live floor-plan UI.

Built as an EPICS project for **lab.ms**, the Richardson makerspace. The end goal is a sensor unit in each room
of the space, all reporting to one central hub — see [docs/ROADMAP.md](docs/ROADMAP.md) for what's left.

![Live view: one sensor (triangle) tracking two people](screenshots/rd03d-ui.png)

```
 ESP32 + RD-03D ──USB serial (works today)──┐
 ESP32 + RD-03D ──Wi-Fi / UDP (hub ready; ──┼──▶ hub (Node 22+) ──▶ data/presence.db (SQLite)
                   firmware not yet)        │        │
 recording file ──replay────────────────────┘        └──▶ web UI  http://127.0.0.1:8765
```

## What it does

- **Live positions** of up to 3 people per sensor, drawn on a floor plan of the room (mm accuracy on paper,
  realistically ±15 cm in range and a few degrees in angle).
- **Tracking on top of the radar**: the RD-03D only reports *moving* targets, so the tracker keeps a person
  who sits down, rejects reflections and furniture, and decides when someone has left.
- **Rooms and zones**: draw the room (or walk its corners and let the radar measure it), then draw zones
  — a workbench, a door — and get time spent in each.
- **History**: visits, occupied time per room/zone per day and a heatmap, in SQLite; CSV export.
- **Record and replay** raw radar data so the tracker can be tuned without anyone in the room.

Everything is anonymous: the radar can't tell who anyone is, only that a blob of motion is the same blob it saw
a moment ago.

## Quick start

You need: an ESP32 dev board, an RD-03D, 4 jumper wires, a Mac/Linux machine with Node ≥ 22.13 and
[uv](https://docs.astral.sh/uv/) (for ESPHome).

1. **Wire it** — RD-03D `5V→5V(VIN)`, `GND→GND`, `TX→GPIO16`, `RX→GPIO17`. Details: [docs/HARDWARE.md](docs/HARDWARE.md).
2. **Flash the firmware**
   ```sh
   cd esphome
   cp secrets.example.yaml secrets.yaml      # fill in Wi-Fi etc.
   uvx esphome@2026.9.1 run rd03d.yaml --device /dev/cu.usbserial-XXXX
   ```
   Details and troubleshooting: [docs/FIRMWARE.md](docs/FIRMWARE.md).
3. **Run the hub** (leave the board plugged in over USB)
   ```sh
   cd hub
   npm install
   npm start                                 # → http://127.0.0.1:8765
   ```
4. **Set up the room** in the UI — place the sensor, draw walls and zones: [docs/ROOM-SETUP.md](docs/ROOM-SETUP.md).

### No hardware? Try it on a recording

```sh
cd hub && npm install
npm run replay -- ../samples/rd03d-2026-11-03.jsonl --empty
```

replays 22 minutes of real data from the makerspace through the full pipeline and prints what the hub concluded.

## Documentation

| | |
|---|---|
| [docs/HARDWARE.md](docs/HARDWARE.md) | Parts list, wiring, mounting, RD-03D facts and quirks |
| [docs/FIRMWARE.md](docs/FIRMWARE.md) | ESPHome build/flash, what the firmware does, the on-board frame log |
| [docs/ROOM-SETUP.md](docs/ROOM-SETUP.md) | Using the UI: rooms, sensor placement, walk-the-corners, zones, settings |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How data flows, the wire protocol, the tracker, the database, the HTTP API |
| [docs/ROADMAP.md](docs/ROADMAP.md) | From one sensor on a laptop to every room of the makerspace |

## Repository layout

```
esphome/        ESP32 firmware (ESPHome). rd03d.yaml is the one you want.
  components/   rawlog: custom component that logs raw frames to flash
hub/            the Node service: src/ (ingest, tracking, storage, HTTP), test/, scripts/ (macOS autostart)
shared/         tracker, geometry, units — used by both the hub and the browser UI
web/            the browser UI (plain JS, no build step)
samples/        a real recording to replay
tools/sigrok/   Python decoders for sniffing the radar's UART with a logic analyzer (early bring-up)
legacy/         the first single-file viewer (Web Serial, no hub)
docs/           everything above
```

Also in the tree but not part of the RD-03D path: `esphome/c1001*.yaml` and `hub/tools/c1001/` are an
evaluation of the DFRobot C1001 (SEN0623) radar, which was parked because it only reports one target.

## Tests

```sh
cd hub && npm test        # 60 tests: tracker behaviour, geometry, pipeline, HTTP API, raw log decoding
```

## Known limits

- **The RD-03D only sees movement.** Someone who stays perfectly still is inferred by the tracker, not measured.
- **Angle accuracy is coarse** (two receive antennas): at 4 m, a few degrees is tens of cm sideways. Keep zones
  at least a metre across.
- **3 targets per sensor**, max ~8 m, ±60° field of view.
- **No login** on the UI/API yet — keep the hub on `127.0.0.1` or a trusted network.
- A hub restart forgets people who are sitting still until they move again.
