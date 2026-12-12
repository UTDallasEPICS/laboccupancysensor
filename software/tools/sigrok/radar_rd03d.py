#!/usr/bin/env python3
"""Terminal PPI radar view for the RD-03D 24 GHz multi-target sensor.

Reads the sensor over a sigrok-supported logic analyzer (same wiring as
live_rd03d.py: sensor TX on one logic channel) and paints a top-down scope:
the sensor sits at the bottom centre looking up, targets are plotted in real
space with fading trails behind them.

    python3 radar_rd03d.py                  # live, auto-ranging
    python3 radar_rd03d.py --range 3000     # fixed 3 m scope
    python3 radar_rd03d.py --replay dump.txt --speed 2
"""
import argparse, math, os, select, shutil, signal, sys, termios, time, tty
from collections import deque

from live_rd03d import (bytes_from_fd, bytes_from_text, iter_frames, spawn,
                        stop, targets)

ESC = "\033["
HIDE, SHOW = ESC + "?25l", ESC + "?25h"
ALT_ON, ALT_OFF = ESC + "?1049h", ESC + "?1049l"
HOME, CLEAR = ESC + "H", ESC + "2J"
RESET = ESC + "0m"

# grid / chrome
DIM = ESC + "38;5;22m"      # dark green
MID = ESC + "38;5;28m"      # ring green
EDGE = ESC + "38;5;35m"     # fov boundary
LABEL = ESC + "38;5;65m"
# targets: current, recent trail, old trail
TCOL = [
    (ESC + "1;38;5;46m", ESC + "38;5;34m", ESC + "38;5;22m"),   # T1 green
    (ESC + "1;38;5;226m", ESC + "38;5;178m", ESC + "38;5;94m"),  # T2 amber
    (ESC + "1;38;5;207m", ESC + "38;5;170m", ESC + "38;5;90m"),  # T3 magenta
]
MARK = "●"     # ●  current position
TRAIL = ["●", "•", "·"]   # ● • ·
FOV = 120.0         # RD-03D horizontal field of view, degrees


class Scope:
    def __init__(self, max_range, trail_len, fov):
        self.max_range = max_range
        self.fov = fov
        self.trails = {i: deque(maxlen=trail_len) for i in range(3)}
        self.latest = [None, None, None]
        self.frames = 0
        self.fps = 0.0
        self.last_frame_at = None
        self.peak = 0.0

    def update(self, payload):
        now = time.monotonic()
        if self.last_frame_at is not None:
            dt = now - self.last_frame_at
            if dt > 0:
                inst = 1 / dt
                self.fps = 0.8 * self.fps + 0.2 * inst if self.fps else inst
        self.last_frame_at = now
        self.frames += 1
        for i, t in enumerate(targets(payload)):
            self.latest[i] = t
            if t:
                self.trails[i].append((t["x"], t["y"]))
                self.peak = max(self.peak, t["dist"])
            else:
                self.trails[i].clear()

    def stale(self):
        return (self.last_frame_at is None
                or time.monotonic() - self.last_frame_at > 1.0)


