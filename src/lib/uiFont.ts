import { useSyncExternalStore } from "react";

/** Appearance › Font: the typeface of the interface (code keeps its own font). Stored per computer. */
export const UI_FONTS = [
  { id: "inter", label: "Inter", stack: '"Inter Variable", "Inter", "Plus Jakarta Sans", "Geist Variable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  { id: "geist", label: "Geist Sans", stack: '"Geist Variable", "Inter Variable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  { id: "system", label: "System UI", stack: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
] as const;

export type UiFontId = (typeof UI_FONTS)[number]["id"];

export const DEFAULT_UI_FONT: UiFontId = "inter";
export const UI_FONT_STORAGE_KEY = "raccoon.uiFont";

export function coerceUiFont(value: unknown): UiFontId {
  return UI_FONTS.some((font) => font.id === value) ? (value as UiFontId) : DEFAULT_UI_FONT;
}

function readStored(): UiFontId {
  try {
    return coerceUiFont(localStorage.getItem(UI_FONT_STORAGE_KEY));
  } catch {
    return DEFAULT_UI_FONT;
  }
}

let current: UiFontId = readStored();
const listeners = new Set<() => void>();

function apply() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  // The default is the stylesheet's own stack: leave it there, so a later change to tokens.css still reaches it.
  if (current === DEFAULT_UI_FONT) root.style.removeProperty("--font-sans");
  else root.style.setProperty("--font-sans", UI_FONTS.find((font) => font.id === current)!.stack);
}

function emit() {
  apply();
  for (const listener of listeners) listener();
}

export function getUiFont(): UiFontId {
  return current;
}

export function setUiFont(next: UiFontId) {
  current = coerceUiFont(next);
  try { localStorage.setItem(UI_FONT_STORAGE_KEY, current); } catch { /* storage unavailable */ }
  emit();
}

function subscribeUiFont(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUiFont(): UiFontId {
  return useSyncExternalStore(subscribeUiFont, getUiFont, getUiFont);
}

let following = false;

/**
 * Put the stored font on the window at startup (main.tsx calls it before the first render), and take a change made in
 * another window of the app.
 */
export function followUiFont() {
  current = readStored();
  apply();
  if (following || typeof window === "undefined") return;
  following = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== UI_FONT_STORAGE_KEY || event.storageArea !== localStorage) return;
    const next = readStored();
    if (next === current) return;
    current = next;
    emit();
  });
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
