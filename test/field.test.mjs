// The brush against the field: a dab says whether it changed anything, so a
// stroke that leaves the field as it was adds no history step and doesn't
// switch the stage on.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as field from "../src/field.ts";
import { legacyBytes } from "./legacy-v1.mjs";

const dab = (tool, extra = {}) =>
  field.stamp({
    tool,
    cu: 0.5,
    cv: 0.5,
    rv: 0.1,
    aspect: 1,
    hardness: 0.5,
    density: 1,
    pressure: 1,
    flow: 0.05,
    dirU: 0,
    dirV: 0,
    ...extra,
  });

beforeEach(() => field.clear());

test("Restore, Smooth and Thaw on an unwarped photo change nothing", () => {
  for (const tool of ["reconstruct", "smooth", "thaw"]) {
    assert.equal(dab(tool), false, tool);
    assert.equal(field.isEmpty(), true, tool);
    assert.equal(field.hasWarp(), false, tool);
  }
});

test("a push without motion changes nothing; with motion it warps", () => {
  assert.equal(dab("push"), false);
  assert.equal(field.isEmpty(), true);
  assert.equal(dab("push", { dirU: 0.01 }), true);
  assert.equal(field.hasWarp(), true);
});

test("Freeze marks the field without warping it", () => {
  assert.equal(dab("freeze"), true);
  assert.equal(field.isEmpty(), false);
  assert.equal(field.hasWarp(), false);
});

test("a field restored to none is empty again", () => {
  dab("pucker");
  assert.equal(field.hasWarp(), true);
  for (let i = 0; i < 400; i++) dab("reconstruct", { flow: 1 });
  assert.equal(field.hasWarp(), false);
  assert.equal(field.isEmpty(), true);
});

test("a field warped in one spot saves to a small file and reads back exactly", () => {
  dab("pucker");
  const before = field.getField().slice();
  const bytes = field.serialize(12);
  assert.ok(bytes.length < 40_000, `${bytes.length} bytes`);
  field.clear();
  const parsed = field.parse(bytes);
  assert.equal(parsed.rev, 12);
  field.setFrom(parsed.buf);
  const again = field.serialize(12);
  assert.deepEqual(field.parse(again).buf, parsed.buf);
  for (let i = 0; i < before.length; i++) {
    assert.ok(Math.abs(parsed.buf[i] - before[i]) <= Math.abs(before[i]) * 1e-3 + 1e-7, `texel value ${i}`);
  }
});

test("an unwarped field saves to a file of a few bytes", () => {
  assert.ok(field.serialize(1).length < 64);
  assert.equal(field.parse(field.serialize(1)).buf.every((v) => v === 0), true);
});

test("a field saved by Image Warp 1.2.0 still reads", () => {
  const parsed = field.parse(legacyBytes(9, { 0: 0.25, 5: 0.5 }));
  assert.equal(parsed.rev, 9);
  assert.equal(parsed.buf[0], 0.25);
  assert.equal(parsed.buf[5 * 4], 0.5);
});

test("a cut-short or garbled file reads as none", () => {
  dab("pucker");
  const bytes = field.serialize(3);
  assert.equal(field.parse(bytes.subarray(0, bytes.length - 5)), null);
  assert.equal(field.parse(new Uint8Array(100)), null);
  const garbled = bytes.slice();
  garbled[14] = 0xff;
  garbled[15] = 0xff;
  assert.equal(field.parse(garbled), null);
});
