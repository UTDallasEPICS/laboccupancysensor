# TheLab.ms: Smart Makerspace Occupancy & Presence Analytics Platform

Schematic files, assembaly, and opperation instructions for the Knock Knock EPICS project.

## BOM Per Module:
- 1x PCB and its associated compoenents (Listed in KiCad PCB schematics)
- 100g ASA fillament
- 1x Inland ESP32-WROOM Core Board
- 1x XT60H-M -> power connector
- 1x 6-25v battery
- 1x M-M JST SH 1×4-pin, 1.25 mm connector (https://www.adafruit.com/product/4924?srsltid=AY6E963ZxxsMoXqOxQteJleRJMES_RB09FJ-vIYJPoMwLq4rUlmmII-L)
- 1x Ai-Thinker RD-03D
- 4x M3 x 8mm screws (Housing)
- 4x M5 x 12mm screws (Mounting)
- (Optional) 1x MicroSD Card

## Setting Up a Module

1. Print encloser and mounting using ASA and provided files
2. Order a PCB assembaly from JLCPCB from files provided
   1. Go to JLCPCB and go to the PCB quote page
   2. Add Gerber files
   3. Enable PCBA near the bottom and select confirm
   4. Upload BOM and CPL files
   5. Verify components are on pads and confirm for ordering
4. Flash code to Inland ESP32 module from files provided (see [Software](#software) below)
5. Install Inland ESP32 module and MicroSD (optional)
6. Connect the Ai-Thinker RD-03D to the PCB using the M-M 1×4-pin 1.25 mm connector
7. Place PCB inside fitted space within the enclosure
8. Slot the Ai-Thinker RD-03D through the opening in the cover
9. Mount mounting in desired location using M5 screws
10. Connect PCB to Battery using the XT60H-M
11. Use the M3 screws to secure Housing cover
12. Place housing into the mount and adjust as needed

## Opperating the Interface

The software lives in [`software/`](software/): ESP32 firmware, the hub (a small Node service with one SQLite
database) and the web UI. Full details: [`software/README.md`](software/README.md),
[`software/docs/HARDWARE.md`](software/docs/HARDWARE.md) and [`software/docs/FIRMWARE.md`](software/docs/FIRMWARE.md).

1. **Start the hub** on the laptop or server (Node 22+): `cd software/hub && npm ci && npm start`, then open
   http://127.0.0.1:8765.
2. **Connect a module.** Over USB it shows up on its own. For Wi-Fi, set the network in
   `software/esphome/secrets.yaml` (copy `secrets.example.yaml`) and give the hub the same upload key
   (`PRESENCE_INGEST_KEY=…`).
3. **Set up the room** in the Live view: draw the walls (or walk the corners), place the sensor, and draw
   zones such as a workbench or the door.
4. **Read the results**: *Live* shows people moving on the floor plan, *Insights* shows time spent per zone,
   busy hours and a heatmap, *Devices* shows each module's status, signal and queue.

On UTD's CometNet (WPA2-Enterprise, devices can't reach each other) the module signs in with a NetID and
reaches the hub through a Cloudflare tunnel: run `npm run tunnel` next to the hub and plug the module into
USB for a minute so the hub can hand it the tunnel address. Then it runs on battery.

## Software

- **Firmware** ([`software/esphome/`](software/esphome/)): ESPHome on the ESP32. Reads the RD-03D (up to 3
  targets, ~11 frames/s), tracks people on the board itself, and uploads compact batches (visits, zone time,
  heatmap) that are queued in flash until the hub confirms them, plus a live frame stream for the floor plan.
- **Hub** ([`software/hub/`](software/hub/)): takes batches from every module (exactly once), stores them in
  SQLite and serves the API and web UI. `npm test` runs the test suite.
- **Web UI** ([`software/web/`](software/web/)): Live, Insights and Devices pages, light and dark.

### Known issue: PCB rev 1

The ESP32 header J1 is mirrored between schematic and footprint, so on rev 1 the radar sits on GPIO19 (TX) /
GPIO18 (RX) and the MicroSD card can't be used (its CMD line lands on a flash pin). The firmware already uses
the corrected radar pins. Fix for the next revision: reverse J1's pin order or rotate its footprint 180°.
Details in [`software/docs/HARDWARE.md`](software/docs/HARDWARE.md).

### Notes:
- ESP32 pins on PCB are 19 2.54mm pins per side, 23mm appart
- Power input must be between 6 volts and 25 volts
- Pin connections and orientation of the ESP32 are noted on back of PCB
