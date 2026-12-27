import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, ArrowDown, Check, CheckCircle2, Clock, Copy, PanelRight, Square } from "@/icons";
import { Button } from "@/components/ui/button";
import { ProcessingMark, StatusPinwheel } from "@/components/ui/StatusPinwheel";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { LinkedText } from "@/components/chat/LinkedText";
import { ShellCommandText } from "@/components/chat/Markdown";
import { formatPromptPath } from "@/components/chat/tools/shellSummary";
import type { RightPanelBackgroundTask } from "@/components/layout/RightPanelNewTabHub";
import { api } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { closeTerminal } from "@/lib/terminal";
import { WithTooltip } from "@/components/ui/tooltip";

const POLL_INTERVAL_MS = 650;
const MAX_DISPLAY_CHARS = 512 * 1024;
// Match CSI, OSC, and single-character ESC sequences so dev-server output reads cleanly.
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

// Shared store of tasks explicitly killed from the UI so Chat, Right Panel Overview,
// and an open Right Panel task tab all reflect the stop immediately.
const killedTasks = new Set<string>();
const killingTasks = new Set<string>();
const killListeners = new Set<() => void>();
let killStoreVersion = 0;

function taskStateKey(sessionId: string | undefined, taskId: string): string {
  return `${sessionId ?? ""}:${taskId}`;
}

function notifyKillStore() {
  killStoreVersion += 1;
  for (const listener of killListeners) listener();
}

function subscribeKillStore(listener: () => void) {
  killListeners.add(listener);
  return () => {
    killListeners.delete(listener);
  };
}

export function isBackgroundTaskKilled(sessionId: string | undefined, taskId: string): boolean {
  return killedTasks.has(taskStateKey(sessionId, taskId));
}

export function resetKilledBackgroundTasksForTests() {
  killedTasks.clear();
  killingTasks.clear();
  notifyKillStore();
}

export function useBackgroundTaskKillState(sessionId: string | undefined) {
  const version = useSyncExternalStore(
    subscribeKillStore,
    () => killStoreVersion,
    () => 0,
  );
  const isKilled = useCallback(
    (taskId: string) => killedTasks.has(taskStateKey(sessionId, taskId)),
    // Re-bind when the kill store updates so downstream `useMemo` hooks recompute immediately.
    [sessionId, version],
  );
  const isKilling = useCallback(
    (taskId: string) => killingTasks.has(taskStateKey(sessionId, taskId)),
    [sessionId, version],
  );
  const killTask = useCallback(
    async (
      task: Pick<RightPanelBackgroundTask, "id" | "paneId" | "label" | "command" | "cwd" | "outputFile" | "output" | "kind">,
      tabId?: string,
    ): Promise<boolean> => {
      const k = taskStateKey(sessionId, task.id);
      if (killingTasks.has(k)) return false;
      killingTasks.add(k);
      notifyKillStore();
      let stopped = false;
      try {
        if (sessionId) {
          const res = await api.killBackgroundTask({
            sessionId,
            tabId: tabId ?? null,
            taskId: task.id,
            label: task.label ?? null,
            command: task.command ?? null,
            cwd: task.cwd ?? null,
            outputFile: task.outputFile ?? null,
            output: task.output ?? null,
            kind: task.kind ?? null,
          });
          if (task.paneId) {
            await closeTerminal(task.paneId);
          }
          if (res.killed || res.dismissed || task.paneId) {
            killedTasks.add(k);
            stopped = true;
          }
        } else if (task.paneId) {
          await closeTerminal(task.paneId);
          killedTasks.add(k);
          stopped = true;
        }
      } catch {
        if (task.paneId) {
          try {
            await closeTerminal(task.paneId);
            killedTasks.add(k);
            stopped = true;
          } catch {
            // Leave the task killable if closing the terminal also failed.
          }
        }
        // Leave the task killable if the backend refused or is unavailable.
      } finally {
        killingTasks.delete(k);
        notifyKillStore();
      }
      return stopped;
    },
    [sessionId],
  );

  return { isKilled, isKilling, killTask };
}

function useCopyFeedback() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);
  const copy = useCallback((command: string | null, output: string) => {
    const payload = [command ? `$ ${command}` : "", output].filter(Boolean).join("\n");
    if (!payload) return;
    void copyText(payload).then(() => setCopied(true), () => {});
  }, []);
  return { copied, copy };
}

