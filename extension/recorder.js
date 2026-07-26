// Bobby Capture — recorder page.
// A visible extension tab that owns the screen-recording stream. It exists
// because getDisplayMedia needs a real user gesture in a real page — the
// MV3-safe way to open Chrome's share picker. After Stop it becomes the REVIEW
// screen (play back, trim head/tail, untick/rename steps) and only then
// assembles and downloads the export bundle (blob URLs + downloads API work here).
//
// ONE DELIVERY PATH: the bundle is downloaded to disk. That is the whole of it.
// The upstream build had a second one — a green "Submit to Bobby" button that
// asked a Bobby app for a Google Drive resumable upload URL (with an invite code
// in an `x-submit-pin` header), PUT the zip there in 8MB chunks, and registered
// it in a review inbox. This build does not do that and holds no code that
// could: no app URL, no invite code, no network call anywhere in the extension.
// You take the zip and you decide what reads it. See README.md.
//
// Clock contract: t0EpochMs is stamped with Date.now() inside recorder.onstart —
// the same clock the content scripts use for step timestamps.
//
// Review contract: edits are METADATA ONLY. The recording ships untouched; the
// bundle gains optional per-step `excluded`/`titleOverride`, a
// `recording.trim {startMs,endMs}`, and a top-level `reviewed: true`. Old
// consumers that ignore these fields keep working (additive v1.1 —
// docs/capture-format.md).

let recorder = null;
let stream = null;
let t0EpochMs = null;
let stoppedEpochMs = null;
// Local pause accounting (review-screen timeline only; the bundle's numbers come
// from the SW's accounting via export meta — both are fed by the same messages).
let pausedTotalMs = 0;
let pauseStartedAt = null;
let mimeType = "";
let trackSettings = null;
let stopPromise = null;
let exporting = false;
let pendingChunkWrites = [];
let firstChunkError = null;
let review = null; // { cards, trimStartMs, trimEndMs, durationMs } — null until review mode opens

const $ = (id) => document.getElementById(id);
const status = (t) => ($("status").textContent = t);

function pickMime() {
  const candidates = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}

async function startCapture() {
  $("choose").disabled = true;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: { displaySurface: "window", frameRate: { ideal: 30, max: 30 } },
      selfBrowserSurface: "exclude",
    });
  } catch (e) {
    // Creator hit Cancel in the picker.
    chrome.runtime.sendMessage({ type: "rec-cancelled" }).catch(() => {});
    window.close();
    return;
  }

  const [track] = stream.getVideoTracks();
  trackSettings = track.getSettings ? track.getSettings() : {};
  mimeType = pickMime();
  recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });

  recorder.ondataavailable = (e) => {
    if (!e.data || e.data.size === 0) return;
    // Track every write: a quota error here would otherwise silently truncate
    // the recording, discovered only at render time.
    pendingChunkWrites.push(
      BobbyDB.add("chunks", e.data).catch((err) => {
        if (!firstChunkError) firstChunkError = err;
        status("⚠ Recording data failed to save (disk full?) — stop and check: " + (err.message || err));
      })
    );
  };

  stopPromise = new Promise((resolve) => {
    recorder.onstop = () => {
      stoppedEpochMs = stoppedEpochMs || Date.now();
      resolve();
    };
  });

  const started = new Promise((resolve, reject) => {
    recorder.onstart = () => {
      t0EpochMs = Date.now();
      resolve();
    };
    recorder.onerror = (e) => reject(e.error || new Error("MediaRecorder error"));
  });

  // Creator can also end via Chrome's "Stop sharing" bar — route through the
  // service worker so state/meta stay consistent (it comes back as stop-review).
  track.onended = () => {
    stoppedEpochMs = Date.now();
    if (recorder && recorder.state !== "inactive") recorder.stop();
    chrome.runtime.sendMessage({ type: "track-ended" }).catch(() => {});
  };

  recorder.start(1000); // 1s timeslices -> chunks flow into IndexedDB as we go
  await started;
  await BobbyDB.put("meta", "recording", {
    t0EpochMs,
    mimeType,
    width: trackSettings.width || null,
    height: trackSettings.height || null,
    frameRate: trackSettings.frameRate || null,
    displaySurface: trackSettings.displaySurface || null, // "window" | "monitor" | "browser"
  });

  $("pre").style.display = "none";
  $("stop").style.display = "inline-block";
  status("Recording — switch back to your tutorial tab.");
  chrome.runtime.sendMessage({ type: "rec-started", t0EpochMs }).catch(() => {});
}

