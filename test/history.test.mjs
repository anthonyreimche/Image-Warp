// The warp's place in the photo's history, saved to disk: clearing it, undoing
// and redoing it, and an app reload in between, keep the field each step
// shows, for the open photo and for its thumbnails and exports. A fresh import
// of persistence.ts (a query on its path) stands in for an app reload: it
// forgets everything it held in memory, and only the disk is left.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initRuntime } from "../src/runtime.ts";
import { ENABLED_PARAM, FIELD_REV_PARAM } from "../src/warp-stage.ts";
import * as field from "../src/field.ts";
import { legacyBytes } from "./legacy-v1.mjs";

const state = {
  photoId: "P",
  paramBag: {},
  history: [],
  historyIndex: 0,
  setDynParams(patch) {
    state.paramBag = { ...state.paramBag, ...patch };
  },
  setDynParam(key, value) {
    state.paramBag = { ...state.paramBag, [key]: value };
  },
  async commitEdit(label, options) {
    state.history = [
      ...state.history.slice(0, state.historyIndex + 1),
      { label, detail: options?.detail, paramBag: { ...state.paramBag } },
    ];
    state.historyIndex = state.history.length - 1;
  },
};
const disk = new Map();
const notices = [];

initRuntime({
  react: {},
  stores: { useDevelopStore: { getState: () => state }, useCatalogStore: { getState: () => ({ photos: [] }) } },
  setStageTexture() {},
  dropStageTextureVariants() {},
  develop: {
    putPhotoData(key, data, photoId) {
      const at = `${photoId ?? state.photoId}|${key}`;
      if (data) disk.set(at, data.slice());
      else disk.delete(at);
    },
    getPhotoData: (key, photoId) => Promise.resolve(disk.get(`${photoId ?? state.photoId}|${key}`) ?? null),
  },
  ui: {
    notify(notice) {
      notices.push(notice);
      return { update() {}, close() {} };
    },
  },
  i18n: { t: (key) => key },
});

