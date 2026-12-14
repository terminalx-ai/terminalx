import { useSyncExternalStore } from "react";
import { subscribePrefs } from "@/lib/prefs";
import {
  addFavourite,
  getFavourites,
  makeDefaultFavourite,
  moveFavourite,
  removeFavourite,
  updateFavourite,
  type FavouriteModel,
} from "@/lib/favourites";

export const FAVOURITE_SLOT_COUNT = 5;

export type FavouriteAgent = "claude" | "codex";

export interface FavouriteModelSlot {
  agent: FavouriteAgent;
  model: string;
  effort?: string | null;
  fast?: boolean;
}

export type ClaudeOutputStyle = "default" | "proactive" | "concise" | "explanatory" | "learning";
export type CodexPersonality = "pragmatic" | "friendly" | "none";

export interface StyleOption<T extends string> {
  id: T;
  label: string;
  hint: string;
}

export const CLAUDE_OUTPUT_STYLE_OPTIONS: readonly StyleOption<ClaudeOutputStyle>[] = [
  { id: "default", label: "Default", hint: "Claude's standard response style" },
  { id: "proactive", label: "Proactive", hint: "Anticipates follow-ups and flags risks early" },
  { id: "concise", label: "Concise", hint: "Short, direct responses with minimal preamble" },
  { id: "explanatory", label: "Explanatory", hint: "Explains reasoning behind edits and trade-offs" },
  { id: "learning", label: "Learning", hint: "Walks through concepts as you build together" },
];

export const CODEX_PERSONALITY_OPTIONS: readonly StyleOption<CodexPersonality>[] = [
  { id: "pragmatic", label: "Pragmatic", hint: "Direct and focused on shipping (default)" },
  { id: "friendly", label: "Friendly", hint: "Warm, collaborative tone" },
  { id: "none", label: "None", hint: "Neutral tone with no personality framing" },
];

export const FAVOURITE_SHORTCUT_IDS = [
  "composer.favouriteModel1",
  "composer.favouriteModel2",
  "composer.favouriteModel3",
  "composer.favouriteModel4",
  "composer.favouriteModel5",
] as const;

export type FavouriteShortcutId = (typeof FAVOURITE_SHORTCUT_IDS)[number];

export function emptyFavouriteSlots(): (FavouriteModelSlot | null)[] {
  // Literal 5 avoids TDZ when `prefs.ts` initializes `DEFAULTS` during a circular import.
  return Array.from({ length: 5 }, () => null);
}

/** Sanitize persisted slots into a fixed 5-slot array. */
export function normalizeFavouriteSlots(raw: unknown): (FavouriteModelSlot | null)[] {
  const out = emptyFavouriteSlots();
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < out.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const agent = record.agent === "claude" || record.agent === "codex" ? record.agent : null;
    const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : null;
    if (!agent || !model) continue;
    const effort = typeof record.effort === "string" && record.effort.trim() ? record.effort.trim() : null;
    const fast = agent === "claude" && record.fast === true;
    out[i] = { agent, model, effort, fast };
  }
  return out;
}

let slotsSource: readonly FavouriteModel[] | null = null;
let slotsView: (FavouriteModelSlot | null)[] = emptyFavouriteSlots();

/** @deprecated Read-only view of the first 5 favourites; use `getFavourites` from `@/lib/favourites`. */
function readSlots(): (FavouriteModelSlot | null)[] {
  const list = getFavourites();
  if (list !== slotsSource) {
    slotsSource = list;
    slotsView = Array.from({ length: FAVOURITE_SLOT_COUNT }, (_, idx) => {
      const entry = list[idx];
      return entry && isFavouriteAgent(entry.provider)
        ? {
            agent: entry.provider,
            model: entry.model,
            effort: entry.effort,
            fast: entry.provider === "claude" && entry.fast,
          }
        : null;
    });
  }
  return slotsView;
}

/** @deprecated Use `getFavourites` from `@/lib/favourites`. */
export function getFavouriteSlots(): (FavouriteModelSlot | null)[] {
  return readSlots();
}

/** @deprecated Use `useFavourites` from `@/lib/favourites`. */
export function useFavouriteSlots(): (FavouriteModelSlot | null)[] {
  return useSyncExternalStore(subscribePrefs, readSlots, readSlots);
}

/** @deprecated Use `addFavourite`, `updateFavourite`, or `removeFavourite` from `@/lib/favourites`. */
export function setFavouriteSlot(index: number, slot: FavouriteModelSlot | null): void {
  if (index < 0 || index >= FAVOURITE_SLOT_COUNT) return;
  if (!slot) {
    removeFavourite(index);
    return;
  }
  const entry = {
    provider: slot.agent,
    model: slot.model,
    effort: slot.effort ?? null,
    fast: slot.agent === "claude" && slot.fast === true,
  };
  if (index < getFavourites().length) {
    updateFavourite(index, entry);
    return;
  }
  const added = addFavourite(entry);
  if (added === 0 && index === 0) makeDefaultFavourite(0);
}

/** @deprecated Use `removeFavourite` from `@/lib/favourites`. */
export function clearFavouriteSlot(index: number): void {
  setFavouriteSlot(index, null);
}

/** @deprecated Use `addFavourite` from `@/lib/favourites`. */
export function addFavouriteSlot(slot: FavouriteModelSlot): number {
  return addFavourite({
    provider: slot.agent,
    model: slot.model,
    effort: slot.effort ?? null,
    fast: slot.agent === "claude" && slot.fast === true,
  });
}

/** @deprecated Use `moveFavourite` from `@/lib/favourites`. */
export function reorderFavouriteSlots(fromIndex: number, toIndex: number): void {
  moveFavourite(fromIndex, toIndex);
}

/** @deprecated Use `makeDefaultFavourite` from `@/lib/favourites`. */
export function makeDefaultFavouriteSlot(index: number): void {
  if (index <= 0 || index >= getFavourites().length) return;
  makeDefaultFavourite(index);
}

export function defaultFavouriteSlot(): FavouriteModelSlot | null {
  return readSlots()[0] ?? null;
}

export function isFavouriteAgent(harness: string): harness is FavouriteAgent {
  return harness === "claude" || harness === "codex";
}
