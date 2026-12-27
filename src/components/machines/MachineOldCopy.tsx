import { useEffect, useRef, useState } from "react";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { bringUpOldCopy, hasMore, isNotNow, lookForOldCopy, sayNotNow, useOldCopy, wayText, workThereNow, type WorkThere } from "@/lib/oldServerCopy";
import type { ServerLooked } from "@/lib/sshFleet";
import type { PairedMachine } from "@/types/machines";
import { sectionLabel } from "./machineText";

type Asking = { looked: ServerLooked; work: WorkThere | null };

/**
 * A server set up by an earlier version of this app: what that means, and the
 * offer to bring it up to date. Looks at the server once by itself, which
 * changes nothing there; `fresh` looks anew when it appears. `onNotNow` is
 * what goes on after a no.
 */
export function OldServerCopy({ machine, client, fresh = false, onNotNow }: { machine: PairedMachine; client: () => Promise<WorkspaceRpcClient | null>; fresh?: boolean; onNotNow?: () => void }) {
  const copy = useOldCopy(machine.machineId);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [preparing, setPreparing] = useState(false);
  const name = machine.name;
  const lookAnew = useRef(fresh);
  useEffect(() => {
    void lookForOldCopy(machine, lookAnew.current);
    lookAnew.current = false;
  }, [machine]);

  const ask = async (looked: ServerLooked) => {
    setPreparing(true);
    const work = await workThereNow(await client().catch(() => null));
    setPreparing(false);
    setAsking({ looked, work });
  };
  const confirm = async ({ looked, work }: Asking) => {
    // Work that began while the question stood is named before it is ended.
    setPreparing(true);
    const now = await workThereNow(await client().catch(() => null));
    setPreparing(false);
    if (now ? hasMore(now, work) : work) return setAsking({ looked, work: now });
    setAsking(null);
    await bringUpOldCopy(machine, looked, true);
  };

  if (copy.phase === "unknown" || copy.phase === "looking") {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <ProcessingMark size="icon" tone="current" decorative />
        Looking at how TerminalX is set up on {name}…
      </p>
    );
  }
  if (copy.phase === "working") {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-foreground">
        <ProcessingMark size="icon" tone="current" decorative />
        {`Bringing ${name} to TerminalX ${copy.version}. This takes a minute or two; the connection comes back by itself.${copy.stops ? "" : " Agents and terminals there go on."}`}
      </p>
    );
  }
  const notNow = () => {
    sayNotNow(machine.machineId);
    onNotNow?.();
  };
  if (copy.phase === "waits") {
    return (
      <div role="group" aria-label={`End what runs on ${name}?`} className="grid gap-2 text-xs">
        <div>
          <div className="font-medium text-foreground">TerminalX {copy.version} is ready on {name}, and nothing was ended.</div>
          <p className="mt-0.5 text-muted-foreground">Something runs there that the new version cannot take along. When that has ended, press again; or end it now.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {onNotNow && <Button size="sm" variant="outline" disabled={preparing} onClick={notNow}>Not now</Button>}
          <Button size="sm" variant="outline" disabled={preparing} onClick={() => void bringUpOldCopy(machine, copy.looked, false)}>Try again</Button>
          <Button size="sm" variant="outline" disabled={preparing} onClick={() => void ask(copy.looked)}>End it now…</Button>
        </div>
        {asking && <BringUpConfirm name={name} asking={asking} busy={preparing} onCancel={() => setAsking(null)} onConfirm={() => void confirm(asking)} />}
      </div>
    );
  }
  const text = copy.phase === "ended" ? copy.text : wayText(name, copy.looked.way, copy.looked.noVersion);
  if (text) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <p role="status" className="min-w-0 flex-1 break-words text-foreground">{text}</p>
        {!(copy.phase === "ended" && copy.good) && (
          <Button size="sm" variant="outline" onClick={() => void lookForOldCopy(machine, true)}>Look again</Button>
        )}
      </div>
    );
  }
  if (copy.phase !== "looked") return null;
  const { looked } = copy;
  return (
    <div role="group" aria-label={`Bring ${name} up to date?`} className="grid gap-2 text-xs">
      <div>
        <div className="font-medium text-foreground">{name} was set up by an earlier version of this app.</div>
        <p className="mt-0.5 text-muted-foreground">It cannot update itself that way, and after a restart it is only back when you connect. Bring it to TerminalX {looked.newest}? Agents and terminals there go on, and nothing is ended without asking you.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {onNotNow && <Button size="sm" variant="outline" disabled={preparing} onClick={notNow}>Not now</Button>}
        <Button size="sm" variant="outline" disabled={preparing} onClick={() => void bringUpOldCopy(machine, looked, false)}>Bring it up to date</Button>
      </div>
    </div>
  );
}

const count = (many: number, one: string, more: string) => (many === 1 ? `1 ${one}` : `${many} ${more}`);

/** "This ends 2 chats at work and 1 terminal"; null when nothing runs there. */
export function endsText({ chats, terminals }: WorkThere): string | null {
  const parts = [chats.length ? count(chats.length, "chat at work", "chats at work") : null, terminals.length ? count(terminals.length, "terminal", "terminals") : null].filter(Boolean);
  return parts.length ? `This ends ${parts.join(" and ")}` : null;
}

function BringUpConfirm({ name, asking, busy, onCancel, onConfirm }: { name: string; asking: Asking; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const { work } = asking;
  const ends = work && endsText(work);
  const quiet = !!work && !ends;
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent
        width="max-w-[480px]"
        data-testid="old-copy-confirm"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogTitle className="text-sm font-semibold leading-6">Bring {name} to TerminalX {asking.looked.newest}?</DialogTitle>
        <DialogDescription className="mt-1 text-xs leading-[19px] text-muted-foreground">
          TerminalX on {name} is stopped and started again as a service. Its chats stay. If the new version does not come up, the earlier one is started again.
        </DialogDescription>
        <section className="mt-4 grid gap-1.5" aria-label="What this ends">
          <div className={sectionLabel}>{ends ?? "What this ends"}</div>
          {!work ? (
            <p className="text-xs text-warning">{name} did not say what runs there now. Whatever works there is cut off, and open terminals close.</p>
          ) : quiet ? (
            <p className="text-xs">Nothing: no chat is at work, and no terminal is open.</p>
          ) : (
            <ul className="grid max-h-48 gap-1 overflow-y-auto text-xs">
              {[...work.chats, ...work.terminals].map((title, index) => (
                <li key={index} className="break-words">{title}</li>
              ))}
            </ul>
          )}
        </section>
        {!!work?.others.length && (
          <section className="mt-4 grid gap-1.5" aria-label="Also connected">
            <div className={sectionLabel}>Also connected</div>
            <ul className="grid gap-1 text-xs">
              {work.others.map((other) => (
                <li key={other.id} className="break-words">{other.label}</li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">They lose {name} for that time, and reconnect by themselves.</p>
          </section>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button ref={cancel} size="sm" variant="outline" onClick={onCancel}>Not now</Button>
          <Button size="sm" variant={quiet ? "accent" : "outline"} disabled={busy} onClick={onConfirm}>
            {quiet ? "Update" : ends ? "End them and update" : "Update all the same"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Whether Connect asks about it by itself: an old copy goes on there, and nobody said "Not now" for this server. */
export function asksAtConnect(machine: PairedMachine | null, oldCopy: boolean): boolean {
  return !!machine?.ssh && oldCopy && !isNotNow(machine.machineId);
}
