# Room setup (using the UI)

Start the hub (`cd hub && npm start`) with a flashed sensor plugged in over USB, and open
<http://127.0.0.1:8765>.

## 1. The sensor appears

Within a few seconds the sensor shows up on the **Devices** page by its MAC address, with its frame rate
(~10 fps is healthy). The first sensor the hub ever sees creates **Room 1** and is placed in it, at the origin,
facing "up" the screen. Give it a name there. Rooms are picked, and new ones added, from the room name in the
top bar.

At this point the plan shows the radar's raw view: the white triangle is the sensor, blue dots are people.
Walk around and check that the dots move the way you do.

- **Left and right swapped?** The sensor is mounted upside down — turn on **Mirrored** for it on the **Devices** page.
- Additional sensors: if there's exactly one room and it has no sensor, a new one goes there; otherwise it
  waits, unassigned, until you pick a room for it on the Devices page.

## 2. Give the room walls

Walls matter: anyone detected outside them (reflections off a wall, a person in the corridor) is ignored, and
walking out through a wall/door ends that person's visit. Two ways:

**Walk corners** (easiest, needs two people or a bit of patience). The UI asks you to stand in each corner for
5 seconds while the radar measures you: far-left, far-right, then the two near corners (skip any that are on the
sensor's own wall), then optionally the doorway. From where those corners appear it works out the walls *and*
where the sensor sits and which way it faces. Move slowly into each corner, then hold still-ish (small
fidgeting is good — the radar needs some motion to see you).

**Draw walls.** Type the room's width and depth (metric or feet/inches), drag corners to reshape it, then click
on the plan to place the sensor and click again to aim it. Use this when you have a tape measure and a floor
plan.

Either way you can re-open **Edit walls** later and nudge things. Correcting a single-sensor room's sensor
position moves its zones, heatmap and current people with it — you're describing where the sensor already was,
not moving the room.

## 3. Zones

In the **Zones** card, click **Add**, then drag a rectangle on the plan. New zones are *areas*; use the selector
under a zone's name to make it an *exit* or an *ignore* zone.

- **Area** — a place to measure time in (a workbench, the laser cutter, the couch). Each person's time inside
  is recorded as a visit, and the Zones card shows today's occupied time.
- **Exit** — a way out (a door). Someone lost while inside an exit zone is treated as having *left* after a
  couple of seconds, rather than being held as "probably sitting still".

- **Ignore** — a spot whose detections are thrown away before tracking: a fan, a swaying curtain, or the fixed
  reflection the RD-03D often reports 20–40 cm in front of itself. With **Radar targets** shown, detections
  dropped by an ignore zone are drawn as small crosses, so you can see it working.

Keep zones at least ~1 m across; the radar's sideways accuracy doesn't support much finer.

## 4. Settings

The buttons on the map choose what it draws: **Heatmap** (where people spent time today), **Trails** (a fading
line behind each person, the last 10 s) and **Radar targets** (what the radar reports each frame, small rings
under the tracked people). The rest is under the settings button at the top right:

| setting | |
|---|---|
| Units | metric / imperial |
| View range | how much floor the plan shows, until the room has walls |
| Forget a still person after | how long to keep someone who stopped moving and was never seen again. The RD-03D can't see a person who's perfectly still, so this is a guess about how long people sit. |
| Record raw radar data | append every frame to `recordings/YYYY-MM-DD.jsonl` for replay/tuning |
| Reset room | clear the people shown now and this room's history |

To show or work on the UI with no sensor plugged in, `node tools/preview.js` (in `hub/`) runs a hub on port 8766
that replays the newest recording in a loop against a throwaway copy of the database.

## 5. Getting data out

- **Export CSV** (bottom of the live view, or Settings) — every visit in the last 7 days (person id, room, zone, start, end, minutes);
  `/api/visits.csv?from=<ms>&to=<ms>` for another range.
- `GET /api/stats?day=YYYY-MM-DD&room=<id>` — a day's totals as JSON.
- Or open `data/presence.db` in any SQLite tool; see [ARCHITECTURE.md](ARCHITECTURE.md#database).

## Running it permanently (macOS)

```sh
hub/scripts/install-service.sh      # start at login, restart if it crashes
hub/scripts/uninstall-service.sh    # undo
```

For modules that upload over Wi-Fi, give the service its settings when you install it; they are saved with it
(run it again to change them):

```sh
PRESENCE_HOST=0.0.0.0 PRESENCE_INGEST_KEY=<presence_key from esphome/secrets.yaml> hub/scripts/install-service.sh
```

macOS doesn't let background services read Desktop/Documents/Downloads, so move the project out of those first
(the script checks). On Linux, use a systemd unit running `node hub/src/index.js` with the same variables in
`Environment=`. The computer must not sleep, or uploads wait on the modules until it wakes.

`PRESENCE_HOST=0.0.0.0` makes the UI reachable from other devices too. There is no login, so only do that on a
network you trust. Back up `data/presence.db` (all layout and history) now and then.
