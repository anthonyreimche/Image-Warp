// The warp file Image Warp 1.2.0 and earlier wrote: a 12-byte header, then
// every texel's du, dv and freeze as uncompressed half-floats. Photos edited
// with those versions still hold it.
import { FIELD_SIZE } from "../src/warp-stage.ts";

const HALF = new Map([
  [0, 0x0000],
  [0.25, 0x3400],
  [0.5, 0x3800],
]);

/** Version 1 bytes at revision `rev`: `du` at each listed texel, zero elsewhere. */
export function legacyBytes(rev, du) {
  const count = FIELD_SIZE * FIELD_SIZE;
  const out = new Uint8Array(12 + count * 6);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x49575250, false);
  out[4] = 1;
  out[5] = 3;
  view.setUint16(6, FIELD_SIZE, true);
  view.setUint32(8, rev, true);
  for (const [texel, value] of Object.entries(du)) {
    view.setUint16(12 + Number(texel) * 6, HALF.get(value), true);
  }
  return out;
}
