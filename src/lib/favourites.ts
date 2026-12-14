import { useSyncExternalStore } from "react";
import { normalizeModelChoice } from "@/lib/modelChoice";
import { getPrefs, setPrefs, subscribePrefs, type FavouriteSlot } from "@/lib/prefs";

/** One saved model in the unified Favourites list (P7). */
export interface FavouriteModel {
  /** Lower-case agent/provider id ("claude", "codex", "opencode", "antigravity", ...). */
  provider: string;
  model: string;
  effort: string | null;
  /** Only meaningful where the agent supports Fast mode (e.g. Claude). */
  fast: boolean;
  /** Kept from shared/equipped sets; applying in a running tab ignores it. */
  mode?: string | null;
  /** Display fallback when the model catalog has no label. */
  label?: string;
}

/** How a pick in the unified model menu or shortcut asks the host tab to switch (P6/P8). */
export interface ModelSwitchRequest {
  provider: string;
  model: string;
  effort: string | null;
  fast?: boolean;
  source: "favourite" | "shortcut" | "search" | "agent" | "model";
}

export const FAVOURITE_SHORTCUT_COUNT = 5;
export const FAVOURITES_MAX = 20;

const LEGACY_LOADOUTS_STORAGE_KEY = "terminalx:model-loadouts:v1";

export function favouriteKey(entry: { provider: string; model: string }): string {
  return `${entry.provider.trim().toLowerCase()}::${entry.model.trim()}`;
}

export function normalizeFavouriteEntry(raw: unknown): FavouriteModel | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const choice = normalizeModelChoice(typeof r.provider === "string" ? r.provider : r.agent, r.model, r.effort);
  if (!choice) return null;
  const { agent: provider, model, effort } = choice;
  const fast = provider === "claude" && r.fast === true;
  const mode = typeof r.mode === "string" && r.mode.trim() ? r.mode.trim() : null;
  const label = typeof r.label === "string" && r.label.trim() ? r.label.trim() : undefined;
  return {
    provider,
    model,
    effort,
    fast,
    ...(mode ? { mode } : {}),
    ...(label ? { label } : {}),
  };
}

export function normalizeFavourites(raw: unknown): FavouriteModel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: FavouriteModel[] = [];
  for (const item of raw) {
    const entry = normalizeFavouriteEntry(item);
    if (!entry) continue;
    const key = favouriteKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= FAVOURITES_MAX) break;
  }
  return out;
}

/**
 * One-time migration from the four earlier saved-model stores into the unified Favourites list.
 * Order: favouriteModelSlots -> Quick Slots (loadouts.slots) -> stars (loadouts.favorites, newest first) -> favouriteSlots.
 * Old storage keys are left untouched so downgrading remains safe.
 */
export function migrateFavourites(parsedPrefs: Record<string, unknown>): FavouriteModel[] {
  const candidates: unknown[] = [];

  if (Array.isArray(parsedPrefs.favouriteModelSlots)) {
    candidates.push(...parsedPrefs.favouriteModelSlots);
  }

  try {
    const rawLoadouts = typeof localStorage !== "undefined" ? localStorage.getItem(LEGACY_LOADOUTS_STORAGE_KEY) : null;
    if (rawLoadouts) {
      const parsedLoadouts = JSON.parse(rawLoadouts) as Record<string, unknown>;
      if (Array.isArray(parsedLoadouts.slots)) {
        candidates.push(...parsedLoadouts.slots);
      }
      if (Array.isArray(parsedLoadouts.favorites)) {
        const parseAddedAt = (raw: unknown): number => {
          const val = (raw as Record<string, unknown>)?.addedAt;
          if (typeof val === "number" && Number.isFinite(val)) return val;
          if (typeof val === "string") {
            const parsed = Date.parse(val);
            return Number.isFinite(parsed) ? parsed : 0;
          }
          return 0;
        };
        const stars = [...parsedLoadouts.favorites].sort((a, b) => parseAddedAt(b) - parseAddedAt(a));
        candidates.push(...stars);
      }
    }
  } catch {
    /* ignore corrupt legacy loadouts storage */
  }

  if (Array.isArray(parsedPrefs.favouriteSlots)) {
    candidates.push(...parsedPrefs.favouriteSlots);
  }

  return normalizeFavourites(candidates);
}

export function getFavourites(): readonly FavouriteModel[] {
  return getPrefs().favourites;
}

export function useFavourites(): readonly FavouriteModel[] {
  return useSyncExternalStore(subscribePrefs, getFavourites, getFavourites);
}

export function findFavourite(provider: string, model: string): number {
  const key = favouriteKey({ provider, model });
  return getFavourites().findIndex((f) => favouriteKey(f) === key);
}

export function isFavourite(provider: string, model: string): boolean {
  return findFavourite(provider, model) !== -1;
}

function isPinnedDefault(entry: FavouriteModel): boolean {
  const prefs = getPrefs();
  const pinned = prefs.favouriteModelSlots[0] ?? prefs.favouriteSlots[0];
  return pinned?.agent === entry.provider && pinned.model === entry.model;
}

