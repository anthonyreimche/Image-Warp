// Per-photo persistence + history wiring for the warp field.
//
// The field bytes live in binary sidecars (api.develop.put/getPhotoData); the
// photo's paramBag carries only a revision token (fieldRev), and the photo it
// was made on (fieldOwner), which commitEdit snapshots and undo/redo restore.
// Revisions are numbered per photo, so a step is known by both. Revision 0 is
// no warp, and so is a revision an unrelated photo's steps made, which pasted
// settings carry without its sidecars. A virtual copy shares its master's
// image, so a step of the master's (or of another copy's) that its history
// names shows that photo's field.
//
// Two kinds of sidecar per photo:
// - CURRENT_KEY holds the field the photo shows now. Thumbnails and exports of
//   a photo that isn't open draw it, so every change of the shown revision
//   (a stroke, a clear, an undo, a redo) writes it.
// - stepKey(rev) holds each committed revision, so an undo or redo after an app
//   reload shows exactly that step's field. The steps of a redo branch a new
//   warp replaces have theirs deleted.
// - LEGACY_KEY holds the last field Image Warp 1.2.0 or earlier saved, whose
//   steps have no sidecars of their own. It is copied from CURRENT_KEY the
//   first time that is read, because undoing to no warp deletes CURRENT_KEY.
//
// Decoded revisions are kept in a small in-memory FIFO for in-session undo.

import { api } from "./runtime";
import { ENABLED_PARAM, FIELD_KEY, FIELD_OWNER_PARAM, FIELD_REV_PARAM, STAGE_ID } from "./warp-stage";
import * as field from "./field";
import type { CatalogPhoto, EditSnapshot, EditState } from "./safelight";

const CURRENT_KEY = "warpField";
const stepKey = (rev: number): string => `${CURRENT_KEY}-r${rev}`;
const LEGACY_KEY = `${CURRENT_KEY}-legacy`;

/** The warp a step shows: revision `rev` of the field photo `owner` made
 *  (none at revision 0, whoever the owner). */
interface Step {
  owner: string;
  rev: number;
}

const noWarp = (photoId: string): Step => ({ owner: photoId, rev: 0 });
const stepId = (step: Step): string => (step.rev === 0 ? "0" : `${step.owner}:${step.rev}`);
/** Photo `photoId` showing `step`. */
const viewKey = (photoId: string, step: Step): string => `${photoId}|${stepId(step)}`;

const MEMO_MAX = 64;
const memo = new Map<string, Float32Array>(); // stepId -> field copy
let revCounter = 0;
/** The step each photo opened this session was last shown at, which a frame
 *  of it draws when it is no longer open (fieldFor), or the step an edit made
 *  outside Develop since moved it to. */
const shown = new Map<string, Step>();
/** The step each photo's field was last made from for a frame (fieldFor),
 *  which Safelight keeps until it is let go. */
const madeFrom = new Map<string, string>();
/** The revision each photo's CURRENT_KEY sidecar holds, where known (0: none). */
const savedRev = new Map<string, number>();
/** The revision each photo's LEGACY_KEY sidecar holds, where known. */
const legacyRev = new Map<string, number>();

/** The viewKey last reflected into the live field — guards the subscription
 *  from reloading a state we already show (e.g. our own commit). */
let appliedKey = "";
/** The viewKey whose sidecars are being read, while they are. */
let readingKey = "";

function devStore() {
  return api().stores.useDevelopStore;
}

function rawRevOf(paramBag: Readonly<Record<string, unknown>> | undefined): number {
  const v = paramBag?.[FIELD_REV_PARAM];
  return typeof v === "number" ? v : 0;
}

let roots: { photos: readonly CatalogPhoto[]; of: Map<string, string> } | null = null;

/** The photo whose image photo `id` shows: its master for a virtual copy. */
function rootOf(id: string): string {
  const photos = api().stores.useCatalogStore.getState().photos;
  if (roots?.photos !== photos) roots = { photos, of: new Map(photos.map((p) => [p.id, p.copyOf ?? p.id])) };
  return roots.of.get(id) ?? id;
}

/** Whether another photo shows photo `photoId`'s image: its master or a
 *  virtual copy, whose histories can name its steps. */
function hasCopies(photoId: string): boolean {
  const root = rootOf(photoId);
  return roots?.photos.some((p) => p.id !== photoId && (p.copyOf ?? p.id) === root) ?? false;
}

/** The step `paramBag` shows on photo `photoId`. A bag saved before
 *  fieldOwner existed names one of the photo's own. */
