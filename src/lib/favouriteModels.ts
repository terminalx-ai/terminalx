import { useSyncExternalStore } from "react";
import { getPrefs, setPrefs, subscribePrefs, type FavouriteSlot } from "@/lib/prefs";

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

function readSlots(): (FavouriteModelSlot | null)[] {
  return getPrefs().favouriteModelSlots;
}

export function getFavouriteSlots(): (FavouriteModelSlot | null)[] {
  return readSlots();
}

export function useFavouriteSlots(): (FavouriteModelSlot | null)[] {
  return useSyncExternalStore(subscribePrefs, readSlots, readSlots);
}

/** Keep Slot 1 mirrored to new-chat defaults when Slot 1 is set or changed. */
function syncDefaultFromSlotOne(slots: (FavouriteModelSlot | null)[], sharedSlots?: (FavouriteSlot | null)[]) {
  const first = slots[0];
  const sharedPatch = sharedSlots !== undefined ? { favouriteSlots: sharedSlots } : {};
  if (!first) {
    setPrefs({ favouriteModelSlots: slots, ...sharedPatch });
    return;
  }
  const prefs = getPrefs();
  const nextEffort = { ...prefs.lastEffort };
  if (first.effort) nextEffort[first.agent] = first.effort;
  else delete nextEffort[first.agent];
  setPrefs({
    favouriteModelSlots: slots,
    ...sharedPatch,
    lastAgent: first.agent,
    lastAgentChosen: true,
    lastModel: { ...prefs.lastModel, [first.agent]: first.model },
    lastEffort: nextEffort,
  });
}

function mirrorSharedSlotAt(index: number, slot: FavouriteModelSlot | null): (FavouriteSlot | null)[] | undefined {
  const current = getPrefs().favouriteSlots;
  if (!current.length) return undefined;
  const next = Array.from({ length: FAVOURITE_SLOT_COUNT }, (_, idx) => current[idx] ?? null);
  next[index] = slot
    ? { agent: slot.agent, model: slot.model, effort: slot.effort ?? null, mode: null, fast: slot.agent === "claude" && slot.fast === true }
    : null;
  return next;
}

export function setFavouriteSlot(index: number, slot: FavouriteModelSlot | null): void {
  if (index < 0 || index >= FAVOURITE_SLOT_COUNT) return;
  const next = [...readSlots()];
  const normalized = slot
    ? {
        agent: slot.agent,
        model: slot.model,
        effort: slot.effort ?? null,
        fast: slot.agent === "claude" && slot.fast === true,
      }
    : null;
  next[index] = normalized;
  const sharedNext = mirrorSharedSlotAt(index, normalized);
  if (index === 0) syncDefaultFromSlotOne(next, sharedNext);
  else setPrefs({ favouriteModelSlots: next, ...(sharedNext !== undefined ? { favouriteSlots: sharedNext } : {}) });
}

export function clearFavouriteSlot(index: number): void {
  setFavouriteSlot(index, null);
}

/** Save into the first empty slot; returns the filled index, or -1 when all 5 slots are taken. */
export function addFavouriteSlot(slot: FavouriteModelSlot): number {
  const slots = readSlots();
  const emptyIndex = slots.findIndex((s) => s === null);
  if (emptyIndex === -1) return -1;
  setFavouriteSlot(emptyIndex, slot);
  return emptyIndex;
}

/** Move the slot at `fromIndex` to `toIndex`, shifting intermediate slots cleanly. */
export function reorderFavouriteSlots(fromIndex: number, toIndex: number): void {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= FAVOURITE_SLOT_COUNT ||
    toIndex >= FAVOURITE_SLOT_COUNT
  ) {
    return;
  }
  const next = [...readSlots()];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  const currentShared = getPrefs().favouriteSlots;
  let sharedNext: (FavouriteSlot | null)[] | undefined;
  if (currentShared.length) {
    sharedNext = Array.from({ length: FAVOURITE_SLOT_COUNT }, (_, idx) => currentShared[idx] ?? null);
    const [movedShared] = sharedNext.splice(fromIndex, 1);
    sharedNext.splice(toIndex, 0, movedShared);
  }
  if (fromIndex === 0 || toIndex === 0) syncDefaultFromSlotOne(next, sharedNext);
  else setPrefs({ favouriteModelSlots: next, ...(sharedNext !== undefined ? { favouriteSlots: sharedNext } : {}) });
}

/** Promote `index` to Slot 1 (the default for new chats). */
export function makeDefaultFavouriteSlot(index: number): void {
  if (index <= 0 || index >= FAVOURITE_SLOT_COUNT) return;
  if (!readSlots()[index]) return;
  reorderFavouriteSlots(index, 0);
}

export function defaultFavouriteSlot(): FavouriteModelSlot | null {
  return readSlots()[0] ?? null;
}

export function isFavouriteAgent(harness: string): harness is FavouriteAgent {
  return harness === "claude" || harness === "codex";
}