function syncNewChatDefault(first: FavouriteModel | undefined, next: FavouriteModel[]): void {
  const prefs = getPrefs();
  // Launch forms and the mobile loadout sync still read Slot 1 before the
  // last-used agent. Mirror explicit defaults there, including custom agents.
  const favouriteSlots = [...prefs.favouriteSlots];
  const favouriteModelSlots = [...prefs.favouriteModelSlots];
  favouriteSlots[0] = first
    ? { agent: first.provider, model: first.model, effort: first.effort, fast: first.fast, mode: first.mode ?? null }
    : null;
  favouriteModelSlots[0] = first && (first.provider === "claude" || first.provider === "codex")
    ? { agent: first.provider, model: first.model, effort: first.effort, fast: first.fast }
    : null;
  const saved = { favourites: next, favouritesMigrated: true, favouriteSlots, favouriteModelSlots };
  if (!first) {
    setPrefs(saved);
    return;
  }
  const nextEffort = { ...prefs.lastEffort };
  if (first.effort) nextEffort[first.provider] = first.effort;
  else delete nextEffort[first.provider];
  setPrefs({
    ...saved,
    lastAgent: first.provider,
    lastAgentChosen: true,
    lastModel: { ...prefs.lastModel, [first.provider]: first.model },
    lastEffort: nextEffort,
  });
}

/**
 * Append a favourite, or update effort/fast/label in place if provider+model already exists.
 * Returns its index, or -1 if the list is already at `FAVOURITES_MAX`.
 * Adding a star never pins it. Updating a pinned choice also updates launch settings.
 */
export function addFavourite(
  entry: Omit<FavouriteModel, "fast" | "effort"> & Partial<Pick<FavouriteModel, "fast" | "effort">>,
): number {
  const normalized = normalizeFavouriteEntry(entry);
  if (!normalized) return -1;
  const list = [...getFavourites()];
  const existing = list.findIndex((f) => favouriteKey(f) === favouriteKey(normalized));
  if (existing !== -1) {
    list[existing] = {
      ...list[existing],
      effort: normalized.effort,
      fast: normalized.fast,
      ...(normalized.label ? { label: normalized.label } : {}),
      ...(normalized.mode !== undefined ? { mode: normalized.mode } : {}),
    };
    if (existing === 0 && isPinnedDefault(normalized)) syncNewChatDefault(list[0], list);
    else setPrefs({ favourites: list, favouritesMigrated: true });
    return existing;
  }
  if (list.length >= FAVOURITES_MAX) return -1;
  list.push(normalized);
  setPrefs({ favourites: list, favouritesMigrated: true });
  return list.length - 1;
}

/** Toggle a model in Favourites. Returns true if it is now a favourite, false if removed. */
export function toggleFavourite(entry: {
  provider: string;
  model: string;
  effort?: string | null;
  fast?: boolean;
  label?: string;
}): boolean {
  const idx = findFavourite(entry.provider, entry.model);
  if (idx !== -1) {
    removeFavourite(idx);
    return false;
  }
  return addFavourite(entry) !== -1;
}

export function updateFavourite(index: number, patch: Partial<FavouriteModel>): void {
  const list = [...getFavourites()];
  if (index < 0 || index >= list.length) return;
  const merged = normalizeFavouriteEntry({ ...list[index], ...patch });
  if (!merged) return;
  list[index] = merged;
  if (index === 0) syncNewChatDefault(list[0], list);
  else setPrefs({ favourites: list, favouritesMigrated: true });
}

export function removeFavourite(index: number): void {
  const list = [...getFavourites()];
  if (index < 0 || index >= list.length) return;
  const [removed] = list.splice(index, 1);
  // A star alone does not pin a launch default. Only replace a pinned choice.
  if (index === 0 && isPinnedDefault(removed)) {
    syncNewChatDefault(list[0], list);
    return;
  }
  setPrefs({ favourites: list, favouritesMigrated: true });
}

/** Move a favourite to a new index; moving into or out of index 0 syncs the new-chat default. */
export function moveFavourite(fromIndex: number, toIndex: number): void {
  const list = [...getFavourites()];
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length
  ) {
    return;
  }
  const [moved] = list.splice(fromIndex, 1);
  list.splice(toIndex, 0, moved);
  if (fromIndex === 0 || toIndex === 0) syncNewChatDefault(list[0], list);
  else setPrefs({ favourites: list, favouritesMigrated: true });
}

export function makeDefaultFavourite(index: number): void {
  if (index === 0) {
    const list = [...getFavourites()];
    if (list[0]) syncNewChatDefault(list[0], list);
    return;
  }
  moveFavourite(index, 0);
}

export function defaultFavourite(): FavouriteModel | null {
  return getFavourites()[0] ?? null;
}

/**
 * Equip a teammate's set: their filled entries go first, followed by the rest of yours (deduped).
 * Returns the previous list for one-click undo.
 */
export function replaceLeadingFavourites(set: readonly (FavouriteModel | null)[]): FavouriteModel[] {
  const previous = [...getFavourites()];
  const incoming = set.map((item) => normalizeFavouriteEntry(item)).filter((item): item is FavouriteModel => item !== null);
  const next = normalizeFavourites([...incoming, ...previous]);
  syncNewChatDefault(next[0], next);
  return previous;
}

export function restoreFavourites(list: readonly FavouriteModel[]): void {
  const next = normalizeFavourites(list);
  syncNewChatDefault(next[0], next);
}

/** First 5 favourites in the existing v1 share/link shape. */
export function shareableFavourites(): (FavouriteSlot | null)[] {
  const list = getFavourites();
  return Array.from({ length: FAVOURITE_SHORTCUT_COUNT }, (_, idx) => {
    const entry = list[idx];
    if (!entry) return null;
    return {
      agent: entry.provider,
      model: entry.model,
      effort: entry.effort,
      mode: entry.mode ?? null,
      fast: entry.provider === "claude" && entry.fast,
    };
  });
}
