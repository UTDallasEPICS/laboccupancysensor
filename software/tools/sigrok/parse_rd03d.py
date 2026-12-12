#!/usr/bin/env python3
"""Parse RD-03D multi-target frames from a sigrok-cli UART byte dump.

Frame: AA FF 03 00 | 3 x 8-byte target | 55 CC   (30 bytes)
Target: x_lo x_hi y_lo y_hi spd_lo spd_hi res_lo res_hi
Sign convention: MSB of the high byte is the sign (1 = positive),
remaining 15 bits are the magnitude.
"""
import sys, math, re

HEAD = bytes([0xAA, 0xFF, 0x03, 0x00])
TAIL = bytes([0x55, 0xCC])


def signed(lo, hi):
    mag = ((hi & 0x7F) << 8) | lo
    return mag if hi & 0x80 else -mag


def targets(payload):
    for i in range(3):
        b = payload[i * 8:(i + 1) * 8]
        x = signed(b[0], b[1])
        y = signed(b[2], b[3])
        spd = signed(b[4], b[5])
        res = (b[7] << 8) | b[6]
        if x == 0 and y == 0 and spd == 0:
            yield None
        else:
            yield {
                "x": x, "y": y, "speed": spd, "res": res,
                "dist": math.hypot(x, y),
                "angle": math.degrees(math.atan2(x, y)) if y else 0.0,
            }


data = bytes(int(t, 16) for t in re.findall(r"\b([0-9A-Fa-f]{2})\b", sys.stdin.read()))

frames, i = [], 0
while True:
    i = data.find(HEAD, i)
    if i < 0 or i + 30 > len(data):
        break
    if data[i + 28:i + 30] == TAIL:
        frames.append(data[i + 4:i + 28])
        i += 30
    else:
        i += 1

print(f"{len(data)} bytes decoded -> {len(frames)} valid frames\n")
for n, f in enumerate(frames):
    parts = []
    for t_i, t in enumerate(targets(f), 1):
        if t:
            parts.append(f"T{t_i}: x={t['x']:+5d}mm y={t['y']:+5d}mm "
                         f"d={t['dist']:6.0f}mm ang={t['angle']:+6.1f}deg "
                         f"spd={t['speed']:+4d}cm/s res={t['res']}")
    print(f"[{n:3d}] " + ("  |  ".join(parts) if parts else "no targets"))

active = [t for f in frames for t in targets(f) if t]
if active:
    d = [t["dist"] for t in active]
    print(f"\n{len(active)} detections across {len(frames)} frames")
    print(f"distance  min={min(d):.0f}mm  max={max(d):.0f}mm  mean={sum(d)/len(d):.0f}mm")
