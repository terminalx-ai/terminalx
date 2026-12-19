import { NOVNC_RFB_BUNDLE, NOVNC_RFB_VERSION } from "./novncBundle";

export const CLOUD_DESKTOP_HTML_CACHE_NAME = `terminalx-cloud-desktop-${NOVNC_RFB_VERSION}-v2.html`;

export type DesktopQuality = "sharp" | "balanced" | "low";
export type DesktopQualityMode = "auto" | DesktopQuality;
export type DesktopModifierKey = "ctrl" | "alt" | "shift" | "super";

export const DESKTOP_MIN_ZOOM = 1;
export const DESKTOP_MAX_ZOOM = 3.5;
export const DESKTOP_ZOOM_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 3.5] as const;

export type DesktopSpecialKey =
  | "escape"
  | "tab"
  | "enter"
  | "backspace"
  | "delete"
  | "home"
  | "end"
  | "page-up"
  | "page-down"
  | "up"
  | "down"
  | "left"
  | "right"
  | "super"
  | "alt-tab"
  | "alt-f4"
  | "ctrl-c"
  | "ctrl-v"
  | "ctrl-x"
  | "ctrl-a"
  | "ctrl-z"
  | "ctrl-s"
  | "ctrl-f"
  | "ctrl-l"
  | "ctrl-w"
  | "ctrl-t"
  | "ctrl-alt-del"
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12";

export type DesktopWebViewOutbound =
  | { t: "ready" }
  | { t: "w"; d: string }
  | { t: "connect" }
  | { t: "disconnect"; clean: boolean }
  | { t: "size"; width: number; height: number }
  | { t: "zoom"; zoom: number }
  | { t: "rightClickConsumed" }
  | { t: "clipboard"; text: string }
  | { t: "error"; message: string };

export type DesktopWebViewCommand =
  | { cmd: "start"; viewOnly: boolean; zoom: number; quality: DesktopQuality; panMode: boolean; rightClickArmed: boolean }
  | { cmd: "config"; viewOnly: boolean; zoom: number; quality: DesktopQuality; panMode: boolean; rightClickArmed: boolean }
  | { cmd: "close"; clean: boolean }
  | { cmd: "sendText"; text: string }
  | { cmd: "pasteText"; text: string }
  | { cmd: "sendKey"; key: DesktopSpecialKey }
  | { cmd: "setModifier"; key: DesktopModifierKey; down: boolean }
  | { cmd: "releaseModifiers" };

