#!/usr/bin/env python3
"""Live RD-03D multi-target decode from a sigrok logic analyzer capture.

Streams sigrok-cli's UART decoder continuously and prints targets as they
arrive.  Same frame format as parse_rd03d.py:

Frame: AA FF 03 00 | 3 x 8-byte target | 55 CC   (30 bytes)
"""
import argparse, math, os, pty, re, select, signal, sys, time

HEAD = bytes([0xAA, 0xFF, 0x03, 0x00])
TAIL = bytes([0x55, 0xCC])
FRAME = 30
BYTE_RE = re.compile(rb"\b([0-9A-Fa-f]{2})\s*$")


def signed(lo, hi):
    mag = ((hi & 0x7F) << 8) | lo
    return mag if hi & 0x80 else -mag


def targets(payload):
    for i in range(3):
        b = payload[i * 8:(i + 1) * 8]
        x, y = signed(b[0], b[1]), signed(b[2], b[3])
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


def spawn(args):
    """Run sigrok-cli under a pty so its stdout stays line buffered."""
    cmd = [
        args.sigrok, "-d", args.device,
        "-c", f"samplerate={args.samplerate}",
        "--channels", args.channel,
        "--continuous",
        "-P", f"uart:rx={args.channel}:baudrate={args.baud}",
        "-A", "uart=rx-data",
    ]
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(cmd[0], cmd)
        os._exit(127)
    return pid, fd, cmd


def stop(pid, fd):
    """Shut sigrok-cli down and make sure the USB device is released."""
    try:
        os.close(fd)
    except OSError:
        pass
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
        try:
            os.kill(pid, sig)
        except OSError:
            return
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline:
            try:
                if os.waitpid(pid, os.WNOHANG)[0] == pid:
                    return
            except OSError:
                return
            time.sleep(0.05)


def bytes_from_fd(fd, tick=1.0):
    """Yield sensor bytes scraped from sigrok's annotations.

    Yields None whenever `tick` seconds pass with no data, so a caller with a
    display can keep repainting while the sensor is quiet.
    """
    tail = b""
    while True:
        r, _, _ = select.select([fd], [], [], tick)
        if not r:
            yield None
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return
        if not chunk:
            return
        tail += chunk
        lines = tail.split(b"\n")
        tail = lines.pop()
        for ln in lines:
            m = BYTE_RE.search(ln.strip())
            if m:
                yield int(m.group(1), 16)


def bytes_from_text(fileobj):
    """Yield sensor bytes from a saved sigrok dump (for --replay)."""
    for ln in fileobj:
        m = BYTE_RE.search(ln.strip().encode() if isinstance(ln, str) else ln.strip())
        if m:
            yield int(m.group(1), 16)


def iter_frames(byte_iter):
    """Resync on AA FF 03 00 ... 55 CC and yield 24-byte payloads.

    Passes None ticks straight through from the byte source.
    """
    buf = bytearray()
    for b in byte_iter:
        if b is None:
            yield None
            continue
        buf.append(b)
        while True:
            i = buf.find(HEAD)
            if i < 0:
                del buf[:max(0, len(buf) - 3)]
                break
            if len(buf) - i < FRAME:
                del buf[:i]
                break
            if bytes(buf[i + 28:i + 30]) != TAIL:
                del buf[:i + 1]
                continue
            yield bytes(buf[i + 4:i + 28])
            del buf[:i + FRAME]


def render(frame, n, fps, plot_width):
    parts = []
    for t_i, t in enumerate(targets(frame), 1):
        if t:
            parts.append(f"T{t_i} {t['dist']:5.0f}mm {t['angle']:+6.1f}deg "
                         f"{t['speed']:+4d}cm/s")
    body = "  |  ".join(parts) if parts else "no targets"
    line = f"[{n:5d}] {fps:4.1f}fps  {body}"
    if plot_width:
        line += "  " + bar(frame, plot_width)
    return line


def bar(frame, width):
    """One-line left/right map of target bearing across +/-60 deg."""
    cells = ["."] * width
    for t_i, t in enumerate(targets(frame), 1):
        if t:
            pos = int((t["angle"] + 60) / 120 * (width - 1))
            if 0 <= pos < width:
                cells[pos] = str(t_i)
    return "[" + "".join(cells) + "]"


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--channel", default="D0", help="logic channel the sensor TX is on")
    p.add_argument("--baud", type=int, default=256000)
    p.add_argument("--samplerate", default="8m",
                   help="needs >= ~30x baud for clean decode")
    p.add_argument("--device", default="fx2lafw")
    p.add_argument("--sigrok", default="sigrok-cli")
    p.add_argument("--plot", type=int, default=41, metavar="WIDTH",
                   help="width of the bearing map, 0 to disable")
    p.add_argument("--raw", action="store_true", help="also dump frame hex")
    args = p.parse_args()

    pid, fd, cmd = spawn(args)
    print(" ".join(cmd), file=sys.stderr)
    print(f"listening on {args.channel} at {args.baud} baud, Ctrl-C to stop\n",
          file=sys.stderr)

    n = 0
    last = time.monotonic()
    fps = 0.0
    try:
        for frame in iter_frames(bytes_from_fd(fd)):
            if frame is None:
                continue
            now = time.monotonic()
            dt = now - last
            last = now
            if dt > 0:
                fps = 0.8 * fps + 0.2 * (1 / dt) if fps else 1 / dt
            n += 1
            print(render(frame, n, fps, args.plot), flush=True)
            if args.raw:
                print("        " + frame.hex(" "), flush=True)
    except (KeyboardInterrupt, BrokenPipeError):
        pass
    finally:
        stop(pid, fd)
        print(f"\n{n} frames decoded", file=sys.stderr)


if __name__ == "__main__":
    main()
