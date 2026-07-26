// Bobby Capture — service worker (classic, MV3).
// Owns the session state machine, assigns step indexes, screenshots clicks
// (captureVisibleTab, queued under the 2/sec quota), logs navigation/tab
// switches, and coordinates the recorder tab (recorder.html) that holds the
// screen-recording stream and builds the export bundle.
//
// State lives in chrome.storage.session (SWs suspend at will); step/shot/chunk
// payloads live in IndexedDB (shared with the recorder page via db.js).
importScripts("db.js");

const SHOT_MIN_GAP_MS = 600; // captureVisibleTab quota is 2/sec — stay under it
const DBLCLICK_WINDOW_MS = 350;

// ---- session state ----------------------------------------------------------
// phase: idle -> arming (recorder tab open, waiting on the share picker)
//      -> recording -> reviewing (recorder tab shows the review/edit screen)
//      -> exporting -> idle

async function getState() {
  const { session } = await chrome.storage.session.get("session");
  return (
    session || {
      phase: "idle",
      title: "",
      software: "",
      stepCount: 0,
      windowId: null,
      t0EpochMs: null,
      recorderTabId: null,
      originTabId: null,
      pausedTotalMs: 0,
      pauses: [],
      pauseStartedEpochMs: null,
      pauseReason: "",
    }
  );
}

async function setState(patch) {
  const cur = await getState();
  const next = { ...cur, ...patch };
  await chrome.storage.session.set({ session: next });
  return next;
}

async function broadcastRecordingState(recording) {
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  await Promise.allSettled(
    tabs.map((t) => chrome.tabs.sendMessage(t.id, { type: "recording-state", recording }))
  );
}

function setBadge(on) {
  chrome.action.setBadgeText({ text: on ? "REC" : "" });
  if (on) chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
}

// ---- step intake ------------------------------------------------------------
// Serialize writes so step indexes are assigned in arrival order even when
// events land concurrently.

let stepChain = Promise.resolve();
let lastClick = null; // { tEpochMs, selector, index } — dblclick coalescing (best-effort, in-memory)

function enqueueStep(fn) {
  stepChain = stepChain.then(fn).catch((e) => console.error("[bobby] step error", e));
  return stepChain;
}

async function recordStep(step, { wantShot = false, windowId = null } = {}) {
  const state = await getState();
  if (state.phase !== "recording") return null;

  // Collapse a double-click into the first click's step.
  if (step.kind === "click" && lastClick && lastClick.selector && step.element) {
    if (
      step.element.selector === lastClick.selector &&
      step.tEpochMs - lastClick.tEpochMs < DBLCLICK_WINDOW_MS
    ) {
      const prev = await BobbyDB.get("steps", lastClick.index);
      if (prev) {
        prev.clickCount = (prev.clickCount || 1) + 1;
        await BobbyDB.put("steps", lastClick.index, prev);
      }
      return null;
    }
  }

  const index = state.stepCount;
  await setState({ stepCount: index + 1 });
  // pausedBeforeMs: wall-clock the recording spent paused before this step —
  // export subtracts it so tMs stays a true video-time position (v1.3).
  const record = { index, ...(state.pausedTotalMs ? { pausedBeforeMs: state.pausedTotalMs } : {}), ...step };
  await BobbyDB.put("steps", index, record);

  if (step.kind === "click") lastClick = { tEpochMs: step.tEpochMs, selector: step.element?.selector, index };
  if (wantShot) queueShot(index, windowId);
  return index;
}

// ---- screenshot queue -------------------------------------------------------

let shotChain = Promise.resolve();
let lastShotAt = 0;

