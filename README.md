# Image Warp for Safelight

An interactive warp for Safelight's **Develop** module: push, twirl, pucker,
bloat, turbulence, restore, smooth, and a freeze mask.

It's built for RAW: the warp is applied **non-destructively** as a GPU
**coordinate** displacement, evaluated right after crop/lens correction and
*before* the image is sampled. Because the whole pipeline below it — sampling,
white balance, exposure, noise reduction, masks, tone mapping — then runs on the
warped coordinate, the warp composes correctly with every other edit (it doesn't
re-sample raw pixels and lose them) and flows through grid thumbnails and export
exactly like a built-in geometry edit. Nothing is baked.

## Use

1. Open a photo in Develop.
2. Click **Warp** at the top of the **Image Warp** panel (or press **Shift+W**)
   to arm the tool.
3. Pick a tool in the panel, set the brush, and drag on the image. **Done** (or
   Escape) puts the tool away; **Clear warp** removes the photo's warp.

**Tools**

| Tool | Effect |
| --- | --- |
| Push | Pixels follow the drag |
| Twirl CW / CCW | Rotate pixels around the brush |
| Pucker | Pull pixels toward the centre |
| Bloat | Push pixels away from the centre |
| Turbulence | Ripple pixels around the brush |
| Restore | Fade the warp back toward none |
| Smooth | Relax / even out the displacement |
| Freeze / Thaw | Mask a region from (or back into) editing |

**Brush** — *Size* (radius), *Feather* (how much of the radius fades),
*Density* (centre strength), *Pressure* (overall scale), *Rate* (flow speed for
the continuous tools).

Edits are fully **undoable** (Ctrl+Z / Ctrl+Y) and persist with the photo.

A warp belongs to the photo it was made on, so **Paste settings** and presets
don't carry it to another photo. A photo you paste onto shows no warp after the
paste, in Develop, in its thumbnail and in exports; undo the paste to bring back
a warp of its own. A preset leaves the warp out unless you tick **Image Warp**
under **Show all**. A preset saved that way holds the warp of the photo it was
saved from, so on another photo it works like a paste: that photo shows no warp
until you undo the preset.

A virtual copy shows the warp of the photo it was made from, and pasting
between a photo and its virtual copies carries the warp, since they show the
same image. A warp you add to a copy is the copy's own.

## Build & install (dev)

```sh
npm run install-local   # bundles to dist/ and copies into Safelight's plugins dir
```

Then restart Safelight (or re-enable the extension).

## How it persists

The warp is a 256×256 displacement field. It's stored as compact binary
sidecars in the project (`.safelight/blobs/`), referenced from the photo's edit
history by a small revision token, so it round-trips through save, undo and redo
without bloating `catalog.json`. Each warp step keeps a sidecar of its own, so
undo and redo show the exact step, after an app reload too, and undoing
**Clear warp** brings the warp back. A step's sidecar is deleted when a new
warp replaces the steps that were undone, unless the photo has virtual copies,
whose histories can name those steps. Thumbnails and export draw the step the
photo is on.

Each sidecar stores only the warped parts of the field, so a small warp makes a
small file.

Steps saved by Image Warp 1.2.0 or earlier have no sidecar of their own. The
first time this version opens such a photo, it keeps the last warp 1.2.0 saved
in a sidecar of its own, so undoing to Original and reloading doesn't lose it.
After a reload, the last of those steps shows exactly its warp, and an earlier
one shows that same last saved warp. A virtual copy doesn't carry those steps'
warp. A preset saved by 1.2.0 or earlier with **Image Warp** ticked holds only
the warp's on/off switch, so it can hide a photo's warp; undo it to bring the
warp back.

If a warp's sidecar is damaged or missing, the photo opens without its warp and
a notice says so.

A step's sidecar stays on disk when an edit made outside Image Warp replaces
the undone steps, until Safelight lets extensions know about it.

## Languages

From 1.3.0, on Safelight 3.2.11 or newer, the panel, its notices and the shortcut's name follow Safelight's language: English, French, German, Simplified Chinese and Traditional Chinese. The translations are in `locales/`, keyed by the English text. Undo's step names stay in English, because they are saved with the edit.

## Requires

Safelight **3.2.11+** (for the per-photo blob API, the `geometry`-phase
extension stage, and translations). MIT licensed.
