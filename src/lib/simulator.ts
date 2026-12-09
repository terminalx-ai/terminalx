import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { showPanelTab } from "@/lib/panelTab";

export type SimulatorPlatform = "ios" | "android";

export interface SimulatorDevice {
  id: string;
  platform: SimulatorPlatform;
  name: string;
  osVersion: string;
  state: "booted" | "shutdown" | string;
  booted: boolean;
  physical: boolean;
  avdName?: string;
  adbSerial?: string;
  deviceType?: string;
}

export interface SimulatorPlatformStatus {
  platform: SimulatorPlatform;
  available: boolean;
  reason?: string;
  toolPath?: string;
  inputDriver: string;
}

export interface SimulatorRuntimeStatus {
  ios: SimulatorPlatformStatus;
  android: SimulatorPlatformStatus;
  activeStreams: string[];
}

export interface SimulatorFrame {
  deviceKey: string;
  platform: SimulatorPlatform;
  deviceId: string;
  mime: string;
  data: string;
  width: number;
  height: number;
}

export interface SimulatorStreamState {
  state: "connecting" | "live" | "stopped" | "error";
  idle: boolean;
  message?: string;
  width?: number;
  height?: number;
}

export interface FloatingSimulatorTarget {
  platform: SimulatorPlatform;
  deviceId: string;
  name: string;
}

export interface FloatingSimulatorState {
  open: boolean;
  width: number;
  primary: FloatingSimulatorTarget | null;
  secondary: FloatingSimulatorTarget | null;
}

export interface SimulatorStoreState {
  devices: SimulatorDevice[];
  status: SimulatorRuntimeStatus | null;
  loading: boolean;
  error: string | null;
  streams: Record<string, SimulatorStreamState>;
  floating: FloatingSimulatorState;
  panelTarget: FloatingSimulatorTarget | null;
}

export type SimulatorInput =
  | { kind: "tap"; x: number; y: number }
  | { kind: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { kind: "type"; text: string }
  | { kind: "button"; button: string }
  | { kind: "rotate"; orientation?: string };

export type SimulatorAction =
  | { kind: "openUrl"; url: string }
  | { kind: "installApp"; path: string }
  | { kind: "launchApp"; appId: string }
  | { kind: "terminateApp"; appId: string }
  | { kind: "appearance"; mode: "dark" | "light" }
  | { kind: "logs"; lines?: number };

export function simulatorDeviceKey(platform: SimulatorPlatform, deviceId: string): string {
  return `${platform}:${deviceId}`;
}

const WIDTH_STORAGE_KEY = "terminalx.simulator.floatingWidth";
export const SIMULATOR_MIN_WIDTH = 190;
export const SIMULATOR_MAX_WIDTH = 440;
export const SIMULATOR_DEFAULT_WIDTH = 276;

function readSavedWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_STORAGE_KEY);
    if (!raw) return SIMULATOR_DEFAULT_WIDTH;
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.max(SIMULATOR_MIN_WIDTH, Math.min(SIMULATOR_MAX_WIDTH, Math.round(n)));
  } catch {
    // ignore storage failures
  }
  return SIMULATOR_DEFAULT_WIDTH;
}

let state: SimulatorStoreState = {
  devices: [],
  status: null,
  loading: false,
  error: null,
  streams: {},
  floating: {
    open: false,
    width: readSavedWidth(),
    primary: null,
    secondary: null,
  },
  panelTarget: null,
};

const listeners = new Set<() => void>();
const frameSubscribers = new Map<string, Set<(frame: SimulatorFrame) => void>>();
const latestFrames = new Map<string, SimulatorFrame>();
const streamRefs = new Map<string, { platform: SimulatorPlatform; deviceId: string; count: number }>();

function emitChange() {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<SimulatorStoreState>) {
  state = { ...state, ...patch };
  emitChange();
}

let eventsAttached = false;
let visibilityAttached = false;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);
}

