import { isMac, thisComputer } from "@/lib/platform";

export type CodeFontPreset = "geist-mono" | "ia-writer-mono" | "custom";

export const DEFAULT_CODE_FONT: CodeFontPreset = "geist-mono";
export const DEFAULT_TERMINAL_FONT_SIZE = 13;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 20;

export const GEIST_MONO_STACK = '"Geist Mono Variable", ui-monospace, "SF Mono", Menlo, monospace';
export const IA_WRITER_MONO_STACK = '"iA Writer Mono", "Geist Mono Variable", ui-monospace, "SF Mono", Menlo, monospace';
export const NERD_FONT_FAMILY = '"Symbols Nerd Font Mono"';

export const CODE_FONT_OPTIONS: readonly { id: CodeFontPreset; label: string }[] = [
  { id: "geist-mono", label: "Geist Mono" },
  { id: "ia-writer-mono", label: "iA Writer Mono" },
  { id: "custom", label: "Custom…" },
];

const BUNDLED_FAMILIES = new Set([
  "geist mono",
  "geist mono variable",
  "ia writer mono",
  "symbols nerd font mono",
]);

/** Strip characters that could break a CSS font-family quoted identifier. */
export function sanitizeFontName(raw: string): string {
  return raw.replace(/["'\\;{}\n\r\t]/g, "").trim().slice(0, 120);
}

export function clampTerminalFontSize(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_TERMINAL_FONT_SIZE;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(num)));
}

export function coerceCodeFont(value: unknown): CodeFontPreset {
  return value === "ia-writer-mono" || value === "custom" ? value : "geist-mono";
}

type FontProbe = (family: string) => boolean;
let probeOverride: FontProbe | null = null;

/** For Vitest (jsdom has no canvas text metrics): control which custom fonts read as installed. */
export function setFontAvailabilityProbeForTests(probe: FontProbe | null) {
  probeOverride = probe;
}

const PROBE_TEXT = "mmmmmmmmmmlli0123456789=>!=@#Ww";
const PROBE_BASELINES = ["monospace", "serif", "sans-serif"] as const;
let probeCanvas: HTMLCanvasElement | null = null;

/**
 * Determine whether `familyName` is available to the webview.
 * Bundled fonts always return true. System fonts are checked by comparing canvas
 * glyph metrics against standard fallback stacks so WebKit's permissive
 * `document.fonts.check` does not report missing fonts as installed.
 */
export function isFontInstalled(rawName: string): boolean {
  const clean = sanitizeFontName(rawName);
  if (!clean) return true;
  if (probeOverride) return probeOverride(clean);
  const lower = clean.toLowerCase();
  if (BUNDLED_FAMILIES.has(lower)) return true;

  if (typeof document === "undefined") return true;

  // Check explicitly registered FontFaces first (e.g. bundled or dynamically loaded).
  if (document.fonts) {
    for (const face of document.fonts) {
      const normalized = face.family.replace(/^["']|["']$/g, "").toLowerCase();
      if (normalized === lower && face.status !== "error") return true;
    }
  }

  try {
    probeCanvas ??= document.createElement("canvas");
    const ctx = probeCanvas.getContext("2d");
    if (!ctx) return true;
    for (const baseline of PROBE_BASELINES) {
      ctx.font = `72px ${baseline}`;
      const baseWidth = ctx.measureText(PROBE_TEXT).width;
      ctx.font = `72px "${clean}", ${baseline}`;
      const testedWidth = ctx.measureText(PROBE_TEXT).width;
      if (Math.abs(testedWidth - baseWidth) > 0.01) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function missingFontMessage(rawName: string): string {
  const clean = sanitizeFontName(rawName);
  if (isMac) {
    return `No font named “${clean}” is installed on this Mac. Check Font Book for the exact name. Falling back to Geist Mono.`;
  }
  return `No font named “${clean}” is installed on ${thisComputer}. Check your installed fonts for the exact name. Falling back to Geist Mono.`;
}

export interface ResolvedFont {
  fontFamily: string;
  missingFont: string | null;
}

export function resolveCodeFont(preset: CodeFontPreset, customName: string): ResolvedFont {
  if (preset === "ia-writer-mono") {
    return { fontFamily: IA_WRITER_MONO_STACK, missingFont: null };
  }
  if (preset === "custom") {
    const clean = sanitizeFontName(customName);
    if (!clean) {
      return { fontFamily: GEIST_MONO_STACK, missingFont: null };
    }
    if (!isFontInstalled(clean)) {
      return { fontFamily: GEIST_MONO_STACK, missingFont: clean };
    }
    return {
      fontFamily: `"${clean}", ${GEIST_MONO_STACK}`,
      missingFont: null,
    };
  }
  return { fontFamily: GEIST_MONO_STACK, missingFont: null };
}

/** Terminal stack always includes the bundled Nerd Font Symbols fallback. */
export function resolveTerminalFont(customName: string): ResolvedFont {
  const fallback = `"Geist Mono Variable", ${NERD_FONT_FAMILY}, ui-monospace, "SF Mono", Menlo, monospace`;
  const clean = sanitizeFontName(customName);
  if (!clean) {
    return { fontFamily: fallback, missingFont: null };
  }
  if (!isFontInstalled(clean)) {
    return { fontFamily: fallback, missingFont: clean };
  }
  return {
    fontFamily: `"${clean}", ${fallback}`,
    missingFont: null,
  };
}

export function applyTypographyVars(options: {
  codeFont: CodeFontPreset;
  codeFontCustom: string;
  codeLigatures: boolean;
  terminalFont: string;
}) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const code = resolveCodeFont(options.codeFont, options.codeFontCustom);
  const terminal = resolveTerminalFont(options.terminalFont);
  root.style.setProperty("--font-code", code.fontFamily);
  root.style.setProperty("--font-terminal", terminal.fontFamily);
  root.style.setProperty("--font-code-ligatures", options.codeLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0');
  root.style.setProperty("--font-code-variant-ligatures", options.codeLigatures ? "contextual" : "none");
  root.setAttribute("data-code-ligatures", options.codeLigatures ? "on" : "off");
}
