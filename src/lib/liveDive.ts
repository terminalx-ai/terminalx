import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { HudStatusPayload } from "@/components/computer/DiveBarHud";

export const LIVE_DIVE_STATUS_EVENT = "live_dive_status";

export type LiveDiveProvider = "geminiLive" | "openaiRealtime" | "localOllama";
export type LiveDiveMode = "dryRun" | "guide" | "background" | "drive";
export type LiveDiveScope = "activeWindow" | "fullDisplay";
export type LiveDiveState =
  | "idle"
  | "listening"
  | "watching"
  | "driving"
  | "paused_takeover"
  | "awaiting_confirm"
  | "error";

export interface LiveDiveSettings {
  provider: LiveDiveProvider;
  model: string;
  endpointUrl?: string | null;
  defaultMode: LiveDiveMode;
  defaultScope: LiveDiveScope;
  autoShowHudOnAgentUse: boolean;
  panicShortcut: string;
  hasApiKey: boolean;
}

export interface LiveDiveSettingsPatch {
  provider?: LiveDiveProvider;
  model?: string;
  endpointUrl?: string | null;
  defaultMode?: LiveDiveMode;
  defaultScope?: LiveDiveScope;
  autoShowHudOnAgentUse?: boolean;
  panicShortcut?: string;
  apiKey?: string;
}

export interface LiveDiveStartOptions {
  provider?: LiveDiveProvider;
  model?: string;
  mode?: LiveDiveMode;
  scope?: LiveDiveScope;
  initialPrompt?: string;
  openHud?: boolean;
}

export interface LiveDiveStatus {
  running: boolean;
  state: LiveDiveState;
  provider: LiveDiveProvider;
  mode: LiveDiveMode;
  scope: LiveDiveScope;
  micActive: boolean;
  activeApp?: string | null;
  lastTranscript?: string | null;
  lastError?: string | null;
  frameCount: number;
  hudVisible: boolean;
}

export interface KillswitchStatus {
  aborted: boolean;
  paused: boolean;
  halted: boolean;
  epoch: number;
  lastTrigger?: unknown;
}

export const DEFAULT_LOCAL_OLLAMA_URL = "http://127.0.0.1:11434/api/chat";

export const DEFAULT_LIVE_DIVE_MODELS: Readonly<Record<LiveDiveProvider, string>> = {
  geminiLive: "models/gemini-2.5-flash-native-audio-preview",
  openaiRealtime: "gpt-4o-realtime-preview",
  localOllama: "qwen2.5vl:7b",
};

export const DEFAULT_LIVE_DIVE_SETTINGS: Readonly<LiveDiveSettings> = {
  provider: "geminiLive",
  model: DEFAULT_LIVE_DIVE_MODELS.geminiLive,
  endpointUrl: null,
  defaultMode: "guide",
  defaultScope: "activeWindow",
  autoShowHudOnAgentUse: true,
  panicShortcut: "mod+shift+escape",
  hasApiKey: false,
};

