import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { setKeepUpToDate, useMachineUpdateEntry, type MachineVersionView } from "@/lib/machineUpdate";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { MachineUpdateStatus, PairedMachine } from "@/types/machines";
import { UpdateButton, progressText, updateFailureText, useUpdateAction } from "./MachineUpdate";
import { OldServerCopy } from "./MachineOldCopy";
import { pageCard, pageHeading } from "./MachinePageAgents";

/** Where a server stands with its version, in one sentence. */
export function keepUpToDateText(name: string, status: MachineUpdateStatus): string {
  const running = progressText(status.progress);
  if (running) return `${running}.`;
  if (status.waits === "foreign") return `TerminalX on ${name} cannot be updated from here, the way it is set up. Update it the way it was installed.`;
  if (status.waits === "failed") return updateFailureText(name, status) ?? "The last update did not finish.";
  if (status.available) {
    const ready = `TerminalX ${status.available.version} is ready.`;
    if (status.auto !== "on") return `${name} runs ${status.current}. ${ready}`;
    return status.waits === "work" ? `${ready} ${name} installs it when the work there has ended.` : `${ready} ${name} installs it by itself soon.`;
  }
  if (status.waits === "unreachable") return `${name} runs ${status.current}. It could not look for a newer version: nobody answered.`;
  if (status.checkedAt == null) return `${name} runs ${status.current}. It has not looked for a newer version yet.`;
  return `${name} runs ${status.current}, the newest version for servers.`;
}

/**
 * A server's own updates on its page (#2149): where it stands, what it waits
 * for, and whether it installs newer versions by itself. One from before this
 * setting is asked about once, here. A computer with the app updates with the
 * app, and a runtime that does not tell gets no section: nothing is claimed.
 */
export function MachineKeepUpToDate({ machineId, view }: { machineId: string; view: MachineVersionView }) {
  const { status, requesting, error } = useMachineUpdateEntry(machineId);
  const action = useUpdateAction(machineId, view);
  const name = view.machine?.name ?? "This server";
  const client = view.client;
  if (!client || !status || status.method === "app" || !status.auto) return null;
  const mayChange = status.method === "installer" && !!view.granted?.includes("machine/10") && client.connection.state === "connected" && client.connection.authority === "manage";
  const choose = (on: boolean) => void setKeepUpToDate(machineId, client, on, name);
  const work = status.waits === "work" ? [...new Map([...status.blockers, ...status.atWork].map((item) => [item.id, item])).values()] : [];
  const explained = "It installs new versions of TerminalX by itself, only while no agent works and nothing else runs there.";
  // The version banner above has the button when it shows.
  const offersUpdate = !view.gap && !view.newer && !!status.available;
  return (
    <section className="grid gap-2.5" data-testid="machine-keep-up-to-date" aria-label="Updates">
      <h3 className={pageHeading}>Updates</h3>
      <div className={`${pageCard} grid gap-3 px-3.5 py-3 text-xs`}>
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="min-w-0 flex-1 text-foreground">{keepUpToDateText(name, status)}</p>
          {offersUpdate && <UpdateButton action={action} variant="outline" />}
        </div>
        {work.length > 0 && (
          <ul aria-label="It waits for" className="grid list-disc gap-0.5 pl-4 text-muted-foreground">
            {work.map((item) => <li key={item.id}>{item.title}</li>)}
          </ul>
        )}
        {status.method === "installer" && status.auto === "neverAsked" && mayChange && (
          <div role="group" aria-label={`Should ${name} keep itself up to date?`} className="grid gap-2 border-t border-hairline pt-3">
            <div>
              <div className="font-medium text-foreground">Should {name} keep itself up to date?</div>
              <p className="mt-0.5 text-muted-foreground">{explained}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="accent" disabled={requesting} onClick={() => choose(true)}>Keep it up to date</Button>
              <Button size="sm" variant="outline" disabled={requesting} onClick={() => choose(false)}>No, I update it myself</Button>
            </div>
          </div>
        )}
        {status.method === "installer" && status.auto !== "neverAsked" && (
          <div className="flex items-center gap-3 border-t border-hairline pt-3">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground">Keep itself up to date{mayChange ? "" : status.auto === "on" ? ": on" : ": off"}</div>
              <p className="mt-0.5 text-muted-foreground">{explained}</p>
            </div>
            {mayChange && <Switch aria-label={`Let ${name} keep itself up to date`} checked={status.auto === "on"} disabled={requesting} onCheckedChange={choose} />}
          </div>
        )}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </div>
    </section>
  );
}

/** The same place for a server an earlier version of the app set up: it cannot update itself, and is asked about. */
export function MachineOldCopy({ machine, client }: { machine: PairedMachine; client: WorkspaceRpcClient | null }) {
  return (
    <section className="grid gap-2.5" data-testid="machine-old-copy" aria-label="Updates">
      <h3 className={pageHeading}>Updates</h3>
      <div className={`${pageCard} px-3.5 py-3`}>
        <OldServerCopy machine={machine} client={async () => client} />
      </div>
    </section>
  );
}