let loads = 0;
/** persistence.ts as a freshly started app has it. */
const reload = async () => {
  const p = await import(`../src/persistence.ts?reload=${++loads}`);
  field.clear();
  p.sync();
  await settle();
  return p;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Warp the field by `du` at texel `at`, as a stroke ending would leave it. */
function stroke(at, du) {
  const buf = field.getField().slice();
  buf[at * 4] += du;
  field.setFrom(buf);
}

async function undoTo(p, index) {
  state.historyIndex = index;
  state.paramBag = { ...state.history[index].paramBag };
  p.sync();
  await settle();
}

const du = (at) => field.getField()[at * 4];

beforeEach(() => {
  disk.clear();
  state.photoId = "P";
  state.paramBag = {};
  state.history = [{ label: "Original", paramBag: {} }];
  state.historyIndex = 0;
  notices.length = 0;
});

test("each step says what it did, in place of the field's revision numbers", async () => {
  const p = await reload();
  stroke(5, 0.1);
  await p.commit("Warp");
  await p.clearWarp();
  assert.deepEqual(
    state.history.map((h) => [h.label, h.detail]),
    [
      ["Original", undefined],
      ["Warp", "Brush stroke"],
      ["Clear warp", "Warp cleared"],
    ],
  );
});

test("undoing Clear warp brings the warp back, still there after a reload", async () => {
  const p = await reload();
  stroke(5, 0.1);
  await p.commit("Warp");
  await p.clearWarp();
  assert.equal(du(5), 0);
  await undoTo(p, 1);
  assert.ok(Math.abs(du(5) - 0.1) < 1e-3, "the undo shows the warp");

  const after = await reload();
  assert.ok(Math.abs(du(5) - 0.1) < 1e-3, "the reloaded photo shows its warp");
  const thumb = await after.fieldFor("P");
  assert.ok(thumb && Math.abs(thumb[5 * 4] - 0.1) < 1e-3, "its thumbnails and exports draw the warp too");
});

test("Reset to defaults keeps the warp's file, so its undo survives a reload", async () => {
  const p = await reload();
  stroke(9, 0.2);
  await p.commit("Warp");
  await p.clearWarp();
  const cleared = await reload();
  assert.equal(du(9), 0, "the cleared photo shows no warp after a reload");
  assert.equal(await cleared.fieldFor("P"), null, "nor do its thumbnails");
  await undoTo(cleared, 1);
  assert.ok(Math.abs(du(9) - 0.2) < 1e-3);
});

test("after a reload, undoing one stroke keeps the strokes before it", async () => {
  const p = await reload();
  stroke(3, 0.1);
  await p.commit("Warp");
  stroke(7, 0.2);
  await p.commit("Warp");

  const after = await reload();
  assert.ok(Math.abs(du(3) - 0.1) < 1e-3 && Math.abs(du(7) - 0.2) < 1e-3, "both strokes after the reload");
  await undoTo(after, 1);
  assert.ok(Math.abs(du(3) - 0.1) < 1e-3, "the first stroke stays");
  assert.equal(du(7), 0, "the undone one goes");

  stroke(11, 0.3);
  await after.commit("Warp");
  assert.ok(Math.abs(du(3) - 0.1) < 1e-3, "a new stroke builds on what the step showed");

  const thumb = await (await reload()).fieldFor("P");
  assert.ok(Math.abs(thumb[3 * 4] - 0.1) < 1e-3 && thumb[7 * 4] === 0 && Math.abs(thumb[11 * 4] - 0.3) < 1e-3);
});

test("redo after a reload shows the redone stroke", async () => {
  const p = await reload();
  stroke(3, 0.1);
  await p.commit("Warp");
  stroke(7, 0.2);
  await p.commit("Warp");
  const after = await reload();
  await undoTo(after, 1);
  await undoTo(after, 2);
  assert.ok(Math.abs(du(7) - 0.2) < 1e-3);
});

test("undoing to the photo's Original after a reload leaves its thumbnails unwarped", async () => {
  const p = await reload();
  stroke(3, 0.1);
  await p.commit("Warp");
  const after = await reload();
  await undoTo(after, 0);
  assert.equal(du(3), 0);
  assert.equal(await (await reload()).fieldFor("P"), null);
});

test("Clear warp on a photo with no warp adds no step", async () => {
  const p = await reload();
  await p.clearWarp();
  assert.equal(state.history.length, 1);
  stroke(2, 0.1);
  await p.commit("Warp");
  await p.clearWarp();
  await p.clearWarp();
  assert.deepEqual(state.history.map((s) => s.label), ["Original", "Warp", "Clear warp"]);
  assert.equal(state.paramBag[ENABLED_PARAM], 0);
});

test("a stroke that undoes a redo branch lets that branch's saved steps go", async () => {
  const p = await reload();
  stroke(3, 0.1);
  await p.commit("Warp");
  stroke(7, 0.2);
  await p.commit("Warp");
  const dropped = state.history[2].paramBag[FIELD_REV_PARAM];
  await undoTo(p, 1);
  stroke(9, 0.3);
  await p.commit("Warp");
  const kept = [...disk.keys()].filter((k) => k.startsWith("P|"));
  assert.equal(kept.some((k) => k.endsWith(`-r${dropped}`)), false, "the undone stroke's file is gone");
  assert.equal(kept.length, 3, "the current field and the two steps in the history");
});

/** A photo warped with Image Warp 1.2.0 or earlier: two Warp steps, and only
 *  the field of the last one saved, in the current field's file. */
function legacyPhoto() {
  state.history = [
    { label: "Original", paramBag: {} },
    { label: "Warp", paramBag: { [FIELD_REV_PARAM]: 1, [ENABLED_PARAM]: 1 } },
    { label: "Warp", paramBag: { [FIELD_REV_PARAM]: 2, [ENABLED_PARAM]: 1 } },
  ];
  state.historyIndex = 2;
  state.paramBag = { ...state.history[2].paramBag };
  disk.set("P|warpField", legacyBytes(2, { 3: 0.25, 7: 0.5 }));
}

test("a warp saved by Image Warp 1.2.0 survives undoing to Original and a reload", async () => {
  legacyPhoto();
  const p = await reload();
  assert.equal(du(7), 0.5, "the upgraded photo shows its warp");
  await undoTo(p, 0);
  assert.equal(du(7), 0);

  const after = await reload();
  await undoTo(after, 2);
  assert.equal(du(3), 0.25, "redoing to the last Warp step brings its warp back");
  assert.equal(du(7), 0.5);
  await undoTo(after, 1);
  assert.equal(du(7), 0.5, "an earlier step from 1.2.0 shows the last warp 1.2.0 saved");
  assert.deepEqual(notices, []);
});

test("a warp file that can't be read, with no step file to fall back on, says so", async () => {
  state.history = [
    { label: "Original", paramBag: {} },
    { label: "Warp", paramBag: { [FIELD_REV_PARAM]: 27, [ENABLED_PARAM]: 1 } },
  ];
  state.historyIndex = 1;
  state.paramBag = { ...state.history[1].paramBag };
  disk.set("P|warpField", new Uint8Array(100));
  await reload();
  assert.equal(field.isEmpty(), true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].tone, "warning");
  assert.equal(
    notices[0].message,
    "Couldn't read the warp saved with this photo, so it's showing without it. A new warp stroke replaces the saved one.",
  );
});

test("a step whose own file survives recovers it without a notice when the current field is gone", async () => {
  const p = await reload();
  stroke(4, 0.1);
  await p.commit("Warp");
  disk.delete("P|warpField");
  await reload();
  assert.ok(Math.abs(du(4) - 0.1) < 1e-3);
  assert.deepEqual(notices, []);
});