function stepOf(paramBag: Readonly<Record<string, unknown>> | undefined, photoId: string): Step {
  const owner = paramBag?.[FIELD_OWNER_PARAM];
  const rev = rawRevOf(paramBag);
  if (owner === undefined || owner === photoId) return { owner: photoId, rev };
  if (typeof owner === "string" && rootOf(owner) === rootOf(photoId)) return { owner, rev };
  return noWarp(photoId);
}

/** The open photo's viewKey; "" with none open. */
function currentKey(): string {
  const { paramBag, photoId } = devStore().getState();
  return photoId ? viewKey(photoId, stepOf(paramBag, photoId)) : "";
}

function memoSet(key: string, buf: Float32Array): void {
  memo.set(key, buf);
  if (memo.size > MEMO_MAX) {
    const oldest = memo.keys().next().value as string | undefined;
    if (oldest !== undefined) memo.delete(oldest);
  }
}

/** Make photo `photoId`'s current field revision `rev` (`bytes`; null for none). */
function saveCurrent(photoId: string, rev: number, bytes: Uint8Array | null): void {
  api().develop.putPhotoData(CURRENT_KEY, bytes, photoId);
  savedRev.set(photoId, rev);
}

/** The revisions of this photo's own sidecars that `steps` show. */
function historyRevs(steps: readonly EditSnapshot[], photoId: string): Set<number> {
  const own = steps.map((s) => stepOf(s.paramBag, photoId)).filter((step) => step.owner === photoId);
  return new Set(own.map((step) => step.rev));
}

/** A revision above every one this session and the open photo's history hold,
 *  so a new step never reuses a redo branch's number. */
function nextRev(): number {
  for (const step of devStore().getState().history) revCounter = Math.max(revCounter, rawRevOf(step.paramBag));
  return ++revCounter;
}

/** Delete the sidecars of the steps past the history's current one, which the
 *  commit about to happen replaces, unless an earlier step shares them, and
 *  the kept 1.2.0 field once no step left in the history is one of its. A
 *  photo with a master or virtual copies keeps them: their histories can name
 *  its steps. */
function dropRedoBranch(photoId: string): void {
  if (hasCopies(photoId)) return;
  const { history, historyIndex } = devStore().getState();
  const kept = historyRevs(history.slice(0, historyIndex + 1), photoId);
  for (const rev of historyRevs(history.slice(historyIndex + 1), photoId)) {
    if (rev !== 0 && !kept.has(rev)) api().develop.putPhotoData(stepKey(rev), null, photoId);
  }
  const legacy = legacyRev.get(photoId);
  if (legacy !== undefined && ![...kept].some((rev) => rev !== 0 && rev <= legacy)) {
    api().develop.putPhotoData(LEGACY_KEY, null, photoId);
    legacyRev.delete(photoId);
  }
}

/** Commit the current field as a new revision: store it, point the photo at it,
 *  and checkpoint history. Call at the end of a stroke (or a panel action). */
export async function commit(label: string): Promise<void> {
  const photoId = devStore().getState().photoId;
  if (!photoId) return;
  const rev = nextRev();
  const step = { owner: photoId, rev };
  memoSet(stepId(step), field.getField().slice());
  appliedKey = viewKey(photoId, step);
  readingKey = "";
  shown.set(photoId, step);
  const bytes = field.serialize(rev);
  api().develop.putPhotoData(stepKey(rev), bytes, photoId);
  saveCurrent(photoId, rev, bytes);
  dropRedoBranch(photoId);
  devStore().getState().setDynParams({
    [FIELD_REV_PARAM]: rev,
    [FIELD_OWNER_PARAM]: photoId,
    [ENABLED_PARAM]: field.hasWarp() ? 1 : 0,
  });
  await devStore().getState().commitEdit(label, { detail: "Brush stroke" });
}

/** Wipe the warp on the current photo and checkpoint it, unless it has none.
 *  The cleared steps keep their sidecars, so undoing the clear brings them back. */
export async function clearWarp(): Promise<void> {
  const { photoId, paramBag } = devStore().getState();
  if (!photoId) return;
  const step = stepOf(paramBag, photoId);
  if (step.rev === 0) return;
  const shownKey = viewKey(photoId, step);
  if (appliedKey === shownKey && readingKey !== shownKey && field.isEmpty()) return;
  field.clear();
  field.push();
  appliedKey = viewKey(photoId, noWarp(photoId));
  readingKey = "";
  shown.set(photoId, noWarp(photoId));
  saveCurrent(photoId, 0, null);
  dropRedoBranch(photoId);
  devStore().getState().setDynParams({
    [FIELD_REV_PARAM]: 0,
    [ENABLED_PARAM]: 0,
  });
  await devStore().getState().commitEdit("Clear warp", { detail: "Warp cleared" });
}

