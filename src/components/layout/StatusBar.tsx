import { StateWord } from "@/components/ui/page";
import { thisComputer } from "@/lib/platform";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { BarChart3, Bot, ChevronRight, Cpu, History, RefreshCw, RotateCcw, Square, SquareTerminal, Trash2, TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { ariaKeyShortcut, useKeymap } from "@/lib/shortcuts";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { WithTooltip } from "@/components/ui/tooltip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { suppressNativeContextMenu } from "@/lib/contextMenu";
import {
  refreshResourceSample,
  resourceGenerationIsCurrent,
  refreshUsage,
  removeResourceOptimistically,
  resetCodexUsage,
  setStatusSettings,
  useStatus,
} from "@/lib/status";
import { selectSession, setActiveTab, useSessionStore } from "@/lib/sessions";
import { formatResetCountdown, useCountdownNow } from "@/lib/statusTime";
import { isAntigravityClaudeGptLimit } from "@/lib/antigravityUsage";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useResourceSampling } from "@/lib/statusPolling";
import { useRuntimeSwitch } from "@/lib/localRuntime";
import { useKeepAwake } from "@/lib/keepAwake";
import { RuntimeStatus } from "./RuntimeStatus";
import {
  errorMessage,
  statusBar,
  type LiveUsageRefused,
  type ProcSample,
  type StatusBarSettings,
  type UsageRefreshSkip,
  type UsageRefusal,
  type UsageSnapshot,
  type UsageWindow,
} from "@/lib/api";

const COMPACT_AT = 900;
const ICON_ONLY_AT = 500;
type StatusTier = "full" | "compact" | "icon";

/** The quiet, app-wide chrome beneath every column. Hidden, it still shows a
 * runtime the app is moving to (#766), and only that, until it has. */
