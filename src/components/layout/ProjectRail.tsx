import { PrivacyImage } from "@/components/ui/privacy-image";
import { SessionRowData } from "./SessionRowExtras";
import { createContext, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { CalendarClock, CircleDot, Cloud, Folder, Home, Layers, LayoutList, Network, Plus, Puzzle, Search } from "@/icons";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { RepositoryIcon } from "@/components/ui/IconPicker";
import { cn } from "@/lib/cn";
import { usePrefs } from "@/lib/prefs";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { githubAvatarUrl, useGithubIdentity } from "@/lib/githubIdentity";
import { ariaKeyShortcut, useKeymap, type ShortcutId, joinKeycaps } from "@/lib/shortcuts";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { Kbd, WithTooltip } from "@/components/ui/tooltip";
import { openCloudVms, openNewTeam, openPortfolio, updateProject, useSessionStore } from "@/lib/sessions";
import { usePortfolioNavIndicator } from "@/components/portfolio/portfolioData";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { bucketSessions, COLUMNS, type ColumnId } from "@/lib/dashboard";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { useCloudDashboard } from "@/lib/cloudDashboard";
import { useMachineDashboard } from "@/lib/machineDashboard";
import { isArchived as isCloudArchived, machineRunning as isCloudMachineRunning } from "@/lib/cloudLifecycle";
import type { Project } from "@/types/session";
import { PixelMascot, colorCss } from "./PixelMascot";
import { ProjectIconPicker } from "@/components/settings/ProjectIconPicker";
import { useAutomationStore } from "@/lib/automations";
import { shownOnAutomations } from "@/lib/botDuties";
import { useBotStore } from "@/lib/bots";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { useOrganizationVisibility } from "@/lib/organizationVisibility";
import { useSessionPipelines, withPipelines } from "@/lib/issuePipeline";
import { visibleDashboardSessions } from "@/lib/organizationSessions";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { SessionSidebar } from "./SessionSidebar";
import { ChatListSidebar } from "./ChatListSidebar";

/**
 * Visibility switches for sidebar navigation entries, row density, and chrome.
 *
 * Features hidden from the default streamlined sidebar (Issues,
 * top-level worker sessions, project-header overview navigation, row spinners/pills,
 * draft preview lines, legacy row extras, nav keycaps, pinned header card, and the
 * extra account footer bar) stay intact in code and can be re-enabled through this
 * config or persisted overrides at any time. Bots is enabled by default whenever
 * `experimentalSwitches?.bots === true`.
 */
export interface SidebarVisibilityConfig {
  showOverview: boolean;
  showPortfolio: boolean;
  showIssues: boolean;
  showCloudVms: boolean;
  showBots: boolean;
  showCustomizations: boolean;
  showWorkerSessions: boolean;
  projectHeaderOpensOverview: boolean;
  showStatusMarks: boolean;
  showStatusPills: boolean;
  showDraftPreview: boolean;
  showRowExtras: boolean;
  showNavKeycaps: boolean;
  showPinnedHeader: boolean;
  showAccountFooter: boolean;
}

export const DEFAULT_SIDEBAR_VISIBILITY: Readonly<SidebarVisibilityConfig> = {
  showOverview: true,
  showPortfolio: true,
  showIssues: true,
  showCloudVms: true,
  showBots: true,
  showCustomizations: true,
  showWorkerSessions: false,
  projectHeaderOpensOverview: false,
  showStatusMarks: false,
  showStatusPills: false,
  showDraftPreview: false,
  showRowExtras: false,
  showNavKeycaps: false,
  showPinnedHeader: false,
  showAccountFooter: false,
};

const LEGACY_DESTINATION_VISIBILITY: Readonly<SidebarVisibilityConfig> = {
  showOverview: true,
  showPortfolio: true,
  showIssues: true,
  showCloudVms: true,
  showBots: true,
  showCustomizations: false,
  showWorkerSessions: true,
  projectHeaderOpensOverview: true,
  showStatusMarks: true,
  showStatusPills: true,
  showDraftPreview: true,
  showRowExtras: true,
  showNavKeycaps: true,
  showPinnedHeader: true,
  showAccountFooter: true,
};

const SIDEBAR_VISIBILITY_STORAGE_KEY = "terminalx.sidebar.visibility";
let storedSidebarVisibility: Partial<SidebarVisibilityConfig> = readStoredSidebarVisibility();
const sidebarVisibilityListeners = new Set<() => void>();

function readStoredSidebarVisibility(): Partial<SidebarVisibilityConfig> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(SIDEBAR_VISIBILITY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Partial<SidebarVisibilityConfig>) : {};
  } catch {
    return {};
  }
}

