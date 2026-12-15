import { useEffect, useState } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Server, TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { suppressNativeContextMenu } from "@/lib/contextMenu";
import { errorMessage, type LocalRuntimeOutdated } from "@/lib/api";
import { bootLocalRuntime, handoverWaitText, replaceLocalRuntime, shownHandoverWait, useRuntimeSwitch } from "@/lib/localRuntime";

/**
 * The runtime the app came with, while it is not yet the one running (#766):
 * its version and what moving to it waits for, quietly, in the status bar.
 * An update chose when to move before it installed, so nothing asks again;
 * restarting now is here for whoever wants it. A switch that failed also gets
 * a notice of its own (`LocalRuntimeNotice`), so it is never left behind
 * silently.
 */
export function RuntimeStatus({ tier }: { tier: "full" | "compact" | "icon" }) {
  const runtime = useRuntimeSwitch();
  useEffect(() => { void bootLocalRuntime(); }, []);
  if (!runtime) return null;
  if (runtime.kind === "updating") {
    // Refused again and again as busy (PRO-589): the wait, not a spinner alone.
    const wait = shownHandoverWait(runtime.wait);
    const label = wait ? `Runtime update to ${runtime.to} waiting, attempt ${wait.attempts + 1}` : `Updating the runtime to ${runtime.to}`;
    return (
      <span role="status" aria-label={label} title={wait ? handoverWaitText(runtime.from, wait) : undefined}
        className={cn("flex h-[19px] items-center gap-1 px-1.5", wait ? "text-warning" : "text-muted-foreground")}>
        <ProcessingMark tone="current" decorative className="size-3" />
        {tier !== "icon" ? <span className="tabular-nums">{tier === "full" ? `${label}…` : wait ? `Runtime waiting (${wait.attempts})…` : "Updating runtime…"}</span> : null}
      </span>
    );
  }
  const { outdated } = runtime;
  const version = outdated.running ?? "older";
  const wait = outdated.failed ? null : shownHandoverWait(outdated.handoverWait);
  const waiting = outdated.failed ? "not updated"
    : wait ? `waiting, refused ${wait.attempts} times`
    : outdated.work === null ? "checking"
    : outdated.work.length === 0 ? "updating shortly"
    : `waiting for ${outdated.work.length}`;
  return (
    // Each runtime is news of its own: a popover opened for the last one closes.
    <PopoverPrimitive.Root key={runtime.epoch}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={`Runtime ${version}, ${waiting}`}
          data-testid="runtime-status"
          className={cn(
            "flex h-[19px] items-center gap-1 rounded px-1.5 leading-[18px] outline-none hover:bg-veil-raised focus-visible:ring-1 focus-visible:ring-ring/50",
            outdated.failed || outdated.problem || wait ? "text-warning" : "text-muted-foreground",
          )}
        >
          {outdated.failed ? <TriangleAlert className="size-3" aria-hidden /> : <Server className="size-3" aria-hidden />}
          {tier !== "icon" ? <span className="tabular-nums">Runtime {version}</span> : null}
          {tier === "full" ? <span> · {waiting}</span> : null}
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          side="top"
          align="end"
          sideOffset={5}
          collisionPadding={12}
          sticky="always"
          data-status-context-exempt
          onContextMenu={(event) => { suppressNativeContextMenu(event); event.stopPropagation(); }}
          className="z-(--z-menu) max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] w-[24rem] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain scrollbar-thin rounded-xl bg-popover p-3 text-popover-foreground shadow-surface hairline outline-none data-[state=open]:animate-fade-in"
        >
          <OutdatedRuntimeDetails epoch={runtime.epoch} outdated={outdated} />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

/** What the switch waits for, and a restart now, which stops all of it. One
 * that can be handed over keeps what it runs (#765): what its handover cannot
 * carry is named, never stopped by itself, and restarting now stops only that.
 * Only the runtime this window was told about: another window may already
 * have replaced it. Also shown where a screen finds the runtime too old for
 * what it reads (the week of duties, PRO-497). */
export function OutdatedRuntimeDetails({ epoch, outdated }: { epoch: string; outdated: LocalRuntimeOutdated }) {
  const [restarting, setRestarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { running, app, work, problem, failed, keeps, unkept } = outdated;
  // Kept across readings of its work, unlike `problem` (PRO-589).
  const wait = failed ? null : shownHandoverWait(outdated.handoverWait);
  const restart = async () => {
    setRestarting(true);
    setFailure(null);
    // Handed over, only what is listed here stops: what it shows is what is sent.
    try { await replaceLocalRuntime(epoch, keeps ? unkept : []); }
    catch (error) { setFailure(errorMessage(error)); }
    finally { setRestarting(false); }
  };
  // What a handover cannot carry is listed whatever came of the last try:
  // trying again stops it, and nothing else.
  const busy = (keeps || !failed) && work !== null && work.length > 0;
  const waiting = keeps
    ? failed ? `Handing it over to ${app} failed, and it does not try again by itself.`
      : work === null || work.length === 0 ? `It hands its agents and terminals over to ${app} when ready; they keep running. If the runtime is busy, TerminalX retries automatically.`
      : `It hands everything over to ${app}, keeping it running, except what it cannot carry over:`
    : failed ? `Moving to ${app} failed, and it does not try again by itself.`
    : work === null ? `It moves to ${app} by itself once it has checked that nothing it runs would be cut short.`
    : work.length === 0 ? `Nothing it runs would be cut short: it moves to ${app} in a moment.`
    : `It moves to ${app} by itself once nothing it runs would be cut short. It is waiting for:`;
  const verb = failed ? "Trying again" : "Restarting now";
  const restarts = keeps
    ? busy ? `${verb} stops only ${work.length === 1 ? "that" : "those"}, and everything else keeps running; each agent stopped picks up its conversation again when its tab starts.`
      : `${verb} keeps its agents and terminals running.`
    : `${verb} stops ${busy ? (work.length === 1 ? "that" : "all of that") : "its agents"}, and its terminals and whatever they run; each agent picks up its conversation again when its tab starts.`;
  return (
    <div className="text-xs">
      <div className="font-medium">Runtime {running ?? "older"} → {app}</div>
      <p className="mt-1 text-muted-foreground">
        The runtime your agents and terminals run in is {running ? `version ${running}` : "an earlier version"}; this app is {app}. {waiting}
      </p>
      {busy && <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-4 text-muted-foreground">{work.map((item, index) => <li key={index}>{item}</li>)}</ul>}
      {wait && <p role="status" className="mt-1 text-warning">{handoverWaitText(running, wait)} TerminalX keeps trying.</p>}
      {(failure ?? problem) && <p role="alert" className="mt-1 text-destructive">{failure ?? problem}</p>}
      <p className="mt-2 text-muted-foreground">{restarts}</p>
      <div className="mt-2.5 flex justify-end">
        <Button variant="outline" size="sm" disabled={restarting} onClick={() => void restart()}>
          {restarting ? "Restarting…" : failed ? "Try again" : "Restart now"}
        </Button>
      </div>
    </div>
  );
}