/** Reflect the current photo + its fieldRev into the live field + GPU texture.
 *  Idempotent; safe to call often. */
export function sync(): void {
  const photoId = devStore().getState().photoId;
  if (!photoId) {
    field.clear();
    field.push();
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
    field.clear();
    field.push();
    const saved = savedRev.get(photoId);
    if (saved !== undefined && saved !== 0) saveCurrent(photoId, 0, null);
    return;
  }

  revCounter = Math.max(revCounter, rev);

  const cached = memo.get(stepId(step));
  if (cached) {
    field.setFrom(cached);
    field.push();
    if (own && savedRev.get(photoId) !== rev) saveCurrent(photoId, rev, field.serialize(rev));
    return;
  }

  // Not in memory: read the sidecars. Until they land the photo shows
  // unwarped, not the previous photo's warp.
  readingKey = key;
  field.clear();
  field.push();
  const current = () => currentKey() === key;
  const warpOn = bag[ENABLED_PARAM] !== 0;
  const owned = bag[FIELD_OWNER_PARAM] === photoId;
  void (own ? readStep(photoId, rev, warpOn, owned) : readShared(step, warpOn))
    .then((found) => {
      if (!current()) return;
      if (readingKey === key) readingKey = "";
      if (found.savedRev !== undefined) savedRev.set(photoId, found.savedRev);
      if (found.missing) warnUnread(photoId, step);
      if (!found.buf) return;
      memoSet(stepId(step), found.buf.slice());
      field.setFrom(found.buf);
      field.push();
      if (found.write) saveCurrent(photoId, rev, found.write);
    })
    .catch((err: unknown) => {
      console.error("[image-warp] couldn't read the photo's warp", err);
      if (!current()) return;
      if (readingKey === key) readingKey = "";
      warnUnread(photoId, step);
    });
}

/** Tell the person photo `photoId` shows `step` without its warp. A step of
 *  another photo's leaves that photo's sidecar alone: a new stroke makes a
 *  step of this photo's own. */
function warnUnread(photoId: string, step: Step): void {
  api().ui.notify({ message: unreadMessage(photoId, step), tone: "warning" });
}

function unreadMessage(photoId: string, step: Step): string {
  const { t } = api().i18n;
  if (step.owner === photoId) {
    return t("Couldn't read the warp saved with this photo, so it's showing without it. A new warp stroke replaces the saved one.");
  }
  return step.owner === rootOf(photoId)
    ? t("Couldn't read the warp this step takes from the master photo, so it's showing without it. A new warp stroke makes a warp of this photo's own and leaves the master's as it is.")
    : t("Couldn't read the warp this step takes from a virtual copy of this photo, so it's showing without it. A new warp stroke makes a warp of this photo's own and leaves the copy's as it is.");
}

interface FoundStep {
  /** The step's field; null for none. */
  buf: Float32Array | null;
  /** The step's sidecar, to write as the photo's current field; null when
   *  that already holds what the step shows. */
  write: Uint8Array | null;
  /** The revision the photo's current field sidecar holds, where read. */
  savedRev?: number;
  /** Whether the step warps but no sidecar holds a field for it, while the
   *  step is stamped as this photo's or some sidecar of this photo's exists:
   *  an unstamped step with none at all is one pasted from a photo warped
   *  before fieldOwner existed. */
  missing: boolean;
}

/** Revision `rev` of photo `photoId`'s field, read from its sidecars. A step
 *  saved before each step had a sidecar of its own (Image Warp 1.2.0 and
 *  earlier) shows the last field that version saved, unless it turned the
 *  warp off. `owned`: the step is stamped as this photo's. */
