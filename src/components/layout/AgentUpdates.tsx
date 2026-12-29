import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowDownToLine, Check, CircleAlert, CircleCheck, Copy, Package, SquareTerminal, X } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { SetupRun } from "@/components/session/AgentSetup";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { WithTooltip } from "@/components/ui/tooltip";
import {
  availableUpdates,
  closeAgentUpdateDialog,
  dismissAgentUpdates,
  openAgentUpdateDialog,
  retryAgentUpdate,
  updateAgentInTerminal,
  updateAgentNow,
  updateAgents,
  useAgentUpdates,
  waitsForTabs,
  type AgentRelease,
  type AgentUpdateRun,
  type AgentUpdatesSnapshot,
} from "@/lib/agentUpdates";
import { setupActive, useAgentSetupFlow, useAgentSetupFlows } from "@/lib/agentSetupFlow";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { showError } from "@/lib/errorToasts";
import { noticesDeferred, subscribeNoticeDeferral } from "@/lib/noticeDeferral";
import { usePrefs } from "@/lib/prefs";
import { useSessionStore } from "@/lib/sessions";
import { openSettingRow } from "@/lib/settingsLinks";

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const NEW_TABS = "New tabs start on the new version. Open tabs keep theirs until you restart them.";

/** One agent of the list: what there is to update, or how its update goes. */
interface Item { release: AgentRelease; run: AgentUpdateRun | null }

/** What is on offer and what was asked for, each agent once, in the agents' own order. */
function itemsOf(snapshot: AgentUpdatesSnapshot): Item[] {
  const runs = new Map(snapshot.runs.map((run) => [run.release.harness, run]));
  const offered = new Set(availableUpdates(snapshot).map((update) => update.harness));
  const items = snapshot.releases
    .filter((release) => runs.has(release.harness) || offered.has(release.harness))
    .map((release) => ({ release: runs.get(release.harness)?.release ?? release, run: runs.get(release.harness) ?? null }));
  const listed = new Set(items.map((item) => item.release.harness));
  return [...items, ...snapshot.runs.filter((run) => !listed.has(run.release.harness)).map((run) => ({ release: run.release, run }))];
}

/** The agents Update all starts: not one that runs already, nor one that needs a terminal. */
function startable(items: readonly Item[]): string[] {
  return items.filter(({ release, run }) => release.offer?.action === "run" && (!run || run.phase === "failed")).map(({ release }) => release.harness);
}

function UpdateAll({ items, size = "sm" }: { items: readonly Item[]; size?: "sm" | "xs" }) {
  const ready = startable(items);
  if (ready.length < 2) return null;
  return <Button size={size} variant="accent" onClick={() => updateAgents(ready)}>Update all</Button>;
}

function Versions({ release }: { release: AgentRelease }) {
  return (
    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
      {release.installed} <span aria-hidden>→</span><span className="sr-only">to</span> <span className="font-medium text-foreground">{release.latest}</span>
    </span>
  );
}