export function StatusBar({
  onOpenAgentSettings,
  onOpenUsageDetails,
}: {
  onOpenAgentSettings?: () => void;
  onOpenUsageDetails?: () => void;
} = {}) {
  const { settings, usage, usageError, resources, resourcesAvailable } = useStatus();
  const showAntigravityClaudeGpt = useExperimentalSettings()?.antigravityClaudeGptLimits === true;
  const harnesses = useSessionStore().harnesses;
  const runtime = useRuntimeSwitch();
  const keepAwake = useKeepAwake();
  const ref = useRef<HTMLDivElement>(null);
  const [tier, setTier] = useState<StatusTier>("full");

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      setTier(width < ICON_ONLY_AT ? "icon" : width < COMPACT_AT ? "compact" : "full");
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  if (!settings.visible && !runtime) return null;

  const available = new Set(harnesses.filter((harness) => harness.available).map((harness) => harness.id));
  const providerProbePending = harnesses.length === 0;
  const hasActiveUsage =
    settings.visible &&
    settings.usage &&
    (providerProbePending || AGENTS.some((agent) => available.has(agent))) &&
    (usageError != null ||
      usage.windows.some(
        (window) =>
          (providerProbePending || available.has(window.agent)) &&
          hasUsageData(window) &&
          !isCodexSubLimit(window) &&
          (showAntigravityClaudeGpt || window.agent !== "antigravity" || !isAntigravityClaudeGptLimit(window)),
      ));
  const hasActiveResources =
    settings.visible &&
    settings.resources &&
    (resources.agentCount > 0 ||
      resources.orphanCount > 0 ||
      resources.rssBytes != null ||
      (!resourcesAvailable && hasActiveUsage));
  const hasStatusContent = hasActiveUsage || hasActiveResources || (settings.visible && keepAwake.holding) || !!runtime;
  if (!hasStatusContent) return null;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={ref}
          data-status-bar
          data-tier={tier}
          className="flex h-(--chrome-bar-h) shrink-0 items-center justify-between gap-2 overflow-hidden bg-transparent px-1.5 text-xs leading-none text-faint transition-colors hover:text-muted-foreground"
        >
          <div className="flex min-w-0 flex-1 items-center overflow-hidden">
            {hasActiveUsage ? <UsageCluster tier={tier} onOpenAgentSettings={onOpenAgentSettings} onOpenUsageDetails={onOpenUsageDetails} /> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {settings.visible && keepAwake.holding ? (
              <WithTooltip label={keepAwake.reasons.length ? `Keeping awake — ${keepAwake.reasons.join("; ")}` : `Keeping ${thisComputer} awake`}>
                <span
                  data-testid="status-keeping-awake"
                  className="flex h-5 items-center"
                >
                  <StateWord tone="done">{tier !== "icon" ? "Keeping awake" : <span className="sr-only">Keeping awake</span>}</StateWord>
                </span>
              </WithTooltip>
            ) : null}
            <RuntimeStatus tier={tier} />
            {hasActiveResources ? <ResourceCluster narrow={tier !== "full"} /> : null}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => void setStatusSettings({ usage: !settings.usage })}>
          <span className="w-3 text-center">{settings.usage ? "✓" : ""}</span> Usage
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void setStatusSettings({ resources: !settings.resources })}>
          <span className="w-3 text-center">{settings.resources ? "✓" : ""}</span> Resources
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function formatBytes(bytes: number | null): string {
  if (bytes == null) return "—";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatCpu(cpu: number | null): string {
  return cpu == null ? "—" : `${cpu.toFixed(cpu >= 10 ? 0 : 1)}%`;
}

interface ResourceGroup {
  key: string;
  name: string;
  sessions: Array<{ key: string; name: string; processes: ProcSample[] }>;
}

function groupProcesses(processes: ProcSample[]): ResourceGroup[] {
  const projects = new Map<string, ResourceGroup>();
  for (const process of processes) {
    const projectKey = process.projectPath ?? "unbound";
    let project = projects.get(projectKey);
    if (!project) {
      project = { key: projectKey, name: process.projectName ?? "Unbound", sessions: [] };
      projects.set(projectKey, project);
    }
    const sessionKey = process.sessionId ?? `orphan:${process.paneId}`;
    let session = project.sessions.find((entry) => entry.key === sessionKey);
    if (!session) {
      session = { key: sessionKey, name: process.sessionTitle ?? "Orphaned process", processes: [] };
      project.sessions.push(session);
    }
    session.processes.push(process);
  }
  return [...projects.values()];
}

/** In a sidebar too narrow for the word, the count keeps its place behind a glyph. */
const FOOTER_WORD = "@max-[250px]/sidebar-footer:hidden";
const FOOTER_GLYPH = "hidden size-3.5 shrink-0 @max-[250px]/sidebar-footer:block";

function ResourceCluster({ narrow }: { narrow: boolean }) {
  const { settings, resources, resourcesAvailable, resourceGeneration, resourceSample, resourcesRefreshing } = useStatus();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<{ process: ProcSample; message: string; generation: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [killing, setKilling] = useState<string | null>(null);
  const killOperation = useRef(0);
  useResourceSampling(open, refreshResourceSample);
  useEffect(() => {
    killOperation.current++;
    setOpen(false); setPending(null); setError(null); setKilling(null);
    return () => { killOperation.current++; };
  }, [resourcesAvailable, resourceGeneration]);
  if (!settings.resources) return null;
  if (!resourcesAvailable) return (
    <button type="button" aria-label="Resources unavailable" onClick={() => void refreshResourceSample()}
      disabled={resourcesRefreshing} className="h-[19px] rounded-sm px-1.5 text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
      {narrow ? <><span className={FOOTER_WORD}>Resources unavailable</span><Cpu aria-hidden className={FOOTER_GLYPH} /></> : "Resources unavailable"}
    </button>
  );

  const pressureClass = resources.pressure != null && resources.pressure >= 0.8
    ? "text-destructive"
    : resources.pressure != null && resources.pressure >= 0.6
      ? "text-warning"
      : "text-muted-foreground";
  const groups = groupProcesses(resourceSample?.processes ?? []);

  const navigate = (process: ProcSample) => {
    if (!process.sessionId) return;
    selectSession(process.sessionId);
    if (process.tabId) void setActiveTab(process.sessionId, process.tabId);
    setOpen(false);
  };

  const kill = async (process: ProcSample, confirmed: boolean, generation: number, confirmationOnly = false) => {
    if (!resourceGenerationIsCurrent(generation)) return;
    const operation = ++killOperation.current;
    const current = () => operation === killOperation.current && resourceGenerationIsCurrent(generation);
    setError(null);
    setPending(null);
    setKilling(process.paneId);
    if (!confirmationOnly) removeResourceOptimistically(process.paneId);
    try {
      const result = await statusBar.killResource(process.paneId, confirmed);
      if (!current()) return;
      if (result.confirmation) setPending({ process, message: result.confirmation, generation });
      if (result.killed) await refreshResourceSample();
    } catch (reason) {
      if (!current()) return;
      setError(errorMessage(reason));
      if (!confirmationOnly) await refreshResourceSample();
    } finally {
      if (current()) setKilling(null);
    }
  };

  // Both are asked about before anything ends: a kill loses work, and a stop is the agent's whole process.
  const requestKill = (process: ProcSample) => kill(process, false, resourceGeneration, process.killRule === "confirm" || process.killRule === "stop");
  const stopping = pending?.process.killRule === "stop";

  return (
    <>
      <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            className="inline-flex h-[19px] items-center gap-1 rounded-sm px-1.5 leading-[18px] text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            aria-label={`${resources.agentCount} live agents using ${formatBytes(resources.rssBytes)}`}
            title={narrow ? `${resources.agentCount} ${resources.agentCount === 1 ? "agent" : "agents"} using ${formatBytes(resources.rssBytes)}` : undefined}
          >
            {narrow && <Bot aria-hidden className={FOOTER_GLYPH} />}
            <span className="tabular-nums">{resources.agentCount}{narrow ? <span className={FOOTER_WORD}> {resources.agentCount === 1 ? "agent" : "agents"}</span> : ` ${resources.agentCount === 1 ? "agent" : "agents"}`}</span>
            {resources.orphanCount > 0 ? <span className="text-warning tabular-nums">({resources.orphanCount})</span> : null}
            {!narrow ? <span className={cn("tabular-nums", pressureClass)}>· {formatBytes(resources.rssBytes)}</span> : null}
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
            className="z-(--z-menu) flex max-h-[min(36rem,var(--radix-popover-content-available-height),calc(100dvh-24px))] w-[26rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-panel bg-popover p-3.5 text-popover-foreground shadow-elevated hairline outline-none data-[state=open]:animate-fade-in"
          >
            <div className="mb-2.5 flex items-center gap-2">
              <div>
                <div className="text-xs font-medium text-foreground">App resources</div>
                <div className="mt-0.5 text-2xs text-faint">Processes owned by the background runtime</div>
              </div>
              <button
                type="button"
                aria-label="Refresh resources"
                onClick={() => void refreshResourceSample()}
                className="ml-auto rounded-control p-1 text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
              >
                {resourcesRefreshing ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RefreshCw className="size-3.5" />}
              </button>
            </div>

            <div className="mb-2.5 grid grid-cols-3 divide-x divide-hairline overflow-hidden rounded-control bg-surface-subtle ring-1 ring-inset ring-border-subtle">
              <div className="px-2.5 py-2">
                <div className="text-3xs text-faint">Agents</div>
                <div className="mt-0.5 text-xs font-medium tabular-nums text-foreground">{resources.agentCount}</div>
              </div>
              <WithTooltip label="CPU can exceed 100% when work spans more than one core.">
                <div className="px-2.5 py-2">
                  <div className="text-3xs text-faint">CPU</div>
                  <div className="mt-0.5 text-xs font-medium tabular-nums text-foreground">{formatCpu(resourceSample?.totalCpuPercent ?? null)}</div>
                </div>
              </WithTooltip>
              <div className="px-2.5 py-2">
                <div className="text-3xs text-faint">Σ RSS</div>
                <div className="mt-0.5 text-xs font-medium tabular-nums text-foreground">{formatBytes(resourceSample?.totalRssBytes ?? null)}</div>
              </div>
            </div>

            <div className="grid grid-cols-[1fr_48px_62px_24px] gap-2 border-b border-hairline px-2 pb-1 text-3xs text-faint">
              <span>Process</span><span className="text-right">CPU</span><span className="text-right">RSS</span><span />
            </div>
            <div className="min-h-0 max-h-[420px] flex-1 overflow-y-auto py-1 scrollbar-thin">
              {groups.map((project) => (
                <div key={project.key} className="mb-1.5">
                  <div className="truncate px-2 py-1 text-2xs font-medium text-foreground">{project.name}</div>
                  {project.sessions.map((session) => (
                    <div key={session.key}>
                      <div className="truncate border-l border-hairline py-0.5 pl-4 pr-2 text-2xs text-muted-foreground">{session.name}</div>
                      {session.processes.map((process) => (
                        <div
                          key={process.paneId}
                          role={process.sessionId ? "button" : undefined}
                          tabIndex={process.sessionId ? 0 : undefined}
                          onClick={() => navigate(process)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              navigate(process);
                            }
                          }}
                          className={cn(
                            "group/process grid grid-cols-[1fr_48px_62px_24px] items-center gap-2 rounded-md py-1 pl-7 pr-1 text-2xs",
                            process.sessionId && "hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {process.kind === "agent" ? <AgentMark id={process.harness ?? ""} className="size-3 text-faint" /> : <SquareTerminal className="size-3 text-faint" />}
                            <span className="truncate">{process.tabTitle}</span>
                            {process.childCount != null && process.childCount > 0 ? <span className="text-3xs text-faint">+{process.childCount}</span> : null}
                          </span>
                          <span className="text-right tabular-nums text-faint">{formatCpu(process.cpuPercent)}</span>
                          <span className="text-right tabular-nums text-faint">{formatBytes(process.rssBytes)}</span>
                          {process.killRule !== "none" ? (
                            <button
                              type="button"
                              aria-label={`${process.killRule === "stop" ? "Stop" : "Kill"} ${process.tabTitle}`}
                              title={process.killRule === "stop" ? "Stop this idle agent; its next message starts it again" : undefined}
                              disabled={killing === process.paneId}
                              onClick={(event) => {
                                event.stopPropagation();
                                void requestKill(process);
                              }}
                              className="rounded p-1 text-faint opacity-0 outline-none hover:bg-destructive/15 hover:text-destructive focus:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 group-hover/process:opacity-100"
                            >
                              {process.killRule === "stop" ? <Square className="size-3" /> : <Trash2 className="size-3" />}
                            </button>
                          ) : <span />}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ))}

              <div className="mt-2 border-t border-hairline pt-1">
                <div className="flex items-center gap-1.5 px-2 py-1 text-2xs font-medium text-foreground"><Cpu className="size-3 text-faint" /> App</div>
                <ResourceLeaf label={`Main · pid ${resourceSample?.app.mainPid ?? "—"}`} cpu={resourceSample?.app.mainCpuPercent ?? null} rss={resourceSample?.app.mainRssBytes ?? null} />
                <ResourceLeaf
                  label={`Webview${resourceSample?.app.webviewProcessCount ? ` · ${resourceSample.app.webviewProcessCount} processes` : ""}`}
                  cpu={resourceSample?.app.webviewCpuPercent ?? null}
                  rss={resourceSample?.app.webviewRssBytes ?? null}
                />
              </div>
              {resourceSample == null ? <div className="px-3 py-6 text-center text-2xs text-faint">Process details have not been sampled yet.</div> : !resourceSample.processes.length ? <div className="px-3 py-6 text-center text-2xs text-faint">No live tab or terminal processes.</div> : null}
            </div>

            <div className="mt-1 flex items-center justify-between border-t border-hairline px-2 pt-2 text-2xs text-faint">
              <span>
                Host {formatBytes(resourceSample?.host.totalBytes ?? null)}
                {resourceSample?.host.availableBytes != null ? ` · ${formatBytes(resourceSample.host.availableBytes)} available` : ""}
              </span>
              <span>{resourceSample?.host.cores ?? "—"} cores</span>
            </div>
            {error ? <div className="mt-2 flex items-start gap-1.5 rounded-control px-2.5 py-1.5 text-2xs text-pill-error-fg ring-1 ring-inset ring-pill-error-border"><TriangleAlert className="mt-px size-3 shrink-0" /> {error}</div> : null}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>

      <Dialog open={pending != null && pending.generation === resourceGeneration} onOpenChange={(next) => !next && setPending(null)}>
        <DialogContent width="max-w-sm">
          <DialogHeader>
            <DialogTitle>{stopping ? "Stop agent?" : "Kill process?"}</DialogTitle>
            <DialogDescription>{pending?.message}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (!pending || !resourceGenerationIsCurrent(pending.generation)) return;
                void kill(pending.process, true, pending.generation);
              }}
            >
              {stopping ? "Stop agent" : "Kill process"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ResourceLeaf({ label, cpu, rss }: { label: string; cpu: number | null; rss: number | null }) {
  return (
    <div className="grid grid-cols-[1fr_48px_62px_24px] items-center gap-2 py-1 pl-7 pr-1 text-2xs">
      <span className="truncate text-muted-foreground">{label}</span>
      <span className="text-right tabular-nums text-faint">{formatCpu(cpu)}</span>
      <span className="text-right tabular-nums text-faint">{formatBytes(rss)}</span>
      <span />
    </div>
  );
}

function urgency(used: number): string {
  return used >= 80 ? "bg-destructive" : used >= 60 ? "bg-warning" : "bg-muted-foreground/55";
}

function urgencyText(used: number): string {
  return used >= 80 ? "text-destructive" : used >= 60 ? "text-warning" : "text-muted-foreground";
}

function shownPercent(window: UsageWindow, preference: StatusBarSettings["percent"]): number {
  return preference === "remaining" ? 100 - window.usedPercent : window.usedPercent;
}

type UsageAgent = UsageWindow["agent"];

const AGENTS: UsageAgent[] = ["claude", "codex", "antigravity"];

/** The rolling account windows every provider reports; anything else is scoped to a model or a plan feature. */
function isAccountWindow(window: UsageWindow): boolean {
  return window.key === "five_hour" || window.key === "seven_day" || window.key === "weekly";
}

/** The runtime's `STALE_MS` (`status/usage.rs`): a window not updated for this long is last known. */
const USAGE_STALE_MS = 30 * 60_000;

/**
 * Past its reset, for either provider (#772): none of its usage still counts,
 * and only an answer says what does now. When the provider already returned a
 * fresh, non-stale reading at or after `resetsAt` (e.g. a quota bucket whose
 * `reset_at` timestamp lags behind active usage), do not flag the fresh reading
 * as expired.
 */
function usageExpired(window: UsageWindow, now: number): boolean {
  if (window.resetsAt == null || window.resetsAt > now) return false;
  if (!window.stale && window.updatedAt >= window.resetsAt && now - window.updatedAt < USAGE_STALE_MS) {
    return false;
  }
  return true;
}

/** A window's displayable reset timestamp: omits past timestamps on fresh non-expired readings. */
function effectiveReset(window: UsageWindow, now: number): number | null {
  if (window.resetsAt == null) return null;
  if (window.resetsAt <= now && !usageExpired(window, now)) return null;
  return window.resetsAt;
}

/**
 * The runtime marks `stale` when it builds a snapshot; the window ages what it
 * holds by the same rule (#772), so a snapshot nothing has replaced since does
 * not keep reading as current.
 */
function usageStale(window: UsageWindow, now: number): boolean {
  return window.stale || now - window.updatedAt >= USAGE_STALE_MS || usageExpired(window, now);
}

function usageMeterClass(window: UsageWindow, now: number): string {
  return usageStale(window, now) ? "bg-muted-foreground/45" : urgency(window.usedPercent);
}

function usageTextClass(window: UsageWindow, now: number): string {
  return usageStale(window, now) ? "text-muted-foreground" : urgencyText(window.usedPercent);
}

function usageResetLabel(reset: number, now: number): string {
  return reset <= now
    ? "Window expired — awaiting update"
    : `Resets in ${formatResetCountdown(reset, now, "")}`;
}

/** The Detailed card header: the soonest of several resets, so it never reads as every limit's. */
function nextResetLabel(reset: number, now: number): string {
  return reset <= now ? usageResetLabel(reset, now) : `Next reset in ${formatResetCountdown(reset, now, "")}`;
}

/** A Detailed row's own reset column; an untouched limit with no window yet says so. */
function rowResetText(window: UsageWindow, now: number): string {
  const reset = effectiveReset(window, now);
  if (reset != null) return reset <= now ? "Expired" : formatResetCountdown(reset, now, "");
  return window.usedPercent === 0 ? "Not used yet" : "";
}

/** Width of the agent details panel plus its gap from the popover and a viewport margin. */
const DETAIL_PANEL_SPACE = 300 + 6 + 8;

/**
 * What follows "N% used" in the bar. Account windows (including Antigravity's
 * Gemini 5h/weekly buckets) show their reset countdown; when Antigravity also
 * displays Claude & GPT buckets, keep the bucket label alongside the countdown
 * so the two groups stay distinct. A scoped window like Fable shows its name.
 */
function windowTrailer(window: UsageWindow, now: number, qualifyAntigravity = false): string | null {
  if (usageExpired(window, now)) return `${windowLabel(window)} expired`;
  if (usageStale(window, now)) return `${windowLabel(window)} stale`;
  if (window.agent === "antigravity") {
    const reset = effectiveReset(window, now);
    if (reset != null) {
      const countdown = formatResetCountdown(reset, now, "");
      return qualifyAntigravity ? `${windowLabel(window)} ${countdown}` : countdown;
    }
    return windowLabel(window);
  }
  if (!isAccountWindow(window)) return windowLabel(window);
  const reset = effectiveReset(window, now);
  return reset == null ? null : formatResetCountdown(reset, now, "");
}

type CanonicalWindowKind = "5h" | "7d" | "fable";

function windowKind(window: UsageWindow): CanonicalWindowKind | null {
  if (window.agent === "antigravity") return null;
  if (window.key === "fable_weekly") return "fable";
  if (window.key === "five_hour" || window.windowMinutes != null && Math.abs(window.windowMinutes - 300) <= 1) return "5h";
  if (window.key === "seven_day" || window.key === "weekly" || window.windowMinutes != null && Math.abs(window.windowMinutes - 10_080) <= 1) return "7d";
  return null;
}

function windowLabel(window: UsageWindow): string {
  if (window.key === "five_hour") return "5h";
  if (window.key === "seven_day" || window.key === "weekly") return "7d";
  return window.label;
}

function tightestWindow(windows: UsageWindow[]): UsageWindow {
  return windows.reduce((tightest, window) => window.usedPercent > tightest.usedPercent ? window : tightest);
}

function windowOrder(window: UsageWindow): number {
  if (window.key === "five_hour") return 0;
  if (window.key === "seven_day" || window.key === "weekly") return 1;
  if (window.key === "fable_weekly") return 2;
  if (window.key === "gemini-5h") return 3;
  if (window.key === "gemini-weekly") return 4;
  if (window.key === "claude-gpt-5h" || window.key === "3p-5h") return 5;
  if (window.key === "claude-gpt-weekly" || window.key === "3p-weekly") return 6;
  return 7;
}

function orderedWindows(windows: UsageWindow[]): UsageWindow[] {
  return windows.slice().sort((a, b) => windowOrder(a) - windowOrder(b) || (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0) || a.key.localeCompare(b.key));
}

/** An account window always counts: at 0% with no reset it is one not yet started (#729).
 * Antigravity plan quota buckets are likewise always shown even when untouched (0%, no reset yet). */
function hasUsageData(window: UsageWindow): boolean {
  return window.usedPercent > 0 || window.resetsAt != null || isAccountWindow(window) || window.agent === "antigravity";
}

/**
 * Codex account windows keep the bare keys `classify_codex` produces. The
 * backend no longer emits the per-model sub-limits from `rateLimitsByLimitId`,
 * which carried their limit id as a key prefix (`codex_bengalfox_weekly`);
 * this guard keeps any snapshot that still does out of the bar and popover.
 */
const CODEX_ACCOUNT_KEY = /^(?:five_hour|weekly|\d+_minutes)$/;

function isCodexSubLimit(window: UsageWindow): boolean {
  return window.agent === "codex" && !CODEX_ACCOUNT_KEY.test(window.key);
}

function nextReset(windows: UsageWindow[], now: number): number | null {
  const resets = windows
    .map((window) => effectiveReset(window, now))
    .filter((value): value is number => value != null);
  return resets.length ? Math.min(...resets) : null;
}

function detailWindowLabel(window: UsageWindow): string {
  if (window.key === "five_hour") return "Session";
  if (window.key === "seven_day" || window.key === "weekly") return "Weekly";
  return window.label;
}

function formatAgo(at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < 60_000) return "just now";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatUpdatedAgo(updatedAt: number, now: number): string {
  return `Updated ${formatAgo(updatedAt, now)}`;
}

/** How one provider's own refreshes are going, apart from what its windows last said. */
type ProviderRefresh = {
  retryAt: number | null;
  error: string | null;
  lastSuccessAt?: number | null;
  lastUpdatedAt?: number | null;
  refused?: Array<{ key: string; label: string; reason: UsageRefusal }>;
  skipped?: UsageRefreshSkip | null;
  liveRefused?: LiveUsageRefused | null;
};

function providerRefresh(usage: UsageSnapshot, agent: UsageAgent): ProviderRefresh | undefined {
  if (agent === "claude") return usage.claude;
  if (agent === "antigravity") return usage.antigravityRefresh;
  return usage.codexRefresh;
}

function refreshPaused(refresh: ProviderRefresh | undefined, now: number): refresh is ProviderRefresh & { retryAt: number } {
  return refresh?.retryAt != null && refresh.retryAt > now;
}

type RefreshNotice = { title: string; detail: string | null; raw: string; tone: "warning" | "info" };

/**
 * Why the button's last press did not ask the provider, while that still
 * holds. A retry pause already has its own notice.
 */
function skipNotice(agent: UsageAgent, refresh: ProviderRefresh, now: number): RefreshNotice | null {
  const skip = refresh.skipped;
  if (!skip || skip.reason === "retryPending" || (skip.nextAt != null && skip.nextAt <= now)) return null;
  const title = skip.reason === "recent"
    ? `${agentName(agent)} was refreshed ${refresh.lastSuccessAt != null ? formatAgo(refresh.lastSuccessAt, now) : "recently"}`
    : skip.reason === "resetInFlight"
      ? "A Codex reset is in progress"
      : `${agentName(agent)} usage is already refreshing`;
  const detail = skip.nextAt != null ? `Next refresh available in ${formatResetCountdown(skip.nextAt, now, "")}` : null;
  return { title, detail, raw: "", tone: "info" };
}

/** A provider's refresh trouble in a few words: what happened, then why, with the raw error kept for the tooltip. */
function refreshNotice(agent: UsageAgent, refresh: ProviderRefresh | undefined, now: number): RefreshNotice | null {
  if (!refresh) return null;
  if (refreshPaused(refresh, now)) {
    return { title: `${agentName(agent)} refresh paused · retry in ${formatResetCountdown(refresh.retryAt, now, "")}`, detail: refresh.error ? errorReason(refresh.error) : null, raw: refresh.error ?? "", tone: "warning" };
  }
  if (refresh.error) return { title: `Couldn't refresh ${agentName(agent)} usage`, detail: errorReason(refresh.error), raw: refresh.error, tone: "warning" };
  return skipNotice(agent, refresh, now);
}

const REFUSAL_COPY: Record<UsageRefusal, string> = {
  earlierWindow: "the reply's reset time is earlier than the shown window's",
  olderObservation: "a newer value had already arrived",
  noDeadline: "the reply had no reset time while the shown window runs",
  notYetStarted: "the window the endpoint saw running had not ended",
  endedWindow: "the reply still had the window that just expired",
};

const LIVE_REFUSAL_COPY: Record<LiveUsageRefused["reason"], string> = {
  launchUnknown: "the tab's Claude account wasn't known when it started",
  launchMismatch: "its tab started under a different Claude account than the one signed in now",
  statuslineMismatch: "the status line reported a different Claude account",
  unidentified: "the signed-in Claude account can't be identified",
};

/**
 * The cause at the end of a chained error, without the addresses before it:
 * "Could not reach …: https://…: Network Error: timed out reading response"
 * reads "Timed out reading response".
 */
function errorReason(error: string): string {
  const parts = error.replace(/https?:\/\/\S+/g, "").split(/:\s+/).map((part) => part.trim()).filter(Boolean);
  const last = parts[parts.length - 1] ?? error.trim();
  return last.charAt(0).toUpperCase() + last.slice(1);
}

function formatCreditBalance(balance: string): string {
  const value = Number(balance);
  return Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : balance;
}

interface UsageClusterProps {
  tier: StatusTier;
  variant?: "status-bar" | "sidebar-icon";
  onOpenAgentSettings?: () => void;
  onOpenUsageDetails?: () => void;
}

/** The status bar's content in the sidebar's footer: usage, live agents and a runtime update, each opening its own details. */
export function SidebarStatus({ onOpenAgentSettings, onOpenUsageDetails }: { onOpenAgentSettings?: () => void; onOpenUsageDetails?: () => void }) {
  const { settings, resources } = useStatus();
  const keepAwake = useKeepAwake();
  return (
    <>
      {settings.visible && settings.usage && <SidebarUsageButton onOpenAgentSettings={onOpenAgentSettings} onOpenUsageDetails={onOpenUsageDetails} />}
      {settings.visible && settings.resources && (resources.agentCount > 0 || resources.orphanCount > 0) && <span className="flex shrink-0 text-xs"><ResourceCluster narrow /></span>}
      <RuntimeStatus tier="icon" />
      {settings.visible && keepAwake.holding && (
        <WithTooltip label={keepAwake.reasons.length ? `Keeping awake: ${keepAwake.reasons.join("; ")}` : `Keeping ${thisComputer} awake`} side="top">
          <span role="img" aria-label="Keeping awake" className="mx-1 size-1.5 shrink-0 rounded-full bg-add" />
        </WithTooltip>
      )}
    </>
  );
}

/** Compact Usage icon button for the left sidebar footer strip, opening the full Usage popover. */
export function SidebarUsageButton({
  onOpenAgentSettings,
  onOpenUsageDetails,
}: {
  onOpenAgentSettings?: () => void;
  onOpenUsageDetails?: () => void;
}) {
  return (
    <UsageCluster
      tier="icon"
      variant="sidebar-icon"
      onOpenAgentSettings={onOpenAgentSettings}
      onOpenUsageDetails={onOpenUsageDetails}
    />
  );
}

function UsageCluster({ tier, variant = "status-bar", onOpenAgentSettings, onOpenUsageDetails }: UsageClusterProps) {
  const { settings, usage, usageRefreshing, usageError } = useStatus();
  const showAntigravityClaudeGpt = useExperimentalSettings()?.antigravityClaudeGptLimits === true;
  const keymap = useKeymap();
  const [open, setOpen] = useState(false);
  const [detailAgent, setDetailAgent] = useState<UsageAgent | null>(null);
  const [detailSide, setDetailSide] = useState<"left" | "right">("right");
  const contentRef = useRef<HTMLDivElement>(null);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const harnesses = useSessionStore().harnesses;
  const available = new Set(harnesses.filter((harness) => harness.available).map((harness) => harness.id));
  const providerProbePending = harnesses.length === 0;
  const windows = usage.windows
    .filter((window) => providerProbePending || available.has(window.agent))
    .filter((window) => hasUsageData(window) && !isCodexSubLimit(window))
    .filter((window) => showAntigravityClaudeGpt || window.agent !== "antigravity" || !isAntigravityClaudeGptLimit(window))
    .sort((a, b) => b.usedPercent - a.usedPercent);
  const compactMode = settings.usageMode === "compact";
  const now = useCountdownNow([
    ...windows.map((window) => window.resetsAt),
    // Each window turns last known by itself, with no snapshot to say so (#772).
    ...windows.map((window) => window.updatedAt + USAGE_STALE_MS),
    usage.claude?.retryAt ?? null,
    usage.codexRefresh?.retryAt ?? null,
    usage.antigravityRefresh?.retryAt ?? null,
    usage.claude?.skipped?.nextAt ?? null,
    usage.codexRefresh?.skipped?.nextAt ?? null,
    usage.antigravityRefresh?.skipped?.nextAt ?? null,
  ]);
  const expiredRefreshAttempted = useRef<Set<string>>(new Set());
  const expiredRefreshKey = windows
    .filter((window) => usageExpired(window, now) && !refreshPaused(providerRefresh(usage, window.agent), now))
    .map((window) => `${window.agent}:${window.key}:${window.resetsAt}:${window.updatedAt}`)
    .join("|");
  useEffect(() => {
    if (!settings.usage || usageRefreshing || !expiredRefreshKey) return;
    const keys = expiredRefreshKey.split("|");
    const unseen = keys.filter((key) => !expiredRefreshAttempted.current.has(key));
    if (unseen.length === 0) return;
    for (const key of unseen) expiredRefreshAttempted.current.add(key);
    void Promise.resolve(refreshUsage()).catch(() => {});
  }, [settings.usage, usageRefreshing, expiredRefreshKey]);
  // The details panel sits beside the popover; it moves to the left when the
  // right edge of the viewport leaves no room for it.
  const detailOpen = open && detailAgent != null;
  useLayoutEffect(() => {
    if (!detailOpen) return;
    const place = () => {
      const rect = contentRef.current?.getBoundingClientRect();
      if (!rect) return;
      const roomRight = window.innerWidth - rect.right;
      setDetailSide(roomRight < DETAIL_PANEL_SPACE && rect.left > roomRight ? "left" : "right");
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [detailOpen]);
  const isSidebarIcon = variant === "sidebar-icon";
  if (!isSidebarIcon && (!settings.usage || (!providerProbePending && !AGENTS.some((agent) => available.has(agent))))) return null;

  const groups = AGENTS.flatMap((agent) => {
    const agentWindows = windows.filter((window) => window.agent === agent);
    return agentWindows.length ? [{ agent, windows: agentWindows, tightest: tightestWindow(agentWindows) }] : [];
  }).sort((a, b) => b.tightest.usedPercent - a.tightest.usedPercent);
  if (groups.length === 0 && !usageError) return null;
  const usageLabel = groups.length
    ? groups.flatMap(({ agent, windows: agentWindows }) => orderedWindows(agentWindows).map((window) => {
      const reset = effectiveReset(window, now);
      return `${agentName(agent)} ${windowLabel(window)} ${Math.round(shownPercent(window, settings.percent))}% ${settings.percent}${usageExpired(window, now) ? ", window expired; awaiting update" : reset == null ? "" : `, resets ${formatResetCountdown(reset, now, "")}`}`;
    })).join("; ")
    : isSidebarIcon ? "Usage & quota" : "Usage unavailable";
  const primaryWindow = groups[0]?.tightest ?? null;
  const isErrorTone = usageError != null || (primaryWindow != null && !usageStale(primaryWindow, now) && primaryWindow.usedPercent >= 80);
  const isWarningTone = !isErrorTone && primaryWindow != null && !usageStale(primaryWindow, now) && primaryWindow.usedPercent >= 60;
  const statsKeyShortcuts = keymap["app.stats"].map((binding) => ariaKeyShortcut(binding)).filter(Boolean).join(" ") || undefined;
  const detailGroup = groups.find(({ agent }) => agent === detailAgent) ?? null;
  // Claude's notice also explains an empty popover; Codex's and Antigravity's only matter beside their windows.
  const notices: Array<RefreshNotice & { key: string }> = usageError
    ? [{ key: "app", title: "Couldn't refresh usage", detail: errorReason(usageError), raw: usageError, tone: "warning" }]
    : AGENTS.filter((agent) => agent === "claude" || groups.some((group) => group.agent === agent))
      .flatMap((agent) => {
        const notice = refreshNotice(agent, providerRefresh(usage, agent), now);
        return notice ? [{ key: agent, ...notice }] : [];
      });

  const closeAnd = (action?: () => void) => {
    setOpen(false);
    setDetailAgent(null);
    action?.();
  };

  const confirmReset = async () => {
    setResetting(true);
    setResetError(null);
    try {
      await resetCodexUsage();
      setResetConfirmOpen(false);
    } catch (reason) {
      setResetError(errorMessage(reason));
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setDetailAgent(null);
      }}
    >
      {isSidebarIcon ? (
        <WithTooltip label="Usage & quota" shortcut="app.stats" side="top">
          <PopoverPrimitive.Trigger asChild>
            <Button
              variant="ghost"
              aria-label={usageLabel}
              aria-keyshortcuts={statsKeyShortcuts}
              data-testid="sidebar-footer-usage"
              data-usage-tone={isErrorTone ? "error" : isWarningTone ? "warning" : "normal"}
              className={cn(
                "h-7 shrink-0 gap-1 rounded-md px-2 text-xs font-medium tabular-nums focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-3.5 @max-[220px]/sidebar-footer:gap-0.5 @max-[220px]/sidebar-footer:px-1.5",
                isErrorTone
                  ? "bg-pill-error-bg text-pill-error-fg ring-1 ring-inset ring-pill-error-border hover:bg-pill-error-bg"
                  : isWarningTone
                    ? "bg-pill-waiting-bg text-pill-waiting-fg ring-1 ring-inset ring-pill-waiting-border hover:bg-pill-waiting-bg"
                    : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              {usageError && !primaryWindow ? <TriangleAlert /> : <BarChart3 />}
              <span>{primaryWindow ? `${Math.round(shownPercent(primaryWindow, settings.percent))}%` : "Usage"}</span>
            </Button>
          </PopoverPrimitive.Trigger>
        </WithTooltip>
      ) : (
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          className="h-[19px] min-w-0 max-w-full overflow-hidden rounded-sm px-1.5 leading-[18px] text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          aria-label={usageLabel}
        >
          {groups.length ? (
            <span className="flex min-w-0 items-center whitespace-nowrap tabular-nums">
              {groups.map(({ agent, windows: agentWindows, tightest }, index) => {
                // Width can force fewer windows; a Compact preference can too. Neither ever adds more.
                const shown = tier === "full" && !compactMode ? orderedWindows(agentWindows) : [tightest];
                const qualifyAntigravity = agent === "antigravity" && showAntigravityClaudeGpt && agentWindows.some(isAntigravityClaudeGptLimit);
                return (
                  <span
                    key={agent}
                    data-usage-agent={agent}
                    className={cn(
                      "flex min-w-0 items-center gap-1.5",
                      index < groups.length - 1 && "mr-2 border-r border-hairline pr-2.5",
                    )}
                  >
                    <AgentMark id={agent} className="size-3 text-foreground" decorative brand />
                    <span
                      aria-hidden
                      data-usage-meter={tightest.key}
                      className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-hairline-strong"
                    >
                      <i
                        className={cn("block h-full rounded-full", usageMeterClass(tightest, now))}
                        style={{ width: `${shownPercent(tightest, settings.percent)}%` }}
                      />
                    </span>
                    {tier !== "icon" ? shown.map((window, windowIndex) => {
                      const trailer = windowTrailer(window, now, qualifyAntigravity);
                      return (
                        <span
                          key={window.key}
                          data-usage-window={windowKind(window) ?? window.key}
                          className={cn("flex shrink-0 items-center gap-1", usageTextClass(window, now))}
                        >
                          {windowIndex > 0 ? <span aria-hidden className="text-faint">·</span> : null}
                          {usageStale(window, now) ? <TriangleAlert className="size-3" aria-label="Stale usage data" /> : null}
                          <span className="font-medium">{Math.round(shownPercent(window, settings.percent))}% {settings.percent}</span>
                          {trailer ? <span className="text-faint">{trailer}</span> : null}
                        </span>
                      );
                    }) : null}
                  </span>
                );
              })}
            </span>
          ) : (
            "Usage —"
          )}
        </button>
      </PopoverPrimitive.Trigger>
      )}
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          side="top"
          align="start"
          sideOffset={5}
          collisionPadding={12}
          sticky="always"
          ref={contentRef}
          data-usage-popover
          data-status-context-exempt
          onContextMenu={(event) => { suppressNativeContextMenu(event); event.stopPropagation(); }}
          className="relative z-(--z-menu) flex w-[380px] max-w-[calc(100vw-1rem)] flex-col rounded-panel bg-popover text-popover-foreground shadow-elevated hairline outline-none data-[state=open]:animate-fade-in max-[760px]:max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] max-[760px]:overflow-y-auto max-[760px]:overscroll-contain max-[760px]:scrollbar-thin"
        >
          {/* The card scrolls here, not on Content, so the details panel beside it is never clipped. Stacked below 760px, Content scrolls both. */}
          <div
            data-usage-scroll
            className="max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-panel p-3.5 scrollbar-thin max-[760px]:max-h-none max-[760px]:overflow-visible"
          >
          <div className="flex items-center gap-2 px-1 pb-3">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium leading-none text-foreground">Usage</div>
              <div className="mt-1.5 text-2xs leading-none text-faint">Rolling limits, closest first</div>
            </div>
            <Segmented
              aria-label="Show usage as"
              value={settings.percent}
              onChange={(percent) => void setStatusSettings({ percent })}
              className="h-6 text-2xs"
              options={[
                { value: "used", label: "Used" },
                { value: "remaining", label: "Left" },
              ]}
            />
            <button
              type="button"
              aria-label="Refresh usage"
              disabled={usageRefreshing}
              onClick={() => void refreshUsage(true)}
              className="flex size-6 items-center justify-center rounded-control text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              {usageRefreshing ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RefreshCw className="size-3.5" />}
            </button>
          </div>
          {notices.length ? (
            <div role="status" className="mb-2.5 flex flex-col gap-1.5">
              {notices.map((notice) => (
                <div
                  key={notice.key}
                  title={notice.raw || undefined}
                  data-usage-notice={notice.tone}
                  className={cn(
                    "flex items-start gap-2 rounded-control px-2.5 py-2 ring-1 ring-inset",
                    notice.tone === "warning" ? "bg-pill-waiting-bg ring-pill-waiting-border" : "bg-surface-subtle ring-border-subtle",
                  )}
                >
                  {notice.tone === "warning"
                    ? <TriangleAlert className="mt-px size-3.5 shrink-0 text-pill-waiting-fg" aria-hidden />
                    : <History className="mt-px size-3.5 shrink-0 text-faint" aria-hidden />}
                  <div className="min-w-0 text-xs leading-snug">
                    <div className="text-foreground">{notice.title}</div>
                    {notice.detail ? <div className="mt-0.5 truncate text-muted-foreground">{notice.detail}</div> : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {windows.length ? (
            <ul className="overflow-hidden rounded-control bg-surface-subtle ring-1 ring-inset ring-border-subtle">
              {groups.map(({ agent, windows: agentWindows, tightest }, index) => {
                // Compact pairs the tightest window's percent with that window's own reset;
                // Detailed lists every window with its own reset, so its headline is the soonest one.
                const reset = compactMode ? effectiveReset(tightest, now) : nextReset(agentWindows, now);
                const resetLabel = reset == null ? null : compactMode ? usageResetLabel(reset, now) : nextResetLabel(reset, now);
                const lastKnown = agentWindows.some((window) => usageStale(window, now));
                return (
                  <li key={agent} className={cn(index > 0 && "border-t border-hairline")}>
                    <button
                      type="button"
                      data-usage-compact-agent={compactMode ? agent : undefined}
                      aria-expanded={detailAgent === agent}
                      aria-label={`${agentName(agent)}${resetLabel == null ? "" : `, ${resetLabel}`}`}
                      onClick={() => setDetailAgent((current) => current === agent ? null : agent)}
                      className={cn(
                        "group/agent flex w-full flex-col gap-2.5 px-3 py-2.5 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                        detailAgent === agent && "bg-selected hover:bg-selected",
                      )}
                    >
                      <div className="flex w-full items-center gap-2">
                        <AgentMark id={agent} className="size-3.5 shrink-0" decorative brand />
                        <span className="text-xs font-medium text-foreground">{agentName(agent)}</span>
                        {lastKnown ? (
                          <span className="text-xs text-faint" title="These numbers are from the last successful refresh">
                            Last known
                          </span>
                        ) : null}
                        <span className="ml-auto truncate text-2xs tabular-nums text-faint">
                          {resetLabel}
                        </span>
                        {compactMode ? (
                          <span className={cn("shrink-0 text-xs font-medium tabular-nums", usageTextClass(tightest, now))}>
                            {Math.round(shownPercent(tightest, settings.percent))}%
                          </span>
                        ) : null}
                        <ChevronRight className={cn("size-3.5 shrink-0 text-faint transition-transform", detailAgent === agent && "text-muted-foreground")} />
                      </div>
                      {!compactMode ? (
                        <div className="grid w-full grid-cols-[minmax(2.75rem,auto)_minmax(3.5rem,1fr)_2.5rem_4.5rem] items-center gap-x-3 gap-y-2 pl-[22px] pr-[22px]">
                          {orderedWindows(agentWindows).map((window) => {
                            const isTightest = window.key === tightest.key;
                            const percent = Math.round(shownPercent(window, settings.percent));
                            const label = windowLabel(window);
                            return (
                              <Fragment key={window.key}>
                                <span title={label} className="max-w-[9rem] truncate text-2xs text-muted-foreground">{label}</span>
                                <span className="h-1 overflow-hidden rounded-full bg-hairline-strong">
                                  <span
                                    className={cn("block h-full rounded-full", isTightest ? usageMeterClass(window, now) : "bg-muted-foreground/40")}
                                    style={{ width: `${shownPercent(window, settings.percent)}%` }}
                                  />
                                </span>
                                <span className={cn("text-right text-2xs font-medium tabular-nums", isTightest ? usageTextClass(window, now) : "text-muted-foreground")}>
                                  {percent}%
                                </span>
                                <span data-usage-row-reset={window.key} title={rowResetText(window, now) || undefined} className="truncate text-right text-2xs tabular-nums text-faint">
                                  {rowResetText(window, now)}
                                </span>
                              </Fragment>
                            );
                          })}
                        </div>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="rounded-lg bg-well/50 px-3 py-6 text-center text-xs text-faint ring-1 ring-inset ring-hairline">
              Usage appears after a Claude turn, or a Codex or Antigravity refresh.
            </div>
          )}
          <div className="mt-3 flex items-center gap-2 border-t border-hairline px-1 pt-2.5">
            <button
              type="button"
              disabled={!onOpenUsageDetails}
              onClick={() => closeAnd(onOpenUsageDetails)}
              className="-ml-1 flex items-center gap-1.5 rounded-md px-1 py-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-60"
            >
              <History className="size-3.5" />
              <span>Open usage</span>
            </button>
            <span className="ml-auto text-2xs text-faint">Status bar</span>
            <Segmented
              aria-label="Usage layout"
              value={settings.usageMode}
              onChange={(usageMode) => void setStatusSettings({ usageMode })}
              className="h-6 text-2xs"
              options={[
                { value: "detailed", label: "Detailed" },
                { value: "compact", label: "Compact" },
              ]}
            />
          </div>
          </div>
          {detailGroup ? (
            <AgentUsageDetail
              agent={detailGroup.agent}
              side={detailSide}
              windows={detailGroup.windows}
              now={now}
              percent={settings.percent}
              codex={usage.codex}
              refresh={providerRefresh(usage, detailGroup.agent)}
              refreshFailed={usageError != null}
              resetError={resetError}
              onReset={() => {
                setResetError(null);
                setResetConfirmOpen(true);
              }}
              onOpenAgentSettings={() => closeAnd(onOpenAgentSettings)}
            />
          ) : null}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
    <Dialog open={resetConfirmOpen} onOpenChange={setResetConfirmOpen}>
      <DialogContent width="max-w-[26rem]" data-status-context-exempt>
        <DialogHeader>
          <DialogTitle>Reset Codex limits?</DialogTitle>
          <DialogDescription>
            This uses one rate-limit reset and immediately resets every eligible Codex usage window.
          </DialogDescription>
        </DialogHeader>
        {resetError ? <div role="alert" className="rounded-control px-3 py-2 text-xs text-pill-error-fg ring-1 ring-inset ring-pill-error-border">{resetError}</div> : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => setResetConfirmOpen(false)} disabled={resetting}>Cancel</Button>
          <Button onClick={() => void confirmReset()} disabled={resetting}>
            {resetting ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCcw />}
            {resetting ? "Resetting…" : "Reset now"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}

function AgentUsageDetail({
  agent,
  side,
  windows,
  now,
  percent,
  codex,
  refresh,
  refreshFailed,
  resetError,
  onReset,
  onOpenAgentSettings,
}: {
  agent: UsageAgent;
  side: "left" | "right";
  windows: UsageWindow[];
  now: number;
  percent: StatusBarSettings["percent"];
  codex: ReturnType<typeof useStatus>["usage"]["codex"];
  refresh: ProviderRefresh | undefined;
  /** The refresh never reached the app's own backend, so no provider answered. */
  refreshFailed: boolean;
  resetError: string | null;
  onReset: () => void;
  onOpenAgentSettings: () => void;
}) {
  const resetCredits = agent === "codex" ? codex?.resetCredits : undefined;
  const credits = agent === "codex" ? codex?.credits : undefined;
  // Claude's windows also arrive live after each turn, apart from its refreshes:
  // the newest of either is when this usage was last current, and a failed
  // refresh under newer live values has not left them behind.
  const newest = Math.max(...windows.map((window) => window.updatedAt));
  const answeredAt = refresh?.lastSuccessAt ?? 0;
  // "Last refreshed" is when an answer changed what is shown (#729). A runtime
  // before #729 sends no lastUpdatedAt, and there every answer did.
  const updatedAt = refresh?.lastUpdatedAt === undefined ? answeredAt : refresh.lastUpdatedAt ?? 0;
  const refreshedAt = Math.max(updatedAt, newest);
  const lastKnown = newest > answeredAt ? "" : " Showing last known usage.";
  // The provider answered after the newest values and replaced none of them.
  const checkedOnly = answeredAt > refreshedAt;
  // Refusals that leave an older window up: the shown one still predates the answer.
  const stuck = (refresh?.refused ?? []).filter((refused) => refused.reason !== "olderObservation"
    && windows.some((window) => window.key === refused.key && window.updatedAt <= answeredAt));
  return (
    <aside
      data-usage-detail={agent}
      data-usage-detail-side={side}
      className={cn(
        "absolute bottom-0 max-h-[var(--radix-popover-content-available-height)] w-[300px] overflow-x-hidden overflow-y-auto rounded-panel bg-popover p-3.5 text-popover-foreground shadow-elevated hairline scrollbar-thin max-[760px]:static max-[760px]:mx-3.5 max-[760px]:mb-3.5 max-[760px]:max-h-none max-[760px]:w-auto max-[760px]:overflow-visible",
        side === "left" ? "right-[calc(100%+6px)]" : "left-[calc(100%+6px)]",
      )}
    >
      <div className="flex items-center gap-2">
        <AgentMark id={agent} className="size-4 text-muted-foreground" decorative brand />
        <span className="text-xs font-medium">{agentName(agent)}</span>
      </div>
      <div className="my-3 border-t border-hairline" />
      <div className="flex flex-col gap-3">
        {orderedWindows(windows).map((window) => {
          const shown = Math.round(shownPercent(window, percent));
          const reset = effectiveReset(window, now);
          return (
            <div key={window.key}>
              <div className="mb-1.5 text-xs font-medium">{detailWindowLabel(window)}</div>
              <div className="h-1.5 overflow-hidden rounded-[8px] bg-hairline-strong">
                <div className={cn("h-full rounded-[8px]", usageMeterClass(window, now))} style={{ width: `${shownPercent(window, percent)}%` }} />
              </div>
              <div className="mt-1 flex items-center justify-between gap-3 text-2xs tabular-nums text-muted-foreground">
                <span>{shown}% {percent}{usageStale(window, now) ? " (last known)" : ""}</span>
                {reset != null ? <span>{usageResetLabel(reset, now)}</span> : null}
              </div>
              <div className="mt-0.5 text-2xs text-faint">{formatUpdatedAgo(window.updatedAt, now)}</div>
            </div>
          );
        })}
      </div>
      <div data-usage-freshness className="mt-3 border-t border-hairline pt-2.5 text-2xs text-muted-foreground">
        <div>{refreshedAt > 0 ? `Last refreshed ${formatAgo(refreshedAt, now)}` : "Not refreshed yet"}</div>
        {checkedOnly ? <div data-usage-checked className="mt-1">Checked {formatAgo(answeredAt, now)} · no newer usage</div> : null}
        {stuck.map((refused) => (
          <div key={refused.key} data-usage-refused={refused.key} className="mt-0.5 text-faint">
            {refused.label} kept: {REFUSAL_COPY[refused.reason] ?? "the reply did not replace it"}
          </div>
        ))}
        {refresh?.liveRefused ? (
          <div data-usage-live-refused className="mt-1 flex items-start gap-1 text-warning">
            <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden />
            <span>
              Live usage from a turn was refused {formatAgo(refresh.liveRefused.at, now)}:{" "}
              {LIVE_REFUSAL_COPY[refresh.liveRefused.reason] ?? "its account did not match"}.
            </span>
          </div>
        ) : null}
        {refreshPaused(refresh, now) || refresh?.error || refreshFailed ? (
          <div className="mt-1 flex items-start gap-1 text-warning">
            <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden />
            <span>
              {refreshPaused(refresh, now)
                ? `Refresh paused; retry in ${formatResetCountdown(refresh.retryAt, now, "")}.${lastKnown}`
                : `Last refresh failed.${lastKnown}`}
            </span>
          </div>
        ) : null}
      </div>
      {credits ? (
        <div className="mt-3 border-t border-hairline pt-2.5 text-2xs text-muted-foreground">
          <span className="font-medium text-foreground">Credits</span>
          <span className="ml-2">{credits.unlimited ? "Unlimited" : credits.balance ? formatCreditBalance(credits.balance) : credits.hasCredits ? "Available" : "None available"}</span>
        </div>
      ) : null}
      {resetCredits && resetCredits.availableCount > 0 ? (
        <div className="mt-3 border-t border-hairline pt-2.5">
          <div className="text-2xs font-medium">
            {resetCredits.availableCount === 1 ? "1 rate-limit reset available" : `${resetCredits.availableCount} rate-limit resets available`}
          </div>
          {resetCredits.nextExpiresAt ? (
            <div className="mt-0.5 text-2xs text-faint">Expires in {formatResetCountdown(resetCredits.nextExpiresAt, now, "—")}</div>
          ) : null}
          <button type="button" onClick={onReset} className="mt-2 rounded-sm text-2xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
            Reset now
          </button>
          {resetError ? <div role="alert" className="mt-1.5 text-2xs text-destructive">{resetError}</div> : null}
        </div>
      ) : null}
      <div className="mt-3 border-t border-hairline pt-2.5">
        <div className="text-2xs font-medium text-faint">{agentName(agent)} Account</div>
        <button
          type="button"
          onClick={onOpenAgentSettings}
          className="mt-1 flex w-full items-center rounded-md px-0.5 py-1 text-left text-2xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        >
          <span>System default</span>
          <ChevronRight className="ml-auto size-3.5 text-faint" />
        </button>
      </div>
    </aside>
  );
}