export function getSidebarVisibilityOverrides(): Partial<SidebarVisibilityConfig> {
  return storedSidebarVisibility;
}

export function setSidebarVisibilityOverrides(patch: Partial<SidebarVisibilityConfig> | null): void {
  storedSidebarVisibility = patch ? { ...storedSidebarVisibility, ...patch } : {};
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      if (Object.keys(storedSidebarVisibility).length === 0) {
        window.localStorage.removeItem(SIDEBAR_VISIBILITY_STORAGE_KEY);
      } else {
        window.localStorage.setItem(SIDEBAR_VISIBILITY_STORAGE_KEY, JSON.stringify(storedSidebarVisibility));
      }
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
  for (const listener of sidebarVisibilityListeners) listener();
}

function subscribeSidebarVisibility(listener: () => void): () => void {
  sidebarVisibilityListeners.add(listener);
  return () => sidebarVisibilityListeners.delete(listener);
}

export function resolveSidebarVisibility(overrides?: Partial<SidebarVisibilityConfig>): SidebarVisibilityConfig {
  const base = Object.keys(storedSidebarVisibility).length
    ? { ...DEFAULT_SIDEBAR_VISIBILITY, ...storedSidebarVisibility }
    : DEFAULT_SIDEBAR_VISIBILITY;
  return overrides ? { ...base, ...overrides } : { ...base };
}

export function useResolvedSidebarVisibility(overrides?: Partial<SidebarVisibilityConfig>): SidebarVisibilityConfig {
  const stored = useSyncExternalStore(
    subscribeSidebarVisibility,
    getSidebarVisibilityOverrides,
    getSidebarVisibilityOverrides,
  );
  return useMemo(
    () => ({ ...DEFAULT_SIDEBAR_VISIBILITY, ...stored, ...overrides }),
    [stored, overrides],
  );
}

export const SidebarVisibilityContext = createContext<Readonly<SidebarVisibilityConfig>>(DEFAULT_SIDEBAR_VISIBILITY);

export function useSidebarVisibility(): Readonly<SidebarVisibilityConfig> {
  return useContext(SidebarVisibilityContext);
}

export interface RailProps {
  /** Hide the sidebar; its button leads the titlebar, so the window's own controls, then it, then the sidebar's. */
  onHide: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenAccount: () => void;
  onOpenHome: () => void;
  onNewSession: () => void;
  onOpenIssues: () => void;
  onOpenAgents: () => void;
  onOpenPortfolio?: () => void;
  onOpenAutomations: () => void;
  onOpenSkills: () => void;
  onSearch: () => void;
  /** Optional visibility overrides for gated/hidden sidebar surfaces. */
  visibility?: Partial<SidebarVisibilityConfig>;
}

/**
 * The sidebar in the shape the reader chose: grouped by project, or (by status, or sections and one list) with the
 * same compact rows (02.13).
 */
export function ProjectRail(props: RailProps) {
  const { sidebarLayout } = usePrefs();
  return <SessionRowData>{sidebarLayout !== "simple" ? <ChatListSidebar {...props} /> : <SessionSidebar {...props} />}</SessionRowData>;
}