const BRIDGE_SCRIPT = String.raw`(function () {
  var viewportEl = document.getElementById("viewport");
  var screenEl = document.getElementById("screen");
  var rfb = null;
  var channel = null;
  var resizeObserver = null;
  var currentZoom = 1;
  var panMode = false;
  var rightClickArmed = false;
  var activeViewOnly = true;
  var pinchState = null;
  var panState = null;
  var rightTapStart = null;
  var heldModifiers = { ctrl: false, alt: false, shift: false, super: false };

  var XK_BACKSPACE = 0xff08;
  var XK_TAB = 0xff09;
  var XK_RETURN = 0xff0d;
  var XK_ESCAPE = 0xff1b;
  var XK_DELETE = 0xffff;
  var XK_HOME = 0xff50;
  var XK_LEFT = 0xff51;
  var XK_UP = 0xff52;
  var XK_RIGHT = 0xff53;
  var XK_DOWN = 0xff54;
  var XK_PAGE_UP = 0xff55;
  var XK_PAGE_DOWN = 0xff56;
  var XK_END = 0xff57;
  var XK_F1 = 0xffbe;
  var XK_SHIFT_L = 0xffe1;
  var XK_CONTROL_L = 0xffe3;
  var XK_ALT_L = 0xffe9;
  var XK_SUPER_L = 0xffeb;

  var MODIFIER_SPEC = {
    ctrl: { keysym: XK_CONTROL_L, code: "ControlLeft" },
    alt: { keysym: XK_ALT_L, code: "AltLeft" },
    shift: { keysym: XK_SHIFT_L, code: "ShiftLeft" },
    super: { keysym: XK_SUPER_L, code: "MetaLeft" },
  };

  function post(msg) {
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(JSON.stringify(msg));
      }
    } catch (_) {}
  }

  function encodeBase64(bytes) {
    var chunkSize = 8192;
    if (bytes.length <= chunkSize) {
      return btoa(String.fromCharCode.apply(null, bytes));
    }
    var parts = [];
    for (var i = 0; i < bytes.length; i += chunkSize) {
      var slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(""));
  }

  function decodeBase64(data) {
    var raw = atob(data);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function clampZoom(z) {
    var n = typeof z === "number" && isFinite(z) ? z : 1;
    if (n < 1) return 1;
    if (n > 3.5) return 3.5;
    return Math.round(n * 100) / 100;
  }

  function qualityParams(quality) {
    if (quality === "sharp") return { qualityLevel: 8, compressionLevel: 2 };
    if (quality === "low") return { qualityLevel: 3, compressionLevel: 8 };
    return { qualityLevel: 5, compressionLevel: 6 };
  }

  function measureCanvas() {
    var canvas = screenEl ? screenEl.querySelector("canvas") : null;
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      post({ t: "size", width: canvas.width, height: canvas.height });
    }
  }

  function applyZoomLayout(nextZoom, notify) {
    var target = clampZoom(nextZoom);
    var prevZoom = currentZoom;
    var vw = viewportEl ? viewportEl.clientWidth : window.innerWidth;
    var vh = viewportEl ? viewportEl.clientHeight : window.innerHeight;
    var prevCenterX = viewportEl ? (viewportEl.scrollLeft + vw / 2) / Math.max(1, prevZoom) : 0;
    var prevCenterY = viewportEl ? (viewportEl.scrollTop + vh / 2) / Math.max(1, prevZoom) : 0;

    currentZoom = target;
    if (screenEl) {
      if (target <= 1.005) {
        screenEl.style.width = "100%";
        screenEl.style.height = "100%";
      } else {
        screenEl.style.width = Math.round(vw * target) + "px";
        screenEl.style.height = Math.round(vh * target) + "px";
      }
    }
    if (viewportEl) {
      viewportEl.style.overflow = target > 1.005 ? "auto" : "hidden";
    }
    try {
      window.dispatchEvent(new Event("resize"));
    } catch (_) {}
    if (viewportEl && target > 1.005) {
      viewportEl.scrollLeft = Math.max(0, Math.round(prevCenterX * target - vw / 2));
      viewportEl.scrollTop = Math.max(0, Math.round(prevCenterY * target - vh / 2));
    } else if (viewportEl) {
      viewportEl.scrollLeft = 0;
      viewportEl.scrollTop = 0;
    }
    if (notify) {
      post({ t: "zoom", zoom: currentZoom });
    }
  }

  function setModifier(key, down) {
    var spec = MODIFIER_SPEC[key];
    if (!spec) return;
    heldModifiers[key] = !!down;
    if (!rfb || typeof rfb.sendKey !== "function") return;
    if (down && activeViewOnly) return;
    rfb.sendKey(spec.keysym, spec.code, !!down);
  }

  function releaseModifiers() {
    var keys = ["ctrl", "alt", "shift", "super"];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      heldModifiers[k] = false;
      var spec = MODIFIER_SPEC[k];
      if (rfb && typeof rfb.sendKey === "function") {
        rfb.sendKey(spec.keysym, spec.code, false);
      }
    }
  }

  function teardown(clean) {
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch (_) {}
      resizeObserver = null;
    }
    if (rfb) {
      try { releaseModifiers(); } catch (_) {}
      try { rfb.disconnect(); } catch (_) {}
      rfb = null;
    }
    if (channel) {
      var prev = channel;
      channel = null;
      prev.close(clean);
    }
    if (screenEl) {
      screenEl.innerHTML = "";
    }
  }

  function BridgeChannel() {
    this.binaryType = "arraybuffer";
    this.protocol = "rfb";
    this.readyState = "connecting";
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
  }

  BridgeChannel.prototype.send = function (data) {
    if (this.readyState !== "open" || !data) return;
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!bytes.length) return;
    post({ t: "w", d: encodeBase64(bytes) });
  };

  BridgeChannel.prototype.close = function (clean) {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    if (typeof this.onclose === "function") {
      try { this.onclose({ clean: clean !== false }); } catch (_) {}
    }
  };

  BridgeChannel.prototype.deliver = function (b64) {
    if (this.readyState !== "open" || typeof this.onmessage !== "function") return;
    try {
      var bytes = decodeBase64(b64);
      if (bytes.length > 0) {
        this.onmessage({ data: bytes.buffer });
      }
    } catch (err) {
      post({ t: "error", message: String(err && err.message ? err.message : err) });
    }
  };

  function applyConfig(cfg) {
    activeViewOnly = !!cfg.viewOnly;
    panMode = !!cfg.panMode;
    rightClickArmed = !!cfg.rightClickArmed;
    if (screenEl) {
      screenEl.style.pointerEvents = panMode ? "none" : "auto";
    }
    if (typeof cfg.zoom === "number") {
      applyZoomLayout(cfg.zoom, false);
    }
    if (!rfb) return;
    if (activeViewOnly) {
      releaseModifiers();
    }
    rfb.viewOnly = activeViewOnly || panMode;
    rfb.scaleViewport = true;
    rfb.clipViewport = false;
    var qp = qualityParams(cfg.quality);
    rfb.qualityLevel = qp.qualityLevel;
    rfb.compressionLevel = qp.compressionLevel;
  }

  function sendKeysymTap(keysym, code) {
    if (!rfb || activeViewOnly) return;
    rfb.sendKey(keysym, code || null, true);
    rfb.sendKey(keysym, code || null, false);
  }

  function sendChord(modKeysym, modCode, keySym, keyCode) {
    if (!rfb || activeViewOnly) return;
    rfb.sendKey(modKeysym, modCode, true);
    rfb.sendKey(keySym, keyCode, true);
    rfb.sendKey(keySym, keyCode, false);
    rfb.sendKey(modKeysym, modCode, false);
  }

  function sendText(text) {
    if (!rfb || activeViewOnly || typeof text !== "string" || !text.length) return;
    for (var i = 0; i < text.length; i++) {
      var cp = text.codePointAt(i);
      if (cp > 0xffff) i++;
      if (cp === 10 || cp === 13) {
        sendKeysymTap(XK_RETURN, "Enter");
      } else if (cp === 9) {
        sendKeysymTap(XK_TAB, "Tab");
      } else if (cp >= 0x20 && cp <= 0xff) {
        sendKeysymTap(cp, null);
      } else if (cp > 0xff) {
        sendKeysymTap(0x01000000 | cp, null);
      }
    }
  }

  function handleSpecialKey(key) {
    if (!rfb || activeViewOnly) return;
    if (/^f([1-9]|1[0-2])$/.test(key)) {
      var fnNum = parseInt(key.slice(1), 10);
      sendKeysymTap(XK_F1 + (fnNum - 1), "F" + fnNum);
      return;
    }
    switch (key) {
      case "escape": sendKeysymTap(XK_ESCAPE, "Escape"); break;
      case "tab": sendKeysymTap(XK_TAB, "Tab"); break;
      case "enter": sendKeysymTap(XK_RETURN, "Enter"); break;
      case "backspace": sendKeysymTap(XK_BACKSPACE, "Backspace"); break;
      case "delete": sendKeysymTap(XK_DELETE, "Delete"); break;
      case "home": sendKeysymTap(XK_HOME, "Home"); break;
      case "end": sendKeysymTap(XK_END, "End"); break;
      case "page-up": sendKeysymTap(XK_PAGE_UP, "PageUp"); break;
      case "page-down": sendKeysymTap(XK_PAGE_DOWN, "PageDown"); break;
      case "up": sendKeysymTap(XK_UP, "ArrowUp"); break;
      case "down": sendKeysymTap(XK_DOWN, "ArrowDown"); break;
      case "left": sendKeysymTap(XK_LEFT, "ArrowLeft"); break;
      case "right": sendKeysymTap(XK_RIGHT, "ArrowRight"); break;
      case "super": sendKeysymTap(XK_SUPER_L, "MetaLeft"); break;
      case "alt-tab": sendChord(XK_ALT_L, "AltLeft", XK_TAB, "Tab"); break;
      case "alt-f4": sendChord(XK_ALT_L, "AltLeft", XK_F1 + 3, "F4"); break;
      case "ctrl-c": sendChord(XK_CONTROL_L, "ControlLeft", 99, "KeyC"); break;
      case "ctrl-v": sendChord(XK_CONTROL_L, "ControlLeft", 118, "KeyV"); break;
      case "ctrl-x": sendChord(XK_CONTROL_L, "ControlLeft", 120, "KeyX"); break;
      case "ctrl-a": sendChord(XK_CONTROL_L, "ControlLeft", 97, "KeyA"); break;
      case "ctrl-z": sendChord(XK_CONTROL_L, "ControlLeft", 122, "KeyZ"); break;
      case "ctrl-s": sendChord(XK_CONTROL_L, "ControlLeft", 115, "KeyS"); break;
      case "ctrl-f": sendChord(XK_CONTROL_L, "ControlLeft", 102, "KeyF"); break;
      case "ctrl-l": sendChord(XK_CONTROL_L, "ControlLeft", 108, "KeyL"); break;
      case "ctrl-w": sendChord(XK_CONTROL_L, "ControlLeft", 119, "KeyW"); break;
      case "ctrl-t": sendChord(XK_CONTROL_L, "ControlLeft", 116, "KeyT"); break;
      case "ctrl-alt-del": rfb.sendCtrlAltDel(); break;
    }
  }

  // Two-finger pinch-to-zoom + pan mode + explicit one-tap right-click handler.
  if (viewportEl) {
    viewportEl.addEventListener("touchstart", function (e) {
      if (e.touches.length === 2) {
        var dx = e.touches[0].clientX - e.touches[1].clientX;
        var dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchState = {
          dist: Math.max(10, Math.hypot(dx, dy)),
          startZoom: currentZoom,
          midX: (e.touches[0].clientX + e.touches[1].clientX) / 2,
          midY: (e.touches[0].clientY + e.touches[1].clientY) / 2,
          scrollLeft: viewportEl.scrollLeft,
          scrollTop: viewportEl.scrollTop,
        };
        panState = null;
        rightTapStart = null;
        return;
      }
      if (e.touches.length === 1 && panMode && currentZoom > 1.005) {
        panState = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          scrollLeft: viewportEl.scrollLeft,
          scrollTop: viewportEl.scrollTop,
        };
        return;
      }
      if (e.touches.length === 1 && rightClickArmed && !activeViewOnly && !panMode) {
        rightTapStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        e.preventDefault();
        e.stopPropagation();
      }
    }, { capture: true, passive: false });

    viewportEl.addEventListener("touchmove", function (e) {
      if (pinchState && e.touches.length === 2) {
        e.preventDefault();
        e.stopPropagation();
        var dx = e.touches[0].clientX - e.touches[1].clientX;
        var dy = e.touches[0].clientY - e.touches[1].clientY;
        var dist = Math.max(10, Math.hypot(dx, dy));
        var ratio = dist / pinchState.dist;
        var nextZoom = clampZoom(pinchState.startZoom * ratio);
        if (Math.abs(nextZoom - currentZoom) >= 0.03) {
          applyZoomLayout(nextZoom, true);
        }
        return;
      }
      if (panState && e.touches.length === 1) {
        e.preventDefault();
        viewportEl.scrollLeft = panState.scrollLeft - (e.touches[0].clientX - panState.x);
        viewportEl.scrollTop = panState.scrollTop - (e.touches[0].clientY - panState.y);
      }
    }, { capture: true, passive: false });

    viewportEl.addEventListener("touchend", function (e) {
      if (pinchState && e.touches.length < 2) {
        pinchState = null;
      }
      if (panState && e.touches.length === 0) {
        panState = null;
      }
      if (rightTapStart && e.touches.length === 0) {
        var pos = rightTapStart;
        rightTapStart = null;
        rightClickArmed = false;
        e.preventDefault();
        e.stopPropagation();
        var canvas = screenEl ? screenEl.querySelector("canvas") : null;
        if (canvas && !activeViewOnly) {
          try {
            canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: pos.x, clientY: pos.y }));
            canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: pos.x, clientY: pos.y }));
            canvas.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 2, buttons: 0, clientX: pos.x, clientY: pos.y }));
          } catch (_) {}
        }
        post({ t: "rightClickConsumed" });
      }
    }, { capture: true, passive: false });
  }

  window.__txDesktopIn = function (chunks) {
    if (!channel || channel.readyState !== "open" || !Array.isArray(chunks)) return;
    for (var i = 0; i < chunks.length; i++) {
      channel.deliver(chunks[i]);
    }
  };

  window.__txDesktopCmd = function (payload) {
    if (!payload || typeof payload !== "object") return;
    try {
      if (payload.cmd === "start") {
        teardown(true);
        var RFB = window.__TxNoVncRFB;
        if (typeof RFB !== "function") {
          post({ t: "error", message: "Desktop RFB engine failed to initialize" });
          return;
        }
        var nextChannel = new BridgeChannel();
        channel = nextChannel;
        var client = new RFB(screenEl, nextChannel, { shared: true });
        client.background = "#0f1117";
        client.resizeSession = false;
        rfb = client;
        applyConfig(payload);
        client.addEventListener("connect", function () {
          if (rfb !== client) return;
          measureCanvas();
          if (typeof ResizeObserver === "function" && !resizeObserver) {
            resizeObserver = new ResizeObserver(function () { measureCanvas(); });
            resizeObserver.observe(screenEl);
          }
          post({ t: "connect" });
        });
        client.addEventListener("disconnect", function (event) {
          if (rfb !== client) return;
          var clean = !(event && event.detail && event.detail.clean === false);
          post({ t: "disconnect", clean: clean });
        });
        client.addEventListener("desktopname", function () {
          if (rfb !== client) return;
          measureCanvas();
        });
        client.addEventListener("clipboard", function (event) {
          if (rfb !== client || activeViewOnly) return;
          var text = event && event.detail ? event.detail.text : null;
          if (typeof text === "string" && text.length > 0) {
            post({ t: "clipboard", text: text.slice(0, 65536) });
          }
        });
        nextChannel.readyState = "open";
        if (typeof nextChannel.onopen === "function") {
          nextChannel.onopen();
        }
        return;
      }
      if (payload.cmd === "config") {
        applyConfig(payload);
        return;
      }
      if (payload.cmd === "close") {
        teardown(payload.clean !== false);
        return;
      }
      if (payload.cmd === "sendText") {
        sendText(payload.text);
        return;
      }
      if (payload.cmd === "pasteText") {
        if (rfb && !activeViewOnly && typeof payload.text === "string" && payload.text.length > 0) {
          rfb.clipboardPasteFrom(payload.text.slice(0, 65536));
          sendChord(XK_CONTROL_L, "ControlLeft", 118, "KeyV");
        }
        return;
      }
      if (payload.cmd === "sendKey") {
        handleSpecialKey(payload.key);
        return;
      }
      if (payload.cmd === "setModifier") {
        setModifier(payload.key, payload.down);
        return;
      }
      if (payload.cmd === "releaseModifiers") {
        releaseModifiers();
        return;
      }
    } catch (err) {
      post({ t: "error", message: String(err && err.message ? err.message : err) });
    }
  };

  window.addEventListener("error", function (event) {
    post({ t: "error", message: String((event && event.message) || "Desktop view error") });
  });

  post({ t: "ready" });
})();`;

/** Build the self-contained noVNC viewer HTML page loaded into `DomWebView` from local cache. */
export function buildCloudDesktopHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<style>
  html, body, #viewport {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #0f1117;
    touch-action: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
  }
  #screen {
    width: 100%;
    height: 100%;
    background: #0f1117;
  }
  #screen > div {
    width: 100% !important;
    height: 100% !important;
    background: #0f1117 !important;
  }
  canvas {
    touch-action: none;
    outline: none;
  }
</style>
</head>
<body>
<div id="viewport"><div id="screen"></div></div>
<script>${NOVNC_RFB_BUNDLE}</script>
<script>${BRIDGE_SCRIPT}</script>
</body>
</html>`;
}

export function buildInjectCommandScript(command: DesktopWebViewCommand): string {
  return `window.__txDesktopCmd&&window.__txDesktopCmd(${JSON.stringify(command)});true;`;
}

export function buildInjectFramesScript(chunks: readonly string[]): string {
  return `window.__txDesktopIn&&window.__txDesktopIn(${JSON.stringify(chunks)});true;`;
}
