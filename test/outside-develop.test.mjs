// A photo's warp as edits made outside Develop leave it: Paste Settings and
// presets applied in the Library, after a thumbnail or an export of the photo
// already asked for its field, and virtual copies, whose history is the steps
// of the photo they were made from. A fresh import of persistence.ts (a query
// on its path) stands in for an app reload, as in history.test.mjs.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initRuntime } from "../src/runtime.ts";
import { ENABLED_PARAM, FIELD_OWNER_PARAM, FIELD_REV_PARAM } from "../src/warp-stage.ts";
import * as field from "../src/field.ts";

const state = {
  photoId: null,
  paramBag: {},
  history: [],
  historyIndex: 0,
  setDynParams(patch) {
    state.paramBag = { ...state.paramBag, ...patch };
  },
  async commitEdit(label) {
    state.history = [...state.history.slice(0, state.historyIndex + 1), { label, paramBag: { ...state.paramBag } }];
    state.historyIndex = state.history.length - 1;
  },
};
const catalog = { photos: [] };
const disk = new Map();
const notices = [];
const drops = [];

initRuntime({
  react: {},
  stores: {
    useDevelopStore: { getState: () => state },
    useCatalogStore: { getState: () => catalog },
  },
  setStageTexture() {},
  dropStageTextureVariants(_stage, _key, variant) {
    drops.push(variant);
  },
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** persistence.ts as a freshly started app has it, showing the open photo. */
const reload = async () => {
  const p = await import(`../src/persistence.ts?outside=${++loads}`);
  field.clear();
  p.sync();
  await settle();
  return p;
};

function stroke(at, du) {
  const buf = field.getField().slice();
  buf[at * 4] += du;
  field.setFrom(buf);
}

/** Open `photoId` in Develop at step `index` of `history`. */
async function open(p, photoId, history, index = history.length - 1) {
  state.photoId = photoId;
  state.history = history.map((s) => ({ ...s, paramBag: { ...s.paramBag } }));
  state.historyIndex = index;
  state.paramBag = { ...history[index].paramBag };
  p.sync();
  await settle();
}

async function undoTo(p, index) {
  state.historyIndex = index;
  state.paramBag = { ...state.history[index].paramBag };
  p.sync();
  await settle();
}

/** Warp photo `photoId` with one stroke per entry of `strokes` ([texel, du]). */
async function warp(p, photoId, strokes) {
  await open(p, photoId, [{ label: "Original", paramBag: {} }]);
  for (const [at, du] of strokes) {
    stroke(at, du);
    await p.commit("Warp");
  }
  return state.history.map((s) => ({ ...s, paramBag: { ...s.paramBag } }));
}

const du = (at) => field.getField()[at * 4];
const near = (v, want) => v !== undefined && Math.abs(v - want) < 1e-3;
const editState = (photoId, stack) => ({ photoId, stack, currentIndex: stack.length - 1 });

beforeEach(() => {
  disk.clear();
  notices.length = 0;
  drops.length = 0;
  catalog.photos = [{ id: "A" }, { id: "B" }, { id: "M" }, { id: "C", copyOf: "M" }, { id: "D", copyOf: "M" }];
  state.photoId = null;
  state.paramBag = {};
  state.history = [];
  state.historyIndex = 0;
});

test("a thumbnail drawn before a Library paste is drawn again without the photo's old warp", async () => {
  const p = await reload();
  const own = await warp(p, "B", [[3, 0.2]]);
  const ownBag = own.at(-1).paramBag;
  const pasted = (await warp(p, "A", [[5, 0.1]])).at(-1).paramBag;
  assert.ok(near((await p.fieldFor("B", ownBag))?.[3 * 4], 0.2), "B's thumbnail draws its own warp");

  drops.length = 0;
  await p.edited(editState("B", [...own, { label: "Paste Settings", paramBag: pasted }]));
  assert.deepEqual(drops, ["B"], "the field made for B's thumbnail is let go");
  assert.equal(await p.fieldFor("B", pasted), null, "and made again without a warp");
});

test("a Library preset that carries the warp of the photo it was saved from lets go of the field it replaces", async () => {
  const p = await reload();
  const own = await warp(p, "B", [[3, 0.2]]);
  const ownBag = own.at(-1).paramBag;
  await open(p, "A", [{ label: "Original", paramBag: {} }]);
  await p.fieldFor("B", ownBag);

  const preset = { [ENABLED_PARAM]: 0, [FIELD_REV_PARAM]: 0, [FIELD_OWNER_PARAM]: "A" };
  drops.length = 0;
  await p.edited(editState("B", [...own, { label: "Preset", paramBag: { ...ownBag, ...preset } }]));
  assert.deepEqual(drops, ["B"]);
  assert.equal(await p.fieldFor("B", { ...ownBag, ...preset }), null);
});

test("an edit outside Develop that leaves a photo's warp as it was keeps its field", async () => {
  const p = await reload();
  const own = await warp(p, "B", [[3, 0.2]]);
  const ownBag = own.at(-1).paramBag;
  await open(p, "A", [{ label: "Original", paramBag: {} }]);
  await p.fieldFor("B", ownBag);

  drops.length = 0;
  await p.edited(editState("B", [...own, { label: "Exposure", paramBag: { ...ownBag, "other.ext.amount": 2 } }]));
  assert.deepEqual(drops, []);
});

test("an edit of the open photo is left to Develop, which already shows it", async () => {
  const p = await reload();
  const own = await warp(p, "B", [[3, 0.2]]);
  drops.length = 0;
  await p.edited(editState("B", [...own, { label: "Paste Settings", paramBag: {} }]));
  assert.deepEqual(drops, []);
});

test("a virtual copy shows the warp it was made with, in Develop and in its thumbnails", async () => {
  const p = await reload();
  const master = await warp(p, "M", [[3, 0.1], [7, 0.2]]);

  const after = await reload();
  await open(after, "C", master);
  assert.ok(near(du(3), 0.1) && near(du(7), 0.2), "the copy shows the master's warp");
  await undoTo(after, 1);
  assert.ok(near(du(3), 0.1), "undoing on the copy shows the master's earlier step");
  assert.equal(du(7), 0);
  assert.deepEqual(notices, []);

  const fresh = await reload();
  const thumb = await fresh.fieldFor("D", master.at(-1).paramBag);
  assert.ok(near(thumb?.[3 * 4], 0.1) && near(thumb?.[7 * 4], 0.2), "a copy never opened draws it too");
});

test("a new warp on the master after an undo keeps the steps its virtual copies name", async () => {
  const p = await reload();
  const master = await warp(p, "M", [[3, 0.1], [7, 0.2]]);
  await undoTo(p, 1);
  stroke(9, 0.3);
  await p.commit("Warp");

  const after = await reload();
  await open(after, "C", master);
  assert.ok(near(du(7), 0.2), "the copy still shows the step the master undid");
  assert.deepEqual(notices, []);
});

test("a stroke on a virtual copy builds on the warp it was made with and stays the copy's", async () => {
  const p = await reload();
  const master = await warp(p, "M", [[3, 0.1]]);
  await open(p, "C", master);
  stroke(8, 0.3);
  await p.commit("Warp");
  assert.equal(state.paramBag[FIELD_OWNER_PARAM], "C");

  const after = await reload();
  const thumb = await after.fieldFor("C", state.paramBag);
  assert.ok(near(thumb?.[3 * 4], 0.1) && near(thumb?.[8 * 4], 0.3));
  const masterThumb = await after.fieldFor("M", master.at(-1).paramBag);
  assert.equal(masterThumb?.[8 * 4], 0, "the master keeps its own warp");
});

test("a copy's step that names the same number as one of the master's shows the right one", async () => {
  const p = await reload();
  const master = await warp(p, "M", [[3, 0.1]]);

  const copySession = await reload();
  await open(copySession, "C", master);
  stroke(8, 0.3);
  await copySession.commit("Warp");
  const copyHistory = state.history.map((s) => ({ ...s, paramBag: { ...s.paramBag } }));

  state.photoId = null;
  const masterSession = await reload();
  await open(masterSession, "M", master);
  stroke(5, 0.4);
  await masterSession.commit("Warp");
  const later = { ...state.paramBag };
  assert.equal(later[FIELD_REV_PARAM], copyHistory.at(-1).paramBag[FIELD_REV_PARAM], "both made the same number");

  const after = await reload();
  await open(after, "C", [...copyHistory, { label: "Paste Settings", paramBag: later }]);
  assert.ok(near(du(5), 0.4) && du(8) === 0, "the pasted master step, not the copy's own");
  await undoTo(after, copyHistory.length - 1);
  assert.ok(near(du(8), 0.3) && du(5) === 0, "the copy's own step");
});

test("settings pasted from an unrelated photo still carry no warp", async () => {
  const p = await reload();
  const pasted = (await warp(p, "A", [[5, 0.1]])).at(-1).paramBag;
  const after = await reload();
  await open(after, "C", [{ label: "Original", paramBag: {} }, { label: "Paste Settings", paramBag: pasted }]);
  assert.equal(field.isEmpty(), true);
  assert.equal(await after.fieldFor("D", pasted), null);
  assert.deepEqual(notices, []);
});

test("a copy's step from the master that can't be read names the master's warp, not the copy's", async () => {
  const p = await reload();
  const master = await warp(p, "M", [[3, 0.1]]);
  disk.set(`M|warpField-r${master.at(-1).paramBag[FIELD_REV_PARAM]}`, new Uint8Array(500).fill(7));

  state.photoId = null;
  const after = await reload();
  await open(after, "C", master);
  assert.equal(field.isEmpty(), true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].tone, "warning");
  assert.equal(
    notices[0].message,
    "Couldn't read the warp this step takes from the master photo, so it's showing without it. A new warp stroke makes a warp of this photo's own and leaves the master's as it is.",
  );
});

test("a master's step from a virtual copy that can't be read names the copy's warp", async () => {
  const p = await reload();
  const master = await warp(p, "M", [[3, 0.1]]);
  await open(p, "C", master);
  stroke(8, 0.3);
  await p.commit("Warp");
  const copyBag = { ...state.paramBag };
  disk.set(`C|warpField-r${copyBag[FIELD_REV_PARAM]}`, new Uint8Array(500).fill(7));

  state.photoId = null;
  const after = await reload();
  await open(after, "M", [...master, { label: "Paste Settings", paramBag: copyBag }]);
  assert.equal(field.isEmpty(), true);
  assert.equal(notices.length, 1);
  assert.equal(
    notices[0].message,
    "Couldn't read the warp this step takes from a virtual copy of this photo, so it's showing without it. A new warp stroke makes a warp of this photo's own and leaves the copy's as it is.",
  );
});
