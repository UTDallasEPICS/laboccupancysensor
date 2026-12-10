# Hardware

One **sensor unit** = one ESP32 + one RD-03D radar, powered over USB.

## Parts (per unit)

| Part | Notes | ~Cost |
|---|---|---|
| Ai-Thinker **RD-03D** 24 GHz mmWave radar | Multi-target (3) position radar. Comes with a 4-pin 1.25 mm header; many listings include a pigtail cable. | $3–6 |
| **ESP32 dev board** ("ESP32-DevKitC", "ESP32 WROOM-32", board id `esp32dev`) | Any classic ESP32 with a CP210x/CH340 USB bridge and 4 MB flash. The firmware partitions assume 4 MB. | $4–8 |
| 4 female–female jumper wires | Or the RD-03D pigtail with Dupont ends. | — |
| USB cable + 5 V supply (≥ 500 mA) | Micro-USB or USB-C, depending on the board. Must be a *data* cable for flashing. | — |
| Optional: enclosure / mount | Anything non-metallic in front of the antenna. | — |

## Wiring

The RD-03D needs **5 V power** but its **UART is 3.3 V**, so it connects straight to ESP32 pins with no level shifter.

| RD-03D pin | ESP32 pin | |
|---|---|---|
| 1 `5V`  | `5V` / `VIN` | from USB; the radar draws up to ~200 mA peaks |
| 2 `GND` | `GND` | |
| 3 `TX`  | `GPIO16` | radar → ESP32 (UART2 RX) |
| 4 `RX`  | `GPIO17` | ESP32 → radar (UART2 TX); used once at boot to select multi-target mode |

```
   RD-03D                      ESP32 dev board
  ┌────────┐
  │ 5V   1 ├──── red ──────────  5V / VIN
  │ GND  2 ├──── black ────────  GND
  │ TX   3 ├──── ─────────────▶  GPIO16 (RX2)
  │ RX   4 ├◀─── ──────────────  GPIO17 (TX2)
  └────────┘
```

Check the pin labels printed on your module's silkscreen — pigtail colours vary between sellers.

### Custom PCB (radar + microSD)

The unit PCB (rev 1) puts the radar and a microSD socket on one ESP32 DevKit (38-pin). In the schematic, J1
(the DevKit's GPIO row) is numbered from the USB end, but the footprint's pin 1 (square pad) is at the antenna
end, as J2's is. So every J1 net lands on the pin at the mirror position: hole *n* carries the label of hole
20 − *n*. J2 (5V, GND, 3.3V) is numbered the right way and is fine. Measured on the board
(`rd03d_pinscan.yaml`, `rd03d_txprobe.yaml`, `rd03d_pullscan.yaml`):

| signal | schematic says | ESP32 pin it is really on |
|---|---|---|
| radar TX → ESP32 (UART RX) | `IO16` | `GPIO19` |
| ESP32 → radar RX (UART TX) | `IO17` | `GPIO18` |
| SD `CD/DAT3` (CS) | `IO5` | `GPIO5` (middle pin, unchanged) |
| SD `CLK` | `IO18` | `GPIO17` |
| SD `DAT0` (MISO) | `IO19` | `GPIO16` |
| SD `CMD` (MOSI) | `IO23` | `SD0` = `GPIO7`, one of the flash pins |
| GND | J1 pins 13, 19 | `GPIO4` (measured: tied to ground) and `CLK` = `GPIO6` |

The radar and the card share no pins. `rd03d.yaml` uses the radar on 19/18 and works. The card can't be used as
built, because its CMD line is on the ESP32's own flash bus; `rd03d_sdborrow.yaml` tests whether it can be
driven anyway while flash access is paused (read-only). Until then the unit queues uploads in a flash partition,
which covers the offline buffering the card was for. Hole 19 should be grounding `GPIO6`, which would stop the
ESP32 booting, yet it boots: check that hole with a meter before relying on it.

**Next revision:** reverse J1's pin numbers in the schematic symbol (pin 1 = GND at the antenna end, pin 19 =
CLK) and reconnect the nets by label, or rotate the J1 footprint 180° so its square pad is at the USB end. On
any new board, check where each header's square pad sits against the module before ordering.

If you wire TX/RX the other way round, nothing breaks; you just get no frames. `esphome/rd03d_diag.yaml` is a
listen-only build that dumps whatever arrives on GPIO16 and GPIO17 so you can tell which one the radar is on.

## Mounting

The radar's coordinate frame: **+y straight out from the antenna face, +x to the side, origin at the module**.
Its field of view is **±60° horizontally**, ±30° vertically, up to ~8 m.

- **Wall mount at about chest/head height (1.2–1.8 m), facing into the room**, ideally in a corner pointing at
  the opposite corner so the ±60° wedge covers most of the floor. This is what the hub's geometry assumes
  (a top-down 2-D floor plan).
- Mount it **firmly**. A sensor that wobbles sees the whole room "moving".
- Keep **metal** away from the front of the antenna, and don't put it behind a metal plate. Plastic, wood and
  drywall are mostly transparent at 24 GHz.
- Avoid pointing it at things that move by themselves: fans, HVAC vents, curtains, a 3D printer gantry,
  a running CNC. They show up as targets. The tracker filters a lot of this but not all.
- If you mount it **upside down**, positions come out mirrored left↔right. Tick *mirror* next to the sensor in
  the UI rather than re-mounting.
- **Several radars in one room** can interfere (same 24 GHz band). The datasheet's advice is to keep them as far
  apart as possible and not aim them at each other.

## RD-03D facts worth knowing

These were learned the hard way and are baked into the firmware and tracker:

- UART is **256000 baud, 8N1**. Each report is a 30-byte frame: `AA FF 03 00` + 3 × 8-byte target + `55 CC`,
  about 10 frames per second.
- A target is `x, y, speed, resolution` (int16 each, little-endian). **Sign convention is inverted from
  normal:** the top bit set means *positive*, clear means negative; the other 15 bits are the magnitude.
  x/y are in mm, speed in cm/s. An all-zero slot means "no target".
- **It only reports movement.** Someone standing still fades out after a few seconds. Speeds of exactly
  ±248 and ±256 cm/s are "no Doppler" sentinels, not real speeds.
- Out of the box it may be in **single-target** mode; the firmware switches it to multi-target on boot.
- Range resolution is 0.75 m and ranging accuracy ~0.15 m per the datasheet. Angle comes from two receive
  antennas, so sideways error grows with distance.
- The stock ESPHome `rd03d` driver discards any target whose speed is 0, which is exactly a person who has just
  stopped. That's why the firmware also taps the raw UART (see [FIRMWARE.md](FIRMWARE.md)).

The datasheet is Ai-Thinker's *Rd-03D Specification V1.0.0* (search the Ai-Thinker docs site for "Rd-03D");
it's not redistributed here.

## Early bring-up without an ESP32

`tools/sigrok/` decodes the radar's UART from a cheap logic analyzer through `sigrok-cli`, which is how the
frame format was first confirmed:

```sh
python3 tools/sigrok/live_rd03d.py        # print targets live
python3 tools/sigrok/radar_rd03d.py       # terminal radar-scope view
```

Not needed if you're following the main path.