export interface LiveBackgroundTaskOutput {
  output: string;
  command: string | null;
  outputFile: string | null;
  running: boolean;
  truncated: boolean;
  loading: boolean;
}

/**
 * Continuously tails a background task's output file via `read_background_task_output`
 * while active & running, merging seamlessly with any transcript-captured output.
 */
export function useBackgroundTaskLiveOutput({
  sessionId,
  tabId,
  task,
  active,
}: {
  sessionId?: string;
  tabId?: string;
  task: RightPanelBackgroundTask;
  active: boolean;
}): LiveBackgroundTaskOutput {
  const { isKilled } = useBackgroundTaskKillState(sessionId);
  const killed = isKilled(task.id);
  const [liveContent, setLiveContent] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [backendRunning, setBackendRunning] = useState<boolean | null>(null);
  const [resolvedCommand, setResolvedCommand] = useState<string | null>(null);
  const [resolvedOutputFile, setResolvedOutputFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const offsetRef = useRef(0);

  // Reset incremental cursor when switching to a different task or session.
  useEffect(() => {
    offsetRef.current = 0;
    setLiveContent("");
    setTruncated(false);
    setBackendRunning(null);
    setResolvedCommand(null);
    setResolvedOutputFile(null);
  }, [sessionId, task.id]);

  const effectiveRunning = !killed && (backendRunning ?? task.status === "running");

  useEffect(() => {
    if (!active || !sessionId) return;
    let cancelled = false;
    let inFlight = false;

    const poll = async (initial: boolean) => {
      if (cancelled || inFlight) return;
      inFlight = true;
      if (initial) setLoading(true);
      try {
        const res = await api.readBackgroundTaskOutput({
          sessionId,
          tabId: tabId ?? null,
          taskId: task.id,
          outputFile: task.outputFile ?? null,
          offset: offsetRef.current,
        });
        if (cancelled) return;
        offsetRef.current = res.offset;
        if (res.command) setResolvedCommand(res.command);
        if (res.outputFile) setResolvedOutputFile(res.outputFile);
        if (typeof res.running === "boolean") setBackendRunning(res.running);
        if (res.truncated || task.paneId) {
          if (res.truncated) setTruncated(true);
          setLiveContent(stripAnsi(res.content).slice(-MAX_DISPLAY_CHARS));
        } else if (res.content) {
          const clean = stripAnsi(res.content);
          setLiveContent((prev) => {
            const combined = prev + clean;
            return combined.length > MAX_DISPLAY_CHARS ? combined.slice(-MAX_DISPLAY_CHARS) : combined;
          });
        }
      } catch {
        // Older runtime or non-local session: gracefully keep transcript output.
      } finally {
        inFlight = false;
        if (!cancelled && initial) setLoading(false);
      }
    };

    void poll(true);
    if (!effectiveRunning) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      void poll(false);
    }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, sessionId, tabId, task.id, task.outputFile, task.paneId, effectiveRunning]);

  const transcriptOutput = task.output ? stripAnsi(task.output) : "";
  const output = liveContent || transcriptOutput;

  return {
    output,
    command: task.command ?? resolvedCommand ?? null,
    outputFile: resolvedOutputFile ?? task.outputFile ?? null,
    running: effectiveRunning,
    truncated,
    loading,
  };
}