export const DEFAULT_LIVE_DIVE_STATUS: Readonly<LiveDiveStatus> = {
  running: false,
  state: "idle",
  provider: "geminiLive",
  mode: "guide",
  scope: "activeWindow",
  micActive: false,
  activeApp: null,
  lastTranscript: null,
  lastError: null,
  frameCount: 0,
  hudVisible: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeSettings(raw: unknown): LiveDiveSettings | null {
  if (!isRecord(raw) || typeof raw.provider !== "string") return null;
  return {
    provider: raw.provider as LiveDiveProvider,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_LIVE_DIVE_MODELS[raw.provider as LiveDiveProvider] ?? DEFAULT_LIVE_DIVE_SETTINGS.model,
    endpointUrl: typeof raw.endpointUrl === "string" ? raw.endpointUrl : null,
    defaultMode: (typeof raw.defaultMode === "string" ? raw.defaultMode : DEFAULT_LIVE_DIVE_SETTINGS.defaultMode) as LiveDiveMode,
    defaultScope: (typeof raw.defaultScope === "string" ? raw.defaultScope : DEFAULT_LIVE_DIVE_SETTINGS.defaultScope) as LiveDiveScope,
    autoShowHudOnAgentUse: typeof raw.autoShowHudOnAgentUse === "boolean" ? raw.autoShowHudOnAgentUse : true,
    panicShortcut: typeof raw.panicShortcut === "string" && raw.panicShortcut ? raw.panicShortcut : DEFAULT_LIVE_DIVE_SETTINGS.panicShortcut,
    hasApiKey: Boolean(raw.hasApiKey),
  };
}

function normalizeStatus(raw: unknown): LiveDiveStatus | null {
  if (!isRecord(raw) || typeof raw.state !== "string") return null;
  return {
    running: Boolean(raw.running),
    state: raw.state as LiveDiveState,
    provider: (typeof raw.provider === "string" ? raw.provider : DEFAULT_LIVE_DIVE_STATUS.provider) as LiveDiveProvider,
    mode: (typeof raw.mode === "string" ? raw.mode : DEFAULT_LIVE_DIVE_STATUS.mode) as LiveDiveMode,
    scope: (typeof raw.scope === "string" ? raw.scope : DEFAULT_LIVE_DIVE_STATUS.scope) as LiveDiveScope,
    micActive: Boolean(raw.micActive),
    activeApp: typeof raw.activeApp === "string" ? raw.activeApp : null,
    lastTranscript: typeof raw.lastTranscript === "string" ? raw.lastTranscript : null,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    frameCount: typeof raw.frameCount === "number" && Number.isFinite(raw.frameCount) ? raw.frameCount : 0,
    hudVisible: Boolean(raw.hudVisible),
  };
}

function isTauriUnavailableError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return (
    message.includes("__TAURI_INTERNALS__") ||
    message.includes("reading 'invoke'") ||
    message.includes("reading \"invoke\"") ||
    message.includes("transformCallback") ||
    message.includes("is not a function")
  );
}

function formatError(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  return String(cause);
}

interface LiveDiveStoreSnapshot {
  status: LiveDiveStatus;
  settings: LiveDiveSettings;
  hasLoadedStatus: boolean;
  hasLoadedSettings: boolean;
}

let storeSnapshot: LiveDiveStoreSnapshot = {
  status: { ...DEFAULT_LIVE_DIVE_STATUS },
  settings: { ...DEFAULT_LIVE_DIVE_SETTINGS },
  hasLoadedStatus: false,
  hasLoadedSettings: false,
};

const listeners = new Set<() => void>();
let activeSubscribers = 0;
let unlistenEvent: (() => void) | null = null;
let listenPending = false;

function emitStore() {
  for (const listener of listeners) listener();
}

function setStoreSnapshot(patch: Partial<LiveDiveStoreSnapshot>) {
  storeSnapshot = { ...storeSnapshot, ...patch };
  emitStore();
}

function startEventSubscription() {
  if (unlistenEvent || listenPending) return;
  listenPending = true;
  try {
    const maybePromise = listen<LiveDiveStatus>(LIVE_DIVE_STATUS_EVENT, (event) => {
      const normalized = normalizeStatus(event.payload);
      if (normalized) {
        setStoreSnapshot({ status: normalized, hasLoadedStatus: true });
      }
    });
    if (maybePromise && typeof maybePromise.then === "function") {
      void maybePromise.then(
        (unlisten) => {
          listenPending = false;
          if (activeSubscribers > 0) {
            unlistenEvent = unlisten;
          } else {
            try {
              unlisten();
            } catch {
              // Ignore teardown errors outside Tauri.
            }
          }
        },
        () => {
          listenPending = false;
        },
      );
    } else {
      listenPending = false;
    }
  } catch {
    listenPending = false;
  }
}

