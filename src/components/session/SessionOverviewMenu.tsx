import { basename, dirName, fileName } from "@/lib/paths";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Popover } from "radix-ui";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleX,
  EllipsisVertical,
  File,
  FileCode2,
  FileDiff,
  FileText,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Globe,
  Image as ImageIcon,
  Monitor,
  Network,
  Plug,
  Puzzle,
  RefreshCw,
  Sparkles,
  SquareMenu,
  SquareTerminal,
  Target,
} from "@/icons";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { WithTooltip } from "@/components/ui/tooltip";
import { isDrawableImage } from "@/components/chat/AttachmentPreview";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { gh } from "@/lib/api";
import { useTabLogEvents } from "@/lib/agentEvents";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { cn } from "@/lib/cn";
import { openArtifactTab, openAttachment, openDiff, setLastFocused } from "@/lib/editors";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { openImageViewer, type ViewerImage } from "@/lib/imageViewer";
import { localGitSource, type GitSource } from "@/lib/gitSource";
import { useLocalArtifacts, type LocalArtifactRecord } from "@/lib/localArtifacts";
import { isOptimisticSessionId, stableSessionKey } from "@/lib/optimisticSession";
import { consumeNewSessionOverview, onNewSessionOverview } from "@/lib/newSessionOverview";
import { showRunView, useRun } from "@/lib/orchestration";
import { showPanelBackgroundTask, showPanelTab, type PanelTab } from "@/lib/panelTab";
import { onPrLinksChanged } from "@/lib/prLinks";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { sessionPrs } from "@/lib/sessionPrs";
import { openTarget, setActiveTab } from "@/lib/sessions";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { getSwarmSnapshot, type SwarmSnapshot } from "@/lib/swarmClient";
import { resolveEffectiveSwarmId, useActiveSwarmSelection, useSessionSwarmInfo } from "@/lib/swarmCommand";
import { useTerminals, type TerminalPane } from "@/lib/terminal";
import { buildTranscript } from "@/lib/transcript";
import type { AgentEvent, Goal } from "@/types/events";
import type { Run } from "@/types/orchestration";
import type { ChangedFile, SessionEntry } from "@/types/session";

const INITIAL_VISIBLE_COUNT = 4;
const POPOVER_EDGE_INSET_PX = 8;

/**
 * Compute the Radix Popover `alignOffset` (for `side="bottom"` and `align="end"`)
 * that shifts the Overview menu rightward so its right edge hugs the conversation
 * column's right edge with a subtle inset instead of stopping left of the panel
 * toggle (or window controls) and covering chat messages.
 */
export function computeOverviewAlignOffset(
  triggerRight: number,
  containerRight: number,
  edgeInsetPx = POPOVER_EDGE_INSET_PX,
): number {
  if (!Number.isFinite(triggerRight) || !Number.isFinite(containerRight)) return 0;
  const shiftRight = Math.max(0, Math.round(containerRight - edgeInsetPx - triggerRight));
  return shiftRight > 0 ? -shiftRight : 0;
}

export interface OverviewPullRequest {
  number: number;
  title: string;
  url?: string;
  state?: "OPEN" | "MERGED" | "CLOSED" | "DRAFT";
}

export interface OverviewSubagent {
  id: string;
  name: string;
  label: string;
  state: "working" | "waiting" | "blocked" | "done" | "stopped" | "killed";
  sessionId?: string;
  tabId?: string;
  worker?: SwarmWorker;
}

export interface OverviewBackgroundTask {
  id: string;
  label: string;
  status: "running" | "done" | "error";
  paneId?: string;
}

export interface OverviewGoal {
  id: string;
  objective: string;
  status: Goal["status"];
  source?: "codex" | "swarm" | "run";
}

export interface OverviewArtifact {
  slug: string;
  title: string;
  kind?: LocalArtifactRecord["kind"];
  version?: number;
}

export interface OverviewModifiedFile {
  path: string;
  status?: ChangedFile["status"];
  additions?: number;
  deletions?: number;
  oldPath?: string;
}

export interface OverviewUpload {
  id: string;
  name: string;
  kind: "image" | "file";
  url?: string;
  path?: string;
  sentAt?: string;
}

export interface OverviewCloudTerminal {
  id: string;
  title?: string;
  exited?: boolean;
  exitCode?: number | null;
}

export type OverviewSectionKey = "prs" | "subagents" | "tasks" | "goals" | "artifacts" | "modifiedFiles" | "uploads";

export interface SessionOverviewMenuProps {
  session: SessionEntry;
  activeTabId?: string | null;
  logSessionId?: string;
  gitSource?: GitSource | null;
  isGit?: boolean;
  local?: boolean;
  cloud?: boolean;
  calmHeader?: boolean;
  hasBrowser?: boolean;
  hasArtifacts?: boolean;
  hasComputer?: boolean;
  hasPorts?: boolean;
  /** Cloud RPC client for reading remote swarm snapshots (`swarm.getSnapshot`, B3). */
  cloudClient?: WorkspaceRpcClient | null;
  cloudTerminals?: readonly OverviewCloudTerminal[];
  className?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Optional explicit data overrides (defaults to live session stores/events when omitted). */
  pullRequests?: readonly OverviewPullRequest[];
  subagents?: readonly OverviewSubagent[];
  backgroundTasks?: readonly OverviewBackgroundTask[];
  goals?: readonly OverviewGoal[];
  artifacts?: readonly OverviewArtifact[];
  modifiedFiles?: readonly OverviewModifiedFile[];
  uploads?: readonly OverviewUpload[];
  /** Optional action callback overrides. */
  onOpenReview?: () => void;
  onOpenFiles?: () => void;
  onOpenTerminal?: () => void;
  onOpenPanelTab?: (tab: PanelTab) => void;
  onSelectPr?: (pr: OverviewPullRequest) => void;
  onOpenPrExternal?: (pr: OverviewPullRequest) => void;
  onSelectSubagent?: (subagent: OverviewSubagent) => void;
  onSelectTask?: (task: OverviewBackgroundTask) => void;
  onSelectGoal?: (goal: OverviewGoal) => void;
  onSelectArtifact?: (artifact: OverviewArtifact) => void;
  onSelectModifiedFile?: (file: OverviewModifiedFile) => void;
  onSelectUpload?: (upload: OverviewUpload) => void;
}

function safeAssetUrl(path: string): string | undefined {
  try {
    return convertFileSrc(path);
  } catch {
    return undefined;
  }
}

