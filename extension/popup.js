// Bobby Capture — popup. Thin UI over the service worker's state machine.
const $ = (id) => document.getElementById(id);

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}

function render(state) {
  const recording = state?.phase === "recording";
  const reviewing = state?.phase === "reviewing";
  const exporting = state?.phase === "exporting";
  const arming = state?.phase === "arming";
  const busy = recording || reviewing || exporting || arming;
  $("start").style.display = busy ? "none" : "block";
  $("stop").style.display = recording ? "block" : "none";
  $("title").disabled = $("software").disabled = busy;
  if (state?.title) $("title").value = state.title;
  if (state?.software) $("software").value = state.software;
  const status = $("status");
  status.classList.toggle("rec", recording);
  if (recording) {
    const mins = state.startedEpochMs ? (Date.now() - state.startedEpochMs) / 60_000 : 0;
    status.textContent =
      mins > 10
        ? `Recording ${Math.floor(mins)} min — long recordings (~60 MB/min) risk failing on export; wrap up soon`
        : `Recording — ${state.stepCount || 0} steps captured`;
  }
  else if (arming) status.textContent = "Choose what to record in the recorder tab…";
  else if (reviewing) status.textContent = "Review & export in the recorder tab.";
  else if (exporting) status.textContent = "Building bundle…";
  else status.textContent = "";
}

async function refresh() {
  render(await send({ type: "status?" }));
}

$("title").addEventListener("change", () =>
  send({ type: "meta", title: $("title").value.trim(), software: $("software").value.trim() })
);
$("software").addEventListener("change", () =>
  send({ type: "meta", title: $("title").value.trim(), software: $("software").value.trim() })
);

$("start").addEventListener("click", async () => {
  if (!$("title").value.trim()) {
    $("status").textContent = "Give the tutorial a title first.";
    return;
  }
  await send({ type: "meta", title: $("title").value.trim(), software: $("software").value.trim() });
  $("status").textContent = "Pick a window in the share dialog…";
  $("start").disabled = true;
  const res = await send({ type: "start" });
  $("start").disabled = false;
  if (res && !res.ok) $("status").textContent = res.error;
  refresh();
});

$("stop").addEventListener("click", async () => {
  $("stop").disabled = true;
  $("status").textContent = "Stopping…";
  const res = await send({ type: "stop" });
  $("stop").disabled = false;
  $("status").textContent = res?.ok
    ? "Stopped — review & export in the recorder tab."
    : res?.error || "Stop failed.";
  refresh();
});

// ---- blur controls -----------------------------------------------------------
// Settings live in chrome.storage.local; blur.js (in every page) reads them when
// recording starts. The picker is armed on the active tab directly from here.

const DEFAULT_PRESETS = { email: true, phone: true, ssn: false, creditCard: false, ipAddress: false, macAddress: false };

async function loadBlurUI() {
  const cfg = await chrome.storage.local.get(["blurEnabled", "blurPresets"]).catch(() => ({}));
  const presets = cfg.blurPresets || DEFAULT_PRESETS;
  $("blurEnabled").checked = !!cfg.blurEnabled;
  for (const box of document.querySelectorAll("[data-preset]")) {
    box.checked = !!presets[box.dataset.preset];
  }
  if (cfg.blurEnabled) $("blurBox").open = true;
}

async function saveBlurUI() {
  const presets = {};
  for (const box of document.querySelectorAll("[data-preset]")) {
    presets[box.dataset.preset] = box.checked;
  }
  await chrome.storage.local.set({ blurEnabled: $("blurEnabled").checked, blurPresets: presets }).catch(() => {});
}

$("blurEnabled").addEventListener("change", saveBlurUI);
for (const box of document.querySelectorAll("[data-preset]")) {
  box.addEventListener("change", saveBlurUI);
}

$("pick").addEventListener("click", async () => {
  await saveBlurUI();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:/.test(tab.url || "")) {
    $("status").textContent = "Open the page you want to blur first.";
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "blur-picker" });
    window.close(); // get the popup out of the way — the picker bar is on the page
  } catch (_) {
    $("status").textContent = "Reload the page once, then try the picker again.";
  }
});

loadBlurUI();
refresh();
const poll = setInterval(refresh, 1500);
window.addEventListener("unload", () => clearInterval(poll));
