// Bobby Capture — capture-time blur (classic script, all frames, loads before content.js).
//
// Because our recording is a LIVE screen capture, blurring the page itself masks the
// video, the screenshots, and the thumbnails in one move — no re-encoding. Regex presets
// auto-blur PII in text nodes and filled inputs; a picker lets the creator click any
// element to mask it. content.js additionally redacts element text / skips the typing
// buffer for anything under [data-bobby-blur], so PII can't leak into capture.json either.
//
// PRESET_REGEXES/findMatches, BlurScanner, and ElementPicker are ported from Mimik
// (https://github.com/westpoint-io/mimik, src/core/blur/*, MIT License,
// Copyright (c) 2026 Westpoint) with these changes: TypeScript stripped, `mimik-`
// class/attr prefixes renamed to `bobby-` (collision safety), i18n strings inlined, and
// Mimik's click-to-peek / hover-to-peek reveals REMOVED — a peek during recording would
// unmask on camera.
(() => {
  if (window.__bobbyBlurInstalled) return;
  window.__bobbyBlurInstalled = true;

  const BLUR_CLASS = "bobby-blur";
  const BLUR_ATTR = "data-bobby-blur";
  const MANUAL_CLASS = "bobby-manual-blur";
  const STYLE_ID = "bobby-blur-style";
  const BLUR_PX = 10;
  const isTop = window === window.top;

  // ---- regex presets (Mimik src/core/blur/regexes.ts) -------------------------

  const PRESET_REGEXES = {
    email: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    ssn: /\b\d{3}-?\d{2}-?\d{4}\b/g,
    creditCard: /\b(?:\d[ -]*?){13,19}\b/g,
    phone: /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}\b/g,
    ipAddress: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g,
    macAddress: /\b[0-9A-F]{2}(?:[:-][0-9A-F]{2}){5}\b/gi,
  };

  function findMatches(text, patterns) {
    const ranges = [];
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match = pattern.exec(text);
      while (match !== null) {
        ranges.push({ start: match.index, end: match.index + match[0].length });
        match = pattern.exec(text);
      }
    }
    ranges.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range.start <= last.end) {
        last.end = Math.max(last.end, range.end);
      } else {
        merged.push({ ...range });
      }
    }
    return merged;
  }

  // ---- blur styles (Mimik src/core/blur/styles.ts) ----------------------------

  function injectBlurStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .${BLUR_CLASS} {
        filter: blur(${BLUR_PX}px);
        transition: filter 120ms ease;
      }
      .${MANUAL_CLASS} {
        filter: blur(${BLUR_PX}px);
        transition: filter 120ms ease;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---- scanner (Mimik src/core/blur/scanner.ts; peek reveals removed) ---------

  const EXCLUDED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "IFRAME", "TEXTAREA", "INPUT", "SELECT", "OPTION"]);

  class BlurScanner {
    constructor() {
      this.observer = null;
      this.debounceTimer = null;
      this.activePresets = [];
    }

    start(presets) {
      this.activePresets = presets;
      injectBlurStyles();
      this.scan();
      this.observe();
    }

    stop() {
      this.observer?.disconnect();
      this.observer = null;
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.unblurAll();
    }

    getActivePatterns() {
      const patterns = [];
      for (const key of this.activePresets) {
        const regex = PRESET_REGEXES[key];
        if (regex) patterns.push(new RegExp(regex.source, regex.flags));
      }
      return patterns;
    }

    scan() {
      const patterns = this.getActivePatterns();
      if (patterns.length === 0) return;
      this.blurTextNodes(document.body, patterns);
      this.blurInputFields(patterns);
    }

    blurTextNodes(root, patterns) {
      if (!root) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) => {
          if (!node.parentElement) return NodeFilter.FILTER_REJECT;
          if (EXCLUDED_TAGS.has(node.parentElement.tagName)) return NodeFilter.FILTER_REJECT;
          if (node.parentElement.closest(`[${BLUR_ATTR}]`)) return NodeFilter.FILTER_REJECT;
          if (!node.textContent || !node.textContent.trim()) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });

      const textNodes = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode);

      for (const textNode of textNodes) {
        const text = textNode.textContent || "";
        const matches = findMatches(text, patterns);
        if (matches.length === 0) continue;
        this.wrapMatches(textNode, text, matches);
      }
    }

    wrapMatches(textNode, text, matches) {
      const fragment = document.createDocumentFragment();
      let lastEnd = 0;
      for (const { start, end } of matches) {
        if (start > lastEnd) {
          fragment.appendChild(document.createTextNode(text.slice(lastEnd, start)));
        }
        const span = document.createElement("span");
        span.className = BLUR_CLASS;
        span.setAttribute(BLUR_ATTR, "regex");
        span.textContent = text.slice(start, end);
        fragment.appendChild(span);
        lastEnd = end;
      }
      if (lastEnd < text.length) {
        fragment.appendChild(document.createTextNode(text.slice(lastEnd)));
      }
      textNode.parentNode?.replaceChild(fragment, textNode);
    }

    blurInputFields(patterns) {
      const inputs = Array.from(document.querySelectorAll("input, textarea"));
      for (const input of inputs) {
        if (input.getAttribute(BLUR_ATTR)) continue;
        const value = input.value;
        if (!value) continue;
        const matches = findMatches(value, patterns);
        if (matches.length > 0) {
          input.style.setProperty("filter", `blur(${BLUR_PX}px)`, "important");
          input.setAttribute(BLUR_ATTR, "input");
        }
      }
    }

    unblurAll() {
      const spans = Array.from(document.querySelectorAll(`span[${BLUR_ATTR}]`));
      for (const span of spans) {
        const text = document.createTextNode(span.textContent || "");
        span.parentNode?.replaceChild(text, span);
        text.parentNode?.normalize();
      }
      const blurredInputs = Array.from(document.querySelectorAll(`[${BLUR_ATTR}="input"]`));
      for (const input of blurredInputs) {
        input.style.removeProperty("filter");
        input.removeAttribute(BLUR_ATTR);
      }
      const manuals = Array.from(document.querySelectorAll(`.${MANUAL_CLASS}`));
      for (const el of manuals) {
        el.classList.remove(MANUAL_CLASS);
        el.removeAttribute(BLUR_ATTR);
      }
    }

    observe() {
      this.observer = new MutationObserver(() => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => this.scan(), 400);
      });
      this.observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  }

  // ---- element picker (Mimik src/core/blur/element-picker.ts) -----------------
  // Top frame only: every frame would otherwise mount its own bottom bar.

  const PICKER_STYLES = `
    :host {
      position: fixed;
      inset: 0;
      z-index: 2147483645;
      pointer-events: none;
    }
    .ring {
      position: fixed;
      border: 2px dashed #7C3AED;
      border-radius: 4px;
      pointer-events: none;
      transition: all 0.15s ease;
      box-shadow: 0 0 0 2px rgba(124, 58, 237, 0.1);
      display: none;
    }
    .bar {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      background: rgba(255, 255, 255, 0.97);
      backdrop-filter: blur(8px);
      border-top: 1px solid #C7D2FE;
      padding: 10px 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      pointer-events: auto;
      font-family: system-ui, sans-serif;
    }
    .bar-left {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 500;
      color: #1E1B4B;
    }
    .bar-left svg { color: #7C3AED; }
    .bar-done {
      padding: 6px 16px;
      border-radius: 8px;
      font-size: 11px;
      font-weight: 600;
      border: none;
      cursor: pointer;
      font-family: inherit;
      background: #1E1B4B;
      color: #C7D2FE;
    }
  `;

  class ElementPicker {
    constructor() {
      this.host = null;
      this.ring = null;
      this.listeners = [];
      this.onDone = null;
    }

    start(onDone) {
      this.onDone = onDone;
      this.mount();
      this.listeners = [
        ["click", this.onClick.bind(this), { capture: true }],
        ["mousedown", this.suppress.bind(this), { capture: true }],
        ["mouseup", this.suppress.bind(this), { capture: true }],
        ["pointerdown", this.suppress.bind(this), { capture: true }],
        ["pointerup", this.suppress.bind(this), { capture: true }],
        ["mouseover", this.onMouseOver.bind(this), { capture: true, passive: true }],
        ["mouseout", this.onMouseOut.bind(this), { capture: true, passive: true }],
      ];
      for (const [event, handler, opts] of this.listeners) {
        window.addEventListener(event, handler, opts);
      }
      document.documentElement.style.cursor = "pointer";
    }

    stop() {
      for (const [event, handler, opts] of this.listeners) {
        window.removeEventListener(event, handler, opts);
      }
      this.listeners = [];
      this.host?.remove();
      this.host = null;
      this.ring = null;
      document.documentElement.style.removeProperty("cursor");
    }

    mount() {
      this.host = document.createElement("div");
      this.host.setAttribute("data-bobby-ignore", "");

      const shadow = this.host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = PICKER_STYLES;
      shadow.appendChild(style);

      const ring = document.createElement("div");
      ring.className = "ring";
      shadow.appendChild(ring);

      const bar = document.createElement("div");
      bar.className = "bar";
      bar.innerHTML = `
        <div class="bar-left">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"/></svg>
          Click anything you want blurred in the recording — click again to unblur
        </div>
      `;
      const doneBtn = document.createElement("button");
      doneBtn.className = "bar-done";
      doneBtn.textContent = "Done";
      doneBtn.addEventListener("click", () => this.onDone?.());
      bar.appendChild(doneBtn);
      shadow.appendChild(bar);

      this.ring = ring;
      document.documentElement.appendChild(this.host);
    }

    isPickerElement(el) {
      return !!el.closest("[data-bobby-ignore]");
    }

    suppress(e) {
      if (e.target instanceof Element && this.isPickerElement(e.target)) return;
      e.stopImmediatePropagation();
    }

    onClick(e) {
      const raw = e.target;
      if (!raw || !(raw instanceof HTMLElement)) return;
      if (this.isPickerElement(raw)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.toggleBlur(raw);
    }

    toggleBlur(el) {
      if (el.classList.contains(MANUAL_CLASS)) {
        el.classList.remove(MANUAL_CLASS);
        el.removeAttribute(BLUR_ATTR);
      } else {
        el.classList.add(MANUAL_CLASS);
        el.setAttribute(BLUR_ATTR, "manual");
      }
    }

    onMouseOver(e) {
      const raw = e.target;
      if (!raw || !(raw instanceof HTMLElement) || this.isPickerElement(raw)) return;
      if (!this.ring) return;
      const rect = raw.getBoundingClientRect();
      const pad = 3;
      this.ring.style.left = `${rect.left - pad}px`;
      this.ring.style.top = `${rect.top - pad}px`;
      this.ring.style.width = `${rect.width + pad * 2}px`;
      this.ring.style.height = `${rect.height + pad * 2}px`;
      this.ring.style.display = "block";
    }

    onMouseOut() {
      if (this.ring) this.ring.style.display = "none";
    }
  }

  // ---- wiring (ours) -----------------------------------------------------------
  // The scanner arms automatically when recording starts (using saved presets) and
  // disarms on stop. The picker is armed from the popup any time before/without
  // recording; manual picks keep their blur through the whole session.

  const scanner = new BlurScanner();
  const picker = isTop ? new ElementPicker() : null;
  let scanning = false;

  async function armScanner() {
    if (scanning) return;
    let cfg = {};
    try {
      cfg = await chrome.storage.local.get(["blurEnabled", "blurPresets"]);
    } catch (_) {
      return; // extension reloaded mid-page
    }
    if (!cfg.blurEnabled) return;
    const presets = cfg.blurPresets || { email: true, phone: true };
    const active = Object.keys(presets).filter((k) => presets[k] && PRESET_REGEXES[k]);
    if (!active.length) return;
    scanning = true;
    scanner.start(active);
  }

  function disarmScanner() {
    if (!scanning) return;
    scanning = false;
    // Keep manual picks blurred: only detach the observer + regex spans stay until
    // reload (unwrapping mid-page after Stop would flash PII in the still-open tab
    // for no benefit; the recording has ended and spans are inert).
    scanner.observer?.disconnect();
    scanner.observer = null;
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === "recording-state") {
      if (msg.recording) armScanner();
      else disarmScanner();
    }
    if (msg.type === "blur-picker" && picker) {
      injectBlurStyles();
      armScanner(); // presets show live while picking, so the creator sees the real coverage
      // content.js checks this flag: picker clicks must never become tutorial steps
      // (its stopImmediatePropagation runs AFTER content.js's earlier-registered listener).
      window.__bobbyPickerActive = true;
      picker.start(() => {
        picker.stop();
        window.__bobbyPickerActive = false;
      });
    }
  });
})();
