// Image Warp in the interface's language (Safelight 3.2.11, #326). Its text is
// keyed by the English: the panel and the notices read it through api.i18n,
// and what it registers (the panel's title, the shortcut) Safelight translates
// under the same keys. Every locale file translates every key it shows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { activate, deactivate } from "../src/index.ts";
import { WarpPanel } from "../src/Panel.ts";
import { warpStore } from "../src/store.ts";

const LOCALES = new URL("../locales/", import.meta.url);
const locale = (code) => JSON.parse(readFileSync(new URL(`${code}.json`, LOCALES), "utf8"));
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const manifest = JSON.parse(readFileSync(new URL("../safelight.json", import.meta.url), "utf8"));

function fakeStore(init) {
  let state;
  const listeners = new Set();
  const set = (partial) => {
    const prev = state;
    state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
    for (const l of listeners) l(state, prev);
  };
  const get = () => state;
  state = typeof init === "function" ? init(set, get) : init;
  const hook = (selector) => (selector ? selector(state) : state);
  hook.getState = get;
  hook.setState = set;
  hook.subscribe = (l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  return hook;
}

const Slider = function Slider() {};
const Button = function Button() {};
const Stack = function Stack() {};

/** A stand-in API with what activate and the panel use, speaking `messages`;
 *  `asked` collects every key the extension asks api.i18n for. */
function fakeApi(messages = {}) {
  const registered = { keys: [], panels: [] };
  const asked = new Set();
  const t = (key, values = {}) => {
    asked.add(key);
    return (messages[key] ?? key).replace(/\{(\w+)\}/g, (token, name) => (name in values ? String(values[name]) : token));
  };
  const api = {
    react: { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), useEffect() {} },
    registerProcessingStage() {},
    unregisterProcessingStage() {},
    setStageTexture() {},
    setStageTextureProvider() {},
    dropStageTextureVariants() {},
    registerCatalogHooks() {},
    registerKeybinding: (c) => void registered.keys.push(c),
    registerPanel: (c) => void registered.panels.push(c),
    stores: {
      create: fakeStore,
      useDevelopStore: fakeStore({ photoId: null, paramBag: {} }),
      useCatalogStore: fakeStore({ photos: [] }),
    },
    navigation: { current: () => "develop" },
    components: { Slider },
    ui: { Button, Stack, tokens: { borderSubtle: "var(--color-border-subtle)" } },
    i18n: { t, useT: () => t },
    develop: {
      putPhotoData() {},
      getPhotoData: () => Promise.resolve(null),
      setCanvasTool() {},
      useCanvasToolHeld: () => true,
      brush: { defaults: { size: 0.08, feather: 0.5, opacity: 1, flow: 1 }, actions: [], step: () => null },
    },
  };
  return { api, registered, asked };
}

function walk(node, visit) {
  if (Array.isArray(node)) return node.forEach((n) => walk(n, visit));
  if (node === null || typeof node !== "object") return;
  visit(node);
  walk(node.props?.children, visit);
}

/** Every literal the source hands to t(): the notices a test can't easily bring about. */
function sourceLiterals() {
  const dir = new URL("../src/", import.meta.url);
  const found = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name.endsWith(".d.ts")) continue;
    for (const m of readFileSync(new URL(name, dir), "utf8").matchAll(/\bt\(\s*("(?:[^"\\]|\\.)*")/g)) found.push(JSON.parse(m[1]));
  }
  return found;
}

/** Every key Image Warp shows: what it registers, what its panel asks for
 *  disarmed and armed, and its notices. */
function shownKeys() {
  const rig = fakeApi();
  activate(rig.api);
  const keys = new Set([manifest.name, ...rig.registered.panels.map((p) => p.title), ...rig.registered.keys.map((k) => k.label), ...sourceLiterals()]);
  for (const armed of [false, true]) {
    warpStore().getState().setWarpActive(armed);
    WarpPanel();
  }
  deactivate();
  for (const k of rig.asked) keys.add(k);
  return keys;
}

test("declares the languages it ships, and needs the Safelight that reads them", () => {
  const files = readdirSync(LOCALES).map((f) => f.replace(/\.json$/, "")).sort();
  assert.deepEqual([...manifest.languages.available].sort(), files);
  assert.equal(manifest.minAppVersion, "3.2.11");
});

test("translates every key it shows, in every language, with the same placeholders", () => {
  const keys = [...shownKeys()].sort();
  for (const code of manifest.languages.available) {
    const table = locale(code);
    assert.deepEqual(keys.filter((k) => !(k in table)), [], `${code} is missing`);
    assert.deepEqual(Object.keys(table).filter((k) => !keys.includes(k)), [], `${code} has unused`);
    for (const k of keys) assert.deepEqual(placeholders(table[k]), placeholders(k), `${code} ${k}`);
  }
});

test("draws the panel in the language in use", () => {
  const de = locale("de");
  const rig = fakeApi(de);
  activate(rig.api);
  const strings = (node) => {
    const out = [];
    walk(node, (n) => {
      for (const c of n.props?.children ?? []) if (typeof c === "string") out.push(c);
    });
    return out;
  };
  assert.ok(strings(WarpPanel()).includes(de["Clear warp"]));
  warpStore().getState().setWarpActive(true);
  const labels = [];
  const titles = [];
  walk(WarpPanel(), (n) => {
    if (n.type === Slider) labels.push(n.props.label);
    if (n.type === Button && n.props.title) titles.push(n.props.title);
  });
  assert.deepEqual(labels, [de.Size, de.Feather, de.Density, de.Pressure, de.Rate]);
  assert.ok(titles.includes(de.Push) && titles.includes(de.Freeze));
  deactivate();
});