/** Live running/failure status for Automations, shared with the compact sidebar footer icon strip. */
export function useAutomationNavStatus(): { running: boolean; failures: number; label: string | undefined; dot: Dot } {
  const automationStore = useAutomationStore();
  const botStore = useBotStore();
  const owned = automationStore.automations.filter((automation) => shownOnAutomations(automation, botStore));
  const running = owned.some((automation) => automation.lastOutcome === "pending" || automation.lastOutcome === "running");
  const failures = owned.filter((automation) => automation.lastOutcome === "failed").length;
  const dot: Dot = failures > 0 ? { tone: "warning", label: `${failures} failed` } : running ? { tone: "info", label: "Running" } : null;
  return { running, failures, label: dot?.label, dot };
}

/**
 * Top destinations in the left sidebar: New session (primary bordered pill), Overview,
 * Bots (when experimental Bots is enabled), Automations, and Customizations by default. Home & Search live
 * in the compact 38px SidebarTitlebar. Issues stays wired and hidden behind
 * `SidebarVisibilityConfig` so every underlying feature remains intact and restorable.
 */
export function AppDestinations({
  onOpenHome,
  onNewSession,
  onSearch,
  onOpenIssues,
  onOpenAgents,
  onOpenPortfolio,
  onOpenAutomations,
  onOpenSkills,
  visibility: visibilityOverrides,
}: Pick<RailProps, "onOpenHome" | "onNewSession" | "onSearch" | "onOpenIssues" | "onOpenAgents" | "onOpenPortfolio" | "onOpenAutomations"> & {
  onOpenSkills?: () => void;
  visibility?: Partial<SidebarVisibilityConfig>;
}) {
  const legacyCall = !visibilityOverrides && onOpenSkills === undefined;
  const resolved = useResolvedSidebarVisibility(visibilityOverrides);
  const visibility: SidebarVisibilityConfig = legacyCall
    ? LEGACY_DESTINATION_VISIBILITY
    : resolved;
  const store = useSessionStore();
  // The overview's totals count cloud sessions (PRO-23 CS-19) and those on paired machines too, like the overview itself.
  const cloudCatalog = useCloudCatalog();
  const cloudSessions = useCloudDashboard();
  const machineSessions = useMachineDashboard();
  const cloud = useOrganizationVisibility();
  const runningCloudVms = useMemo(() => {
    const visibleIds = cloud.visibleIds ? [...cloud.visibleIds] : [];
    const orgEntries = visibleIds.length
      ? visibleIds.map((id) => cloudCatalog.orgs[id]).filter(Boolean)
      : Object.values(cloudCatalog.orgs);
    let count = 0;
    for (const org of orgEntries) {
      if (!org) continue;
      for (const item of org.workspaces) {
        if (!isCloudArchived(item.workspace) && isCloudMachineRunning(item)) count++;
      }
    }
    return count;
  }, [cloudCatalog.orgs, cloud.visibleIds]);
  const localFacts = useSessionRowFacts(store.sessions);
  const pipelines = useSessionPipelines();
  const dashboardBuckets = useMemo(() => bucketSessions([
    ...withPipelines(store.sessions.map((session) => ({ ...session, rowStatus: localFacts[session.id] ?? session.rowStatus })), pipelines),
    ...visibleDashboardSessions(withPipelines(cloudSessions, pipelines), cloud.visibleIds),
    ...withPipelines(machineSessions, pipelines),
  ]), [store.sessions, localFacts, cloudSessions, cloud.visibleIds, machineSessions, pipelines]);
  const automationStatus = useAutomationNavStatus();
  const portfolioOn = useExperimentalSettings()?.portfolio === true;
  const portfolioIndicator = usePortfolioNavIndicator(portfolioOn);
  const handleOpenPortfolio = onOpenPortfolio ?? (() => openPortfolio());
  // A destination looks active only while it is what the main slot shows: no session and no cloud workspace selected.
  const onNavView = !store.selectedSessionId && !store.selectedCloudWorkspace;
  const active = onNavView ? store.view : null;
  const newSession = { id: "new", label: "New session", shortcut: "app.newSession", kbd: true, primary: true, icon: <Plus />, onOpen: onNewSession } satisfies Destination;
  // Beside New session, quieter. `openNewTeam` is read when it is pressed.
  const newTeam = { id: "new-team", label: "New team", beside: true, icon: <Network />, onOpen: () => openNewTeam() } satisfies Destination;
  const home = { id: "home", label: "Home", shortcut: "app.home", kbd: true, icon: <Home />, onOpen: onOpenHome } satisfies Destination;
  const overview = { id: "agents", label: "Overview", shortcut: "app.agentDashboard", kbd: true, icon: <LayoutList />, onOpen: onOpenAgents, ...dashboardStatus(dashboardBuckets) } satisfies Destination;
  const portfolio: Destination = {
    id: "portfolio",
    label: "Portfolio",
    icon: <Layers />,
    onOpen: handleOpenPortfolio,
    status: portfolioIndicator.statusLabel ?? undefined,
    badge: portfolioIndicator.pillText ?? undefined,
    badgeTone: portfolioIndicator.tone ?? undefined,
  };
  const search = { id: "search", label: "Search", shortcut: "app.commandPalette", kbd: true, icon: <Search />, onOpen: onSearch } satisfies Destination;
  const issues = { id: "issues", label: "Issues", shortcut: "app.issues", icon: <CircleDot />, onOpen: onOpenIssues } satisfies Destination;
  const automations: Destination = {
    id: "automations",
    label: "Automations",
    shortcut: "app.automations",
    icon: <CalendarClock />,
    onOpen: onOpenAutomations,
    dot: automationStatus.dot,
    count: automationStatus.failures || undefined,
  };
  const customizations = onOpenSkills
    ? ({ id: "skills", label: "Plugins", shortcut: "app.skills", icon: <Puzzle />, onOpen: onOpenSkills } satisfies Destination)
    : null;
  const cloudVms: Destination = {
    id: "cloud",
    label: "Cloud VMs",
    icon: <Cloud />,
    onOpen: openCloudVms,
    count: runningCloudVms > 0 ? runningCloudVms : undefined,
    dot: runningCloudVms > 0 ? { tone: "add", label: runningCloudVms === 1 ? "1 running" : `${runningCloudVms} running` } : null,
  };
  const destinations: Destination[] = legacyCall
    ? [
        newSession,
        home,
        ...(visibility.showOverview ? [overview] : []),
        ...(portfolioOn && visibility.showPortfolio ? [portfolio] : []),
        search,
        ...(visibility.showCloudVms ? [cloudVms] : []),
        automations,
        ...(visibility.showCustomizations && customizations ? [customizations] : []),
        ...(visibility.showIssues ? [issues] : []),
      ]
    : [
        newSession,
        newTeam,
        ...(visibility.showOverview ? [overview] : []),
        ...(portfolioOn && visibility.showPortfolio ? [portfolio] : []),
        ...(visibility.showCloudVms ? [cloudVms] : []),
        automations,
        ...(visibility.showCustomizations && customizations ? [customizations] : []),
        ...(visibility.showIssues ? [issues] : []),
      ];
  return <DestinationList active={active} destinations={destinations} showKeycaps={visibility.showNavKeycaps} />;
}

