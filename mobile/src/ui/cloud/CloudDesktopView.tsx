import { type ComponentType, type Ref, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import type { DomWebViewProps, DomWebViewRef } from "@expo/dom-webview";
import {
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Eye,
  Hand,
  Keyboard as KeyboardIcon,
  Lock,
  Monitor,
  MousePointerClick,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react-native";
import {
  CloudDesktopStream,
  parseDesktopAgent,
  parseDesktopAgentParams,
  type CloudDesktopAgent,
} from "@mobile/cloud/desktopChannel";
import type { CloudWorkspaceSession, CloudWorkspaceSnapshot } from "@mobile/cloud/workspace";
import { keyboardAvoidingBehavior, useKeyboardShown } from "@mobile/ui/keyboard";
import { Button, StatusDot } from "@mobile/ui/primitives";
import { useTabBarInset } from "@mobile/ui/tab-bar-inset";
import { useTheme } from "@mobile/ui/theme";
import {
  buildCloudDesktopHtml,
  buildInjectCommandScript,
  buildInjectFramesScript,
  CLOUD_DESKTOP_HTML_CACHE_NAME,
  DESKTOP_MAX_ZOOM,
  DESKTOP_MIN_ZOOM,
  DESKTOP_ZOOM_STEPS,
  type DesktopModifierKey,
  type DesktopQuality,
  type DesktopQualityMode,
  type DesktopSpecialKey,
  type DesktopWebViewCommand,
  type DesktopWebViewOutbound,
} from "./cloudDesktopHtml";

const SETUP_RETRY_MS = 10_000;
const BACKPRESSURE_RETRY_MS = 250;
const AUTO_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
const FRAME_BATCH_MS = 8;
const FRAME_BATCH_MAX = 8;

type DesktopState = "connecting" | "connected" | "disconnected";
type FailureKind = "image" | "setup" | "access" | "chrome" | "start" | null;

type DomWebViewComponent = ComponentType<DomWebViewProps & { ref?: Ref<DomWebViewRef> }>;

let domWebViewOverride: DomWebViewComponent | null | undefined;
let cachedDomWebView: DomWebViewComponent | null | undefined;
let cachedHtmlUriPromise: Promise<string | null> | null = null;

/** Test hook for deterministically providing or disabling `DomWebView` in Vitest. */
export function setDomWebViewForTests(component: DomWebViewComponent | null | undefined): void {
  domWebViewOverride = component;
  cachedDomWebView = undefined;
}

/** Reset cached HTML URI promise (for tests). */
export function resetDesktopHtmlCacheForTests(): void {
  cachedHtmlUriPromise = null;
}

export function resolveDomWebView(): DomWebViewComponent | null {
  if (domWebViewOverride !== undefined) return domWebViewOverride;
  if (cachedDomWebView !== undefined) return cachedDomWebView;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@expo/dom-webview") as { default?: DomWebViewComponent; DomWebView?: DomWebViewComponent };
    const resolved = mod?.default ?? mod?.DomWebView ?? null;
    cachedDomWebView = typeof resolved === "function" || (resolved && typeof resolved === "object") ? resolved : null;
    return cachedDomWebView;
  } catch {
    cachedDomWebView = null;
    return null;
  }
}

async function ensureDesktopHtmlUri(): Promise<string | null> {
  if (cachedHtmlUriPromise) return cachedHtmlUriPromise;
  cachedHtmlUriPromise = (async () => {
    try {
      const fsMod = (await import("expo-file-system")) as {
        File?: new (...uris: unknown[]) => { uri: string; write?: (content: string) => unknown };
        Paths?: { cache?: unknown };
      };
      if (!fsMod.File || !fsMod.Paths?.cache) return null;
      const file = new fsMod.File(fsMod.Paths.cache, CLOUD_DESKTOP_HTML_CACHE_NAME);
      if (typeof file.write !== "function") return null;
      await Promise.resolve(file.write(buildCloudDesktopHtml()));
      return file.uri ?? null;
    } catch {
      cachedHtmlUriPromise = null;
      return null;
    }
  })();
  return cachedHtmlUriPromise;
}

export function resolveAdaptiveQuality(mode: DesktopQualityMode, rttMs: number | null): DesktopQuality {
  if (mode !== "auto") return mode;
  if (rttMs === null) return "balanced";
  if (rttMs > 200) return "low";
  if (rttMs >= 80) return "balanced";
  return "sharp";
}

export function nextZoomStep(current: number, direction: "in" | "out"): number {
  if (direction === "in") {
    for (const step of DESKTOP_ZOOM_STEPS) {
      if (step > current + 0.04) return step;
    }
    return DESKTOP_MAX_ZOOM;
  }
  for (let i = DESKTOP_ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (DESKTOP_ZOOM_STEPS[i]! < current - 0.04) return DESKTOP_ZOOM_STEPS[i]!;
  }
  return DESKTOP_MIN_ZOOM;
}

function qualityButtonLabel(mode: DesktopQualityMode, resolved: DesktopQuality): string {
  if (mode === "auto") return resolved === "balanced" ? "Auto" : `Auto·${resolved === "sharp" ? "HD" : "Low"}`;
  if (mode === "sharp") return "Sharp";
  if (mode === "low") return "Low";
  return "Balanced";
}

function zoomLabel(zoom: number): string {
  if (zoom <= 1.02) return "Fit";
  return `${Math.round(zoom * 100)}%`;
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return null;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error ?? "");
}

const QUALITY_OPTIONS: ReadonlyArray<{ mode: DesktopQualityMode; label: string; hint: string }> = [
  { mode: "auto", label: "Auto", hint: "Adapts to latency" },
  { mode: "sharp", label: "Sharp", hint: "Crisp text" },
  { mode: "balanced", label: "Balanced", hint: "Smooth & clear" },
  { mode: "low", label: "Low", hint: "Low bandwidth" },
];

