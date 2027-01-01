import { useCallback, useEffect, useSyncExternalStore } from "react";
import { errorMessage } from "@/lib/api";
import { localVmRequest } from "@/lib/localVm";
import { computerKey, type ComputerCapability, type ComputerEntry, type ComputerInventory, type ComputerTarget } from "@/types/computer";

const INVENTORY_TTL_MS = 5_000;

interface InventorySnapshot {
  inventory: ComputerInventory | null;
  error: string | null;
}

const EMPTY_INVENTORY: InventorySnapshot = { inventory: null, error: null };

let snapshot: InventorySnapshot = EMPTY_INVENTORY;
let cachedAt = 0;
let inFlight: Promise<void> | null = null;
let epoch = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function fetchInventory(force: boolean): Promise<void> {
  if (inFlight) return inFlight;
  if (!force && cachedAt > 0 && Date.now() - cachedAt < INVENTORY_TTL_MS) {
    return Promise.resolve();
  }
  const requestEpoch = epoch;
  inFlight = localVmRequest("computer.inventory", {})
    .then((value) => {
      if (requestEpoch !== epoch) return;
      cachedAt = Date.now();
      snapshot = { inventory: value, error: null };
      notify();
    })
    .catch((error) => {
      if (requestEpoch !== epoch) return;
      cachedAt = 0;
      snapshot = { inventory: null, error: errorMessage(error) };
      notify();
    })
    .finally(() => {
      if (requestEpoch === epoch) inFlight = null;
    });
  return inFlight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      epoch++;
      inFlight = null;
      cachedAt = 0;
      snapshot = EMPTY_INVENTORY;
    }
  };
}

const getSnapshot = () => snapshot;

export function useComputerInventory(active: boolean) {
  const { inventory, error } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const refresh = useCallback(() => fetchInventory(true), []);
  useEffect(() => {
    if (active) void fetchInventory(false);
  }, [active]);
  return { inventory, error, refresh };
}

/** The value includes the generation: a replacement never inherits a selection. */
export function EnvironmentPicker({ entries, value, onChange, capability, disabled = false }: {
  entries: ComputerEntry[]; value: ComputerTarget | null; onChange: (target: ComputerTarget | null) => void;
  capability?: ComputerCapability; disabled?: boolean;
}) {
  const key = value ? computerKey(value) : "";
  const missing = !!value && !entries.some((entry) => computerKey(entry.target) === key);
  return <label className="block space-y-1 text-body"><span className="text-muted-foreground">Environment</span>
    <select className="tx-field h-8 w-full rounded-lg bg-background px-2.5 text-body text-foreground outline-none disabled:opacity-60" value={key} disabled={disabled} onChange={(event) => onChange(entries.find((entry) => computerKey(entry.target) === event.target.value)?.target ?? null)}>
      <option value="">Choose where it runs</option>
      {missing ? <option value={key}>The one you chose is gone. Choose again</option> : null}
      {entries.map((entry) => <option key={computerKey(entry.target)} value={computerKey(entry.target)} disabled={!!capability && !entry.capabilities.includes(capability)}>
        {entry.name}{capability && !entry.capabilities.includes(capability) ? " · can’t do this" : ""}
      </option>)}
    </select>
  </label>;
}