/**
 * `status` is read out with the label; `dot` marks it when something there wants a look; `count` is shown beside it
 * in a list; `badge` renders a compact text pill (e.g. quota pace multiplier); `kbd` shows its shortcut's keys at the row's end when `showKeycaps` is enabled.
 */
type Destination = {
  id: string;
  label: string;
  shortcut?: ShortcutId;
  kbd?: boolean;
  primary?: boolean;
  /** Shares the row of the destination before it, at its right. */
  beside?: boolean;
  icon: ReactNode;
  onOpen: () => void;
  status?: string;
  dot?: Dot;
  count?: number;
  badge?: string;
  badgeTone?: "error" | "add" | "warning" | "info";
};

/** The destinations as named rows: New session in the control material, then flat rows. */
function DestinationList({ active, destinations, showKeycaps = false }: { active: string | null; destinations: Destination[]; showKeycaps?: boolean }) {
  const keycaps = useShortcutKeycaps();
  const keymap = useKeymap();
  const onToolbarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // Right and Left go between the two buttons of the first row; Down and Up go through all of them.
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (step === undefined && event.key !== "Home" && event.key !== "End") return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    if (!buttons.length) return;
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const pair = buttons[index].closest("[data-destination-pair]");
    if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && (!pair || !pair.contains(buttons[index + step!] ?? null))) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + step! + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  return (
    <div
      className="flex flex-col gap-0.5"
      role="toolbar"
      aria-orientation="vertical"
      aria-label="Destinations"
      data-testid="destination-list"
      onKeyDown={onToolbarKeyDown}
    >
      {destinations.map((destination, index) => {
        if (destination.beside) return null;
        const beside = destinations[index + 1]?.beside ? destinations[index + 1] : null;
        const status = destination.status ?? destination.dot?.label;
        const pressed = active === destination.id;
        const keys = showKeycaps && destination.kbd && destination.shortcut ? keycaps(destination.shortcut) : [];
        const button = (
          <Button
            key={destination.id}
            variant="ghost"
            className={cn(
              beside ? "flex-1" : "w-full",
              "min-w-0 justify-start gap-2.5 rounded-lg px-2.5 text-sm font-normal transition-colors focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4",
              destination.primary
                ? cn(
                    "tx-control h-8.5 justify-start rounded-[10px] font-medium text-foreground",
                    destinations.length > 1 && !beside && "mb-1.5",
                    pressed && "bg-selected text-foreground shadow-hairline",
                  )
                : cn(
                    "h-8 rounded-[9px] border-transparent",
                    pressed
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  ),
            )}
            aria-label={status ? `${destination.label}, ${status}` : destination.label}
            aria-keyshortcuts={destination.shortcut ? keymap[destination.shortcut].map((binding) => ariaKeyShortcut(binding)).filter(Boolean).join(" ") || undefined : undefined}
            aria-pressed={pressed}
            title={status}
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              destination.onOpen();
            }}
          >
            {destination.icon}
            <span data-destination-label className="min-w-0 flex-1 truncate text-left">
              {destination.label}
            </span>
            {(destination.badge || destination.count || destination.dot || keys.length > 0) && (
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {destination.badge ? (
                  <span
                    aria-hidden
                    data-testid={destination.id === "portfolio" ? "portfolio-nav-pill" : undefined}
                    className={cn(
                      "min-w-4 px-1 text-end text-xs tabular-nums",
                      destination.badgeTone === "error"
                        ? "text-destructive"
                        : destination.badgeTone === "warning"
                          ? "text-warning"
                          : destination.badgeTone === "add" ? "text-add" : "text-info",
                    )}
                  >
                    {destination.badge}
                  </span>
                ) : destination.count ? (
                  <span
                    aria-hidden
                    data-testid={destination.id === "cloud" ? "cloud-vms-running-count" : undefined}
                    className={cn(
                      "min-w-4 px-1 text-end text-xs tabular-nums",
                      destination.dot?.tone === "warning" ? "text-warning" : destination.dot?.tone === "add" ? "text-muted-foreground" : "text-info",
                    )}
                  >
                    {destination.count}
                  </span>
                ) : destination.dot ? (
                  destination.dot.tone === "warning" || destination.dot.tone === "add" ? (
                    <span aria-hidden className={cn("size-1.5 rounded-full", destination.dot.tone === "warning" ? "bg-warning" : "bg-add")} />
                  ) : (
                    <StatusPinwheel decorative state="working" className="size-3" />
                  )
                ) : null}
                {keys.length > 0 && <Kbd className="text-faint">{joinKeycaps(keys)}</Kbd>}
              </span>
            )}
          </Button>
        );
        if (!beside) return button;
        return (
          <div key={destination.id} data-destination-pair className="@container/destination-pair mb-1.5 flex min-w-0 gap-1.5">
            {button}
            <WithTooltip label={beside.label}>
              <Button
                variant="ghost"
                className="h-8.5 shrink-0 gap-2 rounded-[10px] px-2.5 text-sm font-normal text-muted-foreground shadow-hairline transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4"
                aria-label={beside.label}
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur();
                  beside.onOpen();
                }}
              >
                {beside.icon}
                {/* A narrow sidebar keeps only the icon, so that "New session" stays whole. */}
                <span data-destination-label className="hidden whitespace-nowrap @[15rem]/destination-pair:inline">{beside.label}</span>
              </Button>
            </WithTooltip>
          </div>
        );
      })}
    </div>
  );
}

