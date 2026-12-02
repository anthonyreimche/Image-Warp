// The overlay's tree for the held tool, drawn without a renderer: hooks are
// stubbed (state stays at its first value, effects don't run) and elements are
// plain objects, enough to see what the overlay hands the official ring and
// that it leaves pan and zoom to core.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initRuntime } from "../src/runtime.ts";
import { initStore, warpStore } from "../src/store.ts";
import { WarpOverlay } from "../src/Overlay.ts";
import { ENABLED_PARAM } from "../src/warp-stage.ts";
import * as field from "../src/field.ts";

const BrushCursor = () => null;

const rect = { x: 0, y: 0, w: 400, h: 300 };
const stubReact = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (v) => [v, () => {}],
  useRef: (v) => ({ current: v }),
  useEffect: () => {},
};

function fakeStore(init) {
  let state;
  const set = (partial) => void (state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) });
  state = init(set, () => state);
  const hook = (selector) => (selector ? selector(state) : state);
  hook.getState = () => state;
  hook.setState = set;
  return hook;
}

const steps = [];
let dev;

beforeEach(() => {
  steps.length = 0;
  field.clear();
  dev = fakeStore((set, get) => ({
    photoId: "p",
    paramBag: {},
    history: [],
    historyIndex: 0,
    setDynParam: (key, value) => set({ paramBag: { ...get().paramBag, [key]: value } }),
    setDynParams: (patch) => set({ paramBag: { ...get().paramBag, ...patch } }),
    commitEdit: async (label) => void steps.push(label),
  }));
  initRuntime({
    react: stubReact,
    stores: { create: fakeStore, useDevelopStore: dev, useCatalogStore: { getState: () => ({ photos: [] }) } },
    setStageTexture() {},
    dropStageTextureVariants() {},
    develop: {
      brush: { defaults: { size: 0.08, feather: 0.5, opacity: 1, flow: 1 } },
      BrushCursor,
      putPhotoData() {},
      getPhotoData: () => Promise.resolve(null),
      framePoint: (_el, x, y) => ({ x, y }),
      useDevelopOverlay: () => ({ rect, imageRect: rect, nonce: 1, toImage: (x, y) => ({ x, y }), radiusToScreen: (r) => r }),
      setCanvasCursor: () => () => {},
    },
  });
  initStore();
  warpStore().getState().setWarpActive(true);
});

const find = (node, type) =>
  node && typeof node === "object"
    ? node.type === type
      ? node
      : (node.children ?? []).map((c) => find(c, type)).find(Boolean)
    : undefined;

test("draws the official ring, sized and feathered as the brush is", () => {
  warpStore().getState().setSize(0.2);
  warpStore().getState().setFeather(0.3);
  const ring = find(WarpOverlay(), BrushCursor);
  assert.deepEqual(ring.props, { at: null, size: 0.2, feather: 0.3, erase: false });
});

test("shows the ring at the centre while a brush slider is dragged", () => {
  warpStore().getState().setPreviewing(true);
  assert.equal(find(WarpOverlay(), BrushCursor).props.at, "centre");
});

test("draws an erasing ring for Thaw, not for Freeze", () => {
  warpStore().getState().setTool("thaw");
  assert.equal(find(WarpOverlay(), BrushCursor).props.erase, true);
  warpStore().getState().setTool("freeze");
  assert.equal(find(WarpOverlay(), BrushCursor).props.erase, false);
});

test("leaves Ctrl, Cmd and Space to core", () => {
  const style = WarpOverlay().props.style;
  assert.equal(style.pointerEvents, undefined);
  assert.equal(style.cursor, undefined);
});

// One stroke from (x0, y0) to (x1, y1) in the overlay's 0..1 space, its frames
// run by hand.
function strokeOn(overlay, [x0, y0], [x1, y1]) {
  const frames = [];
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  globalThis.cancelAnimationFrame = () => {};
  const target = { setPointerCapture() {}, releasePointerCapture() {} };
  const ev = (clientX, clientY) => ({
    clientX,
    clientY,
    pointerId: 1,
    currentTarget: target,
    preventDefault() {},
    stopPropagation() {},
  });
  overlay.props.onPointerDown(ev(x0, y0));
  frames.shift()?.(performance.now() + 16);
  overlay.props.onPointerMove(ev(x1, y1));
  frames.shift()?.(performance.now() + 32);
  overlay.props.onPointerUp(ev(x1, y1));
}

test("a Restore, Smooth or Thaw stroke on an unwarped photo adds no step and leaves the stage off", async () => {
  for (const tool of ["reconstruct", "smooth", "thaw"]) {
    warpStore().getState().setTool(tool);
    strokeOn(WarpOverlay(), [0.5, 0.5], [0.52, 0.5]);
    await Promise.resolve();
    assert.deepEqual(steps, [], tool);
    assert.equal(dev.getState().paramBag[ENABLED_PARAM], undefined, tool);
  }
});

test("a Push stroke that moves the image adds a Warp step and turns the stage on", async () => {
  warpStore().getState().setTool("push");
  strokeOn(WarpOverlay(), [0.5, 0.5], [0.55, 0.5]);
  await Promise.resolve();
  assert.deepEqual(steps, ["Warp"]);
  assert.equal(dev.getState().paramBag[ENABLED_PARAM], 1);
});

test("a Freeze stroke is a step, but leaves the stage off: it moves nothing", async () => {
  warpStore().getState().setTool("freeze");
  strokeOn(WarpOverlay(), [0.5, 0.5], [0.52, 0.5]);
  await Promise.resolve();
  assert.deepEqual(steps, ["Warp"]);
  assert.equal(dev.getState().paramBag[ENABLED_PARAM], 0);
});