/** Full-height Right Panel tab showing a background task's command, continuously updating output, and Kill button. */
export function RightPanelBackgroundTaskTab({
  sessionId,
  tabId,
  task,
  active,
  onKilled,
}: {
  sessionId?: string;
  tabId?: string;
  task: RightPanelBackgroundTask;
  active: boolean;
  onKilled?: (taskId: string) => void;
}) {
  const { output, command, outputFile, running, truncated, loading } = useBackgroundTaskLiveOutput({
    sessionId,
    tabId,
    task,
    active,
  });
  const { isKilled, isKilling, killTask } = useBackgroundTaskKillState(sessionId);
  const killing = isKilling(task.id);
  const killed = isKilled(task.id);

  const scrollerRef = useRef<HTMLPreElement>(null);
  const [follow, setFollow] = useState(true);
  const { copied, copy } = useCopyFeedback();

  useLayoutEffect(() => {
    if (!follow) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output, follow, active]);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    if (nearBottom !== follow) setFollow(nearBottom);
  };

  const handleCopy = () => copy(command, output);

  const handleKill = async () => {
    const stopped = await killTask(task, tabId);
    if (stopped) onKilled?.(task.id);
  };

  const effectiveStatus: "running" | "done" | "error" | "stopped" = killed
    ? "stopped"
    : running
      ? "running"
      : task.status === "error"
        ? "error"
        : "done";

  return (
    <div
      data-testid={`panel-background-task-view-${task.id}`}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2">
        <span className="inline-flex shrink-0 items-center">
          {effectiveStatus === "running" ? (
            <StatusPinwheel state="working" decorative className="size-3.5" />
          ) : effectiveStatus === "error" ? (
            <AlertCircle aria-hidden className="size-3.5 text-destructive" />
          ) : task.kind === "schedule" ? (
            <Clock aria-hidden className="size-3.5 text-muted-foreground" />
          ) : (
            <CheckCircle2 aria-hidden className="size-3.5 text-muted-foreground" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground" title={task.label}>
            {task.label}
          </div>
          <div className="flex items-center gap-1.5 text-2xs text-faint">
            <span
              data-testid="panel-task-status"
              className={cn(
                "font-medium",
                effectiveStatus === "running"
                  ? "text-add"
                  : effectiveStatus === "error"
                    ? "text-destructive"
                    : "text-muted-foreground",
              )}
            >
              {effectiveStatus === "running"
                ? "Running"
                : effectiveStatus === "stopped"
                  ? "Stopped"
                  : effectiveStatus === "error"
                    ? "Failed"
                    : "Finished"}
            </span>
            <span aria-hidden>·</span>
            <span className="truncate font-mono" title={task.id}>
              {task.id}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <WithTooltip label={copied ? "Copied" : "Copy command and output"}>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={copied ? "Copied" : "Copy command and output"}
              onClick={handleCopy}
              disabled={!command && !output}
              className="text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            </Button>
          </WithTooltip>
          {effectiveStatus === "running" && sessionId && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`panel-task-kill-${task.id}`}
              aria-label={`Kill ${task.label}`}
              title="Kill background task"
              disabled={killing}
              onClick={() => void handleKill()}
              className="h-6 gap-1 rounded-md px-2 text-2xs text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {killing ? (
                <ProcessingMark size={12} tone="destructive" decorative />
              ) : (
                <Square className="size-2.5 fill-current" aria-hidden />
              )}
              <span>{killing ? "Stopping…" : "Kill"}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Command bar */}
      {(command || task.cwd || outputFile) && (
        <div
          data-testid="panel-task-command"
          className="shrink-0 border-b border-hairline bg-surface-subtle/60 px-3 py-2 font-mono text-xs text-foreground/90 select-text"
        >
          {command && (
            <div className="whitespace-pre-wrap break-words">
              <span className="select-none text-faint">$ </span>
              <span>{command}</span>
            </div>
          )}
          {(task.cwd || outputFile) && (
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-faint">
              {task.cwd && <span className="truncate" title={task.cwd}>cwd: {task.cwd}</span>}
              {outputFile && <span className="truncate" title={outputFile}>log: {outputFile}</span>}
            </div>
          )}
        </div>
      )}

      {/* Live Output viewport */}
      <div className="relative flex min-h-0 flex-1 flex-col bg-well/60">
        {truncated && (
          <div className="shrink-0 border-b border-hairline bg-surface-subtle/50 px-3 py-1 text-2xs text-faint">
            Showing latest output tail
          </div>
        )}
        <pre
          ref={scrollerRef}
          onScroll={handleScroll}
          data-testid="panel-task-output"
          className="min-h-0 flex-1 overflow-auto scrollbar-thin px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground/90 select-text"
        >
          {output ? (
            output
          ) : (
            <span className="font-sans text-muted-foreground">
              {loading
                ? "Loading output…"
                : effectiveStatus === "running"
                  ? "Running in background — waiting for output…"
                  : "No output captured for this task."}
            </span>
          )}
        </pre>
        {!follow && output && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => {
                setFollow(true);
                const el = scrollerRef.current;
                if (el) el.scrollTop = el.scrollHeight;
              }}
              className="pointer-events-auto h-6 gap-1 rounded-[8px] border border-border-control bg-popover px-2.5 text-2xs shadow-elevated"
            >
              <ArrowDown className="size-3" aria-hidden />
              Follow output
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Inline live-output terminal card shown directly below an expanded background task
 * inside the main Chat view — matching the `ShellLeafCard` design used for commands
 * inside the "Worked for…" disclosure, with live tailing and a Cancel action.
 */
