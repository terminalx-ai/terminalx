import { sessionStatus, type StatusDescription } from "@terminalx/portable/sessionStatus";
import { thisComputer } from "@/lib/platform";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { StatusMarkIcon } from "@/components/ui/SessionStatus";
import { archiveSession, conversationTitle, deleteSession, openCloudVms, renameConversation, setActiveTab, setShowArchived } from "@/lib/sessions";
import { archiveWithUndo } from "@/lib/archiveNotices";
import { branchStep, type BranchSnapshot } from "@/lib/branchStep";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { openInDefaultExternalApp, useExternalApps } from "@/lib/externalApps";
import { copyShareLink } from "@/lib/localSharing";
import { showPanelTab } from "@/lib/panelTab";
import { prepareNewSessionOverview } from "@/lib/newSessionOverview";
import { bucketSessions, isUnread, type DashboardSession } from "@/lib/dashboard";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { setSelectedAgent } from "@/lib/terminal";
import { editLocalSection, openSectionDialog, useLocalSections, type LocalSectionEdit } from "@/lib/localSections";
import { deriveSessionActionState, SESSION_GATED_SHORTCUT_IDS } from "@/lib/commandPaletteSessionActions";
import {
  buildSessionFilterChips,
  loadPaletteFilters,
  paletteFilterOwner,
  removePaletteFilter,
  savePaletteFilter,
  SESSION_STATUS_GROUPS,
  sessionMatchesFilterChip,
  sessionStatusBucket,
  setActivePaletteFilter,
  type AccountPaletteFilterState,
} from "@/lib/commandPaletteFilters";
import { currentSubview, popSubview, pushSubview, type PaletteSubview } from "@/lib/commandPaletteStack";
import { SessionFilterChips } from "./SessionFilterChips";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  AtSign,
  Bell,
  BookOpen,
  CornerDownRight,
  ExternalLink,
  EyeOff,
  FileDiff,
  GitCommitHorizontal,
  GitMerge,
  Link2,
  Pencil,
  RefreshCw,
  SquarePen,
  Wrench,
  BarChart3,
  Bot,
  Building,
  FlaskConical,
  CalendarClock,
  Check,
  CircleDot,
  Command as CommandIcon,
  FileText,
  Folder,
  FolderGit2,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  Gauge,
  GitBranch,
  GitPullRequest,
  HardDrive,
  Globe,
  Home,
  Info,
  KeyRound,
  Keyboard,
  LayoutGrid,
  MessageSquare,
  Mic,
  Moon,
  Network,
  PanelBottom,
  PanelLeft,
  Play,
  PanelRight,
  Palette,
  Plug,
  Search,
  Settings,
  ShieldCheck,
  Smartphone,
  Laptop,
  Sparkles,
  Sun,
  Terminal,
  User,
  Users,
  Workflow,
  Cloud,
  Monitor,
  type LucideIcon,
  Trash2,
  Server,
  ListChecks,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { HighlightedText } from "@/components/ui/HighlightedText";
import { SETTINGS_SECTIONS as SETTINGS_PAGES, settingsSectionOffered } from "@/lib/settingsSections";
import { searchSettings } from "@/lib/settingsSearch";
import { openQuickSetup } from "@/lib/quickSetup";
import { openConnectDialog } from "@/lib/outsideApps";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { requestProjectSettings } from "@/lib/projectAdded";
import type { SettingsSection } from "@/components/settings/settingsRegistry";
import { AgentMark } from "@/components/AgentMark";
import { ProjectGlyph } from "@/components/layout/ProjectRail";
import { cn } from "@/lib/cn";
import {
  indexPaletteItem,
  movePaletteSelection,
  orderPaletteItems,
  organizationSwitchQuery,
  ORGANIZATIONS_TAB,
  PALETTE_TABS,
  paletteScopeShows,
  palettePlaceholder,
  paletteTabOf,
  parseSmartInput,
  rankPaletteItems,
  searchPaletteIndex,
  sectionChoices,
  stepPaletteTab,
  buildCloudPaletteProjects,
  buildCloudPaletteSessions,
  buildCloudPaletteSessionTabs,
  buildMachinePaletteSessions,
  buildMachinePaletteSessionTabs,
  withCloudProjects,
  withCloudSessions,
  type MatchRange,
  type PaletteEntityBase,
  type PaletteMatch,
  type PaletteNavigationKey,
  type PaletteScope,
  type PaletteSessionTabItem,
  type SmartInput,
} from "@/lib/commandPalette";
import { api, errorMessage, files, gh, issues, type FileHit, type Issue, type PullRequest } from "@/lib/api";
import { openFile, unsavedFiles, unsavedWarning } from "@/lib/editors";
import { runShortcut, useHotkey } from "@/lib/hotkeys";
import { issuePromptWithComments, issueWorktreeName, pullRequestPrompt } from "@/lib/issueSession";
import { pipelineSettings, startPipeline, useSessionPipelines, withPipelines } from "@/lib/issuePipeline";
import { getPrefs, usePrefs } from "@/lib/prefs";
import { START_ACTIONS, type StartAction } from "@/lib/projectStart";
import { defaultLaunchForAgent, launchDefaults } from "@/lib/useSessionAgent";
import { ONLY_THIS_MAC, organizationName, organizationSwitchTargets, switchOrganization, useOrganizationVisibility } from "@/lib/organizationVisibility";
import { useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { readOrganizationRoster } from "@/lib/organizationRoster";
import { openOrganizationSettings } from "@/lib/settingsLinks";
import { parseCloudWorkspaceKey } from "@/types/target";
import { visiblePaletteSessions } from "@/lib/organizationSessions";
import {
  getPaletteIndex,
  openNewIssue,
  openNewTeam,
  openWorkspace,
  refreshWorkspaces,
  selectProjectInSidebar,
  selectSession,
  startCloudSessionIn,
  startSessionIn,
  upsertSession,
  useSessionStore,
} from "@/lib/sessions";
import { ORGANIZATION_SHORTCUTS, SHORTCUT_ACTIONS, actionAvailable, defaultBindings, isMac, joinKeycaps, keycaps, shortcutAction, useKeymap, type ShortcutAction } from "@/lib/shortcuts";
import { isCloudDashboardSession, openCloudSession, openCloudWorkspaceChat, useCloudDashboard } from "@/lib/cloudDashboard";
import { machineSessionStatus, useAllMachineSessions } from "@/lib/machineCatalog";
import { openMachineSession, useMachineDashboard } from "@/lib/machineDashboard";
import { selectSessionTab } from "@/lib/terminal";
import { openNewCloudWorkspace } from "@/components/cloud/NewCloudWorkspaceDialog";
import { useAccount } from "@/lib/account";
import { defaultOrgId, lastActivity, liveCloudOrgIds } from "@/lib/cloudCatalog";
import { useCloudProjectChoices } from "@/components/session/CloudNewSession";
import { mayStartCloudSessions } from "@/lib/multiOrg";
import { setStatusSettings, useStatusSelector } from "@/lib/status";
import { THEMES, setMode, setTheme, useTheme } from "@/lib/theme";
import { relativeTime } from "@/lib/time";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { openLinkIssue, openWorktreeCleanup } from "@/lib/dialogs";
import { openPairPhone } from "@/lib/pairing";
import type { Project, SessionEntry } from "@/types/session";
import { offersRunMenu, openPreview, startAction } from "@/components/session/RunMenu";
import { visibleActions } from "@/lib/repositoryActions";

const GROUP_CAPS: Record<string, number> = {
  smart: 5,
  sessions: 7,
  workspaces: 6,
  projects: 4,
  files: 8,
  "session-actions": 8,
  commands: 8,
  sections: 500,
  settings: 30,
  "settings-pages": 30,
  "settings-projects": 30,
};

/** Each Settings page's icon in the palette (design 07.05 gives every page its own). */
const SETTINGS_PAGE_ICONS: Record<SettingsSection, LucideIcon> = {
  account: User,
  devices: Smartphone,
  machines: Laptop,
  stats: BarChart3,
  general: Settings,
  notifications: Bell,
  appearance: Palette,
  agents: Bot,
  defaultModels: Sparkles,
  prompts: MessageSquare,
  swarm: Network,
  orchestrator: Workflow,
  environment: KeyRound,
  securitySandbox: ShieldCheck,
  mcp: Server,
  localVms: Monitor,
  transcription: Mic,
  integrations: Plug,
  git: GitBranch,
  projects: FolderPlus,
  repositories: FolderGit2,
  organizations: Users,
  storage: HardDrive,
  shortcuts: Keyboard,
  experimental: FlaskConical,
  advanced: Wrench,
  about: Info,
  conversations: MessageSquare,
  browser: Globe,
};

/**
 * The Actions list with nothing typed (design 07.04): the open session's actions
 * under its title, then the app's, each with the most used first. An action
 * named here leads its group in this order; the rest follow as the shortcut
 * registry lists them, and the app's housekeeping (updates, help, About) ends it.
 */
const SESSION_ACTIONS_FIRST = [
  "command:session:open-in-default",
  "command:shortcut:session.fixErrors",
  "command:session:open-pr",
  "command:session:mark-ready",
  "command:shortcut:git.createPr",
  "command:shortcut:git.merge",
  "command:shortcut:git.commitPush",
  "command:shortcut:panel.changes",
  "command:shortcut:git.pull",
  "command:shortcut:panel.pullRequests",
  "command:shortcut:session.linkIssue",
  "command:shortcut:session.copyLink",
  "command:local-section:move",
  "command:shortcut:session.archive",
  "command:shortcut:files.quickOpen",
  "command:shortcut:files.search",
];
const APP_ACTIONS_FIRST = [
  "command:shortcut:app.newSession",
  "command:local-section:create",
  "command:shortcut:app.addProject",
  "command:shortcut:app.automations",
  "command:new-team",
  "command:shortcut:app.startFrom",
  "command:new-issue",
  "command:shortcut:app.home",
  "command:shortcut:app.issues",
  "command:shortcut:app.agentDashboard",
  "command:shortcut:app.stats",
  "command:shortcut:app.skills",
  "command:shortcut:app.settings",
  "command:settings:search",
  "command:shortcut:app.shortcutCheatSheet",
  "command:shortcut:app.shortcuts",
  "command:shortcut:app.toggleSidebar",
  "command:shortcut:app.togglePanel",
  "command:shortcut:app.zenMode",
  "command:shortcut:app.nextAttention",
  "command:view-archived",
  "command:shortcut:nav.back",
  "command:shortcut:nav.forward",
];
const APP_ACTIONS_LAST = ["command:shortcut:app.checkUpdates", "command:open-changelog", "command:shortcut:app.reportIssue", "command:shortcut:app.about"];

/** A binding as one keycap (design 07.04): ⇧⌘X on the Mac, Ctrl+Shift+X elsewhere. */
const chordCap = (binding: string) => joinKeycaps(keycaps(binding));

interface CommandEntry extends PaletteEntityBase {
  group: "commands";
  icon: LucideIcon;
  /** The action is the open session's: listed under "This session", not under "App". */
  session?: boolean;
  /** The entry is a keyboard shortcut's action: it runs where the focus was. */
  shortcut?: boolean;
  /** The action's current keys, when it has any. */
  chord?: string;
  /** The entry narrows the palette instead of leaving it. */
  keepOpen?: boolean;
  run: () => void | Promise<void>;
}

interface FileEntry extends PaletteEntityBase {
  group: "files";
  hit: FileHit;
}

interface PaletteRow {
  /** Sidebar-equivalent live status for session rows (PRO-197). */
  sessionStatus?: StatusDescription;
  /** Unread dot matching sidebar (PRO-197). */
  unread?: boolean;
  /** Session identifier (e.g. linked issue ID like tx-24). */
  issueId?: string;
  /** Underlying session id for item actions (⌘E rename, ⌘⌫ archive/delete). */
  sessionId?: string;
  /** Cloud session key when this row belongs to a cloud session. */
  cloudKey?: string;
  /** Machine session key when this row belongs to a session on a paired machine. */
  machineKey?: string;
  /** Indented child row nested under a parent session on the Sessions tab. */
  nested?: boolean;
  id: string;
  kind: "session" | "session-tab" | "workspace" | "project" | "file" | "command" | "smart-session" | "smart-start" | "smart-workspace";
  primary: string;
  secondary: string;
  /** Wrap long secondary text onto multiple lines instead of clipping it on a single line. */
  wrapSecondary?: boolean;
  primaryRanges: MatchRange[];
  secondaryRanges: MatchRange[];
  chord?: string;
  organizationInitial?: string;
  current?: boolean;
  icon?: LucideIcon;
  agentId?: string;
  project?: Project;
  run: () => void | Promise<void>;
  restoreFocus?: boolean;
  closeBefore?: boolean;
  /**
   * One 36px line instead of a tile with two. "line" is an action (design 07.04): the label, a grey detail after
   * it, and its keys at the end. "page" is a Settings page (design 07.05): the title, and what it holds at the end.
   */
  layout?: "line" | "page";
  /** A section's emoji, drawn where the icon would be. */
  emoji?: string;
  /** Said in small type at the row's end, before the keys: a section's session count. */
  trailing?: string;
  /** The row has a check column, and this row's is ticked: the section the session is in. */
  checked?: boolean;
  /** While selected, the row shows the Enter keycap. */
  enterHint?: boolean;
  /** Destructive visual cue for confirmation rows. */
  destructive?: boolean;
}

interface PaletteGroup {
  id: string;
  /** The heading; none for a list that needs no name (the sections of Move to section). */
  label: string;
  /** Said after the heading in ordinary case: the open session's title. */
  labelDetail?: string;
  /** A hairline above the group, when another precedes it. */
  divider?: boolean;
  /** Said above the group in place of rows that are not there: no section matches. */
  note?: { title: string; detail: string };
  emptyText?: string;
  rows: PaletteRow[];
}

interface ResolvedWorkItem {
  project: Project;
  number: number;
  title: string;
  url: string;
  issue?: Issue;
  pullRequest?: PullRequest;
}

const START_ACTION_ICONS: Record<StartAction["id"], LucideIcon> = { local: FolderOpen, github: FolderGit2, quick: FolderPlus };

function shortcutIcon(shortcut: ShortcutAction): LucideIcon {
  const label = shortcut.label.toLowerCase();
  if (shortcut.id === "app.home") return Home;
  if (shortcut.id === "nav.back") return ArrowLeft;
  if (shortcut.id === "nav.forward") return ArrowRight;
  if (shortcut.id === "app.zenMode") return EyeOff;
  // Design 07.04 gives an action its own glyph where there is one; the keyboard is what is left.
  if (shortcut.id === "app.newSession" || shortcut.id === "app.startFrom") return SquarePen;
  if (shortcut.id === "app.about") return Info;
  if (shortcut.id === "app.checkUpdates") return RefreshCw;
  if (shortcut.id === "app.docs") return BookOpen;
  if (shortcut.id === "session.archive") return Archive;
  if (shortcut.id === "session.runAction") return Play;
  if (shortcut.id === "panel.changes") return FileDiff;
  if (shortcut.id === "panel.repository") return GitBranch;
  if (shortcut.id === "files.search" || shortcut.id === "files.replace" || shortcut.id === "files.find") return Search;
  if (label.includes("pull request")) return GitPullRequest;
  if (label.includes("check")) return Wrench;
  if (shortcut.id.startsWith("git.")) return GitBranch;
  if (label.includes("project")) return FolderGit2;
  if (label.includes("window") || label.includes("zoom") || label.includes("size") || label.includes("full screen")) return AppWindow;
  if (label.includes("session") || label === "send" || label.includes("chat")) return MessageSquare;
  if (label.includes("issue")) return CircleDot;
  if (label.includes("dashboard")) return LayoutGrid;
  if (label.includes("usage")) return BarChart3;
  if (label.includes("automation")) return CalendarClock;
  if (label.includes("skill")) return Sparkles;
  if (label.includes("setting")) return Settings;
  if (label.includes("sidebar")) return PanelLeft;
  if (label.includes("panel")) return PanelRight;
  if (label.includes("drawer")) return PanelBottom;
  if (label.includes("file") || label.includes("preview") || label.includes("save")) return FileText;
  if (label.includes("terminal")) return Terminal;
  if (label.includes("mention")) return AtSign;
  if (label.includes("palette")) return CommandIcon;
  return Keyboard;
}

function cleanPath(path: string): string {
  return path === "/" ? path : path.replace(/\/+$/, "");
}

function directory(path: string): string {
  const at = path.lastIndexOf("/");
  return at > 0 ? path.slice(0, at) : ".";
}

function insertComposerText(text: string): boolean {
  const active = document.activeElement;
  const textarea = active instanceof HTMLTextAreaElement && active.matches("[data-composer]")
    ? active
    : document.querySelector<HTMLTextAreaElement>("[data-composer]");
  if (!textarea) return false;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const next = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, next);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
  textarea.setSelectionRange(start + text.length, start + text.length);
  return true;
}