function CommandLine({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <div className="mt-1.5 flex min-w-0 items-center gap-1.5 rounded-md bg-surface-terminal py-0.5 pl-2.5 pr-1 hairline">
      <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground" title={command}>{command}</code>
      <Button size="icon-xs" variant="ghost" aria-label={copied ? "Copied" : "Copy command"} onClick={() => void copyText(command).then(() => setCopied(true), (error) => showError("Couldn’t copy the command", error))}>
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}

function Row({ item: { release, run }, className }: { item: Item; className?: string }) {
  const { harness, name, offer } = release;
  const setup = useAgentSetupFlow(harness);
  const inTerminal = setupActive(setup) && setup.step === "update";
  const waits = run ? waitsForTabs(run) : 0;
  let end;
  let note = null;
  if (run?.phase === "done") {
    end = <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground"><Check aria-hidden className="size-3.5 text-add" /><span className="sr-only">Updated to</span>{run.version}</span>;
  } else if (run?.phase === "failed") {
    end = <Button size="xs" variant="outline" aria-label={`Try updating ${name} again`} onClick={() => retryAgentUpdate(release)}>Try again</Button>;
    note = <p role="alert" className="break-words">{run.reason}</p>;
  } else if (run?.phase === "running") {
    end = <>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{release.latest}</span>
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"><ProcessingMark tone="current" decorative className="size-3 text-info" />Installing</span>
    </>;
    note = <p className="truncate font-mono text-2xs">{run.line ?? offer?.command}</p>;
  } else if (run?.phase === "queued" && waits > 0) {
    end = <Button size="xs" variant="outline" aria-label={`Update ${name} now`} onClick={() => updateAgentNow(harness)}>Update now</Button>;
    note = <p>Starts when {plural(waits, "tab")} {waits === 1 ? "finishes its turn" : "finish their turns"}. This install replaces files {waits === 1 ? "the tab is" : "the tabs are"} using.</p>;
  } else if (run?.phase === "queued") {
    end = <>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{release.latest}</span>
      <span className="shrink-0 text-xs text-faint">Waiting</span>
    </>;
  } else if (offer?.action === "terminal") {
    end = <>
      <Versions release={release} />
      <Button size="xs" variant="outline" aria-label={inTerminal ? `Show ${name}’s update` : `Update ${name} in a terminal`} onClick={() => {
        if (!inTerminal) updateAgentInTerminal(harness);
        openAgentUpdateDialog({ kind: "terminal", harness });
      }}>{inTerminal ? "Show terminal" : "Run in terminal"}</Button>
    </>;
    note = <>
      <p>{offer.installedWith === "npm" ? "npm’s folder belongs to another user, so it asks for your password." : `Installed with ${offer.installedWith}, which updates it.`}</p>
      <CommandLine command={offer.command} />
    </>;
  } else {
    end = <>
      <Versions release={release} />
      <Button size="xs" variant="outline" aria-label={`Update ${name}`} onClick={() => updateAgents([harness])}>Update</Button>
    </>;
  }
  return (
    <li className={cn("px-3", className)} data-agent-update={harness}>
      <div className="flex min-h-10 items-center gap-2.5 text-sm">
        <AgentMark id={harness} className="size-4" decorative />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        {end}
      </div>
      {note && <div className="-mt-1 pb-2.5 pl-6.5 text-xs leading-relaxed text-muted-foreground">{note}</div>}
    </li>
  );
}

export function AgentUpdateRows({ items, rowClassName }: { items: readonly Item[]; rowClassName?: string }) {
  return <ul className="divide-y divide-hairline">{items.map((item) => <Row key={item.release.harness} item={item} className={rowClassName} />)}</ul>;
}

/** The card's icon, title and line of text for what it shows. */
function headline(items: readonly Item[], runs: readonly AgentUpdateRun[]) {
  const done = runs.filter((run) => run.phase === "done");
  const failed = runs.filter((run) => run.phase === "failed");
  const left = runs.length - done.length - failed.length;
  const only = runs.length === 1 ? runs[0].release : null;
  if (left > 0) {
    return {
      icon: <ProcessingMark size="icon" tone="current" decorative className="mt-0.5 shrink-0 text-info" />,
      title: only ? `Updating ${only.name}` : `Updating agents, ${done.length + failed.length} of ${runs.length} done`,
      text: "You can keep working. Updates go on when this card is closed.",
    };
  }
  if (failed.length > 0) {
    return {
      icon: <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />,
      title: only ? `${only.name} wasn’t updated` : done.length ? `${plural(done.length, "agent")} updated, ${failed.length} ${failed.length === 1 ? "wasn’t" : "weren’t"}` : `${plural(failed.length, "agent")} weren’t updated`,
      text: null,
    };
  }
  if (done.length > 0) {
    const open = done.reduce((sum, run) => sum + (run.phase === "done" ? run.openTabs : 0), 0);
    return {
      icon: <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-add" />,
      title: only ? `${only.name} updated` : `${plural(done.length, "agent")} updated`,
      text: open > 0 ? `${plural(open, "open tab")} still ${open === 1 ? "runs" : "run"} the old version until you restart ${open === 1 ? "it" : "them"}.` : "New tabs start on the new version.",
    };
  }
  const single = items.length === 1 ? items[0].release : null;
  return {
    icon: <ArrowDownToLine aria-hidden className="mt-0.5 size-4 shrink-0 text-accent" />,
    title: single ? `${single.name} ${single.latest} is available` : `${items.length} agent updates available`,
    text: single ? `You have ${single.installed}. ${NEW_TABS}` : NEW_TABS,
  };
}

/** The card in the bottom-right deck: which agents have a new release, and how updating them goes. */
export function AgentUpdatesCard() {
  const snapshot = useAgentUpdates();
  // It waits while the reader has a question to answer: the corner can reach over an approval's buttons.
  const deferred = useSyncExternalStore(subscribeNoticeDeferral, noticesDeferred);
  const { runs } = snapshot;
  // With updates under way the card is about those, not about what else could be updated.
  const items = itemsOf(snapshot).filter((item) => runs.length === 0 || item.run);
  if (deferred || !snapshot.card || items.length === 0) return null;
  const { icon, title, text } = headline(items, runs);
  const failed = runs.filter((run) => run.phase === "failed" && run.output);
  const simple = runs.length === 0 && items.length === 1 && items[0].release.offer?.action === "run" ? items[0].release : null;
  return (
    <aside
      role="status"
      aria-label="Agent updates"
      data-testid="agent-updates-card"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        dismissAgentUpdates();
      }}
      className="pointer-events-auto rounded-xl bg-popover p-3 text-sm text-card-foreground shadow-elevated hairline animate-fade-in"
    >
      <div className="flex items-start gap-2.5">
        {icon}
        <div className="min-w-0 flex-1">
          <p className="font-medium">{title}</p>
          {text && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{text}</p>}
        </div>
        <Button size="icon-xs" variant="ghost" aria-label="Dismiss" className="-mr-1 -mt-0.5 text-faint" onClick={dismissAgentUpdates}><X /></Button>
      </div>
      {!simple && <div className="mt-2.5 max-h-[50dvh] overflow-y-auto rounded-lg bg-veil-card/40 hairline scrollbar-thin"><AgentUpdateRows items={items} /></div>}
      {(runs.length === 0 || failed.length > 0) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {runs.length === 0 ? <>
            {simple ? <Button size="sm" variant="accent" onClick={() => updateAgents([simple.harness])}>Update</Button> : <UpdateAll items={items} />}
            <Button size="sm" variant="ghost" onClick={dismissAgentUpdates}>Later</Button>
          </> : <Button size="sm" variant="outline" onClick={() => openAgentUpdateDialog({ kind: "output", harness: failed[0].release.harness })}><SquareTerminal /> Show output</Button>}
        </div>
      )}
    </aside>
  );
}