export function InlineBackgroundTaskOutput({
  sessionId,
  tabId,
  task,
  cwd,
  linkContext,
  onOpenInPanel,
  onKill,
  killing = false,
}: {
  sessionId?: string;
  tabId?: string;
  task: RightPanelBackgroundTask;
  cwd?: string;
  linkContext?: ChatLinkContext;
  onOpenInPanel?: () => void;
  onKill?: () => void;
  killing?: boolean;
}) {
  const { output, command, outputFile, running, loading } = useBackgroundTaskLiveOutput({
    sessionId,
    tabId,
    task,
    active: true,
  });
  const scrollerRef = useRef<HTMLPreElement>(null);
  const { copied, copy } = useCopyFeedback();

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    if (nearBottom || el.scrollTop === 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [output]);

  const promptPath = formatPromptPath(task.cwd ?? cwd);
  const handleCopy = () => copy(command, output);

  return (
    <div
      data-testid={`chat-background-task-output-${task.id}`}
      className="mt-1.5 mb-2 overflow-hidden rounded-xl border border-hairline bg-surface-subtle/75"
    >
      <div
        data-testid={`chat-background-task-command-${task.id}`}
        className="flex min-w-0 items-start gap-2 px-3 py-2 font-mono text-xs leading-relaxed select-text"
      >
        <span className="max-w-[35%] shrink-0 truncate text-faint select-none" title={promptPath}>
          {promptPath ? `${promptPath} $ ` : "$ "}
        </span>
        <code className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere text-foreground/90">
          {command ? <ShellCommandText command={command} context={linkContext} /> : task.label}
        </code>
        <div className="flex shrink-0 items-center gap-1.5 pl-1">
          {onKill && running && (
            <button
              type="button"
              data-testid={`chat-background-task-inline-kill-${task.id}`}
              aria-label={`Cancel ${task.label}`}
              title="Cancel running task"
              disabled={killing}
              onClick={onKill}
              className="inline-flex h-5 items-center gap-1 rounded px-1.5 font-sans text-2xs font-medium text-destructive/90 transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
            >
              {killing ? (
                <ProcessingMark size={12} tone="destructive" decorative />
              ) : (
                <Square aria-hidden className="size-2.5 fill-current" />
              )}
              <span>{killing ? "Cancelling…" : "Cancel"}</span>
            </button>
          )}
          <button
            type="button"
            aria-label={copied ? "Copied" : "Copy command and output"}
            title={copied ? "Copied" : "Copy command and output"}
            onClick={handleCopy}
            disabled={!command && !output}
            className="flex size-5 items-center justify-center rounded text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-40"
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          </button>
          {onOpenInPanel && (
            <button
              type="button"
              data-testid={`chat-background-task-open-panel-${task.id}`}
              aria-label={`Open ${task.label} in right panel`}
              title="Open in right panel"
              onClick={onOpenInPanel}
              className="flex size-5 items-center justify-center rounded text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            >
              <PanelRight className="size-3" />
            </button>
          )}
        </div>
      </div>
      <div className="border-t border-hairline">
        <pre
          ref={scrollerRef}
          data-testid={`chat-background-task-output-pre-${task.id}`}
          className="max-h-[280px] overflow-y-auto overflow-x-auto scrollbar-thin bg-well/60 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
        >
          {output ? (
            <LinkedText text={output} context={linkContext} />
          ) : (
            <span className="font-sans text-faint">
              {loading
                ? "Loading output…"
                : running
                  ? "Running in background — waiting for output…"
                  : "No output captured."}
            </span>
          )}
        </pre>
        {outputFile && (
          <div className="border-t border-hairline/60 bg-surface-subtle/40 px-3 py-1 font-mono text-2xs text-faint truncate" title={outputFile}>
            log: {outputFile}
          </div>
        )}
      </div>
    </div>
  );
}