function stopEventSubscription() {
  const fn = unlistenEvent;
  unlistenEvent = null;
  if (fn) {
    try {
      fn();
    } catch {
      // Ignore teardown errors outside Tauri.
    }
  }
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  activeSubscribers += 1;
  startEventSubscription();
  return () => {
    listeners.delete(listener);
    activeSubscribers = Math.max(0, activeSubscribers - 1);
    if (activeSubscribers === 0) {
      stopEventSubscription();
    }
  };
}

function getStoreSnapshot(): LiveDiveStoreSnapshot {
  return storeSnapshot;
}

/** Reset the shared Live Dive store (used by unit tests). */
export function resetLiveDiveStoreForTests(): void {
  stopEventSubscription();
  listenPending = false;
  storeSnapshot = {
    status: { ...DEFAULT_LIVE_DIVE_STATUS },
    settings: { ...DEFAULT_LIVE_DIVE_SETTINGS },
    hasLoadedStatus: false,
    hasLoadedSettings: false,
  };
  emitStore();
}

export async function liveDiveGetSettings(): Promise<LiveDiveSettings> {
  try {
    const raw = await invoke<LiveDiveSettings>("live_dive_settings");
    const parsed = normalizeSettings(raw);
    if (parsed) {
      setStoreSnapshot({ settings: parsed, hasLoadedSettings: true });
      return parsed;
    }
    return storeSnapshot.settings;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) return storeSnapshot.settings;
    throw cause;
  }
}

export async function liveDiveUpdateSettings(patch: LiveDiveSettingsPatch): Promise<LiveDiveSettings> {
  try {
    const raw = await invoke<LiveDiveSettings>("live_dive_update_settings", { patch });
    const parsed = normalizeSettings(raw);
    const next: LiveDiveSettings = parsed ?? {
      ...storeSnapshot.settings,
      ...patch,
      hasApiKey: patch.apiKey !== undefined ? patch.apiKey.trim().length > 0 : storeSnapshot.settings.hasApiKey,
    };
    setStoreSnapshot({ settings: next, hasLoadedSettings: true });
    return next;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      const next: LiveDiveSettings = {
        ...storeSnapshot.settings,
        ...patch,
        hasApiKey: patch.apiKey !== undefined ? patch.apiKey.trim().length > 0 : storeSnapshot.settings.hasApiKey,
      };
      setStoreSnapshot({ settings: next, hasLoadedSettings: true });
      return next;
    }
    throw cause;
  }
}

export async function liveDiveGetStatus(): Promise<LiveDiveStatus> {
  try {
    const raw = await invoke<LiveDiveStatus>("live_dive_status");
    const parsed = normalizeStatus(raw);
    if (parsed) {
      setStoreSnapshot({ status: parsed, hasLoadedStatus: true });
      return parsed;
    }
    return storeSnapshot.status;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) return storeSnapshot.status;
    throw cause;
  }
}

export async function liveDiveStart(options: LiveDiveStartOptions = {}): Promise<LiveDiveStatus> {
  try {
    const raw = await invoke<LiveDiveStatus>("live_dive_start", { options });
    const parsed = normalizeStatus(raw);
    const next: LiveDiveStatus = parsed ?? {
      ...storeSnapshot.status,
      running: true,
      state: "watching",
      provider: options.provider ?? storeSnapshot.settings.provider,
      mode: options.mode ?? storeSnapshot.settings.defaultMode,
      scope: options.scope ?? storeSnapshot.settings.defaultScope,
      hudVisible: options.openHud !== false,
      lastError: null,
    };
    setStoreSnapshot({ status: next, hasLoadedStatus: true });
    return next;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      const next: LiveDiveStatus = {
        ...storeSnapshot.status,
        running: true,
        state: "watching",
        provider: options.provider ?? storeSnapshot.settings.provider,
        mode: options.mode ?? storeSnapshot.settings.defaultMode,
        scope: options.scope ?? storeSnapshot.settings.defaultScope,
        hudVisible: options.openHud !== false,
        lastError: null,
      };
      setStoreSnapshot({ status: next, hasLoadedStatus: true });
      return next;
    }
    throw cause;
  }
}