// fetch(dataUrl) is not allowed in MV3 service workers — decode by hand.
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const mime = (dataUrl.slice(0, comma).match(/data:([^;]+)/) || [])[1] || "image/png";
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function queueShot(stepIndex, windowId) {
  shotChain = shotChain
    .then(async () => {
      const wait = lastShotAt + SHOT_MIN_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastShotAt = Date.now();
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(windowId ?? undefined, { format: "png" });
        if (!dataUrl) throw new Error("captureVisibleTab returned nothing");
        await BobbyDB.put("shots", stepIndex, dataUrlToBlob(dataUrl));
        const step = await BobbyDB.get("steps", stepIndex);
        if (step) {
          step.screenshot = `shots/step-${String(stepIndex).padStart(3, "0")}.png`;
          step.shotEpochMs = lastShotAt;
          await BobbyDB.put("steps", stepIndex, step);
        }
      } catch (e) {
        // chrome:// pages, minimized windows, quota hiccups — step survives shotless,
        // and the bundle self-reports the reason so failures are diagnosable.
        console.warn("[bobby] screenshot failed for step", stepIndex, e?.message);
        const step = await BobbyDB.get("steps", stepIndex).catch(() => null);
        if (step) {
          step.shotError = String(e?.message || e).slice(0, 200);
          await BobbyDB.put("steps", stepIndex, step).catch(() => {});
        }
      }
    })
    .catch((e) => console.error("[bobby] shot queue error", e));
}

// ---- navigation + tab switches ----------------------------------------------

let lastNav = { url: "", tEpochMs: 0 };

async function onNavigate(details, kind) {
  if (details.frameId !== 0) return;
  if (!/^https?:/.test(details.url)) return;
  const state = await getState();
  if (state.phase !== "recording") return;
  const now = Date.now();
  // Dedupe commit+history pairs AND apps rewriting their own URL in place
  // (Google Docs does this seconds after a doc opens).
  if (details.url === lastNav.url && now - lastNav.tEpochMs < 10000) return;
  lastNav = { url: details.url, tEpochMs: now };
  enqueueStep(() =>
    recordStep({ kind: "navigate", tEpochMs: now, pageUrl: details.url, navKind: kind, tabId: details.tabId })
  );
}

chrome.webNavigation.onCommitted.addListener((d) => onNavigate(d, "committed"));
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => onNavigate(d, "spa"));

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const state = await getState();
  if (state.phase !== "recording") return;
  if (tabId === state.recorderTabId) return; // hopping to the recorder tab is not a tutorial step
  if (state.startedEpochMs && Date.now() - state.startedEpochMs < 2000) return; // our own auto-refocus jump
  const now = Date.now();
  let url = "";
  try {
    url = (await chrome.tabs.get(tabId))?.url || "";
  } catch (_) {}
  if (!/^https?:/.test(url)) return;
  enqueueStep(async () => {
    const index = await recordStep(
      { kind: "switch-tab", tEpochMs: now, pageUrl: url, tabId, windowId },
      { wantShot: false }
    );
    if (index !== null) setTimeout(() => queueShot(index, windowId), 400); // let the tab paint first
  });
});

// ---- start / stop -----------------------------------------------------------

async function startSession() {
  const state = await getState();
  if (state.phase !== "idle") throw new Error(`Cannot start from phase "${state.phase}"`);

  const [originTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await BobbyDB.clearAll();

  // getDisplayMedia needs a user gesture in a real page, so the share picker
  // lives in a dedicated recorder tab. It reports back with rec-started /
  // rec-cancelled, and we return the creator to their tab once rolling.
  const recorderTab = await chrome.tabs.create({
    url: chrome.runtime.getURL("recorder.html"),
    active: true,
  });

  await setState({
    phase: "arming",
    stepCount: 0,
    recorderTabId: recorderTab.id,
    originTabId: originTab?.id ?? null,
    windowId: originTab?.windowId ?? null,
    startedEpochMs: null,
    t0EpochMs: null,
    pausedTotalMs: 0,
    pauses: [],
    pauseStartedEpochMs: null,
    pauseReason: "",
  });
  return { ok: true, arming: true };
}

// ---- pause / resume (the human-verify gate: CAPTCHAs, Cloudflare walls) -------
// Pausing freezes the MediaRecorder (no frames land in the webm) and the phase
// gate above stops step/screenshot/nav capture — the human's verification clicks
// are never recorded. Wall-clock keeps running, so the paused span is accounted
// (pausedTotalMs + pauses[]) and export subtracts it from every later step's tMs
// to keep the step→video mapping true. Additive v1.3 — docs/capture-format.md.

async function pauseSession(reason = "") {
  const state = await getState();
  if (state.phase !== "recording") throw new Error(`Cannot pause from phase "${state.phase}"`);
  await assertRecorderTab(state);
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ target: "recorder", type: "pause" });
  } catch (_) {}
  if (!res || !res.ok) throw new Error("Recorder did not pause: " + (res?.error || "no response"));
  await setState({ phase: "paused", pauseStartedEpochMs: Date.now(), pauseReason: String(reason).slice(0, 200) });
  chrome.action.setBadgeText({ text: "⏸" });
  chrome.action.setBadgeBackgroundColor({ color: "#f9ab00" });
  return { ok: true, paused: true, reason };
}

