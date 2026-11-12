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

**The sensor is dumb on purpose.** It decodes the radar's binary frames into one line of text and sends it on.
All interpretation — which detections are the same person, who is sitting still, who left, how long anyone
stayed — happens in the hub, because only the hub knows the room layout and can combine several sensors.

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
  listens on this today; the firmware doesn't send it yet.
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

## Database

`data/presence.db`, SQLite (Node's built-in `node:sqlite`, WAL mode). Override with `PRESENCE_DB`.

| table | columns | |
|---|---|---|
| `rooms` | id, name, polygon (JSON), created | layout |
| `sensors` | id (MAC), name, kind, room_id, pose (JSON), mirror, last_seen | layout |
| `zones` | id, room_id, name, kind (`area`/`exit`), polygon (JSON) | layout |
| `visits` | id, room_id, zone_id (NULL = room), person, start, end | epoch ms |
| `room_time` | day, room_id, occupied_ms, person_ms | day = local `YYYY-MM-DD` |
| `zone_time` | day, zone_id, occupied_ms, person_ms | |
| `heat` | room_id, day, cx, cy, ms | 200 mm cells |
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

No authentication. It binds to `127.0.0.1` unless `PRESENCE_HOST` says otherwise.

## Configuration

| env var | default |
|---|---|
| `PRESENCE_PORT` | 8765 |
| `PRESENCE_HOST` | 127.0.0.1 (`0.0.0.0` to expose the UI on the network) |
| `PRESENCE_UDP_PORT` | 5170 (always listens on all interfaces) |
| `PRESENCE_DB` | `data/presence.db` |
| `PRESENCE_RECORDINGS` | `recordings/` |