export async function liveDiveStop(reason?: string): Promise<LiveDiveStatus> {
  try {
    const raw = await invoke<LiveDiveStatus>("live_dive_stop", { reason });
    const parsed = normalizeStatus(raw);
    const next: LiveDiveStatus = parsed ?? {
      ...storeSnapshot.status,
      running: false,
      state: "idle",
      micActive: false,
      hudVisible: false,
    };
    setStoreSnapshot({ status: next, hasLoadedStatus: true });
    return next;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      const next: LiveDiveStatus = {
        ...storeSnapshot.status,
        running: false,
        state: "idle",
        micActive: false,
        hudVisible: false,
      };
      setStoreSnapshot({ status: next, hasLoadedStatus: true });
      return next;
    }
    throw cause;
  }
}

export async function liveDiveSendText(text: string): Promise<LiveDiveStatus> {
  try {
    const raw = await invoke<LiveDiveStatus>("live_dive_send_text", { text });
    const parsed = normalizeStatus(raw);
    const next: LiveDiveStatus = parsed ?? {
      ...storeSnapshot.status,
      lastTranscript: text,
      lastError: null,
    };
    setStoreSnapshot({ status: next, hasLoadedStatus: true });
    return next;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      const next: LiveDiveStatus = {
        ...storeSnapshot.status,
        lastTranscript: text,
        lastError: null,
      };
      setStoreSnapshot({ status: next, hasLoadedStatus: true });
      return next;
    }
    throw cause;
  }
}

export async function liveDiveSetMic(active: boolean): Promise<LiveDiveStatus> {
  try {
    const raw = await invoke<LiveDiveStatus>("live_dive_set_mic", { active });
    const parsed = normalizeStatus(raw);
    const next: LiveDiveStatus = parsed ?? {
      ...storeSnapshot.status,
      micActive: active,
      state: active ? "listening" : storeSnapshot.status.running ? "watching" : "idle",
    };
    setStoreSnapshot({ status: next, hasLoadedStatus: true });
    return next;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      const next: LiveDiveStatus = {
        ...storeSnapshot.status,
        micActive: active,
        state: active ? "listening" : storeSnapshot.status.running ? "watching" : "idle",
      };
      setStoreSnapshot({ status: next, hasLoadedStatus: true });
      return next;
    }
    throw cause;
  }
}

export async function showComputerHud(): Promise<HudStatusPayload | null> {
  try {
    const res = await invoke<HudStatusPayload>("computer_hud_show");
    setStoreSnapshot({ status: { ...storeSnapshot.status, hudVisible: true } });
    return res ?? null;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      setStoreSnapshot({ status: { ...storeSnapshot.status, hudVisible: true } });
      return null;
    }
    throw cause;
  }
}

export async function hideComputerHud(): Promise<void> {
  try {
    await invoke<void>("computer_hud_hide");
    setStoreSnapshot({ status: { ...storeSnapshot.status, hudVisible: false } });
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      setStoreSnapshot({ status: { ...storeSnapshot.status, hudVisible: false } });
      return;
    }
    throw cause;
  }
}

export async function showComputerOverlay(): Promise<void> {
  try {
    await invoke<void>("computer_overlay_show");
  } catch (cause) {
    if (isTauriUnavailableError(cause)) return;
    throw cause;
  }
}

export async function hideComputerOverlay(): Promise<void> {
  try {
    await invoke<void>("computer_overlay_hide");
  } catch (cause) {
    if (isTauriUnavailableError(cause)) return;
    throw cause;
  }
}

export async function abortComputerKillswitch(reason?: string): Promise<KillswitchStatus | null> {
  try {
    const res = await invoke<KillswitchStatus>("computer_killswitch_abort", { reason });
    return res ?? null;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      return { aborted: true, paused: false, halted: true, epoch: 1 };
    }
    throw cause;
  }
}