const CHORD_KEYS: ReadonlyArray<{ key: DesktopSpecialKey; label: string }> = [
  { key: "alt-tab", label: "Alt+Tab" },
  { key: "ctrl-c", label: "Ctrl+C" },
  { key: "ctrl-v", label: "Ctrl+V" },
  { key: "ctrl-x", label: "Ctrl+X" },
  { key: "ctrl-a", label: "Ctrl+A" },
  { key: "ctrl-z", label: "Ctrl+Z" },
  { key: "ctrl-s", label: "Ctrl+S" },
  { key: "ctrl-f", label: "Ctrl+F" },
  { key: "ctrl-l", label: "Ctrl+L" },
  { key: "ctrl-w", label: "Ctrl+W" },
  { key: "ctrl-t", label: "Ctrl+T" },
  { key: "alt-f4", label: "Alt+F4" },
  { key: "ctrl-alt-del", label: "Ctrl+Alt+Del" },
];

const NAV_KEYS: ReadonlyArray<{ key: DesktopSpecialKey; label: string; a11y: string }> = [
  { key: "up", label: "↑", a11y: "Up arrow" },
  { key: "down", label: "↓", a11y: "Down arrow" },
  { key: "left", label: "←", a11y: "Left arrow" },
  { key: "right", label: "→", a11y: "Right arrow" },
  { key: "delete", label: "Del", a11y: "Delete" },
  { key: "home", label: "Home", a11y: "Home" },
  { key: "end", label: "End", a11y: "End" },
  { key: "page-up", label: "PgUp", a11y: "Page Up" },
  { key: "page-down", label: "PgDn", a11y: "Page Down" },
];

const FUNCTION_KEYS: ReadonlyArray<{ key: DesktopSpecialKey; label: string }> = [
  { key: "f1", label: "F1" },
  { key: "f2", label: "F2" },
  { key: "f3", label: "F3" },
  { key: "f4", label: "F4" },
  { key: "f5", label: "F5" },
  { key: "f6", label: "F6" },
  { key: "f7", label: "F7" },
  { key: "f8", label: "F8" },
  { key: "f9", label: "F9" },
  { key: "f10", label: "F10" },
  { key: "f11", label: "F11" },
  { key: "f12", label: "F12" },
];

export interface CloudDesktopViewProps {
  session: CloudWorkspaceSession;
  snapshot: CloudWorkspaceSnapshot;
  live: boolean;
  workspaceName?: string;
  onReconnect?: () => void;
}

/**
 * Live cloud desktop (`cloud-desktop/1`) viewer for mobile.
 * Streams real RFB frames over the workspace E2EE RPC link into `@expo/dom-webview`
 * running `@novnc/novnc`, with zoom-in/out + pinch-to-zoom, quality settings,
 * sticky modifiers, Windows/Command/Escape/Fn hotkeys, clipboard paste, and agent handoff.
 */
