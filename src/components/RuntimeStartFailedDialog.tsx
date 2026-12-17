import { useRef, useState } from "react";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { exit, relaunch } from "@tauri-apps/plugin-process";
import { Copy, Cpu, MessageSquareWarning, RotateCw, ScrollText } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { errorMessage, localRuntime, type LocalRuntimeStartFailed } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { shortPath } from "@/lib/paths";
import { REPO_URL } from "@/lib/repo";

/** How long a failed start ran: "0.4 s", "12.0 s", "2 min 5 s". */
export function ranFor(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** How the runtime ended, as the details block's first line says it. */
export function endedLine(failed: LocalRuntimeStartFailed): string {
  const ran = ranFor(failed.ranMs);
  if (failed.code !== null) return `${failed.process} exited with code ${failed.code} after ${ran}`;
  if (failed.signal !== null) return `${failed.process} was ended by signal ${failed.signal} after ${ran}`;
  return `${failed.process} could not be started`;
}

/** When, which app and which OS: "09:41:12 · TerminalX 0.2.30 · macOS 26.1 (25B78)". */
export function contextLine(failed: LocalRuntimeStartFailed): string {
  const time = new Date(failed.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  return [time, `TerminalX ${failed.app}`, failed.os].filter(Boolean).join(" · ");
}

/**
 * Where Report… goes: a new issue on the app's public repository, with the
 * version and what failed filled in. The log is not attached: the reader
 * pastes it, having seen what it holds (Copy logs).
 */
export function reportUrl(failed: LocalRuntimeStartFailed): string {
  const body = [
    "TerminalX couldn't start its agent runtime.",
    "",
    "```",
    endedLine(failed),
    ...(failed.error ? [failed.error] : []),
    `${new Date(failed.at).toISOString()} · TerminalX ${failed.app}${failed.os ? ` · ${failed.os}` : ""}`,
    "```",
    "",
    "**What I was doing**",
    "",
    "",
    "**Logs**",
    "",
    "<!-- Copy logs in the dialog puts the runtime's log on the clipboard: paste it here. Logs can include file paths and branch names. -->",
  ].join("\n");
  const query = new URLSearchParams({ title: `Agent runtime failed to start (TerminalX ${failed.app})`, body });
  return `${REPO_URL}/issues/new?${query.toString()}`;
}

/**
 * Where the log is, and what it can hold, on one line whatever the path's
 * length: the folder gives way first, so the file's name always shows. The
 * whole path is still what a selection copies, and what the title says.
 */
function LogFooter({ path }: { path: string }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return (
    <div className="mt-5 flex min-w-0 items-center gap-x-1.5 whitespace-nowrap border-t border-hairline pt-3 text-xs text-faint">
      <ScrollText className="size-3 shrink-0" aria-hidden />
      <span className="flex min-w-0 font-mono select-text" title={path} data-testid="runtime-log-path">
        <span className="min-w-0 truncate">{path.slice(0, Math.max(cut, 0))}</span>
        <span className="shrink-0">{path.slice(Math.max(cut, 0))}</span>
      </span>
      <span className="shrink-0">· logs can include file paths and branch names</span>
    </div>
  );
}

/**
 * The runtime that runs the agents exited, or could not be started, before
 * this app could attach to it (PRO-287). No session can run without it, so
 * this holds the window: what failed, and the ways on. The desktop goes on
 * trying by itself, slowly; once a runtime attaches this goes away.
 */
export function RuntimeStartFailedDialog({ failed }: { failed: LocalRuntimeStartFailed }) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<"restart" | "quit" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const restart = useRef<HTMLButtonElement>(null);
  const act = async (what: () => Promise<unknown>) => {
    setProblem(null);
    try { await what(); } catch (error) { setProblem(errorMessage(error)); }
  };
  const copyLogs = () => act(async () => {
    setCopied(false);
    await copyText(await localRuntime.log());
    setCopied(true);
  });
  const leave = (how: "restart" | "quit") => act(async () => {
    setBusy(how);
    try { await (how === "restart" ? relaunch() : exit(0)); } finally { setBusy(null); }
  });
  return (
    <Dialog open>
      <DialogContent
        width="max-w-[600px]"
        showClose={false}
        // Over a darker backdrop: nothing behind it can be used until this is answered.
        className="p-6"
        overlayClassName="bg-black/65"
        onOpenAutoFocus={(event) => { event.preventDefault(); restart.current?.focus(); }}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <div className="flex gap-3.5">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-destructive/15 text-destructive [&_svg]:size-[19px]" aria-hidden><Cpu /></span>
          <div className="min-w-0">
            <DialogTitle className="text-base font-semibold">TerminalX couldn't start its agent runtime</DialogTitle>
            <DialogDescription className="mt-1 text-xs leading-5 text-muted-foreground">
              The process that runs Claude Code and Codex in their terminals stopped while starting, so no session can run. Your sessions, worktrees and drafts are safe on disk.
            </DialogDescription>
          </div>
        </div>
        <div aria-label="What failed" role="group" className="mt-4 space-y-1 rounded-md border border-border bg-well px-3 py-2.5 font-mono text-xs leading-5 select-text">
          <div className="text-destructive">{endedLine(failed)}</div>
          {failed.error && (
            <div
              className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground/90 scrollbar-thin"
              data-testid="runtime-start-error"
            >
              {failed.error}
            </div>
          )}
          <div className="text-faint">{contextLine(failed)}</div>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">Restarting fixes this most of the time. If it comes back, send a report with the logs so we can look.</p>
        {problem && <p role="alert" className="mt-2 text-xs text-destructive">{problem}</p>}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" className="shrink-0 whitespace-nowrap text-xs" disabled={busy !== null} onClick={() => void leave("quit")}>
            {busy === "quit" ? "Quitting…" : "Quit"}
          </Button>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" className="shrink-0 whitespace-nowrap text-xs text-muted-foreground [&_svg]:size-3.5" onClick={() => void copyLogs()}>
              <Copy />{copied ? "Copied" : "Copy logs"}
            </Button>
            <Button variant="outline" className="shrink-0 whitespace-nowrap text-xs text-muted-foreground [&_svg]:size-3.5" onClick={() => void act(() => openExternalWebUrl(reportUrl(failed)))}>
              <MessageSquareWarning />Report…
            </Button>
            <Button ref={restart} className="shrink-0 whitespace-nowrap text-xs font-medium [&_svg]:size-3.5" disabled={busy !== null} onClick={() => void leave("restart")}>
              <RotateCw />{busy === "restart" ? "Restarting…" : "Restart TerminalX"}
            </Button>
          </div>
        </div>
        {failed.log && <LogFooter path={shortPath(failed.log)} />}
      </DialogContent>
    </Dialog>
  );
}
