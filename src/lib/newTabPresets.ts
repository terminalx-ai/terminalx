import { invoke } from "@tauri-apps/api/core";

export const MIN_TERMINAL_SCROLLBACK_MB = 1;
export const MAX_TERMINAL_SCROLLBACK_MB = 64;
export const DEFAULT_TERMINAL_SCROLLBACK_MB = 10;

export interface TerminalSettings {
  scrollbackMb: number;
}

export interface NewTabPreset {
  id: string;
  name: string;
  command: string;
}

/**
 * Default action for `⌘T` and primary `+` click (PRO-192).
 * Empty string opens the new-tab picker menu.
 */
export type DefaultNewTab = "" | "terminal" | `agent:${string}` | `preset:${string}`;

export function clampTerminalScrollbackMb(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_TERMINAL_SCROLLBACK_MB;
  return Math.min(MAX_TERMINAL_SCROLLBACK_MB, Math.max(MIN_TERMINAL_SCROLLBACK_MB, Math.round(num)));
}

/**
 * Map the configured scrollback MB limit (1–64 MB) to xterm.js scrollback lines
 * so replayed multi-megabyte output is not truncated by a small line buffer.
 */
export function scrollbackLinesForMb(mb: number): number {
  const clamped = clampTerminalScrollbackMb(mb);
  return Math.max(10_000, clamped * 10_000);
}

export function normalizeNewTabPresets(raw: unknown): NewTabPreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: NewTabPreset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const candidate = item as Partial<NewTabPreset>;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
    const command = typeof candidate.command === "string" ? candidate.command.trim() : "";
    if (!id || !name || !command || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: name.slice(0, 80), command: command.slice(0, 2000) });
  }
  return out;
}

export function normalizeDefaultNewTab(raw: unknown): DefaultNewTab {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "terminal") return "terminal";
  if (trimmed.startsWith("agent:") && trimmed.length > "agent:".length) return trimmed as DefaultNewTab;
  if (trimmed.startsWith("preset:") && trimmed.length > "preset:".length) return trimmed as DefaultNewTab;
  return "";
}

export type ResolvedDefaultNewTab =
  | { kind: "menu" }
  | { kind: "terminal" }
  | { kind: "agent"; harness: string }
  | { kind: "preset"; preset: NewTabPreset };

export function resolveDefaultNewTab(
  choice: DefaultNewTab | null | undefined,
  harnesses: readonly { id: string; available: boolean }[],
  presets: readonly NewTabPreset[] | null | undefined,
): ResolvedDefaultNewTab {
  if (!choice) return { kind: "menu" };
  if (choice === "terminal") return { kind: "terminal" };
  if (choice.startsWith("agent:")) {
    const harness = choice.slice("agent:".length);
    if (harnesses.some((candidate) => candidate.id === harness && candidate.available)) {
      return { kind: "agent", harness };
    }
    return { kind: "menu" };
  }
  if (choice.startsWith("preset:")) {
    const id = choice.slice("preset:".length);
    const preset = (presets ?? []).find((candidate) => candidate.id === id);
    if (preset) return { kind: "preset", preset };
    return { kind: "menu" };
  }
  return { kind: "menu" };
}

export function getTerminalSettings(): Promise<TerminalSettings> {
  return invoke<TerminalSettings>("terminal_settings");
}

export function setTerminalScrollbackMb(scrollbackMb: number): Promise<TerminalSettings> {
  return invoke<TerminalSettings>("set_terminal_scrollback_mb", {
    scrollbackMb: clampTerminalScrollbackMb(scrollbackMb),
  });
}