export function initSimulatorEvents() {
  if (eventsAttached || !isTauriRuntime()) return;
  eventsAttached = true;

  void listen<SimulatorFrame>("simulator_frame", (event) => {
    const frame = event.payload;
    latestFrames.set(frame.deviceKey, frame);
    const subs = frameSubscribers.get(frame.deviceKey);
    if (subs) {
      for (const cb of subs) cb(frame);
    }
    const prev = state.streams[frame.deviceKey];
    if (!prev || prev.width !== frame.width || prev.height !== frame.height || prev.state !== "live") {
      setState({
        streams: {
          ...state.streams,
          [frame.deviceKey]: {
            state: "live",
            idle: false,
            width: frame.width,
            height: frame.height,
          },
        },
      });
    }
  });

  void listen<{
    deviceKey: string;
    platform: SimulatorPlatform;
    deviceId: string;
    state: "connecting" | "live" | "stopped" | "error";
    idle: boolean;
    message?: string;
  }>("simulator_state", (event) => {
    const p = event.payload;
    const prev = state.streams[p.deviceKey];
    setState({
      streams: {
        ...state.streams,
        [p.deviceKey]: {
          state: p.state,
          idle: p.idle,
          message: p.message,
          width: prev?.width,
          height: prev?.height,
        },
      },
    });
  });

  void listen<{
    action: string;
    platform: SimulatorPlatform;
    deviceId: string;
    name?: string;
    slot?: string;
    presentation?: string;
  }>("simulator_ui", (event) => {
    const p = event.payload;
    const target: FloatingSimulatorTarget = {
      platform: p.platform,
      deviceId: p.deviceId,
      name: p.name ?? p.deviceId,
    };
    if (p.action === "open" || p.action === "float" || p.action === "dock") {
      const pres = (p.presentation ?? "").toLowerCase();
      const isDocked = p.action === "dock" || pres === "panel" || pres === "docked" || pres === "dock";
      if (isDocked) {
        setState({
          panelTarget: target,
          floating: removeTargetFromFloating(state.floating, p.platform, p.deviceId),
        });
        showPanelTab("simulator");
      } else {
        openFloatingSimulator(target, p.slot === "secondary" ? "secondary" : "primary");
      }
      void refreshSimulators();
    } else if (p.action === "close") {
      setState({
        floating: removeTargetFromFloating(state.floating, p.platform, p.deviceId),
      });
      void refreshSimulators();
    }
  });

  if (!visibilityAttached && typeof document !== "undefined") {
    visibilityAttached = true;
    document.addEventListener("visibilitychange", () => {
      const hidden = document.visibilityState === "hidden";
      for (const entry of streamRefs.values()) {
        if (entry.count > 0) {
          void invoke("simulator_stream", {
            platform: entry.platform,
            deviceId: entry.deviceId,
            live: !hidden,
          }).catch(() => {});
        }
      }
    });
  }
}

function removeTargetFromFloating(
  floating: FloatingSimulatorState,
  platform: SimulatorPlatform,
  deviceId: string,
): FloatingSimulatorState {
  const same = (t: FloatingSimulatorTarget | null) =>
    Boolean(t && t.platform === platform && t.deviceId === deviceId);
  let primary = floating.primary;
  let secondary = floating.secondary;
  if (same(primary)) {
    primary = secondary;
    secondary = null;
  } else if (same(secondary)) {
    secondary = null;
  }
  return {
    ...floating,
    primary,
    secondary,
    open: Boolean(primary),
  };
}

function subscribeSimulator(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSimulatorSnapshot(): SimulatorStoreState {
  return state;
}

export function useSimulator(): SimulatorStoreState {
  initSimulatorEvents();
  return useSyncExternalStore(subscribeSimulator, getSimulatorSnapshot);
}

export function getSimulatorState(): SimulatorStoreState {
  return state;
}

export function openFloatingSimulator(
  target: FloatingSimulatorTarget,
  slot: "primary" | "secondary" = "primary",
) {
  const current = state.floating;
  if (slot === "secondary" && current.primary && !(current.primary.platform === target.platform && current.primary.deviceId === target.deviceId)) {
    setState({
      floating: {
        ...current,
        open: true,
        secondary: target,
      },
    });
    return;
  }
  const secondary =
    current.secondary && !(current.secondary.platform === target.platform && current.secondary.deviceId === target.deviceId)
      ? current.secondary
      : null;
  setState({
    floating: {
      ...current,
      open: true,
      primary: target,
      secondary,
    },
  });
}

export function closeFloatingSimulator(slot?: "primary" | "secondary") {
  const current = state.floating;
  if (!slot) {
    setState({
      floating: { ...current, open: false, primary: null, secondary: null },
    });
    return;
  }
  if (slot === "secondary") {
    setState({ floating: { ...current, secondary: null } });
    return;
  }
  if (current.secondary) {
    setState({
      floating: { ...current, primary: current.secondary, secondary: null, open: true },
    });
  } else {
    setState({
      floating: { ...current, open: false, primary: null, secondary: null },
    });
  }
}

export function setFloatingSimulatorWidth(width: number) {
  const clamped = Math.max(SIMULATOR_MIN_WIDTH, Math.min(SIMULATOR_MAX_WIDTH, Math.round(width)));
  try {
    localStorage.setItem(WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // ignore
  }
  setState({
    floating: {
      ...state.floating,
      width: clamped,
    },
  });
}

export function dockSimulatorToPanel(target: FloatingSimulatorTarget) {
  setState({
    panelTarget: target,
    floating: removeTargetFromFloating(state.floating, target.platform, target.deviceId),
  });
  showPanelTab("simulator");
}

export function setPanelSimulatorTarget(target: FloatingSimulatorTarget | null) {
  setState({ panelTarget: target });
}

export function subscribeSimulatorFrames(
  key: string,
  callback: (frame: SimulatorFrame) => void,
): () => void {
  initSimulatorEvents();
  let set = frameSubscribers.get(key);
  if (!set) {
    set = new Set();
    frameSubscribers.set(key, set);
  }
  set.add(callback);
  const cached = latestFrames.get(key);
  if (cached) callback(cached);
  return () => {
    set?.delete(callback);
    if (set && set.size === 0) frameSubscribers.delete(key);
  };
}

export function lastSimulatorFrame(key: string): SimulatorFrame | undefined {
  return latestFrames.get(key);
}

/** Reference-counted live stream subscription; stops Rust capture immediately when last viewer unmounts. */
export function watchSimulatorStream(platform: SimulatorPlatform, deviceId: string): () => void {
  initSimulatorEvents();
  const key = simulatorDeviceKey(platform, deviceId);
  const existing = streamRefs.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    streamRefs.set(key, { platform, deviceId, count: 1 });
    if (isTauriRuntime() && (typeof document === "undefined" || document.visibilityState !== "hidden")) {
      void invoke("simulator_stream", { platform, deviceId, live: true }).catch((err) => {
        setState({
          streams: {
            ...state.streams,
            [key]: { state: "error", idle: false, message: String(err) },
          },
        });
      });
    }
  }
  return () => {
    const entry = streamRefs.get(key);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) {
      streamRefs.delete(key);
      if (isTauriRuntime()) {
        void invoke("simulator_stream", { platform, deviceId, live: false }).catch(() => {});
      }
    }
  };
}