/** Fold the open pause span into the totals. Safe no-op when nothing is open. */
async function closeOpenPause(state) {
  if (!state.pauseStartedEpochMs) return state;
  const wallMs = Date.now() - state.pauseStartedEpochMs;
  const atMs = Math.max(0, state.pauseStartedEpochMs - (state.t0EpochMs || 0) - (state.pausedTotalMs || 0));
  return setState({
    pausedTotalMs: (state.pausedTotalMs || 0) + wallMs,
    pauses: [...(state.pauses || []), { atMs, wallMs }],
    pauseStartedEpochMs: null,
    pauseReason: "",
  });
}

async function resumeSession() {
  let state = await getState();
  if (state.phase !== "paused") throw new Error(`Cannot resume from phase "${state.phase}"`);
  await assertRecorderTab(state);
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ target: "recorder", type: "resume" });
  } catch (_) {}
  if (!res || !res.ok) throw new Error("Recorder did not resume: " + (res?.error || "no response"));
  state = await closeOpenPause(state);
  await setState({ phase: "recording" });
  setBadge(true);
  return { ok: true, recording: true, pausedTotalMs: state.pausedTotalMs, pauses: state.pauses };
}

async function onRecStarted(t0EpochMs) {
  const state = await getState();
  if (state.phase !== "arming") return;
  await setState({ phase: "recording", startedEpochMs: Date.now(), t0EpochMs });
  lastClick = null;
  lastNav = { url: "", tEpochMs: 0 };
  setBadge(true);

  // Content scripts declared in the manifest only reach pages loaded after
  // install — inject into everything already open, then flip them all on.
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  await Promise.allSettled(
    tabs.map((t) =>
      chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ["content.js"] })
    )
  );
  await broadcastRecordingState(true);

  // Jump the creator back to where they were when they hit Start.
  if (state.originTabId != null) {
    try {
      await chrome.tabs.update(state.originTabId, { active: true });
      if (state.windowId != null) await chrome.windows.update(state.windowId, { focused: true });
    } catch (_) {}
  }
}

async function onRecCancelled() {
  const state = await getState();
  if (state.phase !== "arming") return;
  await setState({ phase: "idle", recorderTabId: null });
  if (state.recorderTabId != null) chrome.tabs.remove(state.recorderTabId).catch(() => {});
}

/** Throws (and resets to idle) if the recorder tab is gone — the stream died with it. */
async function assertRecorderTab(state) {
  try {
    await chrome.tabs.get(state.recorderTabId);
  } catch (_) {
    await setState({ phase: "idle", recorderTabId: null });
    setBadge(false);
    await broadcastRecordingState(false);
    throw new Error("The recorder tab was closed — the capture was lost.");
  }
}

/** Stop RECORDING and hand the creator the review/edit screen in the recorder tab.
 *  Export happens later, from that screen. */
async function stopToReview() {
  let state = await getState();
  if (state.phase !== "recording" && state.phase !== "paused")
    throw new Error(`Cannot stop from phase "${state.phase}"`);
  await assertRecorderTab(state);
  // Stopping while paused (human never resumed): close the span so the
  // accounting — and therefore durationMs — stays truthful.
  if (state.phase === "paused") state = await closeOpenPause(state);

  await stepChain; // drain pending step writes — the review list must be complete
  await shotChain; // drain pending screenshots — thumbnails come from these

  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ target: "recorder", type: "stop-review" });
  } catch (_) {}
  if (!res || !res.ok) {
    // Still recording as far as state is concerned — the creator can retry Stop.
    throw new Error("Stop failed: " + (res?.error || "no response from the recorder tab"));
  }

  await setState({ phase: "reviewing" });
  setBadge(false);
  await broadcastRecordingState(false);
  // Bring the creator to the review screen.
  chrome.tabs.update(state.recorderTabId, { active: true }).catch(() => {});
  return { ok: true, reviewing: true, steps: res.steps };
}

