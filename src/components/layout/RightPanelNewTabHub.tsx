/**
 * Side Panel Overview / New Tab Hub & Auxiliary Views.
 *
 * Provides:
 * - `RightPanelNewTabHub`: calm vertical Overview launcher with search/URL pill,
 *   stacked borderless navigation rows (Changes, Files, Terminal, Browser,
 *   Side Question, Swarm, Plugins), and hairline-separated collapsible sections
 *   for Pull Requests, Subagents, Background Tasks, Goals, Artifacts, Uploads,
 *   Modified Files, and Open Files.
 * - `RightPanelSideQuestionTab`: lightweight ephemeral side-question scratchpad
 *   scoped to the current session without interrupting the active turn.
 * - `RightPanelPluginsTab`: quick-access Customizations (Skills, Plugins, MCP)
 *   launcher.
 */
import { isMac } from "@/lib/platform";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Bot,
  AlertCircle,
  ArrowDownToLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleDot,
  Clock,
  Copy,
  EllipsisVertical,
  FileCode2,
  FileDiff,
  FileText,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Globe,
  Image,
  MessageCircleQuestion,
  Monitor,
  Network,
  Plug,
  Puzzle,
  RefreshCw,
  Search,
  Send,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Terminal,
  Trash2,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import type { ShortcutId } from "@/lib/shortcuts";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import * as apiModule from "@/lib/api";
import { mcp as mcpApi, RECOMMENDED as RECOMMENDED_MCP, type McpServerRow } from "@/lib/mcpServers";
import type { DiscoveredSkill } from "@/types/skills";
import { SwarmMascotAvatar } from "@/components/orchestration/SwarmHiveGraph";
import type { SwarmWorker } from "@/lib/swarmBoard";
import type { PanelTab } from "@/lib/panelTab";
import { getDraft, notifyDraftInjected, setDraft as setTabDraft } from "@/lib/drafts";
import {
  askSideQuestion,
  clearSideQuestionThread,
  defaultSideQuestionResponder,
  formatSideAnswerForDraft,
  openSideQuestionThread,
  refreshSideQuestionSnapshot,
  useSideQuestionThread,
  type SideQuestionResponder,
} from "@/lib/sideQuestions";
import { buildTranscript } from "@/lib/transcript";
import type { AgentEvent } from "@/types/events";
import { WithTooltip } from "@/components/ui/tooltip";

export type RightPanelHubTabId = "hub" | "side-question" | "plugins";

export interface RightPanelOpenFileSummary {
  id: string;
  name: string;
  rel: string;
}

export interface RightPanelModifiedFile {
  path: string;
  status?: string;
  additions?: number;
  deletions?: number;
}

export interface RightPanelPullRequestSummary {
  number: number;
  title?: string;
  url?: string;
  state?: "open" | "merged" | "closed" | "draft";
  source?: "linked" | "created" | "mentioned";
}

export interface RightPanelSubagentSummary {
  id: string;
  name: string;
  role?: string;
  state: "working" | "waiting" | "done" | "blocked" | string;
  worker?: SwarmWorker;
}

export interface RightPanelBackgroundTask {
  id: string;
  label: string;
  status: "running" | "done" | "error";
  kind?: "shell" | "schedule";
  /** Full shell command line launched for this task, when known. */
  command?: string;
  /** Output log file path reported by the agent (e.g. Claude background Bash `.output` file). */
  outputFile?: string;
  /** Transcript-captured output (launch output and/or subsequent TaskOutput/manage_task polls). */
  output?: string;
  /** Working directory specified on the command tool call, when known. */
  cwd?: string;
  /** TerminalX PTY pane id when this task corresponds to a live terminal pane. */
  paneId?: string;
}

export interface RightPanelGoalSummary {
  id: string;
  title: string;
  status: "in_progress" | "done" | "pending" | "failed" | "skipped";
}

export interface RightPanelArtifactSummary {
  id: string;
  title: string;
  kind: "markdown" | "html" | "image" | "pdf" | "text" | "file";
  slug?: string;
  version?: number;
  path?: string;
}

export interface RightPanelUploadSummary {
  id: string;
  label: string;
  rawName: string;
  kind: "image" | "file";
  path?: string;
}

/** Normalize a search input that looks like a web or localhost URL. */
export function normalizeLaunchUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^(https?|artifact):\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

function splitFilePath(path: string): { name: string; dir: string } {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { name: normalized, dir: "" };
  return { name: normalized.slice(idx + 1), dir: normalized.slice(0, idx) };
}

/** Right-panel switchable Subagent tab view opened when inspecting a live swarm worker. */
export function RightPanelSubagentTab({
  worker,
  onFocusTab,
  onManage,
  onOpenSwarm,
}: {
  worker: SwarmWorker;
  onFocusTab?: () => void;
  /** To its row on the team's board, where its model is switched and it is stopped. */
  onManage?: () => void;
  onOpenSwarm: () => void;
}) {
  const isMainAgent = worker.name.toLowerCase() === "coordinator";
  return (
    <div
      data-testid={`panel-hub-subagent-${worker.name}`}
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto bg-background p-4 scrollbar-thin"
    >
      <div className="flex items-start justify-between gap-2 rounded-xl border border-hairline bg-card p-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <SwarmMascotAvatar
            state={worker.state}
            isCoordinator={isMainAgent}
            size={28}
          />
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-foreground">@{worker.name}</div>
            <div className="truncate text-xs text-muted-foreground">
              {worker.role || "Team agent"} · {worker.state}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-[6px] border border-hairline bg-well px-2 py-0.5 font-mono text-xs text-muted-foreground">
          {worker.model || "inherited"}
        </span>
      </div>

      {worker.ownedSlice && (
        <div className="rounded-xl border border-hairline bg-card/80 p-3 text-xs">
          <div className="mb-1 text-xs font-semibold text-faint">
            Owned slice
          </div>
          <p className="leading-relaxed text-foreground">{worker.ownedSlice}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {worker.tabId && onFocusTab && (
          <Button size="xs" variant="accent" onClick={onFocusTab}>
            Focus session tab
          </Button>
        )}
        {onManage && worker.state !== "killed" && (
          <Button size="xs" variant="outline" onClick={onManage}>
            {isMainAgent ? "Switch model" : "Switch model or stop"}
          </Button>
        )}
        <Button size="xs" variant="outline" onClick={onOpenSwarm}>
          <Network aria-hidden />
          Back to the team
        </Button>
      </div>
    </div>
  );
}

export interface RightPanelNewTabHubProps {
  isGit: boolean;
  changesCount: number | null;
  checksFailing: boolean;
  activeSwarmId: string | null;
  /** A bot's chat: its Bot tab can be opened again from here. */
  hasBot?: boolean;
  hasArtifacts: boolean;
  hasBrowser: boolean;
  hasPorts: boolean;
  portsCount: number;
  hasComputer: boolean;
  hasSwarm?: boolean;
  isCloudDesktop?: boolean;
  isRemote?: boolean;
  hasTerminals: boolean;
  canOpenLocalShell?: boolean;
  showLegacyBottomDock?: boolean;
  onToggleLegacyBottomDock?: () => void;
  onRefresh?: () => void;
  openFiles: readonly RightPanelOpenFileSummary[];
  modifiedFiles?: readonly RightPanelModifiedFile[];
  pullRequests?: readonly RightPanelPullRequestSummary[];
  subagents?: readonly (SwarmWorker | RightPanelSubagentSummary)[];
  backgroundTasks?: readonly RightPanelBackgroundTask[];
  goals?: readonly RightPanelGoalSummary[];
  artifacts?: readonly RightPanelArtifactSummary[];
  uploads?: readonly RightPanelUploadSummary[];
  onOpenCoreTab: (tab: PanelTab) => void;
  onOpenHubTab: (tab: Exclude<RightPanelHubTabId, "hub">) => void;
  onOpenTerminal?: () => void;
  onFocusBackgroundTask?: (paneId: string) => void;
  onKillBackgroundTask?: (task: RightPanelBackgroundTask) => void;
  onOpenSubagent?: (worker: SwarmWorker) => void;
  onOpenArtifact?: (artifact: RightPanelArtifactSummary) => void;
  onOpenUpload?: (upload: RightPanelUploadSummary) => void;
  onOpenPullRequest?: (pr: RightPanelPullRequestSummary) => void;
  onOpenUrl?: (url: string) => void;
  onFocusFile?: (fileId: string) => void;
  onOpenModifiedFile?: (path: string) => void;
}

interface LauncherActionRow {
  id: string;
  testId: string;
  label: string;
  keywords: string;
  icon: typeof FileDiff;
  shortcut?: ShortcutId;
  disabled?: boolean;
  trailingChevron?: boolean;
  badge?: string | number | null;
  dot?: "accent" | "destructive";
  secondary?: boolean;
  onSelect: () => void;
}

const ACTION_ROW_CLASS =
  "flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs font-medium text-foreground/90 transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-40";

const ITEM_ROW_CLASS =
  "flex h-7 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-xs text-foreground/85 transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";

function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-2.5 pb-0.5 text-xs font-medium text-muted-foreground">
      <span className="truncate">{label}</span>
      <span className="shrink-0 text-xs tabular-nums text-faint">
        {count}
      </span>
    </div>
  );
}