/** Run a shortcut's action from the palette, with the focus back where it was: by its action, so it works whatever its keys are, even none. */
function dispatchShortcut(action: ShortcutAction, previousFocus: HTMLElement | null): void {
  previousFocus?.isConnected && previousFocus.focus({ preventScroll: true });
  if (action.id === "composer.mention" || action.id === "composer.slashCommand") {
    insertComposerText(action.keys[0]);
    return;
  }
  if (action.id === "composer.newLine" && insertComposerText("\n")) return;
  runShortcut(action.id);
}

function githubRepoKey(value: string): string {
  return value.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "").toLowerCase();
}

function matchingWorkItemSessions(sessions: SessionEntry[], intent: SmartInput, project: Project | null): SessionEntry[] {
  if (intent.kind !== "github") return [];
  return sessions
    .filter((session) => {
      if (session.archived || !session.issue) return false;
      if (intent.url && session.issue.url.replace(/\/+$/, "") === intent.url) return true;
      return session.issue.provider === "github" && session.issue.identifier === `#${intent.number}` && (!project || session.projectPath === project.path);
    })
    .sort((a, b) => b.modified.localeCompare(a.modified));
}

function entityRow<T extends PaletteEntityBase>(
  match: PaletteMatch<T>,
  kind: PaletteRow["kind"],
  run: () => void | Promise<void>,
  extras: Partial<PaletteRow> = {},
): PaletteRow {
  return {
    id: match.item.id,
    kind,
    primary: match.item.primary,
    secondary: match.item.secondary,
    primaryRanges: match.primaryRanges,
    secondaryRanges: match.secondaryRanges,
    run,
    ...extras,
  };
}

