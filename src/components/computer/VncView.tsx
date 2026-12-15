import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type RFB from "@novnc/novnc";
import type { RawChannel } from "@novnc/novnc";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isMac } from "@/lib/platform";

export type VncState = "connecting" | "connected" | "disconnected";
export type VncFitMode = "fit" | "1:1";
export type VncQuality = "sharp" | "balanced";

export interface VncActions {
  pasteText(text: string): void;
  sendCtrlAltDel(): void;
  focus(): void;
}

const MAX_CLIPBOARD_CHARS = 256 * 1024;
const XK_CONTROL_L = 0xffe3;
const XK_SHIFT_L = 0xffe1;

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
  attempt = 0,
  fitMode = "fit",
  quality = "sharp",
  onState,
  onFocusChange,
  actionsRef,
  className,
}: {
  port?: number;
  password?: string;
  openChannel?: () => RawChannel;
  control: boolean;
  /** Bumped to connect again after a drop. */
  attempt?: number;
  fitMode?: VncFitMode;
  quality?: VncQuality;
  onState?: (state: VncState) => void;
  onFocusChange?: (focused: boolean) => void;
  actionsRef?: MutableRefObject<VncActions | null>;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [state, setState] = useState<VncState>("connecting");
  const report = useRef(onState);
  report.current = onState;
  const reportFocus = useRef(onFocusChange);
  reportFocus.current = onFocusChange;
  const controlRef = useRef(control);
  controlRef.current = control;
  const fitModeRef = useRef(fitMode);
  fitModeRef.current = fitMode;
  const qualityRef = useRef(quality);
  qualityRef.current = quality;

  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = {
      pasteText(text: string) {
        const client = rfb.current;
        if (!client || !controlRef.current || !text) return;
        client.clipboardPasteFrom(capClipboardText(text));
      },
      sendCtrlAltDel() {
        const client = rfb.current;
        if (!client || !controlRef.current) return;
        client.sendCtrlAltDel();
      },
      focus() {
        const client = rfb.current;
        if (!client || !controlRef.current) return;
        client.focus();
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
        reportFocus.current?.(false);
      }
    };
    const onPaste = (event: ClipboardEvent) => {
      const client = rfb.current;
      if (!client || !controlRef.current) return;
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      client.clipboardPasteFrom(capClipboardText(text));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const client = rfb.current;
      if (!isMac || !client || !controlRef.current) return;
      if (!event.metaKey || event.ctrlKey || event.altKey) return;
      const byCode = MAC_CMD_TO_CTRL_CODES[event.code];
      const lowerKey = event.key.toLowerCase();
      const letter = byCode ?? (MAC_CMD_TO_CTRL_KEYS.has(lowerKey) ? lowerKey : null);
      if (!letter) return;
      const code = byCode ? event.code : `Key${letter.toUpperCase()}`;
      event.preventDefault();
      event.stopPropagation();
      if (letter === "v" && !event.shiftKey && typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (text && rfb.current === client && controlRef.current) {
              client.clipboardPasteFrom(capClipboardText(text));
            }
          })
          .catch(() => {})
          .finally(() => {
            if (rfb.current === client && controlRef.current) {
              sendCtrlChord(client, letter, code, false);
            }
          });
        return;
      }
      sendCtrlChord(client, letter, code, event.shiftKey);
    };

    target.addEventListener("focusin", onFocusIn);
    target.addEventListener("focusout", onFocusOut);
    target.addEventListener("paste", onPaste);
    target.addEventListener("keydown", onKeyDown, true);
    return () => {
      target.removeEventListener("focusin", onFocusIn);
      target.removeEventListener("focusout", onFocusOut);
      target.removeEventListener("paste", onPaste);
      target.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  useEffect(() => {
    const target = host.current;
    if (!target) return;
    let gone = false;
    let channel: RawChannel | undefined;
    const set = (next: VncState) => {
      if (gone) return;
      setState(next);
      report.current?.(next);
      if (next !== "connected") reportFocus.current?.(false);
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
        const sharp = qualityRef.current === "sharp";
        client.qualityLevel = sharp ? 8 : 5;
        client.compressionLevel = sharp ? 2 : 6;
        const fit = fitModeRef.current === "fit";
        client.scaleViewport = fit;
        client.clipViewport = !fit;
        client.resizeSession = false;
        client.background = "transparent";
        client.viewOnly = true;
        client.addEventListener("connect", () => set("connected"));
        client.addEventListener("disconnect", () => set("disconnected"));
        client.addEventListener("credentialsrequired", () => client.sendCredentials({ password }));
        client.addEventListener("clipboard", (event: Event) => {
          if (!controlRef.current) return;
          const text = (event as CustomEvent<{ text?: unknown }>).detail?.text;
          if (typeof text !== "string" || !text.length) return;
          void copyText(capClipboardText(text)).catch(() => {});
        });
        rfb.current = client;
      })
      .catch(() => { channel?.close(); set("disconnected"); });
    return () => {
      gone = true;
      rfb.current?.disconnect();
      channel?.close();
      rfb.current = null;
      reportFocus.current?.(false);
      target.replaceChildren();
    };
  }, [port, password, openChannel, attempt]);

  useEffect(() => {
    const client = rfb.current;
    if (!client) return;
    client.viewOnly = !control;
    if (control && state === "connected") {
      if (!isTypingElsewhere(host.current)) client.focus();
    } else if (!control) {
      if (host.current?.contains(document.activeElement)) {
        client.blur?.();
      }
      reportFocus.current?.(false);
    }
  }, [control, state]);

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
    const sharp = quality === "sharp";
    client.qualityLevel = sharp ? 8 : 5;
    client.compressionLevel = sharp ? 2 : 6;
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