/** The sidebar footer's button while updates wait and their card is closed. It opens the same list. */
export function AgentUpdatesButton({ className }: { className?: string }) {
  const snapshot = useAgentUpdates();
  const notices = usePrefs().agentUpdateNotices;
  const [open, setOpen] = useState(false);
  const items = itemsOf(snapshot);
  const updating = snapshot.runs.some((run) => run.phase === "queued" || run.phase === "running");
  if (!open && (snapshot.card || items.length === 0 || (!notices && !updating))) return null;
  const label = updating ? "Updating agents" : items.length === 0 ? "Agents are up to date" : plural(items.length, "agent update");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <WithTooltip label={label} side="top">
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon-sm" className={cn("relative", className)} aria-label={label} data-testid="sidebar-agent-updates">
            {updating ? <ProcessingMark size="icon" tone="current" decorative /> : <Package aria-hidden />}
            {!updating && items.length > 0 && <span aria-hidden className="absolute right-0.5 top-0.5 size-2 rounded-full bg-accent" />}
          </Button>
        </PopoverTrigger>
      </WithTooltip>
      <PopoverContent label={label} side="top" align="start" className="w-95">
        {items.length > 0 && <div className="rounded-lg bg-veil-card/40 hairline"><AgentUpdateRows items={items} /></div>}
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{NEW_TABS}</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <UpdateAll items={items} />
          <Button size="sm" variant="ghost" onClick={() => { setOpen(false); openSettingRow("agents.updates"); }}>Agent settings</Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The dialog behind Run in terminal and Show output. */
export function AgentUpdateDialogHost() {
  const { dialog } = useAgentUpdates();
  if (!dialog) return null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) closeAgentUpdateDialog(); }}>
      <DialogContent width="max-w-[40rem]" data-testid="agent-update-dialog">
        {dialog.kind === "terminal" ? <TerminalUpdate harness={dialog.harness} /> : <UpdateOutput harness={dialog.harness} />}
      </DialogContent>
    </Dialog>
  );
}

function TerminalUpdate({ harness }: { harness: string }) {
  const { releases, checking } = useAgentUpdates();
  const info = useSessionStore().harnesses.find((candidate) => candidate.id === harness);
  const flow = useAgentSetupFlows()[harness];
  const release = releases.find((candidate) => candidate.harness === harness);
  const name = info?.name ?? release?.name ?? "the agent";
  const running = setupActive(flow) && flow.step === "update" ? flow : null;
  return <>
    <DialogTitle className="pr-8 text-sm font-medium">Update {name}</DialogTitle>
    <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
      {running ? "You can close this. The update goes on, and Settings → Agents shows it."
        : checking || !release ? "Checking the installed version…"
        : release.behind ? `Still on ${release.installed}. ${release.offer?.installedWith ?? "The package manager"} may not have ${release.latest} yet. Try again later.`
        : `${name} ${release.installed} is installed. ${NEW_TABS}`}
    </DialogDescription>
    {running && info && <SetupRun harness={info} flow={running} />}
    {!running && <div className="mt-4 flex justify-end"><Button size="sm" onClick={closeAgentUpdateDialog}>Done</Button></div>}
  </>;
}

function UpdateOutput({ harness }: { harness: string }) {
  const run = useAgentUpdates().runs.find((candidate) => candidate.release.harness === harness);
  // Kept while the dialog is open: closing the card forgets the run.
  const [shown] = useState(run);
  if (shown?.phase !== "failed") return <DialogTitle className="text-sm font-medium">No output to show</DialogTitle>;
  const { release, reason, output } = shown;
  return <>
    <DialogTitle className="pr-8 text-sm font-medium">{release.name} wasn’t updated</DialogTitle>
    <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">{reason}</DialogDescription>
    {release.offer && <CommandLine command={release.offer.command} />}
    <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-terminal p-3 font-mono text-2xs hairline scrollbar-thin" tabIndex={0} aria-label="What the updater printed">{output}</pre>
    <div className="mt-4 flex flex-wrap justify-end gap-2">
      <Button size="sm" variant="ghost" onClick={() => void copyText(output).catch((error) => showError("Couldn’t copy the output", error))}><Copy /> Copy output</Button>
      <Button size="sm" onClick={() => { closeAgentUpdateDialog(); retryAgentUpdate(release); }}>Try again</Button>
    </div>
  </>;
}

export { itemsOf as agentUpdateItems, UpdateAll as UpdateAllAgents };
