# Roadmap: from one sensor to every room of lab.ms

**Today:** one ESP32 + RD-03D, plugged into a laptop over USB, tracking one room. The hub, database and UI
already model a whole building (many rooms, many sensors per room).

**Goal:** a sensor unit in each room of the makerspace, all reporting over Wi-Fi to one always-on hub that
keeps the central database and shows the whole space.

```
   Room A               Room B               Room C
 ┌─────────┐          ┌─────────┐          ┌─────────┐
 │ESP+RD03D│          │ESP+RD03D│          │ESP+RD03D│ ...
 └────┬────┘          └────┬────┘          └────┬────┘
      │ Wi-Fi: ~10 small UDP packets/s each      │
      └──────────────┬─────┴─────────────────────┘
                     ▼
        ┌─────────────────────────────┐
        │ hub (Raspberry Pi / mini PC)│   always on, fixed IP on the lab network
        │  tracking, per-room         │
        │  SQLite  ← the central DB   │
        │  web UI / API               │──▶ staff browser, dashboards, CSV exports
        └─────────────────────────────┘
```

The short version: **most of the gap is deployment, not new software.** The hub already listens for sensors
over UDP and already handles multiple rooms; the firmware just doesn't send over Wi-Fi yet, and the hub
currently runs on a laptop.

---

## Part 1 — How "sending data to a central database" actually works

It helps to separate four questions that often get blurred together.

### 1. What does a sensor send?

**Not a blob, not a file — one short line of text per radar frame**, the same line it already prints over USB:

```
RD03R,-435,543,80,nan,nan,nan,nan,nan,nan
```

That's ~45 bytes, ~10 times a second. Every couple of seconds it also sends `RDID,4cc38220de00,rd03d` so the
hub knows which board is talking. Over Wi-Fi each line goes in a **UDP datagram** — a single fire-and-forget
network packet to the hub's IP address and port 5170.

Bandwidth: 10 × 45 B ≈ 0.5 KB/s per sensor. **Twenty sensors is ~10 KB/s** — less than one audio stream. The
network is not a concern.

