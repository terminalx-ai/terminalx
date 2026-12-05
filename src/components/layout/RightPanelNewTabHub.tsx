/**
 * Onyx Side Panel New Tab Launcher & Auxiliary Views.
 *
 * Provides:
 * - `RightPanelNewTabHub`: calm vertical `+` launcher matching the side-panel
 *   search/URL pill, flat borderless action rows, and compact live contextual
 *   sections (Pull Requests, Subagents, Background Tasks, Modified Files).
 * - `RightPanelTerminalTab`: first-class right-panel Terminal tab with lazy
 *   embedded shell view.
 * - `RightPanelSideQuestionTab`: lightweight ephemeral side-question scratchpad
 *   scoped to the current session without interrupting the active turn.
 * - `RightPanelPluginsTab`: quick-access Customizations (Skills, Plugins, MCP)
 *   launcher.
 */
import { lazy, Suspense, useMemo, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleDot,
  Columns2,
  Copy,
  EllipsisVertical,
  FileCode2,
  FileDiff,
  FileText,
  FolderTree,
  GitPullRequest,
  Globe,
  Loader2,
  MessageCircleQuestion,
  Monitor,
  Network,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  SquareTerminal,
  Trash2,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { SwarmMascotAvatar } from "@/components/orchestration/SwarmHiveGraph";
import type { SwarmWorker } from "@/lib/swarmBoard";
import type { PanelTab } from "@/lib/panelTab";
import { closeTerminal, dockPanes, useTerminals } from "@/lib/terminal";

const LazyTerminalView = lazy(() =>
  import("@/components/terminal/TerminalView").then((m) => ({ default: m.TerminalView })),
);

export type RightPanelHubTabId = "hub" | "terminal" | "side-question" | "plugins";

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
}

export interface RightPanelBackgroundTask {
  id: string;
  label: string;
  status: "running" | "done" | "error";
}

