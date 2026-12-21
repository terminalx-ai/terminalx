import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type RFB from "@novnc/novnc";
import type { RawChannel } from "@novnc/novnc";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isMac } from "@/lib/platform";

export type VncState = "connecting" | "connected" | "disconnected";
export type VncFitMode = "fit" | "1:1";
export type VncQuality = "sharp" | "balanced" | "low";

export interface VncDesktopSize {
  width: number;
  height: number;
}

export interface VncActions {
  pasteText(text: string): void;
  sendCtrlAltDel(): void;
  releaseModifiers(): void;
  focus(): void;
  captureScreenshot(): Promise<string | null>;
}

const MAX_CLIPBOARD_CHARS = 256 * 1024;
const XK_CONTROL_L = 0xffe3;
const XK_SHIFT_L = 0xffe1;
const XK_ALT_L = 0xffe9;
const XK_META_L = 0xffe7;

const MODIFIER_KEYS: ReadonlyArray<readonly [number, string]> = [
  [XK_CONTROL_L, "ControlLeft"],
  [XK_SHIFT_L, "ShiftLeft"],
  [XK_ALT_L, "AltLeft"],
  [XK_META_L, "MetaLeft"],
];

function qualityParams(quality: VncQuality): { qualityLevel: number; compressionLevel: number } {
  if (quality === "sharp") return { qualityLevel: 8, compressionLevel: 2 };
  if (quality === "low") return { qualityLevel: 3, compressionLevel: 8 };
  return { qualityLevel: 5, compressionLevel: 6 };
}

function releaseModifierKeys(client: RFB): void {
  if (typeof client.sendKey !== "function") return;
  for (const [keysym, code] of MODIFIER_KEYS) {
    client.sendKey(keysym, code, false);
  }
}

const MAC_CMD_TO_CTRL_CODES: Record<string, string> = {
  KeyA: "a",
  KeyC: "c",
  KeyF: "f",
  KeyL: "l",
  KeyR: "r",
  KeyT: "t",
  KeyV: "v",
  KeyW: "w",
  KeyX: "x",
  KeyY: "y",
  KeyZ: "z",
};
const MAC_CMD_TO_CTRL_KEYS = new Set(Object.values(MAC_CMD_TO_CTRL_CODES));

function capClipboardText(text: string): string {
  return text.length > MAX_CLIPBOARD_CHARS ? text.slice(0, MAX_CLIPBOARD_CHARS) : text;
}

