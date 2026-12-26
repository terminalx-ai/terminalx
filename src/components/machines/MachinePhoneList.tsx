import { useCallback, useEffect, useState } from "react";
import { Smartphone } from "@/icons";
import { Button } from "@/components/ui/button";
import { errorMessage, type CloudWorkspaceConnection } from "@/lib/api";
import { machinePhones, mayRemovePhone, removeMachinePhones, type MachinePhone } from "@/lib/machinePhonePairing";
import { thisComputer } from "@/lib/platform";

function origin(phone: MachinePhone, name: string): string {
  switch (phone.from) {
    case "you":
      return `Let in from ${thisComputer}`;
    case "here":
      return `Let in on ${name} itself`;
    case "computer":
      return `Let in from ${phone.computer ?? "another computer"}`;
    case "gone":
      return `Let in from ${phone.computer ?? "a computer"}, which is no longer paired with ${name}`;
    default:
      return "Not known where it was let in from";
  }
}

/**
 * The phones that may reach a server, and where each was let in from
 * (`machine/11`). This computer may put out its own, and those of a computer
 * that is no longer paired; the app asks natively. Read again whenever
 * `readAgain` changes: the window that pairs one opened or closed.
 */
export function MachinePhoneList({ name, connection, readAgain }: { name: string; connection: CloudWorkspaceConnection | null; readAgain: boolean }) {
  const [phones, setPhones] = useState<MachinePhone[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const connectionId = connection?.connectionId?.() ?? null;
  const read = useCallback(async () => (connectionId ? machinePhones(connectionId) : []), [connectionId]);
  useEffect(() => {
    let live = true;
    read().then(
      (listed) => {
        if (!live) return;
        setPhones(listed);
        setError(null);
      },
      (reason) => live && setError(errorMessage(reason)),
    );
    return () => {
      live = false;
    };
  }, [read, readAgain]);
  const remove = async (phone: MachinePhone) => {
    if (!connectionId) return;
    setBusy(phone.id);
    setError(null);
    try {
      const ended = await removeMachinePhones(connectionId, phone.id);
      if (!ended.agreed) return;
      setPhones(await read());
      if (ended.left.length > 0) setError(`${ended.left.join(", ")} could not be removed and can still reach ${name}.`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(null);
    }
  };
  if (!phones.length && !error) return null;
  return (
    <div data-testid="machine-phones">
      {phones.length > 0 && (
        <ul className="divide-y divide-hairline" aria-label={`Phones that can reach ${name}`}>
          {phones.map((phone) => (
            <li key={phone.id} className="flex items-center gap-3 px-3.5 py-2.5" data-testid="machine-phone" data-from={phone.from}>
              <span className="grid size-8 shrink-0 place-items-center">
                <Smartphone className="size-4 text-muted-foreground" aria-hidden />
              </span>
              <div className="min-w-0 flex-1 text-xs">
                <div className="truncate font-medium text-foreground">{phone.label}</div>
                <div className="text-muted-foreground">{origin(phone, name)}</div>
              </div>
              {mayRemovePhone(phone) && (
                <Button size="sm" variant="ghost" className="shrink-0 text-destructive hover:text-destructive" disabled={busy !== null} aria-label={`Remove ${phone.label} from ${name}`} onClick={() => void remove(phone)}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="px-3.5 py-2.5 text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