/** Normalize a search input that looks like a web or localhost URL. */
export function normalizeLaunchUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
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
  onOpenSwarm,
}: {
  worker: SwarmWorker;
  onFocusTab?: () => void;
  onOpenSwarm: () => void;
}) {
  return (
    <div
      data-testid={`panel-hub-subagent-${worker.name}`}
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto bg-background p-4 scrollbar-thin"
    >
      <div className="flex items-start justify-between gap-2 rounded-xl border border-hairline bg-card p-3.5 shadow-surface">
        <div className="flex min-w-0 items-center gap-2.5">
          <SwarmMascotAvatar
            state={worker.state}
            isCoordinator={worker.name.toLowerCase() === "coordinator"}
            size={28}
          />
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-foreground">@{worker.name}</div>
            <div className="truncate text-2xs text-muted-foreground">
              {worker.role || "Swarm subagent"} · {worker.state}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground">
          {worker.model || "inherited"}
        </span>
      </div>

      {worker.ownedSlice && (
        <div className="rounded-xl border border-hairline bg-card/80 p-3 text-xs">
          <div className="mb-1 text-2xs font-semibold uppercase tracking-wide text-faint">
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
        <Button size="xs" variant="outline" onClick={onOpenSwarm}>
          <Network aria-hidden />
          Back to Swarm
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
  hasArtifacts: boolean;
  hasBrowser: boolean;
  hasPorts: boolean;
  portsCount: number;
  hasComputer: boolean;
  hasTerminals: boolean;
  showLegacyBottomDock?: boolean;
  onToggleLegacyBottomDock?: () => void;
  onRefresh?: () => void;
  openFiles: readonly RightPanelOpenFileSummary[];
  modifiedFiles?: readonly RightPanelModifiedFile[];
  pullRequests?: readonly RightPanelPullRequestSummary[];
  subagents?: readonly SwarmWorker[];
  backgroundTasks?: readonly RightPanelBackgroundTask[];
  onOpenCoreTab: (tab: PanelTab) => void;
  onOpenHubTab: (tab: Exclude<RightPanelHubTabId, "hub">) => void;
  onOpenSubagent?: (worker: SwarmWorker) => void;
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
  "flex h-7 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-foreground/85 transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";

function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-center gap-1.5 px-2.5 pb-0.5 text-2xs font-medium text-muted-foreground">
      <span>{label}</span>
      <span className="rounded bg-veil-raised px-1.5 py-px font-mono text-3xs tabular-nums text-faint">
        {count}
      </span>
    </div>
  );
}

export function RightPanelNewTabHub({
  isGit,
  changesCount,
  checksFailing,
  activeSwarmId,
  hasArtifacts,
  hasBrowser,
  hasPorts,
  portsCount,
  hasComputer,
  hasTerminals,
  showLegacyBottomDock = false,
  onToggleLegacyBottomDock,
  onRefresh,
  openFiles,
  modifiedFiles = [],
  pullRequests = [],
  subagents = [],
  backgroundTasks = [],
  onOpenCoreTab,
  onOpenHubTab,
  onOpenSubagent,
  onOpenUrl,
  onFocusFile,
  onOpenModifiedFile,
}: RightPanelNewTabHubProps) {
  const [query, setQuery] = useState("");
  const [showAllPrs, setShowAllPrs] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [showAllModified, setShowAllModified] = useState(false);

  const normalizedQuery = query.trim().toLowerCase();
  const launchUrl = useMemo(() => normalizeLaunchUrl(query), [query]);

  const primaryActions = useMemo<LauncherActionRow[]>(
    () => [
      {
        id: "review",
        testId: "hub-open-changes",
        label: "Review",
        keywords: "review changes diff git uncommitted",
        icon: FileDiff,
        disabled: !isGit,
        badge: isGit && changesCount != null && changesCount > 0 ? changesCount : null,
        onSelect: () => onOpenCoreTab("changes"),
      },
      {
        id: "open-file",
        testId: "hub-open-files",
        label: "Open File",
        keywords: "open file files tree explorer browse",
        icon: FileText,
        onSelect: () => onOpenCoreTab("files"),
      },
      {
        id: "terminal",
        testId: "hub-open-terminal",
        label: "Terminal",
        keywords: "terminal shell console command bash zsh",
        icon: SquareTerminal,
        onSelect: () => onOpenHubTab("terminal"),
      },
      {
        id: "browser",
        testId: "hub-open-browser",
        label: "Browser",
        keywords: "browser preview web url localhost",
        icon: Globe,
        disabled: !hasBrowser,
        onSelect: () => onOpenCoreTab("browser"),
      },
      {
        id: "side-question",
        testId: "hub-open-side-question",
        label: "Side Question",
        keywords: "side question scratchpad note ask",
        icon: MessageCircleQuestion,
        onSelect: () => onOpenHubTab("side-question"),
      },
      {
        id: "swarm",
        testId: "hub-open-swarm",
        label: "Swarm",
        keywords: "swarm hive workers agents board",
        icon: Network,
        dot: activeSwarmId ? "accent" : undefined,
        onSelect: () => onOpenCoreTab("swarm"),
      },
      {
        id: "plugins",
        testId: "hub-open-plugins",
        label: "Plugins",
        keywords: "plugins skills mcp customizations extensions",
        icon: Puzzle,
        trailingChevron: true,
        onSelect: () => onOpenHubTab("plugins"),
      },
    ],
    [isGit, changesCount, hasBrowser, activeSwarmId, onOpenCoreTab, onOpenHubTab],
  );

  const secondaryActions = useMemo<LauncherActionRow[]>(() => {
    const items: LauncherActionRow[] = [];
    if (isGit) {
      items.push({
        id: "branch",
        testId: "hub-open-branch",
        label: "Checks & Pull Request",
        keywords: "checks pull request pr branch ci",
        icon: GitPullRequest,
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
        label: "Forwarded Ports",
        keywords: "ports preview forward",
        icon: Plug,
        badge: portsCount > 0 ? portsCount : null,
        secondary: true,
        onSelect: () => onOpenCoreTab("ports"),
      });
    }
    if (hasComputer) {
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
  }, [isGit, checksFailing, hasArtifacts, hasPorts, portsCount, hasComputer, onOpenCoreTab]);

  const visibleActions = useMemo(() => {
    if (!normalizedQuery) return primaryActions;
    return [...primaryActions, ...secondaryActions].filter(
      (item) =>
        item.label.toLowerCase().includes(normalizedQuery) ||
        item.keywords.includes(normalizedQuery),
    );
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
    if (!normalizedQuery) return subagents;
    return subagents.filter(
      (worker) =>
        worker.name.toLowerCase().includes(normalizedQuery) ||
        (worker.role?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [normalizedQuery, subagents]);

  const filteredTasks = useMemo(() => {
    if (!normalizedQuery) return backgroundTasks;
    return backgroundTasks.filter((task) => task.label.toLowerCase().includes(normalizedQuery));
  }, [normalizedQuery, backgroundTasks]);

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
  const displayedTasks = showAllTasks || normalizedQuery ? filteredTasks : filteredTasks.slice(0, 4);
  const displayedModified =
    showAllModified || normalizedQuery ? filteredModifiedFiles : filteredModifiedFiles.slice(0, 5);

  const hasMatches =
    Boolean(launchUrl && hasBrowser) ||
    visibleActions.length > 0 ||
    filteredPrs.length > 0 ||
    filteredSubagents.length > 0 ||
    filteredTasks.length > 0 ||
    filteredModifiedFiles.length > 0 ||
    filteredOpenFiles.length > 0;

  return (
    <div
      data-testid="right-panel-new-tab-hub"
      className="flex h-full min-h-0 flex-col gap-3.5 overflow-y-auto bg-background px-3 py-3 scrollbar-thin"
    >
      {/* Top rounded search / URL pill + subtle overflow menu */}
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
        <div className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full border border-hairline-strong bg-well/70 px-3 transition-colors focus-within:border-accent/70 focus-within:ring-2 focus-within:ring-accent/20">
          <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search or enter a URL"
            aria-label="Search or enter a URL"
            data-testid="hub-search-input"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-placeholder outline-none"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="grid size-4 shrink-0 place-items-center rounded-full text-faint hover:bg-veil-strong hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
            </button>
          )}
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="hub-overflow-menu"
              aria-label="More side panel options"
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <EllipsisVertical className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-48">
            {onRefresh && (
              <DropdownMenuItem onSelect={onRefresh}>
                <RefreshCw className="size-3.5 text-muted-foreground" />
                Refresh panel
              </DropdownMenuItem>
            )}
            {secondaryActions.length > 0 && onRefresh && <DropdownMenuSeparator />}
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
                </DropdownMenuItem>
              );
            })}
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
      </form>

      {/* Quick URL open row when typing a URL */}
      {launchUrl && hasBrowser && (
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

      {/* Flat vertical borderless action list */}
      {visibleActions.length > 0 && (
        <nav aria-label="Side panel actions" className="flex flex-col gap-0.5">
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
                <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.dot === "accent" && (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent" />
                )}
                {item.dot === "destructive" && (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />
                )}
                {item.badge != null && (
                  <span className="font-mono text-3xs tabular-nums text-faint">{item.badge}</span>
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
        <section className="flex flex-col gap-0.5" data-testid="hub-section-prs">
          <SectionHeader label="Pull Requests" count={filteredPrs.length} />
          {displayedPrs.map((pr) => (
            <button
              key={`pr-${pr.number}`}
              type="button"
              onClick={() => onOpenCoreTab("branch")}
              title={pr.title ?? `#${pr.number}`}
              className={ITEM_ROW_CLASS}
            >
              <GitPullRequest aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-mono text-2xs text-foreground">#{pr.number}</span>
              {pr.title && <span className="min-w-0 flex-1 truncate text-muted-foreground">{pr.title}</span>}
            </button>
          ))}
          {!normalizedQuery && filteredPrs.length > 4 && (
            <button
              type="button"
              onClick={() => setShowAllPrs((prev) => !prev)}
              className="self-start px-2.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {showAllPrs ? "Show less" : "See all"}
            </button>
          )}
        </section>
      )}

      {/* Subagents */}
      {filteredSubagents.length > 0 && (
        <section className="flex flex-col gap-0.5" data-testid="hub-section-subagents">
          <SectionHeader label="Subagents" count={filteredSubagents.length} />
          {filteredSubagents.map((worker) => (
            <button
              key={`subagent-${worker.name}`}
              type="button"
              onClick={() => (onOpenSubagent ? onOpenSubagent(worker) : onOpenCoreTab("swarm"))}
              className={ITEM_ROW_CLASS}
            >
              {worker.state === "working" ? (
                <CircleDot aria-hidden className="size-3.5 shrink-0 text-accent" />
              ) : worker.state === "blocked" ? (
                <AlertCircle aria-hidden className="size-3.5 shrink-0 text-destructive" />
              ) : worker.state === "done" ? (
                <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <Circle aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate">{worker.name}</span>
            </button>
          ))}
        </section>
      )}

      {/* Background Tasks */}
      {filteredTasks.length > 0 && (
        <section className="flex flex-col gap-0.5" data-testid="hub-section-tasks">
          <SectionHeader label="Background Tasks" count={filteredTasks.length} />
          {displayedTasks.map((task) => (
            <button
              key={task.id}
              type="button"
              onClick={() => onOpenHubTab("terminal")}
              title={task.label}
              className={ITEM_ROW_CLASS}
            >
              {task.status === "running" ? (
                <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
              ) : task.status === "error" ? (
                <AlertCircle aria-hidden className="size-3.5 shrink-0 text-destructive" />
              ) : (
                <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate font-mono text-2xs">{task.label}</span>
            </button>
          ))}
          {!normalizedQuery && filteredTasks.length > 4 && (
            <button
              type="button"
              onClick={() => setShowAllTasks((prev) => !prev)}
              className="self-start px-2.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {showAllTasks ? "Show less" : "See all"}
            </button>
          )}
        </section>
      )}

      {/* Modified Files */}
      {filteredModifiedFiles.length > 0 && (
        <section className="flex flex-col gap-0.5" data-testid="hub-section-modified-files">
          <SectionHeader
            label="Modified Files"
            count={normalizedQuery ? filteredModifiedFiles.length : (changesCount ?? filteredModifiedFiles.length)}
          />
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
                <span className="truncate font-medium text-foreground">{name}</span>
                {dir && <span className="truncate text-2xs text-faint">{dir}</span>}
              </button>
            );
          })}
          {!normalizedQuery && filteredModifiedFiles.length > 5 && (
            <button
              type="button"
              onClick={() => setShowAllModified((prev) => !prev)}
              className="self-start px-2.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {showAllModified ? "Show less" : "See all"}
            </button>
          )}
        </section>
      )}

      {/* Open Code Files Quick Access */}
      {filteredOpenFiles.length > 0 && (
        <section className="flex flex-col gap-0.5" data-testid="hub-open-files-section">
          <SectionHeader label="Open Files" count={filteredOpenFiles.length} />
          {filteredOpenFiles.map((file) => (
            <button
              key={file.id}
              type="button"
              onClick={() => onFocusFile?.(file.id)}
              title={file.rel}
              className={ITEM_ROW_CLASS}
            >
              <FileCode2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-medium text-foreground">{file.name}</span>
              <span className="ml-auto truncate font-mono text-2xs text-faint">{file.rel}</span>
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

/** First-class right-panel Terminal tab with embedded shell view, + New, Split, and Close controls. */
export function RightPanelTerminalTab({
  cwd,
  sessionId,
  canOpenLocalShell,
  active = true,
  onOpenFiles,
}: {
  cwd: string;
  sessionId?: string;
  canOpenLocalShell: boolean;
  active?: boolean;
  onExpandDock?: () => void;
  onOpenFiles: () => void;
}) {
  const terminals = useTerminals();
  const [busy, setBusy] = useState(false);
  const [activePaneId, setActivePaneId] = useState<string | null>(null);
  const [split, setSplit] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const sessionShells = useMemo(
    () => (sessionId ? dockPanes(sessionId, terminals.panes) : []),
    [terminals.panes, sessionId],
  );
  const currentPane =
    (activePaneId ? sessionShells.find((pane) => pane.id === activePaneId) : undefined) ??
    sessionShells.at(-1) ??
    null;
  const secondaryPane =
    split && sessionShells.length > 1 && currentPane
      ? (sessionShells.find((pane) => pane.id !== currentPane.id) ?? null)
      : null;

  const handleLaunchShell = (enableSplit = false) => {
    if (!sessionId || !canOpenLocalShell) {
      setNotice("Local shell terminals are available for interactive workspace sessions.");
      return;
    }
    setBusy(true);
    setNotice(null);
    void import("@/lib/terminal")
      .then((m) => m.openDockTerminal?.(sessionId, cwd))
      .then((pane) => {
        if (pane?.id) setActivePaneId(pane.id);
        if (enableSplit && sessionShells.length >= 1) setSplit(true);
      })
      .catch(() => setNotice("Could not start a shell terminal in this workspace."))
      .finally(() => setBusy(false));
  };

  const handleToggleSplit = () => {
    if (sessionShells.length >= 2) {
      setSplit((prev) => !prev);
      return;
    }
    handleLaunchShell(true);
  };

  const handleCloseShell = (paneId: string) => {
    void closeTerminal(paneId);
    if (activePaneId === paneId) setActivePaneId(null);
    if (sessionShells.length <= 2) setSplit(false);
  };

  if (currentPane) {
    return (
      <div
        data-testid="panel-hub-terminal"
        className="flex h-full min-h-0 flex-col bg-card"
      >
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-hairline bg-card px-2">
          <div className="scrollbar-none flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto px-0.5">
            {sessionShells.map((pane, idx) => {
              const selected = pane.id === currentPane.id;
              const isSecondary = pane.id === secondaryPane?.id;
              const label = pane.title || `Terminal ${idx + 1}`;
              return (
                <span
                  key={pane.id}
                  className={cn(
                    "group/shell inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md pl-2 pr-1 text-2xs font-medium transition-colors",
                    selected
                      ? "bg-veil-strong text-foreground"
                      : isSecondary
                        ? "bg-veil-raised text-foreground"
                        : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setActivePaneId(pane.id)}
                    className="rounded px-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {label}
                  </button>
                  <button
                    type="button"
                    aria-label={`Close ${label}`}
                    data-testid={`hub-terminal-close-${pane.id}`}
                    onClick={() => handleCloseShell(pane.id)}
                    className={cn(
                      "grid size-4 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                      selected
                        ? "opacity-75 hover:opacity-100"
                        : "opacity-0 group-hover/shell:opacity-100 group-focus-within/shell:opacity-100",
                    )}
                  >
                    <X aria-hidden className="size-2.5" />
                  </button>
                </span>
              );
            })}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="New shell terminal"
              title="New shell terminal"
              data-testid="hub-terminal-new"
              disabled={busy || !canOpenLocalShell}
              onClick={() => handleLaunchShell(false)}
              className="text-muted-foreground hover:text-foreground"
            >
              <Plus />
            </Button>
            <Button
              type="button"
              variant={secondaryPane ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={secondaryPane ? "Unsplit terminal" : "Split terminal"}
              aria-pressed={Boolean(secondaryPane)}
              title={secondaryPane ? "Unsplit terminal" : "Split terminal"}
              data-testid="hub-terminal-split"
              disabled={busy || !canOpenLocalShell}
              onClick={handleToggleSplit}
              className="text-muted-foreground hover:text-foreground"
            >
              <Columns2 />
            </Button>
          </div>
        </div>
        <div className="relative min-h-0 flex-1 bg-card">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Loading terminal…
              </div>
            }
          >
            {secondaryPane ? (
              <div className="grid h-full min-h-0 grid-cols-1 divide-y divide-hairline @[520px]:grid-cols-2 @[520px]:divide-x @[520px]:divide-y-0">
                <div className="min-h-0 min-w-0">
                  <LazyTerminalView id={currentPane.id} visible={active} focused={active} shell />
                </div>
                <div className="min-h-0 min-w-0">
                  <LazyTerminalView id={secondaryPane.id} visible={active} focused={false} shell />
                </div>
              </div>
            ) : (
              <LazyTerminalView id={currentPane.id} visible={active} focused={active} shell />
            )}
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="panel-hub-terminal"
      className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-y-auto bg-background p-6 text-center scrollbar-thin"
    >
      <span className="flex size-10 items-center justify-center rounded-xl border border-hairline bg-card text-foreground shadow-surface">
        <SquareTerminal aria-hidden className="size-5" />
      </span>
      <div className="max-w-xs space-y-1">
        <h3 className="text-sm font-semibold text-foreground">Workspace Terminal</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Open a shell in{" "}
          <code className="rounded border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-foreground">
            {cwd}
          </code>{" "}
          right inside this tab.
        </p>
      </div>
      {notice && <p className="text-2xs text-muted-foreground">{notice}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          size="xs"
          variant="accent"
          disabled={busy}
          data-testid="hub-terminal-launch"
          onClick={() => handleLaunchShell(false)}
        >
          <SquareTerminal aria-hidden />
          {busy ? "Opening shell…" : "Open shell terminal"}
        </Button>
        <Button size="xs" variant="outline" onClick={onOpenFiles}>
          <FolderTree aria-hidden />
          Browse files
        </Button>
      </div>
    </div>
  );
}

interface ScratchNote {
  id: string;
  text: string;
  createdAt: string;
}

/** Right-panel ephemeral Side Question scratchpad tab. */
export function RightPanelSideQuestionTab({
  cwd,
  mentionTabId,
}: {
  cwd: string;
  mentionTabId?: string | null;
}) {
  const [draft, setDraft] = useState("");
  const [notes, setNotes] = useState<ScratchNote[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    setNotes((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${prev.length}`,
        text: trimmed,
        createdAt: new Date().toISOString().slice(11, 16),
      },
    ]);
    setDraft("");
  };

  const handleCopy = (note: ScratchNote) => {
    void copyText(note.text)
      .then(() => {
        setCopiedId(note.id);
        window.setTimeout(() => setCopiedId((cur) => (cur === note.id ? null : cur)), 1500);
      })
      .catch(() => {});
  };

  return (
    <div
      data-testid="panel-hub-side-question"
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="border-b border-hairline bg-card/70 px-4 py-3">
        <div className="flex items-center gap-2">
          <MessageCircleQuestion aria-hidden className="size-4 text-accent" />
          <h3 className="text-xs font-semibold text-foreground">Side Question</h3>
          {mentionTabId && (
            <span className="ml-auto rounded-full border border-hairline bg-well px-2 py-0.5 text-2xs text-muted-foreground">
              Context linked
            </span>
          )}
        </div>
        <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
          Capture quick questions or follow-ups for{" "}
          <span className="font-mono text-foreground">{cwd.split(/[\\/]/).filter(Boolean).pop() || cwd}</span> without
          interrupting your active turn.
        </p>
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-4 scrollbar-thin">
        {notes.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-hairline bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
            <MessageCircleQuestion aria-hidden className="size-4 text-faint" />
            <p>Ask a side question or park a follow-up note here.</p>
          </div>
        ) : (
          notes.map((note) => (
            <article
              key={note.id}
              data-testid={`side-question-note-${note.id}`}
              className="rounded-xl border border-hairline bg-card p-3 text-xs shadow-surface"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-faint">
                <span className="font-mono tabular-nums">{note.createdAt}</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Copy side question"
                    onClick={() => handleCopy(note)}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
                  >
                    {copiedId === note.id ? (
                      <Check aria-hidden className="size-3 text-add" />
                    ) : (
                      <Copy aria-hidden className="size-3" />
                    )}
                    {copiedId === note.id ? "Copied" : "Copy"}
                  </button>
                  <button
                    type="button"
                    aria-label="Delete side question"
                    onClick={() => setNotes((prev) => prev.filter((item) => item.id !== note.id))}
                    className="grid size-5 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 aria-hidden className="size-3" />
                  </button>
                </div>
              </div>
              <p className="whitespace-pre-wrap leading-relaxed text-foreground">{note.text}</p>
            </article>
          ))
        )}
      </div>

      <form onSubmit={handleSubmit} className="border-t border-hairline bg-card/80 p-3">
        <div className="flex items-end gap-2 rounded-2xl border border-hairline bg-background p-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
          <textarea
            rows={2}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && draft.trim()) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="Write a side question…"
            aria-label="Side question input"
            data-testid="side-question-input"
            className="min-h-10 flex-1 resize-none bg-transparent px-1 text-xs leading-relaxed text-foreground placeholder:text-faint outline-none"
          />
          <Button
            type="submit"
            size="xs"
            variant="accent"
            disabled={!draft.trim()}
            data-testid="side-question-submit"
          >
            <Send aria-hidden />
            Add
          </Button>
        </div>
      </form>
    </div>
  );
}

/** Right-panel Plugins & Customizations quick-access view. */
export function RightPanelPluginsTab() {
  const openCustomizations = () => {
    void import("@/lib/sessions").then((m) => m.openSkills?.()).catch(() => {});
  };

  return (
    <div
      data-testid="panel-hub-plugins"
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto bg-background p-4 scrollbar-thin"
    >
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-foreground">Plugins &amp; Customizations</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Manage installed skills, plugins, and MCP tool servers for this workspace.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-2">
        <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-3.5 shadow-surface">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-lg border border-hairline bg-well text-accent">
              <Puzzle aria-hidden className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-foreground">Skills &amp; Plugins</div>
              <div className="text-2xs text-muted-foreground">
                Browse installed skills, repo plugins, and Git catalog entries.
              </div>
            </div>
          </div>
          <Button
            size="xs"
            variant="accent"
            data-testid="hub-plugins-open-customizations"
            onClick={openCustomizations}
            className="self-start"
          >
            <Puzzle aria-hidden />
            Open Customizations
          </Button>
        </div>

        <div className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-card p-3.5 shadow-surface">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-lg border border-hairline bg-well text-muted-foreground">
              <Plug aria-hidden className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-foreground">MCP Servers</div>
              <div className="text-2xs text-muted-foreground">
                Configure Model Context Protocol tools inside Customizations or Settings.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
