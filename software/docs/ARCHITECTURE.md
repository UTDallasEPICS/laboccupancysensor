# Architecture

```
 ┌───────────── sensor unit ─────────────┐        ┌──────────────────────── hub (Node) ───────────────────────────┐
 │ RD-03D ──UART 256k──▶ ESP32 (ESPHome) │        │                                                               │
 │   30-byte frames, ~10/s               │  text  │ sources/serial.js ┐                                           │
 │                      prints lines:    ├───────▶│ sources/udp.js    ├─▶ router.js ─▶ building.js ─▶ db.js ─▶ SQLite
 │   RDID,<mac>,rd03d     (every 2 s)    │  lines │ replay.js         ┘   (which       (per-room      (batched     data/
 │   RD03R,x,y,s,x,y,s,x,y,s  (~10/s)    │        │                        sensor?)    tracker +      every 5 s)   presence.db
 └───────────────────────────────────────┘        │                                    accounting)                 │
                                                  │                                        │                       │
                                                  │                  api.js ◀── snapshot ──┘  ◀── layout/stats ────┘
                                                  │                    │  JSON API, SSE live stream, static UI     │
                                                  └────────────────────┼───────────────────────────────────────────┘
                                                                       ▼
                                                              browser: web/ + shared/
```

**Two ways to run a sensor.** A plain sensor just decodes the radar's frames into text lines and the hub does
all the interpretation (which detections are the same person, who is sitting still, who left, how long anyone
stayed). A **radar unit** runs that same tracker on the ESP32 and uploads only its conclusions; see
[Radar units and the central database](#radar-units-and-the-central-database). `rd03d.yaml` does both: frame
lines for the live view, and batches.

## Wire protocol (sensor → hub)

One message per line, ASCII. Anything before the keyword is ignored, so ESPHome's log prefix
(`[I][raw:106]: `) and colour codes don't matter.

```
RDID,<id>,<kind>                      who is talking. id = the ESP32's MAC (12 hex digits), kind = rd03d
RD03R,x1,y1,s1,x2,y2,s2,x3,y3,s3      one radar frame. Sensor frame: mm, +y out of the antenna, +x to its side;
                                      s = radial speed mm/s (0 = no motion). Empty slot = nan,nan,nan
```

The same lines work over any transport:

- **USB serial** (`hub/src/sources/serial.js`): the hub scans for ESP32 USB bridges (CP210x, CH34x, FTDI) every
  3 s, opens them at 115200 baud and reconnects after unplugging. Several boards on a USB hub just work.
- **UDP** (`hub/src/sources/udp.js`): datagrams to port 5170, one or more newline-separated lines each. The hub
  listens on this, but `rd03d.yaml` doesn't use it: over Wi-Fi a unit uploads batches and posts live frames
  over HTTP instead (next sections).
- **Replay** (`hub/src/replay.js`): `recordings/*.jsonl`, one `{"t": epoch_ms, "s": sensor_id, "l": line}` per row.

`router.js` keys everything by the `RDID`, not by the port/address it arrived on, so a board keeps its identity
(and its place in a room) across ports, reboots and networks. A source that never announces itself gets an id
derived from its port after 5 s.

## Coordinate frames

- **Sensor frame:** what the radar reports. Origin at the module, +y straight out.
- **Room frame:** each room has its own top-down floor plan in mm, +y up the screen. Walls and zones are
  polygons in this frame.
- **Pose:** each sensor has `{x, y, phi}` in its room — where it is and which way it faces — plus a `mirror`
  flag. `shared/geometry.js` converts sensor → room. Detections from all sensors in a room land in the same frame,
  so one person seen by two sensors is one person.

## The tracker (`shared/tracker.js`)

Pure logic (no I/O, no clock), shared by the hub and the browser, and covered by most of the tests. Every
~100 ms the hub hands each room's tracker the fresh detections from all of that room's sensors.

The RD-03D's main weakness drives the design: **it only reports motion**. So the tracker:

- **creates** a person only from a run of consistent *moving* detections (≈0.4 s), or from several seconds of
  "live" still reports. Reflections tend to flicker and appear right next to a real walker, so new tracks near
  a walker need more evidence.
- **learns static clutter:** a spot whose coordinates repeat *exactly* for 45 s is furniture or the radar
  echoing itself; a real seated person's coordinates wobble.
- **holds** a person who was seen to stop moving, in place, after the radar stops reporting them — up to
  *Forget still person after* (default 30 min).
- **drops** a person who vanished mid-walk after 4 s, or who was lost inside an exit zone / outside the walls
  after 2.5 s.
- **merges** two tracks that sit within 45 cm of each other (one person seen twice, or by two sensors).

All the thresholds are in `TRACKER_DEFAULTS` with a comment each. Tune them by recording real sessions
(*Record raw data*) and replaying: `npm run replay -- ../recordings/<day>.jsonl`.

### The C++ port

`esphome/components/presence/` is a line-for-line C++ port of the tracker and of the single-sensor room
logic in `building.js` (visits, room/zone time, exits, blind handling), so the ESP32 can track on its own.
It has no ESPHome dependency and also builds on a desktop.

**The two must stay identical.** `hub/tools/parity/` compiles the C++ with the system compiler, replays
recordings through both versions against several room layouts (`layouts.js`), and requires the same visits
to the millisecond and the same occupied time. `npm test` runs it on the sample recording plus generated
edge cases (`synthetic.js`); `npm run parity` adds everything in `recordings/`. Change one version, change
the other, and the test tells you when they agree again.

## Building model (`hub/src/building.js`)

Building → rooms → sensors and zones. On top of the trackers it does the accounting:

- A **visit** is (person, room, zone or NULL for the room itself, start, end). Zone visits under 3 s are dropped
  as walk-throughs.
- **Room time** and **zone time** per local day: `occupied_ms` (time with ≥ 1 person) and `person_ms` (summed
  over people — two people for an hour = 2 h).
- **Heat:** ms spent per 200 mm cell per room per day.
- **Time only counts while a room's sensors are reporting.** If no frame arrives for 2 s the room is "blind"
  and nothing accrues; after 60 s blind, everyone's visit is closed at the last moment they were seen. A pulled
  cable or a sleeping laptop doesn't invent hours of occupancy.
- `person` keys are anonymous: `<hub session>-<room>-<track>`. They're unique, but the same human walking into
  another room, or seen after a hub restart, gets a new key.

Results are buffered in memory and written in one transaction every 5 s.

## Radar units and the central database

The end state is many radar units (RD-03D + ESP32 on the team's PCB, on battery) feeding one database. Sending
every frame to a central computer to track there would make the record depend on an unbroken Wi-Fi stream, so a
unit **tracks on board**: `esphome/components/presence` runs the
same tracker and room accounting as the hub (the C++ port, checked against the JS by the parity harness), and
uploads only what it concluded.

```
 unit: frames ─▶ Room (tracker + visits/time/heat) ─▶ Batcher ─▶ queue (SD/flash/RAM) ─▶ POST /api/ingest ─┐
            ▲                                                         └─▶ "PBATCH {json}" on USB ───────┤
            └── layout: GET /api/units/<mac>/config (or "PCONFIG {json}" pushed over USB) ◀────────────┤
                                                                                                        ▼
                                                     hub/central server: central.js ─▶ same tables as the hub's own tracking
```

A **batch** (`presence::Batcher`, applied by `hub/src/central.js`) is additive, so the server only sums:

```
{ "v":1, "unit":"<mac>", "boot":12, "seq":40, "sent":<ms>, "layout":"<version>", "health":{fps, maxTargets, queued, sd, rssi, ...},
  "visits":  [{"zone":0|id, "person":3, "start":ms, "end":ms}],
  "minutes": [{"t":ms, "occupiedMs":..., "personMs":..., "peak":2, "zones":{"<id>":[occupiedMs, personMs]}}],
  "heat":    [{"t":hour ms, "cx":..., "cy":..., "ms":...}] }
```

- **Exactly once:** `(unit, boot, seq)` is recorded with the batch in one transaction; a retry is acknowledged
  and skipped. `boot` is a counter in the unit's NVS, so `seq` restarting at 0 after a reboot is a new key.
- **Time:** the unit tracks on its uptime clock and converts to Unix ms when it packages a batch (SNTP). Until
  the clock is set it holds its data; a unit with no upload URL sends USB batches marked `"clock":"uptime"` and
  the hub places them by its own receive time.
- **Layout:** pose, mirror, walls and zones live in the central database, as for hub-tracked sensors. The unit
  fetches them (cached in NVS) and stamps each batch with the version it used; over USB the hub pushes them when
  a batch shows an old version.
- **Offline:** batches wait on the SD card if it mounts, else in the 256 KB `pqueue` flash partition
  (`flash_ring.*`: an append-only ring that survives reboots and power cuts, about 250 busy hours), else in RAM.
  `hub/test/flashring.test.js` runs it against a simulated flash chip that loses power mid-write.
- **People** are stored as `<unit>-<boot>-<track id>`. A room with a unit in it is *unit-managed*: the hub
  still tracks its USB/UDP frames for the live view, but records nothing itself; the uploads are the record.
- **Live view over Wi-Fi:** separately from batches, the unit posts its newest frames about every 250 ms to
  `POST /api/units/<id>/live` (`{"frames":[[ageMs,x,y,speed,...],...]}`, one keep-alive connection). The hub
  replays them, with their original spacing, into the same live view as USB frames (ignored while USB frames
  for that unit are arriving). They are display only: a lost post loses nothing in the record.
- **Hub address over USB:** `PHUB <url>` on the USB console sets the unit's upload address (kept in NVS). The
  hub sends it to every unit on USB when `data/public-url` exists, which `npm run tunnel` writes.
- **Equivalence:** `hub/test/central.test.js` replays a recording through the firmware's C++ (Room + Batcher)
  and the batches stored centrally must equal, table by table, what the hub stores tracking it itself.
  `node tools/unit-sim.js <recording>` does the same against a running hub.

## Database

`data/presence.db`, SQLite (Node's built-in `node:sqlite`, WAL mode). Override with `PRESENCE_DB`.

| table | columns | |
|---|---|---|
| `rooms` | id, name, polygon (JSON), created | layout |
| `sensors` | id (MAC), name, kind, room_id, pose (JSON), mirror, last_seen | layout |
| `zones` | id, room_id, name, kind (`area`/`exit`/`ignore`), polygon (JSON) | layout |
| `visits` | id, room_id, zone_id (NULL = room), person, start, end | epoch ms |
| `room_time` | day, room_id, occupied_ms, person_ms | day = local `YYYY-MM-DD` |
| `zone_time` | day, zone_id, occupied_ms, person_ms | |
| `heat` | room_id, day, cx, cy, ms | 200 mm cells |
| `occupancy` | room_id, minute, occupied_ms, person_ms, peak | per-minute; hour-of-day patterns |
| `ingest_batches` | unit, boot, seq, received | unit uploads already applied |
| `unit_status` | unit, received, boot, seq, layout, health (JSON) | last report per unit |
| `settings` | key, value (JSON) | |

Raw frames are **not** stored in the database (they'd be ~1 M rows/sensor/day); turn on recording for that.

## HTTP API (`hub/src/api.js`)

| | |
|---|---|
| `GET /` | the UI |
| `GET /api/live` | Server-Sent Events, a snapshot every 100 ms: each room's people (x, y, state, zones) and each sensor's raw detections and fps |
| `GET /api/layout` | rooms, sensors, zones, settings |
| `POST /api/rooms` · `PUT/DELETE /api/rooms/:id` | `{name, polygon}` |
| `POST /api/rooms/:id/reset-stats` | delete a room's history |
| `PUT /api/sensors/:id` | `{name, roomId, pose, mirror}` |
| `POST /api/zones` · `PUT/DELETE /api/zones/:id` | `{roomId, name, kind, polygon}` |
| `PUT /api/settings` | `{maxHoldMs, record}` |
| `GET /api/stats?day=&room=` | a day's room/zone totals and a room's heat |
| `GET /api/visits.csv?from=&to=` | visits as CSV (epoch ms; default last 7 days) |
| `GET /api/insights?room=&from=&to=` | totals, hour-of-day, per-day, zones, heat, sensor health (the Insights page) |
| `POST /api/ingest` | a unit's batch (see above); 409 = unit not in a room yet, retry later |
| `GET /api/units/:id/config` | a unit's layout and its version |
| `POST /api/units/:id/live` | a unit's latest radar frames, for the live view |
| `GET /api/units` | last report from every unit |

The unit endpoints (`ingest`, `config`, `live`) require `Authorization: Bearer <PRESENCE_INGEST_KEY>` when that is
set. Otherwise there is no authentication. It binds to `127.0.0.1` unless `PRESENCE_HOST` says otherwise.

**Gateway.** When `PRESENCE_INGEST_KEY` is set, the hub also listens on `127.0.0.1:8770` with *only* those three
unit endpoints (everything else is 404). `npm run tunnel` (`hub/tools/tunnel.js`) points a Cloudflare quick
tunnel at this port, so a network that isolates devices (UTD CometNet) can still reach the hub without exposing
the UI or the settings API. The script restarts the tunnel when Cloudflare drops it and writes the new address
to `data/public-url`.

## Configuration

| env var | default |
|---|---|
| `PRESENCE_PORT` | 8765 |
| `PRESENCE_HOST` | 127.0.0.1 (`0.0.0.0` to expose the UI on the network) |
| `PRESENCE_UDP_PORT` | 5170 (always listens on all interfaces) |
| `PRESENCE_DB` | `data/presence.db` |
| `PRESENCE_RECORDINGS` | `recordings/` |
| `PRESENCE_INGEST_KEY` | unset (unit uploads unauthenticated; set it before exposing the hub) |
| `PRESENCE_GATEWAY_PORT` | 8770 (the unit-only gateway; needs `PRESENCE_INGEST_KEY`) |
| `PRESENCE_PUBLIC_URL_FILE` | `data/public-url` (written by `npm run tunnel`, read by the hub) |