/** Export the (reviewed/edited) capture — triggered by the recorder tab's Export button. */
async function exportSession() {
  const state = await getState();
  if (state.phase !== "reviewing") throw new Error(`Cannot export from phase "${state.phase}"`);
  await assertRecorderTab(state);

  await setState({ phase: "exporting" });
  const fresh = await getState();
  const meta = {
    title: fresh.title || "Untitled capture",
    software: fresh.software || "",
    startedEpochMs: fresh.startedEpochMs,
    stepCount: fresh.stepCount,
    extensionVersion: chrome.runtime.getManifest().version,
    filename: `bobby-capture/${slug(fresh.title || "capture")}-${stamp()}.zip`,
    pauses: fresh.pauses || [],
    pausedTotalMs: fresh.pausedTotalMs || 0,
  };

  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ target: "recorder", type: "stop-export", meta });
  } catch (_) {}
  if (!res || !res.ok) {
    await setState({ phase: "reviewing" }); // recorder is alive — let them retry Export
    throw new Error("Export failed: " + (res?.error || "no response from the recorder tab"));
  }
  return { ok: true, filename: meta.filename, steps: res.steps, bytes: res.bytes };
}

// Recorder tab closed out from under us.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (tabId !== state.recorderTabId) return;
  if (["arming", "recording", "reviewing", "exporting"].includes(state.phase)) {
    if (state.phase !== "arming")
      console.warn("[bobby] recorder tab closed mid-session — capture lost");
    await setState({ phase: "idle", recorderTabId: null });
    setBadge(false);
    await broadcastRecordingState(false);
  }
});

function slug(s) {
  return (
    s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "capture"
  );
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// ---- message router -----------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === "recorder") return false; // recorder handles its own

  if (msg.type === "step") {
    const { type, pageUrl, tEpochMs, ...rest } = msg;
    enqueueStep(() =>
      recordStep(
        // windowId rides along so curation can spot steps from a window the
        // recording never framed (clicks in a second browser window).
        { ...rest, pageUrl, tEpochMs, tabId: sender.tab?.id, windowId: sender.tab?.windowId, tabTitle: sender.tab?.title },
        { wantShot: msg.kind === "click", windowId: sender.tab?.windowId }
      )
    );
    return false;
  }

  if (msg.type === "rec-started") {
    onRecStarted(msg.t0EpochMs).catch((e) => console.error("[bobby] rec-started", e));
    return false;
  }

  if (msg.type === "rec-cancelled") {
    onRecCancelled().catch((e) => console.error("[bobby] rec-cancelled", e));
    return false;
  }

  if (msg.type === "export-done") {
    setState({ phase: "idle", title: "", software: "", recorderTabId: null }).catch(() => {});
    return false;
  }

  if (msg.type === "track-ended") {
    // Creator hit Chrome's "Stop sharing" bar — same as Stop: hand them the review screen.
    getState().then((s) => {
      if (s.phase === "recording" || s.phase === "paused")
        stopToReview().catch((e) => console.error("[bobby] auto-stop", e));
    });
    return false;
  }

  if (msg.type === "recording-state?") {
    getState().then((s) => sendResponse({ recording: s.phase === "recording" }));
    return true;
  }

  if (msg.type === "status?") {
    getState().then((s) => sendResponse(s));
    return true;
  }

  if (msg.type === "meta") {
    setState({ title: msg.title ?? "", software: msg.software ?? "" }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "start") {
    startSession()
      .then(sendResponse)
      .catch((e) => {
        console.error("[bobby] start failed:", e);
        sendResponse({ ok: false, error: e.message });
      });
    return true;
  }

  if (msg.type === "stop") {
    stopToReview()
      .then(sendResponse)
      .catch((e) => {
        console.error("[bobby] stop failed:", e);
        sendResponse({ ok: false, error: e.message });
      });
    return true;
  }

  if (msg.type === "export") {
    exportSession()
      .then(sendResponse)
      .catch((e) => {
        console.error("[bobby] export failed:", e);
        sendResponse({ ok: false, error: e.message });
      });
    return true;
  }

  return false;
});
