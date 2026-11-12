# Room setup (using the UI)

Start the hub (`cd hub && npm start`) with a flashed sensor plugged in over USB, and open
<http://127.0.0.1:8765>.

## 1. The sensor appears

Within a few seconds the sensor shows up under **Sensors** by its MAC address, with its frame rate
(~10 fps is healthy). The first sensor the hub ever sees creates **Room 1** and is placed in it, at the origin,
facing "up" the screen. Click its name to rename it.

At this point the plan shows the radar's raw view: the white triangle is the sensor, blue dots are people.
Walk around and check that the dots move the way you do.

- **Left and right swapped?** The sensor is mounted upside down — click **mirror** next to it.
- Additional sensors: if there's exactly one room and it has no sensor, a new one goes there; otherwise it
  waits, unassigned, until you pick a room for it.

## 2. Give the room walls

Walls matter: anyone detected outside them (reflections off a wall, a person in the corridor) is ignored, and
walking out through a wall/door ends that person's visit. Two ways:

**Walk corners** (easiest, needs two people or a bit of patience). The UI asks you to stand in each corner for
5 seconds while the radar measures you: far-left, far-right, then the two near corners (skip any that are on the
sensor's own wall), then optionally the doorway. From where those corners appear it works out the walls *and*
where the sensor sits and which way it faces. Move slowly into each corner, then hold still-ish (small
fidgeting is good — the radar needs some motion to see you).

**Draw room.** Type the room's width and depth (metric or feet/inches), drag corners to reshape it, then click
on the plan to place the sensor and click again to aim it. Use this when you have a tape measure and a floor
plan.

Either way you can re-open **Draw room** later and nudge things. Correcting a single-sensor room's sensor
position moves its zones, heatmap and current people with it — you're describing where the sensor already was,
not moving the room.

## 3. Zones

**Add zone**, then click points on the plan to outline it. New zones are *areas*; click **exit** next to a
zone in the sidebar to turn it into a way out.

- **Area** — a place to measure time in (a workbench, the laser cutter, the couch). Each person's time inside
  is recorded as a visit, and the sidebar shows today's occupied time.
- **Exit** — a way out (a door). Someone lost while inside an exit zone is treated as having *left* after a
  couple of seconds, rather than being held as "probably sitting still".

Keep zones at least ~1 m across; the radar's sideways accuracy doesn't support much finer.

## 4. Settings

| setting | |
|---|---|
| Heatmap | overlay where people spent time (today) |
| Units | metric / imperial |
| View range | how much floor the plan shows |
| Forget still person after | how long to keep someone who stopped moving and was never seen again. The RD-03D can't see a person who's perfectly still, so this is a guess about how long people sit. |
| Record raw data | append every frame to `recordings/YYYY-MM-DD.jsonl` for replay/tuning |
| Reset room stats | delete this room's history |

## 5. Getting data out

- **Export CSV** — every visit in the last 7 days (person id, room, zone, start, end, minutes);
  `/api/visits.csv?from=<ms>&to=<ms>` for another range.
- `GET /api/stats?day=YYYY-MM-DD&room=<id>` — a day's totals as JSON.
- Or open `data/presence.db` in any SQLite tool; see [ARCHITECTURE.md](ARCHITECTURE.md#database).

## Running it permanently (macOS)

```sh
hub/scripts/install-service.sh      # start at login, restart if it crashes
hub/scripts/uninstall-service.sh    # undo
```

macOS doesn't let background services read Desktop/Documents/Downloads, so move the project out of those first
(the script checks). On Linux, use a systemd unit running `node hub/src/index.js`.

To reach the UI from other devices set `PRESENCE_HOST=0.0.0.0`. There is no login, so only do that on a network
you trust.
