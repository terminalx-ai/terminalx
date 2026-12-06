import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FileDiff,
  FolderTree,
  GitPullRequest,
  Globe,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  Monitor,
  Network,
  PanelRightClose,
  Plug,
  Plus,
  Puzzle,
  Sparkles,
  SquareTerminal,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { useShortcut } from "@/lib/hotkeys";
import type { ShortcutId } from "@/lib/shortcuts";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { ChangesPanel } from "@/components/changes/ChangesPanel";
import { BranchTab } from "@/components/changes/BranchTab";
import { FileTree } from "@/components/files/FileTree";
import { TerminalDock } from "@/components/terminal/TerminalDock";
import { ComputerPanel } from "@/components/computer/ComputerPanel";
import { BrowserPanel } from "@/components/browser/BrowserPanel";
import { LiveSwarmBoard } from "@/components/orchestration/LiveSwarmBoard";
import {
  refreshSessionSwarms,
  resolveEffectiveSwarmId,
  useActiveSwarmId,
  useSessionSwarmInfo,
} from "@/lib/swarmCommand";
import { getSwarmSnapshot } from "@/lib/swarmClient";
import { setupActive, useWorkspaceSetup } from "@/lib/workspaceSetup";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { openTarget, setActiveTab } from "@/lib/sessions";
import { openSwarmWorkerTab } from "@/lib/tabActions";
import { openWorkspaceDelete, openWorkspaceRemove } from "@/lib/dialogs";
import { api, gh, type PullRequest } from "@/lib/api";
import { openBrowserPage } from "@/lib/browser";
import { localGitSource, type GitSource } from "@/lib/gitSource";
import { noteChangesCount, useChangesCount, useChecksMark } from "@/lib/panelMarks";
import { requestUncommittedScope } from "@/lib/onDemandReview";
import { openFile, setActiveEditor, setPaneCollapsed, useEditors } from "@/lib/editors";
import { useTerminals } from "@/lib/terminal";
import {
  RightPanelNewTabHub,
  RightPanelPluginsTab,
  RightPanelSideQuestionTab,
  RightPanelSubagentTab,
  RightPanelTerminalTab,
  type RightPanelBackgroundTask,
  type RightPanelHubTabId,
  type RightPanelModifiedFile,
  type RightPanelPullRequestSummary,
} from "./RightPanelNewTabHub";
import { pathInFileRoot, type FileSource } from "@/lib/workspaceFiles";
import type { RemovableWorkspace } from "@/lib/workspaceRemoval";
import type { AgentEvent } from "@/types/events";
import type { WorkStatus } from "@/types/session";
import { onPanelTab, rememberPanelTab, rememberedPanelTab, showPanelTab, takePanelTab, type PanelTab } from "@/lib/panelTab";
import { onPrLinksChanged } from "@/lib/prLinks";
import { WindowControls } from "./WindowControls";
import { ArtifactsTab } from "@/components/teamArtifacts/ArtifactsTab";
import { LocalArtifactsTab } from "@/components/artifacts/LocalArtifactsTab";
import { useAccount } from "@/lib/account";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { isOptimisticSessionId } from "@/lib/optimisticSession";
import { fetchWorkStatus, peekWorkStatus } from "@/lib/startupCache";
import { teamArtifactOrg } from "@/lib/teamArtifacts";

export type { PanelTab };
export const PANEL_MIN = 300;
export const PANEL_MAX = 760;
export const PANEL_DEFAULT = 400;
const PANEL_MIN_NARROW = 200;
const MIN_MAIN_WIDTH = 320;
const KEY_STEP = 16;
const KEY_STEP_LARGE = 40;

/**
 * Tracks whether this app launch has already normalized any stale persisted
 * `panelTerminalOpen: true` preference on initial mount. Once normalized, any
 * subsequent `panelTerminalOpen: true` (including remounting RightPanel via
 * "Move to dock") is treated as an intentional in-session user action.
 */
let normalizedInitialDockPref = false;

/** Reset one-shot cold-boot dock normalization (for unit tests). */
export function resetRightPanelDockInit(): void {
  normalizedInitialDockPref = false;
}

function readSidebarWidth(): number {
  if (typeof document === "undefined") return 0;
  const sidebar = document.querySelector<HTMLElement>("[data-sidebar]");
  if (!sidebar) return 0;
  const rectWidth = sidebar.getBoundingClientRect().width;
  if (rectWidth > 0) return Math.round(rectWidth);
  const cssWidth = Number.parseInt(document.documentElement.style.getPropertyValue("--sidebar-w"), 10);
  return Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 200;
}

export function panelBounds(viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth, sidebarWidth = readSidebarWidth()) {
  if (viewportWidth <= 0) return { min: PANEL_MIN, max: PANEL_MAX };
  const available = Math.round(viewportWidth - MIN_MAIN_WIDTH - sidebarWidth);
  const min = available < PANEL_MIN ? Math.max(PANEL_MIN_NARROW, Math.min(PANEL_MIN, available)) : PANEL_MIN;
  const max = Math.max(min, Math.min(PANEL_MAX, available));
  return { min, max };
}

export function clampPanelWidth(width: number, viewportWidth?: number, sidebarWidth?: number) {
  const { min, max } = panelBounds(viewportWidth, sidebarWidth);
  return Math.max(min, Math.min(max, Math.round(width)));
}

type OpenableHubTabId = Exclude<RightPanelHubTabId, "hub">;

const HUB_TAB_META: Record<OpenableHubTabId, { label: string; icon: typeof SquareTerminal }> = {
  terminal: { label: "Terminal", icon: SquareTerminal },
  "side-question": { label: "Side Question", icon: MessageCircleQuestion },
  plugins: { label: "Plugins", icon: Puzzle },
};

type AuxPanelTab = RightPanelHubTabId | `subagent:${string}`;

const TABS: { id: PanelTab; label: string; icon: typeof FileDiff; shortcut?: ShortcutId }[] = [
  { id: "artifacts", label: "Artifacts", icon: Sparkles },
  { id: "changes", label: "Review", icon: FileDiff, shortcut: "panel.changes" },
  { id: "branch", label: "Checks", icon: GitPullRequest, shortcut: "panel.repository" },
  { id: "files", label: "Files", icon: FolderTree, shortcut: "panel.files" },
  { id: "swarm", label: "Swarm", icon: Network },
  { id: "browser", label: "Browser", icon: Globe },
  { id: "ports", label: "Ports", icon: Plug },
  { id: "computer", label: "Computer", icon: Monitor },
];

const TAB_BY_ID = new Map(TABS.map((item) => [item.id, item]));

/**
 * Dynamic open-tabs-only side panel framed as an inset card matching the main
 * workbench sheet. Bodies hide rather than unmount so scroll position and
 * picked files survive tab switches, and `active` keeps hidden views idle.
 */