type Dot = { tone: "warning" | "info" | "add"; label: string } | null;

/** The dashboard's totals, read out in full, and one dot: needs you before working. */
function dashboardStatus(buckets: Record<ColumnId, readonly unknown[]>): { status: string; dot: Dot } {
  const status = COLUMNS.map(({ id, label }) => `${buckets[id].length} ${label.toLowerCase()}`).join(", ");
  const dot: Dot = buckets.needs.length ? { tone: "warning", label: status } : buckets.working.length ? { tone: "info", label: status } : null;
  return { status, dot };
}


export function ProjectGlyph({ project, size = 16 }: { project: Project; size?: number }) {
  // A repository with no look of its own wears its GitHub picture: the one of
  // the organisation or user that owns it, as GitHub shows it. A plain folder has none.
  const identity = useGithubIdentity(project.logo || project.icon || project.mascot || project.kind === "folder" ? null : project.path);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  if (project.logo) {
    return <PrivacyImage src={convertFileSrc(project.logo)} alt="" width={size} height={size} className="shrink-0 rounded-sm object-cover" style={{ width: size, height: size }} />;
  }
  if (project.icon?.kind === "icon") {
    return (
      <RepositoryIcon
        value={project.icon.id}
        className="shrink-0"
        style={{ width: size, height: size, color: colorCss(project.color) }}
      />
    );
  }
  if (project.icon?.kind === "emoji") {
    return (
      <span
        aria-hidden
        data-testid="project-emoji"
        className="inline-flex shrink-0 select-none items-center justify-center leading-none"
        style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.85)) }}
      >
        {project.icon.value}
      </span>
    );
  }
  if (project.icon?.kind === "github" && unavailable !== project.icon.owner) {
    const owner = project.icon.owner;
    return (
      <PrivacyImage
        src={githubAvatarUrl(owner, size * 2)}
        alt=""
        title={`GitHub avatar for ${owner}`}
        width={size}
        height={size}
        loading="lazy"
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
        onError={() => setUnavailable(owner)}
        data-testid="project-avatar"
      />
    );
  }
  if (project.mascot) return <PixelMascot id={project.mascot} color={project.color} size={size} />;
  const owner = identity?.repo?.split("/")[0];
  if (owner && unavailable !== owner) {
    return (
      <PrivacyImage
        src={githubAvatarUrl(owner, size * 2)}
        alt=""
        title={`On GitHub as ${identity?.repo}`}
        width={size}
        height={size}
        loading="lazy"
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size }}
        onError={() => setUnavailable(owner)}
        data-testid="project-avatar"
      />
    );
  }
  return <Folder className="shrink-0" style={{ width: size, height: size, color: colorCss(project.color) }} />;
}

/**
 * How a project looks and is called: its name, icon picker (icons, emoji,
 * detected favicons/GitHub avatar, upload), colour and mascot. Drawn inside
 * a project's menu; the name is kept on Enter or when the field is left.
 */
export function ProjectAppearance({ project }: { project: Project }) {
  const [name, setName] = useState(project.name);

  const commitName = () => {
    const n = name.trim();
    if (n && n !== project.name) void updateProject(project.path, { name: n });
  };

  return (
    <div className="p-1" data-testid="project-appearance">
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commitName}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitName();
          }
          e.stopPropagation();
        }}
        className="mb-2.5 h-8 w-full rounded-md bg-well px-2 text-xs outline-none focus:ring-2 focus:ring-ring/40"
        aria-label="Project name"
      />
      <ProjectIconPicker project={project} />
    </div>
  );
}