export function CloudDesktopView({
  session,
  snapshot,
  live,
  workspaceName,
  onReconnect,
}: CloudDesktopViewProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const tabBarInset = useTabBarInset();
  const keyboardShown = useKeyboardShown();
  const WebViewComponent = useMemo(() => resolveDomWebView(), []);

  const [htmlUri, setHtmlUri] = useState<string | null>(null);
  const [webViewReady, setWebViewReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<DesktopState>("connecting");
  const [failure, setFailure] = useState<FailureKind>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [watchFallback, setWatchFallback] = useState(false);
  const [interactive, setInteractive] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [panMode, setPanMode] = useState(false);
  const [rightClickArmed, setRightClickArmed] = useState(false);
  const [qualityMode, setQualityMode] = useState<DesktopQualityMode>("auto");
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [desktopSize, setDesktopSize] = useState<{ width: number; height: number } | null>(null);
  const [autoRetryIndex, setAutoRetryIndex] = useState(0);
  const [agent, setAgent] = useState<CloudDesktopAgent | null>(null);
  const [handing, setHanding] = useState(false);
  const [handError, setHandError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [fnKeysOpen, setFnKeysOpen] = useState(false);
  const [textDraft, setTextDraft] = useState("");
  const [modifiers, setModifiers] = useState<Record<DesktopModifierKey, boolean>>({
    ctrl: false,
    alt: false,
    shift: false,
    super: false,
  });

  const webViewRef = useRef<DomWebViewRef | null>(null);
  const streamRef = useRef<CloudDesktopStream | null>(null);
  const webViewReadyRef = useRef(false);
  const streamOpenRef = useRef(false);
  const pendingStartRef = useRef(false);
  const frameBatchRef = useRef<string[]>([]);
  const frameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeReasonRef = useRef<string | null>(null);
  const backpressureRetriedRef = useRef(false);
  const backpressureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const configRef = useRef({
    viewOnly: true,
    zoom: 1,
    quality: "balanced" as DesktopQuality,
    panMode: false,
    rightClickArmed: false,
  });

  const client = session.client;
  const available = live && (snapshot.hasDesktop === true || snapshot.capabilities?.hasDesktop === true);
  const canDrive = snapshot.role === "manager" || snapshot.role === "driver";
  const effectiveControl = canDrive && !watchFallback;
  const watchOnly = available && !effectiveControl;
  const driving = available && agent && !agent.held ? agent : null;
  const isInteractive = effectiveControl && !driving && interactive;
  const effectiveQuality = resolveAdaptiveQuality(qualityMode, rttMs);

  configRef.current = {
    viewOnly: !isInteractive,
    zoom,
    quality: effectiveQuality,
    panMode: panMode && zoom > 1.01,
    rightClickArmed: rightClickArmed && isInteractive && !(panMode && zoom > 1.01),
  };

  // Turn off pan mode automatically when returning to Fit (1x).
  useEffect(() => {
    if (zoom <= 1.01 && panMode) setPanMode(false);
  }, [zoom, panMode]);

  // Write the local noVNC HTML viewer file once into cache.
  useEffect(() => {
    if (!WebViewComponent) return;
    let active = true;
    void ensureDesktopHtmlUri().then((uri) => {
      if (active) setHtmlUri(uri);
    });
    return () => {
      active = false;
    };
  }, [WebViewComponent]);

  const clearFrameTimer = useCallback(() => {
    if (frameTimerRef.current !== null) {
      clearTimeout(frameTimerRef.current);
      frameTimerRef.current = null;
    }
  }, []);

  const injectCommand = useCallback((command: DesktopWebViewCommand) => {
    if (!webViewReadyRef.current || !webViewRef.current) return;
    webViewRef.current.injectJavaScript(buildInjectCommandScript(command));
  }, []);

  const flushFrameBatch = useCallback(() => {
    clearFrameTimer();
    if (!webViewReadyRef.current || !webViewRef.current || frameBatchRef.current.length === 0) return;
    const batch = frameBatchRef.current;
    frameBatchRef.current = [];
    webViewRef.current.injectJavaScript(buildInjectFramesScript(batch));
  }, [clearFrameTimer]);

  const enqueueFrame = useCallback(
    (base64: string) => {
      frameBatchRef.current.push(base64);
      if (!webViewReadyRef.current || !webViewRef.current) return;
      if (frameBatchRef.current.length >= FRAME_BATCH_MAX) {
        flushFrameBatch();
      } else if (frameTimerRef.current === null) {
        frameTimerRef.current = setTimeout(() => {
          frameTimerRef.current = null;
          flushFrameBatch();
        }, FRAME_BATCH_MS);
      }
    },
    [flushFrameBatch],
  );

  // Sync runtime config changes (zoom, quality, viewOnly, panMode, rightClick) into WebView live.
  useEffect(() => {
    if (!webViewReady) return;
    injectCommand({
      cmd: "config",
      ...configRef.current,
    });
  }, [webViewReady, isInteractive, zoom, effectiveQuality, panMode, rightClickArmed, injectCommand]);

  // Subscribe to `desktop.agent` notifications on the workspace RPC client.
  useEffect(() => {
    if (!client || typeof client.onNotification !== "function") return;
    setAgent(null);
    setHandError(null);
    return client.onNotification((event) => {
      const parsed = parseDesktopAgent(event);
      if (parsed) {
        setAgent(parsed.driving);
        setHandError(null);
      }
    });
  }, [client]);

  const reconnect = useCallback(() => {
    if (backpressureTimerRef.current !== null) {
      clearTimeout(backpressureTimerRef.current);
      backpressureTimerRef.current = null;
    }
    if (autoReconnectTimerRef.current !== null) {
      clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
    closeReasonRef.current = null;
    backpressureRetriedRef.current = false;
    setAutoRetryIndex(0);
    setWatchFallback(false);
    setFailure(null);
    setLastError(null);
    setRttMs(null);
    setState("connecting");
    setAttempt((prev) => prev + 1);
    if (!live) onReconnect?.();
  }, [live, onReconnect]);

  // Open and manage the `cloud-desktop/1` stream.
  useEffect(() => {
    if (!available || !client) {
      setState(live ? "disconnected" : "connecting");
      return;
    }
    let active = true;
    closeReasonRef.current = null;
    streamOpenRef.current = false;
    pendingStartRef.current = false;
    frameBatchRef.current = [];
    clearFrameTimer();
    setState("connecting");

    const stream = new CloudDesktopStream(client, effectiveControl, {
      onOpen: () => {
        if (!active) return;
        streamOpenRef.current = true;
        if (webViewReadyRef.current && webViewRef.current) {
          webViewRef.current.injectJavaScript(
            buildInjectCommandScript({
              cmd: "start",
              ...configRef.current,
            }),
          );
          flushFrameBatch();
        } else {
          pendingStartRef.current = true;
        }
      },
      onData: (b64) => {
        if (!active) return;
        enqueueFrame(b64);
      },
      onRtt: (ms) => {
        if (active) setRttMs(ms);
      },
      onCloseReason: (reason) => {
        if (!active) return;
        closeReasonRef.current = reason;
        if (reason && reason !== "superseded") {
          setLastError(`Stream closed (${reason})`);
        }
      },
      onError: (error) => {
        if (!active) return;
        const code = errorCodeOf(error);
        if (code === "backpressure" && !backpressureRetriedRef.current) {
          backpressureRetriedRef.current = true;
          setState("connecting");
          if (backpressureTimerRef.current !== null) clearTimeout(backpressureTimerRef.current);
          backpressureTimerRef.current = setTimeout(() => {
            backpressureTimerRef.current = null;
            setAttempt((prev) => prev + 1);
          }, BACKPRESSURE_RETRY_MS);
          return;
        }
        if (code === "cloud_desktop_image_unavailable") setFailure("image");
        else if (code === "cloud_desktop_setting_up") setFailure("setup");
        else if (code === "cloud_desktop_chrome_start_failed") setFailure("chrome");
        else if (code === "cloud_desktop_start_failed") setFailure("start");
        else if (code === "forbidden") {
          if (effectiveControl) {
            setWatchFallback(true);
            setState("connecting");
            return;
          }
          setFailure("access");
        }
        const detail = errorMessageOf(error);
        const reason = code ? `[${code}] ${detail}` : detail;
        if (reason) setLastError(reason);
        setState("disconnected");
      },
      onClose: (clean) => {
        if (!active) return;
        streamOpenRef.current = false;
        injectCommand({ cmd: "close", clean });
        setState("disconnected");
      },
    });
    streamRef.current = stream;

    return () => {
      active = false;
      streamOpenRef.current = false;
      pendingStartRef.current = false;
      frameBatchRef.current = [];
      clearFrameTimer();
      stream.close(true, true);
      if (streamRef.current === stream) streamRef.current = null;
      injectCommand({ cmd: "close", clean: true });
    };
  }, [available, client, effectiveControl, attempt, live, clearFrameTimer, enqueueFrame, flushFrameBatch, injectCommand]);

  // Cleanup timers on unmount.
  useEffect(() => () => {
    if (backpressureTimerRef.current !== null) clearTimeout(backpressureTimerRef.current);
    if (autoReconnectTimerRef.current !== null) clearTimeout(autoReconnectTimerRef.current);
    clearFrameTimer();
  }, [clearFrameTimer]);

  // Auto-retry while the VM is installing desktop packages.
  const settingUp = failure === "setup" && live;
  useEffect(() => {
    if (!settingUp) return;
    const timer = setTimeout(() => reconnect(), SETUP_RETRY_MS);
    return () => clearTimeout(timer);
  }, [settingUp, reconnect]);

  // Bounded exponential-backoff auto-reconnect on transient drops.
  const canAutoReconnect = available
    && !failure
    && state === "disconnected"
    && closeReasonRef.current !== "superseded"
    && closeReasonRef.current !== "revoked"
    && autoRetryIndex < AUTO_RECONNECT_DELAYS_MS.length;

  useEffect(() => {
    if (autoReconnectTimerRef.current !== null) {
      clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
    if (!canAutoReconnect) return;
    const delay = AUTO_RECONNECT_DELAYS_MS[autoRetryIndex]!;
    autoReconnectTimerRef.current = setTimeout(() => {
      autoReconnectTimerRef.current = null;
      setAutoRetryIndex((i) => i + 1);
      setState("connecting");
      setAttempt((prev) => prev + 1);
    }, delay);
    return () => {
      if (autoReconnectTimerRef.current !== null) {
        clearTimeout(autoReconnectTimerRef.current);
        autoReconnectTimerRef.current = null;
      }
    };
  }, [canAutoReconnect, autoRetryIndex]);

  const handleWebViewMessage = useCallback(
    (event: { nativeEvent: { data: string } }) => {
      let msg: DesktopWebViewOutbound | null = null;
      try {
        msg = JSON.parse(event.nativeEvent.data) as DesktopWebViewOutbound;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "ready") {
        webViewReadyRef.current = true;
        setWebViewReady(true);
        if (pendingStartRef.current || streamOpenRef.current) {
          pendingStartRef.current = false;
          webViewRef.current?.injectJavaScript(
            buildInjectCommandScript({
              cmd: "start",
              ...configRef.current,
            }),
          );
          flushFrameBatch();
        }
        return;
      }
      if (msg.t === "w") {
        streamRef.current?.sendBase64(msg.d);
        return;
      }
      if (msg.t === "connect") {
        backpressureRetriedRef.current = false;
        closeReasonRef.current = null;
        setAutoRetryIndex(0);
        setLastError(null);
        setState("connected");
        return;
      }
      if (msg.t === "disconnect") {
        setState("disconnected");
        return;
      }
      if (msg.t === "size") {
        setDesktopSize({ width: msg.width, height: msg.height });
        return;
      }
      if (msg.t === "zoom") {
        if (typeof msg.zoom === "number" && Number.isFinite(msg.zoom)) {
          setZoom(Math.max(DESKTOP_MIN_ZOOM, Math.min(DESKTOP_MAX_ZOOM, msg.zoom)));
        }
        return;
      }
      if (msg.t === "rightClickConsumed") {
        setRightClickArmed(false);
        return;
      }
      if (msg.t === "clipboard") {
        if (configRef.current.viewOnly === false && msg.text) {
          void Clipboard.setStringAsync(msg.text).catch(() => {});
        }
        return;
      }
      if (msg.t === "error") {
        setLastError((prev) => prev ?? msg.message);
      }
    },
    [flushFrameBatch],
  );

  const handleAgentControl = async (method: "desktop.takeControl" | "desktop.handBack") => {
    if (!client) return;
    setHanding(true);
    setHandError(null);
    try {
      const result = await client.call(method, {});
      const parsed = parseDesktopAgentParams(result);
      if (parsed) setAgent(parsed.driving);
    } catch (error) {
      setHandError(errorMessageOf(error) || "Could not update desktop control.");
    } finally {
      setHanding(false);
    }
  };

  const releaseAllModifiers = useCallback(() => {
    setModifiers({ ctrl: false, alt: false, shift: false, super: false });
    injectCommand({ cmd: "releaseModifiers" });
  }, [injectCommand]);

  const toggleModifier = useCallback(
    (key: DesktopModifierKey) => {
      if (!isInteractive) return;
      setModifiers((prev) => {
        const nextDown = !prev[key];
        injectCommand({ cmd: "setModifier", key, down: nextDown });
        return { ...prev, [key]: nextDown };
      });
    },
    [isInteractive, injectCommand],
  );

  const sendSpecialKey = useCallback(
    (key: DesktopSpecialKey) => {
      if (!isInteractive) return;
      injectCommand({ cmd: "sendKey", key });
      if (modifiers.ctrl || modifiers.alt || modifiers.shift || modifiers.super) {
        releaseAllModifiers();
      }
    },
    [isInteractive, injectCommand, modifiers, releaseAllModifiers],
  );

  const sendDraftText = useCallback(() => {
    if (!isInteractive || !textDraft) return;
    injectCommand({ cmd: "sendText", text: textDraft });
    setTextDraft("");
    if (modifiers.ctrl || modifiers.alt || modifiers.shift || modifiers.super) {
      releaseAllModifiers();
    }
  }, [isInteractive, textDraft, injectCommand, modifiers, releaseAllModifiers]);

  const pasteClipboard = useCallback(async () => {
    if (!isInteractive) return;
    try {
      const text = await Clipboard.getStringAsync();
      if (text) {
        injectCommand({ cmd: "pasteText", text });
      }
    } catch {
      /* clipboard unavailable */
    }
  }, [isInteractive, injectCommand]);

  const hasHeldModifier = modifiers.ctrl || modifiers.alt || modifiers.shift || modifiers.super;

  const statusColor = state === "connected"
    ? palette.success
    : failure === "setup" || state === "connecting"
      ? palette.warning
      : palette.danger;

  const statusText = failure === "setup"
    ? "Setting up…"
    : state === "connected"
      ? driving
        ? `${driving.agent} driving`
        : isInteractive
          ? "Live"
          : "Watch-only"
      : state === "connecting"
        ? "Connecting…"
        : "Disconnected";

  const overlayTitle = failure === "image"
    ? "Desktop not available in this image"
    : failure === "setup"
      ? "Setting up the cloud desktop…"
      : failure === "chrome"
        ? "Chrome could not start"
        : failure === "start"
          ? "Could not start the cloud desktop"
          : failure === "access"
            ? "Cloud desktop access unavailable"
            : !available
              ? "Cloud desktop unavailable"
              : state === "disconnected"
                ? "Desktop disconnected"
                : "Connecting to cloud desktop…";

  const overlayDetail = failure === "setup"
    ? "This workspace is installing the desktop environment. It will open automatically when ready."
    : failure === "image"
      ? "Switch to a workspace image with desktop support to view the live desktop."
      : failure === "chrome"
        ? "Chrome failed to start inside the workspace. Reconnect to restart the desktop."
        : failure === "start"
          ? "The desktop session failed to start. Reconnect to try again."
          : failure === "access"
            ? "Ask a workspace manager for access to view or control the cloud desktop."
            : !available
              ? "This workspace runtime does not advertise cloud desktop support."
              : canAutoReconnect
                ? `Reconnecting automatically (${autoRetryIndex + 1}/${AUTO_RECONNECT_DELAYS_MS.length})…`
                : lastError ?? (workspaceName ? `Waiting for ${workspaceName} desktop stream…` : "Waiting for desktop stream…");

  const showOverlay = !available || failure !== null || state !== "connected";
  const showReconnectButton = available && state === "disconnected" && failure !== "image" && failure !== "setup";
  const showBusySpinner = (state === "connecting" && available && !failure) || failure === "setup";

  const bottomPad = (keyboardShown ? 0 : Math.max(insets.bottom, tabBarInset)) + 6;

  return (
    <KeyboardAvoidingView
      testID="cloud-desktop-view"
      style={[styles.root, { backgroundColor: "#0f1117" }]}
      behavior={keyboardAvoidingBehavior()}
    >
      {/* Compact top control bar */}
      <View style={[styles.topBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.topBarScroll}>
          <View testID="cloud-desktop-status" style={[styles.statusPill, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <StatusDot color={statusColor} />
            <Text style={[styles.pillText, { color: palette.ink }]}>{statusText}</Text>
            {state === "connected" && rttMs !== null ? (
              <Text style={[styles.metaText, { color: palette.muted }]}>{rttMs}ms</Text>
            ) : null}
          </View>

          {/* Zoom controls: - / Fit or % / + */}
          <View style={[styles.zoomGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <Pressable
              testID="cloud-desktop-zoom-out"
              accessibilityRole="button"
              accessibilityLabel="Zoom out"
              disabled={zoom <= DESKTOP_MIN_ZOOM + 0.01}
              onPress={() => setZoom((z) => nextZoomStep(z, "out"))}
              style={[styles.zoomBtn, zoom <= DESKTOP_MIN_ZOOM + 0.01 && styles.disabled]}
            >
              <ZoomOut size={14} color={palette.ink} strokeWidth={2} />
            </Pressable>
            <Pressable
              testID="cloud-desktop-zoom-reset"
              accessibilityRole="button"
              accessibilityLabel={`Zoom ${zoomLabel(zoom)}`}
              onPress={() => setZoom(DESKTOP_MIN_ZOOM)}
              style={styles.zoomValueBtn}
            >
              <Text style={[styles.pillText, { color: palette.ink }]}>{zoomLabel(zoom)}</Text>
            </Pressable>
            <Pressable
              testID="cloud-desktop-zoom-in"
              accessibilityRole="button"
              accessibilityLabel="Zoom in"
              disabled={zoom >= DESKTOP_MAX_ZOOM - 0.01}
              onPress={() => setZoom((z) => nextZoomStep(z, "in"))}
              style={[styles.zoomBtn, zoom >= DESKTOP_MAX_ZOOM - 0.01 && styles.disabled]}
            >
              <ZoomIn size={14} color={palette.ink} strokeWidth={2} />
            </Pressable>
          </View>

          {zoom > 1.01 ? (
            <Pressable
              testID="cloud-desktop-pan"
              accessibilityRole="button"
              accessibilityLabel={panMode ? "Disable pan mode" : "Enable pan mode"}
              accessibilityState={{ selected: panMode }}
              onPress={() => setPanMode((v) => !v)}
              style={[
                styles.controlPill,
                { backgroundColor: panMode ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <Hand size={14} color={panMode ? palette.page : palette.ink} strokeWidth={2} />
              <Text style={[styles.pillText, { color: panMode ? palette.page : palette.ink }]}>Pan</Text>
            </Pressable>
          ) : null}

          {/* Quality settings button */}
          <Pressable
            testID="cloud-desktop-quality"
            accessibilityRole="button"
            accessibilityLabel={`Quality ${qualityButtonLabel(qualityMode, effectiveQuality)}`}
            accessibilityState={{ expanded: qualityMenuOpen }}
            onPress={() => setQualityMenuOpen((v) => !v)}
            style={[
              styles.controlPill,
              { backgroundColor: qualityMenuOpen ? palette.ink : palette.raised, borderColor: palette.border },
            ]}
          >
            <SlidersHorizontal size={13} color={qualityMenuOpen ? palette.page : palette.ink} strokeWidth={2} />
            <Text style={[styles.pillText, { color: qualityMenuOpen ? palette.page : palette.ink }]}>
              {qualityButtonLabel(qualityMode, effectiveQuality)}
            </Text>
          </Pressable>

          {/* Watch-only vs interactive toggle for managers/drivers */}
          {effectiveControl && !driving ? (
            <Pressable
              testID="cloud-desktop-interactive"
              accessibilityRole="button"
              accessibilityLabel={interactive ? "Switch to watch-only" : "Enable touch control"}
              accessibilityState={{ selected: interactive }}
              onPress={() => setInteractive((v) => !v)}
              style={[styles.controlPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              {interactive ? (
                <MousePointerClick size={14} color={palette.ink} strokeWidth={2} />
              ) : (
                <Eye size={14} color={palette.muted} strokeWidth={2} />
              )}
              <Text style={[styles.pillText, { color: interactive ? palette.ink : palette.muted }]}>
                {interactive ? "Control" : "Watch"}
              </Text>
            </Pressable>
          ) : null}

          {/* Reconnect */}
          <Pressable
            testID="cloud-desktop-reconnect"
            accessibilityRole="button"
            accessibilityLabel="Reconnect desktop"
            onPress={reconnect}
            style={[styles.controlPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <RefreshCw size={13} color={palette.ink} strokeWidth={2} />
          </Pressable>
        </ScrollView>
      </View>

      {/* Expandable Quality settings bar */}
      {qualityMenuOpen ? (
        <View
          testID="cloud-desktop-quality-menu"
          style={[styles.subBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}
        >
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.subBarScroll}>
            {QUALITY_OPTIONS.map((opt) => {
              const selected = qualityMode === opt.mode;
              return (
                <Pressable
                  key={opt.mode}
                  testID={`cloud-desktop-quality-${opt.mode}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setQualityMode(opt.mode);
                    setQualityMenuOpen(false);
                  }}
                  style={[
                    styles.qualityOption,
                    {
                      backgroundColor: selected ? palette.ink : palette.raised,
                      borderColor: palette.border,
                    },
                  ]}
                >
                  <Text style={[styles.pillText, { color: selected ? palette.page : palette.ink }]}>
                    {opt.label}
                  </Text>
                  <Text style={[styles.qualityHint, { color: selected ? palette.page : palette.muted }]}>
                    {opt.hint}
                  </Text>
                </Pressable>
              );
            })}
            {desktopSize ? (
              <View style={styles.resBadge}>
                <Text style={[styles.metaText, { color: palette.muted }]}>
                  {desktopSize.width}×{desktopSize.height}
                </Text>
              </View>
            ) : null}
          </ScrollView>
        </View>
      ) : null}

      {/* Watch-only banner */}
      {watchOnly ? (
        <View
          testID="cloud-desktop-watch-banner"
          style={[styles.noticeBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}
        >
          <Eye size={14} color={palette.muted} strokeWidth={2} />
          <Text style={[styles.noticeText, { color: palette.muted }]}>
            You need edit access to control the cloud desktop
          </Text>
        </View>
      ) : null}

      {/* Agent driving / handoff banner */}
      {available && agent ? (
        <View
          testID="cloud-desktop-agent-banner"
          style={[styles.agentBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}
        >
          <Sparkles size={14} color={agent.held ? palette.muted : palette.accent} strokeWidth={2} />
          <View style={styles.agentTextCol}>
            <Text numberOfLines={1} style={[styles.agentTitle, { color: palette.ink }]}>
              {agent.held ? `You have control · ${agent.agent} waits` : `${agent.agent} is driving`}
            </Text>
            {!agent.held && agent.action ? (
              <Text numberOfLines={1} style={[styles.agentSub, { color: palette.muted }]}>
                {agent.action} · action {agent.actions}
              </Text>
            ) : null}
            {handError ? (
              <Text style={[styles.agentSub, { color: palette.danger }]}>{handError}</Text>
            ) : null}
          </View>
          {effectiveControl ? (
            <Button
              testID="cloud-desktop-agent-handoff"
              size="small"
              kind={agent.held ? "secondary" : "primary"}
              disabled={handing}
              label={agent.held ? "Hand back" : "Take control"}
              onPress={() => void handleAgentControl(agent.held ? "desktop.handBack" : "desktop.takeControl")}
            />
          ) : null}
        </View>
      ) : null}

      {/* Main VNC WebView surface */}
      <View style={styles.stage}>
        {WebViewComponent && htmlUri && available && !failure ? (
          <WebViewComponent
            ref={webViewRef}
            testID="cloud-desktop-webview"
            source={{ uri: htmlUri }}
            style={styles.webView}
            containerStyle={styles.webView}
            scrollEnabled={false}
            bounces={false}
            showsHorizontalScrollIndicator={false}
            showsVerticalScrollIndicator={false}
            contentInsetAdjustmentBehavior="never"
            automaticallyAdjustContentInsets={false}
            hideKeyboardAccessoryView={true}
            onMessage={handleWebViewMessage}
            onContentProcessDidTerminate={() => {
              webViewReadyRef.current = false;
              setWebViewReady(false);
              webViewRef.current?.reload();
              setAttempt((prev) => prev + 1);
            }}
            onRenderProcessGone={() => {
              webViewReadyRef.current = false;
              setWebViewReady(false);
              webViewRef.current?.reload();
              setAttempt((prev) => prev + 1);
            }}
          />
        ) : null}

        {showOverlay ? (
          <View
            testID="cloud-desktop-overlay"
            style={[styles.overlay, { backgroundColor: "rgba(15, 17, 23, 0.9)" }]}
          >
            {showBusySpinner ? (
              <ActivityIndicator size="small" color="#f5f5f7" />
            ) : failure === "access" ? (
              <Lock size={28} color="#a1a1aa" strokeWidth={1.7} />
            ) : (
              <Monitor size={28} color="#a1a1aa" strokeWidth={1.7} />
            )}
            <Text style={[styles.overlayTitle, { color: "#f5f5f7" }]}>{overlayTitle}</Text>
            <Text style={[styles.overlayDetail, { color: "#a1a1aa" }]}>{overlayDetail}</Text>
            {showReconnectButton ? (
              <View style={styles.overlayAction}>
                <Button testID="cloud-desktop-overlay-reconnect" label="Reconnect" size="small" onPress={reconnect} />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Bottom mobile hotkeys & keyboard tray */}
      {available && isInteractive ? (
        <View
          testID="cloud-desktop-hotkeys"
          style={[
            styles.hotkeyDock,
            { backgroundColor: palette.card, borderTopColor: palette.border, paddingBottom: bottomPad },
          ]}
        >
          {/* Expanded typing & advanced hotkeys drawer */}
          {drawerOpen ? (
            <View testID="cloud-desktop-keyboard-drawer" style={[styles.drawer, { borderBottomColor: palette.border }]}>
              <View style={styles.inputRow}>
                <TextInput
                  testID="cloud-desktop-text-input"
                  value={textDraft}
                  onChangeText={setTextDraft}
                  onSubmitEditing={sendDraftText}
                  placeholder="Type text to send to desktop…"
                  placeholderTextColor={palette.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="send"
                  style={[
                    styles.textInput,
                    { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                  ]}
                />
                <Pressable
                  testID="cloud-desktop-send-text"
                  accessibilityRole="button"
                  accessibilityLabel="Send text"
                  disabled={!textDraft}
                  onPress={sendDraftText}
                  style={[
                    styles.sendBtn,
                    { backgroundColor: textDraft ? palette.ink : palette.raised },
                  ]}
                >
                  <Send size={15} color={textDraft ? palette.page : palette.muted} strokeWidth={2} />
                </Pressable>
              </View>

              {/* Common desktop chords */}
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" contentContainerStyle={styles.keyRow}>
                {CHORD_KEYS.map((item) => (
                  <Pressable
                    key={item.key}
                    testID={`cloud-desktop-key-${item.key}`}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    onPress={() => sendSpecialKey(item.key)}
                    style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
                  >
                    <Text style={[styles.keyText, { color: palette.ink }]}>{item.label}</Text>
                  </Pressable>
                ))}
              </ScrollView>

              {/* Arrow & navigation keys + F1-F12 toggle */}
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" contentContainerStyle={styles.keyRow}>
                {NAV_KEYS.map((item) => (
                  <Pressable
                    key={item.key}
                    testID={`cloud-desktop-key-${item.key}`}
                    accessibilityRole="button"
                    accessibilityLabel={item.a11y}
                    onPress={() => sendSpecialKey(item.key)}
                    style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
                  >
                    <Text style={[styles.keyText, { color: palette.ink }]}>{item.label}</Text>
                  </Pressable>
                ))}
                <Pressable
                  testID="cloud-desktop-fn-toggle"
                  accessibilityRole="button"
                  accessibilityLabel="Toggle function keys"
                  accessibilityState={{ selected: fnKeysOpen }}
                  onPress={() => setFnKeysOpen((v) => !v)}
                  style={[
                    styles.keyPill,
                    { backgroundColor: fnKeysOpen ? palette.ink : palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Text style={[styles.keyText, { color: fnKeysOpen ? palette.page : palette.ink }]}>F1–F12</Text>
                </Pressable>
              </ScrollView>

              {fnKeysOpen ? (
                <ScrollView
                  testID="cloud-desktop-fn-row"
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="always"
                  contentContainerStyle={styles.keyRow}
                >
                  {FUNCTION_KEYS.map((item) => (
                    <Pressable
                      key={item.key}
                      testID={`cloud-desktop-key-${item.key}`}
                      accessibilityRole="button"
                      accessibilityLabel={item.label}
                      onPress={() => sendSpecialKey(item.key)}
                      style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
                    >
                      <Text style={[styles.keyText, { color: palette.ink }]}>{item.label}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              ) : null}
            </View>
          ) : null}

          {/* Primary always-accessible 1-row quick hotkeys strip */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" contentContainerStyle={styles.quickRow}>
            <Pressable
              testID="cloud-desktop-drawer-toggle"
              accessibilityRole="button"
              accessibilityLabel={drawerOpen ? "Hide keyboard and hotkeys" : "Show keyboard and hotkeys"}
              accessibilityState={{ expanded: drawerOpen }}
              onPress={() => setDrawerOpen((v) => !v)}
              style={[
                styles.keyPill,
                styles.iconKeyPill,
                { backgroundColor: drawerOpen ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <KeyboardIcon size={14} color={drawerOpen ? palette.page : palette.ink} strokeWidth={2} />
              {drawerOpen ? (
                <ChevronDown size={12} color={palette.page} strokeWidth={2} />
              ) : (
                <ChevronUp size={12} color={palette.ink} strokeWidth={2} />
              )}
            </Pressable>

            <Pressable
              testID="cloud-desktop-key-escape"
              accessibilityRole="button"
              accessibilityLabel="Escape"
              onPress={() => sendSpecialKey("escape")}
              style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.keyText, { color: palette.ink }]}>Esc</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-key-super"
              accessibilityRole="button"
              accessibilityLabel="Windows or Command key"
              onPress={() => sendSpecialKey("super")}
              style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.keyText, { color: palette.ink }]}>⌘/Win</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-mod-ctrl"
              accessibilityRole="button"
              accessibilityLabel="Control modifier"
              accessibilityState={{ selected: modifiers.ctrl }}
              onPress={() => toggleModifier("ctrl")}
              style={[
                styles.keyPill,
                { backgroundColor: modifiers.ctrl ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.keyText, { color: modifiers.ctrl ? palette.page : palette.ink }]}>Ctrl</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-mod-alt"
              accessibilityRole="button"
              accessibilityLabel="Alt modifier"
              accessibilityState={{ selected: modifiers.alt }}
              onPress={() => toggleModifier("alt")}
              style={[
                styles.keyPill,
                { backgroundColor: modifiers.alt ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.keyText, { color: modifiers.alt ? palette.page : palette.ink }]}>Alt</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-mod-shift"
              accessibilityRole="button"
              accessibilityLabel="Shift modifier"
              accessibilityState={{ selected: modifiers.shift }}
              onPress={() => toggleModifier("shift")}
              style={[
                styles.keyPill,
                { backgroundColor: modifiers.shift ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.keyText, { color: modifiers.shift ? palette.page : palette.ink }]}>Shift</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-mod-super"
              accessibilityRole="button"
              accessibilityLabel="Hold Command or Windows modifier"
              accessibilityState={{ selected: modifiers.super }}
              onPress={() => toggleModifier("super")}
              style={[
                styles.keyPill,
                { backgroundColor: modifiers.super ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.keyText, { color: modifiers.super ? palette.page : palette.ink }]}>Hold ⌘</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-key-tab"
              accessibilityRole="button"
              accessibilityLabel="Tab"
              onPress={() => sendSpecialKey("tab")}
              style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.keyText, { color: palette.ink }]}>Tab</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-key-enter"
              accessibilityRole="button"
              accessibilityLabel="Enter"
              onPress={() => sendSpecialKey("enter")}
              style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.keyText, { color: palette.ink }]}>↵</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-key-backspace"
              accessibilityRole="button"
              accessibilityLabel="Backspace"
              onPress={() => sendSpecialKey("backspace")}
              style={[styles.keyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.keyText, { color: palette.ink }]}>⌫</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-right-click"
              accessibilityRole="button"
              accessibilityLabel="Right click on next tap"
              accessibilityState={{ selected: rightClickArmed }}
              onPress={() => setRightClickArmed((v) => !v)}
              style={[
                styles.keyPill,
                { backgroundColor: rightClickArmed ? palette.ink : palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.keyText, { color: rightClickArmed ? palette.page : palette.ink }]}>R-Click</Text>
            </Pressable>

            <Pressable
              testID="cloud-desktop-paste"
              accessibilityRole="button"
              accessibilityLabel="Paste clipboard"
              onPress={() => void pasteClipboard()}
              style={[styles.keyPill, styles.iconKeyPill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <ClipboardPaste size={13} color={palette.ink} strokeWidth={2} />
              <Text style={[styles.keyText, { color: palette.ink }]}>Paste</Text>
            </Pressable>

            {hasHeldModifier ? (
              <Pressable
                testID="cloud-desktop-release-mods"
                accessibilityRole="button"
                accessibilityLabel="Release modifiers"
                onPress={releaseAllModifiers}
                style={[styles.keyPill, { backgroundColor: `${palette.warning}22`, borderColor: palette.warning }]}
              >
                <Text style={[styles.keyText, { color: palette.warning }]}>Release</Text>
              </Pressable>
            ) : null}
          </ScrollView>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  topBar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
  },
  topBarScroll: {
    paddingHorizontal: 10,
    gap: 6,
    alignItems: "center",
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  zoomGroup: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  zoomBtn: {
    minHeight: 34,
    paddingHorizontal: 9,
    paddingVertical: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomValueBtn: {
    minHeight: 34,
    paddingHorizontal: 7,
    paddingVertical: 6,
    minWidth: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  controlPill: {
    minHeight: 34,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  metaText: {
    fontSize: 11,
    fontWeight: "500",
  },
  disabled: {
    opacity: 0.35,
  },
  subBar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
  },
  subBarScroll: {
    paddingHorizontal: 10,
    gap: 6,
    alignItems: "center",
  },
  qualityOption: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  qualityHint: {
    fontSize: 11,
    opacity: 0.78,
  },
  resBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  noticeBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  noticeText: {
    fontSize: 12,
    flex: 1,
  },
  agentBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  agentTextCol: {
    flex: 1,
    minWidth: 0,
  },
  agentTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  agentSub: {
    fontSize: 11,
  },
  stage: {
    flex: 1,
    minHeight: 0,
    position: "relative",
    backgroundColor: "#0f1117",
  },
  webView: {
    flex: 1,
    backgroundColor: "#0f1117",
  },
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
    gap: 8,
  },
  overlayTitle: {
    fontSize: 15,
    fontWeight: "600",
    textAlign: "center",
    marginTop: 4,
  },
  overlayDetail: {
    fontSize: 13,
    textAlign: "center",
    lineHeight: 18,
    maxWidth: 320,
  },
  overlayAction: {
    marginTop: 8,
  },
  hotkeyDock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
  },
  drawer: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingBottom: 6,
    marginBottom: 6,
    gap: 6,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
  },
  textInput: {
    flex: 1,
    minHeight: 38,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  sendBtn: {
    width: 38,
    height: 38,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  keyRow: {
    paddingHorizontal: 10,
    gap: 5,
    alignItems: "center",
  },
  quickRow: {
    paddingHorizontal: 10,
    gap: 5,
    alignItems: "center",
  },
  keyPill: {
    minHeight: 36,
    paddingHorizontal: 11,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  iconKeyPill: {
    flexDirection: "row",
    gap: 4,
  },
  keyText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