export const RightPanel = memo(function RightPanel({
  cwd,
  isGit = true,
  gitNote,
  branch,
  baseRef,
  from,
  events = [],
  version = 0,
  live = false,
  workingTree = false,
  sessionId,
  mentionTabId,
  computerTab,
  onFixErrors,
  fixBusy,
  statusKey = "",
  rootName,
  labelMode,
  settleSessionId,
  workspace,
  machineWorkspace,
  gitSource,
  fileSource,
  repositories,
  readOnlyReason,
  ports,
  portsCount = 0,
  terminals = false,
  computer = false,
  browser = false,
  dock,
  onClose,
}: {
  cwd: string;
  isGit?: boolean;
  /** Why there is no Branch or Changes, shown above Files when `isGit` is false and the reason is worth saying. */
  gitNote?: string;
  /** Undefined asks the panel to resolve the checkout branch itself. */
  branch?: string | null;
  baseRef?: string | null;
  /** The ref the session's worktree was made from: the Branch tab reads the branch against it. */
  from?: string | null;
  events?: AgentEvent[];
  version?: number;
  live?: boolean;
  workingTree?: boolean;
  sessionId?: string;
  mentionTabId?: string | null;
  /** The tab on screen and its conversation, whose desktop the Computer tab attaches. */
  computerTab?: { tabId: string; conversation: string | null };
  onFixErrors?: (pr: PullRequest) => Promise<unknown>;
  fixBusy?: boolean;
  statusKey?: string;
  rootName?: string;
  labelMode?: "base" | "branch";
  settleSessionId?: string;
  /** Present only for a managed, non-main workspace. */
  workspace?: { projectPath: string; name: string };
  machineWorkspace?: RemovableWorkspace;
  /** Where Branch and Changes read Git; the local checkout at `cwd` when absent. */
  gitSource?: GitSource;
  /** Where Files reads; the local checkout at `cwd` when absent. */
  fileSource?: FileSource;
  /** A cloud workspace with several repositories: which one Branch and Changes show. */
  repositories?: { list: string[]; selected: string | null; onSelect: (repo: string | null) => void };
  /** Shown above the panels when this attachment may read but not change the workspace. */
  readOnlyReason?: string | null;
  /** A cloud workspace's Ports tab (PRO-28), drawn only while it is the tab shown; absent for anyone who may not use previews. */
  ports?: () => ReactNode;
  /** Ports forwarded to this Mac now, shown on the tab ("Ports 3", 14.11); none shown at 0. */
  portsCount?: number;
  /** A local session's panel: shells in its folder, available via the Terminal tab or opt-in bottom dock. */
  terminals?: boolean;
  /** A local session's panel: the Computer tab, a desktop to watch and that agents can use. */
  computer?: boolean;
  /** A local session's panel: the Browser tab, the workspace's pages beside the chat, shared with the agent. */
  browser?: boolean;
  /** Terminals that are not this computer's, docked below the tabs whenever the bottom dock is shown (PRO-347). */
  dock?: ReactNode;
  /** Override for closing the panel when its open state is view-local rather than `prefs.panelOpen`. */
  onClose?: () => void;
}) {
  const prefs = usePrefs();
  const activeSwarmId = useActiveSwarmId();
  const localSwarmSessionId = !gitSource && !fileSource ? sessionId : undefined;
  const sessionSwarm = useSessionSwarmInfo(localSwarmSessionId);
  const effectiveSwarmId = resolveEffectiveSwarmId(activeSwarmId, localSwarmSessionId, sessionSwarm.swarmId);
  const editorsState = useEditors();
  const terminalsState = useTerminals();

  const { status: account } = useAccount();
  const privacy = useDataPrivacy();
  const artifactsOrg = privacy.enabled || readOnlyReason ? null : teamArtifactOrg(account);
  const hasLocalArtifacts = !!sessionId && !gitSource?.cloud && !readOnlyReason;
  const hasArtifactsTab = hasLocalArtifacts || !!artifactsOrg;

  const isCoreTabAvailable = useCallback(
    (candidate: PanelTab): boolean => {
      if (candidate === "swarm") return true;
      if (candidate === "artifacts") return hasArtifactsTab;
      if (candidate === "ports") return !!ports;
      if (candidate === "computer") return computer;
      if (candidate === "browser") return browser && !!sessionId;
      return isGit || candidate === "files";
    },
    [hasArtifactsTab, ports, computer, browser, sessionId, isGit],
  );

  // Open core tabs and active core tab of sessions this panel showed before, so going back
  // restores the user's explicitly opened tabs while fresh sessions open on the + launcher Hub.
  const openCoreTabsBySessionRef = useRef<Map<string, PanelTab[]>>(new Map());
  const activeCoreTabBySessionRef = useRef<Map<string, PanelTab | null>>(new Map());

  // On fresh mount, default to the + New Tab Hub with zero auto-opened tabs unless an explicit
  // panel tab was requested via `takePanelTab()` (e.g. /swarm, Review/Changes pill, Ports and
  // previews, or a panel shortcut), or a cloud session reconnects while its Ports tab was active.
  const initialCoreTabRef = useRef<PanelTab | null | undefined>(undefined);
  if (initialCoreTabRef.current === undefined) {
    const asked = takePanelTab();
    const candidate =
      asked ?? (ports && sessionId && rememberedPanelTab(sessionId) === "ports" ? "ports" : null);
    initialCoreTabRef.current = candidate && isCoreTabAvailable(candidate) ? candidate : null;
  }
  const initialCoreTab = initialCoreTabRef.current;

  const [openHubTabs, setOpenHubTabs] = useState<OpenableHubTabId[]>([]);
  const [openSubagents, setOpenSubagents] = useState<SwarmWorker[]>([]);
  const [activeAuxTab, setActiveAuxTab] = useState<AuxPanelTab | null>(() =>
    initialCoreTab ? null : "hub",
  );
  const [maximized, setMaximized] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  // The bottom terminal dock stays hidden on cold session load unless `panelTerminalDock` is
  // explicitly enabled, a workspace setup script is actively running, or an in-session action
  // unfolds `panelTerminalOpen`. Stale persisted `panelTerminalOpen: true` on cold boot is
  // collapsed once so the legacy dock never auto-expands on load.
  const activeSetup = useWorkspaceSetup(terminals && sessionId ? sessionId : null);
  const hasRunningSetup = !!activeSetup && setupActive(activeSetup);
  const staleOpenOnMountRef = useRef<boolean>(
    !normalizedInitialDockPref && prefs.panelTerminalOpen === true && !hasRunningSetup,
  );
  const prevPanelTerminalOpenRef = useRef<boolean>(prefs.panelTerminalOpen === true);
  const [dockUnfoldedInSession, setDockUnfoldedInSession] = useState(
    () => normalizedInitialDockPref && prefs.panelTerminalOpen === true,
  );
  const justUnfolded =
    !staleOpenOnMountRef.current &&
    ((normalizedInitialDockPref && prefs.panelTerminalOpen === true) ||
      (!prevPanelTerminalOpenRef.current && prefs.panelTerminalOpen === true));
  const showBottomDock =
    prefs.panelTerminalDock === true || dockUnfoldedInSession || justUnfolded || hasRunningSetup;

  useEffect(() => {
    if (staleOpenOnMountRef.current) {
      if (prefs.panelTerminalOpen === true && !hasRunningSetup) {
        setPrefs({ panelTerminalOpen: false });
        return;
      }
      staleOpenOnMountRef.current = false;
      normalizedInitialDockPref = true;
      prevPanelTerminalOpenRef.current = prefs.panelTerminalOpen === true;
      return;
    }
    normalizedInitialDockPref = true;
    const wasOpen = prevPanelTerminalOpenRef.current;
    const isOpen = prefs.panelTerminalOpen === true;
    prevPanelTerminalOpenRef.current = isOpen;
    if (!wasOpen && isOpen) {
      setDockUnfoldedInSession(true);
      if (prefs.panelTerminalDock !== true) setPrefs({ panelTerminalDock: true });
    } else if (isOpen && prefs.panelTerminalDock !== true) {
      setDockUnfoldedInSession(true);
      setPrefs({ panelTerminalDock: true });
    }
  }, [prefs.panelTerminalOpen, prefs.panelTerminalDock, hasRunningSetup]);
  const [modifiedFiles, setModifiedFiles] = useState<RightPanelModifiedFile[]>([]);
  const [linkedPrs, setLinkedPrs] = useState<RightPanelPullRequestSummary[]>([]);
  const [swarmWorkers, setSwarmWorkers] = useState<SwarmWorker[]>([]);
  const [selectedDiffRequest, setSelectedDiffRequest] = useState<{ path: string; seq: number } | null>(null);
  const tabListRef = useRef<HTMLDivElement | null>(null);

  const [choice, setChoice] = useState<{ sessionId: string | undefined; tab: PanelTab | null }>(() => ({
    sessionId,
    tab: initialCoreTab,
  }));
  const current = useRef(sessionId);
  current.current = sessionId;

  const [focusPr, setFocusPr] = useState(0);
  useEffect(
    () =>
      sessionId
        ? onPrLinksChanged((changed) => {
            if (changed === sessionId) setFocusPr((n) => n + 1);
          })
        : undefined,
    [sessionId],
  );
  const [refreshTick, setRefreshTick] = useState(0);
  const optimistic = isOptimisticSessionId(sessionId);
  const [status, setStatus] = useState<WorkStatus | null>(() => (!optimistic && isGit && !gitSource ? peekWorkStatus(cwd) : null));
  const branchPicture = !gitSource?.cloud;

  // Dynamic open-tabs-only state scoped per session when switching between real sessions.
  const [openCoreTabs, setOpenCoreTabs] = useState<PanelTab[]>(() =>
    initialCoreTab ? [initialCoreTab] : [],
  );
  const prevSessionIdRef = useRef<string | undefined>(sessionId);
  const isSwitchingSession =
    prevSessionIdRef.current !== undefined &&
    sessionId !== undefined &&
    prevSessionIdRef.current !== sessionId;
  const picked = isSwitchingSession ? null : choice.tab;

  // Keep openCoreTabs synchronized when availability changes or a new core tab is activated.
  const visibleOpenCoreTabs = useMemo(
    () => openCoreTabs.filter((id) => isCoreTabAvailable(id)),
    [openCoreTabs, isCoreTabAvailable],
  );

  const tab: PanelTab | null =
    picked && isCoreTabAvailable(picked)
      ? picked
      : visibleOpenCoreTabs.at(-1) ?? null;

  useEffect(() => {
    const prevId = prevSessionIdRef.current;
    prevSessionIdRef.current = sessionId;
    if (!prevId || !sessionId || prevId === sessionId) {
      setChoice((prev) => (prev.sessionId === sessionId ? prev : { sessionId, tab: prev.tab }));
      return;
    }
    openCoreTabsBySessionRef.current.set(prevId, openCoreTabs);
    const prevActive =
      choice.sessionId === prevId && choice.tab && openCoreTabs.includes(choice.tab)
        ? choice.tab
        : openCoreTabs.at(-1) ?? null;
    activeCoreTabBySessionRef.current.set(prevId, prevActive);

    const restored = (openCoreTabsBySessionRef.current.get(sessionId) ?? []).filter((id) =>
      isCoreTabAvailable(id),
    );
    setOpenHubTabs([]);
    setOpenSubagents([]);
    if (restored.length > 0) {
      const savedActive = activeCoreTabBySessionRef.current.get(sessionId);
      const nextTab = savedActive && restored.includes(savedActive) ? savedActive : restored.at(-1)!;
      setOpenCoreTabs(restored);
      setChoice({ sessionId, tab: nextTab });
      setActiveAuxTab(null);
    } else {
      setOpenCoreTabs([]);
      setChoice({ sessionId, tab: null });
      setActiveAuxTab("hub");
    }
  }, [sessionId]);

  useEffect(() => {
    if (isSwitchingSession) return;
    setOpenCoreTabs((prev) => {
      const filtered = prev.filter((id) => isCoreTabAvailable(id));
      if (activeAuxTab === null && tab !== null && !filtered.includes(tab)) {
        return [...filtered, tab];
      }
      return filtered.length === prev.length ? prev : filtered;
    });
    if (activeAuxTab === null && tab === null) {
      if (openHubTabs.length > 0) {
        setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
      } else if (openSubagents.length > 0) {
        setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
      } else {
        setActiveAuxTab("hub");
      }
    }
  }, [isSwitchingSession, tab, activeAuxTab, isCoreTabAvailable, openHubTabs, openSubagents]);

  const openCoreTab = useCallback(
    (nextTab: PanelTab) => {
      if (!isCoreTabAvailable(nextTab)) return;
      setOpenCoreTabs((prev) => (prev.includes(nextTab) ? prev : [...prev, nextTab]));
      setActiveAuxTab(null);
      setChoice({ sessionId: current.current, tab: nextTab });
      if (nextTab === "swarm" && current.current) {
        void refreshSessionSwarms(current.current);
      }
    },
    [isCoreTabAvailable],
  );

  /** Back from an auxiliary tab to the core tabs, on the picked one if still open, else the last one open. */
  const showOpenCoreTab = useCallback(() => {
    if (visibleOpenCoreTabs.length === 0) {
      setActiveAuxTab("hub");
      return;
    }
    setActiveAuxTab(null);
    if (tab !== null && visibleOpenCoreTabs.includes(tab)) return;
    const last = visibleOpenCoreTabs.at(-1);
    if (last) setChoice({ sessionId: current.current, tab: last });
  }, [visibleOpenCoreTabs, tab]);

  const openHubTab = useCallback((hubTab: RightPanelHubTabId) => {
    if (hubTab === "hub") {
      setActiveAuxTab("hub");
      return;
    }
    setOpenHubTabs((prev) => (prev.includes(hubTab) ? prev : [...prev, hubTab]));
    setActiveAuxTab(hubTab);
  }, []);

  const closeCoreTab = useCallback(
    (closing: PanelTab) => {
      const remainingCore = visibleOpenCoreTabs.filter((item) => item !== closing);
      setOpenCoreTabs(remainingCore);
      const nextCore = remainingCore.at(-1);
      // The closed tab is forgotten as the pick even while a Terminal, Side Question or subagent tab is
      // shown, so closing that one later falls back to a core tab still open, never the closed one.
      if (tab === closing) setChoice({ sessionId: current.current, tab: nextCore ?? null });
      if (activeAuxTab === null && tab === closing && !nextCore) {
        if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [visibleOpenCoreTabs, activeAuxTab, tab, openHubTabs, openSubagents],
  );

  const closeHubTab = useCallback(
    (hubTab: OpenableHubTabId) => {
      const remainingHub = openHubTabs.filter((item) => item !== hubTab);
      setOpenHubTabs(remainingHub);
      if (activeAuxTab === hubTab) {
        if (remainingHub.length > 0) {
          setActiveAuxTab(remainingHub[remainingHub.length - 1]);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (openSubagents.length > 0) {
          setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [openHubTabs, activeAuxTab, visibleOpenCoreTabs, openSubagents, showOpenCoreTab],
  );

  const openSubagentTab = useCallback((worker: SwarmWorker) => {
    setOpenSubagents((prev) => {
      const idx = prev.findIndex((item) => item.name === worker.name);
      if (idx === -1) return [...prev, worker];
      const next = [...prev];
      next[idx] = worker;
      return next;
    });
    setActiveAuxTab(`subagent:${worker.name}`);
  }, []);

  const closeSubagentTab = useCallback(
    (workerName: string) => {
      const remainingSub = openSubagents.filter((item) => item.name !== workerName);
      setOpenSubagents(remainingSub);
      if (activeAuxTab === `subagent:${workerName}`) {
        if (remainingSub.length > 0) {
          setActiveAuxTab(`subagent:${remainingSub[remainingSub.length - 1].name}`);
        } else if (visibleOpenCoreTabs.length > 0) {
          showOpenCoreTab();
        } else if (openHubTabs.length > 0) {
          setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
        } else {
          setActiveAuxTab("hub");
        }
      }
    },
    [openSubagents, activeAuxTab, visibleOpenCoreTabs, openHubTabs, showOpenCoreTab],
  );

  const focusWorkerSession = useCallback(
    (worker: SwarmWorker) => {
      if (!worker.tabId) return;
      const targetSessionId = worker.sessionId ?? sessionId;
      if (!targetSessionId) return;
      if (worker.sessionId && worker.sessionId !== sessionId) {
        openTarget({ sessionId: worker.sessionId, tabId: worker.tabId });
      } else {
        void setActiveTab(targetSessionId, worker.tabId).catch(() => {});
      }
    },
    [sessionId],
  );

  const handleSelectSwarmWorker = useCallback(
    (worker: SwarmWorker) => {
      openSubagentTab(worker);
      focusWorkerSession(worker);
    },
    [openSubagentTab, focusWorkerSession],
  );

  // "Open tab" on a worker's Members row: its agent tab, pinned in the strip so it stays after a switch away.
  const handleOpenSwarmWorkerTab = useCallback(
    (worker: SwarmWorker) => {
      const targetSessionId = worker.sessionId ?? sessionId;
      if (!worker.tabId || !targetSessionId) return;
      if (!openSwarmWorkerTab(targetSessionId, worker.tabId)) focusWorkerSession(worker);
    },
    [sessionId, focusWorkerSession],
  );

  const setTab = useCallback(
    (next: PanelTab) => {
      openCoreTab(next);
    },
    [openCoreTab],
  );

  useEffect(() => {
    if (sessionId && picked && picked !== "changes") rememberPanelTab(sessionId, picked);
  }, [sessionId, picked]);

  // A menu elsewhere asked for a tab (the session's "Ports and previews", "Changes", "Swarm", etc.).
  const skipNextPanelTab = useRef(false);
  useEffect(
    () =>
      onPanelTab((asked) => {
        if (skipNextPanelTab.current) {
          skipNextPanelTab.current = false;
          return;
        }
        takePanelTab();
        setTab(asked);
      }),
    [setTab],
  );

  const dragging = useRef<{ x: number; w: number } | null>(null);
  const checksMark = useChecksMark(sessionId);
  const changesSource = isGit ? (gitSource ?? localGitSource(cwd)) : null;
  const changesCount = useChangesCount(changesSource?.key);

  const wantsChangesSummary = activeAuxTab === "hub" || visibleOpenCoreTabs.includes("changes");

  useEffect(() => {
    if (optimistic || !changesSource || changesSource.cloud || !wantsChangesSummary) {
      if (optimistic || !changesSource || changesSource.cloud) setModifiedFiles([]);
      return;
    }
    let cancelled = false;
    const id = window.setTimeout(() => {
      changesSource
        .reviewRange(null, false)
        .then((range) => changesSource.changesBetween(range.base, range.head, false))
        .then((files) => {
          if (cancelled) return;
          noteChangesCount(changesSource.key, files.length);
          setModifiedFiles(
            files.map((file) => ({
              path: file.path,
              status: file.status,
              additions: file.additions,
              deletions: file.deletions,
            })),
          );
        })
        .catch(() => {
          /* The count is left unsaid; the Changes view says what went wrong. */
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [optimistic, changesSource, wantsChangesSummary, refreshTick, statusKey]);

  // Refresh live PR links and swarm workers lazily when the + launcher is open.
  useEffect(() => {
    if (activeAuxTab !== "hub" || !isGit || !sessionId || gitSource?.cloud) return;
    if (typeof gh?.associationsBatch !== "function") return;
    let cancelled = false;
    void gh
      .associationsBatch([sessionId])
      .then((bySession) => {
        if (cancelled) return;
        const rows = bySession?.[sessionId] ?? [];
        setLinkedPrs(
          rows.map((row) => ({
            number: row.number,
            title: row.head,
            url: row.url,
          })),
        );
      })
      .catch(() => {
        if (!cancelled) setLinkedPrs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeAuxTab, isGit, sessionId, gitSource?.cloud, focusPr, refreshTick]);

  useEffect(() => {
    if (activeAuxTab !== "hub" || !effectiveSwarmId) {
      if (!effectiveSwarmId) setSwarmWorkers([]);
      return;
    }
    let cancelled = false;
    void getSwarmSnapshot(effectiveSwarmId)
      .then((snapshot) => {
        if (!cancelled) setSwarmWorkers(snapshot.workers ?? []);
      })
      .catch(() => {
        if (!cancelled) setSwarmWorkers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeAuxTab, effectiveSwarmId, refreshTick]);

  useEffect(() => {
    if (optimistic || !isGit || (branch !== undefined && !labelMode)) return;
    let cancelled = false;
    if (!gitSource) {
      const cached = peekWorkStatus(cwd);
      if (cached) setStatus(cached);
    }
    (gitSource ? gitSource.workStatus() : fetchWorkStatus(cwd, api.workStatus))
      .then((next) => !cancelled && setStatus(next))
      .catch(() => !cancelled && setStatus(null));
    return () => {
      cancelled = true;
    };
  }, [optimistic, cwd, gitSource, branch, labelMode, refreshTick, isGit]);

  // Git paths are relative to the selected repository, which can differ from the Files root.
  const [gitWorkspace, gitRepository] = gitSource?.cloud ? gitSource.key.split("|") : [];
  const fileBase =
    fileSource?.key === gitWorkspace
      ? ""
      : gitWorkspace && fileSource?.key.startsWith(`${gitWorkspace}/`)
        ? fileSource.key.slice(gitWorkspace.length + 1)
        : null;
  const repository = gitRepository === "." ? "" : gitRepository;

  const resolvedBranch = branch === undefined ? (status?.branch ?? null) : branch;
  const targetLabel = !isGit
    ? "Folder"
    : activeAuxTab === null && tab === "changes" && labelMode === "base"
      ? null
      : labelMode === "base"
        ? `base: ${status?.defaultBranch ?? "default"}`
        : labelMode === "branch"
          ? (resolvedBranch ?? "current branch")
          : null;

  useShortcut("panel.changes", () => setTab("changes"));
  useShortcut("panel.repository", () => setTab("branch"));
  useShortcut("panel.pullRequests", () => {
    setTab("branch");
    setFocusPr((n) => n + 1);
  });
  useShortcut("panel.files", () => setTab("files"));
  useShortcut("git.uncommittedChanges", () => {
    if (!isGit) return;
    setTab("changes");
    requestUncommittedScope();
  });

  const [viewportTick, setViewportTick] = useState(0);
  const bounds = panelBounds();
  const clampedPanelWidth = clampPanelWidth(prefs.panelWidth);
  const effectivePanelWidth = maximized ? bounds.max : clampedPanelWidth;
  void viewportTick;

  const onDown = useCallback(
    (e: React.PointerEvent) => {
      const startW = maximized ? panelBounds().max : clampPanelWidth(prefs.panelWidth);
      dragging.current = { x: e.clientX, w: startW };
      setIsResizing(true);
      if (typeof (e.target as HTMLElement).setPointerCapture === "function") {
        try {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events in JSDOM may not have an active pointer id.
        }
      }
    },
    [prefs.panelWidth, maximized],
  );
  const onMove = useCallback((e: React.PointerEvent) => {
    const d = dragging.current;
    if (!d) return;
    const w = clampPanelWidth(d.w - (e.clientX - d.x));
    document.documentElement.style.setProperty("--panel-w", `${w}px`);
  }, []);
  const onUp = useCallback((e: React.PointerEvent) => {
    const d = dragging.current;
    if (!d) return;
    dragging.current = null;
    setIsResizing(false);
    const w = clampPanelWidth(d.w - (e.clientX - d.x));
    setMaximized(false);
    document.documentElement.style.setProperty("--panel-w", `${w}px`);
    setPrefs({ panelWidth: w });
  }, []);
  const onCancel = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = null;
    setIsResizing(false);
    const targetW = maximized ? panelBounds().max : clampPanelWidth(prefs.panelWidth);
    document.documentElement.style.setProperty("--panel-w", `${targetW}px`);
  }, [prefs.panelWidth, maximized]);
  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
      const { min, max } = panelBounds();
      const cur = maximized ? max : clampPanelWidth(prefs.panelWidth);
      let next: number | null = null;
      if (e.key === "ArrowLeft") next = clampPanelWidth(cur + step);
      else if (e.key === "ArrowRight") next = clampPanelWidth(cur - step);
      else if (e.key === "Home") next = min;
      else if (e.key === "End") next = max;
      else if (e.key === "Enter") next = clampPanelWidth(PANEL_DEFAULT);
      if (next === null) return;
      e.preventDefault();
      setMaximized(false);
      document.documentElement.style.setProperty("--panel-w", `${next}px`);
      setPrefs({ panelWidth: next });
    },
    [prefs.panelWidth, maximized],
  );

  const editorScopeId = sessionId ?? `checkout:${cwd}`;
  const openCodeFiles = useMemo(
    () =>
      editorsState.editors
        .filter((entry) => entry.sessionId === editorScopeId)
        .map((entry) => ({ id: entry.id, name: entry.name, rel: entry.rel })),
    [editorsState.editors, editorScopeId],
  );

  const hubSubagents = useMemo(() => {
    const byName = new Map<string, SwarmWorker>();
    for (const worker of swarmWorkers) byName.set(worker.name, worker);
    for (const worker of openSubagents) byName.set(worker.name, worker);
    return [...byName.values()];
  }, [swarmWorkers, openSubagents]);

  const backgroundTasks = useMemo<RightPanelBackgroundTask[]>(() => {
    if (!sessionId) return [];
    return terminalsState.panes
      .filter((pane) => pane.sessionId === sessionId && !pane.hidden)
      .map((pane, idx) => ({
        id: pane.id,
        label: pane.title?.trim() || `Shell ${idx + 1}`,
        status: !pane.exited ? "running" : pane.exitCode && pane.exitCode !== 0 ? "error" : "done",
      }));
  }, [terminalsState.panes, sessionId]);

  const activeSubagent = useMemo(() => {
    if (!activeAuxTab || !activeAuxTab.startsWith("subagent:")) return null;
    const targetName = activeAuxTab.slice("subagent:".length);
    return openSubagents.find((worker) => worker.name === targetName) ?? null;
  }, [activeAuxTab, openSubagents]);

  const effectiveCoreTab =
    !isSwitchingSession && activeAuxTab === null && tab !== null && visibleOpenCoreTabs.includes(tab)
      ? tab
      : null;
  const hasAnySelectedTab =
    effectiveCoreTab !== null ||
    (activeAuxTab !== null && activeAuxTab !== "hub");

  const onTabListKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const container = tabListRef.current;
    if (!container) return;
    const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
    if (tabs.length === 0) return;
    const currentTab = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
    const at = currentTab ? tabs.indexOf(currentTab) : -1;
    if (at < 0) return;
    const nextIdx =
      event.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : null;
    if (nextIdx === null) return;
    event.preventDefault();
    const target = tabs[nextIdx];
    target?.focus();
    target?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, []);

  useEffect(() => {
    const selectedEl = tabListRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    selectedEl?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [effectiveCoreTab, activeAuxTab, visibleOpenCoreTabs.length, openHubTabs.length, openSubagents.length]);

  const handleOpenModifiedFileFromHub = useCallback(
    (path: string) => {
      openCoreTab("changes");
      setSelectedDiffRequest((prev) => ({ path, seq: (prev?.seq ?? 0) + 1 }));
    },
    [openCoreTab],
  );

  const handleOpenUrlFromHub = useCallback(
    (url: string) => {
      if (browser && sessionId) {
        void openBrowserPage(cwd, url).catch(() => {});
        openCoreTab("browser");
      }
    },
    [browser, sessionId, cwd, openCoreTab],
  );

  useEffect(() => {
    const sync = () => {
      const targetW = maximized ? panelBounds().max : clampPanelWidth(prefs.panelWidth);
      document.documentElement.style.setProperty("--panel-w", `${targetW}px`);
      setViewportTick((n) => n + 1);
    };
    const targetW = maximized ? panelBounds().max : clampPanelWidth(prefs.panelWidth);
    document.documentElement.style.setProperty("--panel-w", `${targetW}px`);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [prefs.panelWidth, maximized]);

  return (
    <aside
      data-right-panel=""
      data-maximized={maximized ? "true" : "false"}
      className="relative flex h-full w-(--panel-w) shrink-0 flex-col border-l border-hairline bg-background"
    >
      {/* Calm hairline + centered accent rail resize handle matching SplitPaneTree */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize right panel"
        aria-valuenow={effectivePanelWidth}
        aria-valuemin={bounds.min}
        aria-valuemax={bounds.max}
        data-dragging={isResizing ? "true" : "false"}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onKeyDown={onResizeKeyDown}
        onDoubleClick={() => {
          setMaximized(false);
          setPrefs({ panelWidth: clampPanelWidth(PANEL_DEFAULT) });
        }}
        className="group/sash absolute -left-1 top-0 z-20 h-full w-2 cursor-col-resize select-none touch-none outline-none"
        data-testid="right-panel-resize"
      >
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0 left-1/2 w-[2px] -translate-x-1/2 transition-[opacity,background-color] duration-150",
            isResizing
              ? "bg-accent opacity-100"
              : "bg-accent/80 opacity-0 group-hover/sash:opacity-100 group-focus-visible/sash:bg-accent group-focus-visible/sash:opacity-100",
          )}
        />
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute left-1/2 top-1/2 h-7 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full border border-hairline-strong bg-popover shadow-surface transition-opacity duration-150",
            isResizing
              ? "border-accent bg-accent opacity-100"
              : "opacity-0 group-hover/sash:opacity-90 group-focus-visible/sash:border-accent group-focus-visible/sash:bg-accent group-focus-visible/sash:opacity-100",
          )}
        />
      </div>

      {/* Top tab strip aligned flush with the main header row */}
      <div
        data-tauri-drag-region="deep"
        className="flex h-(--titlebar-h) shrink-0 items-center gap-1 border-b border-hairline bg-background px-1.5"
      >
        <div
          ref={tabListRef}
          role="tablist"
          aria-label="Panel views"
          aria-orientation="horizontal"
          onKeyDown={onTabListKeyDown}
          className="scrollbar-none flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto px-0.5"
        >
          {visibleOpenCoreTabs.map((id, idx) => {
            const meta = TAB_BY_ID.get(id);
            if (!meta) return null;
            const Icon = meta.icon;
            const active = effectiveCoreTab === id;
            const tabStop = active || (!hasAnySelectedTab && idx === 0);
            return (
              <span
                key={id}
                className={cn(
                  "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-1 text-xs font-medium whitespace-nowrap transition-colors",
                  active
                    ? "bg-veil-strong text-foreground"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <WithTooltip
                  label={id === "branch" && checksMark === "failed" ? "Checks · failing" : meta.label}
                  shortcut={meta.shortcut}
                >
                  <button
                    type="button"
                    role="tab"
                    data-testid={`panel-core-tab-${id}`}
                    onClick={() => openCoreTab(id)}
                    aria-selected={active}
                    tabIndex={tabStop ? 0 : -1}
                    className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <Icon aria-hidden className="size-3.5 shrink-0" />
                    <span>{meta.label}</span>
                    {id === "swarm" && effectiveSwarmId && (
                      <span
                        className="inline-block size-1.5 rounded-full bg-accent"
                        role="img"
                        aria-label="active swarm"
                        data-testid="panel-swarm-active"
                      />
                    )}
                    {id === "ports" && portsCount > 0 && (
                      <span
                        className="font-normal tabular-nums text-faint"
                        data-testid="panel-ports-count"
                      >
                        {portsCount}
                      </span>
                    )}
                    {id === "changes" && changesCount != null && changesCount > 0 && (
                      <span
                        className="font-mono text-xs tabular-nums text-faint"
                        data-testid="panel-changes-count"
                      >
                        {changesCount}
                      </span>
                    )}
                    {id === "branch" && checksMark === "failed" && (
                      <span
                        className="inline-block size-1.5 rounded-full bg-destructive"
                        role="img"
                        aria-label="failing"
                        data-testid="panel-checks-failing"
                      />
                    )}
                  </button>
                </WithTooltip>
                <button
                  type="button"
                  data-testid={`panel-core-tab-close-${id}`}
                  aria-label={`Close ${meta.label} tab`}
                  onClick={() => closeCoreTab(id)}
                  className={cn(
                    "grid size-4 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                  )}
                >
                  <X aria-hidden className="size-2.5" />
                </button>
              </span>
            );
          })}

          {openHubTabs.map((hubId, idx) => {
            const meta = HUB_TAB_META[hubId];
            const Icon = meta.icon;
            const active = activeAuxTab === hubId;
            const tabStop = active || (!hasAnySelectedTab && visibleOpenCoreTabs.length === 0 && idx === 0);
            return (
              <span
                key={`hub-${hubId}`}
                className={cn(
                  "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-1 text-xs font-medium whitespace-nowrap transition-colors",
                  active
                    ? "bg-veil-strong text-foreground"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  data-testid={`panel-hub-tab-${hubId}`}
                  aria-selected={active}
                  tabIndex={tabStop ? 0 : -1}
                  onClick={() => setActiveAuxTab(hubId)}
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span>{meta.label}</span>
                </button>
                <button
                  type="button"
                  data-testid={`panel-hub-tab-close-${hubId}`}
                  aria-label={`Close ${meta.label} tab`}
                  onClick={() => closeHubTab(hubId)}
                  className={cn(
                    "grid size-4 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                  )}
                >
                  <X aria-hidden className="size-2.5" />
                </button>
              </span>
            );
          })}

          {openSubagents.map((worker, idx) => {
            const key: AuxPanelTab = `subagent:${worker.name}`;
            const active = activeAuxTab === key;
            const tabStop =
              active ||
              (!hasAnySelectedTab &&
                visibleOpenCoreTabs.length === 0 &&
                openHubTabs.length === 0 &&
                idx === 0);
            return (
              <span
                key={key}
                className={cn(
                  "group/tab inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md pl-1.5 pr-1 text-xs font-medium whitespace-nowrap transition-colors",
                  active
                    ? "bg-veil-strong text-foreground"
                    : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  data-testid={`panel-subagent-tab-${worker.name}`}
                  aria-selected={active}
                  tabIndex={tabStop ? 0 : -1}
                  onClick={() => setActiveAuxTab(key)}
                  className="inline-flex h-6 items-center gap-1.5 rounded px-0.5 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 rounded-full",
                      worker.state === "working"
                        ? "bg-accent"
                        : worker.state === "blocked"
                          ? "bg-destructive"
                          : worker.state === "done"
                            ? "bg-add"
                            : "bg-muted-foreground/60",
                    )}
                  />
                  <span>@{worker.name}</span>
                </button>
                <button
                  type="button"
                  data-testid={`panel-subagent-tab-close-${worker.name}`}
                  aria-label={`Close @${worker.name} tab`}
                  onClick={() => closeSubagentTab(worker.name)}
                  className={cn(
                    "grid size-4 place-items-center rounded text-faint outline-none transition-opacity hover:bg-veil-strong hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50",
                    active
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100",
                  )}
                >
                  <X aria-hidden className="size-2.5" />
                </button>
              </span>
            );
          })}
        </div>

        {/* Pinned + New Tab launcher button outside the scrollable tablist so it never scrolls out of sight */}
        <WithTooltip label="New tab">
          <Button
            variant="ghost"
            size="icon-xs"
            data-testid="right-panel-new-tab"
            aria-label="New panel tab"
            aria-pressed={activeAuxTab === "hub"}
            className={cn(
              "shrink-0 rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
              activeAuxTab === "hub" && "bg-veil-strong text-foreground",
            )}
            onClick={() => {
              if (activeAuxTab === "hub") {
                if (visibleOpenCoreTabs.length > 0) {
                  showOpenCoreTab();
                } else if (openHubTabs.length > 0) {
                  setActiveAuxTab(openHubTabs[openHubTabs.length - 1]);
                } else if (openSubagents.length > 0) {
                  setActiveAuxTab(`subagent:${openSubagents[openSubagents.length - 1].name}`);
                }
              } else {
                openHubTab("hub");
              }
            }}
          >
            <Plus />
          </Button>
        </WithTooltip>

        <div className="flex shrink-0 items-center gap-0.5">
          {targetLabel && (
            <span className="max-w-24 truncate px-1 font-mono text-2xs text-faint" title={targetLabel}>
              {targetLabel}
            </span>
          )}

          <WithTooltip label={maximized ? "Restore panel width" : "Maximize panel"}>
            <Button
              variant="ghost"
              size="icon-xs"
              data-testid="right-panel-maximize"
              aria-label={maximized ? "Restore panel width" : "Maximize panel"}
              aria-pressed={maximized}
              className="text-muted-foreground hover:text-foreground"
              onClick={() => setMaximized((prev) => !prev)}
            >
              {maximized ? <Minimize2 /> : <Maximize2 />}
            </Button>
          </WithTooltip>

          <WithTooltip label="Close panel">
            <Button
              variant="ghost"
              size="icon-xs"
              data-testid="right-panel-close"
              aria-label="Close panel"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => (onClose ? onClose() : setPrefs({ panelOpen: false }))}
            >
              <PanelRightClose />
            </Button>
          </WithTooltip>

          <WindowControls />
        </div>
      </div>

      {/* Container-query body flush inside AppShell's single inset sheet */}
      <div
        data-right-panel-sheet=""
        className="@container flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      >
        {repositories && (
          <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-2 py-1">
            <select
              aria-label="Repository"
              value={repositories.selected ?? ""}
              onChange={(event) => {
                if (effectiveCoreTab === "changes") {
                  skipNextPanelTab.current = true;
                  showPanelTab("changes");
                }
                repositories.onSelect(event.target.value || null);
              }}
              className="h-6 min-w-0 flex-1 rounded-md border border-hairline bg-transparent px-1 font-mono text-2xs outline-none focus:border-ring"
            >
              {!repositories.selected && <option value="">Choose a repository…</option>}
              {repositories.list.map((repo) => (
                <option key={repo} value={repo}>
                  {repo}
                </option>
              ))}
            </select>
          </div>
        )}
        {!isGit && gitNote && (
          <p className="shrink-0 border-b border-hairline px-3 py-1.5 text-2xs text-muted-foreground" role="note" data-testid="panel-no-repository">
            {gitNote}
          </p>
        )}
        {readOnlyReason && (
          <p className="shrink-0 border-b border-hairline px-3 py-1.5 text-2xs text-muted-foreground" data-testid="panel-read-only">
            {readOnlyReason}
          </p>
        )}
        <div className="min-h-0 flex-1">
          {activeAuxTab === "hub" && (
            <RightPanelNewTabHub
              isGit={isGit}
              changesCount={changesCount}
              checksFailing={checksMark === "failed"}
              activeSwarmId={effectiveSwarmId}
              hasArtifacts={hasArtifactsTab}
              hasBrowser={browser && !!sessionId}
              hasPorts={!!ports}
              portsCount={portsCount}
              hasComputer={computer}
              hasTerminals={Boolean(terminals || dock)}
              showLegacyBottomDock={showBottomDock}
              onToggleLegacyBottomDock={() => {
                staleOpenOnMountRef.current = false;
                if (showBottomDock) {
                  setDockUnfoldedInSession(false);
                  setPrefs({ panelTerminalDock: false, panelTerminalOpen: false });
                } else {
                  setDockUnfoldedInSession(true);
                  setPrefs({ panelTerminalDock: true, panelTerminalOpen: true });
                }
              }}
              onRefresh={() => setRefreshTick((t) => t + 1)}
              openFiles={openCodeFiles}
              modifiedFiles={modifiedFiles}
              pullRequests={linkedPrs}
              subagents={hubSubagents}
              backgroundTasks={backgroundTasks}
              onOpenCoreTab={(next) => openCoreTab(next)}
              onOpenHubTab={(next) => openHubTab(next)}
              onOpenSubagent={(worker) => openSubagentTab(worker)}
              onOpenUrl={handleOpenUrlFromHub}
              onFocusFile={(fileId) => {
                setPaneCollapsed(editorScopeId, false);
                setActiveEditor(editorScopeId, fileId);
              }}
              onOpenModifiedFile={handleOpenModifiedFileFromHub}
            />
          )}
          {openHubTabs.includes("terminal") && (
            <div className={cn("h-full", activeAuxTab !== "terminal" && "hidden")}>
              <RightPanelTerminalTab
                cwd={cwd}
                sessionId={sessionId}
                canOpenLocalShell={Boolean(terminals && sessionId)}
                active={activeAuxTab === "terminal"}
                onExpandDock={() => {
                  staleOpenOnMountRef.current = false;
                  setDockUnfoldedInSession(true);
                  setPrefs({ panelTerminalDock: true, panelTerminalOpen: true });
                }}
                onOpenFiles={() => openCoreTab("files")}
              />
            </div>
          )}
          {openHubTabs.includes("side-question") && (
            <div className={cn("h-full", activeAuxTab !== "side-question" && "hidden")}>
              <RightPanelSideQuestionTab cwd={cwd} mentionTabId={mentionTabId} />
            </div>
          )}
          {openHubTabs.includes("plugins") && (
            <div className={cn("h-full", activeAuxTab !== "plugins" && "hidden")}>
              <RightPanelPluginsTab />
            </div>
          )}
          {activeSubagent && (
            <RightPanelSubagentTab
              worker={activeSubagent}
              onFocusTab={() => focusWorkerSession(activeSubagent)}
              onOpenSwarm={() => openCoreTab("swarm")}
            />
          )}
          {isGit && (
            <>
              {visibleOpenCoreTabs.includes("branch") && (
                <div className={cn("h-full", effectiveCoreTab !== "branch" && "hidden")}>
                  <BranchTab
                    key={`${sessionId ?? ""}:${refreshTick}`}
                    focusPr={focusPr}
                    branch={branchPicture ? { cwd, active: !optimistic && effectiveCoreTab === "branch", version, sessionId, from } : null}
                    pr={{
                      sessionId,
                      onFixErrors,
                      fixBusy,
                      cwd,
                      source: gitSource,
                      branch: resolvedBranch,
                      active: !optimistic && effectiveCoreTab === "branch",
                      busy: live,
                      machineWorkspace,
                      onSettle:
                        settleSessionId && workspace
                          ? () =>
                              openWorkspaceRemove({
                                projectPath: workspace.projectPath,
                                path: cwd,
                                name: workspace.name,
                                mode: "settle",
                                sessionId: settleSessionId,
                              })
                          : undefined,
                      workspace: workspace
                        ? {
                            projectPath: workspace.projectPath,
                            onDelete: () => openWorkspaceDelete(workspace.projectPath, cwd, workspace.name),
                          }
                        : undefined,
                    }}
                  />
                </div>
              )}
              {visibleOpenCoreTabs.includes("changes") && (
                <div className={cn("h-full", effectiveCoreTab !== "changes" && "hidden")}>
                  <ChangesPanel
                    reviewTabId={readOnlyReason ? null : mentionTabId}
                    sessionId={sessionId}
                    key={refreshTick}
                    cwd={cwd}
                    source={gitSource}
                    selectedFileRequest={selectedDiffRequest}
                    openFileAction={
                      fileSource && fileBase !== null && repository !== undefined
                        ? (path) => {
                            const relative = pathInFileRoot(fileBase, repository ? `${repository}/${path}` : path);
                            return relative
                              ? () => openFile(sessionId ?? `checkout:${cwd}`, cwd, relative, undefined, cwd, fileSource.key)
                              : undefined;
                          }
                        : undefined
                    }
                    events={events}
                    version={version}
                    baseRef={baseRef}
                    active={!optimistic && effectiveCoreTab === "changes"}
                    live={live}
                    workingTree={workingTree}
                  />
                </div>
              )}
            </>
          )}
          {/* Local session artifacts (PRO-245) or organization templates when no local session. */}
          {effectiveCoreTab === "artifacts" && hasLocalArtifacts && sessionId && (
            <LocalArtifactsTab key={`${sessionId}:${refreshTick}`} sessionId={sessionId} cwd={cwd} tabId={mentionTabId ?? null} active />
          )}
          {effectiveCoreTab === "artifacts" && !hasLocalArtifacts && artifactsOrg && (
            <ArtifactsTab orgId={artifactsOrg} tabId={mentionTabId ?? null} />
          )}
          {/* Only while shown: it reads the workspace's ports on a timer. */}
          {ports && effectiveCoreTab === "ports" && (
            <div className="flex h-full flex-col" data-testid="panel-ports">
              {ports()}
            </div>
          )}
          {/* Only while shown: it holds a live connection to the desktop. */}
          {computer && effectiveCoreTab === "computer" && (
            <ComputerPanel active context={sessionId && computerTab ? { sessionId, ...computerTab } : undefined} />
          )}
          {/* Keep BrowserPanel mounted while its tab stays open so artifact pages & picked tab survive tab switches; `active` pauses screencast while hidden. */}
          {browser && sessionId && visibleOpenCoreTabs.includes("browser") && (
            <div className={cn("h-full", effectiveCoreTab !== "browser" && "hidden")}>
              <BrowserPanel sessionId={sessionId} cwd={cwd} active={effectiveCoreTab === "browser"} />
            </div>
          )}
          {/* First-class live Swarm Board tab (PRO-624). */}
          {effectiveCoreTab === "swarm" && (
            <div className="h-full" data-testid="panel-swarm">
              <LiveSwarmBoard
                key={`${effectiveSwarmId ?? "none"}:${refreshTick}`}
                swarmId={effectiveSwarmId}
                sessionId={sessionId}
                onSelectWorker={handleSelectSwarmWorker}
                onOpenWorkerTab={handleOpenSwarmWorkerTab}
                hideExpandToggle
                inlineWorkerInspector={false}
                className="h-full rounded-none border-0"
              />
            </div>
          )}
          <div className={cn("h-full", effectiveCoreTab !== "files" && "hidden")}>
            <FileTree
              key={refreshTick}
              sessionId={sessionId ?? `checkout:${cwd}`}
              root={cwd}
              isGit={isGit}
              rootName={rootName}
              active={!optimistic && effectiveCoreTab === "files"}
              mentionTabId={mentionTabId}
              statusKey={statusKey}
              source={fileSource}
            />
          </div>
        </div>
        {/* Bottom terminal dock: hidden until asked for (see `showBottomDock`). */}
        {showBottomDock && terminals && sessionId && <TerminalDock sessionId={sessionId} cwd={cwd} />}
        {showBottomDock && dock}
      </div>
    </aside>
  );
});
