import { useEffect, useState } from "react";
import { thisComputer } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { machineConnection, refreshPairedMachines, useMachineConnections } from "@/lib/machineConnections";
import { machinePhones, removeMachinePhones, type MachinePhone } from "@/lib/machinePhonePairing";
import { machinesApi } from "@/lib/machines";
import type { PairedMachine } from "@/types/machines";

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
        const ended = await removeMachinePhones(connectionId);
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
        <DialogHeader>
          <DialogTitle className="pe-8 text-heading font-semibold break-words">Remove {machine.name}?</DialogTitle>
          <DialogDescription className="grid gap-2 text-support text-muted-foreground">
            <span>It leaves your list, and {thisComputer} can no longer reach it. Pair it again to bring it back.</span>
            <span>Its sessions stay there and keep running. {phonesToo && mine.length > 0 ? `Only the ${mine.length === 1 ? "phone" : "phones"} below ${mine.length === 1 ? "is" : "are"} removed there.` : "Nothing on it is changed or deleted."}</span>
          </DialogDescription>
        </DialogHeader>
        {mine.length > 0 && (
          <div className="grid gap-2 text-support text-muted-foreground" data-testid="remove-machine-phones">
            <p>
              You let {mine.length === 1 ? "a phone" : `${mine.length} phones`} in to {machine.name} from here: {mine.map((phone) => phone.label).join(", ")}. {mine.length === 1 ? "It stays" : "They stay"} unless you remove {mine.length === 1 ? "it" : "them"} too.
            </p>
            <Checkbox label="Remove its phones too" checked={phonesToo} disabled={busy} onChange={setPhonesToo} className="text-body text-foreground">
              {mine.length === 1 ? "Remove this phone too" : "Remove these phones too"}
            </Checkbox>
          </div>
        )}
        {unknown.length > 0 && (
          <p className="mt-3 text-support text-muted-foreground" data-testid="remove-machine-unknown-phones">
            Not known where {unknown.length === 1 ? "it was" : "they were"} let in from: {unknown.map((phone) => phone.label).join(", ")}. {unknown.length === 1 ? "It stays." : "They stay."}
          </p>
        )}
        {outOfReach && (
          <p className="mt-3 text-support text-muted-foreground" data-testid="remove-machine-phones-unreachable">
            {machine.name} cannot be asked about its phones now. Any phone you let in to it stays. To remove one later, run <code className="font-mono">~/.terminalx/current/terminalx-serve devices</code> on {machine.name}.
          </p>
        )}
        {error && <p role="alert" className="mt-3 text-body text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={() => void remove()}>Remove</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
