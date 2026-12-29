import { useSyncExternalStore } from "react";
import { applyCodeThemeCss, coerceCodeTheme } from "./codeThemes";

export type ThemeId = "den" | "slate" | "moss" | "ember";
export type Mode = "system" | "light" | "dark";
export type ResolvedMode = "light" | "dark";
export type AccentId = "default" | "amber" | "blue" | "emerald" | "coral" | "violet" | "teal" | "rose";
export type AccentSwatchId = Exclude<AccentId, "default"> | "ink";
export type ColourVisionMode = "default" | "red-green" | "blue-yellow";

export const COLOUR_VISION_MODES: readonly { id: ColourVisionMode; label: string; hint?: string }[] = [
  { id: "default", label: "Default" },
  { id: "red-green", label: "Red-green", hint: "Deuteranopia and protanopia" },
  { id: "blue-yellow", label: "Blue-yellow", hint: "Tritanopia" },
];

export const DEFAULT_COLOUR_VISION: ColourVisionMode = "default";

/** How far text and borders stand off their surfaces: one setting, so Low and Strong can never both be on. */
export type ContrastLevel = "default" | "low" | "strong";

export const CONTRAST_LEVELS: readonly { id: ContrastLevel; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "low", label: "Low" },
  { id: "strong", label: "Strong" },
];

export interface AccentInfo {
  id: AccentSwatchId;
  name: string;
  swatchDark: string;
  swatchLight: string;
}

/** The black and white of a theme without a colour of its own. It is only ever that theme's default, so it is never stored. */
export const INK_ACCENT: AccentInfo = { id: "ink", name: "Black and white", swatchDark: "oklch(1 0 0)", swatchLight: "oklch(0 0 0)" };

export const ACCENTS: readonly AccentInfo[] = [
  { id: "amber", name: "Amber", swatchDark: "oklch(0.78 0.13 70)", swatchLight: "oklch(0.47 0.14 65)" },
  { id: "blue", name: "Blue", swatchDark: "oklch(0.75 0.13 250)", swatchLight: "oklch(0.46 0.15 250)" },
  { id: "emerald", name: "Emerald", swatchDark: "oklch(0.76 0.13 150)", swatchLight: "oklch(0.45 0.13 150)" },
  { id: "coral", name: "Coral", swatchDark: "oklch(0.76 0.15 25)", swatchLight: "oklch(0.47 0.16 25)" },
  { id: "violet", name: "Violet", swatchDark: "oklch(0.76 0.14 300)", swatchLight: "oklch(0.46 0.16 300)" },
  { id: "teal", name: "Teal", swatchDark: "oklch(0.76 0.11 195)", swatchLight: "oklch(0.45 0.11 195)" },
  { id: "rose", name: "Rose", swatchDark: "oklch(0.76 0.15 355)", swatchLight: "oklch(0.47 0.16 355)" },
];

/** Each theme's built-in accent colour, marked as its default in Appearance › Accent. */
export const THEME_DEFAULT_ACCENT: Record<ThemeId, AccentSwatchId> = {
  den: "ink",
  slate: "blue",
  moss: "emerald",
  ember: "coral",
};

export const DEFAULT_ACCENT: AccentId = "default";

export interface ThemeInfo {
  id: ThemeId;
  name: string;
  /** A few words under the name on its card in Settings (design 17.07). */
  caption: string;
  darkOnly?: boolean;
}

export const THEMES: ThemeInfo[] = [
  { id: "den", name: "Den", caption: "default" },
  { id: "slate", name: "Slate", caption: "cool neutral grey" },
  { id: "moss", name: "Moss", caption: "green-tinted" },
  { id: "ember", name: "Ember", caption: "dark only", darkOnly: true },
];

export const DEFAULT_THEME: ThemeId = "den";

const THEME_KEY = "raccoon.theme";
const MODE_KEY = "raccoon.mode";
const ACCENT_KEY = "raccoon.accent";
const COLOUR_VISION_KEY = "raccoon.colourVision";
const LOW_CONTRAST_KEY = "raccoon.lowContrast";
const CONTRAST_KEY = "raccoon.contrast";
let fileWriter: ((patch: Record<string, unknown>) => void) | null = null;

export function legacyThemePreferences(): Record<string, unknown> {
  const theme = readStorage(THEME_KEY);
  const mode = readStorage(MODE_KEY);
  const accent = readStorage(ACCENT_KEY);
  const colourVision = readStorage(COLOUR_VISION_KEY);
  const lowContrast = readStorage(LOW_CONTRAST_KEY);
  const contrastLevel = readStorage(CONTRAST_KEY);
  const contrast = contrastLevel !== null || lowContrast !== null ? storedContrast() : null;
  return {
    ...(theme ? { theme: coerceTheme(theme) } : {}),
    ...(mode ? { mode: coerceMode(mode) } : {}),
    ...(accent ? { accent: coerceAccent(accent) } : {}),
    ...(colourVision ? { colourVision: coerceColourVision(colourVision) } : {}),
    ...(contrast ? { contrast, lowContrast: contrast === "low" } : {}),
  };
}