class Canvas:
    """Character grid with per-cell colour, corrected for 2:1 cell aspect."""

    def __init__(self, w, h, max_range, fov):
        self.w, self.h = w, h
        self.cx = w // 2
        self.cy = h - 1
        self.max_range = max_range
        self.half = math.radians(fov / 2)
        # fit the wedge both vertically and horizontally
        v = max_range / max(1, h - 1)
        wide = max_range * math.sin(self.half)
        horiz = wide / max(1, (w - 1) / 2) * 2
        self.mm_row = max(v, horiz)
        self.mm_col = self.mm_row / 2
        self.cells = [[" "] * w for _ in range(h)]
        self.colors = [[""] * w for _ in range(h)]

    def project(self, x, y):
        col = self.cx + int(round(x / self.mm_col))
        row = self.cy - int(round(y / self.mm_row))
        return col, row

    def put(self, col, row, ch, color, force=False):
        if 0 <= row < self.h and 0 <= col < self.w:
            if force or self.cells[row][col] == " ":
                self.cells[row][col] = ch
                self.colors[row][col] = color

    def ring(self, radius, color):
        if radius <= 0:
            return
        steps = max(24, int(radius / self.mm_col * 2))
        for k in range(steps + 1):
            a = -self.half + (2 * self.half) * k / steps
            self.put(*self.project(radius * math.sin(a), radius * math.cos(a)),
                     "·", color)

    def ray(self, deg, ch, color, sparse=1, force=False):
        a = math.radians(deg)
        steps = int(self.max_range / self.mm_col)
        for k in range(1, steps + 1):
            r = self.max_range * k / steps
            col, row = self.project(r * math.sin(a), r * math.cos(a))
            if not (0 <= row < self.h and 0 <= col < self.w):
                break
            if k % sparse == 0:
                self.put(col, row, ch, color, force=force)

    def text(self, col, row, s, color):
        for k, ch in enumerate(s):
            self.put(col + k, row, ch, color, force=True)

    def render(self):
        out = []
        for row in range(self.h):
            line, cur = [], None
            for col in range(self.w):
                c = self.colors[row][col]
                if c != cur:
                    line.append(c if c else RESET)
                    cur = c
                line.append(self.cells[row][col])
            out.append("".join(line) + RESET + ESC + "K")
        return out


def draw(scope, w, h, rings):
    cv = Canvas(w, h, scope.max_range, scope.fov)

    for r in rings:
        cv.ring(r, MID)
    for deg in (-45, -22.5, 0, 22.5, 45):
        cv.ray(deg, "·", DIM, sparse=2)
    cv.ray(-scope.fov / 2, "/", EDGE, force=True)
    cv.ray(scope.fov / 2, "\\", EDGE, force=True)

    for r in rings:
        col, row = cv.project(0, r)
        cv.text(col + 1, row, f"{r/1000:g}m", LABEL)

    for i in range(3):
        col, dim, fade = TCOL[i]
        trail = list(scope.trails[i])
        for age, (x, y) in enumerate(reversed(trail[:-1] if trail else [])):
            frac = age / max(1, len(trail))
            ch = TRAIL[min(2, int(frac * 3))]
            cv.put(*cv.project(x, y), ch, dim if frac < 0.5 else fade)
        t = scope.latest[i]
        if t:
            c, r_ = cv.project(t["x"], t["y"])
            cv.put(c, r_, MARK, col, force=True)
            cv.text(c + 1, r_, f"T{i+1}", col)

    cv.put(cv.cx, cv.cy, "▲", EDGE, force=True)
    return cv.render()


def panel(scope, w):
    lines = []
    state = "NO SIGNAL" if scope.stale() else f"{scope.fps:4.1f} fps"
    lines.append(f"{LABEL}frame {scope.frames:<7d} {state}   "
                 f"scope {scope.max_range/1000:g}m   peak {scope.peak:.0f}mm"
                 f"   q quit  +/- range  a auto  c clear{RESET}" + ESC + "K")
    for i in range(3):
        t = scope.latest[i]
        c = TCOL[i][0]
        if t:
            lines.append(f"{c}T{i+1}{RESET}  {t['dist']:6.0f} mm  "
                         f"{t['angle']:+6.1f}°  {t['speed']:+4d} cm/s  "
                         f"x {t['x']:+5d}  y {t['y']:+5d}  res {t['res']}"
                         + ESC + "K")
        else:
            lines.append(f"{DIM}T{i+1}   ---{RESET}" + ESC + "K")
    return lines