export async function resetComputerKillswitch(): Promise<KillswitchStatus | null> {
  try {
    const res = await invoke<KillswitchStatus>("computer_killswitch_reset");
    return res ?? null;
  } catch (cause) {
    if (isTauriUnavailableError(cause)) {
      return { aborted: false, paused: false, halted: false, epoch: 1 };
    }
    throw cause;
  }
}

/** Open the capture-excluded Dive Bar HUD and Desktop Overlay without starting a standalone realtime driver. */
export async function openLiveDiveHudOnly(): Promise<void> {
  await Promise.all([showComputerHud(), showComputerOverlay()]);
}

/** Immediately abort computer use via killswitch, stop any active Live Dive session, and clear the overlay. */
export async function emergencyStopComputerUse(reason = "Emergency stop"): Promise<void> {
  const results = await Promise.allSettled([
    abortComputerKillswitch(reason),
    liveDiveStop(reason),
    hideComputerOverlay(),
  ]);
  const firstRejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (firstRejected && !isTauriUnavailableError(firstRejected.reason)) {
    throw firstRejected.reason;
  }
}

export interface UseLiveDiveResult {
  status: LiveDiveStatus;
  settings: LiveDiveSettings;
  loading: boolean;
  error: string | null;
  start: (options?: LiveDiveStartOptions) => Promise<LiveDiveStatus | null>;
  stop: (reason?: string) => Promise<LiveDiveStatus | null>;
  sendText: (text: string) => Promise<LiveDiveStatus | null>;
  setMic: (active: boolean) => Promise<LiveDiveStatus | null>;
  updateSettings: (patch: LiveDiveSettingsPatch) => Promise<LiveDiveSettings | null>;
  openHudOnly: () => Promise<void>;
  emergencyStop: (reason?: string) => Promise<void>;
}

/** Lightweight status-only hook for chrome surfaces like the sidebar badge. */
export function useLiveDiveStatus(): LiveDiveStatus {
  const snapshot = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot);

  useEffect(() => {
    let active = true;
    void liveDiveGetStatus()
      .catch(() => {
        // Silently ignore in non-Tauri or unmocked test environments.
      })
      .finally(() => {
        if (!active) return;
      });
    return () => {
      active = false;
    };
  }, []);

  return snapshot.status;
}

/** Full Live Dive hook subscribing to `"live_dive_status"` and exposing lifecycle + settings actions. */
export function useLiveDive(): UseLiveDiveResult {
  const snapshot = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.allSettled([liveDiveGetStatus(), liveDiveGetSettings()]).then(() => {
      if (!active) return;
    });
    return () => {
      active = false;
    };
  }, []);

  const run = useCallback(async <T,>(action: () => Promise<T>): Promise<T | null> => {
    setLoading(true);
    setError(null);
    try {
      return await action();
    } catch (cause) {
      setError(formatError(cause));
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const start = useCallback(
    (options?: LiveDiveStartOptions) => run(() => liveDiveStart(options)),
    [run],
  );

  const stop = useCallback(
    (reason?: string) => run(() => liveDiveStop(reason)),
    [run],
  );

  const sendText = useCallback(
    (text: string) => run(() => liveDiveSendText(text)),
    [run],
  );

  const setMic = useCallback(
    (active: boolean) => run(() => liveDiveSetMic(active)),
    [run],
  );

  const updateSettings = useCallback(
    (patch: LiveDiveSettingsPatch) => run(() => liveDiveUpdateSettings(patch)),
    [run],
  );

  const openHudOnly = useCallback(async () => {
    await run(() => openLiveDiveHudOnly());
  }, [run]);

  const emergencyStop = useCallback(async (reason?: string) => {
    await run(() => emergencyStopComputerUse(reason));
  }, [run]);

  return {
    status: snapshot.status,
    settings: snapshot.settings,
    loading,
    error,
    start,
    stop,
    sendText,
    setMic,
    updateSettings,
    openHudOnly,
    emergencyStop,
  };
}