/** Stop the MediaRecorder + stream and make sure every chunk landed in IndexedDB.
 *  Safe to call more than once (review first, export later). */
async function stopRecording() {
  if (pauseStartedAt) {
    // Stopped while paused — close the local span so review timeline math holds.
    pausedTotalMs += Date.now() - pauseStartedAt;
    pauseStartedAt = null;
  }
  if (recorder && recorder.state !== "inactive") {
    stoppedEpochMs = Date.now();
    recorder.stop();
  }
  if (stopPromise) await stopPromise;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  await Promise.allSettled(pendingChunkWrites);
  if (firstChunkError) {
    throw new Error(
      "Recording data was lost while saving (disk quota?): " + (firstChunkError.message || firstChunkError)
    );
  }
}

// ---- review mode --------------------------------------------------------------
// The pre-tick heuristics are the same defaults a consumer would apply to an
// un-reviewed bundle, shown here so the creator sees them and can override them.
// Their edits win: a reviewed bundle carries `reviewed: true`, which tells the
// consumer to trust these flags instead of re-deriving its own.

const CONTAINER_AREA_FRAC = 0.3;
const REPEAT_CLICK_MS = 10_000;

const cleanLabel = (s) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
const clickLabel = (s) => cleanLabel(s.element?.text) || cleanLabel(s.element?.aria) || cleanLabel(s.element?.title);

function defaultTitle(s) {
  if (s.kind === "click") {
    const label = clickLabel(s);
    return label ? `Click "${label}"` : `Click the ${s.element?.tag || "control"}`;
  }
  if (s.kind === "type") {
    const text = cleanLabel(s.text);
    return `Type "${text.length > 40 ? text.slice(0, 40) + "…" : text}"`;
  }
  return s.kind === "switch-tab" ? "Switch tab" : s.kind[0].toUpperCase() + s.kind.slice(1);
}

/** Returns Map(index -> {ticked, why}) — why is shown to the creator in review. */
function preTick(steps) {
  const out = new Map();
  let lastKeptClick = null;
  for (const s of steps) {
    if (s.kind === "click") {
      const rect = s.element?.rect;
      const vp = s.viewport;
      const areaFrac = rect && vp && vp.w * vp.h > 0 ? (rect[2] * rect[3]) / (vp.w * vp.h) : 0;
      if (areaFrac > CONTAINER_AREA_FRAC) {
        out.set(s.index, { ticked: false, why: "looks like a focus click (huge target)" });
        continue;
      }
      if (
        lastKeptClick &&
        s.element?.selector &&
        s.element.selector === lastKeptClick.element?.selector &&
        s.tMs - lastKeptClick.tMs < REPEAT_CLICK_MS
      ) {
        out.set(s.index, { ticked: false, why: "repeat click on the same control" });
        continue;
      }
      out.set(s.index, { ticked: true });
      lastKeptClick = s;
      continue;
    }
    if (s.kind === "type" && cleanLabel(s.text)) {
      out.set(s.index, { ticked: true });
      continue;
    }
    out.set(s.index, { ticked: false, why: "implicit in the footage" });
  }
  return out;
}

