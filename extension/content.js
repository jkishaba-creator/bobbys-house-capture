// Bobby Capture — content script (classic script, all http/https tabs, ALL frames).
// Logs clicks / typing / scrolls with Date.now() timestamps and element metadata,
// and ships them to the service worker. Pixels are captured elsewhere
// (screenshots by the SW, video by the offscreen document); this file only
// produces the event log, so it stays cheap and passive until recording starts.
//
// Frames: pointer/key events never cross frame boundaries, so each frame logs its
// own events. The bundle promises click coordinates in TOP-page viewport CSS px, but an
// iframe only knows frame-local coords — so subframe steps relay up the parent
// chain via postMessage (works cross-origin), each hop adding its <iframe>'s
// getBoundingClientRect offset, until the top frame stamps final geometry and
// ships to the SW.
(() => {
  if (window.__bobbyCaptureInstalled) return; // guard double-injection (declared + scripting.executeScript)
  window.__bobbyCaptureInstalled = true;

  let recording = false;

  const isTop = window === window.top; // reference compare — safe cross-origin
  const RELAY_TYPE = "__bobby_relay_step_v1";
  const MAX_RELAY_HOPS = 10;

  // ---- helpers -------------------------------------------------------------

  function windowMetrics() {
    return {
      screenX: window.screenX,
      screenY: window.screenY,
      outerW: window.outerWidth,
      outerH: window.outerHeight,
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    };
  }

  function cssPath(el) {
    // Short, best-effort selector — favors ids and stable attributes, caps depth.
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 5) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift(`${part}#${CSS.escape(node.id)}`);
        break;
      }
      const name = node.getAttribute("name");
      const aria = node.getAttribute("aria-label");
      if (name) part += `[name="${name}"]`;
      else if (aria) part += `[aria-label="${aria}"]`;
      else if (node.classList.length) part += "." + CSS.escape(node.classList[0]);
      parts.unshift(part);
      node = node.parentElement;
      depth++;
    }
    return parts.join(" > ").slice(0, 300);
  }

  function elementInfo(target) {
    if (!target || target.nodeType !== 1) return null;
    const rect = target.getBoundingClientRect();
    // Blur is visual-only (CSS filter) — innerText still returns the raw PII, so
    // anything under a blurred element must be redacted from the step log too.
    const blurred = !!target.closest?.("[data-bobby-blur]");
    // Labels often live on a CONTROL wrapping the click target (Material buttons put text in a
    // ripple span; icon buttons carry only aria-label). When the target itself is unlabeled,
    // read the nearest interactive ancestor so the step narrates "Click 'Desktop'", not
    // "Click the span element". Geometry (rect) stays the target's — the focal is where the
    // click landed.
    let labelEl = target;
    if (!(target.innerText || target.value || "").trim() && !target.getAttribute("aria-label")) {
      const host = target.closest?.("button, a, [role='button'], [role='tab'], [role='menuitem'], label, summary");
      if (host) labelEl = host;
    }
    const text = blurred ? "[blurred]" : (labelEl.innerText || labelEl.value || "").trim().slice(0, 120);
    return {
      tag: target.tagName.toLowerCase(),
      text,
      aria: blurred ? "" : (labelEl.getAttribute("aria-label") || target.getAttribute("aria-label") || "").slice(0, 120),
      title: blurred ? "" : (labelEl.getAttribute("title") || "").slice(0, 120),
      selector: blurred ? "" : cssPath(target), // cssPath embeds aria-label/name attrs
      rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
    };
  }

  function deliver(step) {
    try {
      chrome.runtime.sendMessage({ ...step, pageUrl: location.href });
    } catch (_) {
      // Extension reloaded/uninstalled mid-page — nothing to do.
    }
  }

  function send(msg) {
    const step = { ...msg, tEpochMs: msg.tEpochMs || Date.now() };
    if (isTop) {
      deliver(step);
      return;
    }
    // Subframe: coords are frame-local — relay up for translation. frameUrl keeps
    // the origin frame's URL (pageUrl gets stamped by the top frame on delivery).
    step.frameUrl = location.href.slice(0, 500);
    relayUp(step);
  }

  function relayUp(step) {
    try {
      window.parent.postMessage({ type: RELAY_TYPE, step }, "*");
    } catch (_) {}
  }

  function findFrameElement(sourceWin, root = document) {
    // querySelectorAll doesn't pierce shadow roots, and real-world embeds
    // (payment fields, web-component widgets) often wrap their iframe in one —
    // so recurse into every shadow root too. Runs only on relayed steps (rare).
    const els = root.querySelectorAll("iframe, frame, object, embed");
    for (const el of els) {
      try {
        if (el.contentWindow === sourceWin) return el;
      } catch (_) {}
    }
    const hosts = root.querySelectorAll("*");
    for (const el of hosts) {
      if (el.shadowRoot) {
        const found = findFrameElement(sourceWin, el.shadowRoot);
        if (found) return found;
      }
    }
    return null;
  }

  window.addEventListener("message", (e) => {
    const data = e.data;
    if (!data || data.type !== RELAY_TYPE || !data.step || e.source === window) return;
    if (!recording) return;
    const step = data.step;
    step.relayHops = (step.relayHops || 0) + 1;
    if (step.relayHops > MAX_RELAY_HOPS) return;

    const frameEl = findFrameElement(e.source);
    if (frameEl) {
      const r = frameEl.getBoundingClientRect();
      const dx = r.x + frameEl.clientLeft;
      const dy = r.y + frameEl.clientTop;
      if (typeof step.x === "number") step.x = Math.round(step.x + dx);
      if (typeof step.y === "number") step.y = Math.round(step.y + dy);
      if (step.element && Array.isArray(step.element.rect)) {
        step.element.rect[0] = Math.round(step.element.rect[0] + dx);
        step.element.rect[1] = Math.round(step.element.rect[1] + dy);
      }
    } else {
      // Child window not locatable (display:none reparenting, shadow-DOM host, …).
      // A frame-local focal would zoom the wrong spot — drop coords, keep the step.
      delete step.x;
      delete step.y;
      if (step.element) delete step.element.rect;
      step.frameOffsetUnknown = true;
    }

    if (isTop) {
      // Coords are now top-viewport CSS px — stamp the geometry a consumer maps with.
      step.viewport = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 };
      step.windowMetrics = windowMetrics();
      deliver(step);
    } else {
      relayUp(step);
    }
  });

  function isPasswordish(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest?.("[data-bobby-blur]")) return true; // blurred on screen ⇒ never in the type log
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "password") return true;
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      if (ac.includes("cc-") || ac === "one-time-code") return true;
    }
    return false;
  }

  function isTextEntry(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return ["text", "search", "email", "url", "tel", "number"].includes(type);
    }
    return false;
  }

  // ---- typing buffer ---------------------------------------------------------
  // Collapse keystrokes into one "type" step per field. Flush on Enter, blur,
  // any click, or 3s idle. Password / card / OTP fields are never buffered.

  let typeBuf = null; // { el, elementInfo, text, tStartEpochMs, tLastEpochMs, timer }

  function flushTyping(reason) {
    if (!typeBuf) return;
    const b = typeBuf;
    typeBuf = null;
    clearTimeout(b.timer);
    if (!b.text) return;
    send({
      type: "step",
      kind: "type",
      tEpochMs: b.tStartEpochMs,
      tEndEpochMs: b.tLastEpochMs,
      element: b.elementInfo,
      text: b.text.slice(0, 500),
      viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      windowMetrics: windowMetrics(),
      flushReason: reason,
    });
  }

  function onKeydown(e) {
    if (!recording) return;
    if (window.__bobbyPickerActive) return;
    const target = e.composedPath ? e.composedPath()[0] : e.target;
    if (!isTextEntry(target) || isPasswordish(target)) return;
    if (e.key === "Enter") {
      flushTyping("enter");
      return;
    }
    if (e.key.length > 1 && e.key !== "Backspace") return; // ignore modifiers/arrows
    if (!typeBuf || typeBuf.el !== target) {
      flushTyping("switch-field");
      typeBuf = {
        el: target,
        elementInfo: elementInfo(target),
        text: "",
        tStartEpochMs: Date.now(),
        tLastEpochMs: Date.now(),
        timer: null,
      };
    }
    if (e.key === "Backspace") typeBuf.text = typeBuf.text.slice(0, -1);
    else typeBuf.text += e.key;
    typeBuf.tLastEpochMs = Date.now();
    clearTimeout(typeBuf.timer);
    typeBuf.timer = setTimeout(() => flushTyping("idle"), 3000);
  }

  // ---- clicks ---------------------------------------------------------------
  // pointerdown in the capture phase: fires before navigation starts, so the
  // service worker's screenshot request races ahead of the page unloading.

  function onPointerdown(e) {
    if (!recording) return;
    if (window.__bobbyPickerActive) return; // blur-picker clicks are not tutorial steps
    if (!e.isTrusted) return;
    flushTyping("click");
    const target = e.composedPath ? e.composedPath()[0] : e.target;
    send({
      type: "step",
      kind: "click",
      tEpochMs: Date.now(),
      x: e.clientX,
      y: e.clientY,
      button: e.button,
      element: elementInfo(target),
      viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      windowMetrics: windowMetrics(),
    });
  }

  // ---- scrolls (span markers, no screenshot) --------------------------------

  let scrollTimer = null;
  let scrollStartEpochMs = 0;
  let scrollStartY = 0;

  function onScroll() {
    if (!recording) return;
    // Subframes scroll themselves all the time (ad rotators, carousels, tickers).
    // Only frames big enough to be a tutorial surface get scroll span markers.
    if (!isTop && (window.innerWidth < 500 || window.innerHeight < 300)) return;
    if (!scrollTimer) {
      scrollStartEpochMs = Date.now();
      scrollStartY = window.scrollY;
    }
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      send({
        type: "step",
        kind: "scroll",
        tEpochMs: scrollStartEpochMs,
        tEndEpochMs: Date.now(),
        deltaY: Math.round(window.scrollY - scrollStartY),
        viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
        windowMetrics: windowMetrics(),
      });
    }, 500);
  }

  // ---- wiring ---------------------------------------------------------------

  window.addEventListener("pointerdown", onPointerdown, { capture: true, passive: true });
  window.addEventListener("keydown", onKeydown, { capture: true, passive: true });
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  window.addEventListener("blur", () => flushTyping("blur"), { capture: true });
  window.addEventListener("beforeunload", () => flushTyping("unload"));

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "recording-state") recording = !!msg.recording;
  });

  // Late injection (or SPA that never reloads): ask whether a session is live.
  try {
    chrome.runtime.sendMessage({ type: "recording-state?" }, (resp) => {
      void chrome.runtime.lastError; // swallow "no receiver" on idle SW
      if (resp && typeof resp.recording === "boolean") recording = resp.recording;
    });
  } catch (_) {}
})();
