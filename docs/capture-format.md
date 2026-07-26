# capture.json — bundle format v1

What Bobby Capture writes, and therefore what a consumer of a bundle can rely on. A bundle is one
zip:

```
bundle.zip
├── capture.json          # this manifest
├── recording.webm        # ONE continuous screen recording (MediaRecorder webm)
└── shots/step-NNN.png    # viewport screenshot per click/switch-tab step
```

The extension writes this and stops. It does not read it back, upload it, or care what does — see
the README. Where this document says "a consumer" it means whatever you point at the zip; Bobby's
House, for one, reads `capture.json` and `shots/` in the browser and never opens
`recording.webm` at all.

**Additive versioning.** `version` stays `1` across the v1.1/v1.2/v1.3 field groups below. Every
one of them is optional, so a consumer that has never heard of them keeps working — it just loses
whatever that group carried (the creator's curation, iframe provenance, pause accounting).

## Top level

| field | meaning |
|---|---|
| `version` | manifest schema version, `1` |
| `generator` | `bobby-capture/<extension version>` |
| `title` / `software` | creator-entered, free text |
| `createdEpochMs` | export time |
| `recording` | see below |
| `steps[]` | the event log, ordered by `index` |

## `recording`

| field | meaning |
|---|---|
| `file` | `recording.webm` |
| `mimeType` | e.g. `video/webm;codecs=vp9` |
| `t0EpochMs` | **the clock anchor** — `Date.now()` stamped inside `MediaRecorder.onstart` |
| `stoppedEpochMs` / `durationMs` | recording end / length |
| `width` / `height` / `frameRate` | from the video track's `getSettings()` |
| `displaySurface` (v1.2) | what the creator shared: `window` \| `monitor` \| `browser` (tab) — lets curation judge whether steps from other windows/tabs are even on camera |
| `note` | reminder that MediaRecorder webm duration headers are unreliable — remux (`ffmpeg -c copy`) before probing |

## `steps[]` (shared fields)

| field | meaning |
|---|---|
| `index` | 0-based, arrival order |
| `kind` | `click` \| `type` \| `scroll` \| `navigate` \| `switch-tab` |
| `tEpochMs` | wall-clock time of the event (`Date.now()` in the content script / SW) |
| `tMs` | **`tEpochMs − t0EpochMs`** — position in the recording. Ground truth ±~150ms. A consumer needing tighter than that can refine a single per-session offset Δ by frame-matching a few screenshots (median of matched−captured) |
| `tEndMs` | for `type`/`scroll`: span end |
| `pageUrl`, `tabId`, `tabTitle` | where it happened |
| `windowId` (v1.2) | Chrome window of the event — steps from a window the recording never framed were not on camera, and a consumer may want to drop them |
| `screenshot` / `shotMs` | `shots/step-NNN.png` + when it was actually taken (may lag `tMs` by up to ~600ms under the 2/sec quota — that's why `shotMs` is recorded) |
| `viewport` | `{w, h, dpr}` CSS px at event time |
| `windowMetrics` | `{screenX, screenY, outerW, outerH, innerW, innerH, dpr}` — for the click→video-frame coordinate transform (recording includes browser chrome; screenshots are viewport-only) |

## Per-kind fields

- **click**: `x`, `y` (CSS px, viewport-relative), `button`, `element`
  `{tag, text, aria, title, selector, rect:[x,y,w,h]}`, `clickCount` (≥2 = double-click,
  coalesced into one step).
- **type**: `text` (collapsed keystrokes; **password / cc / one-time-code fields are never
  captured**), `element`, `flushReason` (`enter|blur|click|idle|switch-field|unload`).
- **scroll**: `deltaY`. Span marker only — no screenshot, not a voiceover step.
- **navigate**: `navKind` (`committed` = full load, `spa` = history-state update).
- **switch-tab**: screenshot taken ~400ms after activation so the tab has painted.

## Iframe steps (additive v1.2 fields)

The content script runs in **every** frame (`all_frames` + `match_origin_as_fallback`). Events
inside iframes never reach the top document, so subframe steps relay up the parent chain via
`postMessage`; each hop adds its `<iframe>`'s `getBoundingClientRect()` offset (searching through
shadow roots), and the top frame stamps final `viewport`/`windowMetrics`. **Click coords stay
top-page-viewport CSS px — the coordinate contract below is unchanged.**

| field | meaning |
|---|---|
| `steps[].frameUrl` | the iframe's URL; `pageUrl` stays the top page |
| `steps[].relayHops` | iframe nesting depth the step was relayed through |
| `steps[].frameOffsetUnknown: true` | the child frame couldn't be located in its parent — `x`/`y`/`element.rect` were **dropped** (a frame-local focal would zoom the wrong spot). The click validates and renders like `switch-tab`: screenshot + timing, no zoom |

Subframe scrolls are only logged from frames ≥ 500×300 CSS px (ad rotators and tickers
self-scroll constantly). Sandboxed frames without `allow-scripts` produce no steps at all — the
video still shows the action.

## Blurred elements (v0.5.0)

Capture-time blur is a live CSS filter on the page, so pixels are masked in the recording and
screenshots at the source — nothing about it ships in the bundle format. The step log is
scrubbed to match: a click on a blurred element carries `element.text: "[blurred]"` with empty
`aria`/`title`/`selector`, and typing into a blurred field produces **no** `type` step (same
policy as password fields). Consumers should treat `"[blurred]"` like an empty label and
title the step from context, the same way they already have to when element text is empty-ish.

## Coordinate spaces (the gotcha)

Three different pixel spaces exist per step:

1. **Click coords** — CSS px, relative to the page viewport.
2. **Screenshot** — the viewport at `devicePixelRatio` scale (`captureVisibleTab`).
3. **Recording frame** — the shared *window or screen*, which includes browser chrome
   (tab strip, omnibox), at capture-device scale.

Mapping 1→3 needs `windowMetrics` (coarse) plus a one-time affine calibration on the consumer's
side (template-match one screenshot into one video frame; re-derive if `windowMetrics` change
mid-session, which indicates a window move/resize). The extension deliberately does not do this:
it records what it can measure exactly and leaves frame-space geometry to whoever needs it.

## Paused recordings (additive v1.3 fields)

The session can be paused so that a human can clear something that must not be filmed (a CAPTCHA,
a Cloudflare interstitial, a login). The MediaRecorder pauses so no frames land in the webm, and
the service worker's phase gate drops all step/screenshot/nav capture, so the verification clicks
are never recorded either. Wall-clock keeps running, so the accounting below keeps the step→video
mapping true:

**No UI in this build reaches it.** `pauseSession`/`resumeSession` live in `sw.js` but nothing
calls them: upstream they were driven by an automation driver holding a CDP handle on the service
worker, and that driver is not part of this repo. The functions and these fields are kept because
the accounting is correct and someone driving the extension externally can still use it — but out
of the box, no bundle from this build will carry a pause.

| field | meaning |
|---|---|
| `recording.pauses[]` | `{atMs, wallMs}` — video-time position where the recording paused, and how long wall-clock stopped |
| `recording.pausedTotalMs` | sum of all `wallMs` |
| `steps[].pausedBeforeMs` | wall-clock paused before this step was recorded (raw; already subtracted from the step's `tMs`/`tEndMs`/`shotMs`) |

`tMs` and `durationMs` remain **video-time** — consumers that ignore these fields keep
working, because the subtraction happened at export. `t0EpochMs + tMs` is no longer a
wall-clock identity on paused recordings; add `pausedBeforeMs` back if wall time matters.

## Reviewed bundles (additive v1.1 fields)

When the creator uses the recorder tab's REVIEW screen before exporting, the manifest gains
optional fields. `version` stays `1` — consumers that don't know these fields keep working
(they just won't honor the creator's curation):

| field | meaning |
|---|---|
| `reviewed: true` (top level) | the creator curated this bundle — their flags are authoritative and REPLACE any heuristics the consumer would otherwise apply |
| `steps[].excluded: true` | not a narrated step (still shipped in the bundle: it remains timing/span data) |
| `steps[].titleOverride` | creator-written step title; wins over the generated `Click "…"` titles |
| `recording.trim: {startMs, endMs}` | keep only this window. METADATA ONLY — the video file is untouched. A consumer should drop steps outside the window and cap the effective duration at `endMs` |

## Validation

Whatever reads a bundle should check, and refuse a bundle that fails:

- `tMs` monotonic across `steps[]`, and every `tMs` within `recording.durationMs`
- every `click` step has `x`/`y` **and** a `screenshot` that exists in `shots/`
- `recording.webm` present and not trivially small

Note the duration caveat on `recording.note`: MediaRecorder webm duration headers are unreliable,
so remux (`ffmpeg -c copy`) before probing the file rather than trusting its header.