function isTypingElsewhere(host: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (host?.contains(active)) return false;
  if (active.isContentEditable) return true;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function sendCtrlChord(client: RFB, letter: string, code: string, shift: boolean): void {
  const keysym = (shift ? letter.toUpperCase() : letter).charCodeAt(0);
  client.sendKey(XK_CONTROL_L, "ControlLeft", true);
  if (shift) client.sendKey(XK_SHIFT_L, "ShiftLeft", true);
  client.sendKey(keysym, code, true);
  client.sendKey(keysym, code, false);
  if (shift) client.sendKey(XK_SHIFT_L, "ShiftLeft", false);
  client.sendKey(XK_CONTROL_L, "ControlLeft", false);
}

/**
 * A live view of a VNC desktop served by noVNC's websockify on loopback or a
 * raw workspace channel. Watching only unless `control` is on; then the
 * pointer, keys, and clipboard go to the desktop.
 */
export function VncView({
  port,
  password,
  openChannel,
  control,
  resizeSession = false,
  attempt = 0,
  fitMode = "fit",
  quality = "sharp",
  onState,
  onError,
  onFocusChange,
  onDesktopSize,
  onClipboardFallback,
  actionsRef,
  className,
}: {
  port?: number;
  password?: string;
  openChannel?: () => RawChannel;
  control: boolean;
  /** Resize the remote session to fit this viewport when the server supports ExtendedDesktopSize. */
  resizeSession?: boolean;
  /** Bumped to connect again after a drop. */
  attempt?: number;
  fitMode?: VncFitMode;
  quality?: VncQuality;
  onState?: (state: VncState) => void;
  onError?: (error: unknown) => void;
  onFocusChange?: (focused: boolean) => void;
  onDesktopSize?: (size: VncDesktopSize | null) => void;
  /** Fired when the VM sends clipboard text that the host browser refused to copy without a gesture. */
  onClipboardFallback?: (text: string) => void;
  actionsRef?: MutableRefObject<VncActions | null>;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [state, setState] = useState<VncState>("connecting");
  const report = useRef(onState);
  report.current = onState;
  const reportError = useRef(onError);
  reportError.current = onError;
  const reportFocus = useRef(onFocusChange);
  reportFocus.current = onFocusChange;
  const reportSize = useRef(onDesktopSize);
  reportSize.current = onDesktopSize;
  const reportClipboardFallback = useRef(onClipboardFallback);
  reportClipboardFallback.current = onClipboardFallback;
  const controlRef = useRef(control);
  const prevControlRef = useRef(control);
  controlRef.current = control;
  const fitModeRef = useRef(fitMode);
  fitModeRef.current = fitMode;
  const qualityRef = useRef(quality);
  qualityRef.current = quality;
  const lastSyncedClip = useRef<string | null>(null);
  const pastingRef = useRef(false);

  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = {
      pasteText(text: string) {
        const client = rfb.current;
        if (!client || !controlRef.current || !text) return;
        const capped = capClipboardText(text);
        lastSyncedClip.current = capped;
        client.clipboardPasteFrom(capped);
      },
      sendCtrlAltDel() {
        const client = rfb.current;
        if (!client || !controlRef.current) return;
        client.sendCtrlAltDel();
      },
      releaseModifiers() {
        const client = rfb.current;
        if (!client) return;
        releaseModifierKeys(client);
      },
      focus() {
        const client = rfb.current;
        if (!client || !controlRef.current) return;
        client.focus();
      },
      async captureScreenshot() {
        const canvas = host.current?.querySelector("canvas");
        if (!canvas || typeof canvas.toDataURL !== "function") return null;
        try {
          return canvas.toDataURL("image/png");
        } catch {
          return null;
        }
      },
    };
    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef]);

  useEffect(() => {
    const target = host.current;
    if (!target) return;
    const onFocusIn = () => reportFocus.current?.(true);
    const onFocusOut = (event: FocusEvent) => {
      if (!target.contains(event.relatedTarget as Node | null)) {
        if (rfb.current && controlRef.current) releaseModifierKeys(rfb.current);
        reportFocus.current?.(false);
      }
    };
    const onWindowBlur = () => {
      if (rfb.current && controlRef.current) releaseModifierKeys(rfb.current);
      reportFocus.current?.(false);
    };
    const onVisibilityChange = () => {
      if (document.hidden && rfb.current && controlRef.current) {
        releaseModifierKeys(rfb.current);
      }
    };
    const onContextMenu = (event: MouseEvent) => {
      if (controlRef.current) {
        event.preventDefault();
      }
    };
    const onPaste = (event: ClipboardEvent) => {
      const client = rfb.current;
      if (!client || !controlRef.current) return;
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      const capped = capClipboardText(text);
      lastSyncedClip.current = capped;
      client.clipboardPasteFrom(capped);
    };
    const syncClipboardAndSendPaste = (client: RFB, shift: boolean) => {
      if (pastingRef.current) return;
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
        pastingRef.current = true;
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (text && rfb.current === client && controlRef.current) {
              const capped = capClipboardText(text);
              if (capped !== lastSyncedClip.current) {
                lastSyncedClip.current = capped;
                client.clipboardPasteFrom(capped);
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            pastingRef.current = false;
            if (rfb.current === client && controlRef.current) {
              sendCtrlChord(client, "v", "KeyV", shift);
            }
          });
        return;
      }
      sendCtrlChord(client, "v", "KeyV", shift);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const client = rfb.current;
      if (!client || !controlRef.current) return;
      // On Windows/Linux, sync host clipboard into the VM right before Ctrl+V / Ctrl+Shift+V.
      if (!isMac && event.ctrlKey && !event.metaKey && !event.altKey) {
        const isV = event.code === "KeyV" || event.key.toLowerCase() === "v";
        if (isV && typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
          event.preventDefault();
          event.stopPropagation();
          syncClipboardAndSendPaste(client, event.shiftKey);
        }
        return;
      }
      if (!isMac || !event.metaKey || event.ctrlKey || event.altKey) return;
      const byCode = MAC_CMD_TO_CTRL_CODES[event.code];
      const lowerKey = event.key.toLowerCase();
      const letter = byCode ?? (MAC_CMD_TO_CTRL_KEYS.has(lowerKey) ? lowerKey : null);
      if (!letter) return;
      const code = byCode ? event.code : `Key${letter.toUpperCase()}`;
      event.preventDefault();
      event.stopPropagation();
      if (letter === "v") {
        syncClipboardAndSendPaste(client, event.shiftKey);
        return;
      }
      sendCtrlChord(client, letter, code, event.shiftKey);
    };

    target.addEventListener("focusin", onFocusIn);
    target.addEventListener("focusout", onFocusOut);
    target.addEventListener("contextmenu", onContextMenu);
    target.addEventListener("paste", onPaste);
    target.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      target.removeEventListener("focusin", onFocusIn);
      target.removeEventListener("focusout", onFocusOut);
      target.removeEventListener("contextmenu", onContextMenu);
      target.removeEventListener("paste", onPaste);
      target.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    const target = host.current;
    if (!target) return;
    let gone = false;
    let channel: RawChannel | undefined;
    let sizeObserver: ResizeObserver | null = null;
    let canvasObserver: MutationObserver | null = null;
    const measureCanvas = () => {
      if (gone) return;
      const canvas = target.querySelector("canvas");
      if (canvas && canvas.width > 0 && canvas.height > 0) {
        reportSize.current?.({ width: canvas.width, height: canvas.height });
      }
    };
    const set = (next: VncState) => {
      if (gone) return;
      setState(next);
      report.current?.(next);
      if (next === "connected") {
        measureCanvas();
        if (typeof ResizeObserver === "function" && !sizeObserver) {
          sizeObserver = new ResizeObserver(() => measureCanvas());
          sizeObserver.observe(target);
        }
        if (typeof MutationObserver === "function" && !canvasObserver) {
          const canvas = target.querySelector("canvas");
          if (canvas) {
            canvasObserver = new MutationObserver(() => measureCanvas());
            canvasObserver.observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });
          }
        }
      } else {
        canvasObserver?.disconnect();
        canvasObserver = null;
        reportFocus.current?.(false);
        reportSize.current?.(null);
      }
    };
    set("connecting");
    if (!openChannel && (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535)) {
      set("disconnected");
      return;
    }
    // Loaded when first shown: the client is only needed by someone who opens the tab.
    void import("@novnc/novnc")
      .then(({ default: Client }) => {
        if (gone) return;
        channel = openChannel?.();
        const client = new Client(target, channel ?? `ws://127.0.0.1:${port}/websockify`, { credentials: { password }, shared: true });
        const { qualityLevel, compressionLevel } = qualityParams(qualityRef.current);
        client.qualityLevel = qualityLevel;
        client.compressionLevel = compressionLevel;
        const fit = fitModeRef.current === "fit";
        client.scaleViewport = fit;
        client.clipViewport = !fit;
        client.resizeSession = false;
        client.background = channel ? "#0f1117" : "transparent";
        client.viewOnly = true;
        client.addEventListener("connect", () => set("connected"));
        client.addEventListener("disconnect", (event: Event) => {
          const detail = (event as CustomEvent<{ clean?: boolean }>).detail;
          if (detail && detail.clean === false) {
            reportError.current?.(new Error("RFB stream disconnected uncleanly"));
          }
          set("disconnected");
        });
        client.addEventListener("desktopname", () => measureCanvas());
        client.addEventListener("credentialsrequired", () => client.sendCredentials({ password }));
        client.addEventListener("clipboard", (event: Event) => {
          if (!controlRef.current) return;
          const text = (event as CustomEvent<{ text?: unknown }>).detail?.text;
          if (typeof text !== "string" || !text.length) return;
          const capped = capClipboardText(text);
          lastSyncedClip.current = capped;
          void copyText(capped).catch(() => {
            if (!gone) reportClipboardFallback.current?.(capped);
          });
        });
        rfb.current = client;
      })
      .catch((error) => { reportError.current?.(error); channel?.close(); set("disconnected"); });
    return () => {
      gone = true;
      sizeObserver?.disconnect();
      sizeObserver = null;
      canvasObserver?.disconnect();
      canvasObserver = null;
      if (rfb.current && controlRef.current) releaseModifierKeys(rfb.current);
      rfb.current?.disconnect();
      channel?.close();
      rfb.current = null;
      lastSyncedClip.current = null;
      reportFocus.current?.(false);
      reportSize.current?.(null);
      target.replaceChildren();
    };
  }, [port, password, openChannel, attempt]);

  useEffect(() => {
    const client = rfb.current;
    const wasControl = prevControlRef.current;
    prevControlRef.current = control;
    if (!client) return;
    if (wasControl && !control) {
      releaseModifierKeys(client);
    }
    client.viewOnly = !control;
    client.resizeSession = Boolean(control && resizeSession);
    if (control && state === "connected") {
      if (!isTypingElsewhere(host.current)) client.focus();
    } else if (!control) {
      if (host.current?.contains(document.activeElement)) {
        client.blur?.();
      }
      reportFocus.current?.(false);
    }
  }, [control, openChannel, resizeSession, state]);

  useEffect(() => {
    const client = rfb.current;
    if (!client) return;
    const fit = fitMode === "fit";
    client.scaleViewport = fit;
    client.clipViewport = !fit;
  }, [fitMode, state]);

  useEffect(() => {
    const client = rfb.current;
    if (!client) return;
    const { qualityLevel, compressionLevel } = qualityParams(quality);
    client.qualityLevel = qualityLevel;
    client.compressionLevel = compressionLevel;
  }, [quality, state]);

  return (
    <div
      ref={host}
      data-testid="vnc-view"
      data-state={state}
      data-interactive={control ? "true" : "false"}
      className={cn("h-full w-full overflow-hidden", !control && "cursor-default", className)}
    />
  );
}
