import { test } from "node:test";
import assert from "node:assert/strict";
import { frame, FrameParser, decode } from "../tools/c1001/protocol.js";

const d = (con, cmd, data) => decode({ con, cmd, data });

test("frame matches the manual's worked example (presence query)", () => {
  assert.deepEqual([...frame(0x80, 0x81)], [0x53, 0x59, 0x80, 0x81, 0x00, 0x01, 0x0f, 0xbd, 0x54, 0x43]);
});

test("parser splits frames, skips junk and frames with a bad checksum", () => {
  const got = [];
  const p = new FrameParser((f) => got.push(f));
  const bad = Buffer.from(frame(0x80, 0x03, [0x05])); bad[7] ^= 0xff;
  const stream = Buffer.concat([Buffer.from("ets Jun 8 2016 boot\r\n"), frame(0x80, 0x81, [1]), bad, frame(0x80, 0x84, [0x00, 0x47])]);
  for (let i = 0; i < stream.length; i += 5) p.push(stream.subarray(i, i + 5));   // arrives in pieces
  assert.deepEqual(got.map((f) => [f.con, f.cmd, f.data]), [[0x80, 0x81, [1]], [0x80, 0x84, [0x00, 0x47]]]);
  assert.ok(p.dropped > 0);
});

test("reports and query replies decode to the same field", () => {
  assert.equal(d(0x80, 0x81, [1]).value, true);
  assert.equal(d(0x80, 0x01, [0]).value, false);
  assert.equal(d(0x80, 0x82, [2]).value, "active");
  assert.equal(d(0x80, 0x84, [0x00, 0x47]).value, 71);
  assert.equal(d(0x02, 0xa8, [2]).value, "sleep");
  assert.equal(d(0x84, 0x01, [1]).value, "in bed");
  assert.equal(d(0x84, 0x82, [2]).value, "awake");
});

test("frames captured from the sensor on 2026-10-28 are all labelled", () => {
  assert.equal(d(0x02, 0xa2, [...Buffer.from("0.0.1\0\0\0")]).value, "0.0.1");
  assert.equal(d(0x02, 0xa3, [...Buffer.from("R60A\0")]).value, "R60A");
  assert.equal(d(0x05, 0x01, [0x0f]).field, "initDone");
  assert.equal(d(0x81, 0x01, [4]).value, "none");
  assert.equal(d(0x85, 0x05, [0x80, 0x80, 0x80, 0x80, 0x80]).field, "heartWave");
  assert.equal(d(0x84, 0x15, [0x3c]).value, 60);
  assert.equal(d(0x06, 0x82, [0x00, 0xf0]).value, 240);   // the manual's default install height
});

test("position uses the manual's sign-magnitude encoding", () => {
  assert.deepEqual(d(0x80, 0x05, [0x00, 0x25, 0x00, 0x3c, 0x00, 0x00]).value, { x: 37, y: 60, z: 0 });
  assert.equal(d(0x80, 0x05, [0x80, 0x3a, 0x00, 0x04, 0x00, 0x00]).value.x, -58);   // captured
});

test("unknown commands are left raw", () => {
  assert.equal(d(0x99, 0x01, [1]), null);
});
