import { useEffect, useState } from "react";
import { thisComputer } from "@/lib/platform";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { machineConnection, refreshPairedMachines, useMachineConnections } from "@/lib/machineConnections";
import { machinePhones, removeMachinePhones, type MachinePhone } from "@/lib/machinePhonePairing";
import { machinesApi } from "@/lib/machines";
import type { PairedMachine } from "@/types/machines";
import { soft } from "./machineText";

/** The machine's connection, for asking about its phones (`machine/11`). */
function usePhoneRoad(machine: PairedMachine | null): { connectionId: string | null; reached: boolean; serves: boolean } {
  const store = useMachineConnections();
  if (!machine) return { connectionId: null, reached: false, serves: false };
  const { connection } = machineConnection(store, machine.machineId);
  const live = connection?.client.connection;
  if (live?.state !== "connected") return { connectionId: null, reached: false, serves: false };
  // A server too old to say has let no phone in from here.
  return { connectionId: connection?.connectionId?.() ?? null, reached: true, serves: live.capabilities.includes("machine/11") && live.authority === "manage" };
}

/**
 * Remove a machine: its sidebar section and its credential go. Nothing on the
 * machine changes; its sessions keep running there.
 */
export function RemoveMachineDialog({ machine, onClose, onRemoved }: { machine: PairedMachine | null; onClose: () => void; /** After it is removed; else `onClose`. */ onRemoved?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    setBusy(false);
  }, [machine]);
  const { connectionId, reached, serves } = usePhoneRoad(machine);
  const [phones, setPhones] = useState<MachinePhone[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [phonesToo, setPhonesToo] = useState(false);
  useEffect(() => {
    setPhones(null);
    setUnread(false);
    setPhonesToo(false);
    if (!connectionId || !serves) return;
    let live = true;
    machinePhones(connectionId).then(
      (listed) => live && setPhones(listed),
      () => live && setUnread(true),
    );
    return () => {
      live = false;
    };
  }, [machine?.machineId, connectionId, serves]);
  if (!machine) return null;
  const mine = phones?.filter((phone) => phone.from === "you") ?? [];
  const unknown = phones?.filter((phone) => phone.from === "unknown") ?? [];
  // A server alone: a computer with a window looks after its phones itself.
  const outOfReach = machine.hasWindow === false && (!reached || unread);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      // Before this computer forgets how to reach it.
      if (phonesToo && mine.length > 0 && connectionId) {
        const ended = await removeMachinePhones(connectionId, machine.name);
        if (!ended.agreed) {
          setBusy(false);
          return;
        }
        if (ended.left.length > 0) {
          setPhonesToo(false);
          setPhones(await machinePhones(connectionId).catch(() => phones));
          throw new Error(`${ended.left.join(", ")} could not be removed and can still reach ${machine.name}. ${machine.name} itself is not removed yet.`);
        }
      }
      await machinesApi.remove(machine.machineId);
      await refreshPairedMachines();
      (onRemoved ?? onClose)();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent width="max-w-[440px]" data-testid="remove-machine">
        <DialogTitle className="text-sm font-semibold">Remove {machine.name}?</DialogTitle>
        <DialogDescription className={cn(soft, "grid gap-2")}>
          <span>{machine.name} leaves the sidebar, and {thisComputer} forgets its credential. To operate it again, pair it again.</span>
          <span>Sessions on {machine.name} stay there and keep running. {phonesToo && mine.length > 0 ? `Only the ${mine.length === 1 ? "phone" : "phones"} named below ${mine.length === 1 ? "is" : "are"} removed there.` : `Nothing on ${machine.name} is changed or deleted.`}</span>
        </DialogDescription>
        {mine.length > 0 && (
          <div className="mt-3 grid gap-2 rounded-lg border border-hairline bg-well px-3.5 py-3 text-xs" data-testid="remove-machine-phones">
            <p className="text-foreground">
              You let {mine.length === 1 ? "a phone" : `${mine.length} phones`} in to {machine.name} from here: {mine.map((phone) => phone.label).join(", ")}. {mine.length === 1 ? "It stays" : "They stay"} unless you remove {mine.length === 1 ? "it" : "them"} too.
            </p>
            <Checkbox label="Remove its phones too" checked={phonesToo} disabled={busy} onChange={setPhonesToo} className="text-xs">
              {mine.length === 1 ? "Remove this phone too" : "Remove these phones too"}
            </Checkbox>
          </div>
        )}
        {unknown.length > 0 && (
          <p className="mt-3 text-xs text-muted-foreground" data-testid="remove-machine-unknown-phones">
            Not known where {unknown.length === 1 ? "it was" : "they were"} let in from: {unknown.map((phone) => phone.label).join(", ")}. {unknown.length === 1 ? "It stays." : "They stay."}
          </p>
        )}
        {outOfReach && (
          <p className="mt-3 text-xs text-muted-foreground" data-testid="remove-machine-phones-unreachable">
            {machine.name} cannot be asked about its phones now. Any phone you let in to it stays. To remove one later, run <code className="font-mono">~/.terminalx/current/terminalx-serve devices</code> on {machine.name}.
          </p>
        )}
        {error && <p role="alert" className="mt-3 text-xs text-destructive">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="destructive" size="sm" disabled={busy} onClick={() => void remove()}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} Remove
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