async function enterReview() {
  if (review) return; // already reviewing (e.g. stop-share bar + popup Stop)

  const recMeta = (await BobbyDB.get("meta", "recording")) || {};
  const chunks = await BobbyDB.getAll("chunks");
  if (!chunks.length) throw new Error("No recording data captured.");
  const blob = new Blob(chunks, { type: recMeta.mimeType || "video/webm" });
  const player = $("player");
  player.src = URL.createObjectURL(blob);

  const t0 = recMeta.t0EpochMs ?? t0EpochMs;
  const durationMs = stoppedEpochMs && t0 ? stoppedEpochMs - t0 - pausedTotalMs : 0;

  // MediaRecorder webm has no duration header — the blob may report Infinity.
  // The classic trick: seek far past the end once, and the real duration appears.
  player.addEventListener(
    "loadedmetadata",
    () => {
      if (player.duration === Infinity) {
        player.currentTime = 1e9;
        player.addEventListener("seeked", () => (player.currentTime = 0), { once: true });
      }
    },
    { once: true }
  );

  const stepRecords = (await BobbyDB.getAll("steps")).sort((a, b) => a.index - b.index);
  const withT = stepRecords.map((s) => ({ ...s, tMs: Math.max(0, s.tEpochMs - t0 - (s.pausedBeforeMs || 0)) }));
  const ticks = preTick(withT);

  const list = $("steps");
  const cards = [];
  for (const s of withT) {
    const tick = ticks.get(s.index) ?? { ticked: false, why: "unknown step kind" };
    const card = document.createElement("div");
    card.className = "card" + (tick.ticked ? "" : " off");

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = tick.ticked;

    let thumb;
    const shot = await BobbyDB.get("shots", s.index).catch(() => null);
    if (shot) {
      thumb = document.createElement("img");
      thumb.src = URL.createObjectURL(shot);
    } else {
      thumb = document.createElement("div");
      thumb.className = "noimg";
      thumb.textContent = s.kind;
    }

    const mid = document.createElement("div");
    mid.className = "mid";
    const titleInput = document.createElement("input");
    titleInput.type = "text";
    const def = defaultTitle(s);
    titleInput.value = def;
    const sub = document.createElement("div");
    sub.className = "sub";
    sub.innerHTML =
      `${(s.tMs / 1000).toFixed(1)}s · ${s.kind}` +
      (tick.why ? ` · <span class="why">unticked: ${tick.why}</span>` : "");
    mid.append(titleInput, sub);

    const seek = document.createElement("button");
    seek.className = "seek";
    seek.textContent = "▶ " + (s.tMs / 1000).toFixed(1) + "s";
    seek.addEventListener("click", () => {
      player.currentTime = s.tMs / 1000;
      player.play().catch(() => {});
    });

    cb.addEventListener("change", () => card.classList.toggle("off", !cb.checked));
    card.append(cb, thumb, mid, seek);
    list.append(card);
    cards.push({ index: s.index, tMs: s.tMs, cb, titleInput, defaultTitle: def, card });
  }

  review = { cards, trimStartMs: 0, trimEndMs: durationMs, durationMs };

  const applyTrim = () => {
    const { trimStartMs, trimEndMs, durationMs } = review;
    const trimmed = trimStartMs > 250 || trimEndMs < durationMs - 250;
    $("trimLabel").textContent = trimmed
      ? `${(trimStartMs / 1000).toFixed(1)}s → ${(trimEndMs / 1000).toFixed(1)}s (of ${(durationMs / 1000).toFixed(1)}s)`
      : "full recording";
    for (const c of review.cards) {
      const out = c.tMs < trimStartMs || c.tMs > trimEndMs;
      c.card.classList.toggle("trimmed", out);
      c.cb.disabled = out;
      if (out) {
        c.cb.checked = false;
        c.card.classList.add("off");
      }
    }
  };
  $("trimStart").addEventListener("click", () => {
    review.trimStartMs = Math.min(Math.round(player.currentTime * 1000), review.trimEndMs - 500);
    applyTrim();
  });
  $("trimEnd").addEventListener("click", () => {
    review.trimEndMs = Math.max(Math.round(player.currentTime * 1000), review.trimStartMs + 500);
    applyTrim();
  });
  $("trimClear").addEventListener("click", () => {
    review.trimStartMs = 0;
    review.trimEndMs = review.durationMs;
    applyTrim();
    for (const c of review.cards) {
      const tick = ticks.get(c.index);
      c.cb.checked = !!tick?.ticked;
      c.card.classList.toggle("off", !c.cb.checked);
    }
  });
  applyTrim();

  $("stop").style.display = "none";
  $("pre").style.display = "none";
  $("review").style.display = "block";
  status(`Review the ${cards.length} captured step(s), then export.`);
}

