# Bobby Capture (Bobby's House build)

A Chrome extension that records a workflow as **one continuous screen recording + a timestamped
click/typing/navigation log + a screenshot per click**, and hands you a single `bundle.zip`.

That is the whole product. It records, you review, you download the file. What happens to the file
next is your business.

## What this build is not

This is a copy of [`bobby-capture`](https://github.com/jkishaba-creator/bobby-capture) reduced to the
capture tool alone, for [Bobby's House](https://github.com/jkishaba-creator/bobbys-house) and anyone
else who just wants bundles.

Two things upstream has that this deliberately does not:

- **No "Submit to Bobby".** The upstream review screen had a second delivery path: three fields (app
  URL, invite code, your name), then the zip went straight into a render pipeline's review inbox over
  a resumable Google Drive upload. That button, those fields, the upload machinery and the stored
  credentials are all gone — not hidden, not disabled, *absent*. **This extension makes no network
  requests of any kind.** You can check that in one command:

  ```bash
  grep -rnE "fetch\(|XMLHttpRequest|WebSocket|sendBeacon" extension/ --include=*.js | grep -v vendor/
  ```

  The only hit is a comment in `sw.js` explaining that MV3 service workers can't `fetch` a data URL.

- **No render pipeline.** Upstream also carries `tools/` (shoot runner, mission-control dashboard,
  plan compiler/linter) and a library of `plans/` and `flows/`. None of it is here. This repo is
  `extension/` and the bundle format spec, and nothing else.

Everything about the capture itself — timing, the click log, screenshots, blur/redaction, the review
screen — is unchanged from upstream v0.6.0. Hence the version: **0.6.1**, meaning "0.6.0's capture
engine with one delivery path removed", rather than a `1.0.0` implying it is somehow further along.

## Install (load unpacked)

1. Chrome → `chrome://extensions` → toggle **Developer mode** (top right).
2. **Load unpacked** → select this repo's `extension/` folder.
3. Pin "Bobby Capture" to the toolbar.

## Record a workflow

1. Click the extension icon → enter a **title** (required) and a **software** tag → **Start
   recording**.
2. A **recorder tab** opens → **Choose what to record** → in Chrome's share dialog pick the **Chrome
   window** (so tab switches stay on camera; pick the whole screen only if the workflow leaves the
   browser). You are returned to your original tab automatically. **Keep the recorder tab open** — it
   holds the recording.
3. Click **Hide** on Chrome's "sharing your screen" bar so it stays out of the video, then click
   through the workflow. The badge shows **REC** and the popup shows a live step count.
4. **Stop recording** — from the popup, the recorder tab, or Chrome's own "Stop sharing" bar; all
   three do the same thing. The recorder tab becomes the **review screen**: play it back, untick
   steps that are not real steps (focus clicks and navigations come pre-unticked), rename steps, and
   trim dead air off each end with the playhead buttons.
5. **Download bundle.zip.** A save dialog offers `bobby-capture/<title>-<timestamp>.zip`.

Your review edits never touch the recording. They ship as metadata in `capture.json`
(`excluded`, `titleOverride`, `recording.trim`, `reviewed: true`), so whatever reads the bundle can
honour them — see "Reviewed bundles" in [docs/capture-format.md](docs/capture-format.md).

## Keeping sensitive things out of the capture

Worth knowing before you record something real, because a screen recording is unforgiving:

- **Password, card and one-time-code fields are never recorded.** Not the keystrokes, not the value.
- **Blur sensitive info** (popup → "Blur sensitive info"): tick "Auto-blur while recording" plus the
  categories to mask (emails, phones, SSNs, cards, IP/MAC), and/or **Pick elements to hide on this
  page…** and click anything that must never appear. The blur is a live CSS filter on the page
  itself, so the video, the screenshots and the thumbnails are all masked *at the source*, and the
  step log is scrubbed to match — blurred elements report `[blurred]` with no selector or aria text,
  and typing into a blurred field is dropped the same way a password field is.
- There is deliberately **no peek/reveal**. Unmasking mid-recording would defeat the point.

## The bundle

```
bundle.zip
├── capture.json        format v1 — steps, timings, viewport, click points, review edits
├── recording.webm      the continuous screen recording, untouched
└── shots/step-NNN.png  one screenshot per click
```

Full spec, including the additive v1.1+ review fields and the pause accounting:
[docs/capture-format.md](docs/capture-format.md).

`recording.webm` is usually most of the file — routinely 50–200MB. A consumer that only wants the
steps and screenshots can read the zip and skip that entry entirely; Bobby's House reads the bundle
in the browser and never uploads the video at all.

## Permissions, and why each one

| Permission | Why |
| ---------- | --- |
| `tabs`, `webNavigation` | Log navigations and tab switches as steps, and jump you back to your workflow tab. |
| `downloads` | Save `bundle.zip`. This is the only way anything leaves the extension. |
| `scripting` + `host_permissions: <all_urls>` | Inject the step logger into tabs already open when recording starts, and `captureVisibleTab` for the per-click screenshot. Both need broad host access because a workflow can visit any site. |
| `storage` | The blur settings (`blurEnabled`, `blurPresets`) and the recording state machine. Nothing about delivery is stored — there is no delivery config left to store. |

No `identity`, no `cookies`, no remote code, and nothing is loaded from a CDN — `vendor/jszip.min.js`
is committed.

## Packaging a build for distribution

Bobby's House vendors a built zip at `public/bobby-capture-extension-v<version>.zip` so that
installing never leaves the site, and each release here carries the same artifact. To cut one, from
the repo root:

```bash
zip -r bobby-capture-extension-v0.6.1.zip extension
```

Two things about that command are load-bearing:

- **Zip the `extension` folder, not its contents.** Every entry must be prefixed `extension/`, so the
  download unpacks into one folder you can hand to "Load unpacked". Running `zip` from *inside*
  `extension/` drops the prefix and unpacks as loose files instead.
- **Entry names must use forward slashes.** `Compress-Archive` on Windows PowerShell 5.1 writes
  backslashes, which unpack into a flat mess on macOS and Linux. Use `zip`, or any tool that writes
  POSIX separators.

Check a build before shipping it — every line should start `extension/` and contain no backslashes:

```bash
python -m zipfile -l bobby-capture-extension-v0.6.1.zip
```

## Credits

- `extension/blur.js` is derived from [mimik](https://github.com/westpoint-io/mimik) (MIT) — see the
  attribution header in the file. Class and attribute prefixes are renamed to `bobby-` for collision
  safety and the i18n strings are inlined.
- `extension/vendor/jszip.min.js` is [JSZip](https://stuk.github.io/jszip/) (MIT), vendored so the
  extension loads no remote code.