export function connectThemeFile(writer: (patch: Record<string, unknown>) => void) { fileWriter = writer; }

export function applyFileTheme(values: Record<string, unknown>, clearLegacy = true) {
  const theme = coerceTheme(values.theme);
  const mode = coerceMode(values.mode);
  const accent = coerceAccent(values.accent);
  const colourVision = coerceColourVision(values.colourVision);
  const contrast = resolveContrast(values.contrast, values.lowContrast);
  state = { theme, mode, resolvedMode: resolveMode(theme, mode), accent, colourVision, contrast, lowContrast: contrast === "low" };
  if (clearLegacy) {
    try {
      localStorage.removeItem(THEME_KEY);
      localStorage.removeItem(MODE_KEY);
      localStorage.removeItem(ACCENT_KEY);
      localStorage.removeItem(COLOUR_VISION_KEY);
      localStorage.removeItem(LOW_CONTRAST_KEY);
      localStorage.removeItem(CONTRAST_KEY);
    } catch { /* storage unavailable */ }
  }
  emit();
}

export function coerceTheme(value: unknown): ThemeId {
  return THEMES.some((t) => t.id === value) ? (value as ThemeId) : DEFAULT_THEME;
}

export function coerceMode(value: unknown): Mode {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function coerceAccent(value: unknown): AccentId {
  return value === "default" || ACCENTS.some((a) => a.id === value) ? (value as AccentId) : DEFAULT_ACCENT;
}

export function coerceColourVision(value: unknown): ColourVisionMode {
  return value === "red-green" || value === "blue-yellow" ? value : DEFAULT_COLOUR_VISION;
}

export function coerceContrast(value: unknown): ContrastLevel {
  return value === "low" || value === "strong" ? value : "default";
}

/**
 * The contrast level from `contrast` and the older `lowContrast` switch it replaces. Both are written together, so
 * they agree; a build from before `contrast` writes only `lowContrast`, and its choice wins where the two disagree
 * about Low, so turning Low on or off there is never undone here.
 */
export function resolveContrast(contrast: unknown, lowContrast: unknown): ContrastLevel {
  if (lowContrast === true) return "low";
  const level = coerceContrast(contrast);
  if (level === "low" && lowContrast === false) return "default";
  return level;
}

function storedContrast(): ContrastLevel {
  const low = readStorage(LOW_CONTRAST_KEY);
  return resolveContrast(readStorage(CONTRAST_KEY), low === null ? undefined : low === "true");
}

/** The swatch colour currently active for `theme` and `accent` ("default" resolves to the theme's own accent). */
export function effectiveAccent(theme: ThemeId, accent: AccentId): AccentSwatchId {
  return accent === "default" ? THEME_DEFAULT_ACCENT[theme] : accent;
}

export function hasLightMode(id: ThemeId): boolean {
  return !THEMES.find((t) => t.id === id)?.darkOnly;
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

interface ThemeState {
  theme: ThemeId;
  mode: Mode;
  resolvedMode: ResolvedMode;
  accent: AccentId;
  colourVision: ColourVisionMode;
  contrast: ContrastLevel;
  /** `contrast === "low"`, for readers of the older switch. */
  lowContrast: boolean;
}

const media =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

function systemMode(): ResolvedMode {
  return media?.matches ? "dark" : "light";
}

export function resolveMode(theme: ThemeId, mode: Mode): ResolvedMode {
  if (!hasLightMode(theme)) return "dark";
  return mode === "system" ? systemMode() : mode;
}

let state: ThemeState = (() => {
  const theme = coerceTheme(readStorage(THEME_KEY));
  const mode = coerceMode(readStorage(MODE_KEY));
  const accent = coerceAccent(readStorage(ACCENT_KEY));
  const colourVision = coerceColourVision(readStorage(COLOUR_VISION_KEY));
  const contrast = storedContrast();
  return { theme, mode, resolvedMode: resolveMode(theme, mode), accent, colourVision, contrast, lowContrast: contrast === "low" };
})();

const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function apply() {
  const root = document.documentElement;
  root.setAttribute("data-theme", state.theme);
  root.setAttribute("data-mode", state.resolvedMode);
  if (state.accent === "default") root.removeAttribute("data-accent");
  else root.setAttribute("data-accent", state.accent);
  if (state.colourVision === "default") root.removeAttribute("data-colour-vision");
  else root.setAttribute("data-colour-vision", state.colourVision);
  if (state.contrast === "low") root.setAttribute("data-low-contrast", "true");
  else root.removeAttribute("data-low-contrast");
  if (state.contrast === "strong") root.setAttribute("data-contrast", "strong");
  else root.removeAttribute("data-contrast");
  const codeTheme = root.getAttribute("data-code-theme");
  if (codeTheme) applyCodeThemeCss(coerceCodeTheme(codeTheme), state.resolvedMode);
}

let nativeTheme: ((t: "light" | "dark" | null) => void) | null = null;
// Hand the native window material the app's own appearance so a light palette
// never composites over a dark blur. `null` hands control back to the OS, which
// is what keeps System mode following the OS for prefers-color-scheme.
import("@tauri-apps/api/window")
  .then((m) => {
    nativeTheme = (t) => {
      try {
        void m.getCurrentWindow().setTheme(t);
      } catch {
        /* not in a webview */
      }
    };
    syncNative();
  })
  .catch(() => {});

function syncNative() {
  nativeTheme?.(state.mode === "system" ? null : state.resolvedMode);
}

function emit() {
  apply();
  syncNative();
  for (const l of listeners) l();
}

export function setTheme(theme: ThemeId) {
  state = { ...state, theme, resolvedMode: resolveMode(theme, state.mode) };
  if (fileWriter) fileWriter({ theme }); else writeStorage(THEME_KEY, theme);
  emit();
}

export function setMode(mode: Mode) {
  state = { ...state, mode, resolvedMode: resolveMode(state.theme, mode) };
  if (fileWriter) fileWriter({ mode }); else writeStorage(MODE_KEY, mode);
  emit();
}

export function setAccent(accent: AccentId) {
  const next = coerceAccent(accent);
  state = { ...state, accent: next };
  if (fileWriter) fileWriter({ accent: next }); else writeStorage(ACCENT_KEY, next);
  emit();
}

export function setColourVision(colourVision: ColourVisionMode) {
  const next = coerceColourVision(colourVision);
  state = { ...state, colourVision: next };
  if (fileWriter) fileWriter({ colourVision: next }); else writeStorage(COLOUR_VISION_KEY, next);
  emit();
}

export function setContrast(contrast: ContrastLevel) {
  const next = coerceContrast(contrast);
  const low = next === "low";
  state = { ...state, contrast: next, lowContrast: low };
  // `lowContrast` is kept in step so a build from before `contrast` still shows Low as it was chosen.
  if (fileWriter) fileWriter({ contrast: next, lowContrast: low });
  else { writeStorage(CONTRAST_KEY, next); writeStorage(LOW_CONTRAST_KEY, String(low)); }
  emit();
}

/** The Low contrast switch: on is Low, off is Default (never Strong, which it does not show). */
export function setLowContrast(lowContrast: boolean) {
  if (!lowContrast && state.contrast !== "low") return;
  setContrast(lowContrast ? "low" : "default");
}

/** Light if the window shows dark now, dark if light; a dark-only theme stays as it is. */
export function toggleMode() {
  if (!hasLightMode(state.theme)) return;
  setMode(state.resolvedMode === "dark" ? "light" : "dark");
}

media?.addEventListener("change", () => {
  if (state.mode !== "system") return;
  state = { ...state, resolvedMode: resolveMode(state.theme, state.mode) };
  emit();
});

if (typeof document !== "undefined") apply();

// Another window of the app changed the theme, mode, accent, or vision settings: take them here too,
// so the floating window never sits in one palette beside the main one in another.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (fileWriter) return;
    if ((e.key !== THEME_KEY && e.key !== MODE_KEY && e.key !== ACCENT_KEY && e.key !== COLOUR_VISION_KEY && e.key !== LOW_CONTRAST_KEY && e.key !== CONTRAST_KEY) || e.storageArea !== localStorage) return;
    const theme = coerceTheme(readStorage(THEME_KEY));
    const mode = coerceMode(readStorage(MODE_KEY));
    const accent = coerceAccent(readStorage(ACCENT_KEY));
    const colourVision = coerceColourVision(readStorage(COLOUR_VISION_KEY));
    const contrast = storedContrast();
    if (theme === state.theme && mode === state.mode && accent === state.accent && colourVision === state.colourVision && contrast === state.contrast) return;
    state = { theme, mode, resolvedMode: resolveMode(theme, mode), accent, colourVision, contrast, lowContrast: contrast === "low" };
    emit();
  });
}

/** The current palette for terminal instances created before a view mounts. */
export function getTheme(): ThemeState {
  return state;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTheme(): ThemeState {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