/** null when the creator never reviewed (legacy direct-export path). */
function collectEdits() {
  if (!review) return null;
  const trimmed = review.trimStartMs > 250 || review.trimEndMs < review.durationMs - 250;
  const steps = new Map();
  for (const c of review.cards) {
    const title = c.titleInput.value.trim();
    steps.set(c.index, {
      excluded: !c.cb.checked,
      titleOverride: title && title !== c.defaultTitle ? title.slice(0, 80) : undefined,
    });
  }
  return {
    reviewed: true,
    trim: trimmed ? { startMs: Math.round(review.trimStartMs), endMs: Math.round(review.trimEndMs) } : undefined,
    steps,
  };
}

// ---- bundle assembly --------------------------------------------------------------
// One consumer now: the download below. This used to be shared with a second
// delivery path that POSTed the zip straight to the Bobby app; see the note at
// the top of this file for why that path is gone.

async function buildBundle(meta) {
  await stopRecording(); // no-op if review mode already stopped everything

  const edits = collectEdits();
  const recMeta = (await BobbyDB.get("meta", "recording")) || {};
  const chunks = await BobbyDB.getAll("chunks");
  if (!chunks.length) throw new Error("No recording data captured.");
  const recordingBlob = new Blob(chunks, { type: recMeta.mimeType || "video/webm" });

  const stepRecords = (await BobbyDB.getAll("steps")).sort((a, b) => a.index - b.index);
  const t0 = recMeta.t0EpochMs ?? t0EpochMs;

  const steps = stepRecords.map((s) => {
    const e = edits?.steps.get(s.index);
    const paused = s.pausedBeforeMs || 0; // wall-clock paused before this step (v1.3)
    return {
      ...s,
      tMs: Math.max(0, s.tEpochMs - t0 - paused),
      tEndMs: s.tEndEpochMs ? Math.max(0, s.tEndEpochMs - t0 - paused) : undefined,
      shotMs: s.shotEpochMs ? Math.max(0, s.shotEpochMs - t0 - paused) : undefined,
      excluded: e?.excluded ? true : undefined,
      titleOverride: e?.titleOverride,
    };
  });

  const captureJson = {
    version: 1,
    generator: `bobby-capture/${meta.extensionVersion || "0.0.0"}`,
    title: meta.title,
    software: meta.software,
    createdEpochMs: Date.now(),
    reviewed: edits ? true : undefined,
    recording: {
      file: "recording.webm",
      mimeType: recMeta.mimeType || "video/webm",
      t0EpochMs: t0,
      stoppedEpochMs: stoppedEpochMs,
      // Video time: wall span minus everything the MediaRecorder spent paused.
      durationMs: stoppedEpochMs && t0 ? stoppedEpochMs - t0 - (meta.pausedTotalMs || 0) : null,
      pauses: meta.pauses && meta.pauses.length ? meta.pauses : undefined,
      pausedTotalMs: meta.pausedTotalMs || undefined,
      width: recMeta.width,
      height: recMeta.height,
      frameRate: recMeta.frameRate,
      displaySurface: recMeta.displaySurface || undefined,
      trim: edits?.trim,
      note: "webm from MediaRecorder: duration header unreliable, remux before probing",
    },
    steps,
  };

  const zip = new JSZip();
  zip.file("capture.json", JSON.stringify(captureJson, null, 2), { compression: "DEFLATE" });
  zip.file("recording.webm", recordingBlob);
  const shotKeys = await BobbyDB.getAllKeys("shots");
  for (const key of shotKeys) {
    const blob = await BobbyDB.get("shots", key);
    if (blob) zip.file(`shots/step-${String(key).padStart(3, "0")}.png`, blob);
  }

  // STORE (explicit — png/webm are already compressed); streamFiles keeps peak
  // memory near 1× bundle size instead of buffering each entry whole.
  const zipBlob = await zip.generateAsync({ type: "blob", compression: "STORE", streamFiles: true });
  return { zipBlob, totalSteps: steps.length, narratedSteps: steps.filter((s) => !s.excluded).length };
}