/** Extract the latest active/completed goal from tab events plus any swarm or run goal. */
export function extractOverviewGoals(
  events: readonly AgentEvent[],
  swarmSnapshot: SwarmSnapshot | null,
  run: Run | null | undefined,
): OverviewGoal[] {
  const result: OverviewGoal[] = [];
  let latestCodexGoal: Goal | null = null;
  for (const event of events) {
    if (event.payload.type === "goal_updated") {
      latestCodexGoal = event.payload.goal;
    } else if (event.payload.type === "goal_cleared") {
      latestCodexGoal = null;
    }
  }
  if (latestCodexGoal?.objective?.trim()) {
    result.push({
      id: "codex-goal",
      objective: latestCodexGoal.objective.trim(),
      status: latestCodexGoal.status,
      source: "codex",
    });
  }
  const swarmGoalText =
    swarmSnapshot?.overview?.overview?.goal?.title?.trim() || swarmSnapshot?.goal?.trim() || "";
  if (swarmGoalText && !result.some((g) => g.objective === swarmGoalText)) {
    const allDone =
      (swarmSnapshot?.workers.length ?? 0) > 0 &&
      swarmSnapshot!.workers.every((w) => w.state === "done" || w.state === "killed");
    result.push({
      id: `swarm:${swarmSnapshot!.swarmId}`,
      objective: swarmGoalText,
      status: allDone ? "complete" : "active",
      source: "swarm",
    });
  }
  const runGoalText = run?.goal?.trim() || "";
  if (runGoalText && !result.some((g) => g.objective === runGoalText)) {
    const status: Goal["status"] =
      run!.state === "done"
        ? "complete"
        : run!.state === "stopped" || run!.state === "failed"
          ? "blocked"
          : "active";
    result.push({
      id: `run:${run!.id}`,
      objective: runGoalText,
      status,
      source: "run",
    });
  }
  return result;
}