Why UDP (fire-and-forget) is fine: if a packet is lost, the next one arrives 100 ms later and the tracker
simply has one fewer frame — it already copes with the radar dropping frames. There's nothing to retry,
acknowledge or queue. (If the Wi-Fi drops for minutes, that room is marked *blind* and no time is counted;
see [ARCHITECTURE.md](ARCHITECTURE.md#building-model-hubsrcbuildingjs).)

### 2. Where does the thinking happen?

**On the hub, not on the ESP32.** Raw frames are meaningless on their own: the hub needs the room's walls,
zones and the sensor's position to turn "something moving at (−435, 543) mm from sensor X" into "a person at
the laser cutter since 3:58 PM". It also needs to see *all* sensors in a room to avoid counting one person
twice. Keeping the sensor dumb also means tracker changes never require re-flashing every board.

### 3. What goes into the database?

**Results, not raw frames.** The hub writes one row per *visit* (person, room, zone, start, end), and running
totals per room/zone/day and a heatmap — a few hundred rows a day per room. Raw frames would be ~1 M rows per
sensor per day and are only kept if you turn on recording (as files, for tuning).

### 4. Where does the database live?

**The SQLite file on the hub *is* the central database.** SQLite is a full SQL database stored in one file;
it's what phones and browsers use internally, and it handles this load (a few writes every 5 s) without
noticing. Nothing else needs to be installed or run.

You'd only add a separate server database (Postgres, a hosted service like Supabase, a Google Sheet…) if
people need the data **from outside the makerspace network** — e.g. a public "how busy is the lab" page or a
dashboard for EPICS reviewers. Even then, the right shape is: the hub keeps doing the work and *pushes
summaries* (e.g. occupancy per room every minute, or the day's visits each night) to the outside service.
Sensors should never talk to a cloud database directly — 10 inserts/s × N sensors of meaningless raw
coordinates, Wi-Fi credentials *and* database credentials on every board, and no way to combine sensors.

### Options compared

| Sensor → hub transport | Verdict |
|---|---|
| **UDP lines (built into the hub)** | ✅ Simplest. Hub side done; firmware needs ~15 lines. No broker, no retries needed. |
| MQTT (via a broker such as Mosquitto) | Fine, more moving parts. Worth it only if Home Assistant or other systems should also consume the data. |
| HTTP POST batches (e.g. every second) | Works, but ESP32 HTTP is slow and heavy for 10 Hz data; adds latency to the live view. |
| ESP32 → cloud DB directly | ❌ See above. |
| Tracking on the ESP32, send only events | ❌ Can't fuse sensors, harder to tune, needs reflash for every change. |

---

## Part 2 — The gap, item by item

### Must have for the first multi-room deployment

**1. Firmware: send the lines over Wi-Fi (UDP).** *Small.*
ESPHome (2026.9) has a `udp` component. The firmware already builds each line in a buffer; it needs to also
send that buffer to the hub. Untested sketch for `rd03d.yaml`:

```yaml
udp:
  id: hub_udp
  port: 5170
  addresses: [192.168.1.10]        # the hub's fixed IP (IPv4 only; omit to broadcast to the whole LAN)

# in the existing uart debug lambda, after ESP_LOGI("raw", ...):
#   id(hub_udp).send_packet((const uint8_t *) out, n);
# and in the 2 s interval, send "RDID,<mac>,rd03d" the same way.
```

Check on real hardware that the send socket is opened when only `send_packet` is used from a lambda (the
`udp.write` action explicitly enables sending; you may need one such action). Broadcasting (no `addresses`)
avoids needing the hub's IP, but Wi-Fi broadcasts go out at the slowest rate and some access points drop them —
use it for bring-up only.

**2. Firmware: unique names per board.** *Trivial.*
Every unit is currently named `rd03d`, so the second board fights the first for `rd03d.local` and the
`RD03D-Setup` hotspot name. Add `name_add_mac_suffix: true` under `esphome:` (→ `rd03d-de00.local`).
The hub already keys sensors by MAC, so it doesn't care.

**3. An always-on hub machine.** *Small.*
A laptop that sleeps or leaves the building isn't a hub. A Raspberry Pi 4/5 or any spare mini PC/desktop on
the lab network running Node ≥ 22.13 is plenty. Needs:
- a **fixed IP** (DHCP reservation on the router, or a static address) so sensors know where to send;
- a **Linux service** to start the hub at boot — only a macOS LaunchAgent script exists today; a systemd unit
  is ~10 lines;
- a **backup** of `data/presence.db` (nightly copy somewhere else; `sqlite3 presence.db ".backup …"`).

**4. The makerspace network.** *Not software — ask whoever runs it.*
- ESP32s only do **2.4 GHz**, WPA2-Personal (password). They can't join WPA2-Enterprise (username +
  password) networks or ones behind a click-through login page.
- **Client isolation** (common on guest/public Wi-Fi) blocks devices from talking to each other, which would
  block sensor → hub traffic. Ask for it off, or a separate IoT network/VLAN with the hub on it.
- Every room needs usable signal where the sensor is mounted.

**5. One physical unit per room.** *Hardware.*
Board + radar + enclosure + a USB power supply near an outlet, mounted per [HARDWARE.md](HARDWARE.md). Then
walk the corners for each room in the UI.

### Should have, to run it without babysitting

**6. Over-the-air updates.** *Small–medium.*
Today the flash is split into one app slot + a 2.75 MB raw-frame log, so updates require a USB cable at each
board. With a unit on a wall in every room that gets old fast. Proposed: a networked variant of the firmware
with the standard OTA partition layout and no flash log (the hub can record instead), keeping the current
build for unattended data-collection units.

**7. Sensor health.** *Small.*
The hub knows each sensor's last frame and fps. Add an "offline since…" indicator for every sensor and,
optionally, a notification (email/Discord webhook) when a room has been blind for more than N minutes during
open hours.

**8. A building overview page.** *Medium.*
The current UI is built for setting up and watching one room at a time. Staff will want one page with every
room: live headcount, occupied/empty, today's hours, busiest times this week. All of the data exists in the
API already; this is UI work.

**9. Access control.** *Small.*
Once the hub is on the lab network instead of `127.0.0.1`, anyone on that network can open the UI, edit rooms
or delete stats. Minimum: a password on all write endpoints (or the whole UI). Note also that anyone on the
network could send fake UDP frames; acceptable for now, fixable later with a shared key.

### Later / nice to have

**10. Rooms with more than one sensor.** The tracker already merges detections from several sensors in a room,
but this has never been tested with two real radars. Large rooms (or L-shaped ones) will need it. Watch for
24 GHz interference between radars facing each other.

**11. Following people between rooms.** Not possible directly — the radar has no idea who anyone is, so a
person leaving room A and entering room B gets a new anonymous id. Building-wide numbers (total headcount,
total person-hours) are just sums over rooms and are unaffected. Door-to-door hand-off by timing is possible
later if it matters.

**12. Reporting off-site.** If EPICS reviewers or makerspace leadership need numbers from outside the network:
a nightly job that pushes the day's per-room totals somewhere (a Google Sheet, a small hosted DB), or a
read-only public "how busy is the lab right now" endpoint.

**13. People-facing stuff.** A small sign per room explaining the sensor is anonymous radar, not a camera, and
a data-retention policy (e.g. visits kept for a year, raw recordings deleted after tuning).

---

## Suggested next milestone: "two rooms, one hub"

1. Add UDP sending and `name_add_mac_suffix` to the firmware (items 1–2); test on the bench with the hub on a laptop.
2. Build a second unit.
3. Set up the hub on an always-on machine with a fixed IP and a systemd service (item 3).
4. Confirm with the lab's network admin that sensors can reach it (item 4).
5. Mount both units, walk the corners for both rooms, run for a week.
6. Use that week's data to decide what matters next: OTA (6), health alerts (7) or the overview page (8).
