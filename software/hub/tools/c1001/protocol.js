// DFRobot C1001 (SEN0623) serial protocol, 115200 8N1:
//   53 59 <con> <cmd> <len hi> <len lo> <data...> <sum> 54 43     sum = low byte of all bytes before it
// A query sends the single data byte 0x0F; the reply echoes con/cmd. The sensor also reports on its own.
//
// Sources: MicRadar R60ABD1 user manual v3.1 (the radar module inside the C1001; covers sleep mode and
// the system/presence/heart/breath commands) and DFRobot_HumanDetection (fall-mode commands, mode
// switching, LEDs). Where neither gives a value's meaning or unit, it is shown raw and says so.

export const hex = (b) => b.toString(16).padStart(2, "0");

export function frame(con, cmd, data = [0x0f]) {
  const f = [0x53, 0x59, con, cmd, data.length >> 8, data.length & 0xff, ...data];
  f.push(f.reduce((a, b) => a + b, 0) & 0xff, 0x54, 0x43);
  return Buffer.from(f);
}

// Splits a byte stream into frames. Junk between frames (boot messages, noise) is skipped.
export class FrameParser {
  constructor(onFrame) { this.onFrame = onFrame; this.buf = Buffer.alloc(0); this.dropped = 0; }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const start = this.buf.indexOf(Buffer.from([0x53, 0x59]));
      if (start < 0) { this.#drop(Math.max(0, this.buf.length - 1)); return; }
      if (start > 0) this.#drop(start);
      if (this.buf.length < 9) return;
      const len = (this.buf[4] << 8) | this.buf[5];
      if (len > 256) { this.#drop(1); continue; }
      if (this.buf.length < 9 + len) return;
      const f = this.buf.subarray(0, 9 + len);
      const sum = f.subarray(0, 6 + len).reduce((a, b) => a + b, 0) & 0xff;
      if (sum !== f[6 + len] || f[7 + len] !== 0x54 || f[8 + len] !== 0x43) { this.#drop(1); continue; }
      this.onFrame({ con: f[2], cmd: f[3], data: [...f.subarray(6, 6 + len)] });
      this.#drop(9 + len);
    }
  }

  #drop(n) { this.dropped += n; this.buf = this.buf.subarray(n); }
}

// --- value decoders ---------------------------------------------------------------------------
const u8 = (d) => d[0];
const u16 = (d, i = 0) => (d[i] << 8) | d[i + 1];
const u32 = (d) => ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
// Manual: "the first 0 of 16-bit data means positive, and the first 1 means negative" (sign-magnitude).
const s16 = (d, i) => { const v = u16(d, i); return v & 0x8000 ? -(v & 0x7fff) : v; };
const bool = (d) => d[0] === 1;
const ascii = (d) => Buffer.from(d).toString("latin1").replace(/\0+$/, "");
const pick = (names) => (d) => (d[0] in names ? names[d[0]] : `unknown (${d[0]})`);
const raw = (d) => Buffer.from(d).toString("hex");
const onOff = (d) => (d[0] === 1 ? "on" : "off");

// [field, label, decode]. Registered under the report code and the query code (they differ per class).
const F = {};
function def(con, codes, field, label, decode) { for (const c of codes) F[`${hex(con)}:${hex(c)}`] = { field, label, decode }; }

// System
def(0x01, [0x01, 0x80], "heartbeat", "heartbeat", () => "ok");
def(0x01, [0x02], "reset", "reset", () => "acknowledged");
def(0x01, [0x03, 0x83], "ledPresence", "presence LED", onOff);           // DFRobot
def(0x01, [0x04, 0x84], "ledFall", "fall LED", onOff);                   // DFRobot
def(0x02, [0x01, 0xa1], "productModel", "product model", ascii);
def(0x02, [0x02, 0xa2], "productId", "product ID", ascii);
def(0x02, [0x03, 0xa3], "hardwareModel", "hardware model", ascii);
def(0x02, [0x04, 0xa4], "firmware", "firmware version", ascii);
def(0x02, [0x08, 0xa8], "mode", "work mode", pick({ 1: "fall", 2: "sleep" }));   // DFRobot
def(0x05, [0x01], "initDone", "initialisation complete", () => "yes");
def(0x05, [0x81], "initDone", "initialisation complete", (d) => (d[0] === 1 ? "yes" : "no"));
def(0x07, [0x07, 0x87], "inRange", "target in detection range", (d) => (d[0] === 1 ? "in range" : "out of range"));

// Presence (both modes)
def(0x80, [0x00, 0x80], "presenceFunction", "presence function", onOff);
def(0x80, [0x01, 0x81], "presence", "presence", bool);
def(0x80, [0x02, 0x82], "movement", "motion", pick({ 0: "none", 1: "still", 2: "active" }));
def(0x80, [0x03, 0x83], "bodyMovement", "activity 0–100", u8);
def(0x80, [0x04, 0x84], "distanceCm", "distance cm", (d) => u16(d));
def(0x80, [0x05, 0x85], "position", "position x/y/z cm", (d) => ({ x: s16(d, 0), y: s16(d, 2), z: s16(d, 4) }));
def(0x80, [0x0d, 0x8d], "seatedHorizontalDistance", "seated horizontal distance (unit undocumented)", (d) => u16(d));   // DFRobot
def(0x80, [0x0e, 0x8e], "motionHorizontalDistance", "motion horizontal distance (unit undocumented)", (d) => u16(d));   // DFRobot
def(0x80, [0x12, 0x92], "unattendedTime", "unattended time (unit undocumented)", u32);   // DFRobot

// Breathing (sleep mode)
def(0x81, [0x00, 0x80], "breathMonitoring", "breathing monitoring", bool);
def(0x81, [0x01, 0x81], "breathState", "breathing state", pick({ 1: "normal", 2: "too fast", 3: "too slow", 4: "none" }));
def(0x81, [0x02, 0x82], "breathRate", "breathing /min (0–35)", u8);
def(0x81, [0x05, 0x85], "breathWave", "breathing waveform", raw);
def(0x81, [0x0b, 0x8b], "slowBreathThreshold", "slow-breathing threshold /min", u8);

// Sleep (sleep mode)
def(0x84, [0x00, 0x80], "sleepMonitoring", "sleep monitoring", bool);
def(0x84, [0x01, 0x81], "bed", "bed", pick({ 0: "out of bed", 1: "in bed", 2: "none" }));
def(0x84, [0x02, 0x82], "sleepState", "sleep state", pick({ 0: "deep sleep", 1: "light sleep", 2: "awake", 3: "none" }));
def(0x84, [0x03, 0x83], "awakeMin", "awake time min", (d) => u16(d));
def(0x84, [0x04, 0x84], "lightSleepMin", "light sleep min", (d) => u16(d));
def(0x84, [0x05, 0x85], "deepSleepMin", "deep sleep min", (d) => u16(d));
def(0x84, [0x06, 0x86], "sleepScore", "sleep quality score 0–100", u8);
def(0x84, [0x0c, 0x8d], "sleepSummary", "sleep status (10-min summary)", (d) => ({
  present: d[0] === 1, sleepState: d[1], avgBreath: d[2], avgHeart: d[3], turnovers: d[4], largeMovePct: d[5], smallMovePct: d[6], apnea: d[7] }));
def(0x84, [0x0d, 0x8f], "sleepReport", "sleep quality report", raw);
def(0x84, [0x0e, 0x8e], "sleepAbnormal", "abnormal sleep", pick({ 0: "under 4 h", 1: "over 12 h", 2: "nobody for a long time", 3: "none" }));
def(0x84, [0x0f, 0x8c], "reportingMode", "reporting mode", u8);   // DFRobot
def(0x84, [0x10, 0x90], "sleepRating", "sleep quality rating", pick({ 0: "none", 1: "good", 2: "medium", 3: "poor" }));
def(0x84, [0x11, 0x91], "struggle", "struggling", pick({ 0: "none", 1: "normal", 2: "abnormal" }));
def(0x84, [0x12, 0x92], "unattendedState", "unoccupied timer", pick({ 0: "none", 1: "normal", 2: "abnormal" }));
def(0x84, [0x13, 0x93], "struggleSwitch", "struggle detection", onOff);
def(0x84, [0x14, 0x94], "unattendedSwitch", "unoccupied timer", onOff);
def(0x84, [0x15, 0x95], "unattendedMin", "unoccupied time limit min", u8);
def(0x84, [0x16, 0x96], "sleepEndMin", "sleep end delay min", u8);
def(0x84, [0x1a, 0x9a], "struggleSensitivity", "struggle sensitivity", pick({ 0: "low", 1: "medium", 2: "high" }));

// Heart rate (sleep mode)
def(0x85, [0x00, 0x80], "heartMonitoring", "heart-rate monitoring", bool);
def(0x85, [0x02, 0x82], "heartRate", "heart rate bpm (60–120)", u8);
def(0x85, [0x05, 0x85], "heartWave", "heart waveform", raw);

// Fall mode (DFRobot; value meanings and units not published)
def(0x83, [0x01, 0x81], "fallState", "fall state (raw)", u8);
def(0x83, [0x05, 0x85], "residency", "static residency state (raw)", u8);
def(0x83, [0x0a, 0x8a], "residencyTime", "static residency time (unit undocumented)", u32);
def(0x83, [0x0b, 0x8b], "residencySwitch", "static residency alarm", onOff);
def(0x83, [0x0c, 0x8c], "fallTime", "fall duration (unit undocumented)", u32);
def(0x83, [0x0d, 0x8d], "fallSensitivity", "fall sensitivity (raw)", u8);
def(0x83, [0x0e, 0x8e], "track", "track point (unit undocumented)", raw);
def(0x83, [0x0f, 0x8f], "heightTime", "height accumulated time (unit undocumented)", u32);
def(0x83, [0x10, 0x90], "autoHeight", "auto-measured height (unit undocumented)", (d) => u16(d));
def(0x83, [0x11, 0x91], "fallBreakHeight", "fall break height (unit undocumented)", (d) => u16(d));
def(0x83, [0x13, 0x93], "trackInterval", "track report interval (unit undocumented)", u32);
def(0x83, [0x14, 0x94], "trackReporting", "track reporting", onOff);
def(0x83, [0x15, 0x95], "heightRatioSwitch", "height ratio", onOff);
def(0x06, [0x01, 0x81], "installAngle", "install angle x/y/z", (d) => ({ x: u16(d, 0), y: u16(d, 2), z: u16(d, 4) }));
def(0x06, [0x02, 0x82], "installHeightCm", "install height cm", (d) => u16(d));

export function decode({ con, cmd, data }) {
  const f = F[`${hex(con)}:${hex(cmd)}`];
  if (!f) return null;
  try { return { field: f.field, label: f.label, value: f.decode(data) }; } catch { return null; }
}

// Asked for in rotation, per mode — only what that mode answers. Everything else arrives as reports.
export const POLL = {
  sleep: [[0x02, 0xa8], [0x80, 0x81], [0x80, 0x82], [0x80, 0x83], [0x80, 0x84], [0x85, 0x82], [0x81, 0x82],
          [0x81, 0x81], [0x84, 0x81], [0x84, 0x82], [0x85, 0x80], [0x81, 0x80]],
  fall: [[0x02, 0xa8], [0x80, 0x81], [0x80, 0x82], [0x80, 0x83], [0x83, 0x81], [0x83, 0x85], [0x06, 0x82]],
  unknown: [[0x02, 0xa8]],
};
