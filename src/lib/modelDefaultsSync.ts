import { invoke } from "@tauri-apps/api/core";
import {
  getModelLoadoutSlot,
  getModelLoadoutSlots,
  LOADOUT_SLOT_COUNT,
  subscribeModelLoadouts,
  type ModelLoadoutSlot,
} from "@/lib/modelLoadouts";
import { getPrefs, subscribePrefs, type Prefs } from "@/lib/prefs";

export interface ResolvedDefaultSlot {
  agent: string;
  model: string;
  effort: string | null;
}

export interface PersistedLoadoutSlotPayload {
  agent: string;
  model: string;
  effort: string | null;
  fast: boolean;
}

export interface PersistedDefaultLaunchPayload {
  agent: string;
  model: string | null;
  effort: string | null;
}

export interface ModelLoadoutsSyncPayload {
  slots: (PersistedLoadoutSlotPayload | null)[];
  defaultLaunch: PersistedDefaultLaunchPayload | null;
}

function resolveSlotAt(
  index: number,
  prefs: Pick<Partial<Prefs>, "favouriteModelSlots" | "favouriteSlots">,
  loadoutSlots: readonly (ModelLoadoutSlot | null)[],
): PersistedLoadoutSlotPayload | null {
  const settingsSlot = prefs.favouriteModelSlots?.[index] ?? null;
  if (settingsSlot) {
    return {
      agent: settingsSlot.agent,
      model: settingsSlot.model,
      effort: settingsSlot.effort ?? null,
      fast: settingsSlot.agent === "claude" && settingsSlot.fast === true,
    };
  }
  const sharedSlot = prefs.favouriteSlots?.[index] ?? null;
  if (sharedSlot) {
    return {
      agent: sharedSlot.agent,
      model: sharedSlot.model,
      effort: sharedSlot.effort ?? null,
      fast: sharedSlot.agent === "claude" && sharedSlot.fast === true,
    };
  }
  const quickSlot = loadoutSlots[index] ?? null;
  if (quickSlot) {
    return {
      agent: quickSlot.provider,
      model: quickSlot.model,
      effort: quickSlot.effort ?? null,
      fast: false,
    };
  }
  return null;
}

/**
 * Resolve the effective Slot 1 default across all three desktop slot stores:
 * 1. Settings › Default models (`prefs.favouriteModelSlots[0]`)
 * 2. Equipped shared team slots (`prefs.favouriteSlots[0]`)
 * 3. In-composer Quick Slots (`modelLoadouts` Slot 1)
 */
export function effectiveDefaultSlot(
  prefs: Pick<Partial<Prefs>, "favouriteModelSlots" | "favouriteSlots">,
  loadoutSlot1: ModelLoadoutSlot | null = getModelLoadoutSlot(1),
): ResolvedDefaultSlot | null {
  const slot = resolveSlotAt(0, prefs, [loadoutSlot1]);
  return slot ? { agent: slot.agent, model: slot.model, effort: slot.effort } : null;
}

/**
 * Build the 5-slot + defaultLaunch payload written to `$TERMINALX_HOME/model-loadouts.json`
 * so mobile RPC (`sessions.options` and `models.loadouts`) observes desktop's defaults.
 */
export function buildModelLoadoutsPayload(
  prefs: Pick<Prefs, "favouriteModelSlots" | "favouriteSlots" | "lastAgent" | "lastAgentChosen" | "lastModel" | "lastEffort">,
  loadoutSlots: readonly (ModelLoadoutSlot | null)[] = getModelLoadoutSlots(),
): ModelLoadoutsSyncPayload {
  const slots: (PersistedLoadoutSlotPayload | null)[] = Array.from(
    { length: LOADOUT_SLOT_COUNT },
    (_, idx) => resolveSlotAt(idx, prefs, loadoutSlots),
  );

  const chosen = slots[0];
  if (chosen) {
    return {
      slots,
      defaultLaunch: { agent: chosen.agent, model: chosen.model, effort: chosen.effort },
    };
  }

  const hasSavedChoice =
    prefs.lastAgentChosen ||
    Boolean(prefs.lastModel[prefs.lastAgent]) ||
    Boolean(prefs.lastEffort[prefs.lastAgent]);
  const defaultLaunch: PersistedDefaultLaunchPayload | null = hasSavedChoice && prefs.lastAgent
    ? {
        agent: prefs.lastAgent,
        model: prefs.lastModel[prefs.lastAgent] || null,
        effort: prefs.lastEffort[prefs.lastAgent] || null,
      }
    : null;

  return { slots, defaultLaunch };
}

/**
 * Subscribe once on desktop startup to mirror model slots and launch defaults
 * to `$TERMINALX_HOME/model-loadouts.json` in strict order, coalescing rapid
 * updates and skipping unrelated preference writes.
 */
export function startDesktopModelDefaultsSync(
  save: (payload: ModelLoadoutsSyncPayload) => Promise<unknown> = (payload) =>
    invoke("save_model_loadouts", { slots: payload.slots, defaultLaunch: payload.defaultLaunch }),
  forceInTest = false,
): () => void {
  if (!forceInTest && (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window))) {
    return () => {};
  }

  let disposed = false;
  let lastSerialized: string | null = null;
  let inFlight = false;
  let queued: { serialized: string; payload: ModelLoadoutsSyncPayload } | null = null;

  const flush = () => {
    if (disposed || inFlight || !queued) return;
    const next = queued;
    queued = null;
    inFlight = true;
    let run: Promise<unknown>;
    try {
      run = Promise.resolve(save(next.payload));
    } catch (error) {
      run = Promise.reject(error);
    }
    void run
      .then(() => {
        lastSerialized = next.serialized;
      })
      .catch(() => {
        // Leave lastSerialized untouched so the next change retries persistence.
      })
      .finally(() => {
        inFlight = false;
        flush();
      });
  };

  const schedule = () => {
    if (disposed) return;
    const payload = buildModelLoadoutsPayload(getPrefs(), getModelLoadoutSlots());
    const serialized = JSON.stringify(payload);
    if (serialized === lastSerialized && !queued) return;
    if (queued?.serialized === serialized) return;
    queued = { serialized, payload };
    flush();
  };

  schedule();
  const stopPrefs = subscribePrefs(schedule);
  const stopLoadouts = subscribeModelLoadouts(schedule);
  return () => {
    disposed = true;
    queued = null;
    stopPrefs();
    stopLoadouts();
  };
}
