import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@/lib/api";
import { localVmRequest } from "@/lib/localVm";
import { computerKey, type ComputerCapability, type ComputerEntry, type ComputerInventory, type ComputerTarget } from "@/types/computer";

export function useComputerInventory(active: boolean) {
  const [inventory, setInventory] = useState<ComputerInventory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try { const value = await localVmRequest("computer.inventory", {}); if (request === sequence.current) { setInventory(value); setError(null); } }
    catch (error) { if (request === sequence.current) { setInventory(null); setError(errorMessage(error)); } }
  }, []);
  useEffect(() => { if (active) void refresh(); return () => { sequence.current++; }; }, [active, refresh]);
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
    <select className="tx-field h-8 w-full rounded-[10px] bg-background px-2.5 text-body text-foreground outline-none disabled:opacity-60" value={key} disabled={disabled} onChange={(event) => onChange(entries.find((entry) => computerKey(entry.target) === event.target.value)?.target ?? null)}>
      <option value="">Choose where it runs</option>
      {missing ? <option value={key}>The one you chose is gone. Choose again</option> : null}
      {entries.map((entry) => <option key={computerKey(entry.target)} value={computerKey(entry.target)} disabled={!!capability && !entry.capabilities.includes(capability)}>
        {entry.name}{capability && !entry.capabilities.includes(capability) ? " · can’t do this" : ""}
      </option>)}
    </select>
  </label>;
}
