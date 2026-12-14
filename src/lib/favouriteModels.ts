/**
 * The Favourites store (P7): one list of `{provider, model, effort, fast}`
 * kept in the preferences, shown at the top of every model picker. The first
 * five carry the Alt+1–5 shortcuts; the first is also what new chats start with.
 */
import { useSyncExternalStore } from "react";
import { getPrefs, setPrefs, subscribePrefs, type FavouriteSlot } from "@/lib/prefs";
import {
  FAVOURITE_SHORTCUT_COUNT,
  favouriteKey,
  moveIn,
  normalizeFavourites,
  sameModel,
  toggleStarIn,
  type Favourite,
} from "@/lib/favouriteList";

export type { Favourite } from "@/lib/favouriteList";
export { FAVOURITE_SHORTCUT_COUNT } from "@/lib/favouriteList";

/** The agents review and second-opinion tabs can run. */
export type FavouriteAgent = "claude" | "codex";

/** A favourite as review reads it: only Claude and Codex. */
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

const NONE: Favourite[] = [];
const read = (): Favourite[] => getPrefs().favourites ?? NONE;

export function getFavourites(): readonly Favourite[] {
  return read();
}

export function useFavourites(): readonly Favourite[] {
  return useSyncExternalStore(subscribePrefs, read, read);
}

/**
 * Equipped team slots follow the first five favourites, so a teammate's set
 * and the list never disagree. A slot keeps its mode while its model stays the
 * same. Nothing is written while no set is equipped.
 */
function mirroredTeamSlots(list: readonly Favourite[]): { favouriteSlots?: (FavouriteSlot | null)[] } {
  const current = getPrefs().favouriteSlots ?? [];
  if (!current.length) return {};
  const next = Array.from({ length: FAVOURITE_SHORTCUT_COUNT }, (_, index): FavouriteSlot | null => {
    const fav = list[index];
    if (!fav) return null;
    const before = current[index];
    const mode = before && before.agent === fav.provider && before.model === fav.model ? before.mode : null;
    return { agent: fav.provider, model: fav.model, effort: fav.effort, mode, fast: fav.provider === "claude" && fav.fast };
  });
  return { favouriteSlots: next };
}

/** Save the list; a new first favourite becomes what new chats start with. */
export function setFavourites(next: readonly Favourite[]): void {
  const list = normalizeFavourites(next);
  const before = read()[0];
  const first = list[0];
  const team = mirroredTeamSlots(list);
  if (!first || (before && favouriteKey(before) === favouriteKey(first))) {
    setPrefs({ favourites: list, ...team });
    return;
  }
  const prefs = getPrefs();
  const nextEffort = { ...prefs.lastEffort };
  if (first.effort) nextEffort[first.provider] = first.effort;
  else delete nextEffort[first.provider];
  setPrefs({
    favourites: list,
    ...team,
    lastAgent: first.provider,
    lastAgentChosen: true,
    lastModel: { ...prefs.lastModel, [first.provider]: first.model },
    lastEffort: nextEffort,
  });
}

export function isStarred(provider: string, model: string): boolean {
  return read().some((fav) => sameModel(fav, provider, model));
}

export function toggleStar(target: { provider: string; model: string }): void {
  setFavourites(toggleStarIn(read(), target));
}

/** Pin a model with its effort and Fast; returns its index (the existing one when already pinned), or -1 when the list is full. */
export function addFavourite(fav: Favourite): number {
  const [clean] = normalizeFavourites([fav]);
  if (!clean) return -1;
  const list = read();
  const existing = list.findIndex((item) => favouriteKey(item) === favouriteKey(clean));
  if (existing !== -1) return existing;
  const next = normalizeFavourites([...list, clean]);
  if (next.length === list.length) return -1;
  setFavourites(next);
  return next.length - 1;
}

export function updateFavourite(index: number, fav: Favourite): void {
  const list = read();
  if (index < 0 || index >= list.length) return;
  const next = [...list];
  next[index] = fav;
  setFavourites(next);
}

export function removeFavourite(index: number): void {
  const list = read();
  if (index < 0 || index >= list.length) return;
  setFavourites(list.filter((_, i) => i !== index));
}

export function moveFavourite(from: number, to: number): void {
  const list = read();
  const next = moveIn(list, from, to);
  if (next !== list) setFavourites(next);
}

/** Move a favourite to the top: new chats start with it. */
export function makeDefaultFavourite(index: number): void {
  moveFavourite(index, 0);
}

/** Index 0–4 when this favourite has a shortcut, else -1. */
export function favouriteShortcutIndex(fav: Favourite): number {
  const index = read().findIndex((item) => favouriteKey(item) === favouriteKey(fav));
  return index < FAVOURITE_SHORTCUT_COUNT ? index : -1;
}

/** The first favourite, for review, when it is an agent review can run. */
export function defaultFavouriteSlot(): FavouriteModelSlot | null {
  const first = read()[0];
  if (!first || !isFavouriteAgent(first.provider)) return null;
  return { agent: first.provider, model: first.model, effort: first.effort, fast: first.fast };
}

export function isFavouriteAgent(harness: string): harness is FavouriteAgent {
  return harness === "claude" || harness === "codex";
}