async function readStep(photoId: string, rev: number, warpOn: boolean, owned: boolean): Promise<FoundStep> {
  const read = (key: string) => api().develop.getPhotoData(key, photoId);
  const currentBytes = await read(CURRENT_KEY);
  const saved = currentBytes ? field.parse(currentBytes) : null;
  const found = (buf: Float32Array | null, write: Uint8Array | null, missing = false): FoundStep => ({
    buf,
    write,
    savedRev: saved ? saved.rev : 0,
    missing,
  });
  if (currentBytes && saved?.legacy) await keepLegacy(photoId, saved.rev, currentBytes);
  if (saved && saved.rev === rev) return found(saved.buf, null);
  const stepBytes = await read(stepKey(rev));
  const step = stepBytes ? field.parse(stepBytes) : null;
  if (stepBytes && step && step.rev === rev) return found(step.buf, stepBytes);
  if (!warpOn) return found(null, null);
  const legacyBytes = await read(LEGACY_KEY);
  const legacy = legacyBytes ? field.parse(legacyBytes) : null;
  if (!legacy || rev > legacy.rev) {
    const anySidecar = currentBytes !== null || stepBytes !== null || legacyBytes !== null;
    return found(null, null, owned || anySidecar);
  }
  legacyRev.set(photoId, legacy.rev);
  return found(legacy.buf, legacy.rev === rev ? legacyBytes : null);
}

/** `step` of another photo showing the same image (a virtual copy's master,
 *  or another copy), read from that photo's step sidecar. The current field
 *  sidecar holds only the photo's own steps, so it is left alone. */
async function readShared(step: Step, warpOn: boolean): Promise<FoundStep> {
  const bytes = await api().develop.getPhotoData(stepKey(step.rev), step.owner);
  const parsed = bytes ? field.parse(bytes) : null;
  const buf = parsed && parsed.rev === step.rev ? parsed.buf : null;
  return { buf, write: null, missing: buf === null && warpOn };
}

/** Copy a current field Image Warp 1.2.0 or earlier saved (`bytes`, at
 *  revision `rev`) to LEGACY_KEY, unless it already holds it. */
async function keepLegacy(photoId: string, rev: number, bytes: Uint8Array): Promise<void> {
  if (legacyRev.get(photoId) === rev) return;
  const keptBytes = await api().develop.getPhotoData(LEGACY_KEY, photoId);
  const kept = keptBytes ? field.parse(keptBytes) : null;
  if (!kept || kept.rev !== rev) api().develop.putPhotoData(LEGACY_KEY, bytes, photoId);
  legacyRev.set(photoId, rev);
}

/** The field a frame of photo `photoId` (whose param bag is `bag`, where known)
 *  draws when it isn't the open one: the step it was last shown at this
 *  session, else the one saved with it; null for none, as for a bag naming
 *  no warp or an unrelated photo's step. Never the open photo's. */
export async function fieldFor(photoId: string, bag?: Readonly<Record<string, unknown>>): Promise<Float32Array | null> {
  const named = bag ? stepOf(bag, photoId) : undefined;
  if (named) madeFrom.set(photoId, stepId(named));
  if (named?.rev === 0) return null;
  const step = shown.get(photoId) ?? (named && named.owner !== photoId ? named : undefined);
  if (step?.rev === 0) return null;
  const kept = step ? memo.get(stepId(step)) : undefined;
  if (kept) return kept;
  if (step && step.owner !== photoId) return (await readShared(step, false)).buf;
  const rev = step?.rev;
  const bytes = await api().develop.getPhotoData(CURRENT_KEY, photoId);
  const parsed = bytes ? field.parse(bytes) : null;
  if (rev === undefined || (parsed && parsed.rev === rev)) return parsed ? parsed.buf : null;
  const stepBytes = await api().develop.getPhotoData(stepKey(rev), photoId);
  const saved = stepBytes ? field.parse(stepBytes) : null;
  return saved && saved.rev === rev ? saved.buf : null;
}

/** An edit committed to a photo outside Develop (Paste Settings or a preset
 *  in the Library, a batch): when it changes the photo's warp, the field
 *  Safelight keeps for the photo's thumbnails and exports is let go, to be
 *  made again from the edit. The open photo's is Develop's (sync). */
export function edited(editState: EditState): void {
  const { photoId } = editState;
  if (photoId === devStore().getState().photoId) return;
  const step = stepOf(editState.stack[editState.currentIndex]?.paramBag, photoId);
  if (shown.has(photoId)) shown.set(photoId, step);
  const made = madeFrom.get(photoId);
  if (made === undefined || made === stepId(step)) return;
  madeFrom.delete(photoId);
  api().dropStageTextureVariants(STAGE_ID, FIELD_KEY, photoId);
}

/** Subscribe to develop-store changes; resync whenever the photo or the step
 *  its warp shows changes (photo switch, undo, redo, preset, reload). */
export function subscribe(): () => void {
  let last = currentKey();
  return devStore().subscribe((s) => {
    const key = s.photoId ? viewKey(s.photoId, stepOf(s.paramBag, s.photoId)) : "";
    if (key === last) return;
    last = key;
    sync();
  });
}
