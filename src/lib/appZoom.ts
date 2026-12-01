import { useSyncExternalStore } from "react";

export const ZOOM_STORAGE_KEY = "terminalx.zoom";
export const MIN_APP_ZOOM = 0.5;
export const MAX_APP_ZOOM = 3.0;
export const APP_ZOOM_STEP = 0.1;
export const DEFAULT_APP_ZOOM = 1.0;

/** 50% through 300% in 10% increments (PRO-165). */
export const APP_ZOOM_PERCENT_OPTIONS: readonly number[] = Array.from({ length: 26 }, (_, i) => 50 + i * 10);

export function clampAppZoom(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APP_ZOOM;
  return Math.max(MIN_APP_ZOOM, Math.min(MAX_APP_ZOOM, Math.round(value * 10) / 10));
}

export function zoomPercentToFactor(percent: number): number {
  return clampAppZoom(percent / 100);
}

export function zoomFactorToPercent(factor: number): number {
  return Math.round(clampAppZoom(factor) * 100);
}

/**
 * Keep macOS's 78px traffic-light inset unscaled at any webview zoom level:
 * native window controls stay at physical 78px, which equals `78px / zoom` in CSS pixels.
 */
export function unscaledTitlebarInset(baseInset: number): string | number {
  if (baseInset <= 8) return baseInset;
  return `calc(${baseInset}px / var(--app-zoom, 1))`;
}

export function readStoredZoom(): number {
  try {
    const raw = localStorage.getItem(ZOOM_STORAGE_KEY);
    if (!raw) return DEFAULT_APP_ZOOM;
    return clampAppZoom(Number(raw));
  } catch {
    return DEFAULT_APP_ZOOM;
  }
}

export function writeStoredZoom(zoom: number) {
  try {
    localStorage.setItem(ZOOM_STORAGE_KEY, String(clampAppZoom(zoom)));
  } catch {
    /* storage unavailable */
  }
}

let currentZoom = readStoredZoom();
const listeners = new Set<() => void>();
const zoomEffectListeners = new Set<(zoom: number) => void>();

function applyCssZoom(zoom: number) {
  if (typeof document === "undefined") return;
  document.documentElement.style.setProperty("--app-zoom", String(zoom));
}

applyCssZoom(currentZoom);

function notify(zoom: number) {
  applyCssZoom(zoom);
  for (const listener of listeners) listener();
  for (const listener of zoomEffectListeners) listener(zoom);
}

export function getAppZoom(): number {
  return currentZoom;
}

/**
 * Set zoom factor (0.5–3.0). Persists to `ZOOM_STORAGE_KEY`, updates `--app-zoom`,
 * and notifies subscribers (native webview bridge + live xterm instances).
 */
export function setAppZoom(next: number, options?: { persist?: boolean }): number {
  const clamped = clampAppZoom(next);
  if (options?.persist !== false) writeStoredZoom(clamped);
  if (clamped !== currentZoom) {
    currentZoom = clamped;
    notify(clamped);
  } else {
    applyCssZoom(clamped);
  }
  return clamped;
}

export function stepAppZoom(delta: number): number {
  return setAppZoom(currentZoom + delta);
}

export function resetAppZoom(): number {
  return setAppZoom(DEFAULT_APP_ZOOM);
}

/** Sync zoom from `settings.json` or cross-window storage without bouncing writes. */
export function syncAppZoom(next: number) {
  const clamped = clampAppZoom(next);
  if (clamped === currentZoom) {
    applyCssZoom(clamped);
    return;
  }
  currentZoom = clamped;
  notify(clamped);
}

export function subscribeAppZoom(listener: (zoom: number) => void): () => void {
  zoomEffectListeners.add(listener);
  return () => { zoomEffectListeners.delete(listener); };
}

const subscribeStore = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useAppZoom(): number {
  return useSyncExternalStore(subscribeStore, getAppZoom, () => DEFAULT_APP_ZOOM);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== ZOOM_STORAGE_KEY) return;
    const next = event.newValue === null ? DEFAULT_APP_ZOOM : clampAppZoom(Number(event.newValue));
    syncAppZoom(next);
  });
}
