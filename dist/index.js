//#region src/runtime.ts
let _react = null;
let _api = null;
function initRuntime(api) {
	_react = api.react;
	_api = api;
}
/** The scoped SafelightAPI captured at activate(). */
function api() {
	if (!_api) throw new Error("[image-warp] api used before activate()");
	return _api;
}
/** The app's React namespace (createElement, useState, useEffect, useRef, …). */
function R() {
	if (!_react) throw new Error("[image-warp] runtime used before activate()");
	return _react;
}
function h(type, props, ...children) {
	return R().createElement(type, props, ...children);
}
//#endregion
//#region src/store.ts
let _store = null;
/** Where Density and Rate start: how hard and how fast a stroke warps. */
const WARP_STRENGTH = .5;
function initStore() {
	_store = api().stores.create((set) => ({
		warpActive: false,
		tool: "push",
		size: api().develop.brush.defaults.size,
		pressure: 1,
		rate: WARP_STRENGTH,
		density: WARP_STRENGTH,
		feather: api().develop.brush.defaults.feather,
		previewing: false,
		setWarpActive: (warpActive) => set(warpActive ? { warpActive } : {
			warpActive,
			previewing: false
		}),
		toggleWarp: () => set((s) => s.warpActive ? {
			warpActive: false,
			previewing: false
		} : { warpActive: true }),
		setTool: (tool) => set({ tool }),
		setSize: (size) => set({ size: clamp(size, .01, .5) }),
		setPressure: (pressure) => set({ pressure: clamp(pressure, 0, 1) }),
		setRate: (rate) => set({ rate: clamp(rate, .01, 1) }),
		setDensity: (density) => set({ density: clamp(density, .01, 1) }),
		setFeather: (feather) => set({ feather: clamp(feather, 0, 1) }),
		setPreviewing: (previewing) => set({ previewing })
	}));
	return _store;
}
function warpStore() {
	if (!_store) throw new Error("[image-warp] store used before activate()");
	return _store;
}
function clamp(v, lo, hi) {
	return v < lo ? lo : v > hi ? hi : v;
}
//#endregion
//#region src/warp-stage.ts
const STAGE_ID = "com.safelight.image-warp.warp";
const FIELD_KEY = "warpField";
const WARP_GLSL = `
if (warpEnabled > 0.5) {
  srcUv = clamp(srcUv + texture(warpField, srcUv).rg, 0.0, 1.0);
}
`;
function buildStage() {
	return {
		id: STAGE_ID,
		name: "Image Warp",
		phase: "geometry",
		priority: 50,
		presetScope: "per-image",
		dataKeys: [REV_KEY, OWNER_KEY],
		uniforms: [{
			key: "warpEnabled",
			glslType: "float",
			default: 0
		}],
		textures: [{
			key: FIELD_KEY,
			kind: "dynamic",
			width: 256,
			height: 256,
			format: "rgba16f",
			perPhoto: true
		}],
		glsl: WARP_GLSL
	};
}
const REV_KEY = "fieldRev";
const OWNER_KEY = "fieldOwner";
/** Qualified paramBag key for the enable uniform (what setDynParam expects). */
const ENABLED_PARAM = `${STAGE_ID}.warpEnabled`;
/** Descriptor-less paramBag key carrying the persisted field revision token.
*  Not a declared uniform, so it never binds to GLSL, but it round-trips through
*  the sidecar JSON and participates in undo/redo for free. A data key, so a
*  preset with Image Warp ticked carries it with warpEnabled: carrying the
*  switch alone would turn off the warp of a photo it is applied to while its
*  step still names that warp. */
const FIELD_REV_PARAM = `${STAGE_ID}.${REV_KEY}`;
/** Descriptor-less paramBag key naming the photo whose sidecars hold the
*  revision fieldRev names. Pasted settings carry another photo's fieldRev
*  without its sidecars, and revisions are numbered per session, so a revision
*  stamped for another photo shows no warp rather than this photo's step of the
*  same number. */
const FIELD_OWNER_PARAM = `${STAGE_ID}.${OWNER_KEY}`;
//#endregion
//#region src/field.ts
const N = 256;
const COUNT = N * N;
const field = new Float32Array(COUNT * 4);
let texVersion = 1;
function getField() {
	return field;
}
/** Whether nothing is warped or frozen. */
function isEmpty() {
	for (let i = 0; i < field.length; i += 4) if (field[i] !== 0 || field[i + 1] !== 0 || field[i + 2] !== 0) return false;
	return true;
}
/** Whether anything is displaced: a frozen region alone moves nothing. */
function hasWarp() {
	for (let i = 0; i < field.length; i += 4) if (field[i] !== 0 || field[i + 1] !== 0) return true;
	return false;
}
function clear() {
	field.fill(0);
}
/** Replace the whole field from a decoded buffer (length COUNT*4). */
function setFrom(buf) {
	if (buf.length === field.length) field.set(buf);
	else {
		field.fill(0);
		field.set(buf.subarray(0, Math.min(buf.length, field.length)));
	}
}
/** The photo whose variant holds the field as the brush edits it. */
let shownFor = null;
/** `buf` as the stage's field texture. */
function texture(buf) {
	return {
		data: buf,
		width: N,
		height: N,
		format: "rgba16f",
		version: ++texVersion
	};
}
/** Upload the current field to the GPU (debounce/coalesce at the call site),
*  as the open photo's. Another photo opening lets the last one's go: it is
*  made again from what was kept for that photo when a frame needs it. */
function push() {
	const photoId = api().stores.useDevelopStore.getState().photoId;
	if (shownFor !== null && shownFor !== photoId) release();
	if (!photoId) return;
	shownFor = photoId;
	api().setStageTexture(STAGE_ID, FIELD_KEY, texture(field), photoId);
}
/** Let go of the field supplied for the photo last shown. */
function release() {
	if (shownFor === null) return;
	api().setStageTexture(STAGE_ID, FIELD_KEY, null, shownFor);
	api().dropStageTextureVariants(STAGE_ID, FIELD_KEY, shownFor);
	shownFor = null;
}
const TWIRL_K = 5;
const PUCKER_K = 10;
const RELAX_K = 8;
const TURB_K = .6;
const RESTORED = 1e-5;
let turbSeed = 1;
function reseedTurbulence() {
	turbSeed = turbSeed * 1664525 + 1013904223 >>> 0;
}
function hash2(x, y, s) {
	let h = x * 374761393 + y * 668265263 + s * 2246822519 >>> 0;
	h = (h ^ h >>> 13) * 1274126177 >>> 0;
	return ((h ^ h >>> 16) >>> 0) / 4294967295;
}
function noise(u, v, s) {
	const N = 8;
	const fx = u * N;
	const fy = v * N;
	const x0 = Math.floor(fx);
	const y0 = Math.floor(fy);
	const tx = fx - x0;
	const ty = fy - y0;
	const a = hash2(x0, y0, s);
	const b = hash2(x0 + 1, y0, s);
	const c = hash2(x0, y0 + 1, s);
	const d = hash2(x0 + 1, y0 + 1, s);
	const sx = tx * tx * (3 - 2 * tx);
	const sy = ty * ty * (3 - 2 * ty);
	return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
}
/** Stamp one dab of `o.tool` into the field: whether it changed anything. */
function stamp(o) {
	const { tool, cu, cv, rv, aspect, hardness, density, pressure } = o;
	if (rv <= 0) return false;
	const rU = rv / aspect;
	const rV = rv;
	const gx0 = Math.max(0, Math.floor((cu - rU) * N));
	const gx1 = Math.min(N - 1, Math.ceil((cu + rU) * N));
	const gy0 = Math.max(0, Math.floor((cv - rV) * N));
	const gy1 = Math.min(N - 1, Math.ceil((cv + rV) * N));
	if (gx1 < gx0 || gy1 < gy0) return false;
	const twirlSign = tool === "twirl-cw" ? 1 : -1;
	let changed = false;
	for (let gy = gy0; gy <= gy1; gy++) {
		const gv = (gy + .5) / N;
		const ry = gv - cv;
		for (let gx = gx0; gx <= gx1; gx++) {
			const gu = (gx + .5) / N;
			const rx = (gu - cu) * aspect;
			const dist = Math.sqrt(rx * rx + ry * ry) / rv;
			if (dist > 1) continue;
			const fall = 1 - smoothstep(hardness, 1, dist);
			if (fall <= 0) continue;
			const idx = (gy * N + gx) * 4;
			const freeze = field[idx + 2];
			if (tool === "freeze" || tool === "thaw") {
				const step = fall * density * Math.max(o.flow, .04);
				const next = clamp01(tool === "freeze" ? freeze + step : freeze - step);
				if (next !== freeze) {
					field[idx + 2] = next;
					changed = true;
				}
				continue;
			}
			const w = fall * density * pressure * (1 - freeze);
			if (w <= 0) continue;
			const u0 = field[idx];
			const v0 = field[idx + 1];
			switch (tool) {
				case "push":
					field[idx] += -o.dirU * w;
					field[idx + 1] += -o.dirV * w;
					break;
				case "turbulence": {
					const k = w * o.flow * TURB_K;
					field[idx] += (noise(gu, gv, turbSeed) - .5) * k;
					field[idx + 1] += (noise(gu, gv, turbSeed ^ 2654435769) - .5) * k;
					break;
				}
				case "twirl-cw":
				case "twirl-ccw": {
					const ang = twirlSign * w * o.flow * TWIRL_K;
					const c = Math.cos(ang);
					const s = Math.sin(ang);
					const nrx = rx * c - ry * s;
					const nry = rx * s + ry * c;
					field[idx] += (nrx - rx) / aspect;
					field[idx + 1] += nry - ry;
					break;
				}
				case "pucker": {
					const k = w * o.flow * PUCKER_K;
					field[idx] += (gu - cu) * k;
					field[idx + 1] += (gv - cv) * k;
					break;
				}
				case "bloat": {
					const k = w * o.flow * PUCKER_K;
					field[idx] += (cu - gu) * k;
					field[idx + 1] += (cv - gv) * k;
					break;
				}
				case "reconstruct": {
					const k = clamp01(w * o.flow * RELAX_K);
					field[idx] = restored(field[idx] * (1 - k));
					field[idx + 1] = restored(field[idx + 1] * (1 - k));
					break;
				}
				case "smooth": {
					const k = clamp01(w * o.flow * RELAX_K);
					const au = avg(gx, gy, 0);
					const av = avg(gx, gy, 1);
					field[idx] += (au - field[idx]) * k;
					field[idx + 1] += (av - field[idx + 1]) * k;
					break;
				}
			}
			if (field[idx] !== u0 || field[idx + 1] !== v0) changed = true;
		}
	}
	return changed;
}
function restored(d) {
	return Math.abs(d) < RESTORED ? 0 : d;
}
function avg(gx, gy, ch) {
	let sum = 0;
	let n = 0;
	for (let dy = -1; dy <= 1; dy++) {
		const y = gy + dy;
		if (y < 0 || y >= N) continue;
		for (let dx = -1; dx <= 1; dx++) {
			const x = gx + dx;
			if (x < 0 || x >= N) continue;
			sum += field[(y * N + x) * 4 + ch];
			n++;
		}
	}
	return n ? sum / n : 0;
}
function smoothstep(e0, e1, x) {
	if (e0 === e1) return x < e0 ? 0 : 1;
	const t = clamp01((x - e0) / (e1 - e0));
	return t * t * (3 - 2 * t);
}
function clamp01(v) {
	return v < 0 ? 0 : v > 1 ? 1 : v;
}
const MAGIC = 1230459472;
const HEADER = 12;
const WORDS = COUNT * 3;
/** The field's halves, plane by plane. */
function halves() {
	const out = new Uint16Array(WORDS);
	for (let i = 0; i < COUNT; i++) {
		const s = i * 4;
		out[i] = f32ToF16(field[s]);
		out[COUNT + i] = f32ToF16(field[s + 1]);
		out[2 * COUNT + i] = f32ToF16(field[s + 2]);
	}
	return out;
}
/** Signed zero is a displacement of none: it runs with the zeros. */
const isZero = (h) => (h & 32767) === 0;
function serialize(rev) {
	const words = halves();
	const runs = [];
	let bodyBytes = 0;
	let i = 0;
	while (i < WORDS) {
		const zeroStart = i;
		while (i < WORDS && isZero(words[i])) i++;
		const from = i;
		while (i < WORDS && !isZero(words[i])) i++;
		runs.push({
			zeros: from - zeroStart,
			from,
			literals: i - from
		});
		bodyBytes += 8 + (i - from) * 2;
	}
	const out = new Uint8Array(HEADER + bodyBytes);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, MAGIC, false);
	out[4] = 2;
	out[5] = 3;
	dv.setUint16(6, N, true);
	dv.setUint32(8, rev >>> 0, true);
	let o = HEADER;
	for (const { zeros, from, literals } of runs) {
		dv.setUint32(o, zeros, true);
		dv.setUint32(o + 4, literals, true);
		o += 8;
		for (let k = 0; k < literals; k++, o += 2) dv.setUint16(o, words[from + k], true);
	}
	return out;
}
/** Decode a serialized field, or null if the bytes aren't a whole field of
*  this size. */
function parse(bytes) {
	if (bytes.length < HEADER) return null;
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (dv.getUint32(0, false) !== MAGIC) return null;
	if (bytes[5] !== 3 || dv.getUint16(6, true) !== N) return null;
	const rev = dv.getUint32(8, true);
	const buf = bytes[4] === 2 ? parseRuns(dv) : bytes[4] === 1 ? parseInterleaved(dv) : null;
	return buf ? {
		rev,
		buf,
		legacy: bytes[4] === 1
	} : null;
}
function parseRuns(dv) {
	const words = new Uint16Array(WORDS);
	let w = 0;
	let o = HEADER;
	while (w < WORDS) {
		if (o + 8 > dv.byteLength) return null;
		const zeros = dv.getUint32(o, true);
		const literals = dv.getUint32(o + 4, true);
		o += 8;
		if (zeros > WORDS - w || literals > WORDS - w - zeros) return null;
		if (o + literals * 2 > dv.byteLength) return null;
		w += zeros;
		for (let k = 0; k < literals; k++, o += 2) words[w++] = dv.getUint16(o, true);
	}
	if (o !== dv.byteLength) return null;
	const buf = new Float32Array(COUNT * 4);
	for (let i = 0; i < COUNT; i++) {
		const s = i * 4;
		buf[s] = f16ToF32(words[i]);
		buf[s + 1] = f16ToF32(words[COUNT + i]);
		buf[s + 2] = f16ToF32(words[2 * COUNT + i]);
	}
	return buf;
}
function parseInterleaved(dv) {
	if (dv.byteLength < 393228) return null;
	const buf = new Float32Array(COUNT * 4);
	let o = HEADER;
	for (let i = 0; i < COUNT; i++) {
		const s = i * 4;
		buf[s] = f16ToF32(dv.getUint16(o, true));
		o += 2;
		buf[s + 1] = f16ToF32(dv.getUint16(o, true));
		o += 2;
		buf[s + 2] = f16ToF32(dv.getUint16(o, true));
		o += 2;
	}
	return buf;
}
const f32 = /* @__PURE__ */ new Float32Array(1);
const i32 = new Int32Array(f32.buffer);
function f32ToF16(val) {
	f32[0] = val;
	const x = i32[0];
	const sign = x >> 16 & 32768;
	let exp = (x >> 23 & 255) - 127 + 15;
	let mant = x & 8388607;
	if (exp <= 0) {
		if (exp < -10) return sign;
		mant |= 8388608;
		const shift = 14 - exp;
		return sign | mant + (1 << shift - 1) >> shift;
	}
	if (exp >= 31) return sign | 31744;
	const half = mant + 4096 >> 13;
	if (half & 1024) return sign | exp + 1 << 10;
	return sign | exp << 10 | half;
}
function f16ToF32(h) {
	const sign = (h & 32768) << 16;
	const exp = h >> 10 & 31;
	const mant = h & 1023;
	if (exp === 0) {
		if (mant === 0) {
			i32[0] = sign;
			return f32[0];
		}
		let e = -1;
		let m = mant;
		do {
			e++;
			m <<= 1;
		} while ((m & 1024) === 0);
		m &= 1023;
		i32[0] = sign | 112 - e << 23 | m << 13;
		return f32[0];
	}
	if (exp === 31) {
		i32[0] = sign | 2139095040 | mant << 13;
		return f32[0];
	}
	i32[0] = sign | exp - 15 + 127 << 23 | mant << 13;
	return f32[0];
}
//#endregion
//#region src/persistence.ts
const CURRENT_KEY = "warpField";
const stepKey = (rev) => `${CURRENT_KEY}-r${rev}`;
const LEGACY_KEY = `${CURRENT_KEY}-legacy`;
const noWarp = (photoId) => ({
	owner: photoId,
	rev: 0
});
const stepId = (step) => step.rev === 0 ? "0" : `${step.owner}:${step.rev}`;
/** Photo `photoId` showing `step`. */
const viewKey = (photoId, step) => `${photoId}|${stepId(step)}`;
const MEMO_MAX = 64;
const memo = /* @__PURE__ */ new Map();
let revCounter = 0;
/** The step each photo opened this session was last shown at, which a frame
*  of it draws when it is no longer open (fieldFor), or the step an edit made
*  outside Develop since moved it to. */
const shown = /* @__PURE__ */ new Map();
/** The step each photo's field was last made from for a frame (fieldFor),
*  which Safelight keeps until it is let go. */
const madeFrom = /* @__PURE__ */ new Map();
/** The revision each photo's CURRENT_KEY sidecar holds, where known (0: none). */
const savedRev = /* @__PURE__ */ new Map();
/** The revision each photo's LEGACY_KEY sidecar holds, where known. */
const legacyRev = /* @__PURE__ */ new Map();
/** The viewKey last reflected into the live field — guards the subscription
*  from reloading a state we already show (e.g. our own commit). */
let appliedKey = "";
/** The viewKey whose sidecars are being read, while they are. */
let readingKey = "";
function devStore() {
	return api().stores.useDevelopStore;
}
function rawRevOf(paramBag) {
	const v = paramBag?.[FIELD_REV_PARAM];
	return typeof v === "number" ? v : 0;
}
let roots = null;
/** The photo whose image photo `id` shows: its master for a virtual copy. */
function rootOf(id) {
	const photos = api().stores.useCatalogStore.getState().photos;
	if (roots?.photos !== photos) roots = {
		photos,
		of: new Map(photos.map((p) => [p.id, p.copyOf ?? p.id]))
	};
	return roots.of.get(id) ?? id;
}
/** Whether another photo shows photo `photoId`'s image: its master or a
*  virtual copy, whose histories can name its steps. */
function hasCopies(photoId) {
	const root = rootOf(photoId);
	return roots?.photos.some((p) => p.id !== photoId && (p.copyOf ?? p.id) === root) ?? false;
}
/** The step `paramBag` shows on photo `photoId`. A bag saved before
*  fieldOwner existed names one of the photo's own. */
function stepOf(paramBag, photoId) {
	const owner = paramBag?.[FIELD_OWNER_PARAM];
	const rev = rawRevOf(paramBag);
	if (owner === void 0 || owner === photoId) return {
		owner: photoId,
		rev
	};
	if (typeof owner === "string" && rootOf(owner) === rootOf(photoId)) return {
		owner,
		rev
	};
	return noWarp(photoId);
}
/** The open photo's viewKey; "" with none open. */
function currentKey() {
	const { paramBag, photoId } = devStore().getState();
	return photoId ? viewKey(photoId, stepOf(paramBag, photoId)) : "";
}
function memoSet(key, buf) {
	memo.set(key, buf);
	if (memo.size > MEMO_MAX) {
		const oldest = memo.keys().next().value;
		if (oldest !== void 0) memo.delete(oldest);
	}
}
/** Make photo `photoId`'s current field revision `rev` (`bytes`; null for none). */
function saveCurrent(photoId, rev, bytes) {
	api().develop.putPhotoData(CURRENT_KEY, bytes, photoId);
	savedRev.set(photoId, rev);
}
/** The revisions of this photo's own sidecars that `steps` show. */
function historyRevs(steps, photoId) {
	const own = steps.map((s) => stepOf(s.paramBag, photoId)).filter((step) => step.owner === photoId);
	return new Set(own.map((step) => step.rev));
}
/** A revision above every one this session and the open photo's history hold,
*  so a new step never reuses a redo branch's number. */
function nextRev() {
	for (const step of devStore().getState().history) revCounter = Math.max(revCounter, rawRevOf(step.paramBag));
	return ++revCounter;
}
/** Delete the sidecars of the steps past the history's current one, which the
*  commit about to happen replaces, unless an earlier step shares them, and
*  the kept 1.2.0 field once no step left in the history is one of its. A
*  photo with a master or virtual copies keeps them: their histories can name
*  its steps. */
function dropRedoBranch(photoId) {
	if (hasCopies(photoId)) return;
	const { history, historyIndex } = devStore().getState();
	const kept = historyRevs(history.slice(0, historyIndex + 1), photoId);
	for (const rev of historyRevs(history.slice(historyIndex + 1), photoId)) if (rev !== 0 && !kept.has(rev)) api().develop.putPhotoData(stepKey(rev), null, photoId);
	const legacy = legacyRev.get(photoId);
	if (legacy !== void 0 && ![...kept].some((rev) => rev !== 0 && rev <= legacy)) {
		api().develop.putPhotoData(LEGACY_KEY, null, photoId);
		legacyRev.delete(photoId);
	}
}
/** Commit the current field as a new revision: store it, point the photo at it,
*  and checkpoint history. Call at the end of a stroke (or a panel action). */
async function commit(label) {
	const photoId = devStore().getState().photoId;
	if (!photoId) return;
	const rev = nextRev();
	const step = {
		owner: photoId,
		rev
	};
	memoSet(stepId(step), getField().slice());
	appliedKey = viewKey(photoId, step);
	readingKey = "";
	shown.set(photoId, step);
	const bytes = serialize(rev);
	api().develop.putPhotoData(stepKey(rev), bytes, photoId);
	saveCurrent(photoId, rev, bytes);
	dropRedoBranch(photoId);
	devStore().getState().setDynParams({
		[FIELD_REV_PARAM]: rev,
		[FIELD_OWNER_PARAM]: photoId,
		[ENABLED_PARAM]: hasWarp() ? 1 : 0
	});
	await devStore().getState().commitEdit(label, { detail: "Brush stroke" });
}
/** Wipe the warp on the current photo and checkpoint it, unless it has none.
*  The cleared steps keep their sidecars, so undoing the clear brings them back. */
async function clearWarp() {
	const { photoId, paramBag } = devStore().getState();
	if (!photoId) return;
	const step = stepOf(paramBag, photoId);
	if (step.rev === 0) return;
	const shownKey = viewKey(photoId, step);
	if (appliedKey === shownKey && readingKey !== shownKey && isEmpty()) return;
	clear();
	push();
	appliedKey = viewKey(photoId, noWarp(photoId));
	readingKey = "";
	shown.set(photoId, noWarp(photoId));
	saveCurrent(photoId, 0, null);
	dropRedoBranch(photoId);
	devStore().getState().setDynParams({
		[FIELD_REV_PARAM]: 0,
		[ENABLED_PARAM]: 0
	});
	await devStore().getState().commitEdit("Clear warp", { detail: "Warp cleared" });
}
/** Reflect the current photo + its fieldRev into the live field + GPU texture.
*  Idempotent; safe to call often. */
function sync() {
	const photoId = devStore().getState().photoId;
	if (!photoId) {
		clear();
		push();
		appliedKey = "";
		readingKey = "";
		return;
	}
	const bag = devStore().getState().paramBag;
	const step = stepOf(bag, photoId);
	const { rev } = step;
	const own = step.owner === photoId;
	const key = viewKey(photoId, step);
	if (key === appliedKey) return;
	shown.set(photoId, step);
	appliedKey = key;
	readingKey = "";
	if (rev === 0) {
		clear();
		push();
		const saved = savedRev.get(photoId);
		if (saved !== void 0 && saved !== 0) saveCurrent(photoId, 0, null);
		return;
	}
	revCounter = Math.max(revCounter, rev);
	const cached = memo.get(stepId(step));
	if (cached) {
		setFrom(cached);
		push();
		if (own && savedRev.get(photoId) !== rev) saveCurrent(photoId, rev, serialize(rev));
		return;
	}
	readingKey = key;
	clear();
	push();
	const current = () => currentKey() === key;
	const warpOn = bag[ENABLED_PARAM] !== 0;
	const owned = bag[FIELD_OWNER_PARAM] === photoId;
	(own ? readStep(photoId, rev, warpOn, owned) : readShared(step, warpOn)).then((found) => {
		if (!current()) return;
		if (readingKey === key) readingKey = "";
		if (found.savedRev !== void 0) savedRev.set(photoId, found.savedRev);
		if (found.missing) warnUnread(photoId, step);
		if (!found.buf) return;
		memoSet(stepId(step), found.buf.slice());
		setFrom(found.buf);
		push();
		if (found.write) saveCurrent(photoId, rev, found.write);
	}).catch((err) => {
		console.error("[image-warp] couldn't read the photo's warp", err);
		if (!current()) return;
		if (readingKey === key) readingKey = "";
		warnUnread(photoId, step);
	});
}
/** Tell the person photo `photoId` shows `step` without its warp. A step of
*  another photo's leaves that photo's sidecar alone: a new stroke makes a
*  step of this photo's own. */
function warnUnread(photoId, step) {
	api().ui.notify({
		message: unreadMessage(photoId, step),
		tone: "warning"
	});
}
function unreadMessage(photoId, step) {
	const { t } = api().i18n;
	if (step.owner === photoId) return t("Couldn't read the warp saved with this photo, so it's showing without it. A new warp stroke replaces the saved one.");
	return step.owner === rootOf(photoId) ? t("Couldn't read the warp this step takes from the master photo, so it's showing without it. A new warp stroke makes a warp of this photo's own and leaves the master's as it is.") : t("Couldn't read the warp this step takes from a virtual copy of this photo, so it's showing without it. A new warp stroke makes a warp of this photo's own and leaves the copy's as it is.");
}
/** Revision `rev` of photo `photoId`'s field, read from its sidecars. A step
*  saved before each step had a sidecar of its own (Image Warp 1.2.0 and
*  earlier) shows the last field that version saved, unless it turned the
*  warp off. `owned`: the step is stamped as this photo's. */
async function readStep(photoId, rev, warpOn, owned) {
	const read = (key) => api().develop.getPhotoData(key, photoId);
	const currentBytes = await read(CURRENT_KEY);
	const saved = currentBytes ? parse(currentBytes) : null;
	const found = (buf, write, missing = false) => ({
		buf,
		write,
		savedRev: saved ? saved.rev : 0,
		missing
	});
	if (currentBytes && saved?.legacy) await keepLegacy(photoId, saved.rev, currentBytes);
	if (saved && saved.rev === rev) return found(saved.buf, null);
	const stepBytes = await read(stepKey(rev));
	const step = stepBytes ? parse(stepBytes) : null;
	if (stepBytes && step && step.rev === rev) return found(step.buf, stepBytes);
	if (!warpOn) return found(null, null);
	const legacyBytes = await read(LEGACY_KEY);
	const legacy = legacyBytes ? parse(legacyBytes) : null;
	if (!legacy || rev > legacy.rev) return found(null, null, owned || currentBytes !== null || stepBytes !== null || legacyBytes !== null);
	legacyRev.set(photoId, legacy.rev);
	return found(legacy.buf, legacy.rev === rev ? legacyBytes : null);
}
/** `step` of another photo showing the same image (a virtual copy's master,
*  or another copy), read from that photo's step sidecar. The current field
*  sidecar holds only the photo's own steps, so it is left alone. */
async function readShared(step, warpOn) {
	const bytes = await api().develop.getPhotoData(stepKey(step.rev), step.owner);
	const parsed = bytes ? parse(bytes) : null;
	const buf = parsed && parsed.rev === step.rev ? parsed.buf : null;
	return {
		buf,
		write: null,
		missing: buf === null && warpOn
	};
}
/** Copy a current field Image Warp 1.2.0 or earlier saved (`bytes`, at
*  revision `rev`) to LEGACY_KEY, unless it already holds it. */
async function keepLegacy(photoId, rev, bytes) {
	if (legacyRev.get(photoId) === rev) return;
	const keptBytes = await api().develop.getPhotoData(LEGACY_KEY, photoId);
	const kept = keptBytes ? parse(keptBytes) : null;
	if (!kept || kept.rev !== rev) api().develop.putPhotoData(LEGACY_KEY, bytes, photoId);
	legacyRev.set(photoId, rev);
}
/** The field a frame of photo `photoId` (whose param bag is `bag`, where known)
*  draws when it isn't the open one: the step it was last shown at this
*  session, else the one saved with it; null for none, as for a bag naming
*  no warp or an unrelated photo's step. Never the open photo's. */
async function fieldFor(photoId, bag) {
	const named = bag ? stepOf(bag, photoId) : void 0;
	if (named) madeFrom.set(photoId, stepId(named));
	if (named?.rev === 0) return null;
	const step = shown.get(photoId) ?? (named && named.owner !== photoId ? named : void 0);
	if (step?.rev === 0) return null;
	const kept = step ? memo.get(stepId(step)) : void 0;
	if (kept) return kept;
	if (step && step.owner !== photoId) return (await readShared(step, false)).buf;
	const rev = step?.rev;
	const bytes = await api().develop.getPhotoData(CURRENT_KEY, photoId);
	const parsed = bytes ? parse(bytes) : null;
	if (rev === void 0 || parsed && parsed.rev === rev) return parsed ? parsed.buf : null;
	const stepBytes = await api().develop.getPhotoData(stepKey(rev), photoId);
	const saved = stepBytes ? parse(stepBytes) : null;
	return saved && saved.rev === rev ? saved.buf : null;
}
/** An edit committed to a photo outside Develop (Paste Settings or a preset
*  in the Library, a batch): when it changes the photo's warp, the field
*  Safelight keeps for the photo's thumbnails and exports is let go, to be
*  made again from the edit. The open photo's is Develop's (sync). */
function edited(editState) {
	const { photoId } = editState;
	if (photoId === devStore().getState().photoId) return;
	const step = stepOf(editState.stack[editState.currentIndex]?.paramBag, photoId);
	if (shown.has(photoId)) shown.set(photoId, step);
	const made = madeFrom.get(photoId);
	if (made === void 0 || made === stepId(step)) return;
	madeFrom.delete(photoId);
	api().dropStageTextureVariants(STAGE_ID, FIELD_KEY, photoId);
}
/** Subscribe to develop-store changes; resync whenever the photo or the step
*  its warp shows changes (photo switch, undo, redo, preset, reload). */
function subscribe() {
	let last = currentKey();
	return devStore().subscribe((s) => {
		const key = s.photoId ? viewKey(s.photoId, stepOf(s.paramBag, s.photoId)) : "";
		if (key === last) return;
		last = key;
		sync();
	});
}
//#endregion
//#region src/keys.ts
/** Steps the warp brush by `action` (one of Develop's brush shortcuts) when
*  `run`; whether it is one. The store's setters hold each setting to range. */
function brushAction(action, run) {
	const st = warpStore().getState();
	const step = api().develop.brush.step(action, {
		size: st.size,
		feather: st.feather,
		opacity: st.density,
		flow: st.rate
	});
	if (!step) return false;
	if (!run) return true;
	if (step.key === "size") st.setSize(step.value);
	else if (step.key === "feather") st.setFeather(step.value);
	else if (step.key === "opacity") st.setDensity(step.value);
	else st.setRate(step.value);
	return true;
}
//#endregion
//#region src/Overlay.ts
function WarpOverlay() {
	const react = R();
	const store = warpStore();
	const warpActive = store((s) => s.warpActive);
	const tool = store((s) => s.tool);
	const size = store((s) => s.size);
	const feather = store((s) => s.feather);
	const previewing = store((s) => s.previewing);
	const dev = api().stores.useDevelopStore;
	const photoId = dev((s) => s.photoId);
	const fieldRev = dev((s) => s.paramBag[FIELD_REV_PARAM]);
	const { rect, imageRect, nonce, toImage } = api().develop.useDevelopOverlay();
	const [pointer, setPointer] = react.useState(null);
	const freezeRef = react.useRef(null);
	const pressed = react.useRef(false);
	/** Whether the stroke under way has changed the field. */
	const changed = react.useRef(false);
	const raf = react.useRef(0);
	const cur = react.useRef({
		lx: 0,
		ly: 0,
		u: 0,
		v: 0,
		inside: false
	});
	const lastDab = react.useRef({
		u: 0,
		v: 0
	});
	const lastTime = react.useRef(0);
	const visible = warpActive && !!rect && !!photoId && !!toImage;
	react.useEffect(() => {
		if (!visible) return;
		return api().develop.setCanvasCursor("crosshair", { priority: 20 });
	}, [visible]);
	react.useEffect(() => {
		if (visible) return;
		pressed.current = false;
		if (raf.current) cancelAnimationFrame(raf.current);
		raf.current = 0;
	}, [visible]);
	const aspect = imageRect && imageRect.h > 0 ? imageRect.w / imageRect.h : 1;
	const paintFreeze = () => {
		const el = freezeRef.current;
		if (!el) return;
		if (el.width !== 256) {
			el.width = 256;
			el.height = 256;
		}
		const ctx = el.getContext("2d");
		if (!ctx) return;
		const img = ctx.createImageData(256, 256);
		const f = getField();
		for (let i = 0; i < 256 * 256; i++) {
			const fr = f[i * 4 + 2];
			const a = fr < 0 ? 0 : fr > 1 ? 1 : fr;
			const o = i * 4;
			img.data[o] = 235;
			img.data[o + 1] = 35;
			img.data[o + 2] = 35;
			img.data[o + 3] = Math.round(a * 125);
		}
		ctx.putImageData(img, 0, 0);
	};
	react.useEffect(() => {
		if (!visible) return;
		const id = requestAnimationFrame(paintFreeze);
		return () => cancelAnimationFrame(id);
	}, [
		visible,
		nonce,
		fieldRev
	]);
	const localFromEvent = (e) => {
		const p = api().develop.framePoint(e.currentTarget, e.clientX, e.clientY);
		return {
			lx: p.x,
			ly: p.y
		};
	};
	const sampleAt = (lx, ly) => {
		const p = toImage ? toImage(lx, ly) : {
			x: -1,
			y: -1
		};
		const inside = p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
		cur.current = {
			lx,
			ly,
			u: p.x,
			v: p.y,
			inside
		};
	};
	const frame = (now) => {
		if (!pressed.current) return;
		const s = store.getState();
		const dt = Math.min(.05, Math.max(0, (now - lastTime.current) / 1e3));
		lastTime.current = now;
		const c = cur.current;
		const last = lastDab.current;
		const rv = s.size;
		const spacing = Math.max(rv / 4, .002);
		const ddu = c.u - last.u;
		const ddv = c.v - last.v;
		const distH = Math.hypot(ddu * aspect, ddv);
		const nDabs = Math.max(1, Math.ceil(distH / spacing));
		const flowPer = s.tool === "push" ? 0 : s.rate * dt / nDabs;
		const dirU = ddu / nDabs;
		const dirV = ddv / nDabs;
		if (c.inside || last.u >= 0) {
			let dabbed = false;
			for (let i = 1; i <= nDabs; i++) {
				const t = i / nDabs;
				const did = stamp({
					tool: s.tool,
					cu: last.u + ddu * t,
					cv: last.v + ddv * t,
					rv,
					aspect,
					hardness: 1 - s.feather,
					density: s.density,
					pressure: s.pressure,
					flow: flowPer,
					dirU,
					dirV
				});
				dabbed = dabbed || did;
			}
			lastDab.current = {
				u: c.u,
				v: c.v
			};
			if (dabbed) {
				changed.current = true;
				const masking = s.tool === "freeze" || s.tool === "thaw";
				if (!masking && dev.getState().paramBag[ENABLED_PARAM] !== 1) dev.getState().setDynParam(ENABLED_PARAM, 1);
				push();
				if (masking) paintFreeze();
			}
		}
		raf.current = requestAnimationFrame(frame);
	};
	const onDown = (e) => {
		if (!visible) return;
		const { lx, ly } = localFromEvent(e);
		sampleAt(lx, ly);
		if (!cur.current.inside) return;
		e.preventDefault();
		e.stopPropagation();
		try {
			e.currentTarget.setPointerCapture(e.pointerId);
		} catch {}
		if (store.getState().tool === "turbulence") reseedTurbulence();
		pressed.current = true;
		changed.current = false;
		lastDab.current = {
			u: cur.current.u,
			v: cur.current.v
		};
		lastTime.current = performance.now();
		setPointer({
			x: lx,
			y: ly
		});
		if (raf.current) cancelAnimationFrame(raf.current);
		raf.current = requestAnimationFrame(frame);
	};
	const onMove = (e) => {
		if (!visible) return;
		const { lx, ly } = localFromEvent(e);
		sampleAt(lx, ly);
		setPointer({
			x: lx,
			y: ly
		});
	};
	const onUp = (e) => {
		if (!pressed.current) return;
		pressed.current = false;
		if (raf.current) cancelAnimationFrame(raf.current);
		raf.current = 0;
		try {
			e.currentTarget.releasePointerCapture(e.pointerId);
		} catch {}
		if (changed.current) commit("Warp");
	};
	const onLeave = () => {
		if (!pressed.current) setPointer(null);
	};
	if (!visible) return null;
	return h("div", {
		onPointerDown: onDown,
		onPointerMove: onMove,
		onPointerUp: onUp,
		onPointerLeave: onLeave,
		style: {
			position: "absolute",
			inset: 0,
			touchAction: "none",
			overflow: "hidden"
		}
	}, imageRect ? h("canvas", {
		ref: freezeRef,
		style: {
			position: "absolute",
			left: `${imageRect.x}px`,
			top: `${imageRect.y}px`,
			width: `${imageRect.w}px`,
			height: `${imageRect.h}px`,
			pointerEvents: "none"
		}
	}) : null, h(api().develop.BrushCursor, {
		at: previewing ? "centre" : pointer,
		size,
		feather,
		erase: tool === "thaw"
	}));
}
/** The tool held while the warp is armed. Develop's brush shortcuts set the
*  brush; Escape finishes the warp, as the panel's Done does. */
const WARP_TOOL = {
	overlay: WarpOverlay,
	zoomable: true,
	onEscape: () => warpStore().getState().setWarpActive(false),
	onAction: (action) => brushAction(action, true),
	wants: (action) => brushAction(action, false)
};
//#endregion
//#region src/icons.ts
/** Icons are sized in em, so they grow with the text beside them. */
function svg(size, ...children) {
	return h("svg", {
		width: size,
		height: size,
		viewBox: "0 0 24 24",
		fill: "none",
		stroke: "currentColor",
		strokeWidth: 2,
		strokeLinecap: "round",
		strokeLinejoin: "round",
		"aria-hidden": true
	}, ...children);
}
const PATHS = {
	push: ["M5 12 h11", "M12 8 l5 4 l-5 4"],
	"twirl-cw": ["M12 4 a8 8 0 1 1 -7 4", "M5 8 l0 -4 l4 0"],
	"twirl-ccw": ["M12 4 a8 8 0 1 0 7 4", "M19 8 l0 -4 l-4 0"],
	pucker: ["M4 4 Q12 10 20 4 Q14 12 20 20 Q12 14 4 20 Q10 12 4 4 Z"],
	bloat: ["M6 6 Q12 1 18 6 Q23 12 18 18 Q12 23 6 18 Q1 12 6 6 Z"],
	turbulence: ["M3 9 C 6 5, 9 13, 12 9 S 18 5, 21 9", "M3 15 C 6 11, 9 19, 12 15 S 18 11, 21 15"],
	reconstruct: ["M5 12 a7 7 0 1 1 2 5", "M5 17 l0 -4 l4 0"],
	smooth: ["M4 14 C 8 8, 12 8, 16 14 S 20 16, 20 13"],
	freeze: [
		"M12 4 v16",
		"M5 8 l14 8",
		"M19 8 l-14 8"
	],
	thaw: [
		"M12 6 v8",
		"M9 11 l3 3 l3 -3",
		"M6 19 h12"
	]
};
function toolIcon(tool, size = "1.7em") {
	return svg(size, ...PATHS[tool].map((d) => h("path", {
		key: d,
		d
	})));
}
//#endregion
//#region src/Panel.ts
/** The side padding Channel Mixer and the core panels give their content. */
const PANEL_PADDING = { padding: 12 };
const TOOLS = [
	{
		id: "push",
		label: "Push"
	},
	{
		id: "reconstruct",
		label: "Restore"
	},
	{
		id: "twirl-cw",
		label: "Twirl CW"
	},
	{
		id: "twirl-ccw",
		label: "Twirl CCW"
	},
	{
		id: "pucker",
		label: "Pucker"
	},
	{
		id: "bloat",
		label: "Bloat"
	},
	{
		id: "turbulence",
		label: "Turbulence"
	},
	{
		id: "smooth",
		label: "Smooth"
	},
	{
		id: "freeze",
		label: "Freeze"
	},
	{
		id: "thaw",
		label: "Thaw"
	}
];
function WarpPanel() {
	const react = R();
	const a = api();
	const store = warpStore();
	const Slider = a.components.Slider;
	const { Button, Stack, tokens } = a.ui;
	const t = a.i18n.useT();
	const brush = a.develop.brush.defaults;
	const warpActive = store((s) => s.warpActive);
	const tool = store((s) => s.tool);
	const size = store((s) => s.size);
	const density = store((s) => s.density);
	const pressure = store((s) => s.pressure);
	const rate = store((s) => s.rate);
	const feather = store((s) => s.feather);
	const held = a.develop.useCanvasToolHeld();
	react.useEffect(() => {
		if (warpActive && !held) store.getState().setWarpActive(false);
	}, [warpActive, held]);
	if (!warpActive) return h(Stack, {
		gap: 8,
		style: PANEL_PADDING
	}, h(Button, {
		variant: "primary",
		full: true,
		onClick: () => store.getState().setWarpActive(true)
	}, h("span", { "aria-hidden": true }, "✎"), t("Warp")), h(Button, {
		variant: "secondary",
		full: true,
		onClick: () => void clearWarp()
	}, t("Clear warp")));
	const toolButton = (option) => {
		const selected = tool === option.id;
		return h(Button, {
			key: option.id,
			variant: "secondary",
			size: "sm",
			active: selected,
			"aria-pressed": selected,
			full: true,
			title: t(option.label),
			onClick: () => store.getState().setTool(option.id)
		}, h("span", { style: {
			display: "flex",
			flexDirection: "column",
			alignItems: "center",
			justifyContent: "center",
			gap: "3px"
		} }, toolIcon(option.id), h("span", null, t(option.label))));
	};
	const slider = (label, value, min, dflt, onChange) => react.createElement(Slider, {
		label: t(label),
		value: Math.round(value * 100),
		min,
		max: label === "Size" ? 50 : 100,
		step: 1,
		defaultValue: Math.round(dflt * 100),
		onChange: (v) => {
			onChange(v / 100);
			store.getState().setPreviewing(true);
		},
		onCommit: () => store.getState().setPreviewing(false)
	});
	return h(Stack, {
		gap: 8,
		style: PANEL_PADDING
	}, h("div", {
		title: t("Drag on the image to warp"),
		style: {
			display: "grid",
			gridTemplateColumns: "repeat(2, 1fr)",
			gap: "4px"
		}
	}, ...TOOLS.map(toolButton)), h("div", { style: {
		height: "1px",
		background: tokens.borderSubtle,
		margin: "2px 0"
	} }), h(Stack, { gap: 2 }, slider("Size", size, 1, brush.size, (v) => store.getState().setSize(v)), slider("Feather", feather, 0, brush.feather, (v) => store.getState().setFeather(v)), slider("Density", density, 1, WARP_STRENGTH, (v) => store.getState().setDensity(v)), slider("Pressure", pressure, 0, 1, (v) => store.getState().setPressure(v)), slider("Rate", rate, 1, WARP_STRENGTH, (v) => store.getState().setRate(v))), h(Button, {
		variant: "secondary",
		full: true,
		onClick: () => store.getState().setWarpActive(false)
	}, t("Done")));
}
//#endregion
//#region src/index.ts
const ID = "com.safelight.image-warp";
const TOGGLE_ACTION = `${ID}.toggle`;
let unsubscribe = null;
let unfollow = null;
function activate(api) {
	initRuntime(api);
	initStore();
	api.registerProcessingStage(buildStage());
	api.setStageTextureProvider(STAGE_ID, FIELD_KEY, async (photoId, _signal, bag) => {
		const buf = await fieldFor(photoId, bag);
		return buf ? texture(buf) : null;
	});
	clear();
	push();
	api.registerCatalogHooks({
		id: `${ID}.fields`,
		onEditCommit: async ({ editState }) => edited(editState)
	});
	sync();
	unsubscribe = subscribe();
	unfollow = warpStore().subscribe((s, prev) => {
		if (s.warpActive !== prev.warpActive) api.develop.setCanvasTool(s.warpActive ? WARP_TOOL : null);
	});
	api.registerKeybinding({
		id: TOGGLE_ACTION,
		label: "Toggle warp tool",
		category: "Develop",
		defaultCombo: "Shift+W",
		handler: () => {
			if (api.navigation.current() === "develop" && api.stores.useDevelopStore.getState().photoId) warpStore().getState().toggleWarp();
		}
	});
	api.registerPanel({
		id: `${ID}.panel`,
		title: "Warp",
		component: WarpPanel,
		defaultDock: {
			module: "develop",
			direction: "right",
			order: 7,
			width: 250
		},
		modules: ["develop"],
		onReset: () => {
			clearWarp();
		}
	});
}
function deactivate() {
	unsubscribe?.();
	unsubscribe = null;
	try {
		warpStore().getState().setWarpActive(false);
		unfollow?.();
		unfollow = null;
		const api$1 = api();
		api$1.develop.setCanvasTool(null);
		release();
		api$1.setStageTextureProvider(STAGE_ID, FIELD_KEY, null);
		api$1.unregisterProcessingStage(STAGE_ID);
	} catch {}
}
//#endregion
export { activate, deactivate };