test("a step that turned the warp off needs no file and raises no notice", async () => {
  state.history = [
    { label: "Original", paramBag: {} },
    { label: "Clear Warp", paramBag: { [FIELD_REV_PARAM]: 4, [ENABLED_PARAM]: 0 } },
  ];
  state.historyIndex = 1;
  state.paramBag = { ...state.history[1].paramBag };
  await reload();
  assert.equal(field.isEmpty(), true);
  assert.deepEqual(notices, []);
});

test("a new stroke that replaces the 1.2.0 steps lets their kept field go", async () => {
  legacyPhoto();
  const p = await reload();
  assert.equal(disk.has("P|warpField-legacy"), true, "the 1.2.0 field is kept on its own");
  await undoTo(p, 0);
  stroke(9, 0.1);
  await p.commit("Warp");
  assert.equal(disk.has("P|warpField-legacy"), false);
});

/** Open photo `photoId` with `bag` pasted onto it as its last step, the way
 *  Paste Settings and a virtual copy's inherited edits leave it. */
async function openPasted(photoId, bag) {
  state.photoId = photoId;
  state.history = [
    { label: "Original", paramBag: {} },
    { label: "Paste Settings", paramBag: { ...bag } },
  ];
  state.historyIndex = 1;
  state.paramBag = { ...bag };
  return reload();
}

test("settings pasted from a warped photo carry no warp and raise no notice", async () => {
  const p = await reload();
  stroke(5, 0.1);
  await p.commit("Warp");
  const after = await openPasted("B", state.paramBag);
  assert.equal(field.isEmpty(), true, "the pasted photo shows no warp");
  assert.deepEqual(notices, []);
  assert.equal(await after.fieldFor("B"), null, "nor do its thumbnails");
});

test("settings pasted from a photo an earlier version warped raise no notice", async () => {
  await openPasted("B", { [FIELD_REV_PARAM]: 7, [ENABLED_PARAM]: 1 });
  assert.equal(field.isEmpty(), true);
  assert.deepEqual(notices, []);
});

test("a pasted warp never shows the photo's own step that has the same number", async () => {
  state.photoId = "B";
  const own = await reload();
  stroke(3, 0.2);
  await own.commit("Warp");
  const ownBag = { ...state.paramBag };
  state.photoId = "A";
  state.history = [{ label: "Original", paramBag: {} }];
  state.historyIndex = 0;
  state.paramBag = {};
  const a = await reload();
  stroke(5, 0.1);
  await a.commit("Warp");
  assert.equal(state.paramBag[FIELD_REV_PARAM], ownBag[FIELD_REV_PARAM], "both photos' steps share a number");
  const pasted = { ...state.paramBag };

  state.photoId = "B";
  state.history = [
    { label: "Original", paramBag: {} },
    { label: "Warp", paramBag: ownBag },
    { label: "Paste Settings", paramBag: pasted },
  ];
  state.historyIndex = 2;
  state.paramBag = { ...pasted };
  const b = await reload();
  assert.equal(field.isEmpty(), true, "the pasted step shows no warp");
  assert.equal(await b.fieldFor("B"), null);
  await undoTo(b, 1);
  assert.ok(Math.abs(du(3) - 0.2) < 1e-3, "undoing the paste shows the photo's own warp");
  await undoTo(b, 2);
  assert.equal(field.isEmpty(), true, "redoing the paste hides it again");
  assert.deepEqual(notices, []);
});

test("a stroke after a paste warps from nothing and keeps the photo's own earlier steps", async () => {
  const a = await reload();
  stroke(5, 0.1);
  await a.commit("Warp");
  const b = await openPasted("B", state.paramBag);
  stroke(8, 0.3);
  await b.commit("Warp");
  assert.equal(du(5), 0);
  assert.ok(Math.abs(du(8) - 0.3) < 1e-3);
  const thumb = await (await reload()).fieldFor("B");
  assert.ok(thumb && thumb[5 * 4] === 0 && Math.abs(thumb[8 * 4] - 0.3) < 1e-3);
  assert.deepEqual(notices, []);
});

test("the photo's own warp whose files are all gone still says so", async () => {
  const p = await reload();
  stroke(4, 0.1);
  await p.commit("Warp");
  for (const key of [...disk.keys()]) disk.delete(key);
  await reload();
  assert.equal(field.isEmpty(), true);
  assert.equal(notices.length, 1);
});

test("a thumbnail of a photo pasted onto, not opened since, draws no warp", async () => {
  state.photoId = "B";
  const own = await reload();
  stroke(3, 0.2);
  await own.commit("Warp");
  state.photoId = "A";
  state.history = [{ label: "Original", paramBag: {} }];
  state.historyIndex = 0;
  state.paramBag = {};
  const a = await reload();
  stroke(5, 0.1);
  await a.commit("Warp");
  const pasted = { ...state.paramBag };
  const fresh = await reload();
  assert.equal(await fresh.fieldFor("B", pasted), null);
});