export async function refreshSimulators(platform?: SimulatorPlatform): Promise<SimulatorDevice[]> {
  initSimulatorEvents();
  setState({ loading: true, error: null });
  try {
    const [devices, status] = await Promise.all([
      invoke<SimulatorDevice[]>("simulator_list", { platform: platform ?? null }),
      invoke<SimulatorRuntimeStatus>("simulator_status"),
    ]);
    setState({ devices, status, loading: false, error: null });
    return devices;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState({ loading: false, error: msg });
    return [];
  }
}

export async function bootAndOpenSimulator(
  device: Pick<SimulatorDevice, "platform" | "id" | "name">,
  options: { presentation?: "floating" | "panel"; slot?: "primary" | "secondary" } = {},
): Promise<SimulatorDevice> {
  const presentation = options.presentation ?? "floating";
  const slot = options.slot ?? "primary";
  const booted = await invoke<SimulatorDevice>("simulator_boot", {
    platform: device.platform,
    deviceId: device.id,
    openUi: false,
    slot,
    presentation,
  });
  const target: FloatingSimulatorTarget = {
    platform: booted.platform,
    deviceId: booted.id,
    name: booted.name,
  };
  if (presentation === "panel") {
    setPanelSimulatorTarget(target);
    showPanelTab("simulator");
  } else {
    openFloatingSimulator(target, slot);
  }
  void refreshSimulators();
  return booted;
}

export async function shutdownSimulator(platform: SimulatorPlatform, deviceId: string): Promise<void> {
  const key = simulatorDeviceKey(platform, deviceId);
  latestFrames.delete(key);
  await invoke("simulator_shutdown", { platform, deviceId });
  setState({
    floating: removeTargetFromFloating(state.floating, platform, deviceId),
    panelTarget:
      state.panelTarget && state.panelTarget.platform === platform && state.panelTarget.deviceId === deviceId
        ? null
        : state.panelTarget,
  });
  await refreshSimulators();
}

export async function sendSimulatorInput(
  platform: SimulatorPlatform,
  deviceId: string,
  input: SimulatorInput,
): Promise<void> {
  await invoke("simulator_input", { platform, deviceId, input });
}

export async function runSimulatorAction(
  platform: SimulatorPlatform,
  deviceId: string,
  action: SimulatorAction,
): Promise<Record<string, unknown>> {
  return invoke<Record<string, unknown>>("simulator_action", { platform, deviceId, action });
}

export async function captureSimulatorScreenshot(
  platform: SimulatorPlatform,
  deviceId: string,
  path?: string,
): Promise<{ path: string; width: number; height: number }> {
  return invoke<{ path: string; width: number; height: number }>("simulator_screenshot", {
    platform,
    deviceId,
    path: path ?? null,
  });
}

export function resetSimulatorStoreForTests() {
  latestFrames.clear();
  frameSubscribers.clear();
  streamRefs.clear();
  state = {
    devices: [],
    status: null,
    loading: false,
    error: null,
    streams: {},
    floating: {
      open: false,
      width: SIMULATOR_DEFAULT_WIDTH,
      primary: null,
      secondary: null,
    },
    panelTarget: null,
  };
  emitChange();
}