function OverviewSectionHeader({
  label,
  count,
  collapsed,
  onToggle,
}: {
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={!collapsed}
      onClick={onToggle}
      className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2.5 text-left text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-veil-raised/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <span className="truncate">{label}</span>
      <span className="shrink-0 text-xs tabular-nums text-faint">
        {count}
      </span>
    </button>
  );
}

function isSwarmWorker(item: SwarmWorker | RightPanelSubagentSummary): item is SwarmWorker {
  return !("worker" in item) && "machineTarget" in item;
}

function normalizeSubagent(item: SwarmWorker | RightPanelSubagentSummary): RightPanelSubagentSummary {
  if (isSwarmWorker(item)) {
    return { id: item.id || item.name, name: item.name, role: item.role, state: item.state, worker: item };
  }
  return item;
}

export function RightPanelNewTabHub({
  isGit,
  changesCount,
  checksFailing,
  activeSwarmId,
  hasBot = false,
  hasArtifacts,
  hasBrowser,
  hasPorts,
  portsCount,
  hasComputer,
  hasSwarm,
  isCloudDesktop = false,
  isRemote = false,
  hasTerminals,
  canOpenLocalShell = false,
  showLegacyBottomDock = false,
  onToggleLegacyBottomDock,
  onRefresh,
  openFiles,
  modifiedFiles = [],
  pullRequests = [],
  subagents = [],
  backgroundTasks = [],
  goals = [],
  artifacts = [],
  uploads = [],
  onOpenCoreTab,
  onOpenHubTab,
  onOpenTerminal,
  onFocusBackgroundTask,
  onKillBackgroundTask,
  onOpenSubagent,
  onOpenArtifact,
  onOpenUpload,
  onOpenPullRequest,
  onOpenUrl,
  onFocusFile,
  onOpenModifiedFile,
}: RightPanelNewTabHubProps) {
  const [query, setQuery] = useState("");
  const [showAllPrs, setShowAllPrs] = useState(false);
  const [showAllSubagents, setShowAllSubagents] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [showAllGoals, setShowAllGoals] = useState(false);
  const [showAllArtifacts, setShowAllArtifacts] = useState(false);
  const [showAllUploads, setShowAllUploads] = useState(false);
  const [showAllModified, setShowAllModified] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});

  const toggleSection = (key: string) =>
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const normalizedQuery = query.trim().toLowerCase();
  const launchUrl = useMemo(() => normalizeLaunchUrl(query), [query]);

  const normalizedSubagents = useMemo(
    () => subagents.map(normalizeSubagent),
    [subagents],
  );

  const primaryActions = useMemo<LauncherActionRow[]>(
    () => {
      const items: LauncherActionRow[] = [
        ...(hasBot
          ? [{
              id: "bot",
              testId: "hub-open-bot",
              label: "Bot",
              keywords: "bot work duties chats apps setup role memory",
              icon: Bot,
              onSelect: () => onOpenCoreTab("bot"),
            }]
          : []),
        {
          id: "changes",
          testId: "hub-open-changes",
          label: "Changes",
          keywords: "changes review diff git uncommitted",
          icon: FileDiff,
          shortcut: "panel.changes",
          disabled: !isGit,
          badge: isGit && changesCount != null && changesCount > 0 ? changesCount : null,
          onSelect: () => onOpenCoreTab("changes"),
        },
        {
          id: "open-file",
          testId: "hub-open-files",
          label: "Files",
          keywords: "open file files tree explorer browse",
          icon: FileText,
          shortcut: "panel.files",
          onSelect: () => onOpenCoreTab("files"),
        },
        ...(hasComputer && isCloudDesktop
          ? [{
              id: "computer",
              testId: "hub-open-computer",
              label: "Desktop and browser",
              keywords: "computer desktop vm screen browser vnc web url",
              icon: Monitor,
              onSelect: () => onOpenCoreTab("computer"),
            }]
          : []),
        {
          id: "terminal",
          testId: "hub-open-terminal",
          label: "Terminal",
          keywords: "terminal shell console command bash zsh",
          icon: SquareTerminal,
          disabled: !canOpenLocalShell || !onOpenTerminal,
          onSelect: () => onOpenTerminal?.(),
        },
        ...(!isCloudDesktop
          ? [{
              id: "browser",
              testId: "hub-open-browser",
              label: "Browser",
              keywords: "browser preview web url localhost",
              icon: Globe,
              disabled: !hasBrowser,
              onSelect: () => onOpenCoreTab("browser"),
            }]
          : []),
        ...(!isCloudDesktop && !isRemote
          ? [{
              id: "simulator",
              testId: "hub-open-simulator",
              label: "Simulator",
              keywords: "simulator emulator ios iphone ipad android mobile device phone",
              icon: Smartphone,
              disabled: !hasBrowser,
              onSelect: () => onOpenCoreTab("simulator"),
            }]
          : []),
        {
          id: "side-question",
          testId: "hub-open-side-question",
          label: "Side question",
          keywords: "side question scratchpad note ask",
          icon: MessageCircleQuestion,
          onSelect: () => onOpenHubTab("side-question"),
        },
        ...(hasSwarm ?? !isRemote
          ? [{
              id: "swarm",
              testId: "hub-open-swarm",
              label: "Team",
              keywords: "swarm hive workers agents board",
              icon: Network,
              dot: activeSwarmId ? "accent" as const : undefined,
              onSelect: () => onOpenCoreTab("swarm"),
            }]
          : []),
        {
          id: "plugins",
          testId: "hub-open-plugins",
          label: "Plugins",
          keywords: "plugins skills mcp customizations extensions",
          icon: Puzzle,
          trailingChevron: true,
          onSelect: () => onOpenHubTab("plugins"),
        },
      ];
      return items;
    },
    [hasBot, isGit, changesCount, canOpenLocalShell, onOpenTerminal, hasBrowser, hasComputer, hasSwarm, isCloudDesktop, isRemote, activeSwarmId, onOpenCoreTab, onOpenHubTab],
  );

  const secondaryActions = useMemo<LauncherActionRow[]>(() => {
    const items: LauncherActionRow[] = [];
    if (isGit) {
      items.push({
        id: "branch",
        testId: "hub-open-branch",
        label: "Checks and pull request",
        keywords: "checks pull request pr branch ci",
        icon: GitPullRequest,
        shortcut: "panel.repository",
        dot: checksFailing ? "destructive" : undefined,
        secondary: true,
        onSelect: () => onOpenCoreTab("branch"),
      });
    }
    if (hasArtifacts) {
      items.push({
        id: "artifacts",
        testId: "hub-open-artifacts",
        label: "Artifacts",
        keywords: "artifacts templates",
        icon: Sparkles,
        secondary: true,
        onSelect: () => onOpenCoreTab("artifacts"),
      });
    }
    if (hasPorts) {
      items.push({
        id: "ports",
        testId: "hub-open-ports",
        label: "Forwarded ports",
        keywords: "ports preview forward",
        icon: Plug,
        badge: portsCount > 0 ? portsCount : null,
        secondary: true,
        onSelect: () => onOpenCoreTab("ports"),
      });
    }
    if (hasComputer && !isCloudDesktop) {
      items.push({
        id: "computer",
        testId: "hub-open-computer",
        label: "Computer",
        keywords: "computer desktop vm screen",
        icon: Monitor,
        secondary: true,
        onSelect: () => onOpenCoreTab("computer"),
      });
    }
    return items;
  }, [isGit, checksFailing, hasArtifacts, hasPorts, portsCount, hasComputer, isCloudDesktop, onOpenCoreTab, onOpenHubTab]);

  const visibleActions = useMemo(() => {
    // A row that cannot open here is not listed; searching for it by name still finds it, with why.
    if (!normalizedQuery) return primaryActions.filter((item) => !item.disabled);
    const seen = new Set<string>();
    return [...primaryActions, ...secondaryActions].filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return (
        item.label.toLowerCase().includes(normalizedQuery) ||
        item.keywords.includes(normalizedQuery)
      );
    });
  }, [normalizedQuery, primaryActions, secondaryActions]);

  const filteredPrs = useMemo(() => {
    if (!normalizedQuery) return pullRequests;
    return pullRequests.filter(
      (pr) =>
        `#${pr.number}`.includes(normalizedQuery) ||
        String(pr.number).includes(normalizedQuery) ||
        (pr.title?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [normalizedQuery, pullRequests]);

  const filteredSubagents = useMemo(() => {
    if (!normalizedQuery) return normalizedSubagents;
    return normalizedSubagents.filter(
      (worker) =>
        worker.name.toLowerCase().includes(normalizedQuery) ||
        (worker.role?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [normalizedQuery, normalizedSubagents]);

  const filteredTasks = useMemo(() => {
    if (!normalizedQuery) return backgroundTasks;
    return backgroundTasks.filter((task) => task.label.toLowerCase().includes(normalizedQuery));
  }, [normalizedQuery, backgroundTasks]);

  const filteredGoals = useMemo(() => {
    if (!normalizedQuery) return goals;
    return goals.filter((goal) => goal.title.toLowerCase().includes(normalizedQuery));
  }, [normalizedQuery, goals]);

  const filteredArtifacts = useMemo(() => {
    if (!normalizedQuery) return artifacts;
    return artifacts.filter(
      (artifact) =>
        artifact.title.toLowerCase().includes(normalizedQuery) ||
        (artifact.slug?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [normalizedQuery, artifacts]);

  const filteredUploads = useMemo(() => {
    if (!normalizedQuery) return uploads;
    return uploads.filter(
      (upload) =>
        upload.label.toLowerCase().includes(normalizedQuery) ||
        upload.rawName.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, uploads]);

  const filteredModifiedFiles = useMemo(() => {
    if (!normalizedQuery) return modifiedFiles;
    return modifiedFiles.filter((file) => file.path.toLowerCase().includes(normalizedQuery));
  }, [normalizedQuery, modifiedFiles]);

  const filteredOpenFiles = useMemo(() => {
    if (!normalizedQuery) return openFiles;
    return openFiles.filter(
      (file) =>
        file.name.toLowerCase().includes(normalizedQuery) ||
        file.rel.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, openFiles]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (launchUrl && hasBrowser) {
      if (onOpenUrl) {
        onOpenUrl(launchUrl);
      } else {
        onOpenCoreTab("browser");
      }
      setQuery("");
      return;
    }
    const firstAction = visibleActions.find((item) => !item.disabled);
    if (firstAction) {
      firstAction.onSelect();
      return;
    }
    if (filteredModifiedFiles[0]) {
      if (onOpenModifiedFile) onOpenModifiedFile(filteredModifiedFiles[0].path);
      else onOpenCoreTab("changes");
      return;
    }
    if (filteredOpenFiles[0] && onFocusFile) {
      onFocusFile(filteredOpenFiles[0].id);
    }
  };

  const displayedPrs = showAllPrs || normalizedQuery ? filteredPrs : filteredPrs.slice(0, 4);
  const displayedSubagents = showAllSubagents || normalizedQuery ? filteredSubagents : filteredSubagents.slice(0, 4);
  const displayedTasks = showAllTasks || normalizedQuery ? filteredTasks : filteredTasks.slice(0, 4);
  const displayedGoals = showAllGoals || normalizedQuery ? filteredGoals : filteredGoals.slice(0, 4);
  const displayedArtifacts = showAllArtifacts || normalizedQuery ? filteredArtifacts : filteredArtifacts.slice(0, 4);
  const displayedUploads = showAllUploads || normalizedQuery ? filteredUploads : filteredUploads.slice(0, 4);
  const displayedModified =
    showAllModified || normalizedQuery ? filteredModifiedFiles : filteredModifiedFiles.slice(0, 5);

  const hasMatches =
    Boolean(launchUrl && hasBrowser) ||
    visibleActions.length > 0 ||
    filteredPrs.length > 0 ||
    filteredSubagents.length > 0 ||
    filteredTasks.length > 0 ||
    filteredGoals.length > 0 ||
    filteredArtifacts.length > 0 ||
    filteredUploads.length > 0 ||
    filteredModifiedFiles.length > 0 ||
    filteredOpenFiles.length > 0;

  return (
    <div
      data-testid="right-panel-new-tab-hub"
      className="flex h-full min-h-0 flex-col gap-2 overflow-x-hidden overflow-y-auto bg-background px-2.5 py-2.5 scrollbar-thin"
    >
      {/* Overview header + overflow menu */}
      <div className="flex items-center justify-between gap-2 px-2">
        <span className="text-xs font-medium text-muted-foreground">Overview</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="hub-overflow-menu"
              aria-label="More right panel options"
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <EllipsisVertical className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            {secondaryActions.map((item) => {
              const Icon = item.icon;
              return (
                <DropdownMenuItem
                  key={`menu-${item.id}`}
                  data-testid={`hub-menu-${item.id}`}
                  onSelect={item.onSelect}
                >
                  <Icon className="size-3.5 text-muted-foreground" />
                  <span className="flex-1">{item.label}</span>
                  {item.dot === "destructive" && (
                    <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
                  )}
                  {item.badge != null && (
                    <span className="font-mono text-xs tabular-nums text-faint">{item.badge}</span>
                  )}
                </DropdownMenuItem>
              );
            })}
            {onRefresh && (
              <>
                {secondaryActions.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem data-testid="hub-menu-refresh" onSelect={onRefresh}>
                  <RefreshCw className="size-3.5 text-muted-foreground" />
                  Refresh panel
                </DropdownMenuItem>
              </>
            )}
            {hasTerminals && onToggleLegacyBottomDock && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-testid="hub-toggle-legacy-dock"
                  onSelect={onToggleLegacyBottomDock}
                >
                  <SquareTerminal className="size-3.5 text-muted-foreground" />
                  {showLegacyBottomDock ? "Hide bottom terminal dock" : "Show bottom terminal dock"}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Compact search / URL pill */}
      <form onSubmit={handleSubmit} className="flex items-center px-0.5">
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-hairline bg-well/60 px-2.5 transition-colors focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
          <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={hasBrowser && !isCloudDesktop ? "Search or enter a URL" : "Search actions and files"}
            aria-label={hasBrowser && !isCloudDesktop ? "Search or enter a URL" : "Search actions and files"}
            data-testid="hub-search-input"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-placeholder outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="grid size-4 shrink-0 place-items-center rounded-[10px] text-faint outline-none hover:bg-veil-strong hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              <X aria-hidden className="size-3" />
            </button>
          )}
        </div>
      </form>

      {/* Quick URL open row when typing a URL */}
      {launchUrl && hasBrowser && !isCloudDesktop && (
        <button
          type="button"
          data-testid="hub-open-url"
          onClick={() => {
            if (onOpenUrl) onOpenUrl(launchUrl);
            else onOpenCoreTab("browser");
            setQuery("");
          }}
          className={cn(ACTION_ROW_CLASS, "bg-veil-raised text-foreground")}
        >
          <Globe aria-hidden className="size-3.5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate">Open {launchUrl}</span>
          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
        </button>
      )}

      {/* Calm stacked vertical navigation rows */}
      {visibleActions.length > 0 && (
        <nav aria-label="Right panel actions" data-testid="hub-action-list" className="flex flex-col gap-0.5">
          {visibleActions.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={item.testId}
                disabled={item.disabled}
                onClick={item.onSelect}
                className={ACTION_ROW_CLASS}
              >
                <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.dot === "accent" && (
                  <span
                    aria-hidden
                    data-testid={`hub-dot-${item.id}`}
                    className="size-1.5 shrink-0 rounded-full bg-accent"
                  />
                )}
                {item.dot === "destructive" && (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
                )}
                {item.badge != null && (
                  <span
                    data-testid={`hub-badge-${item.id}`}
                    className="font-mono text-xs tabular-nums text-faint"
                  >
                    {item.badge}
                  </span>
                )}
                {item.trailingChevron && (
                  <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
                )}
              </button>
            );
          })}
        </nav>
      )}

      {/* Pull Requests */}
      {filteredPrs.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-prs">
          <OverviewSectionHeader
            label="Pull requests"
            count={filteredPrs.length}
            collapsed={Boolean(collapsedSections.prs) && !normalizedQuery}
            onToggle={() => (filteredPrs.length > 0 ? toggleSection("prs") : onOpenCoreTab("branch"))}
          />
          {(!collapsedSections.prs || Boolean(normalizedQuery)) && displayedPrs.length > 0 && (
            <>
              {displayedPrs.map((pr) => (
                <button
                  key={`pr-${pr.number}-${pr.url ?? ""}`}
                  type="button"
                  data-pr-state={pr.state ?? "unknown"}
                  aria-description={pr.state ?? "Status unknown"}
                  onClick={() => {
                    if (onOpenPullRequest) {
                      onOpenPullRequest(pr);
                    } else if (pr.url && onOpenUrl) {
                      onOpenUrl(pr.url);
                    } else {
                      onOpenCoreTab("branch");
                    }
                  }}
                  title={`#${pr.number} ${pr.title ?? ""} · ${pr.state ?? "Status unknown"}`}
                  className={ITEM_ROW_CLASS}
                >
                  {pr.state === "merged" ? (
                    <GitMerge aria-hidden className="size-3.5 shrink-0 text-merged" />
                  ) : pr.state === "draft" ? (
                    <GitPullRequestDraft aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : pr.state === "closed" ? (
                    <GitPullRequestClosed aria-hidden className="size-3.5 shrink-0 text-destructive" />
                  ) : (
                    <GitPullRequest aria-hidden className={cn("size-3.5 shrink-0", pr.state === "open" ? "text-add" : "text-muted-foreground")} />
                  )}
                  <span className="shrink-0 font-mono text-xs text-foreground">#{pr.number}</span>
                  {pr.title && <span className="min-w-0 flex-1 truncate text-muted-foreground">{pr.title}</span>}
                  {pr.state ? (
                    <span className={cn("shrink-0 text-xs capitalize", pr.state === "merged" ? "text-merged" : "text-muted-foreground")}>{pr.state}</span>
                  ) : pr.source === "mentioned" && <span className="shrink-0 text-xs text-faint">Mentioned</span>}
                </button>
              ))}
              {!normalizedQuery && filteredPrs.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllPrs((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllPrs ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Subagents */}
      {filteredSubagents.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-subagents">
          <OverviewSectionHeader
            label="Subagents"
            count={filteredSubagents.length}
            collapsed={Boolean(collapsedSections.subagents) && !normalizedQuery}
            onToggle={() => (filteredSubagents.length > 0 ? toggleSection("subagents") : onOpenCoreTab("swarm"))}
          />
          {(!collapsedSections.subagents || Boolean(normalizedQuery)) && displayedSubagents.length > 0 && (
            <>
              {displayedSubagents.map((item) => (
                <button
                  key={`subagent-${item.id}`}
                  type="button"
                  onClick={() => (item.worker && onOpenSubagent ? onOpenSubagent(item.worker) : onOpenCoreTab("swarm"))}
                  title={item.role ? `${item.name} · ${item.role}` : item.name}
                  className={ITEM_ROW_CLASS}
                >
                  {item.state === "working" ? (
                    <CircleDot aria-hidden className="size-3.5 shrink-0 text-accent" />
                  ) : item.state === "blocked" ? (
                    <AlertCircle aria-hidden className="size-3.5 shrink-0 text-destructive" />
                  ) : item.state === "done" ? (
                    <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Circle aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                  {item.role && item.role !== item.name && (
                    <span className="max-w-[45%] shrink-0 truncate text-xs text-faint">{item.role}</span>
                  )}
                </button>
              ))}
              {!normalizedQuery && filteredSubagents.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllSubagents((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllSubagents ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Background Tasks */}
      {filteredTasks.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-tasks">
          <OverviewSectionHeader
            label="Background tasks"
            count={filteredTasks.length}
            collapsed={Boolean(collapsedSections.tasks) && !normalizedQuery}
            onToggle={() => (filteredTasks.length > 0 ? toggleSection("tasks") : onOpenTerminal?.())}
          />
          {(!collapsedSections.tasks || Boolean(normalizedQuery)) && displayedTasks.length > 0 && (
            <>
              {displayedTasks.map((task) => (
                <div key={task.id} className="group/task flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => (onFocusBackgroundTask ? onFocusBackgroundTask(task.id) : onOpenTerminal?.())}
                    title={task.command && task.command !== task.label ? `${task.label}\n$ ${task.command}` : task.label}
                    className={cn(ITEM_ROW_CLASS, "min-w-0 flex-1")}
                  >
                    {task.status === "error" ? (
                      <AlertCircle aria-hidden className="size-3.5 shrink-0 text-destructive" />
                    ) : task.kind === "schedule" ? (
                      <Clock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : task.status === "running" ? (
                      <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{task.label}</span>
                    {task.status === "running" && (
                      <span
                        aria-label="Running"
                        className="size-1.5 shrink-0 rounded-full bg-add"
                      />
                    )}
                  </button>
                  {task.status === "running" && onKillBackgroundTask && (
                    <button
                      type="button"
                      data-testid={`hub-task-kill-${task.id}`}
                      aria-label={`Stop ${task.label}`}
                      title="Stop background task"
                      onClick={(event) => {
                        event.stopPropagation();
                        onKillBackgroundTask(task);
                      }}
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-faint opacity-0 transition-[opacity,background-color,color] hover:bg-destructive/15 hover:text-destructive focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 group-hover/task:opacity-100 group-focus-within/task:opacity-100"
                    >
                      <X aria-hidden className="size-3" />
                    </button>
                  )}
                </div>
              ))}
              {!normalizedQuery && filteredTasks.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllTasks((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllTasks ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Goals */}
      {filteredGoals.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-goals">
          <OverviewSectionHeader
            label="Goals"
            count={filteredGoals.length}
            collapsed={Boolean(collapsedSections.goals) && !normalizedQuery}
            onToggle={() => toggleSection("goals")}
          />
          {(!collapsedSections.goals || Boolean(normalizedQuery)) && displayedGoals.length > 0 && (
            <>
              {displayedGoals.map((goal) => (
                <div
                  key={goal.id}
                  title={goal.title}
                  className={cn(ITEM_ROW_CLASS, "cursor-default hover:bg-transparent")}
                >
                  {goal.status === "in_progress" ? (
                    <CircleDot aria-hidden className="size-3.5 shrink-0 text-accent" />
                  ) : goal.status === "done" ? (
                    <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-add" />
                  ) : goal.status === "failed" ? (
                    <AlertCircle aria-hidden className="size-3.5 shrink-0 text-destructive" />
                  ) : (
                    <Circle aria-hidden className="size-3.5 shrink-0 text-faint" />
                  )}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      goal.status === "done" && "text-muted-foreground",
                    )}
                  >
                    {goal.title}
                  </span>
                </div>
              ))}
              {!normalizedQuery && filteredGoals.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllGoals((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllGoals ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Artifacts */}
      {filteredArtifacts.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-artifacts">
          <OverviewSectionHeader
            label="Artifacts"
            count={filteredArtifacts.length}
            collapsed={Boolean(collapsedSections.artifacts) && !normalizedQuery}
            onToggle={() =>
              filteredArtifacts.length > 0
                ? toggleSection("artifacts")
                : hasArtifacts && onOpenCoreTab("artifacts")
            }
          />
          {(!collapsedSections.artifacts || Boolean(normalizedQuery)) && displayedArtifacts.length > 0 && (
            <>
              {displayedArtifacts.map((artifact) => (
                <button
                  key={artifact.id}
                  type="button"
                  title={artifact.path ?? artifact.title}
                  onClick={() =>
                    onOpenArtifact
                      ? onOpenArtifact(artifact)
                      : hasArtifacts && onOpenCoreTab("artifacts")
                  }
                  className={ITEM_ROW_CLASS}
                >
                  {artifact.kind === "image" ? (
                    <Image aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : artifact.kind === "html" ? (
                    <FileCode2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
                </button>
              ))}
              {!normalizedQuery && filteredArtifacts.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllArtifacts((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllArtifacts ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Uploads */}
      {filteredUploads.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-uploads">
          <OverviewSectionHeader
            label="Uploads"
            count={filteredUploads.length}
            collapsed={Boolean(collapsedSections.uploads) && !normalizedQuery}
            onToggle={() => toggleSection("uploads")}
          />
          {(!collapsedSections.uploads || Boolean(normalizedQuery)) && displayedUploads.length > 0 && (
            <>
              {displayedUploads.map((upload) => (
                <button
                  key={upload.id}
                  type="button"
                  title={upload.rawName}
                  onClick={() => onOpenUpload?.(upload)}
                  className={ITEM_ROW_CLASS}
                >
                  {upload.kind === "image" ? (
                    <Image aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{upload.label}</span>
                </button>
              ))}
              {!normalizedQuery && filteredUploads.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllUploads((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllUploads ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Modified Files */}
      {filteredModifiedFiles.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-section-modified-files">
          <OverviewSectionHeader
            label="Changed files"
            count={normalizedQuery ? filteredModifiedFiles.length : (changesCount ?? filteredModifiedFiles.length)}
            collapsed={Boolean(collapsedSections.modified) && !normalizedQuery}
            onToggle={() => toggleSection("modified")}
          />
          {(!collapsedSections.modified || Boolean(normalizedQuery)) && (
            <>
              {displayedModified.map((file) => {
                const { name, dir } = splitFilePath(file.path);
                return (
                  <button
                    key={`mod-${file.path}`}
                    type="button"
                    title={file.path}
                    onClick={() =>
                      onOpenModifiedFile ? onOpenModifiedFile(file.path) : onOpenCoreTab("changes")
                    }
                    className={ITEM_ROW_CLASS}
                  >
                    <FileCode2 aria-hidden className="size-3.5 shrink-0 text-info" />
                    <span className={cn("min-w-0 truncate font-medium text-foreground", dir ? "max-w-[65%]" : "flex-1")}>{name}</span>
                    {dir && <span className="min-w-0 flex-1 truncate text-xs text-faint">{dir}</span>}
                  </button>
                );
              })}
              {!normalizedQuery && filteredModifiedFiles.length > 5 && (
                <button
                  type="button"
                  onClick={() => setShowAllModified((prev) => !prev)}
                  className="self-start rounded px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {showAllModified ? "Show less" : "See all"}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {/* Open Code Files */}
      {filteredOpenFiles.length > 0 && (
        <section className="flex flex-col gap-0.5 border-t border-hairline pt-2" data-testid="hub-open-files-section">
          <OverviewSectionHeader
            label="Open files"
            count={filteredOpenFiles.length}
            collapsed={Boolean(collapsedSections.openFiles) && !normalizedQuery}
            onToggle={() => toggleSection("openFiles")}
          />
          {(!collapsedSections.openFiles || Boolean(normalizedQuery)) &&
            filteredOpenFiles.map((file) => (
              <button
                key={file.id}
                type="button"
                onClick={() => onFocusFile?.(file.id)}
                title={file.rel}
                className={ITEM_ROW_CLASS}
              >
                <FileCode2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 max-w-[55%] truncate font-medium text-foreground">{file.name}</span>
                <span className="ml-auto min-w-0 truncate font-mono text-xs text-faint">{file.rel}</span>
              </button>
            ))}
        </section>
      )}

      {!hasMatches && normalizedQuery && (
        <p className="px-2.5 py-4 text-center text-xs text-muted-foreground">
          No matching actions or files for &ldquo;{query.trim()}&rdquo;.
        </p>
      )}
    </div>
  );
}

function formatSnapshotChars(count: number): string {
  if (count < 1000) return `${count} chars`;
  return `${(count / 1000).toFixed(1)}k chars`;
}

/**
 * Right-panel ephemeral Side Question tab wired directly into `src/lib/sideQuestions.ts`
 * with bounded session context snapshot, refresh/clear controls, and one-click
 * "Insert into chat" draft handoff.
 */
export function RightPanelSideQuestionTab({
  sessionId,
  cwd,
  rootName,
  events = [],
  version = 0,
  live = false,
  mentionTabId,
  onAsk = defaultSideQuestionResponder,
}: {
  sessionId?: string;
  cwd: string;
  rootName?: string;
  events?: AgentEvent[];
  version?: number;
  live?: boolean;
  mentionTabId?: string | null;
  onAsk?: SideQuestionResponder;
}) {
  const scopeId = sessionId || `side-question:${cwd}`;
  const turns = useMemo(() => buildTranscript(events, live).turns, [events, live, version]);
  const thread = useSideQuestionThread(scopeId);
  const [draft, setDraft] = useState("");
  const [showSnapshot, setShowSnapshot] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [insertedId, setInsertedId] = useState<string | null>(null);

  useEffect(() => {
    openSideQuestionThread(scopeId, turns);
  }, [scopeId, turns]);

  const snapshot = thread?.snapshot ?? null;
  const messages = thread?.messages ?? [];
  const thinking = thread?.status === "thinking";

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || thinking) return;
    setDraft("");
    await askSideQuestion(scopeId, trimmed, onAsk, turns);
  };

  const handleCopy = (id: string, text: string) => {
    void copyText(text)
      .then(() => {
        setCopiedId(id);
        window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
      })
      .catch(() => {});
  };

  const handleInsertIntoChat = (id: string, text: string) => {
    if (!mentionTabId) return;
    const current = getDraft(mentionTabId);
    setTabDraft(mentionTabId, formatSideAnswerForDraft(text, current));
    notifyDraftInjected(mentionTabId);
    setInsertedId(id);
    window.setTimeout(() => setInsertedId((cur) => (cur === id ? null : cur)), 1500);
  };

  return (
    <div
      data-testid="panel-hub-side-question"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="border-b border-hairline bg-card/70 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <MessageCircleQuestion aria-hidden className="size-4 shrink-0 text-accent" />
          <h3 className="text-xs font-semibold text-foreground">Side question</h3>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {snapshot && (
              <button
                type="button"
                data-testid="side-question-snapshot-toggle"
                aria-expanded={showSnapshot}
                onClick={() => setShowSnapshot((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-[6px] border border-hairline bg-well px-2 py-0.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                title="Inspect inherited session context snapshot"
              >
                <span className="tabular-nums">
                  {snapshot.includedTurnCount} {snapshot.includedTurnCount === 1 ? "turn" : "turns"} ·{" "}
                  {formatSnapshotChars(snapshot.totalChars)}
                </span>
                {showSnapshot ? (
                  <ChevronUp aria-hidden className="size-3" />
                ) : (
                  <ChevronDown aria-hidden className="size-3" />
                )}
              </button>
            )}
            <WithTooltip label="Refresh context snapshot">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Refresh context snapshot"
                data-testid="side-question-refresh"
                disabled={thinking}
                onClick={() => refreshSideQuestionSnapshot(scopeId, turns)}
              >
                <RefreshCw className="size-3" aria-hidden />
              </Button>
            </WithTooltip>
            {messages.length > 0 && (
              <WithTooltip label="Clear side question thread">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Clear side question thread"
                  data-testid="side-question-clear"
                  disabled={thinking}
                  onClick={() => {
                    clearSideQuestionThread(scopeId);
                    openSideQuestionThread(scopeId, turns, { fresh: true });
                  }}
                >
                  <Trash2 className="size-3" aria-hidden />
                </Button>
              </WithTooltip>
            )}
          </div>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {live ? "Main turn keeps running · " : "Ephemeral thread · "}
          Forked from{" "}
          <span className="font-mono text-foreground">{rootName?.trim() || cwd.split(/[\\/]/).filter(Boolean).pop() || cwd}</span> without
          polluting your main chat.
        </p>
      </div>

      {showSnapshot && snapshot && (
        <div
          data-testid="side-question-snapshot-preview"
          className="max-h-36 shrink-0 overflow-y-auto border-b border-hairline bg-well/60 px-3.5 py-2 text-xs text-muted-foreground scrollbar-thin"
        >
          {snapshot.turns.length === 0 ? (
            <p>No prior turns captured yet. Your side question will run with an empty context snapshot.</p>
          ) : (
            <div className="space-y-1">
              {snapshot.turns.map((entry, idx) => (
                <div key={`${entry.turnSeq}-${entry.role}-${idx}`} className="truncate">
                  <span className="font-medium text-foreground">
                    {entry.role === "user" ? "You:" : "Agent:"}
                  </span>{" "}
                  <span>{entry.text}</span>
                </div>
              ))}
              {snapshot.truncated && (
                <p className="text-xs text-faint">
                  Trimmed to latest {snapshot.includedTurnCount} of {snapshot.sourceTurnCount} turns.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <div
        data-testid="side-question-messages"
        className="flex-1 space-y-2.5 overflow-y-auto p-3.5 scrollbar-thin"
      >
        {messages.length === 0 ? (
          <div
            data-testid="side-question-empty"
            className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-hairline bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground"
          >
            <MessageCircleQuestion aria-hidden className="size-4 text-faint" />
            <p className="max-w-xs leading-relaxed">
              Ask a quick clarification using this session’s recent context. Nothing is sent to the main thread unless you insert it into your draft.
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <article
              key={msg.id}
              data-testid={`side-question-msg-${msg.role}`}
              className={cn(
                "rounded-xl p-3 text-xs",
                msg.role === "user"
                  ? "ml-6 bg-veil-strong text-foreground"
                  : "mr-2 border border-hairline bg-card text-foreground",
              )}
            >
              <p className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</p>
              <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5 text-xs">
                <button
                  type="button"
                  aria-label="Copy side question"
                  data-testid={`side-question-copy-${msg.id}`}
                  onClick={() => handleCopy(msg.id, msg.text)}
                  className="inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 text-muted-foreground transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  {copiedId === msg.id ? (
                    <Check aria-hidden className="size-3 text-add" />
                  ) : (
                    <Copy aria-hidden className="size-3" />
                  )}
                  {copiedId === msg.id ? "Copied" : "Copy"}
                </button>
                {msg.role === "assistant" && mentionTabId && (
                  <button
                    type="button"
                    data-testid={`side-question-insert-${msg.id}`}
                    onClick={() => handleInsertIntoChat(msg.id, msg.text)}
                    className="inline-flex items-center gap-1 rounded-[6px] border border-hairline bg-well px-2.5 py-0.5 font-medium text-foreground transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {insertedId === msg.id ? (
                      <Check aria-hidden className="size-3 text-add" />
                    ) : (
                      <ArrowDownToLine aria-hidden className="size-3" />
                    )}
                    {insertedId === msg.id ? "Inserted" : "Insert into chat"}
                  </button>
                )}
              </div>
            </article>
          ))
        )}
        {thinking && (
          <div
            role="status"
            data-testid="side-question-thinking"
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <ProcessingMark tone="current" decorative className="size-3" />
            <span>Answering side question…</span>
          </div>
        )}
        {thread?.error && (
          <div
            role="alert"
            data-testid="side-question-error"
            className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {thread.error}
          </div>
        )}
      </div>

      <form onSubmit={(event) => void handleSubmit(event)} className="border-t border-hairline bg-card/80 p-3">
        <div className="flex items-end gap-2 rounded-2xl border border-hairline bg-background p-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
          <textarea
            rows={2}
            value={draft}
            disabled={thinking}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && draft.trim() && !thinking) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={`Ask a quick side question… (${isMac ? "⌘↵" : "Ctrl+Enter"} to ask)`}
            aria-label="Side question input"
            data-testid="side-question-input"
            className="min-h-10 flex-1 resize-none bg-transparent px-1 text-xs leading-relaxed text-foreground placeholder:text-faint outline-none disabled:opacity-60"
          />
          <Button
            type="submit"
            size="xs"
            variant="accent"
            disabled={thinking || !draft.trim()}
            data-testid="side-question-submit"
          >
            <Send aria-hidden />
            Ask
          </Button>
        </div>
      </form>
    </div>
  );
}

const SKILL_SOURCE_LABELS: Record<string, string> = {
  plugin: "Plugin",
  repo: "Repo",
  project: "Repo",
  personal: "Personal",
  global: "Personal",
  bundled: "Built in",
};

function pluginSourceLabel(skill: DiscoveredSkill): string {
  return SKILL_SOURCE_LABELS[skill.source] ?? (skill.sourceLabel || "Skill");
}

/** Right-panel inline Plugins, Skills & MCP quick-access view. */
export function RightPanelPluginsTab({
  projectPath,
  onOpenCustomizations,
}: {
  projectPath?: string | null;
  onOpenCustomizations?: () => void;
} = {}) {
  const [sessionProjectPath, setSessionProjectPath] = useState<string | null>(null);
  useEffect(() => {
    if (projectPath !== undefined) return;
    let live = true;
    void import("@/lib/sessions")
      .then((mod) => {
        if (!live || typeof mod.getSessionStore !== "function") return;
        const store = mod.getSessionStore();
        const found = store?.sessions?.find((s) => s.id === store.selectedSessionId)?.projectPath ?? null;
        setSessionProjectPath(found);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [projectPath]);

  const resolvedProjectPath = projectPath !== undefined ? projectPath : sessionProjectPath;

  const [installedSkills, setInstalledSkills] = useState<DiscoveredSkill[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerRow[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(true);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [showAllAvailable, setShowAllAvailable] = useState(false);

  useEffect(() => {
    let live = true;
    let listSkills: ((projectPath?: string | null, refresh?: boolean) => Promise<DiscoveredSkill[]>) | null = null;
    try {
      const candidate = apiModule.skills?.list;
      if (typeof candidate === "function") listSkills = candidate;
    } catch {
      listSkills = null;
    }
    if (!listSkills) {
      setInstalledSkills([]);
      setLoadingSkills(false);
      return;
    }
    setLoadingSkills(true);
    setSkillsError(null);
    void listSkills(resolvedProjectPath, refreshTick > 0)
      .then((found) => {
        if (!live) return;
        setInstalledSkills(Array.isArray(found) ? found : []);
        setLoadingSkills(false);
      })
      .catch(() => {
        if (!live) return;
        setInstalledSkills([]);
        setSkillsError("Couldn’t load installed skills and plugins.");
        setLoadingSkills(false);
      });
    return () => {
      live = false;
    };
  }, [resolvedProjectPath, refreshTick]);

  useEffect(() => {
    let live = true;
    if (typeof mcpApi?.list !== "function") return;
    void mcpApi
      .list()
      .then((listing) => {
        if (!live) return;
        setMcpServers(Array.isArray(listing?.servers) ? listing.servers : []);
      })
      .catch(() => {
        if (!live) return;
        setMcpServers([]);
      });
    return () => {
      live = false;
    };
  }, [refreshTick]);

  const handleOpenCustomizations = () => {
    if (onOpenCustomizations) {
      onOpenCustomizations();
      return;
    }
    void import("@/lib/sessions").then((m) => m.openSkills?.()).catch(() => {});
  };

  const needle = query.trim().toLowerCase();

  const filteredSkills = useMemo(() => {
    if (!needle) return installedSkills;
    return installedSkills.filter(
      (item) =>
        item.name.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle) ||
        pluginSourceLabel(item).toLowerCase().includes(needle),
    );
  }, [installedSkills, needle]);

  const filteredMcp = useMemo(() => {
    if (!needle) return mcpServers;
    return mcpServers.filter(
      (server) =>
        server.name.toLowerCase().includes(needle) ||
        server.target.toLowerCase().includes(needle),
    );
  }, [mcpServers, needle]);

  const installedNames = useMemo(
    () =>
      new Set([
        ...installedSkills.map((s) => s.name.toLowerCase()),
        ...mcpServers.map((m) => m.name.toLowerCase()),
      ]),
    [installedSkills, mcpServers],
  );

  const availableCatalog = useMemo(() => {
    const remaining = RECOMMENDED_MCP.filter((item) => !installedNames.has(item.name.toLowerCase()));
    if (!needle) return remaining;
    return remaining.filter(
      (item) =>
        item.title.toLowerCase().includes(needle) ||
        item.name.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle),
    );
  }, [installedNames, needle]);

  const displayedAvailable = showAllAvailable || needle ? availableCatalog : availableCatalog.slice(0, 6);
  const installedCount = filteredSkills.length + filteredMcp.length;
  const hasAnyMatches = installedCount > 0 || availableCatalog.length > 0;

  return (
    <div
      data-testid="panel-hub-plugins"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="shrink-0 space-y-2.5 border-b border-hairline bg-card/70 px-3.5 py-3">
        <div className="flex items-center gap-2">
          <Puzzle aria-hidden className="size-4 shrink-0 text-accent" />
          <h3 className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
            Plugins and skills
          </h3>
          <WithTooltip label="Refresh plugins and skills">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Refresh plugins"
              data-testid="hub-plugins-refresh"
              onClick={() => setRefreshTick((n) => n + 1)}
            >
              <RefreshCw aria-hidden className="size-3" />
            </Button>
          </WithTooltip>
          <Button
            type="button"
            size="xs"
            variant="accent"
            data-testid="hub-plugins-open-customizations"
            onClick={handleOpenCustomizations}
          >
            Manage…
          </Button>
        </div>

        <div className="flex h-8 min-w-0 items-center gap-2 rounded-[12px] border border-hairline bg-well px-3 transition-colors focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/20">
          <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter plugins, skills & MCP…"
            aria-label="Filter plugins and skills"
            data-testid="hub-plugins-search"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-faint outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear plugin search"
              onClick={() => setQuery("")}
              className="grid size-4 shrink-0 place-items-center rounded-[12px] text-faint hover:bg-veil-strong hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-3 py-3 scrollbar-thin">
        {/* Installed Skills, Plugins & MCP */}
        <section className="space-y-1.5" data-testid="hub-plugins-installed">
          <SectionHeader label="Installed" count={installedCount} />

          {skillsError && (
            <p role="alert" className="rounded-lg border border-destructive/30 px-2.5 py-2 text-xs text-destructive">
              {skillsError}
            </p>
          )}

          {loadingSkills && installedCount === 0 ? (
            <div className="space-y-1.5 px-1" role="status" data-testid="hub-plugins-loading">
              {[0, 1, 2].map((slot) => (
                <div key={slot} className="rounded-xl border border-hairline bg-card p-2.5">
                  <div className="h-3 w-1/2 animate-pulse rounded bg-well" />
                  <div className="mt-1.5 h-2.5 w-4/5 animate-pulse rounded bg-well" />
                </div>
              ))}
            </div>
          ) : installedCount > 0 ? (
            <div className="space-y-1.5">
              {filteredSkills.map((skill) => {
                const isPlugin = skill.source === "plugin";
                return (
                  <button
                    key={skill.dirPath || skill.name}
                    type="button"
                    data-testid="hub-plugin-item"
                    onClick={handleOpenCustomizations}
                    className="group flex w-full items-start gap-2.5 rounded-xl border border-hairline bg-card p-2.5 text-left outline-none transition-colors hover:border-hairline-strong hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-lg border border-hairline bg-well text-accent">
                      {isPlugin ? <Puzzle aria-hidden className="size-3.5" /> : <Sparkles aria-hidden className="size-3.5" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                          {skill.name}
                        </span>
                        <span className="shrink-0 text-xs font-medium text-muted-foreground">
                          {pluginSourceLabel(skill)}
                        </span>
                        <span className="shrink-0 text-xs font-medium text-add">
                          Installed
                        </span>
                      </span>
                      {skill.description && (
                        <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-muted-foreground">
                          {skill.description}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}

              {filteredMcp.map((server) => (
                <button
                  key={server.key}
                  type="button"
                  data-testid="hub-plugin-mcp-item"
                  onClick={handleOpenCustomizations}
                  className="group flex w-full items-start gap-2.5 rounded-xl border border-hairline bg-card p-2.5 text-left outline-none transition-colors hover:border-hairline-strong hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-lg border border-hairline bg-well text-muted-foreground">
                    <Plug aria-hidden className="size-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                        {server.name}
                      </span>
                      <span className="shrink-0 text-xs font-medium text-muted-foreground">
                        MCP
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-xs",
                          server.off ? "text-faint" : "text-add",
                        )}
                      >
                        {server.off ? "Off" : "Active"}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-xs text-faint">
                      {server.target}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          ) : !needle ? (
            <div className="rounded-xl border border-dashed border-hairline bg-card/50 px-3 py-4 text-center text-xs text-muted-foreground">
              No workspace skills or plugins installed yet.
            </div>
          ) : null}
        </section>

        {/* Available Integrations Catalog */}
        {availableCatalog.length > 0 && (
          <section className="space-y-1.5" data-testid="hub-plugins-available">
            <SectionHeader label="Available" count={availableCatalog.length} />
            <div className="space-y-1">
              {displayedAvailable.map((entry) => (
                <button
                  key={entry.name}
                  type="button"
                  data-testid={`hub-plugin-available-${entry.name}`}
                  onClick={handleOpenCustomizations}
                  className="flex w-full items-center gap-2.5 rounded-xl border border-hairline bg-card/70 px-2.5 py-2 text-left outline-none transition-colors hover:border-hairline-strong hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  <span className="grid size-6 shrink-0 place-items-center rounded-lg border border-hairline bg-well text-muted-foreground">
                    <Plug aria-hidden className="size-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground">{entry.title}</span>
                    <span className="block truncate text-xs text-muted-foreground">{entry.description}</span>
                  </span>
                  <span className="shrink-0 text-xs font-medium text-muted-foreground">
                    Available
                  </span>
                </button>
              ))}
            </div>
            {!needle && availableCatalog.length > 6 && (
              <button
                type="button"
                onClick={() => setShowAllAvailable((prev) => !prev)}
                className="px-2.5 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:underline"
              >
                {showAllAvailable ? "Show less" : `Show all ${availableCatalog.length}`}
              </button>
            )}
          </section>
        )}

        {needle && !hasAnyMatches && (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center" data-testid="hub-plugins-no-match">
            <p className="text-xs text-muted-foreground">
              No plugins or skills match &ldquo;{query.trim()}&rdquo;.
            </p>
            <Button type="button" variant="secondary" size="xs" onClick={() => setQuery("")}>
              Clear search
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