export function CommandPalette({
  open,
  onOpenChange,
  onOpenSettings,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onCreated: (sessionId: string, tabId: string, text: string) => void;
}) {
  const store = useSessionStore();
  const { defaultApp: defaultExternalApp } = useExternalApps(open);
  const statusSettings = useStatusSelector((s) => s.settings);
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PaletteScope>("all");
  const deferredQuery = useDeferredValue(query);
  // Settings behind an Experimental switch are listed and found only while it is on; the list follows the switch.
  const switches = useExperimentalSettings();
  // Help › Show intro is listed only while the intro's switch is on (PRO-241).
  const introSlides = usePrefs().introSlides;
  const orchestratorRuns = switches?.orchestratorRuns === true;
  const localVmTasks = switches?.localVmTasks === true;
  const [fileHits, setFileHits] = useState<FileHit[]>([]);
  const [fileLoading, setFileLoading] = useState(false);
  // Sub-view stack (PRO-197): Move to section and archive/delete confirmation push/pop here.
  const [subviewStack, setSubviewStack] = useState<PaletteSubview[]>([]);
  const activeSubview = currentSubview(subviewStack);
  const moveIds = activeSubview?.kind === "move" ? activeSubview.sessionIds : null;
  const confirmRemoveId = activeSubview?.kind === "confirm-remove" ? activeSubview.sessionId : null;
  const movePending = useRef(false);
  const removePending = useRef(false);
  const { sections } = useLocalSections();
  const [renaming, setRenaming] = useState<{ sessionId: string; value: string; saving: boolean } | null>(null);
  const [selected, setSelected] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [repoByProject, setRepoByProject] = useState<Record<string, string>>({});
  const [reposLoading, setReposLoading] = useState(false);
  const [resolvedWorkItem, setResolvedWorkItem] = useState<ResolvedWorkItem | null>(null);
  const [workItemLoading, setWorkItemLoading] = useState(false);
  const [startingWorkItem, setStartingWorkItem] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipRestoreRef = useRef(false);
  const lookupRef = useRef<{ key: string; promise: Promise<ResolvedWorkItem> } | null>(null);

  const setOpen = useCallback((next: boolean) => {
    onOpenChange(next);
    if (!next && !skipRestoreRef.current) {
      requestAnimationFrame(() => previousFocusRef.current?.isConnected && previousFocusRef.current.focus({ preventScroll: true }));
    }
  }, [onOpenChange]);

  const enterSubview = useCallback((view: PaletteSubview) => {
    setSubviewStack((current) => pushSubview(current, view));
    setQuery("");
    setSelected(0);
    setError(null);
  }, []);

  const leaveSubview = useCallback(() => {
    setSubviewStack((current) => {
      const { stack, popped } = popSubview(current);
      if (popped && stack.length === 0) {
        setScope(popped.returnScope);
        setQuery(popped.returnQuery);
      } else {
        setQuery("");
      }
      return stack;
    });
    setError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const selectedSession = store.sessions.find((session) => session.id === store.selectedSessionId) ?? null;
  const activeProjectPath = selectedSession?.projectPath ?? store.selectedProject ?? store.lastProject ?? store.projects[0]?.path ?? null;
  const activeProject = store.projects.find((project) => project.path === activeProjectPath) ?? null;
  const preset = store.newSessionPreset;
  const presetRoot = preset?.projectPath === activeProject?.path ? (preset?.cwd ?? null) : null;
  const mainWorkspace = activeProject ? (store.workspaces[activeProject.path] ?? []).find((workspace) => workspace.isMain) : null;
  const fileRoot = selectedSession?.cwd ?? presetRoot ?? mainWorkspace?.path ?? activeProject?.path ?? null;
  const smartInput = useMemo(() => scope === "all" && !activeSubview ? parseSmartInput(query) : null, [query, scope, activeSubview]);

  useHotkey("escape", () => {
    if (!open) return false;
    if (renaming) {
      setRenaming(null);
      setError(null);
      requestAnimationFrame(() => inputRef.current?.focus());
      return true;
    }
    if (subviewStack.length > 0) {
      leaveSubview();
      return true;
    }
    skipRestoreRef.current = false;
    setOpen(false);
    return true;
  }, { enabled: open, global: true });

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setScope("all");
    setSubviewStack([]);
    setRenaming(null);
    setFileHits([]);
    setSelected(0);
    setExpanded({});
    setError(null);
    setResolvedWorkItem(null);
    setStartingWorkItem(false);
    skipRestoreRef.current = false;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    for (const project of store.projects) {
      if (!project.archived && !Object.hasOwn(store.workspaces, project.path)) void refreshWorkspaces(project.path);
    }
  }, [open, store.projects, store.workspaces]);

  useEffect(() => {
    if (!open || !store.projects.length) return;
    let live = true;
    setReposLoading(true);
    void Promise.all(
      store.projects.filter((project) => project.kind !== "folder").map(async (project) => [project.path, await issues.githubRepo(project.path).catch(() => null)] as const),
    ).then((entries) => {
      if (!live) return;
      setRepoByProject(Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => !!entry[1])));
      setReposLoading(false);
    });
    return () => {
      live = false;
    };
  }, [open, store.projects]);

  const smartProject = useMemo(() => {
    if (smartInput?.kind !== "github") return null;
    if (!smartInput.owner || !smartInput.repo) return activeProject?.kind === "folder" ? null : activeProject;
    const wanted = `${smartInput.owner}/${smartInput.repo}`.toLowerCase();
    return store.projects.find((project) => project.kind !== "folder" && githubRepoKey(repoByProject[project.path] ?? "") === wanted) ?? null;
  }, [activeProject, repoByProject, smartInput, store.projects]);

  const lookupWorkItem = useCallback(
    (intent: Extract<SmartInput, { kind: "github" }>, project: Project): Promise<ResolvedWorkItem> => {
      const key = `${project.path}:${intent.type}:${intent.number}`;
      if (lookupRef.current?.key === key) return lookupRef.current.promise;
      const promise = (intent.type === "issue"
        ? issues.details(project.path, "github", String(intent.number)).then((issue) => ({
            project,
            number: intent.number,
            title: issue.title,
            url: issue.url,
            issue,
          }))
        : gh.details(project.path, intent.number).then((pullRequest) => ({
            project,
            number: intent.number,
            title: pullRequest.title,
            url: pullRequest.url,
            pullRequest,
          }))) as Promise<ResolvedWorkItem>;
      lookupRef.current = { key, promise };
      return promise;
    },
    [],
  );

  useEffect(() => {
    setResolvedWorkItem(null);
    if (!open || smartInput?.kind !== "github" || !smartProject) {
      setWorkItemLoading(false);
      return;
    }
    let live = true;
    setWorkItemLoading(true);
    void lookupWorkItem(smartInput, smartProject)
      .then((item) => live && setResolvedWorkItem(item))
      .catch(() => live && setResolvedWorkItem(null))
      .finally(() => live && setWorkItemLoading(false));
    return () => {
      live = false;
    };
  }, [lookupWorkItem, open, smartInput, smartProject]);

  useEffect(() => {
    if (!open || scope !== "all" || !fileRoot || !deferredQuery.trim() || smartInput) {
      setFileHits([]);
      setFileLoading(false);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      setFileLoading(true);
      void files
        .search(fileRoot, deferredQuery.trim(), 80)
        .then((hits) => live && setFileHits(hits ?? []))
        .catch(() => live && setFileHits([]))
        .finally(() => live && setFileLoading(false));
    }, 45);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [deferredQuery, fileRoot, open, scope, smartInput]);

  const runAction = useCallback(
    (action: ShortcutAction) => dispatchShortcut(action, previousFocusRef.current),
    [],
  );
  const keymap = useKeymap();
  const privacy = useDataPrivacy();
  // Live row facts for local sessions so both session rows (PRO-197) and state-gated session actions (PRO-201) stay in sync with the sidebar.
  const localRowFacts = useSessionRowFacts(open ? store.sessions : []);
  const pipelines = useSessionPipelines();
  // Lightweight local branch snapshot for the open session's PR URL, failing check count and branch actions (PRO-201).
  const [branchSnapshot, setBranchSnapshot] = useState<BranchSnapshot | null>(null);
  useEffect(() => {
    if (!open || !selectedSession || store.selectedCloudWorkspace) {
      setBranchSnapshot(null);
      return;
    }
    let live = true;
    setBranchSnapshot(null);
    void branchStep
      .refresh(selectedSession.id, "local")
      .then((snap) => { if (live && snap?.sessionId === selectedSession.id) setBranchSnapshot(snap); })
      .catch(() => { if (live) setBranchSnapshot(null); });
    return () => { live = false; };
  }, [open, selectedSession?.id, store.selectedCloudWorkspace]);

  // What of the cloud this account is offered from here: its live organizations' sessions, and a new workspace in the default one.
  const { status: account } = useAccount();
  // A session's link is shared from an account: signed out, there is none to copy.
  const signedIn = account.state === "signed-in";
  const switchingEnabled = useOrganizationSwitchingEnabled();
  const switchTargets = useMemo(() => switchingEnabled ? organizationSwitchTargets(account) : [], [account, switchingEnabled, privacy.enabled]);
  const tabs = switchTargets.length ? [...PALETTE_TABS, ORGANIZATIONS_TAB] : PALETTE_TABS;
  useEffect(() => {
    if (!switchTargets.length && scope === "organizations") setScope("all");
  }, [scope, switchTargets.length]);
  const switchQuery = organizationSwitchQuery(deferredQuery);
  const organizationMode = switchTargets.length > 0 && (scope === "organizations" || (scope === "all" && switchQuery !== null));
  const [rosterCounts, setRosterCounts] = useState<{ account: typeof account; counts: Record<string, number> } | null>(null);
  useEffect(() => {
    if (!open || !organizationMode) return;
    let current = true;
    for (const { org } of switchTargets) {
      if (!org) continue;
      void readOrganizationRoster(org.id).then((roster) => {
        if (current) setRosterCounts((previous) => ({
          account,
          counts: { ...(previous?.account === account ? previous.counts : {}), [org.id]: roster.members.length },
        }));
      }).catch(() => {});
    }
    return () => { current = false; };
  }, [account, open, organizationMode, switchTargets]);
  const cloud = useMemo(() => {
    const live = liveCloudOrgIds(account);
    const defaultOrg = defaultOrgId(account);
    return {
      live: live.length > 0,
      mayCreate: !!defaultOrg && live.includes(defaultOrg) && mayStartCloudSessions(account, defaultOrg) === true,
      orgName: account.identity?.organization ?? "your default organization",
    };
  }, [account]);

  const commandEntries = useMemo<CommandEntry[]>(() => {
    const hasLocalSession = !!selectedSession && !store.selectedCloudWorkspace;
    const selectedSessionProject = hasLocalSession
      ? store.projects.find((project) => project.path === selectedSession.projectPath) ?? null
      : null;
    const sessionActionState = hasLocalSession
      ? deriveSessionActionState({
          session: selectedSession,
          project: selectedSessionProject,
          facts: localRowFacts[selectedSession.id] ?? selectedSession.rowStatus ?? null,
          branchSnapshot: branchSnapshot?.sessionId === selectedSession.id ? branchSnapshot : null,
          privacyEnabled: privacy.enabled,
        })
      : null;

    // Display labels aligned with design 07.02 / 07.04 while keeping original shortcut names searchable as keywords.
    const shortcutLabel = (shortcut: ShortcutAction): string => {
      if (shortcut.id === "app.shortcutCheatSheet") return "Keyboard shortcuts";
      if (shortcut.id === "app.shortcuts") return "Keyboard shortcuts settings";
      if (shortcut.id === "app.reportIssue") return "Send feedback";
      if (shortcut.id === "app.nextAttention") return "Go to next unread";
      return shortcut.label;
    };
    const shortcutKeywords = (shortcut: ShortcutAction): string[] => {
      const extra: string[] = [];
      if (shortcut.id === "app.addProject") extra.push("add repository");
      if (shortcut.id === "app.shortcutCheatSheet") extra.push("shortcut cheat sheet", "keybindings", "hotkeys");
      if (shortcut.id === "app.shortcuts") extra.push("keyboard shortcuts", "customize shortcuts", "edit shortcuts");
      if (shortcut.id === "app.reportIssue") extra.push("report an issue", "feedback", "bug", "github");
      if (shortcut.id === "app.nextAttention") extra.push("go to next session needing attention", "next attention", "unread", "needs you");
      // The names these pages had before, for people who still look for them.
      if (shortcut.id === "app.stats") extra.push("stats & usage", "statistics");
      if (shortcut.id === "app.agentDashboard") extra.push("dashboard", "agent dashboard");
      if (shortcut.id === "app.runView") extra.push("orchestrator", "orchestration");
      return extra;
    };

    // An action behind an Experimental switch that is off (Bots) is not offered.
    // When a local session is open, state-gated session actions replace the raw shortcut rows so inapplicable actions stay hidden (PRO-201).
    const shortcutEntries = SHORTCUT_ACTIONS
      .filter((shortcut) => actionAvailable(shortcut, switches) && (!hasLocalSession || !SESSION_GATED_SHORTCUT_IDS.has(shortcut.id)))
      .map((shortcut, index) =>
        indexPaletteItem({
          id: `command:shortcut:${shortcut.id}`,
          group: "commands" as const,
          primary: shortcutLabel(shortcut),
          // One line each: an action says more than its name only when it has something to say (design 07.04).
          secondary: shortcut.id === "app.home" ? "Open the welcome screen" : "",
          recentAt: SHORTCUT_ACTIONS.length - index,
          icon: shortcutIcon(shortcut),
          shortcut: true,
          session: shortcut.group !== "App" && shortcut.group !== "Navigation",
          chord: keymap[shortcut.id][0],
          run: () => runAction(shortcut),
        }, [...keymap[shortcut.id], `${shortcut.group} shortcut`, ...shortcutKeywords(shortcut)]),
      );

    // Context-aware, state-gated "This session" entries (PRO-201).
    const gatedSessionEntries: CommandEntry[] = [];
    if (hasLocalSession && sessionActionState) {
      const currentSession = selectedSession;
      if (!currentSession.worktreeRemoved && defaultExternalApp) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:session:open-in-default",
          group: "commands" as const,
          primary: `Open in ${defaultExternalApp.name}`,
          secondary: "",
          recentAt: 42,
          icon: ExternalLink,
          session: true,
          chord: "mod+o",
          run: () => { void openInDefaultExternalApp({ path: currentSession.cwd }); },
        }, ["open in", "editor", "ide", "terminal", defaultExternalApp.name, "external app"]));
      }
      if (sessionActionState.showChanges) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:panel.changes",
          group: "commands" as const,
          primary: "Show changes",
          secondary: "",
          recentAt: 40,
          icon: FileDiff,
          session: true,
          chord: keymap["panel.changes"][0],
          run: () => showPanelTab("changes"),
        }, [...keymap["panel.changes"], "Panel shortcut", "view changes", "diff", "changes"]));
      }
      if (sessionActionState.commit) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:git.commitPush",
          group: "commands" as const,
          primary: "Commit",
          secondary: "",
          recentAt: 39,
          icon: GitCommitHorizontal,
          shortcut: true,
          session: true,
          chord: keymap["git.commitPush"][0],
          run: () => runAction(shortcutAction("git.commitPush")),
        }, [...keymap["git.commitPush"], "Session shortcut", "commit and push", "git commit", "push"]));
      }
      if (sessionActionState.createPr) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:git.createPr",
          group: "commands" as const,
          primary: "Create PR",
          secondary: "",
          recentAt: 38,
          icon: GitPullRequest,
          shortcut: true,
          session: true,
          chord: keymap["git.createPr"][0],
          run: () => runAction(shortcutAction("git.createPr")),
        }, [...keymap["git.createPr"], "Session shortcut", "create pull request", "new pr"]));
      }
      if (sessionActionState.openPr) {
        const { number, url } = sessionActionState.openPr;
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:session:open-pr",
          group: "commands" as const,
          primary: `Open pull request #${number}`,
          secondary: "",
          recentAt: 38,
          icon: ExternalLink,
          session: true,
          run: () => {
            if (url) void openExternalWebUrl(url).catch(console.error);
            else showPanelTab("branch");
          },
        }, ["open pr", "view pull request", `pr #${number}`, "github"]));
      }
      if (sessionActionState.markReady) {
        const { number, url } = sessionActionState.markReady;
        const snap = branchSnapshot?.sessionId === currentSession.id ? branchSnapshot : null;
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:session:mark-ready",
          group: "commands" as const,
          primary: "Mark ready for review",
          secondary: `PR #${number}`,
          recentAt: 37,
          icon: GitPullRequest,
          session: true,
          run: async () => {
            try {
              if (snap && snap.actions.includes("markReady")) {
                const authority = await gh.checkAuthority();
                await branchStep.run(currentSession.id, { action: "markReady", expected: snap, authority });
              } else {
                await gh.ready(currentSession.cwd, number, url ?? undefined);
              }
            } catch (cause) {
              console.error("mark ready failed", cause);
            }
          },
        }, ["ready for review", "undraft", "draft pull request", `pr #${number}`]));
      }
      if (sessionActionState.fixFailingChecks) {
        const { number, failingCount } = sessionActionState.fixFailingChecks;
        const detail = failingCount && number
          ? `${failingCount} failing on #${number}`
          : failingCount
            ? `${failingCount} failing`
            : number
              ? `PR #${number}`
              : "";
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:session.fixErrors",
          group: "commands" as const,
          primary: "Fix failing checks",
          secondary: detail,
          recentAt: 41,
          icon: Wrench,
          shortcut: true,
          session: true,
          chord: keymap["session.fixErrors"][0],
          run: () => runAction(shortcutAction("session.fixErrors")),
        }, [...keymap["session.fixErrors"], "Session shortcut", "fix failing ci checks", "fix errors", "ci"]));
      }
      if (sessionActionState.mergePr) {
        const { number } = sessionActionState.mergePr;
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:git.merge",
          group: "commands" as const,
          primary: "Merge PR",
          secondary: `PR #${number}`,
          recentAt: 38,
          icon: GitMerge,
          shortcut: true,
          session: true,
          chord: keymap["git.merge"][0],
          run: () => runAction(shortcutAction("git.merge")),
        }, [...keymap["git.merge"], "Session shortcut", "merge pull request", "ship", `pr #${number}`]));
      }
      if (sessionActionState.linkIssue) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:session.linkIssue",
          group: "commands" as const,
          primary: "Link issue",
          secondary: "",
          recentAt: 27,
          icon: CircleDot,
          session: true,
          chord: keymap["session.linkIssue"][0],
          run: () => openLinkIssue(currentSession.id),
        }, [...keymap["session.linkIssue"], "Session shortcut", "link an issue to the session", "github issue", "linear"]));
      }
      if (sessionActionState.copyLink && signedIn) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:session.copyLink",
          group: "commands" as const,
          primary: "Copy link",
          secondary: "",
          recentAt: 26,
          icon: Link2,
          session: true,
          chord: keymap["session.copyLink"][0],
          run: () => { void copyShareLink(currentSession.id).catch(console.error); },
        }, [...keymap["session.copyLink"], "Session shortcut", "copy a link to the session", "share link", "url"]));
      }
      if (sessionActionState.archiveSession) {
        gatedSessionEntries.push(indexPaletteItem({
          id: "command:shortcut:session.archive",
          group: "commands" as const,
          primary: "Archive session",
          secondary: "",
          recentAt: 24,
          icon: Archive,
          session: true,
          chord: keymap["session.archive"][0],
          run: () => { void archiveWithUndo(currentSession.id).catch(console.error); },
        }, [...keymap["session.archive"], "Session shortcut", "archive"]));
      }
    }
    const inSection = selectedSession ? sections.find((section) => section.sessions.includes(selectedSession.id)) : undefined;
    const extras: CommandEntry[] = [
      indexPaletteItem({
        id: "command:open-changelog",
        group: "commands" as const,
        primary: "Open changelog",
        secondary: "",
        recentAt: 1,
        icon: BookOpen,
        run: () => onOpenSettings("about.changelog"),
      }, ["changelog", "what's new", "release notes", "releases"]),
      indexPaletteItem({
        id: "command:connect-app",
        group: "commands" as const,
        // It starts with the word people type, so it is the first result for it.
        primary: "MCP: use TerminalX in another app",
        secondary: "ChatGPT, Claude, Grok Bot, Cursor and others",
        recentAt: 13,
        icon: Plug,
        run: () => openConnectDialog(),
      }, ["mcp", "mcp server", "external mcp", "connector", "chatgpt", "codex", "claude", "claude desktop", "grok", "bot", "dots", "cursor", "connect an app", "remote control", "outside agent"]),
      indexPaletteItem({
        id: "command:view-archived",
        group: "commands" as const,
        primary: "View archived sessions",
        secondary: store.showArchived ? "Currently shown in sidebar" : "Show archived sessions in the sidebar",
        recentAt: 12,
        icon: Archive,
        run: () => setShowArchived(!store.showArchived),
      }, ["archived", "show archived", "archive"]),
      indexPaletteItem({
        id: "command:status-toggle",
        group: "commands" as const,
        primary: "Toggle status bar",
        secondary: statusSettings.visible ? "Currently shown" : "Currently hidden",
        recentAt: 20,
        icon: Gauge,
        run: () => void setStatusSettings({ visible: !statusSettings.visible }),
      }),
      // One row, for the way it is not shown now: the other would do nothing.
      indexPaletteItem({
        id: "command:usage-percent",
        group: "commands" as const,
        primary: statusSettings.percent === "used" ? "Show how much usage is left" : "Show how much usage is used",
        secondary: "In the status bar",
        recentAt: 19,
        icon: BarChart3,
        run: () => void setStatusSettings({ percent: statusSettings.percent === "used" ? "remaining" : "used" }),
      }, ["used remaining percent usage"]),
      indexPaletteItem({
        id: "command:setup-guide",
        group: "commands" as const,
        primary: "Set up TerminalX…",
        secondary: "Agents, a project, permissions and a first task",
        recentAt: 2,
        icon: ListChecks,
        run: openQuickSetup,
      }, ["setup guide quick setup onboarding first run install agent sign in permissions microphone"]),
      ...THEMES.filter((item) => item.id !== theme.theme).map((item, index) =>
        indexPaletteItem({
          id: `command:theme:${item.id}`,
          group: "commands" as const,
          primary: `Theme: ${item.name}`,
          secondary: "",
          recentAt: 10 - index,
          icon: Palette,
          run: () => setTheme(item.id),
        }),
      ),
      indexPaletteItem({ id: "command:mode:system", group: "commands" as const, primary: "Appearance: same as the system", secondary: theme.mode === "system" ? "Current" : "", recentAt: 5, icon: Palette, run: () => setMode("system") }),
      indexPaletteItem({ id: "command:mode:light", group: "commands" as const, primary: "Appearance: light", secondary: theme.mode === "light" ? "Current" : "", recentAt: 4, icon: Sun, run: () => setMode("light") }),
      indexPaletteItem({ id: "command:mode:dark", group: "commands" as const, primary: "Appearance: dark", secondary: theme.mode === "dark" ? "Current" : "", recentAt: 3, icon: Moon, run: () => setMode("dark") }),
      indexPaletteItem({ id: "command:settings:search", group: "commands" as const, primary: "Search settings…", secondary: "Find a setting by name and open it", recentAt: 2, icon: Settings, keepOpen: true, run: () => { setScope("settings"); setQuery(""); setSelected(0); } }, ["preferences options configure"]),
      indexPaletteItem({ id: "command:new-team", group: "commands" as const, primary: "New team", secondary: "Several agents share one task", recentAt: 2, icon: Network, run: () => openNewTeam() }, ["agent team swarm team mode several agents"]),
      indexPaletteItem({ id: "command:new-issue", group: "commands" as const, primary: "New issue…", secondary: "Create a GitHub or Linear issue for the project", recentAt: 2, icon: CircleDot, run: () => openNewIssue() }, ["issue create new bug feature github linear ticket"]),
      indexPaletteItem({ id: "command:pair-phone", group: "commands" as const, primary: "Pair a phone…", secondary: `Drive ${thisComputer}'s sessions from the TerminalX phone app`, recentAt: 2, icon: Smartphone, run: () => openPairPhone() }, ["phone iphone android mobile pair pairing device qr remote"]),
      indexPaletteItem({ id: "command:worktree-cleanup", group: "commands" as const, primary: "Clean up worktrees…", secondary: "Review and remove safe worktrees across open projects, here and on cloud VMs", recentAt: 2, icon: Trash2, run: () => openWorktreeCleanup() }, ["worktree workspace cleanup disk space remove delete prune"]),
      indexPaletteItem({ id: "command:local-section:create", group: "commands" as const, primary: "New section…", secondary: "Group sessions across local projects", recentAt: 2, icon: FolderPlus, run: () => openSectionDialog({ kind: "create" }) }, ["create sidebar local section"]),
      ...(selectedSession && !store.selectedCloudWorkspace ? [indexPaletteItem({ id: "command:local-section:move", group: "commands" as const, primary: "Move to section…", secondary: inSection ? `In ${inSection.name}` : "", recentAt: 3, icon: FolderInput, keepOpen: true, session: true, run: () => enterSubview({ kind: "move", sessionIds: [selectedSession.id], returnScope: "actions", returnQuery: "" }) }, [conversationTitle(selectedSession), "move session sidebar section"])] : []),
      // The start screen's three ways to a project, for after the first one exists.
      ...START_ACTIONS.map((action, index) =>
        indexPaletteItem({
          id: `command:add-project:${action.id}`,
          group: "commands" as const,
          primary: `Add a project: ${action.label}`,
          secondary: action.hint,
          recentAt: 3 - index,
          icon: START_ACTION_ICONS[action.id],
          // The palette is closed by then, so a failed folder picker has nowhere to be shown.
          run: () => Promise.resolve(action.run()).then(() => {}, (cause) => console.error("add project failed", cause)),
        }, ["add project new open clone create folder repository github quick start"]),
      ),
      indexPaletteItem({
        id: "command:cloud-vms",
        group: "commands" as const,
        primary: "Open cloud VMs",
        secondary: "Manage cloud VMs and open live interactive Linux desktops",
        recentAt: 2,
        icon: Cloud,
        run: () => openCloudVms(),
      }, ["cloud vm cloud workspace desktop browser novnc multiplayer fleet"]),
      // Narrows the palette to cloud sessions (by kind, not by the word "cloud"). Choosing one only selects it.
      ...(cloud.live
        ? [indexPaletteItem({ id: "command:cloud-go", group: "commands" as const, primary: "Go to cloud session…", secondary: "List the sessions in your organizations' cloud VMs", recentAt: 1, icon: Cloud, keepOpen: true, run: () => { setScope("cloud"); setQuery(""); setSelected(0); } }, ["cloud workspace session open"])]
        : []),
      // Creating a workspace is an owner's or admin's; nobody else is offered it.
      ...(cloud.mayCreate
        ? [indexPaletteItem({ id: "command:cloud-new-workspace", group: "commands" as const, primary: "New cloud VM…", secondary: `A new machine in ${cloud.orgName}: repositories, first prompt and price`, recentAt: 1, icon: Cloud, run: () => openNewCloudWorkspace() }, ["cloud workspace create vm"])]
        : []),
    ];
    // PRO-363: the open local session's project actions and preview URLs, as the header's Run menu and Open button list them.
    const runProject = selectedSession && !store.selectedCloudWorkspace ? store.projects.find((project) => project.path === selectedSession.projectPath) : undefined;
    const runVisible = runProject ? visibleActions(runProject.actions ?? []) : [];
    const runEntries: CommandEntry[] = selectedSession && offersRunMenu(selectedSession, runProject)
      ? [
          // ⌘R runs an action only when it is the only one; with several it opens the Run menu, which shows the key.
          ...runVisible.map((action, index) => indexPaletteItem({
            id: `command:run-action:${action.id}`, group: "commands" as const, primary: `Run ${action.name}`, secondary: action.command,
            recentAt: 30 - index, icon: Play, session: true, chord: runVisible.length === 1 ? keymap["session.runAction"][0] : undefined,
            run: () => startAction(selectedSession, action),
          }, ["run action start script"])),
          ...(runProject.previewUrls ?? []).map((preview, index) => indexPaletteItem({
            id: `command:open-preview:${preview.id}`, group: "commands" as const, primary: `Open ${preview.name}`, secondary: preview.url,
            recentAt: 28 - index, icon: Globe, session: true,
            run: () => openPreview(selectedSession, preview),
          }, ["open preview url browser"])),
        ]
      : [];
    return [...runEntries, ...gatedSessionEntries, ...shortcutEntries, ...extras];
  }, [sections, store.projects, store.showArchived, selectedSession, store.selectedCloudWorkspace, localRowFacts, branchSnapshot, privacy.enabled, signedIn, cloud.live, cloud.mayCreate, cloud.orgName, runAction, enterSubview, onOpenSettings, keymap, statusSettings.percent, statusSettings.visible, theme.mode, theme.theme, switches, introSlides]);

  const fileEntries = useMemo<FileEntry[]>(
    () => fileHits.map((hit, index) => indexPaletteItem({
      id: `file:${hit.path}`,
      group: "files" as const,
      primary: hit.name,
      secondary: directory(hit.path),
      recentAt: fileHits.length - index,
      hit,
    }, [hit.path])),
    [fileHits],
  );

  const openFileHit = useCallback(
    async (hit: FileHit) => {
      if (!fileRoot) return;
      let session = selectedSession;
      if (!session || cleanPath(session.cwd) !== cleanPath(fileRoot)) {
        // A quick chat has no project to open a workspace in; its own folder is the session on screen, handled above.
        if (!activeProject) return;
        session = await openWorkspace(activeProject.path, fileRoot);
      }
      openFile(session.id, fileRoot, hit.path);
    },
    [activeProject, fileRoot, selectedSession],
  );

  const startWorkItem = useCallback(async () => {
    if (smartInput?.kind !== "github" || !smartProject) return;
    const prefs = getPrefs();
    const preferred = launchDefaults(prefs);
    const harness = store.harnesses.find((item) => item.available && item.id === preferred.harness) ?? store.harnesses.find((item) => item.available);
    if (!harness) {
      setError("Install and sign in to an agent before starting this work.");
      return;
    }
    setStartingWorkItem(true);
    setError(null);
    try {
      const item = resolvedWorkItem ?? (await lookupWorkItem(smartInput, smartProject));
      // An issue's discussion is read before its session exists, so the first prompt is ready when the tab is.
      const issuePrompt = item.issue ? await issuePromptWithComments(item.project.path, item.issue) : null;
      const agentDefaults = defaultLaunchForAgent(harness.id, prefs);
      const identifier = `#${item.number}`;
      const session = await api.createSession({
        projectPath: item.project.path,
        title: `${identifier} ${item.title}`.slice(0, 80),
        useWorktree: true,
        ...(item.pullRequest ? { checkoutPr: item.number } : {}),
        worktreeName: issueWorktreeName(identifier, item.title),
        ...(item.issue ? { issue: { provider: "github" as const, id: item.issue.id, identifier, title: item.title, url: item.url } } : {}),
        tab: {
          harness: harness.id,
          model: agentDefaults.model,
          effort: agentDefaults.effort,
          permissionMode: prefs.lastMode,
        },
      });
      upsertSession(session);
      prepareNewSessionOverview(session.id);
      selectSession(session.id);
      skipRestoreRef.current = true;
      setOpen(false);
      const tab = session.tabs[0];
      if (tab) {
        let prompt = issuePrompt ?? pullRequestPrompt(item.pullRequest!);
        // An issue is carried on to a pull request and a review, with the
        // project's default for the merge. A pull request already is one.
        if (item.issue && pipelineSettings(item.project).enabled) {
          try {
            prompt = `${prompt}\n\n${(await startPipeline(session.id, tab.id, null)).authorBrief}`;
          } catch (cause) {
            console.error("issue pipeline did not start", cause);
          }
        }
        onCreated(session.id, tab.id, prompt);
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStartingWorkItem(false);
    }
  }, [lookupWorkItem, onCreated, resolvedWorkItem, setOpen, smartInput, smartProject, store.harnesses]);

  // Cloud sessions of every live organization sit among the sessions (PRO-23 CS-19).
  const cloudSessions = useCloudDashboard();
  // And those on paired machines, from what the sidebar and its count read. One that is also here is listed once, as the
  // local session, unless that one is archived.
  const pairedSessions = useMachineDashboard();
  const machineSessions = useMemo(() => {
    if (!pairedSessions.length) return pairedSessions;
    const here = new Set(store.sessions.filter((session) => !session.archived).map((session) => session.id));
    return pairedSessions.filter((session) => !here.has(session.sessionId));
  }, [pairedSessions, store.sessions]);
  const machineRows = useAllMachineSessions();
  const { visibleIds, selectedOrganization } = useOrganizationVisibility();
  const { organizationDisplay } = usePrefs();
  const currentOrganization = (organizationDisplay === "one" ? selectedOrganization : null) ?? switchTargets[0]?.id;
  // Saved filter chips on the Sessions tab, remembered per account (PRO-197).
  const filterOwner = paletteFilterOwner(account);
  const [filterState, setFilterState] = useState<AccountPaletteFilterState>(() => loadPaletteFilters(filterOwner));
  useEffect(() => {
    if (open) setFilterState(loadPaletteFilters(filterOwner));
  }, [filterOwner, open]);
  // And their projects among the projects, each named with its organization (a hidden organization's only when searched for, like its sessions).
  const cloudProjects = useCloudProjectChoices();
  const basePaletteIndex = useMemo(
    () => (open ? getPaletteIndex(store) : { sessions: [], tabs: [], workspaces: [], projects: [] }),
    [open, store.sessions, store.projects, store.workspaces, store.harnesses],
  );
  const hasQuery = deferredQuery.trim().length > 0;
  const paletteIndex = useMemo(() => {
    if (!open) return basePaletteIndex;
    const projects = cloudProjects
      .filter((org) => hasQuery || visibleIds.has(org.orgId))
      .flatMap((org) => org.projects.map((project) => ({
        ...project,
        orgName: org.orgName,
        workspaces: project.workspaces.map((node) => ({
          key: node.key,
          name: node.item.workspace.name,
          number: node.item.workspace.number,
          ownerName: node.item.workspace.ownerName ?? node.item.workspace.creator?.displayName ?? node.item.workspace.createdBy,
          lastActivity: lastActivity(node.item.workspace),
        })),
      })));
    const visibleCloud = visiblePaletteSessions(cloudSessions, visibleIds, hasQuery ? "1" : "");
    return withCloudProjects(
      withCloudSessions(
        basePaletteIndex,
        [...buildCloudPaletteSessions(visibleCloud, store.harnesses), ...buildMachinePaletteSessions(machineSessions, store.harnesses)],
        [...buildCloudPaletteSessionTabs(visibleCloud, store.harnesses), ...buildMachinePaletteSessionTabs(machineSessions, store.harnesses)],
      ),
      buildCloudPaletteProjects(projects),
    );
  }, [open, basePaletteIndex, cloudSessions, machineSessions, cloudProjects, store.harnesses, visibleIds, hasQuery]);

  const paletteTabsBySession = useMemo(() => {
    const map = new Map<string, PaletteSessionTabItem[]>();
    const allTabs = paletteIndex.tabs;
    if (!allTabs?.length) return map;
    for (let i = 0; i < allTabs.length; i++) {
      const tab = allTabs[i];
      let list = map.get(tab.sessionId);
      if (!list) {
        list = [];
        map.set(tab.sessionId, list);
      }
      list.push(tab);
    }
    return map;
  }, [paletteIndex.tabs]);

  const paletteSessionById = useMemo(
    () => new Map(paletteIndex.sessions.map((item) => [item.sessionId, item])),
    [paletteIndex.sessions],
  );

  const localSessionById = useMemo(() => new Map(store.sessions.map((session) => [session.id, session])), [store.sessions]);
  const cloudSessionByKey = useMemo(() => new Map(cloudSessions.map((session) => [session.key, session])), [cloudSessions]);
  const machineRowByKey = useMemo(() => new Map(machineRows.map((row) => [row.key as string, row])), [machineRows]);
  const projectByPath = useMemo(() => new Map(store.projects.map((project) => [project.path, project])), [store.projects]);

  const statusForSession = useCallback((sessionId: string, cloudKey?: string, machineKey?: string): StatusDescription => {
    if (machineKey) {
      // As the sidebar's row says it: a machine that is away keeps its saved branch and pull request.
      const row = machineRowByKey.get(machineKey);
      return sessionStatus(row?.rowStatus ?? { tabs: row ? [{ status: machineSessionStatus(row) }] : [] });
    }
    if (cloudKey) {
      const cloudEntry = cloudSessionByKey.get(cloudKey);
      if (cloudEntry) {
        return sessionStatus(cloudEntry.rowStatus ?? { tabs: cloudEntry.tabs.map((tab) => ({ status: tab.status })) });
      }
      return sessionStatus({ tabs: [] });
    }
    const localEntry = localSessionById.get(sessionId);
    if (!localEntry) return sessionStatus({ tabs: [] });
    return sessionStatus(localRowFacts[localEntry.id] ?? localEntry.rowStatus ?? localEntry);
  }, [cloudSessionByKey, machineRowByKey, localRowFacts, localSessionById]);

  const unreadForSession = useCallback((sessionId: string, cloudKey?: string, machineKey?: string): boolean => {
    if (machineKey) return machineRowByKey.get(machineKey)?.tabs.some((tab) => tab.unread) ?? false;
    if (cloudKey) {
      const cloudEntry = cloudSessionByKey.get(cloudKey);
      return cloudEntry ? isUnread(cloudEntry) : false;
    }
    const localEntry = localSessionById.get(sessionId);
    return localEntry ? isUnread(localEntry) : false;
  }, [cloudSessionByKey, machineRowByKey, localSessionById]);

  const openSessionTab = useCallback((tab: Pick<PaletteSessionTabItem, "sessionId" | "tabId" | "cloudKey" | "machineKey">) => {
    if (tab.machineKey) {
      openMachineSession(tab.machineKey);
      selectSessionTab(tab.machineKey, { kind: "agent", id: tab.tabId });
      return;
    }
    if (tab.cloudKey) {
      openCloudSession(tab.cloudKey, tab.tabId);
      return;
    }
    selectSession(tab.sessionId);
    setSelectedAgent(tab.sessionId, tab.tabId);
    void setActiveTab(tab.sessionId, tab.tabId);
  }, []);

  // Overview's own rule, as the sidebar's line uses it.
  const needsYouIds = useMemo(() => new Set(open ? bucketSessions(withPipelines<DashboardSession>([
    ...store.sessions.map((session) => ({ ...session, rowStatus: localRowFacts[session.id] ?? session.rowStatus })),
    ...cloudSessions,
    ...machineSessions,
  ], pipelines)).needs.map((session) => (isCloudDashboardSession(session) ? session.key : session.id)) : []), [open, store.sessions, localRowFacts, cloudSessions, machineSessions, pipelines]);

  const needsYouCount = useMemo(() => {
    if (!open) return 0;
    let count = 0;
    for (const item of paletteIndex.sessions) {
      if (item.archived) continue;
      if (needsYouIds.has(item.cloudKey ?? item.machineKey ?? item.sessionId)) count++;
    }
    return count;
  }, [open, paletteIndex.sessions, needsYouIds]);

  const sessionFilterChips = useMemo(
    () => buildSessionFilterChips(store.projects, filterState.saved, needsYouCount),
    [store.projects, filterState.saved, needsYouCount],
  );
  const activeSessionChipId = useMemo(
    () => (sessionFilterChips.some((chip) => chip.id === filterState.activeChipId) ? filterState.activeChipId : "all"),
    [filterState.activeChipId, sessionFilterChips],
  );

  // The open session's title: what "This session" is, and what Move to section moves.
  const sessionTitle = selectedSession ? conversationTitle(selectedSession) : null;
  const movedSession = moveIds?.length === 1 ? store.sessions.find((session) => session.id === moveIds[0]) : undefined;
  const moveTitle = !moveIds ? "" : moveIds.length > 1 ? `${moveIds.length} sessions` : movedSession ? conversationTitle(movedSession) : "this session";
  const confirmRemoveSession = confirmRemoveId ? store.sessions.find((session) => session.id === confirmRemoveId) ?? null : null;
  /** Save a section edit from the Move to section view: the palette closes when it is saved and says why when it is not. */
  const moveTo = useCallback(async (edit: LocalSectionEdit) => {
    if (movePending.current) return;
    movePending.current = true;
    setError(null);
    try {
      await editLocalSection(edit);
      setOpen(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      movePending.current = false;
    }
  }, [setOpen]);

  const runConfirmedRemoval = useCallback(async (action: () => Promise<void>) => {
    if (removePending.current) return;
    removePending.current = true;
    setError(null);
    try {
      await action();
      leaveSubview();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      removePending.current = false;
    }
  }, [leaveSubview]);

  const tabStatusSummary = (tab: PaletteSessionTabItem): string => {
    if (tab.status === "waiting") return "waiting on approval";
    if (tab.status === "in_progress") return "working";
    if (tab.status === "completed") return tab.turnFailed ? "failed" : "unread reply";
    return tab.modified ? `idle · ${relativeTime(tab.modified)}` : "idle";
  };

  // Only depend on the un-deferred `query` while the Move-to-section subview is active;
  // elsewhere `deferredQuery` drives filtering so typing avoids double recomputation per keystroke.
  const moveQuery = moveIds ? query : "";

  const orderedCommandEntries = useMemo(() => {
    const sessionEntries = sessionTitle ? commandEntries.filter((entry) => entry.session) : [];
    const appEntries = sessionTitle ? commandEntries.filter((entry) => !entry.session) : commandEntries;
    // The project's own Run and Open entries lead the session's actions, as they did the list.
    const projectActions = sessionEntries.filter((entry) => /^command:(run-action|open-preview):/.test(entry.id)).map((entry) => entry.id);
    return {
      sessionEntries: orderPaletteItems(sessionEntries, [...projectActions, ...SESSION_ACTIONS_FIRST]),
      appEntries: orderPaletteItems(
        [...appEntries.filter((entry) => !APP_ACTIONS_LAST.includes(entry.id)), ...APP_ACTIONS_LAST.flatMap((id) => appEntries.filter((entry) => entry.id === id))],
        APP_ACTIONS_FIRST,
      ),
    };
  }, [commandEntries, sessionTitle]);

  const groups = useMemo<PaletteGroup[]>(() => {
    if (confirmRemoveId) {
      const target = confirmRemoveSession;
      if (!target) return [{ id: "confirm-remove", label: "Session is no longer available", rows: [] }];
      const line = { kind: "command" as const, layout: "line" as const, primaryRanges: [], secondaryRanges: [], closeBefore: false };
      const unsaved = unsavedWarning(unsavedFiles(target.id));
      const deleteRow: PaletteRow = {
        ...line,
        ...(unsaved ? { layout: undefined, wrapSecondary: true } : {}),
        id: "palette:confirm-delete",
        primary: "Delete session permanently",
        secondary: unsaved ? `Remove transcript and attachments. ${unsaved}` : "Remove transcript and attachments",
        icon: Trash2,
        destructive: true,
        run: () => runConfirmedRemoval(() => deleteSession(target.id)),
      };
      const rows: PaletteRow[] = target.archived
        ? [
            {
              ...line,
              id: "palette:confirm-restore",
              primary: "Restore session",
              secondary: "Bring back to active sessions",
              icon: ArchiveRestore,
              run: () => runConfirmedRemoval(() => archiveSession(target.id, false)),
            },
            deleteRow,
            {
              ...line,
              id: "palette:confirm-cancel",
              primary: "Cancel",
              secondary: "Keep session as it is",
              icon: ArrowLeft,
              run: () => leaveSubview(),
            },
          ]
        : [
            {
              ...line,
              id: "palette:confirm-archive",
              primary: "Archive session",
              secondary: "Hide from active lists; transcript and workspace stay",
              icon: Archive,
              run: () => runConfirmedRemoval(() => archiveWithUndo(target.id)),
            },
            deleteRow,
            {
              ...line,
              id: "palette:confirm-cancel",
              primary: "Cancel",
              secondary: "Keep session as it is",
              icon: ArrowLeft,
              run: () => leaveSubview(),
            },
          ];
      return [{ id: "confirm-remove", label: `Confirm action · ${conversationTitle(target)}`, rows }];
    }
    if (moveIds) {
      // Its own small list, filtered as typed: not deferred, so the row under the cursor is never a stale one.
      const listed = new Set(store.sessions.filter((session) => !session.archived).map((session) => session.id));
      const { choices, createName } = sectionChoices(sections, moveIds, moveQuery, (id) => listed.has(id));
      const line = { kind: "command" as const, layout: "line" as const, primaryRanges: [], secondaryRanges: [], closeBefore: false };
      const sectionRows: PaletteRow[] = choices.map((choice) => ({
        ...line,
        id: `palette:section:${choice.section.id}`,
        primary: choice.section.name,
        secondary: "",
        primaryRanges: choice.nameRanges,
        icon: Folder,
        emoji: choice.section.emoji?.trim() || undefined,
        trailing: `${choice.count} ${choice.count === 1 ? "session" : "sessions"}`,
        checked: choice.current,
        // Already there: choosing it again changes nothing, so nothing is sent.
        run: () => (choice.current ? setOpen(false) : moveTo({ kind: "move", sessionIds: moveIds, sectionId: choice.section.id })),
      }));
      if (moveQuery.trim()) {
        return [
          { id: "sections", label: "", rows: sectionRows },
          {
            id: "section-actions",
            label: "",
            divider: true,
            ...(choices.length ? {} : { note: { title: "No matching sections", detail: `${sections.length} local ${sections.length === 1 ? "section" : "sections"}` } }),
            rows: createName ? [{
              ...line,
              id: "palette:section-create-named",
              primary: `New section “${createName}”`,
              secondary: `and move ${moveTitle} into it`,
              icon: FolderPlus,
              enterHint: true,
              run: () => moveTo({ kind: "create", name: createName, emoji: null, sessionIds: moveIds }),
            }] : [],
          },
        ];
      }
      const home = movedSession && movedSession.kind !== "quick" ? store.projects.find((project) => project.path === movedSession.projectPath)?.name : undefined;
      const inAny = sections.some((section) => section.sessions.some((id) => moveIds.includes(id)));
      return [
        { id: "sections", label: "", rows: sectionRows },
        {
          id: "section-actions",
          label: "",
          divider: true,
          rows: [
            // The name and emoji are asked for in the section dialog, which then moves the session into it.
            { ...line, id: "palette:section-create", primary: "New section…", secondary: "", icon: FolderPlus, closeBefore: undefined, run: () => openSectionDialog({ kind: "create", sessionIds: moveIds }) },
            ...(inAny ? [{
              ...line,
              id: "palette:section-remove",
              primary: "Remove from section",
              secondary: home ? `Back under ${home}` : "Back in the main list",
              icon: FolderMinus,
              run: () => moveTo({ kind: "move", sessionIds: moveIds, sectionId: null }),
            }] : []),
          ],
        },
      ];
    }
    const searched = hasQuery;
    const makeSessionRow = (match: PaletteMatch<typeof paletteIndex.sessions[number]>): PaletteRow => {
      const { cloudKey, machineKey } = match.item;
      const local = cloudKey || machineKey ? undefined : localSessionById.get(match.item.sessionId);
      const project = cloudKey || machineKey ? undefined : projectByPath.get(match.item.projectPath);
      const rowStatus = statusForSession(match.item.sessionId, cloudKey, machineKey);
      const unread = unreadForSession(match.item.sessionId, cloudKey, machineKey);
      return entityRow(
        { ...match, item: { ...match.item, secondary: `${match.item.secondary} · ${relativeTime(match.item.modified)}` } },
        "session",
        // A cloud session is selected, never woken (PRO-23 CS-19).
        () => (cloudKey ? openCloudSession(cloudKey) : machineKey ? openMachineSession(machineKey) : selectSession(match.item.sessionId)),
        {
          agentId: match.item.agentIds[0],
          sessionId: match.item.sessionId,
          cloudKey,
          machineKey,
          sessionStatus: rowStatus,
          unread,
          project,
          issueId: local?.issue?.identifier,
          ...(cloudKey ? { icon: Cloud } : {}),
        },
      );
    };
    const makeTabRow = (match: PaletteMatch<PaletteSessionTabItem>, nested = false): PaletteRow => ({
      id: match.item.id,
      kind: "session-tab",
      sessionId: match.item.sessionId,
      cloudKey: match.item.cloudKey,
      machineKey: match.item.machineKey,
      nested,
      primary: nested ? `${match.item.harnessName}${match.item.model ? ` · ${match.item.model}` : match.item.tabTitle !== match.item.harnessName ? ` · ${match.item.tabTitle}` : ""}` : match.item.primary,
      secondary: nested ? (match.item.tabTitle !== match.item.harnessName && match.item.model ? `${match.item.tabTitle} · ${tabStatusSummary(match.item)}` : tabStatusSummary(match.item)) : `${match.item.secondary} · ${tabStatusSummary(match.item)}`,
      primaryRanges: nested ? [] : match.primaryRanges,
      secondaryRanges: nested ? [] : match.secondaryRanges,
      agentId: match.item.harness,
      run: () => openSessionTab(match.item),
    });

    if (scope === "sessions" && !organizationMode) {
      // Sessions tab (PRO-197, screen 07.03): filtered by saved chip, grouped by status, with nested tab rows under each session.
      const sessionMatchesOnly = searched
        ? searchPaletteIndex({ sessions: paletteIndex.sessions, tabs: paletteIndex.tabs, workspaces: [], projects: [] }, deferredQuery)
        : null;
      const sessionPool = sessionMatchesOnly
        ? sessionMatchesOnly.sessions
        : rankPaletteItems(paletteIndex.sessions, "");
      const directMatchedSessionIds = new Set<string>();
      for (let i = 0; i < sessionPool.length; i++) directMatchedSessionIds.add(sessionPool[i].item.sessionId);
      const matchedTabsBySession = new Map<string, PaletteMatch<PaletteSessionTabItem>[]>();
      if (sessionMatchesOnly) {
        for (let i = 0; i < sessionMatchesOnly.tabs.length; i++) {
          const tabMatch = sessionMatchesOnly.tabs[i];
          let list = matchedTabsBySession.get(tabMatch.item.sessionId);
          if (!list) {
            list = [];
            matchedTabsBySession.set(tabMatch.item.sessionId, list);
          }
          list.push(tabMatch);
        }
      }
      // Include parent sessions whose tab matched the query even if the session title itself didn't.
      const extraFromTabs: PaletteMatch<typeof paletteIndex.sessions[number]>[] = [];
      if (searched) {
        for (const [sessionId] of matchedTabsBySession) {
          if (directMatchedSessionIds.has(sessionId)) continue;
          const item = paletteSessionById.get(sessionId);
          if (item) extraFromTabs.push({ item, score: 100, primaryRanges: [], secondaryRanges: [] });
        }
      }
      const combined = extraFromTabs.length ? [...sessionPool, ...extraFromTabs] : sessionPool;
      const byBucket = new Map<string, PaletteRow[]>();
      for (let i = 0; i < combined.length; i++) {
        const match = combined[i];
        const elsewhere = match.item.cloudKey ?? match.item.machineKey;
        const rowStatus = statusForSession(match.item.sessionId, match.item.cloudKey, match.item.machineKey);
        const local = elsewhere ? undefined : localSessionById.get(match.item.sessionId);
        const needsYou = needsYouIds.has(elsewhere ?? match.item.sessionId);
        const isMine = !elsewhere ? !local?.bot && !local?.botStarted : true;
        const passes = sessionMatchesFilterChip(
          {
            projectPath: match.item.projectPath,
            archived: match.item.archived,
            isLocal: !elsewhere,
            isMine,
            status: rowStatus,
            needsYou,
            searchText: `${match.item.primary} ${match.item.secondary}`,
          },
          activeSessionChipId,
          filterState.saved,
        );
        if (!passes) continue;
        const bucket = sessionStatusBucket(rowStatus, match.item.archived, needsYou);
        let bucketRows = byBucket.get(bucket);
        if (!bucketRows) {
          bucketRows = [];
          byBucket.set(bucket, bucketRows);
        }
        const childTabs = matchedTabsBySession.get(match.item.sessionId);
        if (searched && !directMatchedSessionIds.has(match.item.sessionId) && childTabs && childTabs.length > 0) {
          // Tab matched directly while session title did not: put the tab rows first so Enter opens the tab.
          for (let j = 0; j < childTabs.length; j++) bucketRows.push(makeTabRow(childTabs[j], false));
        } else {
          bucketRows.push(makeSessionRow(match));
          // Show nested tab rows under sessions (screen 07.03).
          if (!match.item.archived) {
            if (searched) {
              if (childTabs) {
                for (let j = 0; j < childTabs.length; j++) bucketRows.push(makeTabRow(childTabs[j], true));
              }
            } else {
              const sessionTabs = paletteTabsBySession.get(match.item.sessionId);
              if (sessionTabs) {
                for (let j = 0; j < sessionTabs.length; j++) {
                  bucketRows.push(makeTabRow({ item: sessionTabs[j], score: 0, primaryRanges: [], secondaryRanges: [] }, true));
                }
              }
            }
          }
        }
      }
      return SESSION_STATUS_GROUPS
        .map((group) => ({ id: `sessions-${group.id}`, label: group.label, rows: byBucket.get(group.id) ?? [] }))
        .filter((group) => group.rows.length > 0);
    }

    if (scope === "cloud" && !organizationMode) {
      const cloudMatches = searchPaletteIndex({ sessions: paletteIndex.sessions, tabs: [], workspaces: [], projects: [] }, deferredQuery);
      const cloudRows: PaletteRow[] = [];
      for (let i = 0; i < cloudMatches.sessions.length; i++) {
        const match = cloudMatches.sessions[i];
        if (match.item.cloudKey) cloudRows.push(makeSessionRow(match));
      }
      return [{ id: "sessions", label: "Cloud sessions", rows: cloudRows }];
    }

    // Settings are found by row (PRO-127): a row opens Settings on that row and
    // highlights it. With nothing typed, the pages are listed instead.
    const settingsMatches = searchSettings(deferredQuery);
    const settingsGroup: PaletteGroup = searched
      ? {
          id: "settings",
          label: "Settings",
          rows: settingsMatches.map((match) => {
            const page = `${match.sectionTitle} · `;
            return {
              id: `palette:setting:${match.id}`,
              kind: "command",
              primary: match.row.title,
              secondary: match.row.description ? `${page}${match.row.description}` : match.sectionTitle,
              primaryRanges: match.titleRanges,
              secondaryRanges: match.row.description
                ? match.descriptionRanges.map((range) => ({ start: range.start + page.length, end: range.end + page.length }))
                : [],
              icon: SETTINGS_PAGE_ICONS[match.section],
              run: () => onOpenSettings(match.id),
            };
          }),
        }
      : {
          id: "settings-pages",
          label: "Settings pages",
          rows: SETTINGS_PAGES.filter((page) => settingsSectionOffered(page.id)).map((page) => ({
            id: `palette:settings-page:${page.id}`,
            kind: "command",
            primary: page.title,
            secondary: page.description,
            primaryRanges: [],
            secondaryRanges: [],
            icon: SETTINGS_PAGE_ICONS[page.id],
            layout: "page",
            run: () => onOpenSettings(page.id),
          })),
        };
    // Under the pages, each project's own settings (design 07.05): the repositories Settings lists.
    const settingsProjectsGroup: PaletteGroup = {
      id: "settings-projects",
      label: "Projects",
      rows: store.projects.filter((project) => !project.archived).map((project) => ({
        id: `palette:settings-project:${project.path}`,
        kind: "command",
        primary: project.name,
        secondary: "Scripts, files to copy and workspace cleanup",
        primaryRanges: [],
        secondaryRanges: [],
        icon: FolderGit2,
        project,
        layout: "page",
        run: () => requestProjectSettings(project.path),
      })),
    };
    if (scope === "settings") return searched ? [settingsGroup] : [settingsGroup, settingsProjectsGroup];
    const entityMatches = searchPaletteIndex(paletteIndex, deferredQuery);
    // With an open session its actions are a group of their own, under its title; without one, every action is the app's.
    const sessionMatches = rankPaletteItems(orderedCommandEntries.sessionEntries, deferredQuery);
    const appMatches = rankPaletteItems(orderedCommandEntries.appEntries, deferredQuery);
    const rankedFiles = searched ? rankPaletteItems(fileEntries, deferredQuery) : [];
    const smartRows: PaletteRow[] = [];

    if (smartInput?.kind === "path") {
      const path = cleanPath(smartInput.path);
      const match = basePaletteIndex.workspaces
        .filter((item) => path === cleanPath(item.workspace.path) || path.startsWith(`${cleanPath(item.workspace.path)}/`))
        .sort((a, b) => b.workspace.path.length - a.workspace.path.length)[0];
      if (match) {
        smartRows.push({
          id: `smart:${match.id}`,
          kind: "smart-workspace",
          primary: `Open ${match.primary}`,
          secondary: `${match.projectName} · ${match.workspace.path}`,
          primaryRanges: [],
          secondaryRanges: [],
          run: () => void openWorkspace(match.projectPath, match.workspace.path),
        });
      }
    }

    if (smartInput?.kind === "github") {
      for (const session of matchingWorkItemSessions(store.sessions, smartInput, smartProject)) {
        smartRows.push({
          id: `smart:session:${session.id}`,
          kind: "smart-session",
          primary: `Open ${session.title}`,
          secondary: `${projectByPath.get(session.projectPath)?.name ?? session.projectPath} · active session`,
          primaryRanges: [],
          secondaryRanges: [],
          agentId: session.tabs[0]?.harness,
          run: () => selectSession(session.id),
        });
      }
      if (smartProject) {
        const kind = smartInput.type === "pull" ? "pull request" : "issue";
        smartRows.push({
          id: `smart:start:${smartProject.path}:${smartInput.type}:${smartInput.number}`,
          kind: "smart-start",
          primary: resolvedWorkItem ? `Start #${smartInput.number} ${resolvedWorkItem.title}` : `Start ${kind} #${smartInput.number}`,
          secondary: `${smartProject.name} · new worktree${workItemLoading ? " · looking up details…" : ""}`,
          primaryRanges: [],
          secondaryRanges: [],
          icon: smartInput.type === "issue" ? CircleDot : GitPullRequest,
          run: startWorkItem,
          closeBefore: false,
        });
      }
    }

    const sessionRows = entityMatches.sessions.map(makeSessionRow);
    // On All tab, combine matching sessions and tab-level matches (ranking strong tab title matches ahead so Enter opens the tab directly).
    const allSessionRows: PaletteRow[] = searched
      ? [
          ...entityMatches.sessions.map((match, index) => ({ score: match.score, recentAt: match.item.recentAt, row: sessionRows[index] })),
          ...entityMatches.tabs.map((match) => ({ score: match.score, recentAt: match.item.recentAt, row: makeTabRow(match, false) })),
        ]
          .sort((a, b) => a.score - b.score || b.recentAt - a.recentAt)
          .map((entry) => entry.row)
      : sessionRows;

    const workspaceRows = entityMatches.workspaces.map((match) => entityRow(match, "workspace", () => void openWorkspace(match.item.projectPath, match.item.workspace.path)));
    const projectRows = entityMatches.projects.map((match) => {
      const { project, cloudKey, cloudWorkspaceKey } = match.item;
      if (cloudWorkspaceKey) return entityRow(match, "workspace", () => openCloudWorkspaceChat(cloudWorkspaceKey), { icon: Cloud });
      // A cloud project opens its new-session form like a local one (a member's only focuses it); nothing is woken.
      if (cloudKey) return entityRow(match, "project", () => startCloudSessionIn(cloudKey), { icon: Cloud });
      return entityRow(match, "project", () => {
        selectProjectInSidebar(project!.path);
        startSessionIn(project!.path, null);
      }, { project });
    });
    const fileRows = rankedFiles.map((match) => entityRow(match, "file", () => void openFileHit(match.item.hit)));
    const commandRow = (match: PaletteMatch<CommandEntry>) => entityRow(match, "command", match.item.run, {
      ...(match.item.keepOpen ? { closeBefore: false } : {}),
      layout: "line",
      chord: match.item.chord,
      icon: match.item.icon,
      restoreFocus: !!match.item.shortcut,
    });

    if (organizationMode) {
      const organizationRows = switchTargets.flatMap(({ id, org }, position) => {
        const members = org && rosterCounts?.account === account ? rosterCounts.counts[id] : undefined;
        const entry = indexPaletteItem({
          id: `palette:organization:${id}`, group: "organizations",
          primary: org ? `Switch to ${organizationName(org)}` : `Only ${thisComputer}`,
          secondary: org ? (members === undefined ? "" : `${members} member${members === 1 ? "" : "s"}`) : "Local sessions, nothing shared",
          recentAt: 0,
        });
        const [match] = rankPaletteItems([entry], switchQuery ?? deferredQuery);
        if (!match) return [];
        const shortcut = ORGANIZATION_SHORTCUTS[position];
        return [entityRow(match, "command", () => { switchOrganization(id); }, {
          layout: "line",
          icon: Laptop,
          organizationInitial: org ? Array.from(organizationName(org).trim())[0]?.toLocaleUpperCase() : undefined,
          chord: shortcut && keymap[shortcut.id][0],
          current: id === currentOrganization,
          closeBefore: false,
        })];
      });
      const local = currentOrganization === ONLY_THIS_MAC;
      const scopedSessions = entityMatches.sessions.flatMap(({ item }, index) => {
        const workspace = item.cloudKey && parseCloudWorkspaceKey(item.cloudKey);
        return (local ? !item.cloudKey && !item.machineKey : workspace && workspace.orgId === currentOrganization) ? [sessionRows[index]] : [];
      });
      const currentOrg = switchTargets.find((target) => target.id === currentOrganization)?.org;
      const sessionLocation = currentOrg ? organizationName(currentOrg) : thisComputer;
      return [
        { id: "organizations", label: "Organizations", rows: organizationRows, emptyText: "No organizations match" },
        { id: "organization-actions", label: "Actions", rows: [
          {
            id: "palette:organizations:create", kind: "command", layout: "line", icon: Building,
            primary: "Create organization…", secondary: "", primaryRanges: [], secondaryRanges: [],
            run: () => onOpenSettings("organizations.create"),
          },
          {
            id: "palette:organizations:settings", kind: "command", layout: "line", icon: Settings,
            primary: "Organization settings", secondary: "", primaryRanges: [], secondaryRanges: [],
            run: () => { if (currentOrg) openOrganizationSettings(currentOrg.id); else onOpenSettings("organizations"); },
          },
        ] },
        {
          id: "sessions",
          label: searched ? `Results for “${deferredQuery.trim()}” in ${sessionLocation}` : `Sessions in ${sessionLocation}`,
          rows: scopedSessions,
          emptyText: local ? `No sessions on ${thisComputer} match` : "No sessions on the server match",
        },
      ];
    }
    // A strong settings match ("font") should beat a fuzzy command; an exact
    // command ("Home") should still win over incidental settings keywords.
    const commandGroups: PaletteGroup[] = [
      { id: "session-actions", label: "This session", labelDetail: sessionTitle ?? undefined, rows: sessionMatches.map(commandRow) },
      { id: "commands", label: "App", rows: appMatches.map(commandRow) },
    ];
    // “mcp” is how people look for connecting an app, and a project or its folder often has the word somewhere in its
    // name. Only a title that starts with it is more likely meant.
    const mcp = deferredQuery.trim().toLowerCase() === "mcp";
    const connectFirst = mcp && ![...entityMatches.sessions, ...entityMatches.workspaces, ...entityMatches.projects].some(({ item }) => item.primary.toLowerCase().startsWith("mcp"));
    const settingsFirst = searched && (settingsMatches[0]?.score ?? Infinity) < Math.min(sessionMatches[0]?.score ?? Infinity, appMatches[0]?.score ?? Infinity);
    const actionGroups = mcp ? [...commandGroups.reverse(), settingsGroup] : settingsFirst ? [settingsGroup, ...commandGroups] : [...commandGroups, settingsGroup];
    return [
      { id: "smart", label: "Smart input", rows: smartRows },
      ...(connectFirst ? actionGroups : []),
      { id: "sessions", label: searched ? "Sessions" : "Recent sessions", rows: allSessionRows },
      { id: "workspaces", label: searched ? "Workspaces" : "Recent workspaces", rows: workspaceRows },
      { id: "projects", label: searched ? "Projects" : "Recent projects", rows: projectRows },
      { id: "files", label: activeProject ? `Files · ${activeProject.name}` : "Files", rows: fileRows },
      ...(connectFirst ? [] : actionGroups),
    ].filter((group) => paletteScopeShows(scope, group.id));
  }, [confirmRemoveId, confirmRemoveSession, runConfirmedRemoval, leaveSubview, moveIds, movedSession, moveTitle, moveTo, sections, moveQuery, sessionTitle, setOpen, scope, onOpenSettings, activeProject, orderedCommandEntries, deferredQuery, hasQuery, fileEntries, openFileHit, resolvedWorkItem, smartInput, smartProject, startWorkItem, paletteIndex, paletteTabsBySession, paletteSessionById, basePaletteIndex, store.projects, store.sessions, workItemLoading, orchestratorRuns, localVmTasks, localSessionById, projectByPath, statusForSession, unreadForSession, openSessionTab, activeSessionChipId, filterState.saved, organizationMode, switchTargets, switchQuery, rosterCounts, account, currentOrganization, keymap, needsYouIds]);

  const renderedGroups = useMemo(() => {
    let offset = 0;
    return groups.flatMap((group) => {
      if (!group.rows.length && !group.note && !group.emptyText) return [];
      // The Actions, Sessions, and Organizations tabs show the full scrolled list; elsewhere a group shows its first few.
      const cap = expanded[group.id] || scope === "actions" || scope === "sessions" || group.id === "organizations" ? group.rows.length : (GROUP_CAPS[group.id] ?? 8);
      const sliced = group.rows.slice(0, cap);
      const more = group.rows.length - sliced.length;
      const rows: PaletteRow[] = more > 0
        ? [
            ...sliced,
            {
              id: `palette:more:${group.id}`,
              kind: "command",
              primary: `${more} more`,
              secondary: "",
              primaryRanges: [],
              secondaryRanges: [],
              closeBefore: false,
              run: () => setExpanded((current) => ({ ...current, [group.id]: true })),
            },
          ]
        : sliced;
      const rendered = { ...group, rows, offset, more };
      offset += rows.length;
      return rendered;
    });
  }, [expanded, groups, scope]);
  const selectableRows = useMemo(() => renderedGroups.flatMap((group) => group.rows), [renderedGroups]);

  useEffect(() => {
    // Move to section opens on the section the session is in, so Enter alone never takes it out of one (PRO-401).
    // The sections are read as they are when the view opens or the query changes, not followed.
    const current = moveIds && !query ? sectionChoices(sections, moveIds, "", () => true).choices.findIndex((choice) => choice.current) : -1;
    setSelected(Math.max(0, current));
    setExpanded((existing) => (Object.keys(existing).length ? {} : existing));
    listRef.current?.scrollTo(0, 0);
  }, [query, scope, moveIds]);

  useEffect(() => {
    // Clamp the row chosen last, not the one this render saw: the effect above may have just chosen one. Opening Move to
    // section from row 8 of the Actions list saw 8 here, past the view's six rows, and put the cursor on Remove from
    // section, the row Enter then ran (PRO-401).
    setSelected((current) => (current >= selectableRows.length ? Math.max(0, selectableRows.length - 1) : current));
  }, [selectableRows.length, selected]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const choose = useCallback(
    (row: PaletteRow) => {
      if (row.closeBefore === false) {
        void row.run();
        // A row clicked with the mouse took the focus, and may be gone now: typing and Enter stay with the search.
        inputRef.current?.focus();
        return;
      }
      skipRestoreRef.current = !row.restoreFocus;
      setOpen(false);
      requestAnimationFrame(() => void row.run());
    },
    [setOpen],
  );

  const subview = activeSubview?.kind ?? null;
  const activeRow = selectableRows[selected];
  const actionableSessionId = activeRow && (activeRow.kind === "session" || activeRow.kind === "session-tab") && activeRow.sessionId && !activeRow.cloudKey && !activeRow.machineKey
    ? activeRow.sessionId
    : null;

  const startInlineRename = useCallback((sessionId: string) => {
    const session = localSessionById.get(sessionId);
    if (!session) return;
    setError(null);
    setRenaming({ sessionId, value: conversationTitle(session), saving: false });
  }, [localSessionById]);

  const commitInlineRename = useCallback(async () => {
    if (!renaming || renaming.saving) return;
    const session = localSessionById.get(renaming.sessionId);
    const trimmed = renaming.value.trim();
    if (!session || !trimmed || trimmed === conversationTitle(session)) {
      setRenaming(null);
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    setRenaming((current) => (current ? { ...current, saving: true } : null));
    setError(null);
    try {
      await renameConversation(session, trimmed);
      setRenaming(null);
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch (cause) {
      setError(errorMessage(cause));
      setRenaming((current) => (current ? { ...current, saving: false } : null));
    }
  }, [localSessionById, renaming]);

  const cancelInlineRename = useCallback(() => {
    setRenaming(null);
    setError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const startConfirmRemove = useCallback((sessionId: string) => {
    if (!localSessionById.has(sessionId)) return;
    enterSubview({ kind: "confirm-remove", sessionId, returnScope: scope, returnQuery: query });
  }, [enterSubview, localSessionById, query, scope]);

  // Intercept ⌘E and ⌘⌫ at higher priority while palette is open so AppShell shortcuts (e.g. Toggle panel) never hijack them.
  useHotkey("mod+e", () => {
    if (!open || subview || renaming || !actionableSessionId) return false;
    startInlineRename(actionableSessionId);
    return true;
  }, { enabled: open && !subview && !renaming, global: true, priority: 10 });

  useHotkey("mod+backspace", () => {
    if (!open || subview || renaming || !actionableSessionId) return false;
    startConfirmRemove(actionableSessionId);
    return true;
  }, { enabled: open && !subview && !renaming, global: true, priority: 10 });

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !subview && !renaming && actionableSessionId) {
      if (event.key.toLowerCase() === "e") {
        event.preventDefault();
        event.stopPropagation();
        startInlineRename(actionableSessionId);
        return;
      }
      if (event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        startConfirmRemove(actionableSessionId);
        return;
      }
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      setSelected((current) => movePaletteSelection(current, selectableRows.length, event.key as PaletteNavigationKey));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = selectableRows[selected];
      if (row && !startingWorkItem) choose(row);
    } else if (event.key === "Backspace" && subview && !query) {
      leaveSubview();
    } else if (event.key === "Tab" && !subview && !event.altKey && !event.ctrlKey && !event.metaKey) {
      // Tab switches tabs (design 07.04); the query is kept.
      event.preventDefault();
      setScope(stepPaletteTab(paletteTabOf(scope), event.shiftKey ? -1 : 1, tabs));
    } else if (event.key === "Backspace" && scope !== "all" && !query) {
      // Backspace on an empty search returns to every group.
      setScope("all");
    }
  };

  const orgFooter = organizationMode && !subview;
  const defaultOrgChords = ORGANIZATION_SHORTCUTS.every(({ id }) => keymap[id][0] === defaultBindings(id)[0]);
  const orgChordHint = isMac ? "⌃1–⌃9" : "Ctrl+Alt+Shift+1–9";
  const searching = !organizationMode && (scope === "all" || scope === "cloud") && (fileLoading || workItemLoading || reposLoading);
  const tab = paletteTabOf(scope);
  const empty = !selectableRows.length && !searching;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[42.5rem]"
        overlayClassName="bg-(--scrim)"
        data-testid="command-palette-dialog"
        className={cn(
          "bottom-auto top-24 max-h-[min(40rem,calc(100dvh-8rem))] gap-0 overflow-hidden rounded-xl border-0 bg-popover p-0 shadow-[0_24px_80px_rgba(0,0,0,0.52),inset_0_0_0_0.5px_var(--border)]",
          orgFooter && "flex flex-col",
        )}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          requestAnimationFrame(() => inputRef.current?.focus());
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!skipRestoreRef.current && previousFocusRef.current?.isConnected) previousFocusRef.current.focus({ preventScroll: true });
        }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">Search sessions, workspaces, projects, files, settings, views and commands</DialogDescription>
        <div className="flex h-13 shrink-0 items-center gap-3 px-4">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder={subview === "move" ? "Search sections…" : subview === "confirm-remove" ? "Choose archive, delete or cancel…" : palettePlaceholder(scope)}
            aria-label="Command palette search"
            aria-controls="command-palette-results"
            aria-activedescendant={selectableRows[selected]?.id}
            {...NO_AUTOCORRECT_INPUT_PROPS}
            className="h-full min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-faint"
          />
          {searching && <ProcessingMark label="Searching" className="size-3.5 shrink-0 text-faint" />}
          <Keycap>{keycaps("escape")[0]}</Keycap>
        </div>

        {subview ? (
          <div className="flex h-10 shrink-0 items-center gap-2 px-3.5 text-body">
            <button
              type="button"
              className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-veil-strong px-2.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              onClick={leaveSubview}
            >
              <ArrowLeft className="size-3" aria-hidden />
              {subview === "confirm-remove" ? "Back" : "Back to actions"}
            </button>
            <span className="shrink-0 text-faint">
              {subview === "move" ? "Move" : "Remove"}
            </span>
            <span className="min-w-0 truncate text-foreground">
              {subview === "move"
                ? moveTitle
                : (confirmRemoveSession ? conversationTitle(confirmRemoveSession) : "this session")}
            </span>
            {subview === "move" && <span className="shrink-0 text-faint">to a section</span>}
          </div>
        ) : (
          <>
            <div role="tablist" aria-label="Search in" className={cn("flex h-10 shrink-0 items-center gap-1 px-3 pt-1.5 scrollbar-thin", switchTargets.length > 0 && "overflow-x-auto")}>
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  tabIndex={-1}
                  className={cn(
                    "flex h-7 shrink-0 items-center rounded-md px-2.5 text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    tab === item.id
                      ? "bg-(--control-hover) text-foreground"
                      : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                  )}
                  onClick={() => {
                    setScope(item.id);
                    inputRef.current?.focus();
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {scope === "sessions" && (
              <SessionFilterChips
                chips={sessionFilterChips}
                activeChipId={activeSessionChipId}
                query={query}
                onSelect={(chipId) => setFilterState(setActivePaletteFilter(filterOwner, chipId))}
                onSave={(label) => {
                  const { state } = savePaletteFilter(filterOwner, {
                    label,
                    query,
                    baseChipId: activeSessionChipId,
                  });
                  setFilterState(state);
                }}
                onRemove={(chipId) => setFilterState(removePaletteFilter(filterOwner, chipId))}
                onReturnFocus={() => inputRef.current?.focus()}
              />
            )}
          </>
        )}

        {error && <div role="alert" className="mx-3 mt-2 max-h-24 shrink-0 overflow-y-auto rounded-md bg-destructive/10 px-3 py-2 text-body text-destructive">{error}</div>}

        <div className="relative flex min-h-0 flex-auto flex-col overflow-hidden">
        <div ref={listRef} id="command-palette-results" role="listbox" aria-label="Results" className={cn(
          "min-h-0 flex-auto overflow-y-auto px-2 pb-5 scrollbar-thin",
          orgFooter ? "h-[23.75rem]" : "max-h-[min(28rem,calc(100dvh-16rem))]",
          subview && "pt-2",
        )}>
          {renderedGroups.map((group, at) => (
            <section key={group.id} role="group" {...(group.label ? { "aria-labelledby": `palette-group-${group.id}` } : { "aria-label": group.id === "sections" ? "Sections" : "More" })}>
              {group.note && (
                <div role="status" className="py-5 text-center">
                  <p className="text-support text-muted-foreground">{group.note.title}</p>
                  <p className="mt-0.5 text-support text-faint">{group.note.detail}</p>
                </div>
              )}
              {group.divider && (at > 0 || group.note) && group.rows.length > 0 && <div className="my-1.5 border-t border-hairline" />}
              {group.label && (
                <h2 id={`palette-group-${group.id}`} className="truncate px-3 pb-1.5 pt-3 text-body font-medium text-faint">
                  {group.label}
                  {group.labelDetail && <> · <span className="normal-case tracking-normal">{group.labelDetail}</span></>}
                </h2>
              )}
              {group.emptyText && !group.rows.length && (
                <p role="status" className="flex h-9 items-center gap-2 px-2.5 text-support text-faint">
                  <Search className="size-3.5 shrink-0" aria-hidden />
                  {group.emptyText}
                </p>
              )}
              {group.rows.map((row, index) => {
                const paletteIndex = group.offset + index;
                const isRenamingRow = !!renaming && row.kind === "session" && row.sessionId === renaming.sessionId;
                return (
                  <PaletteResultRow
                    key={row.id}
                    row={row}
                    index={paletteIndex}
                    selected={selected === paletteIndex}
                    busy={startingWorkItem && row.kind === "smart-start"}
                    renaming={isRenamingRow ? renaming : null}
                    onRenameChange={(value) => setRenaming((current) => (current ? { ...current, value } : null))}
                    onRenameCommit={() => void commitInlineRename()}
                    onRenameCancel={cancelInlineRename}
                    onHover={setSelected}
                    onSelect={choose}
                  />
                );
              })}
            </section>
          ))}
          {empty && (
            <div className="px-5 py-10 text-center">
              <p role="status" className="text-body text-muted-foreground">
                {scope === "settings"
                  ? `No settings match ${query.trim()}`
                  : scope === "sessions"
                    ? (query.trim() ? `No sessions match “${query.trim()}”` : "No sessions match this filter.")
                    : scope === "projects"
                      ? (query.trim() ? `No projects match “${query.trim()}”` : "No projects yet.")
                      : scope === "actions"
                        ? (query.trim() ? `No actions match “${query.trim()}”` : "No actions available.")
                        : query.trim()
                          ? `No results for “${query.trim()}”`
                          : "No results match this search."}
              </p>
              {scope === "all" && !subview && query.trim() ? (
                <button
                  type="button"
                  onClick={() => {
                    setScope("settings");
                    inputRef.current?.focus();
                  }}
                  className="tx-control mt-2 inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-support text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                >
                  Search settings instead
                </button>
              ) : scope === "all" && !subview ? (
                <p className="mt-1 text-support text-faint">Try a session, branch, project, file path, setting, issue, pull request or command.</p>
              ) : scope === "sessions" && !subview && activeSessionChipId !== "all" ? (
                <button
                  type="button"
                  onClick={() => {
                    setFilterState(setActivePaletteFilter(filterOwner, "all"));
                    inputRef.current?.focus();
                  }}
                  className="tx-control mt-2 inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-support text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                >
                  Show all sessions
                </button>
              ) : null}
            </div>
          )}
        </div>
        <div
          aria-hidden
          data-testid="command-palette-scroll-fade"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-[linear-gradient(to_bottom,transparent,var(--color-popover))]"
        />
        </div>

        <div className={cn("flex shrink-0 items-center px-4 text-support text-faint",
          orgFooter ? "min-h-10 flex-wrap gap-x-4 gap-y-1 py-2" : "min-h-10 flex-wrap gap-x-3 gap-y-1 py-1.5")}>
          {subview === "move" ? (
            // Design 07.13 and 07.14: what Enter does to the row under the cursor, and the way back.
            <>
              <span>{selectableRows[selected]?.id === "palette:section-create-named" ? "↵ create and move" : "↵ move"}</span>
              <span>{query ? "⌫ edits the query" : "⌫ on an empty query goes back"}</span>
              <span className="ml-auto">esc goes back</span>
            </>
          ) : orgFooter ? (
            <>
              <span>↵ {selectableRows[selected]?.current !== undefined ? "switch" : "open"}</span>
              <span>{defaultOrgChords ? `${orgChordHint} switch from anywhere` : "Organization shortcuts switch from anywhere"}</span>
              <span className="sm:ml-auto">Your open sessions keep running</span>
            </>
          ) : subview === "confirm-remove" ? (
            <>
              <span>↵ confirm</span>
              <span>⌫ on an empty query goes back</span>
              <span className="ml-auto">esc cancels</span>
            </>
          ) : (
            <>
              <span>↑↓ to move</span>
              <span>↵ to open</span>
              {(scope === "sessions" || actionableSessionId) && (
                <>
                  <span>{joinKeycaps(keycaps("mod+e"))} rename</span>
                  <span>{joinKeycaps(keycaps("mod+backspace"))} archive</span>
                </>
              )}
              {/* Design 07.05: with nothing typed, Settings lists only its pages. Elsewhere, what Tab does (design 07.04). */}
              <span className="ml-auto truncate">{scope === "settings" && !query.trim() ? "Type to search every setting, not only pages" : "Tab switches tabs"}</span>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Subtle keyboard shortcut cap for a command chord. */
function Keycap({ children }: { children: React.ReactNode }) {
  return <kbd className="shrink-0 rounded-md border border-hairline-strong bg-veil-card px-1.5 py-0.5 font-sans text-support font-medium leading-none text-muted-foreground shadow-[0_1px_0_var(--hairline)]">{children}</kbd>;
}

function PaletteResultRow({
  row,
  index,
  selected,
  busy,
  renaming,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  onHover,
  onSelect,
}: {
  row: PaletteRow;
  index: number;
  selected: boolean;
  busy: boolean;
  renaming: { sessionId: string; value: string; saving: boolean } | null;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  onHover: (index: number) => void;
  onSelect: (row: PaletteRow) => void;
}) {
  const renameInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!renaming) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renaming?.sessionId]);

  if (renaming) {
    return (
      <div
        id={row.id}
        role="option"
        aria-selected={selected}
        data-palette-index={index}
        className="flex w-full items-center gap-2.5 rounded-md bg-selected px-2.5 py-2 text-foreground shadow-button"
      >
        <Pencil className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <form
          className="flex min-w-0 flex-1 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            onRenameCommit();
          }}
        >
          <input
            ref={renameInputRef}
            type="text"
            aria-label="Rename session"
            value={renaming.value}
            disabled={renaming.saving}
            onChange={(event) => onRenameChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onRenameCancel();
              }
            }}
            className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-dense text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          />
          <span className="shrink-0 text-support text-faint">↵ save · esc cancel</span>
        </form>
      </div>
    );
  }
  if (row.id.startsWith("palette:more:")) {
    return (
      <button
        id={row.id}
        type="button"
        role="option"
        aria-selected={selected}
        data-palette-index={index}
        onMouseMove={() => onHover(index)}
        onFocus={() => onHover(index)}
        onClick={() => onSelect(row)}
        className={cn(
          "mt-1 flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-body outline-none",
          selected ? "bg-selected text-foreground shadow-button" : "text-faint hover:bg-veil-raised hover:text-foreground",
        )}
      >
        {row.primary}
      </button>
    );
  }
  if (row.kind === "session-tab" && row.nested) {
    return (
      <button
        id={row.id}
        type="button"
        role="option"
        aria-selected={selected}
        data-palette-index={index}
        data-nested-tab="true"
        onMouseMove={() => onHover(index)}
        onFocus={() => onHover(index)}
        onClick={() => onSelect(row)}
        className={cn(
          "flex h-8 w-full items-center gap-2 rounded-md pl-9 pr-2.5 text-left outline-none",
          selected ? "bg-selected text-foreground shadow-button" : "text-muted-foreground hover:bg-veil-raised",
        )}
      >
        <CornerDownRight className="size-3 shrink-0 text-faint" aria-hidden />
        {row.agentId && <AgentMark id={row.agentId} className="size-3.5 shrink-0" decorative />}
        <span className="min-w-0 truncate text-body text-foreground">
          <HighlightedText text={row.primary} ranges={row.primaryRanges} />
        </span>
        {row.secondary && (
          <span className="ml-auto shrink-0 truncate pl-2 text-support text-faint">
            <HighlightedText text={row.secondary} ranges={row.secondaryRanges} />
          </span>
        )}
      </button>
    );
  }
  const Icon = row.icon ?? (
    row.kind === "workspace" || row.kind === "smart-workspace" ? GitBranch
      : row.kind === "file" ? FileText
        : row.kind === "project" ? FolderOpen
          : row.kind === "smart-start" ? GitPullRequest
            : row.kind === "session" || row.kind === "smart-session" ? MessageSquare
              : Keyboard
  );
  return (
    <button
      id={row.id}
      type="button"
      role="option"
      aria-selected={selected}
      aria-current={row.current ? "true" : undefined}
      data-palette-index={index}
      onMouseMove={() => onHover(index)}
      onFocus={() => onHover(index)}
      onClick={() => onSelect(row)}
      className={cn(
        "flex w-full rounded-xl px-3 text-left outline-none transition-colors",
        row.wrapSecondary ? "items-start gap-3 py-2" : row.layout ? "h-9 items-center gap-2.5" : "items-center gap-3 py-2",
        selected ? "bg-(--control-hover) text-foreground" : "text-muted-foreground hover:bg-veil-raised",
      )}
    >
      {row.layout ? <>
        {row.current !== undefined ? (
          <span aria-hidden className={cn(
            "grid size-6 shrink-0 place-items-center rounded-lg text-support font-bold",
            row.current && row.organizationInitial ? "bg-accent text-accent-foreground" : "bg-veil-raised text-muted-foreground",
          )}>
            {row.organizationInitial ?? <Icon className="size-3.5" />}
          </span>
        ) : busy ? <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
          : row.emoji ? <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center text-dense leading-none">{row.emoji}</span>
            : row.project ? <ProjectGlyph project={row.project} size={14} />
              : <Icon className={cn("size-3.5 shrink-0", row.destructive ? "text-destructive" : "text-muted-foreground")} />}
        <span className={cn("min-w-0 truncate text-body", row.destructive ? "text-destructive" : "text-foreground", row.layout === "line" && "max-w-[70%] shrink-0")}>
          <HighlightedText text={row.primary} ranges={row.primaryRanges} />
        </span>
        {row.layout === "page" ? (
          <span className="ml-auto min-w-0 max-w-[60%] shrink truncate pl-3 text-right text-support text-faint">
            <HighlightedText text={row.secondary} ranges={row.secondaryRanges} />
          </span>
        ) : <>
          {row.secondary && (
            <span title={row.secondary} className="min-w-0 truncate text-support text-faint">
              <HighlightedText text={row.secondary} ranges={row.secondaryRanges} />
            </span>
          )}
          {row.current && <span className="shrink-0 text-support text-faint">{row.secondary && "· "}current</span>}
          <span className="ml-auto flex shrink-0 items-center gap-2 text-support text-faint">
            {row.trailing && <span className="font-mono">{row.trailing}</span>}
            {row.current && <Check aria-hidden className="size-3.5 text-foreground" />}
            {row.chord && <Keycap>{chordCap(row.chord)}</Keycap>}
            {row.enterHint && selected && <Keycap>↵</Keycap>}
            {row.checked !== undefined && (
              <span className="flex w-4 justify-center">{row.checked && <Check className="size-3.5 text-foreground" aria-label="Current section" />}</span>
            )}
          </span>
        </>}
      </> : row.kind === "session" ? <>
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          {row.sessionStatus ? <StatusMarkIcon status={row.sessionStatus} /> : row.agentId ? <AgentMark id={row.agentId} className="size-4" decorative /> : <Icon className="size-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-body font-medium text-foreground">
              <HighlightedText text={row.primary} ranges={row.primaryRanges} />
            </span>
            {row.issueId && <span className="shrink-0 font-mono text-support text-faint">{row.issueId}</span>}
            {row.unread && <span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-info" />}
          </span>
          <span className="block truncate text-support text-faint">
            <HighlightedText text={row.secondary} ranges={row.secondaryRanges} />
          </span>
        </span>
        {row.chord && <Keycap>{chordCap(row.chord)}</Keycap>}
      </> : <>
      <span className={cn("flex size-5 shrink-0 items-center justify-center", row.destructive ? "text-destructive" : "text-muted-foreground", row.wrapSecondary && "mt-1")}>
        {busy ? <ProcessingMark tone="current" decorative className="size-3.5" /> : row.agentId ? <AgentMark id={row.agentId} className="size-4" decorative /> : row.project ? <ProjectGlyph project={row.project} /> : <Icon className="size-4" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-body font-medium", row.destructive ? "text-destructive" : "text-foreground")}>
          <HighlightedText text={row.primary} ranges={row.primaryRanges} />
        </span>
        <span title={row.secondary} className={cn("block text-support text-faint", row.wrapSecondary ? "whitespace-normal wrap-anywhere" : "truncate")}>
          <HighlightedText text={row.secondary} ranges={row.secondaryRanges} />
        </span>
      </span>
      {row.chord && <Keycap>{chordCap(row.chord)}</Keycap>}
      </>}
    </button>
  );
}