// ---- delivery: download the zip ----------------------------------------------------

async function stopAndExport(meta) {
  if (exporting) throw new Error("Export already in progress.");
  exporting = true;
  status("Building bundle…");

  const { zipBlob, totalSteps } = await buildBundle(meta);
  const blobUrl = URL.createObjectURL(zipBlob);
  const downloadId = await chrome.downloads.download({
    url: blobUrl,
    filename: meta.filename || "bobby-capture/bundle.zip",
    saveAs: true,
  });
  status("Saving bundle…");

  chrome.downloads.onChanged.addListener(async function listener(delta) {
    if (delta.id !== downloadId || !delta.state) return;
    if (delta.state.current === "complete" || delta.state.current === "interrupted") {
      chrome.downloads.onChanged.removeListener(listener);
      URL.revokeObjectURL(blobUrl);
      if (delta.state.current === "complete") await BobbyDB.clearAll();
      chrome.runtime.sendMessage({ type: "export-done", ok: delta.state.current === "complete" }).catch(() => {});
      window.close();
    }
  });

  return { ok: true, bytes: zipBlob.size, steps: totalSteps };
}

// ---- wiring ---------------------------------------------------------------------

// There is one delivery path, so there is nothing here to choose between and
// nothing to persist. The upstream build stored an app URL, an invite code and a
// submitter name in chrome.storage.local for its second path; none of that is
// read or written any more, and no build of THIS extension ever put a code on
// disk. (The `storage` permission stays in the manifest — blur.js and popup.js
// use it for the blur settings, which have nothing to do with delivery.)

function setDeliveryButtons(disabled) {
  $("export").disabled = disabled;
}

$("choose").addEventListener("click", startCapture);
$("stop").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "stop" }).catch(() => {});
});

function requestDelivery() {
  setDeliveryButtons(true);
  chrome.runtime
    .sendMessage({ type: "export" })
    .then((res) => {
      if (res && !res.ok) {
        setDeliveryButtons(false);
        status("Export failed: " + res.error);
      }
    })
    .catch(() => setDeliveryButtons(false));
}

$("export").addEventListener("click", requestDelivery);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "recorder") return false;

  if (msg.type === "pause") {
    try {
      if (recorder && recorder.state === "recording") recorder.pause();
      pauseStartedAt = Date.now();
      status("⏸ Paused — a human is handling a verification. No frames are recording.");
      sendResponse({ ok: recorder?.state === "paused" });
    } catch (e) {
      sendResponse({ ok: false, error: e.message || String(e) });
    }
    return true;
  }

  if (msg.type === "resume") {
    try {
      if (recorder && recorder.state === "paused") recorder.resume();
      if (pauseStartedAt) {
        pausedTotalMs += Date.now() - pauseStartedAt;
        pauseStartedAt = null;
      }
      status("Recording — switch back to your tutorial tab.");
      sendResponse({ ok: recorder?.state === "recording" });
    } catch (e) {
      sendResponse({ ok: false, error: e.message || String(e) });
    }
    return true;
  }

  if (msg.type === "stop-review") {
    stopRecording()
      .then(() => enterReview())
      .then(() => sendResponse({ ok: true, steps: review?.cards.length ?? 0 }))
      .catch((e) => {
        status("Stop failed: " + (e.message || e));
        sendResponse({ ok: false, error: e.message || String(e) });
      });
    return true;
  }

  if (msg.type === "stop-export") {
    stopAndExport(msg.meta || {})
      .then(sendResponse)
      .catch((e) => {
        exporting = false;
        setDeliveryButtons(false);
        status("Export failed: " + (e.message || e));
        sendResponse({ ok: false, error: e.message || String(e) });
      });
    return true;
  }

  return false;
});
