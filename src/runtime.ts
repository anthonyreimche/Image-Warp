// Shared access to the app's React instance + the scoped API. Extensions must
// NOT bundle their own React — we use api.react (captured at activate) and build
// elements with createElement (no JSX), so nothing external needs resolving at
// bundle time.

import type { ComponentType, ReactElement, ReactNode, ReactRuntime, SafelightAPI } from "./safelight";

let _react: ReactRuntime | null = null;
let _api: SafelightAPI | null = null;

export function initRuntime(api: SafelightAPI): void {
  _react = api.react;
  _api = api;
}

/** The scoped SafelightAPI captured at activate(). */
export function api(): SafelightAPI {
  if (!_api) throw new Error("[image-warp] api used before activate()");
  return _api;
}

/** The app's React namespace (createElement, useState, useEffect, useRef, …). */
export function R(): ReactRuntime {
  if (!_react) throw new Error("[image-warp] runtime used before activate()");
  return _react;
}

export function h(type: string | ComponentType, props?: object | null, ...children: ReactNode[]): ReactElement {
  return R().createElement(type, props, ...children);
}