class Keys:
    """Read single keypresses without blocking, when stdin is a terminal."""

    def __init__(self):
        self.fd = sys.stdin.fileno() if sys.stdin.isatty() else None
        self.saved = None

    def __enter__(self):
        if self.fd is not None:
            self.saved = termios.tcgetattr(self.fd)
            tty.setcbreak(self.fd)
        return self

    def __exit__(self, *exc):
        if self.saved is not None:
            termios.tcsetattr(self.fd, termios.TCSADRAIN, self.saved)

    def pending(self):
        if self.fd is None:
            return ""
        out = ""
        while select.select([self.fd], [], [], 0)[0]:
            ch = os.read(self.fd, 1).decode("utf-8", "replace")
            if not ch:
                break
            out += ch
        return out


def nice_rings(max_range):
    step = 1000 if max_range <= 6000 else 2000
    if max_range <= 1500:
        step = 250
    elif max_range <= 3000:
        step = 500
    return [r for r in range(step, int(max_range) + 1, step)]


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--channel", default="D0")
    p.add_argument("--baud", type=int, default=256000)
    p.add_argument("--samplerate", default="8m")
    p.add_argument("--device", default="fx2lafw")
    p.add_argument("--sigrok", default="sigrok-cli")
    p.add_argument("--range", type=float, default=0, metavar="MM",
                   help="scope radius in mm (default: auto, grows to fit)")
    p.add_argument("--fov", type=float, default=FOV, help="wedge width in degrees")
    p.add_argument("--trail", type=int, default=24, help="trail length in frames")
    p.add_argument("--replay", metavar="FILE", help="replay a saved sigrok dump")
    p.add_argument("--speed", type=float, default=1.0, help="replay speed multiplier")
    p.add_argument("--frames", type=int, default=0,
                   help="exit after N frames (0 = run until Ctrl-C)")
    p.add_argument("--no-alt", action="store_true",
                   help="draw in the normal buffer, leaving the last frame on screen")
    args = p.parse_args()

    scope = Scope(args.range or 1000.0, args.trail, args.fov)
    auto = args.range == 0

    pid = fd = None
    if args.replay:
        src = iter_frames(bytes_from_text(open(args.replay)))
    else:
        pid, fd, cmd = spawn(args)
        src = iter_frames(bytes_from_fd(fd, tick=0.25))

    if not args.no_alt:
        sys.stdout.write(ALT_ON)
    sys.stdout.write(HIDE + CLEAR)
    size = shutil.get_terminal_size((90, 32))
    keys = Keys()
    keys.__enter__()
    try:
        for payload in src:
            for k in keys.pending():
                if k in ("q", "Q", "\x03"):
                    raise KeyboardInterrupt
                if k in ("+", "="):
                    auto = False
                    scope.max_range = min(12000, scope.max_range + 250)
                elif k in ("-", "_"):
                    auto = False
                    scope.max_range = max(250, scope.max_range - 250)
                elif k in ("a", "A"):
                    auto = True
                elif k in ("c", "C"):
                    for d in scope.trails.values():
                        d.clear()
                    scope.peak = 0.0
            if payload is not None:
                scope.update(payload)
                if auto and scope.peak > scope.max_range * 0.92:
                    scope.max_range = math.ceil(scope.peak * 1.15 / 250) * 250
            size = shutil.get_terminal_size(size)
            w = max(30, size.columns - 1)
            h = max(8, size.lines - 6)
            body = draw(scope, w, h, nice_rings(scope.max_range))
            sys.stdout.write(HOME + "\n".join(body + panel(scope, w)) + ESC + "J")
            sys.stdout.flush()
            if args.frames and scope.frames >= args.frames:
                break
            if args.replay and payload is not None and args.speed > 0:
                time.sleep(0.09 / args.speed)
    except (KeyboardInterrupt, BrokenPipeError):
        pass
    finally:
        keys.__exit__()
        sys.stdout.write(SHOW + RESET)
        if not args.no_alt:
            sys.stdout.write(ALT_OFF)
        sys.stdout.flush()
        if pid is not None:
            stop(pid, fd)
        print(f"{scope.frames} frames", file=sys.stderr)


if __name__ == "__main__":
    main()