/** Extract user-uploaded images and file attachments from recorded tab events. */
export function extractOverviewUploads(events: readonly AgentEvent[]): OverviewUpload[] {
  const seen = new Set<string>();
  const uploads: OverviewUpload[] = [];
  for (const event of events) {
    if (event.payload.type !== "user_message") continue;
    const sentAt = event.messageTs ?? event.ts;
    for (const img of event.payload.images ?? []) {
      const name = img.name?.trim() || basename(img.url) || "Image";
      const key = `img:${img.url || name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uploads.push({
        id: `${event.seq}:${key}`,
        name,
        kind: "image",
        url: img.url,
        sentAt,
      });
    }
    for (const file of event.payload.files ?? []) {
      const name = file.name?.trim() || basename(file.path) || "File";
      const key = `file:${file.path || name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uploads.push({
        id: `${event.seq}:${key}`,
        name,
        kind: isDrawableImage(name) ? "image" : "file",
        path: file.path,
        sentAt,
      });
    }
  }
  return uploads;
}

const SUBAGENT_STATE_RANK: Record<OverviewSubagent["state"], number> = {
  working: 0,
  waiting: 1,
  blocked: 2,
  done: 3,
  stopped: 4,
  killed: 5,
};

/** Merge swarm workers, run pieces, and transcript subagent lifecycle events into one deduplicated list. */
export function extractOverviewSubagents(
  swarmWorkers: readonly SwarmWorker[],
  run: Run | null | undefined,
  events: readonly AgentEvent[],
): OverviewSubagent[] {
  const byKey = new Map<string, OverviewSubagent>();

  for (const worker of swarmWorkers) {
    const key = `swarm:${worker.name}`;
    byKey.set(key, {
      id: worker.id || key,
      name: worker.name,
      label: `Team agent (${worker.name})`,
      state: worker.state,
      sessionId: worker.sessionId,
      tabId: worker.tabId,
      worker,
    });
  }

  for (const piece of run?.pieces ?? []) {
    const key = `piece:${piece.id}`;
    if (byKey.has(key)) continue;
    const state: OverviewSubagent["state"] =
      piece.state === "running" || piece.state === "verifying"
        ? "working"
        : piece.state === "done"
          ? "done"
          : piece.state === "failed" || piece.state === "blocked" || piece.state === "stalled"
            ? "blocked"
            : piece.state === "stopped" || piece.state === "skipped"
              ? "stopped"
              : "waiting";
    byKey.set(key, {
      id: key,
      name: piece.title || piece.id,
      label: piece.title || piece.id,
      state,
    });
  }

  const eventSubagents = new Map<string, { label: string; done: boolean }>();
  for (const event of events) {
    if (event.payload.type === "subagent_started") {
      eventSubagents.set(event.payload.agentId, {
        label: event.payload.label?.trim() || event.payload.agentId,
        done: false,
      });
    } else if (event.payload.type === "subagent_completed") {
      const prev = eventSubagents.get(event.payload.agentId);
      eventSubagents.set(event.payload.agentId, {
        label: prev?.label || event.payload.agentId,
        done: true,
      });
    }
  }
  for (const [agentId, info] of eventSubagents) {
    const key = `event:${agentId}`;
    if (byKey.has(key)) continue;
    byKey.set(key, {
      id: key,
      name: info.label,
      label: info.label,
      state: info.done ? "done" : "working",
    });
  }

  return [...byKey.values()].sort(
    (a, b) => SUBAGENT_STATE_RANK[a.state] - SUBAGENT_STATE_RANK[b.state],
  );
}

/** Merge session shell terminals, cloud terminals, and background_tasks_changed events. */
export function extractOverviewBackgroundTasks(
  session: SessionEntry,
  terminalPanes: readonly TerminalPane[],
  cloudTerminals: readonly OverviewCloudTerminal[],
  events: readonly AgentEvent[],
): OverviewBackgroundTask[] {
  const tasks: OverviewBackgroundTask[] = [];
  const seenIds = new Set<string>();

  const agentPaneIds = new Set(session.tabs.map((tab) => tab.pane).filter(Boolean));
  const sessionPanes = terminalPanes.filter(
    (pane) => pane.sessionId === session.id && !pane.hidden && !agentPaneIds.has(pane.id),
  );

  sessionPanes.forEach((pane, idx) => {
    const id = `pane:${pane.id}`;
    seenIds.add(id);
    tasks.push({
      id,
      paneId: pane.id,
      label: pane.title?.trim() || `Shell ${idx + 1}`,
      status: !pane.exited ? "running" : pane.exitCode && pane.exitCode !== 0 ? "error" : "done",
    });
  });

  cloudTerminals.forEach((terminal, idx) => {
    const id = `cloud-term:${terminal.id}`;
    if (seenIds.has(id)) return;
    seenIds.add(id);
    tasks.push({
      id,
      paneId: terminal.id,
      label: terminal.title?.trim() || `Terminal ${idx + 1}`,
      status: !terminal.exited
        ? "running"
        : terminal.exitCode && terminal.exitCode !== 0
          ? "error"
          : "done",
    });
  });

  let latestBgTasks: { id: string; label?: string; kind?: string }[] = [];
  for (const event of events) {
    if (event.payload.type === "background_tasks_changed") latestBgTasks = event.payload.tasks;
  }
  // Only structured tasks may need the same replay corrections as chat.
  if (latestBgTasks.some(task => task.kind === "background")) {
    latestBgTasks = buildTranscript(events.filter(({ payload }) =>
      payload.type === "background_tasks_changed" || payload.type === "tool_call_started" || payload.type === "tool_call_completed"
    ), false).tasks;
  }
  for (const bg of latestBgTasks) {
    const id = `bg:${bg.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    tasks.push({
      id,
      label: bg.label?.trim() || bg.kind?.trim() || bg.id,
      status: "running",
    });
  }

  return tasks;
}

/** 2x2 dot indicator matching active subagent rows in the overview card. */
/** A subagent still open: the subagent wave while it works, still and set back while it waits. */
function SubagentActiveDots({ pulsing }: { pulsing: boolean }) {
  return <StatusPinwheel state={pulsing ? "subagent" : "queued"} decorative />;
}

function PrStateIcon({ state }: { state?: OverviewPullRequest["state"] }) {
  if (state === "MERGED") {
    return <GitMerge aria-hidden className="size-3.5 shrink-0 text-purple-400" />;
  }
  if (state === "CLOSED") {
    return <GitPullRequestClosed aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  }
  if (state === "DRAFT") {
    return <GitPullRequestDraft aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <GitPullRequest aria-hidden className="size-3.5 shrink-0 text-purple-400" />;
}

function SubagentStateIcon({ state }: { state: OverviewSubagent["state"] }) {
  if (state === "working" || state === "waiting") {
    return <SubagentActiveDots pulsing={state === "working"} />;
  }
  if (state === "done") {
    return <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (state === "blocked") {
    return <AlertCircle aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  }
  return <Ban aria-hidden className="size-3.5 shrink-0 text-muted-foreground/80" />;
}

function GoalStateIcon({ status }: { status: Goal["status"] }) {
  if (status === "complete") {
    return <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (status === "blocked" || status === "budgetLimited" || status === "usageLimited") {
    return <AlertCircle aria-hidden className="size-3.5 shrink-0 text-warning" />;
  }
  return <Target aria-hidden className="size-3.5 shrink-0 text-info" />;
}

function ArtifactKindIcon({ kind }: { kind?: LocalArtifactRecord["kind"] }) {
  if (kind === "image") {
    return <ImageIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (kind === "html") {
    return <FileCode2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function OverviewSection({
  sectionKey,
  label,
  count,
  expanded,
  onToggle,
  children,
}: {
  sectionKey: OverviewSectionKey;
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section
      data-testid={`overview-section-${sectionKey}`}
      className="border-t border-hairline"
    >
      <button
        type="button"
        data-testid={`overview-section-toggle-${sectionKey}`}
        aria-expanded={expanded}
        onClick={onToggle}
        className="group/sec flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-veil-card/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <span className="min-w-0 truncate text-body font-medium text-muted-foreground group-hover/sec:text-foreground">
          {label}
        </span>
        <span
          data-testid={`overview-section-count-${sectionKey}`}
          className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-[10px] bg-veil-raised px-1.5 py-0.5 font-mono text-support font-medium tabular-nums text-muted-foreground"
        >
          {count}
        </span>
        <span className="ml-auto shrink-0 text-faint opacity-0 transition-opacity group-hover/sec:opacity-100 group-focus-visible/sec:opacity-100">
          {expanded ? (
            <ChevronDown aria-hidden className="size-3.5" />
          ) : (
            <ChevronRight aria-hidden className="size-3.5" />
          )}
        </span>
      </button>
      <FoldBody open={expanded} className="flex flex-col gap-0.5 px-1.5 pb-2">{children}</FoldBody>
    </section>
  );
}

const ACTION_ROW_CLASS =
  "flex h-8 w-full items-center gap-2 rounded-lg px-1.5 text-left text-body font-normal text-foreground/90 transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40";

const ITEM_ROW_CLASS =
  "flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-1.5 text-left text-body text-foreground/90 transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";

const SEE_ALL_CLASS =
  "mt-0.5 self-start rounded-md px-1.5 py-1 text-body font-medium text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/**
 * Right-side Session Overview popover menu anchored in the top-right session header
 * beside the Right Panel toggle. Surfaces quick workspace actions (Review, Files,
 * Terminal, Plugins) and live collapsible session-context sections (Pull Requests,
 * Subagents, Background Tasks, Goals, Artifacts, Uploads).
 */
export function SessionOverviewMenu({
  session,
  activeTabId,
  logSessionId,
  gitSource: gitSourceProp,
  isGit = true,
  local = true,
  cloud = false,
  calmHeader = false,
  hasBrowser = false,
  hasArtifacts = true,
  hasComputer = false,
  hasPorts = false,
  cloudClient = null,
  cloudTerminals = [],
  className,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  pullRequests: pullRequestsProp,
  subagents: subagentsProp,
  backgroundTasks: backgroundTasksProp,
  goals: goalsProp,
  artifacts: artifactsProp,
  modifiedFiles: modifiedFilesProp,
  uploads: uploadsProp,
  onOpenReview,
  onOpenFiles,
  onOpenTerminal,
  onOpenPanelTab,
  onSelectPr,
  onOpenPrExternal,
  onSelectSubagent,
  onSelectTask,
  onSelectGoal,
  onSelectArtifact,
  onSelectModifiedFile,
  onSelectUpload,
}: SessionOverviewMenuProps) {
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoOpenedRef = useRef(false);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean, options?: { auto?: boolean }) => {
      autoOpenedRef.current = next ? Boolean(options?.auto) : false;
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const handleOpenChange = useCallback((next: boolean) => setOpen(next), [setOpen]);

  // Auto-open in the clicked state when arriving at a newly started session,
  // preserving state across optimistic -> real reconciliation and closing if
  // the view switches to another existing session.
  const stableId = stableSessionKey(session.id);
  const prevStableIdRef = useRef(stableId);
  useLayoutEffect(() => {
    const prev = prevStableIdRef.current;
    prevStableIdRef.current = stableId;
    if (controlledOpen !== undefined) return;
    const activate = () => setOpen(true, { auto: true });
    if (consumeNewSessionOverview(session.id)) {
      activate();
    } else if (prev !== stableId) {
      setOpen(false);
    }
    return onNewSessionOverview((targetId) => {
      if (targetId === session.id && consumeNewSessionOverview(session.id)) {
        activate();
      }
    });
  }, [session.id, stableId, controlledOpen, setOpen]);

  // Close reliably on outside pointer/mouse clicks (including environments without delayed pointer listeners).
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const handleOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (contentRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", handleOutside, true);
    document.addEventListener("mousedown", handleOutside, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutside, true);
      document.removeEventListener("mousedown", handleOutside, true);
    };
  }, [open, setOpen]);

  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const [expanded, setExpanded] = useState<Record<OverviewSectionKey, boolean>>({
    prs: true,
    subagents: true,
    tasks: true,
    goals: false,
    artifacts: true,
    modifiedFiles: true,
    uploads: true,
  });

  const [showAll, setShowAll] = useState<Record<OverviewSectionKey, boolean>>({
    prs: false,
    subagents: false,
    tasks: false,
    goals: false,
    artifacts: false,
    modifiedFiles: false,
    uploads: false,
  });

  // Reset transient submenus when popover closes or session changes.
  useEffect(() => {
    if (!open) {
      setPluginsOpen(false);
      setMoreMenuOpen(false);
    }
  }, [open, session.id]);

  const prefs = usePrefs();
  const prevPanelOpenRef = useRef(prefs.panelOpen);
  useEffect(() => {
    const wasOpen = prevPanelOpenRef.current;
    prevPanelOpenRef.current = prefs.panelOpen;
    if (!wasOpen && prefs.panelOpen && open && autoOpenedRef.current) {
      setOpen(false);
    }
  }, [prefs.panelOpen, open, setOpen]);

  // Shift the popover right to hug the conversation column's right edge (aligned
  // with the rightmost header icon) so it clears user messages in the chat column,
  // while keeping collisionBoundary scoped to the conversation column so it never
  // overlaps an open right panel.
  const [alignOffset, setAlignOffset] = useState(0);
  const [collisionBoundary, setCollisionBoundary] = useState<HTMLElement | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) {
      setCollisionBoundary(undefined);
      setAlignOffset(0);
      return;
    }
    const trigger = triggerRef.current;
    if (!trigger) return;
    const column = trigger.closest<HTMLElement>("[data-conversation-column]");
    const header = trigger.closest<HTMLElement>("header");
    const edgeContainer = column ?? header;
    setCollisionBoundary(column ?? undefined);
    if (!edgeContainer) {
      setAlignOffset(0);
      return;
    }
    const updatePosition = () => {
      const trigRect = trigger.getBoundingClientRect();
      const containerRect = edgeContainer.getBoundingClientRect();
      if (trigRect.width === 0 || containerRect.width === 0) {
        setAlignOffset(0);
        return;
      }
      setAlignOffset(computeOverviewAlignOffset(trigRect.right, containerRect.right));
    };
    const handleTransitionEnd = (event: TransitionEvent) => {
      if (
        event.propertyName === "width" ||
        event.propertyName === "margin-left" ||
        event.propertyName === "margin-right" ||
        event.propertyName === "padding-left" ||
        event.propertyName === "padding-right"
      ) {
        updatePosition();
      }
    };
    updatePosition();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    ro?.observe(edgeContainer);
    ro?.observe(trigger);
    const actionsRow = trigger.parentElement;
    if (actionsRow && actionsRow !== edgeContainer) ro?.observe(actionsRow);
    // Catch sibling additions/removals inside <header> (such as Windows/Linux WindowControls).
    const mo =
      header && typeof MutationObserver !== "undefined"
        ? new MutationObserver(updatePosition)
        : null;
    if (header) mo?.observe(header, { childList: true });
    const transitionHost = header ?? actionsRow;
    transitionHost?.addEventListener("transitionend", handleTransitionEnd);
    window.addEventListener("resize", updatePosition);
    return () => {
      ro?.disconnect();
      mo?.disconnect();
      transitionHost?.removeEventListener("transitionend", handleTransitionEnd);
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, prefs.panelOpen, calmHeader]);
  const optimistic = isOptimisticSessionId(session.id);
  const effectiveTabId = activeTabId ?? session.activeTab ?? session.tabs[0]?.id ?? "";
  // Skip subscribing to the active tab's event log while the overview popover is closed
  // so session switches and committed events do not trigger hidden overview scans.
  const log = useTabLogEvents(open ? (logSessionId ?? session.id) : "", open ? effectiveTabId : "");
  const terminals = useTerminals();
  const { swarmId: activeSwarmId } = useActiveSwarmSelection();
  const swarmEligible = local && !cloud && !optimistic;
  const wantsSwarmOverview =
    open && swarmEligible && !(subagentsProp !== undefined && goalsProp !== undefined);
  const sessionTabIds = useMemo(() => session.tabs.map((t) => t.id), [session.tabs]);
  const sessionSwarm = useSessionSwarmInfo(
    wantsSwarmOverview ? session.id : undefined,
    wantsSwarmOverview ? sessionTabIds : undefined,
  );
  const resolvedSessionSwarmId = swarmEligible
    ? resolveEffectiveSwarmId(activeSwarmId, session.id, sessionSwarm.swarmId)
    : null;

  const wantsLiveRun =
    open && local && !cloud && !optimistic && (subagentsProp === undefined || goalsProp === undefined);
  const run = useRun(session.id, wantsLiveRun);

  const wantsLiveArtifacts =
    open && local && !cloud && !optimistic && artifactsProp === undefined;
  const { artifacts: localArtifacts, reload: reloadArtifacts } = useLocalArtifacts(
    session.id,
    wantsLiveArtifacts,
  );

  const effectiveGitSource = useMemo<GitSource | null>(() => {
    if (gitSourceProp) return gitSourceProp;
    if (isGit && local && !cloud && session.cwd) return localGitSource(session.cwd);
    return null;
  }, [gitSourceProp, isGit, local, cloud, session.cwd]);

  // Lazy-fetch modified files & diff stats across Local, Paired Machines, Cloud VMs & Dynamic Adapters.
  const [liveModifiedFiles, setLiveModifiedFiles] = useState<OverviewModifiedFile[]>([]);
  const [workingHead, setWorkingHead] = useState<string | null>(null);
  useEffect(() => {
    if (modifiedFilesProp !== undefined) return;
    setWorkingHead(null);
    setLiveModifiedFiles([]);
    if (!open || !effectiveGitSource || optimistic) return;
    let cancelled = false;
    void effectiveGitSource
      .workingChanges()
      .then((res) => {
        if (cancelled) return;
        setWorkingHead(res.head ?? null);
        setLiveModifiedFiles(
          (res.files ?? []).map((f) => ({
            path: f.path,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            oldPath: f.oldPath,
          })),
        );
      })
      .catch(() => {
        if (!cancelled) {
          setWorkingHead(null);
          setLiveModifiedFiles([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, open, modifiedFilesProp, effectiveGitSource, optimistic, refreshTick]);

  // Lazy-fetch session PRs when open (works across Local, Paired Machines, Cloud VMs & Dynamic Adapters).
  const [livePrs, setLivePrs] = useState<OverviewPullRequest[]>([]);
  useEffect(() => {
    if (pullRequestsProp !== undefined) return;
    setLivePrs([]);
    if (!open || !isGit || !effectiveGitSource || optimistic) return;
    let cancelled = false;
    const loadPrs = async () => {
      try {
        const result = await sessionPrs(
          effectiveGitSource,
          session.id,
          session.branch ?? null,
          () => !cancelled,
        );
        if (cancelled) return;
        if (result.rows.length > 0) {
          setLivePrs(
            result.rows
              .map((row): OverviewPullRequest | null => {
                const number = row.pr?.number ?? row.association?.number;
                if (typeof number !== "number") return null;
                const state: OverviewPullRequest["state"] = row.pr?.isDraft
                  ? "DRAFT"
                  : row.pr?.state;
                return {
                  number,
                  title: row.pr?.title?.trim() || row.association?.head || `Pull request #${number}`,
                  url: row.pr?.url ?? row.association?.url,
                  state,
                };
              })
              .filter((item): item is OverviewPullRequest => item !== null),
          );
          return;
        }
      } catch {
        // Fall through to association batch lookup.
      }
      if (!local || cloud || typeof gh?.associationsBatch !== "function") return;
      try {
        const bySession = await gh.associationsBatch([session.id]);
        if (cancelled) return;
        const rows = Array.isArray(bySession?.[session.id]) ? bySession[session.id] : [];
        setLivePrs(
          rows.map((row) => ({
            number: row.number,
            title: row.head || `Pull request #${row.number}`,
            url: row.url,
          })),
        );
      } catch {
        if (!cancelled) setLivePrs([]);
      }
    };
    void loadPrs();
    const unsub = onPrLinksChanged((changedId) => {
      if (changedId === session.id) void loadPrs();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [open, pullRequestsProp, isGit, effectiveGitSource, local, cloud, optimistic, session.id, session.branch, refreshTick]);

  // Lazy-fetch live swarm snapshot strictly scoped to this session when open
  // (local via Tauri, cloud via `swarm.getSnapshot`).
  const [swarmSnapshot, setSwarmSnapshot] = useState<SwarmSnapshot | null>(null);
  const swarmWorkerCount = sessionSwarm.workerTabIds.size;
  useEffect(() => {
    if (subagentsProp !== undefined && goalsProp !== undefined) return;
    setSwarmSnapshot(null);
    if (!open) return;
    if (!cloud && (!swarmEligible || !resolvedSessionSwarmId)) return;
    let cancelled = false;
    const loadSwarm = async () => {
      try {
        if (cloud) {
          if (!cloudClient || cloudClient.connection.state !== "connected" || !cloudClient.hasCapability("swarm/1")) {
            if (!cancelled) setSwarmSnapshot(null);
            return;
          }
          const remoteSessionId = logSessionId ?? session.id;
          let swarms = await cloudClient.listSwarms({ sessionId: remoteSessionId }).catch(() => []);
          if (!swarms.length) {
            swarms = await cloudClient.listSwarms().catch(() => []);
          }
          const matched = swarms[0];
          if (!matched || cancelled) {
            if (!cancelled) setSwarmSnapshot(null);
            return;
          }
          const remoteSnap = await cloudClient.getSwarmSnapshot(matched.swarmId, { withMessages: false });
          if (!cancelled) setSwarmSnapshot(remoteSnap as unknown as SwarmSnapshot);
          return;
        }
        const snap = await getSwarmSnapshot(resolvedSessionSwarmId!, undefined, { withMessages: false });
        if (!cancelled) setSwarmSnapshot(snap);
      } catch {
        if (!cancelled) setSwarmSnapshot(null);
      }
    };
    void loadSwarm();
    return () => {
      cancelled = true;
    };
  }, [open, subagentsProp, goalsProp, swarmEligible, resolvedSessionSwarmId, swarmWorkerCount, cloud, cloudClient, logSessionId, session.id, refreshTick]);

  const pullRequests = pullRequestsProp ?? livePrs;

  const subagents = useMemo(
    () =>
      subagentsProp ??
      (open
        ? extractOverviewSubagents(
            Array.isArray(swarmSnapshot?.workers) ? swarmSnapshot.workers : [],
            run,
            log.events,
          )
        : []),
    [open, subagentsProp, swarmSnapshot?.workers, run, log.events],
  );

  const backgroundTasks = useMemo(
    () =>
      backgroundTasksProp ??
      (open
        ? extractOverviewBackgroundTasks(session, terminals.panes, cloudTerminals, log.events)
        : []),
    [open, backgroundTasksProp, session, terminals.panes, cloudTerminals, log.events],
  );

  const goals = useMemo(
    () => goalsProp ?? (open ? extractOverviewGoals(log.events, swarmSnapshot, run) : []),
    [open, goalsProp, log.events, swarmSnapshot, run],
  );

  const artifacts = useMemo<readonly OverviewArtifact[]>(
    () =>
      artifactsProp ??
      (open
        ? (Array.isArray(localArtifacts) ? localArtifacts : []).map((item) => ({
            slug: item.slug,
            title: item.title,
            kind: item.kind,
            version: item.latestVersion,
          }))
        : []),
    [open, artifactsProp, localArtifacts],
  );

  const modifiedFiles = modifiedFilesProp ?? liveModifiedFiles;
  const diffTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of modifiedFiles) {
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
    return { additions, deletions };
  }, [modifiedFiles]);

  const uploads = useMemo(
    () => uploadsProp ?? (open ? extractOverviewUploads(log.events) : []),
    [open, uploadsProp, log.events],
  );

  const closeMenu = useCallback(() => setOpen(false), [setOpen]);

  const openPanel = useCallback(
    (tab: PanelTab) => {
      if (onOpenPanelTab) onOpenPanelTab(tab);
      else showPanelTab(tab);
      closeMenu();
    },
    [onOpenPanelTab, closeMenu],
  );

  const handleOpenReview = useCallback(() => {
    if (onOpenReview) {
      onOpenReview();
      closeMenu();
      return;
    }
    openPanel("changes");
  }, [onOpenReview, openPanel, closeMenu]);

  const handleOpenFiles = useCallback(() => {
    if (onOpenFiles) {
      onOpenFiles();
      closeMenu();
      return;
    }
    openPanel("files");
  }, [onOpenFiles, openPanel, closeMenu]);

  const handleOpenTerminal = useCallback(() => {
    if (onOpenTerminal) {
      onOpenTerminal();
      closeMenu();
      return;
    }
    setPrefs({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true });
    closeMenu();
  }, [onOpenTerminal, closeMenu]);

  const handleSelectPr = useCallback(
    (pr: OverviewPullRequest) => {
      if (onSelectPr) {
        onSelectPr(pr);
        closeMenu();
        return;
      }
      openPanel("branch");
    },
    [onSelectPr, openPanel, closeMenu],
  );

  const handleOpenPrExternal = useCallback(
    (pr: OverviewPullRequest) => {
      if (onOpenPrExternal) {
        onOpenPrExternal(pr);
        return;
      }
      if (pr.url) void openExternalWebUrl(pr.url);
    },
    [onOpenPrExternal],
  );

  const handleSelectSubagent = useCallback(
    (subagent: OverviewSubagent) => {
      if (onSelectSubagent) {
        onSelectSubagent(subagent);
        closeMenu();
        return;
      }
      if (onOpenPanelTab) onOpenPanelTab("swarm");
      else showPanelTab("swarm");
      if (subagent.tabId) {
        const targetSessionId = subagent.sessionId ?? session.id;
        if (subagent.sessionId && subagent.sessionId !== session.id) {
          openTarget({ sessionId: subagent.sessionId, tabId: subagent.tabId });
        } else {
          void setActiveTab(targetSessionId, subagent.tabId).catch(() => {});
        }
      }
      closeMenu();
    },
    [onSelectSubagent, onOpenPanelTab, session.id, closeMenu],
  );

  const handleSelectTask = useCallback(
    (task: OverviewBackgroundTask) => {
      if (onSelectTask) {
        onSelectTask(task);
        closeMenu();
        return;
      }
      if (task.paneId && local && !cloud) {
        showPanelBackgroundTask(task.paneId);
      } else if (local && !cloud) {
        showPanelBackgroundTask(task.id);
      } else {
        setPrefs({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true });
      }
      closeMenu();
    },
    [onSelectTask, local, cloud, closeMenu],
  );

  const handleSelectGoal = useCallback(
    (goal: OverviewGoal) => {
      if (onSelectGoal) {
        onSelectGoal(goal);
        closeMenu();
        return;
      }
      if (goal.source === "swarm") {
        openPanel("swarm");
        return;
      }
      if (goal.source === "run") {
        showRunView(session.id, true);
        closeMenu();
        return;
      }
      if (typeof document !== "undefined") {
        document
          .querySelector<HTMLElement>('[data-testid="goal-objective"]')
          ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
      closeMenu();
    },
    [onSelectGoal, openPanel, session.id, closeMenu],
  );

  const handleSelectArtifact = useCallback(
    (artifact: OverviewArtifact) => {
      if (onSelectArtifact) {
        onSelectArtifact(artifact);
        closeMenu();
        return;
      }
      if (local && !cloud) {
        openArtifactTab(session.id, session.cwd, {
          slug: artifact.slug,
          title: artifact.title,
          version: artifact.version ?? 1,
        });
      }
      openPanel("artifacts");
    },
    [onSelectArtifact, local, cloud, session.id, session.cwd, openPanel, closeMenu],
  );

  const handleSelectModifiedFile = useCallback(
    (file: OverviewModifiedFile) => {
      if (onSelectModifiedFile) {
        onSelectModifiedFile(file);
        closeMenu();
        return;
      }
      if (local && !cloud && workingHead && session.cwd) {
        try {
          openDiff(session.id, session.cwd, file.path, {
            scope: "all",
            range: { base: workingHead, head: null },
            oldPath: file.oldPath,
            target: null,
            uncommitted: true,
          });
          setLastFocused("editor");
        } catch {
          // Fall back to Changes panel if path cannot open in diff editor.
        }
      }
      openPanel("changes");
    },
    [onSelectModifiedFile, local, cloud, workingHead, session.id, session.cwd, openPanel, closeMenu],
  );

  const handleSelectUpload = useCallback(
    (upload: OverviewUpload) => {
      if (onSelectUpload) {
        onSelectUpload(upload);
        closeMenu();
        return;
      }
      if (upload.kind === "image") {
        const viewerImages: (ViewerImage & { uploadId: string })[] = [];
        for (const item of uploads) {
          if (item.kind !== "image") continue;
          const src = item.url ?? (item.path ? safeAssetUrl(item.path) : undefined);
          if (src) viewerImages.push({ uploadId: item.id, src, name: item.name, path: item.path });
        }
        const index = viewerImages.findIndex((item) => item.uploadId === upload.id);
        if (index >= 0) {
          openImageViewer(
            viewerImages.map(({ uploadId: _, ...rest }) => rest),
            index,
          );
          closeMenu();
          return;
        }
      }
      if (upload.path && local && !cloud) {
        openAttachment(session.id, { path: upload.path, name: upload.name }, upload.sentAt, session.cwd);
        setLastFocused("editor");
      }
      closeMenu();
    },
    [onSelectUpload, uploads, local, cloud, session.id, session.cwd, closeMenu],
  );

  const toggleSection = useCallback((key: OverviewSectionKey) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const toggleShowAll = useCallback((key: OverviewSectionKey) => {
    setShowAll((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const setAllSections = useCallback((next: boolean) => {
    setExpanded({
      prs: next,
      subagents: next,
      tasks: next,
      goals: next,
      artifacts: next,
      modifiedFiles: next,
      uploads: next,
    });
    setMoreMenuOpen(false);
  }, []);

  const handleRefresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
    if (wantsLiveArtifacts) void reloadArtifacts();
    setMoreMenuOpen(false);
  }, [wantsLiveArtifacts, reloadArtifacts]);

  const pluginItems = useMemo(() => {
    const items: { id: PanelTab; label: string; icon: typeof Network; testId: string }[] = [
      { id: "swarm", label: "Team", icon: Network, testId: "overview-plugin-swarm" },
    ];
    if (isGit) {
      items.push({ id: "branch", label: "Checks & PR", icon: GitPullRequest, testId: "overview-plugin-branch" });
    }
    if (hasBrowser) {
      items.push({ id: cloud ? "computer" : "browser", label: "Browser", icon: Globe, testId: "overview-plugin-browser" });
    }
    if (hasArtifacts) {
      items.push({ id: "artifacts", label: "Artifacts", icon: Sparkles, testId: "overview-plugin-artifacts" });
    }
    if (hasComputer) {
      items.push({ id: "computer", label: cloud ? "Desktop and browser" : "Computer", icon: Monitor, testId: "overview-plugin-computer" });
    }
    if (hasPorts) {
      items.push({ id: "ports", label: "Ports", icon: Plug, testId: "overview-plugin-ports" });
    }
    return items;
  }, [isGit, hasBrowser, hasArtifacts, hasComputer, hasPorts, cloud]);

  const displayedPrs = showAll.prs ? pullRequests : pullRequests.slice(0, INITIAL_VISIBLE_COUNT);
  const displayedSubagents = showAll.subagents
    ? subagents
    : subagents.slice(0, INITIAL_VISIBLE_COUNT);
  const displayedTasks = showAll.tasks
    ? backgroundTasks
    : backgroundTasks.slice(0, INITIAL_VISIBLE_COUNT);
  const displayedArtifacts = showAll.artifacts
    ? artifacts
    : artifacts.slice(0, INITIAL_VISIBLE_COUNT);
  const displayedModifiedFiles = showAll.modifiedFiles
    ? modifiedFiles
    : modifiedFiles.slice(0, INITIAL_VISIBLE_COUNT);
  const displayedUploads = showAll.uploads
    ? uploads
    : uploads.slice(0, INITIAL_VISIBLE_COUNT);

  const hasAnySection =
    pullRequests.length > 0 ||
    subagents.length > 0 ||
    backgroundTasks.length > 0 ||
    goals.length > 0 ||
    artifacts.length > 0 ||
    modifiedFiles.length > 0 ||
    uploads.length > 0;

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <WithTooltip label="Session overview">
        <Popover.Trigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size={calmHeader ? "icon-xs" : "icon-sm"}
            data-testid="session-overview-menu-button"
            aria-label="Session overview"
            aria-expanded={open}
            className={cn(
              "rounded-[9px] transition-colors",
              open
                ? "bg-veil-strong text-foreground ring-1 ring-hairline-strong"
                : calmHeader
                  ? "text-muted-foreground hover:bg-veil-raised hover:text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              className,
            )}
          >
            <SquareMenu aria-hidden />
          </Button>
        </Popover.Trigger>
      </WithTooltip>

      <Popover.Portal>
        <Popover.Content
          onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          onOpenAutoFocus={(event) => {
            if (autoOpenedRef.current) event.preventDefault();
          }}
          onFocusCapture={() => {
            autoOpenedRef.current = false;
          }}
          onFocusOutside={(event) => {
            if (autoOpenedRef.current) event.preventDefault();
          }}
          ref={contentRef}
          align="end"
          alignOffset={alignOffset}
          side="bottom"
          sideOffset={8}
          collisionBoundary={collisionBoundary}
          collisionPadding={POPOVER_EDGE_INSET_PX}
          sticky="always"
          aria-labelledby={titleId}
          data-testid="session-overview-menu"
          className="z-(--z-menu) max-h-[min(calc(100vh-88px),var(--radix-popover-content-available-height))] w-[204px] max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-2xl border border-border/80 bg-popover text-popover-foreground shadow-2xl outline-none scrollbar-thin motion-safe:data-[state=open]:animate-menu-in"
        >
          {/* Sticky card header */}
          <div className="sticky top-0 z-10 flex items-center justify-between bg-popover/95 px-3 py-2 backdrop-blur-sm">
            <h2 id={titleId} className="text-body font-medium text-muted-foreground">
              Overview
            </h2>
            <button
              type="button"
              data-testid="session-overview-more-button"
              aria-label="Overview options"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((prev) => !prev)}
              className={cn(
                "grid size-6 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                moreMenuOpen && "bg-veil-strong text-foreground",
              )}
            >
              <EllipsisVertical aria-hidden className="size-3.5" />
            </button>
          </div>

          {/* Quiet overflow options bar when ⋮ is toggled */}
          {moreMenuOpen && (
            <div
              data-testid="session-overview-more-menu"
              className="tx-quiet mx-1.5 mb-1.5 flex flex-col gap-0.5 rounded-xl p-1"
            >
              {hasAnySection && (
                <>
                  <button
                    type="button"
                    data-testid="overview-more-expand-all"
                    onClick={() => setAllSections(true)}
                    className="flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-body text-foreground/90 outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <span className="truncate">Expand all sections</span>
                  </button>
                  <button
                    type="button"
                    data-testid="overview-more-collapse-all"
                    onClick={() => setAllSections(false)}
                    className="flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-body text-foreground/90 outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <span className="truncate">Collapse all sections</span>
                  </button>
                </>
              )}
              <button
                type="button"
                data-testid="overview-more-refresh"
                onClick={handleRefresh}
                className="flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-body text-foreground/90 outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <RefreshCw aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate">Refresh overview</span>
              </button>
              <button
                type="button"
                data-testid="overview-more-toggle-panel"
                onClick={() => {
                  setPrefs({ panelOpen: !prefs.panelOpen });
                  closeMenu();
                }}
                className="flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-body text-foreground/90 outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <span className="truncate">{prefs.panelOpen ? "Hide right panel" : "Show right panel"}</span>
              </button>
            </div>
          )}

          {/* Quick actions */}
          <nav aria-label="Session quick actions" className="flex flex-col gap-0.5 px-1.5 pb-1.5">
            <button
              type="button"
              data-testid="overview-action-review"
              disabled={!isGit}
              onClick={handleOpenReview}
              className={ACTION_ROW_CLASS}
            >
              <FileDiff aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">Review</span>
              {(diffTotals.additions > 0 || diffTotals.deletions > 0) && (
                <span
                  data-testid="overview-review-diff-stat"
                  className="inline-flex shrink-0 items-center gap-1 font-mono text-support tabular-nums"
                >
                  {diffTotals.additions > 0 && <span className="text-added">+{diffTotals.additions}</span>}
                  {diffTotals.deletions > 0 && <span className="text-removed">-{diffTotals.deletions}</span>}
                </span>
              )}
            </button>

            <button
              type="button"
              data-testid="overview-action-files"
              onClick={handleOpenFiles}
              className={ACTION_ROW_CLASS}
            >
              <File aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">Files</span>
            </button>

            <button
              type="button"
              data-testid="overview-action-terminal"
              onClick={handleOpenTerminal}
              className={ACTION_ROW_CLASS}
            >
              <SquareTerminal aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">Terminal</span>
            </button>

            <button
              type="button"
              data-testid="overview-action-plugins"
              aria-expanded={pluginsOpen}
              onClick={() => setPluginsOpen((prev) => !prev)}
              className={cn(ACTION_ROW_CLASS, pluginsOpen && "bg-veil-raised text-foreground")}
            >
              <Puzzle aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">Plugins</span>
              {pluginsOpen ? (
                <ChevronDown aria-hidden className="size-3.5 shrink-0 text-faint" />
              ) : (
                <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
              )}
            </button>

            {pluginsOpen && (
              <div
                data-testid="overview-plugins-submenu"
                className="ml-4 flex flex-col gap-0.5 border-l border-hairline pl-2 py-1"
              >
                {pluginItems.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.testId}
                      type="button"
                      data-testid={item.testId}
                      onClick={() => openPanel(item.id)}
                      className={ITEM_ROW_CLASS}
                    >
                      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </nav>

          {/* Pull Requests */}
          {pullRequests.length > 0 && (
            <OverviewSection
              sectionKey="prs"
              label="Pull requests"
              count={pullRequests.length}
              expanded={expanded.prs}
              onToggle={() => toggleSection("prs")}
            >
              {displayedPrs.map((pr) => (
                <div
                  key={`pr-${pr.number}`}
                  className="group/row relative flex items-center rounded-lg transition-colors hover:bg-veil-raised"
                >
                  <button
                    type="button"
                    data-testid={`overview-pr-${pr.number}`}
                    onClick={() => handleSelectPr(pr)}
                    title={`#${pr.number} ${pr.title}`}
                    className={cn(
                      "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                      pr.url && "group-hover/row:pr-8 group-focus-within/row:pr-8",
                    )}
                  >
                    <PrStateIcon state={pr.state} />
                    <span className="shrink-0 font-mono text-code font-medium text-foreground">
                      #{pr.number}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {pr.title}
                    </span>
                  </button>
                  {pr.url && (
                    <button
                      type="button"
                      data-testid={`overview-pr-external-${pr.number}`}
                      aria-label={`Open PR #${pr.number} in browser`}
                      title="Open pull request in browser"
                      onClick={(event) => {
                        event.stopPropagation();
                        handleOpenPrExternal(pr);
                      }}
                      className="absolute right-1 grid size-6 place-items-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 group-hover/row:opacity-100 group-focus-within/row:opacity-100"
                    >
                      <Globe aria-hidden className="size-3.5" />
                    </button>
                  )}
                </div>
              ))}
              {pullRequests.length > INITIAL_VISIBLE_COUNT && (
                <button
                  type="button"
                  data-testid="overview-prs-see-all"
                  onClick={() => toggleShowAll("prs")}
                  className={SEE_ALL_CLASS}
                >
                  {showAll.prs ? "See less" : "See all"}
                </button>
              )}
            </OverviewSection>
          )}

          {/* Subagents */}
          {subagents.length > 0 && (
            <OverviewSection
              sectionKey="subagents"
              label="Subagents"
              count={subagents.length}
              expanded={expanded.subagents}
              onToggle={() => toggleSection("subagents")}
            >
              {displayedSubagents.map((subagent) => (
                <button
                  key={subagent.id}
                  type="button"
                  data-testid={`overview-subagent-${subagent.name}`}
                  onClick={() => handleSelectSubagent(subagent)}
                  title={`${subagent.label} · ${subagent.state}`}
                  className={ITEM_ROW_CLASS}
                >
                  <SubagentStateIcon state={subagent.state} />
                  <span className="min-w-0 flex-1 truncate">{subagent.label}</span>
                </button>
              ))}
              {subagents.length > INITIAL_VISIBLE_COUNT && (
                <button
                  type="button"
                  data-testid="overview-subagents-see-all"
                  onClick={() => toggleShowAll("subagents")}
                  className={SEE_ALL_CLASS}
                >
                  {showAll.subagents
                    ? "See less"
                    : `Show ${subagents.length - INITIAL_VISIBLE_COUNT} more subagents`}
                </button>
              )}
            </OverviewSection>
          )}

          {/* Background Tasks */}
          {backgroundTasks.length > 0 && (
            <OverviewSection
              sectionKey="tasks"
              label="Background tasks"
              count={backgroundTasks.length}
              expanded={expanded.tasks}
              onToggle={() => toggleSection("tasks")}
            >
              {displayedTasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  data-testid={`overview-task-${task.id}`}
                  onClick={() => handleSelectTask(task)}
                  title={task.label}
                  className={ITEM_ROW_CLASS}
                >
                  {task.status === "error" ? (
                    <CircleX aria-hidden className="size-3.5 shrink-0 text-destructive/80" />
                  ) : (
                    <SquareTerminal
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0",
                        task.status === "running" ? "text-foreground/85" : "text-muted-foreground",
                      )}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">{task.label}</span>
                </button>
              ))}
              {backgroundTasks.length > INITIAL_VISIBLE_COUNT && (
                <button
                  type="button"
                  data-testid="overview-tasks-see-all"
                  onClick={() => toggleShowAll("tasks")}
                  className={SEE_ALL_CLASS}
                >
                  {showAll.tasks ? "See less" : "See all"}
                </button>
              )}
            </OverviewSection>
          )}

          {/* Goals */}
          {goals.length > 0 && (
            <OverviewSection
              sectionKey="goals"
              label="Goals"
              count={goals.length}
              expanded={expanded.goals}
              onToggle={() => toggleSection("goals")}
            >
              {goals.map((goal) => (
                <button
                  key={goal.id}
                  type="button"
                  data-testid={`overview-goal-${goal.id}`}
                  onClick={() => handleSelectGoal(goal)}
                  title={goal.objective}
                  className={ITEM_ROW_CLASS}
                >
                  <GoalStateIcon status={goal.status} />
                  <span className="min-w-0 flex-1 truncate">{goal.objective}</span>
                </button>
              ))}
            </OverviewSection>
          )}

          {/* Artifacts */}
          {artifacts.length > 0 && (
            <OverviewSection
              sectionKey="artifacts"
              label="Artifacts"
              count={artifacts.length}
              expanded={expanded.artifacts}
              onToggle={() => toggleSection("artifacts")}
            >
              {displayedArtifacts.map((artifact) => (
                <button
                  key={artifact.slug}
                  type="button"
                  data-testid={`overview-artifact-${artifact.slug}`}
                  onClick={() => handleSelectArtifact(artifact)}
                  title={artifact.title}
                  className={ITEM_ROW_CLASS}
                >
                  <ArtifactKindIcon kind={artifact.kind} />
                  <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
                </button>
              ))}
              {artifacts.length > INITIAL_VISIBLE_COUNT && (
                <button
                  type="button"
                  data-testid="overview-artifacts-see-all"
                  onClick={() => toggleShowAll("artifacts")}
                  className={SEE_ALL_CLASS}
                >
                  {showAll.artifacts ? "See less" : "See all"}
                </button>
              )}
            </OverviewSection>
          )}

          {/* Modified Files */}
          {modifiedFiles.length > 0 && (
            <OverviewSection
              sectionKey="modifiedFiles"
              label="Modified files"
              count={modifiedFiles.length}
              expanded={expanded.modifiedFiles}
              onToggle={() => toggleSection("modifiedFiles")}
            >
              {displayedModifiedFiles.map((file) => {
                const name = fileName(file.path);
                const dir = dirName(file.path);
                return (
                  <button
                    key={file.path}
                    type="button"
                    data-testid={`overview-modified-file-${file.path}`}
                    onClick={() => handleSelectModifiedFile(file)}
                    title={file.path}
                    className={ITEM_ROW_CLASS}
                  >
                    <FileTypeIcon name={name} isDir={false} size={14} className="shrink-0" />
                    <span className={cn("truncate font-medium text-foreground", dir ? "max-w-[65%]" : "min-w-0")}>{name}</span>
                    {dir && <span className="min-w-0 flex-1 truncate text-support text-faint">{dir}</span>}
                  </button>
                );
              })}
              {modifiedFiles.length > INITIAL_VISIBLE_COUNT && (
                <button
                  type="button"
                  data-testid="overview-modified-files-see-all"
                  onClick={() => toggleShowAll("modifiedFiles")}
                  className={SEE_ALL_CLASS}
                >
                  {showAll.modifiedFiles ? "See less" : "See all"}
                </button>
              )}
            </OverviewSection>
          )}

          {/* Uploads */}
          {uploads.length > 0 && (
            <OverviewSection
              sectionKey="uploads"
              label="Uploads"
              count={uploads.length}
              expanded={expanded.uploads}
              onToggle={() => toggleSection("uploads")}
            >
              {displayedUploads.map((upload) => (
                <button
                  key={upload.id}
                  type="button"
                  data-testid={`overview-upload-${upload.id}`}
                  onClick={() => handleSelectUpload(upload)}
                  title={upload.name}
                  className={ITEM_ROW_CLASS}
                >
                  {upload.kind === "image" ? (
                    <ImageIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{upload.name}</span>
                </button>
              ))}
              {uploads.length > INITIAL_VISIBLE_COUNT && (
                <button
                  type="button"
                  data-testid="overview-uploads-see-all"
                  onClick={() => toggleShowAll("uploads")}
                  className={SEE_ALL_CLASS}
                >
                  {showAll.uploads ? "See less" : "See all"}
                </button>
              )}
            </OverviewSection>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
