import { SettingsDescription } from "./SettingsDescription";
import { bindingText } from "@/lib/shortcuts";
import { SettingsLeaveBoundaryContext, SettingsLeaveGuardContext, useSettingsLeaveBoundary } from "./settingsLeaveGuard";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { settingsSectionOffered } from "@/lib/settingsSections";
import { useSharedSetupsOrg } from "@/lib/sharedSetups";
import { SettingsFileError } from "./SettingsFile";
import { useInvites } from "@/lib/myInvites";
import { CantSaveToast, OpenSettingsFileButton } from "./SettingSources";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  AppWindow,
  BarChart3,
  Bell,
  Bot,
  Building2,
  ChevronRight,
  FlaskConical,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Globe,
  HardDrive,
  Info,
  Keyboard,
  KeyRound,
  Laptop,
  MessageSquare,
  Mic,
  Monitor,
  Network,
  Palette,
  PanelLeft, PanelLeftFilled,
  Plug,
  Return,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Smartphone,
  Sparkles,
  UserRound,
  Wrench,
  X,
} from "@/icons";
import type { LucideIcon } from "lucide-react";
import { OrgMark } from "@/components/layout/OrgMark";
import { WindowControls } from "@/components/layout/WindowControls";
import { isMac } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { isEditable, openOverlays, useHotkey } from "@/lib/hotkeys";
import { openBotInspector, showBotRoleMemory } from "@/lib/botsPage";
import { openBot, useSessionStore } from "@/lib/sessions";
import { userFileKeys } from "@/lib/settingSources";
import {
  isRowLink,
  resolveSetting,
  settingById,
  SETTINGS_ROWS,
  SettingControlSlots,
  SETTINGS_SECTIONS,
  type SettingId,
  type SettingsSection,
} from "./settingsRegistry";
import { settingsSectionRenderers } from "./sectionRenderers";
import { SettingsHeaderSlotProvider } from "./settingsHeaderActions";
import { PROJECT_PAGES, projectPageForRow, projectPages, type ProjectPage } from "./RepositoriesTab";
import { ACTIONS_SUBTITLE } from "./RepositoryActionsPage";
import {
  ORGANIZATION_PAGES,
  ORGANIZATION_ROLE,
  organizationPageForRow,
  organizationPages,
  roleManagesOrganizationPage,
  type OrganizationPage,
} from "./OrganizationSettings";
import { OrganizationSwitcherDropdown } from "./OrganizationSwitcherDropdown";
import { BotsSettingsTab } from "./BotsSettingsTab";
import { BrowserSettingsTab } from "./BrowserSettingsTab";
import { ConversationsSettingsTab } from "./ConversationsSettingsTab";
import { GiveFeedbackSettingsTab } from "./GiveFeedbackSettingsTab";
import { AGENTS_SUBTITLE } from "./SettingsSections";
import { signIn, useAccount } from "@/lib/account";
import { phase2Ready } from "@/lib/phase2Readiness";
import { defaultOrgId } from "@/lib/cloudCatalog";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { organizationName } from "@/lib/organizationVisibility";
import { openCloudSetup } from "@/lib/cloudSetupFlow";
import { forgetAgentLoginsRequest, onOpenOrganizationSettings, takeOrganizationRequest } from "@/lib/settingsLinks";
import { issues } from "@/lib/api";
import { shortPath } from "@/lib/paths";
import type { OrganizationSummary } from "@/lib/api";
import type { Project } from "@/types/session";
import { HighlightedText } from "@/components/ui/HighlightedText";
import { movePaletteSelection, type PaletteNavigationKey } from "@/lib/commandPalette";
import { groupSettingsByPage, searchSettings, settingsSearchSummary, type SettingSearchMatch } from "@/lib/settingsSearch";

/** Primary tabs in the centered Settings modal left navigation rail. */
export type PrimarySettingsTab =
  | "general"
  | "application"
  | "appearance"
  | "shortcuts"
  | "notifications"
  | "models"
  | "environment"
  | "securitySandbox"
  | "browser"
  | "bots"
  | "project"
  | "conversations"
  | "feedback"
  | "account";

/** Legacy section names, primary tab names, and stable row ids are all accepted by every entry point. */
export type SettingsTab = SettingsSection | SettingId | PrimarySettingsTab;
export const DEFAULT_SETTINGS_TAB: SettingsTab = "general";

type DedicatedView = "browser" | "bots" | "conversations" | "feedback" | null;

export interface PrimarySettingsTabSpec {
  id: PrimarySettingsTab;
  label: string;
  icon: LucideIcon;
  defaultSection: SettingsSection;
  dedicated?: Exclude<DedicatedView, null>;
  sections: readonly SettingsSection[];
}

export const PRIMARY_SETTINGS_TABS: readonly PrimarySettingsTabSpec[] = [
  { id: "general", label: "General", icon: Settings, defaultSection: "general", sections: ["general", "experimental", "advanced"] },
  { id: "application", label: "Application", icon: AppWindow, defaultSection: "about", sections: ["about", "machines", "devices", "storage"] },
  { id: "appearance", label: "Appearance", icon: Palette, defaultSection: "appearance", sections: ["appearance"] },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard, defaultSection: "shortcuts", sections: ["shortcuts"] },
  { id: "notifications", label: "Notifications", icon: Bell, defaultSection: "notifications", sections: ["notifications"] },
  { id: "models", label: "Models", icon: Sparkles, defaultSection: "agents", sections: ["agents", "defaultModels", "swarm", "stats", "transcription", "mcp", "orchestrator", "localVms"] },
  { id: "environment", label: "Environment", icon: KeyRound, defaultSection: "environment", sections: ["environment"] },
  { id: "securitySandbox", label: "Security & Sandbox", icon: ShieldCheck, defaultSection: "securitySandbox", sections: ["securitySandbox"] },
  { id: "browser", label: "Browser", icon: Globe, defaultSection: "general", dedicated: "browser", sections: [] },
  { id: "bots", label: "Bots", icon: Bot, defaultSection: "general", dedicated: "bots", sections: [] },
  { id: "project", label: "Project", icon: FolderGit2, defaultSection: "repositories", sections: ["repositories", "git", "projects"] },
  { id: "conversations", label: "Conversations", icon: MessageSquare, defaultSection: "general", dedicated: "conversations", sections: ["prompts"] },
  { id: "feedback", label: "Give Feedback", icon: MessageSquare, defaultSection: "general", dedicated: "feedback", sections: [] },
  { id: "account", label: "Account", icon: UserRound, defaultSection: "account", sections: ["account", "integrations", "organizations"] },
];

const DEDICATED_COPY: Record<Exclude<DedicatedView, null>, { title: string; subtitle?: string }> = {
  browser: {
    title: "Browser",
    subtitle: "Built-in browser runtime, website link routing, link actions, and preview defaults.",
  },
  bots: {
    title: "Bots",
    subtitle: "Your AI teammate with a name, memory and automations.",
  },
  conversations: {
    title: "Conversations",
    subtitle: "Defaults for standalone and project conversations, transcript layout, and worktree behavior.",
  },
  feedback: {
    title: "Give Feedback",
  },
};

const SUBTAB_LABELS: Partial<Record<SettingsSection, string>> = {
  about: "Updates & About",
  machines: "Machines & SSH",
  agents: "Agents",
  swarm: "Swarm",
  defaultModels: "Default models",
  stats: "Stats & usage",
  transcription: "Voice",
  repositories: "Projects",
  git: "Git defaults",
  projects: "Templates",
  integrations: "Connections",
  organizations: "Organizations",
  prompts: "Action prompts",
};

/** Each section's icon (used in search results and sub-tabs). */
const SECTION_ICONS: Record<SettingsSection, LucideIcon> = {
  account: UserRound,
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
  orchestrator: Network,
  environment: KeyRound,
  securitySandbox: ShieldCheck,
  mcp: Server,
  localVms: Monitor,
  transcription: Mic,
  integrations: Plug,
  git: GitBranch,
  projects: FolderPlus,
  repositories: FolderGit2,
  organizations: Building2,
  storage: HardDrive,
  shortcuts: Keyboard,
  experimental: FlaskConical,
  advanced: Wrench,
  about: Info,
};

function primaryTabForSection(section: SettingsSection): PrimarySettingsTab {
  return PRIMARY_SETTINGS_TABS.find((tab) => tab.sections.includes(section))?.id ?? "general";
}

function isPrimarySettingsTab(value: unknown): value is PrimarySettingsTab {
  return typeof value === "string" && PRIMARY_SETTINGS_TABS.some((tab) => tab.id === value);
}

function resolveInitialTab(initialTab: SettingsTab): {
  primaryTab: PrimarySettingsTab;
  section: SettingsSection;
  dedicated: DedicatedView;
  target: string | null;
  scope: "user" | "repository" | "organization";
} {
  if (isPrimarySettingsTab(initialTab) && !(initialTab in SETTINGS_SECTIONS)) {
    const spec = PRIMARY_SETTINGS_TABS.find((tab) => tab.id === initialTab)!;
    return {
      primaryTab: spec.id,
      section: spec.defaultSection,
      dedicated: spec.dedicated ?? null,
      target: null,
      scope: "user",
    };
  }
  const resolved = resolveSetting(initialTab);
  return {
    primaryTab: primaryTabForSection(resolved.section),
    section: resolved.section,
    dedicated: null,
    target: isRowLink(initialTab) ? resolved.id : null,
    scope: resolved.scope,
  };
}

/** How long a row opened from search or a link stays marked before it fades, and how long the fade takes. */
export const SETTING_HIGHLIGHT_HOLD_MS = 1200;
export const SETTING_HIGHLIGHT_FADE_MS = 700;

/**
 * Pages mounted, hidden, while a search lists their rows, so those rows bring their live control into the result.
 * Only pages whose mount reads local settings and nothing more: a page that scans disk or the network on mount
 * (Storage's leftover scan, Agents' install checks, Account, Machines…) is not started by typing a query.
 */
const LIVE_CONTROL_SECTIONS: ReadonlySet<SettingsSection> = new Set<SettingsSection>(["general", "notifications", "appearance", "swarm", "orchestrator", "experimental"]);

/** The row kept at a user-file key, for the Can't save toast to name. */
const userKeySettingTitle = (key: string) => SETTINGS_ROWS.find((row) => row.layout !== "content" && userFileKeys(row.storage.location).includes(key))?.title;

interface Destination {
  path?: string;
  row?: SettingId;
  page?: ProjectPage;
  organization?: string;
  organizationPage?: OrganizationPage;
  dedicated?: DedicatedView;
  primaryTab?: PrimarySettingsTab;
}

const MAIN_SETTINGS_TAB_IDS: readonly PrimarySettingsTab[] = [
  "general",
  "application",
  "appearance",
  "shortcuts",
  "notifications",
  "models",
  "environment",
  "securitySandbox",
  "browser",
  "bots",
];

const navSectionHeadingClass = "px-2.5 pb-1.5 text-2xs font-semibold uppercase tracking-[0.06em] text-faint";

const navClass = (selected: boolean) => cn(
  "flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
  selected
    ? "bg-selected font-medium text-foreground"
    : "text-foreground/85 hover:bg-surface-hover hover:text-foreground",
);

const projectNavClass = (selected: boolean) => cn(
  "flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
  selected
    ? "bg-selected font-medium text-foreground"
    : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
);

const subTabClass = (active: boolean) => cn(
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
  active
    ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
    : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
);

function InviteBadge({ count, className }: { count: number; className?: string }) {
  if (!count) return null;
  return <span className={cn("tx-status-pill tx-pill-error shrink-0 text-2xs tabular-nums", className)}>{count} invite{count === 1 ? "" : "s"}</span>;
}

/** The listbox option id of a search result. */
const resultId = (id: string) => `settings-result-${id}`;

export function SettingsPage({ onBack, initialTab = DEFAULT_SETTINGS_TAB, initialProjectPath, openRequest = 0, onOpenSkills }: {
  onBack: () => void;
  initialTab?: SettingsTab;
  /** The repository instance for a repository-scoped row link. */
  initialProjectPath?: string;
  /** Repeated requests return to the requested row even after navigation within Settings. */
  openRequest?: number;
  onOpenSkills?: () => void;
}) {
  const localBoundary = useSettingsLeaveBoundary();
  const { guards: leaveGuards, warning: leaveWarning, canLeave } = useContext(SettingsLeaveBoundaryContext) ?? localBoundary;
  const close = () => { if (canLeave()) onBack(); };
  const initial = resolveInitialTab(initialTab);
  const [primaryTab, setPrimaryTab] = useState<PrimarySettingsTab>(initial.primaryTab);
  const [section, setSection] = useState<SettingsSection>(initial.section);
  const [dedicated, setDedicated] = useState<DedicatedView>(initial.dedicated);
  const [projectPath, setProjectPath] = useState<string | undefined>(initial.section === "repositories" ? initialProjectPath : undefined);
  const [target, setTarget] = useState<string | null>(() => initial.target);
  const [projectPage, setProjectPage] = useState<ProjectPage | null>(null);
  const [organizationId, setOrganizationId] = useState<string | undefined>(undefined);
  const [organizationPage, setOrganizationPage] = useState<OrganizationPage | null>(null);

  const content = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [narrowSearchOpen, setNarrowSearchOpen] = useState(false);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  useEffect(() => {
    if (dedicated !== "bots") setSelectedBotId(null);
  }, [dedicated]);
  const [narrowNavOpen, setNarrowNavOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [selectionRequest, setSelectionRequest] = useState(0);

  const switches = useExperimentalSettings();
  const orchestratorRuns = switches?.orchestratorRuns === true;
  const localVmTasks = switches?.localVmTasks === true;
  const sharedSetups = useSharedSetupsOrg() !== null;
  const offered = useCallback(
    (key: string) => settingsSectionOffered(key as Parameters<typeof settingsSectionOffered>[0]),
    [orchestratorRuns, localVmTasks, sharedSetups],
  );

  const { status: account } = useAccount();
  const privacy = useDataPrivacy().enabled;
  const activeOrganizationId = defaultOrgId(account);
  const memberships: readonly OrganizationSummary[] = !privacy && account.state === "signed-in" ? (account.organizations ?? []) : [];
  const invites = useInvites();
  const pendingInvites = !privacy && invites.enabled ? invites.invites.filter((invite) => !invite.expired && invite.expiresAt > Date.now()).length : 0;
  const organization = section === "organizations" && organizationId ? memberships.find((candidate) => candidate.id === organizationId) : undefined;
  const searchOrganization = organization ?? memberships.find((candidate) => candidate.id === activeOrganizationId);
  const searchRole = searchOrganization?.role;
  const searchBilling = !!searchOrganization && phase2Ready(account, searchOrganization.id, "desktopBilling");

  const pages = useMemo(() => groupSettingsByPage(searchSettings(query).filter((match) =>
    (match.id !== "organizations.billing" || searchBilling)
    && (match.row.section !== "organizations" || match.row.scope !== "organization" || !searchRole || roleManagesOrganizationPage(searchRole, organizationPageForRow(match.id))),
  )), [query, orchestratorRuns, localVmTasks, searchRole, searchBilling, sharedSetups]);
  const results = useMemo(() => pages.flatMap((page) => page.matches), [pages]);
  const searching = !!query.trim();

  const [slots, setSlots] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map());
  const slotRefs = useRef(new Map<string, (element: HTMLElement | null) => void>());
  const slotRef = (id: string) => {
    let ref = slotRefs.current.get(id);
    if (!ref) {
      ref = (element) => setSlots((current) => {
        if ((current.get(id) ?? null) === element) return current;
        const next = new Map(current);
        if (element) next.set(id, element); else next.delete(id);
        return next;
      });
      slotRefs.current.set(id, ref);
    }
    return ref;
  };

  const highlight = useRef<{ row: HTMLElement; timers: number[] } | null>(null);
  const clearHighlight = useCallback(() => {
    const current = highlight.current;
    if (!current) return;
    current.timers.forEach((timer) => window.clearTimeout(timer));
    delete current.row.dataset.settingHighlight;
    highlight.current = null;
  }, []);

  const highlightRow = useCallback((row: HTMLElement) => {
    clearHighlight();
    row.dataset.settingHighlight = "on";
    const timers = [
      window.setTimeout(() => { row.dataset.settingHighlight = "fading"; }, SETTING_HIGHLIGHT_HOLD_MS),
      window.setTimeout(() => { if (highlight.current?.row === row) { delete row.dataset.settingHighlight; highlight.current = null; } }, SETTING_HIGHLIGHT_HOLD_MS + SETTING_HIGHLIGHT_FADE_MS),
    ];
    highlight.current = { row, timers };
  }, [clearHighlight]);

  useEffect(() => clearHighlight, [clearHighlight]);

  const changeQuery = (value: string) => {
    if (value.trim() && !canLeave()) return;
    if (value.trim()) {
      clearHighlight();
      setSearchOpen(true);
    }
    setQuery(value);
    setSelected(0);
  };

  const { projects } = useSessionStore();
  const repositories = projects.filter((project) => !project.archived);
  const project = repositories.find((candidate) => candidate.path === projectPath)
    ?? (section === "repositories" && target ? repositories[0] : undefined);
  const [projectsOpen, setProjectsOpen] = useState(
    () => initial.section === "repositories" && Boolean(project?.path),
  );
  const hasActiveProject = !searching && !dedicated && section === "repositories" && Boolean(project?.path);
  const [organizationsOpen, setOrganizationsOpen] = useState(
    () => initial.section === "organizations" && Boolean(organization?.id),
  );
  const hasActiveOrganization = !searching && !dedicated && section === "organizations";

  const organizationPageShown: OrganizationPage = organization
    ? (() => {
      const wanted = organizationPage ?? organizationPageForRow(target);
      return organizationPages(organization, organization.id === activeOrganizationId, phase2Ready(account, organization.id, "desktopBilling")).some((entry) => entry.page === wanted) ? wanted : "general";
    })()
    : "general";
  const organizationPageLabel = ORGANIZATION_PAGES.find((entry) => entry.page === organizationPageShown)!.label;

  const accountRef = useRef({ activeOrganizationId, memberships });
  accountRef.current = { activeOrganizationId, memberships };
  const takeRequestedOrganization = useCallback((): { id: string | undefined } | undefined => {
    const wanted = takeOrganizationRequest();
    if (wanted === undefined) return undefined;
    const id = wanted ?? accountRef.current.activeOrganizationId;
    if (!id || !accountRef.current.memberships.some((candidate) => candidate.id === id)) forgetAgentLoginsRequest();
    return { id: id ?? undefined };
  }, []);

  const page: ProjectPage = section === "repositories" && project
    ? (() => {
      const wanted = projectPage ?? projectPageForRow(target);
      return projectPages(project).some((entry) => entry.page === wanted) ? wanted : "general";
    })()
    : "general";
  const pageLabel = PROJECT_PAGES.find((entry) => entry.page === page)!.label;

  useEffect(() => {
    setPrimaryTab(initial.primaryTab);
    setSection(initial.section);
    setDedicated(initial.dedicated);
    setProjectPath((open) => initial.section === "repositories" ? initialProjectPath ?? open : undefined);
    setTarget(initial.target);
    setProjectPage(null);
    const requested = initial.section === "organizations" ? takeRequestedOrganization() : undefined;
    const organizationRow = initial.target !== null && initial.scope === "organization";
    setOrganizationId((open) => initial.section !== "organizations" ? undefined : requested ? requested.id : organizationRow ? open : undefined);
    setOrganizationPage(null);
    setQuery("");
    setSearchOpen(false);
    setNarrowSearchOpen(false);
    setSelected(0);
    setSelectionRequest((request) => request + 1);
  }, [initial.primaryTab, initial.section, initial.dedicated, initial.target, initial.scope, initialTab, initialProjectPath, openRequest]);

  useEffect(() => {
    if (section !== "organizations" || !activeOrganizationId || !target || settingById(target)?.scope !== "organization") return;
    setOrganizationId((open) => open ?? activeOrganizationId);
  }, [section, target, activeOrganizationId, openRequest]);

  useEffect(() => {
    if (section === "repositories" && project?.path) {
      setProjectsOpen(true);
    }
  }, [section, project?.path, openRequest]);

  useEffect(() => {
    if (section === "organizations" && organization?.id) {
      setOrganizationsOpen(true);
    }
  }, [section, organization?.id, openRequest]);

  const hasChildOverlay = useCallback(
    () =>
      openOverlays().some((element) => element !== dialogRef.current && element !== resultsRef.current),
    [],
  );

  useEffect(() => {
    const root = content.current;
    if (!root) return;
    root.scrollTop = 0;
    if (!target) {
      if (!hasChildOverlay()) headingRef.current?.focus({ preventScroll: true });
      return;
    }
    let markedRow: HTMLElement | null = null;
    const reveal = () => {
      if (resultsRef.current) return true;
      const row = [...root.querySelectorAll<HTMLElement>("[data-setting-id]")].find((element) => element.dataset.settingId === target);
      if (!row) return false;
      for (let parent: HTMLElement | null = row; parent && parent !== root; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
      const visible = getComputedStyle(row).display === "contents" ? row.firstElementChild as HTMLElement | null : row;
      if (!visible) return false;
      if (markedRow !== visible) {
        highlightRow(visible);
        markedRow = visible;
      }
      if (visible.closest("[hidden]")) return false;
      visible.scrollIntoView?.({ block: "start" });
      if (!hasChildOverlay()) { visible.tabIndex = -1; visible.focus({ preventScroll: true }); }
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
    return () => observer.disconnect();
  }, [primaryTab, dedicated, section, projectPath, project?.path, projectPage, organization?.id, organizationPageShown, target, openRequest, selectionRequest, highlightRow]);

  useEffect(() => {
    resultsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected, query]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    if (typeof window !== "undefined" && window.innerWidth < 720) {
      setNarrowNavOpen(false);
      setNarrowSearchOpen(true);
    }
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (!searchOpen && !narrowSearchOpen) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [searchOpen, narrowSearchOpen]);

  // Focus the dialog on mount and restore focus to the element that opened Settings when it unmounts.
  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!hasChildOverlay()) {
      const dialog = dialogRef.current;
      if (dialog && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    }
    return () => {
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, []);

  const trapDialogTab = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab" || hasChildOverlay()) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = [...dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    )].filter((el) => {
      if (el.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
      if (typeof getComputedStyle === "function" && getComputedStyle(el).display === "none") return false;
      return true;
    });
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (!active || active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }, [hasChildOverlay]);

  useHotkey("escape", (event) => {
    if (hasChildOverlay()) return false;
    const eventTarget = event.target;
    const isReadOnlyField = (eventTarget instanceof HTMLInputElement || eventTarget instanceof HTMLTextAreaElement) && eventTarget.readOnly;
    const insideModal = eventTarget instanceof Node && !!dialogRef.current?.contains(eventTarget);
    if (insideModal && eventTarget !== inputRef.current && isEditable(eventTarget) && !isReadOnlyField) return false;
    if (narrowNavOpen) {
      setNarrowNavOpen(false);
      return;
    }
    if (query) {
      changeQuery("");
      inputRef.current?.focus();
      return;
    }
    if (searchOpen || narrowSearchOpen) {
      setSearchOpen(false);
      setNarrowSearchOpen(false);
      return;
    }
    close();
  }, { global: true, priority: 25 });

  useHotkey("mod+f", () => {
    if (hasChildOverlay()) return false;
    openSearch();
  }, { global: true });

  const choose = (next: SettingsSection, to: Destination = {}) => {
    if (!canLeave()) return;
    if (!to.row) clearHighlight();
    setPrimaryTab(to.primaryTab ?? primaryTabForSection(next));
    setDedicated(to.dedicated ?? null);
    setSection(next);
    setProjectPath(to.path);
    setProjectPage(to.page ?? null);
    if (next === "repositories" && to.path) setProjectsOpen(true);
    if (next === "organizations" && to.organization) setOrganizationsOpen(true);
    setOrganizationId(to.organization);
    setOrganizationPage(to.organizationPage ?? null);
    setTarget(to.row ?? null);
    changeQuery("");
    setSearchOpen(false);
    setNarrowSearchOpen(false);
    setNarrowNavOpen(false);
    setSelectionRequest((request) => request + 1);
  };

  const choosePrimaryTab = (tab: PrimarySettingsTabSpec) => {
    if (!canLeave()) return;
    clearHighlight();
    setPrimaryTab(tab.id);
    setDedicated(tab.dedicated ?? null);
    setSection(tab.defaultSection);
    if (tab.id !== "project") {
      setProjectPath(undefined);
      setProjectPage(null);
    } else if (!projectPath && repositories[0]) {
      setProjectPath(repositories[0].path);
      setProjectPage("general");
    }
    setOrganizationId(undefined);
    setOrganizationPage(null);
    setTarget(null);
    changeQuery("");
    setSearchOpen(false);
    setNarrowSearchOpen(false);
    setNarrowNavOpen(false);
    setSelectionRequest((request) => request + 1);
  };

  const chooseOrganization = (id: string | null, nextPage: OrganizationPage = "general") => {
    forgetAgentLoginsRequest();
    choose("organizations", id ? { organization: id, organizationPage: nextPage } : {});
  };

  const chooseRef = useRef(choose);
  chooseRef.current = choose;
  useEffect(() => onOpenOrganizationSettings((row) => {
    if (!canLeave()) return;
    const requested = takeRequestedOrganization();
    if (requested) chooseRef.current("organizations", { organization: requested.id, row });
  }), [canLeave, takeRequestedOrganization]);

  const open = (match: SettingSearchMatch) => {
    if (match.section === "organizations") {
      return choose("organizations", { row: match.id, organization: match.row.scope === "organization" ? organization?.id ?? activeOrganizationId ?? undefined : undefined });
    }
    if (match.section !== "repositories") return choose(match.section, { row: match.id });
    const path = project?.path ?? repositories[0]?.path;
    return path ? choose("repositories", { path, row: match.id }) : choose("repositories");
  };

  const createOrganization = () => {
    if (account.state === "signed-in" && account.identity) openCloudSetup({ kind: "create" });
    else void signIn();
  };

  const activePrimarySpec = PRIMARY_SETTINGS_TABS.find((tab) => tab.id === primaryTab) ?? PRIMARY_SETTINGS_TABS[0];
  const offeredSubSections = activePrimarySpec.sections.filter((key) => offered(key));
  const showSubTabs = !searching && (
    (activePrimarySpec.dedicated ? offeredSubSections.length > 0 : offeredSubSections.length > 1)
  );
  const showingProjectPages = !dedicated && section === "repositories" && !!project;
  const showStickySubTabs = showSubTabs && !showingProjectPages;
  const mountedSectionForSearch = dedicated ? null : section;
  const mainSettingsTabs = MAIN_SETTINGS_TAB_IDS.map((id) => PRIMARY_SETTINGS_TABS.find((tab) => tab.id === id)!);
  const projectTabSpec = PRIMARY_SETTINGS_TABS.find((tab) => tab.id === "project")!;
  const conversationsTabSpec = PRIMARY_SETTINGS_TABS.find((tab) => tab.id === "conversations")!;
  const feedbackTabSpec = PRIMARY_SETTINGS_TABS.find((tab) => tab.id === "feedback")!;
  const accountTabSpec = PRIMARY_SETTINGS_TABS.find((tab) => tab.id === "account")!;
  const accountInitial = account.state === "signed-in"
    ? (account.identity?.name?.trim() || account.identity?.email?.trim() || "A")[0]?.toUpperCase()
    : null;

  const renderSearchField = (compactHeader = false) => (
    <div
      data-testid={compactHeader ? "settings-narrow-search" : "settings-nav-search"}
      className={cn(
        "flex h-8 w-full min-w-0 items-center gap-2 rounded-full border px-3 text-left text-xs transition-colors focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/40",
        searchOpen || searching
          ? "border-ring/40 bg-selected text-foreground"
          : "border-hairline bg-well text-muted-foreground hover:border-border-control",
      )}
    >
      <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
      <input
        ref={inputRef}
        role="combobox"
        aria-label="Search settings"
        aria-autocomplete="list"
        aria-expanded={searching}
        aria-controls={searching ? "settings-search-results" : undefined}
        aria-activedescendant={searching && results[selected] ? resultId(results[selected].id) : undefined}
        aria-keyshortcuts="Meta+F Control+F"
        placeholder="Search settings"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onFocus={() => setSearchOpen(true)}
        onChange={(event) => changeQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || !searching) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setSelected((current) => movePaletteSelection(current, results.length, event.key as PaletteNavigationKey));
          } else if (event.key === "Enter" && results[selected]) {
            event.preventDefault();
            open(results[selected]);
          }
        }}
        className="h-7 min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-faint"
      />
      {query ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Clear settings search"
          className="-mr-1.5 size-6 rounded-full"
          onClick={() => {
            changeQuery("");
            inputRef.current?.focus();
          }}
        >
          <X />
        </Button>
      ) : compactHeader ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close settings search"
          className="-mr-1.5 size-6 rounded-full"
          onClick={() => {
            setNarrowSearchOpen(false);
            setSearchOpen(false);
          }}
        >
          <X />
        </Button>
      ) : (
        <kbd className="shrink-0 rounded border border-hairline px-1 font-sans text-2xs leading-4 text-faint">{bindingText("mod+f")}</kbd>
      )}
    </div>
  );

  return (
    <SettingsLeaveGuardContext.Provider value={leaveGuards}>
      <main
        aria-label="Settings"
        onClick={(event) => { if (event.target === event.currentTarget) close(); }}
        className={cn(
          "fixed inset-0 z-(--z-dialog-overlay) flex items-center justify-center bg-black/45 p-4 sm:p-7",
          !isMac && "pt-10 sm:pt-11",
        )}
      >
        {!isMac && (
          <div
            data-tauri-drag-region="deep"
            className="pointer-events-none fixed inset-x-0 top-0 z-10 flex h-(--titlebar-h) items-center justify-end [&_[data-testid='window-controls']]:pointer-events-auto"
          >
            <WindowControls />
          </div>
        )}
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="Settings"
          data-testid="settings-modal"
          onKeyDown={trapDialogTab}
          className="relative flex h-[min(740px,calc(100dvh-3.5rem))] w-full max-w-[1040px] min-h-0 min-w-0 flex-col overflow-hidden rounded-[24px] border border-border-control bg-background text-foreground outline-none shadow-elevated min-[720px]:flex-row"
        >
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline bg-chrome/95 px-3 pr-12 min-[720px]:hidden" data-testid="settings-narrow-header">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Toggle settings navigation"
              aria-expanded={narrowNavOpen}
              onClick={() => {
                setNarrowSearchOpen(false);
                setNarrowNavOpen((open) => !open);
              }}
              className="shrink-0 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              {narrowNavOpen ? <PanelLeftFilled /> : <PanelLeft />}
            </Button>
            {narrowSearchOpen ? (
              <div className="min-w-0 flex-1">{renderSearchField(true)}</div>
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {searching ? "Search results" : activePrimarySpec.label}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Search settings"
                  data-testid="settings-narrow-search-trigger"
                  onClick={() => {
                    setNarrowNavOpen(false);
                    setNarrowSearchOpen(true);
                    setSearchOpen(true);
                  }}
                  className="shrink-0 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                >
                  <Search className="size-4" />
                </Button>
              </>
            )}
          </div>
          {narrowNavOpen && (
            <div
              aria-hidden
              onClick={() => setNarrowNavOpen(false)}
              className="absolute inset-0 z-20 bg-black/35 min-[720px]:hidden"
            />
          )}
          <aside
            className={cn(
              "h-full min-h-0 w-[224px] shrink-0 flex-col border-r border-hairline bg-chrome/95",
              narrowNavOpen
                ? "absolute inset-y-0 left-0 z-30 flex shadow-elevated min-[720px]:static min-[720px]:shadow-none"
                : "hidden min-[720px]:flex",
            )}
          >
            <nav aria-label="Settings sections" className="flex min-h-0 flex-1 flex-col">
              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3 scrollbar-thin">
              {/* Search stays pinned at the top of the scrollable rail on every tab; results render in the wide main pane. */}
              {!narrowSearchOpen && (
                <div className="sticky top-0 z-10 -mx-3 shrink-0 bg-chrome px-3 pb-3 pt-4">
                  {renderSearchField(false)}
                </div>
              )}
              <div role="group" aria-labelledby="settings-group-settings" className="flex flex-col gap-0.5">
                <div id="settings-group-settings" className={navSectionHeadingClass}>Settings</div>
                {mainSettingsTabs.map((tab) => {
                  const active = !searching && primaryTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onClick={() => choosePrimaryTab(tab)}
                      className={navClass(active)}
                    >
                      <span className="truncate">{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              <div role="group" aria-labelledby="settings-group-projects" className="mt-4 flex flex-col border-t border-hairline/60 pt-3.5">
                {repositories.length > 0 ? (
                  <>
                    <button
                      type="button"
                      aria-expanded={projectsOpen}
                      aria-controls="settings-projects-list"
                      onClick={() => setProjectsOpen((open) => !open)}
                      className={cn(
                        "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg px-2 text-left text-2xs font-semibold uppercase tracking-[0.06em] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                        hasActiveProject && !projectsOpen
                          ? "bg-selected/70 text-foreground hover:bg-selected"
                          : "text-faint hover:bg-surface-hover/70 hover:text-muted-foreground",
                      )}
                    >
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          projectsOpen && "rotate-90",
                        )}
                      />
                      <span id="settings-group-projects" className="truncate">Projects</span>
                      {!projectsOpen && (
                        <span
                          aria-hidden
                          className="ml-auto shrink-0 rounded-full bg-well px-1.5 py-0.5 text-2xs font-medium leading-none tabular-nums text-faint"
                        >
                          {repositories.length}
                        </span>
                      )}
                    </button>
                    <div
                      id="settings-projects-list"
                      hidden={!projectsOpen}
                      className={cn(
                        "ml-2.5 mt-1 flex flex-col gap-0.5 border-l border-hairline/70 pl-2",
                        !projectsOpen && "hidden",
                      )}
                    >
                      {projectsOpen && repositories.map((repository) => {
                        const selectedRepo = !searching && !dedicated && section === "repositories" && project?.path === repository.path;
                        return (
                          <button
                            key={repository.path}
                            type="button"
                            title={repository.path}
                            aria-current={selectedRepo ? "page" : undefined}
                            aria-pressed={selectedRepo}
                            onClick={() => choose("repositories", { path: repository.path, page: "general" })}
                            className={projectNavClass(selectedRepo)}
                          >
                            <span className="truncate">{repository.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <div id="settings-group-projects" className={navSectionHeadingClass}>Projects</div>
                    <button
                      type="button"
                      aria-current={!searching && primaryTab === "project" ? "page" : undefined}
                      onClick={() => choosePrimaryTab(projectTabSpec)}
                      className={navClass(!searching && primaryTab === "project")}
                    >
                      <span className="truncate">Projects</span>
                    </button>
                  </>
                )}
              </div>

              <div role="group" aria-labelledby="settings-group-organizations" className="mt-4 flex flex-col border-t border-hairline/60 pt-3.5">
                {memberships.length > 0 ? (
                  <>
                    <button
                      type="button"
                      aria-expanded={organizationsOpen}
                      aria-controls="settings-organizations-list"
                      onClick={() => setOrganizationsOpen((open) => !open)}
                      className={cn(
                        "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg px-2 text-left text-2xs font-semibold uppercase tracking-[0.06em] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                        hasActiveOrganization && !organizationsOpen
                          ? "bg-selected/70 text-foreground hover:bg-selected"
                          : "text-faint hover:bg-surface-hover/70 hover:text-muted-foreground",
                      )}
                    >
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          organizationsOpen && "rotate-90",
                        )}
                      />
                      <span id="settings-group-organizations" className="truncate">Organizations</span>
                      {!organizationsOpen && (
                        <span className="ml-auto flex shrink-0 items-center gap-1">
                          {pendingInvites > 0 && <InviteBadge count={pendingInvites} />}
                          <span
                            aria-hidden
                            className="shrink-0 rounded-full bg-well px-1.5 py-0.5 text-2xs font-medium leading-none tabular-nums text-faint"
                          >
                            {memberships.length}
                          </span>
                        </span>
                      )}
                    </button>
                    <div
                      id="settings-organizations-list"
                      hidden={!organizationsOpen}
                      className={cn(
                        "ml-2.5 mt-1 flex flex-col gap-0.5 border-l border-hairline/70 pl-2",
                        !organizationsOpen && "hidden",
                      )}
                    >
                      {organizationsOpen && (
                        <>
                          <button
                            type="button"
                            aria-current={hasActiveOrganization && !organization ? "page" : undefined}
                            aria-pressed={hasActiveOrganization && !organization}
                            onClick={() => chooseOrganization(null)}
                            className={projectNavClass(hasActiveOrganization && !organization)}
                          >
                            <Building2 aria-hidden className="size-3.5 shrink-0" />
                            <span className="truncate">All organizations</span>
                            {pendingInvites > 0 && <InviteBadge count={pendingInvites} className="ml-auto" />}
                          </button>
                          {memberships.map((candidate) => {
                            const selectedOrg = hasActiveOrganization && organization?.id === candidate.id;
                            const name = organizationName(candidate);
                            return (
                              <button
                                key={candidate.id}
                                type="button"
                                title={name}
                                aria-current={selectedOrg ? "page" : undefined}
                                aria-pressed={selectedOrg}
                                onClick={() => chooseOrganization(candidate.id)}
                                className={projectNavClass(selectedOrg)}
                              >
                                <OrgMark name={name} avatarUrl={candidate.avatarUrl} />
                                <span className="truncate">{name}</span>
                              </button>
                            );
                          })}
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div id="settings-group-organizations" className={navSectionHeadingClass}>Organizations</div>
                    <button
                      type="button"
                      aria-current={hasActiveOrganization ? "page" : undefined}
                      onClick={() => chooseOrganization(null)}
                      className={navClass(hasActiveOrganization)}
                    >
                      <span className="truncate">Organizations</span>
                      {pendingInvites > 0 && <InviteBadge count={pendingInvites} className="ml-auto" />}
                    </button>
                  </>
                )}
              </div>

              <div role="group" aria-labelledby="settings-group-not-in-project" className="mt-4 flex flex-col gap-0.5 border-t border-hairline/60 pt-3.5">
                <div id="settings-group-not-in-project" className={navSectionHeadingClass}>Not in Project</div>
                <button
                  type="button"
                  aria-current={!searching && primaryTab === "conversations" ? "page" : undefined}
                  onClick={() => choosePrimaryTab(conversationsTabSpec)}
                  className={navClass(!searching && primaryTab === "conversations")}
                >
                  <span className="truncate">{conversationsTabSpec.label}</span>
                </button>
              </div>
              </div>

              <div className="mt-auto flex shrink-0 flex-col">
                <div className="px-3 py-1.5">
                  <button
                    type="button"
                    aria-current={!searching && primaryTab === "feedback" ? "page" : undefined}
                    onClick={() => choosePrimaryTab(feedbackTabSpec)}
                    className={navClass(!searching && primaryTab === "feedback")}
                  >
                    <span className="truncate">Give Feedback</span>
                  </button>
                </div>
                <div className="border-t border-hairline px-3 py-2">
                  <button
                    type="button"
                    aria-current={!searching && primaryTab === "account" && section !== "organizations" ? "page" : undefined}
                    onClick={() => choosePrimaryTab(accountTabSpec)}
                    className={cn(
                      "flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                      !searching && primaryTab === "account" && section !== "organizations"
                        ? "bg-selected font-medium text-foreground"
                        : "text-foreground/90 hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border-subtle bg-surface-subtle text-xs font-medium text-muted-foreground">
                      {accountInitial ?? <UserRound className="size-3.5" />}
                    </span>
                    <span className="truncate">Account</span>
                    {pendingInvites > 0 && <InviteBadge count={pendingInvites} className="ml-auto" />}
                  </button>
                </div>
              </div>
            </nav>
          </aside>

          <button
            type="button"
            aria-label="Close Settings"
            aria-keyshortcuts="Escape"
            onClick={close}
            className="absolute right-3 top-2 z-20 flex size-8 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 min-[720px]:right-4 min-[720px]:top-3"
          >
            <X aria-hidden className="size-4" />
          </button>

          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
            {showStickySubTabs && (
              <div className="sticky top-0 z-10 shrink-0 border-b border-hairline bg-background">
                <div
                  role="tablist"
                  aria-label={`${activePrimarySpec.label} sections`}
                  className={cn(
                    "mx-auto flex w-full flex-wrap items-center gap-1 px-5 py-3 min-[720px]:px-10 min-[720px]:pr-12",
                    !dedicated && section === "stats" ? "max-w-[58rem]" : "max-w-[44rem]",
                  )}
                >
                  {activePrimarySpec.dedicated && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={dedicated === activePrimarySpec.dedicated}
                      onClick={() => choosePrimaryTab(activePrimarySpec)}
                      className={subTabClass(dedicated === activePrimarySpec.dedicated)}
                    >
                      <span>Defaults</span>
                    </button>
                  )}
                  {offeredSubSections.map((key) => {
                    const active = !dedicated && section === key;
                    const label = SUBTAB_LABELS[key] ?? SETTINGS_SECTIONS[key].title;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          if (key === "organizations") chooseOrganization(null);
                          else if (key === "repositories") choose("repositories", { path: project?.path ?? repositories[0]?.path, page: "general" });
                          else choose(key);
                        }}
                        className={subTabClass(active)}
                      >
                        <span>{label}</span>
                        {key === "organizations" && pendingInvites > 0 && <InviteBadge count={pendingInvites} />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="relative flex min-h-0 flex-1">
              <section
                ref={content}
                className={cn(
                  "min-w-0 flex-1 overflow-y-auto scrollbar-thin",
                  "[&_[data-setting-highlight]]:rounded-md [&_[data-setting-highlight]]:transition-[background-color,box-shadow] [&_[data-setting-highlight]]:duration-700 [&_[data-setting-highlight]]:ease-out motion-reduce:[&_[data-setting-highlight]]:transition-none",
                  "[&_[data-setting-highlight=on]]:bg-selected [&_[data-setting-highlight=on]]:shadow-[0_0_0_6px_var(--color-selected),0_0_0_7px_color-mix(in_oklab,var(--color-accent)_40%,transparent)]",
                )}
                aria-labelledby="settings-section-title"
              >
                <div className="mx-auto w-full max-w-[44rem] px-5 pt-3 empty:hidden min-[720px]:px-10"><SettingsFileError /></div>

                {searching && (
                  <>
                    <div className="mx-auto w-full max-w-[44rem] px-5 pb-10 pt-5 min-[720px]:px-10 min-[720px]:pb-12 min-[720px]:pt-9">
                      <div className="mb-4 pr-8">
                        <h2 id="settings-section-title" className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">
                          Search results
                        </h2>
                        {results.length > 0 && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {settingsSearchSummary(results)} · ↑↓ to move · ↵ opens the setting · esc clears
                          </p>
                        )}
                      </div>
                      <SearchPageAlerts root={content} pages={pages} />
                      <div ref={resultsRef} id="settings-search-results" role="grid" aria-label="Settings search results" className="mt-2">
                        {pages.map((pageGroup) => {
                          const Icon = SECTION_ICONS[pageGroup.section];
                          return (
                            <div key={pageGroup.section} role="rowgroup" aria-labelledby={`settings-results-${pageGroup.section}`} className="mb-4 last:mb-0">
                              <div id={`settings-results-${pageGroup.section}`} className="mb-1.5 mt-3 px-1 text-2xs font-medium uppercase tracking-[0.07em] text-faint">{pageGroup.title}</div>
                              <div className="flex flex-col gap-1">
                                {pageGroup.matches.map((match) => {
                                  const index = results.indexOf(match);
                                  const current = selected === index;
                                  return (
                                    <div
                                      key={match.id}
                                      id={resultId(match.id)}
                                      role="row"
                                      aria-selected={current}
                                      onMouseEnter={() => setSelected(index)}
                                      onClick={() => open(match)}
                                      className={cn(
                                        "flex w-full cursor-default flex-wrap items-start gap-x-4 gap-y-2.5 rounded-xl px-3 py-2.5 text-left outline-none transition-colors",
                                        current ? "bg-selected ring-1 ring-inset ring-accent/35" : "hover:bg-surface-hover",
                                      )}
                                    >
                                      <div role="gridcell" className="flex min-w-[14rem] flex-1 items-center gap-2.5 pt-0.5">
                                        <button
                                          type="button"
                                          tabIndex={-1}
                                          onClick={(event) => { event.stopPropagation(); open(match); }}
                                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none"
                                        >
                                          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                                          <span className="flex min-w-0 flex-1 flex-col [&_mark]:rounded-[3px] [&_mark]:bg-accent/25 [&_mark]:px-px [&_mark]:[font-weight:inherit]">
                                            <span className="truncate text-sm font-medium text-foreground"><HighlightedText text={match.row.title} ranges={match.titleRanges} /></span>
                                            <span title={match.row.description} className="truncate text-xs text-muted-foreground"><HighlightedText text={match.row.description} ranges={match.descriptionRanges} /></span>
                                          </span>
                                        </button>
                                      </div>
                                      <div role="gridcell" ref={slotRef(match.id)} data-result-control="" className="flex max-w-full min-w-0 shrink-0 items-center justify-end overflow-hidden empty:hidden [&>*]:max-w-full [&>*]:min-w-0" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} />
                                      <Return aria-hidden className={cn("mt-1 size-3.5 shrink-0 text-faint", !current && "invisible")} />
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      {!results.length && (
                        <div role="status" className="tx-card-calm mt-3 rounded-xl px-4 py-8 text-center">
                          <p className="text-sm font-medium text-foreground">No settings match “{query.trim()}”</p>
                          <p className="mt-1 text-xs text-muted-foreground">
                            Try fewer letters, or{" "}
                            <button
                              type="button"
                              className="rounded-sm text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                              onClick={() => choose("shortcuts")}
                            >
                              search keyboard shortcuts
                            </button>.
                          </p>
                        </div>
                      )}
                    </div>
                    <SettingControlSlots.Provider value={slots}>
                      <div hidden aria-hidden>
                        {pages
                          .filter((pageGroup) => pageGroup.section !== mountedSectionForSearch && LIVE_CONTROL_SECTIONS.has(pageGroup.section) && pageGroup.matches.some((match) => slots.has(match.id)))
                          .map((pageGroup) => (
                            <div key={pageGroup.section} data-search-page={pageGroup.section}>{settingsSectionRenderers[pageGroup.section]({ onOpenSkills, onOpenSearch: openSearch })}</div>
                          ))}
                      </div>
                    </SettingControlSlots.Provider>
                  </>
                )}

                <div
                  hidden={searching}
                  aria-hidden={searching || undefined}
                  className={cn(
                    "mx-auto w-full px-5 pb-10 min-[720px]:px-10 min-[720px]:pb-12",
                    showStickySubTabs ? "pt-5 min-[720px]:pt-6" : "pt-5 min-[720px]:pt-9",
                    !dedicated && section === "stats" ? "max-w-[58rem]" : "max-w-[44rem]",
                  )}
                >
                  {!(dedicated === "bots" && selectedBotId) && (
                  <div className={cn(
                    "flex flex-wrap items-start justify-between gap-3 pr-8",
                    showSubTabs || (!dedicated && ((section === "repositories" && project) || section === "organizations")) ? "mb-4" : "mb-6",
                  )}>
                    {dedicated ? (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id={searching ? undefined : "settings-section-title"} aria-describedby={DEDICATED_COPY[dedicated].subtitle ? "settings-section-subtitle" : undefined} className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">
                          {DEDICATED_COPY[dedicated].title}
                        </h2>
                        {DEDICATED_COPY[dedicated].subtitle && (
                          <p id="settings-section-subtitle" className="mt-1 text-xs leading-relaxed text-muted-foreground">
                            {DEDICATED_COPY[dedicated].subtitle}
                          </p>
                        )}
                      </div>
                    ) : section === "repositories" && project ? (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id={searching ? undefined : "settings-section-title"} aria-describedby="settings-section-subtitle" className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">
                          {page === "general" ? project.name : pageLabel}
                        </h2>
                        <ProjectPageSubtitle project={project} page={page} id="settings-section-subtitle" />
                      </div>
                    ) : organization ? (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id={searching ? undefined : "settings-section-title"} aria-describedby="settings-section-subtitle" className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">{organizationPageLabel}</h2>
                        <p id="settings-section-subtitle" className="mt-1 break-words text-xs leading-relaxed text-muted-foreground">{organizationName(organization)} · you are {ORGANIZATION_ROLE[organization.role] ?? organization.role}</p>
                      </div>
                    ) : (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id={searching ? undefined : "settings-section-title"} aria-describedby="settings-section-subtitle" className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">
                          {section === "about" ? "Application" : SETTINGS_SECTIONS[section].title}
                        </h2>
                        {section === "agents" ? (
                          <p id="settings-section-subtitle" className="mt-1 text-xs leading-relaxed text-muted-foreground">{AGENTS_SUBTITLE}</p>
                        ) : (
                          <SettingsDescription section={section} id="settings-section-subtitle" className="mt-1" />
                        )}
                      </div>
                    )}
                    <div ref={setHeaderSlot} className="flex flex-wrap justify-end gap-2 empty:hidden" />
                  </div>
                  )}

                  {showingProjectPages && project && (
                    <div className="mb-5 flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-3">
                      <div role="group" aria-label={`${project.name} settings`} className="flex flex-wrap items-center gap-1">
                        {projectPages(project).map((entry) => {
                          const Icon = entry.icon;
                          const current = entry.page === page;
                          return (
                            <button
                              key={entry.page}
                              type="button"
                              aria-current={current ? "page" : undefined}
                              onClick={() => choose("repositories", { path: project.path, page: entry.page })}
                              className={subTabClass(current)}
                            >
                              <Icon aria-hidden className="size-3.5 shrink-0" />
                              <span>{entry.label}</span>
                            </button>
                          );
                        })}
                      </div>
                      {offeredSubSections.some((key) => key !== "repositories") && (
                        <div
                          role="tablist"
                          aria-label={`${activePrimarySpec.label} sections`}
                          className="flex flex-wrap items-center gap-1"
                        >
                          {offeredSubSections.filter((key) => key !== "repositories").map((key) => {
                            const label = SUBTAB_LABELS[key] ?? SETTINGS_SECTIONS[key].title;
                            return (
                              <button
                                key={key}
                                type="button"
                                role="tab"
                                aria-selected={false}
                                onClick={() => choose(key)}
                                className={subTabClass(false)}
                              >
                                <span>{label}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {!dedicated && section === "organizations" && (
                    <div className="mb-5 flex flex-col gap-2.5 rounded-xl border border-hairline bg-veil-card/40 p-3">
                      {organization && (
                        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-xs text-faint">
                          <span className="whitespace-nowrap">Organizations</span>
                          <ChevronRight aria-hidden className="size-3 shrink-0" />
                          <span className="min-w-0 truncate">{organizationName(organization)}</span>
                          <ChevronRight aria-hidden className="size-3 shrink-0" />
                          <span aria-current="page" className="whitespace-nowrap text-muted-foreground">{organizationPageLabel}</span>
                        </nav>
                      )}
                      <OrganizationSwitcherDropdown
                        memberships={memberships}
                        selectedOrganization={organization}
                        pendingInvites={pendingInvites}
                        canCreate={!privacy}
                        onSelectOrganization={(id) => chooseOrganization(id)}
                        onCreateOrganization={createOrganization}
                      />
                      {organization && (
                        <div role="group" aria-label={`${organizationName(organization)} settings`} className="flex flex-wrap items-center gap-1 border-t border-hairline pt-2.5">
                          {organizationPages(organization, organization.id === activeOrganizationId, phase2Ready(account, organization.id, "desktopBilling")).map((entry) => {
                            const Icon = entry.icon;
                            const current = entry.page === organizationPageShown;
                            return (
                              <button
                                key={entry.page}
                                type="button"
                                aria-current={current ? "page" : undefined}
                                onClick={() => chooseOrganization(organization.id, entry.page)}
                                className={subTabClass(current)}
                              >
                                <Icon aria-hidden className="size-3.5 shrink-0" />
                                <span>{entry.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  <div
                    data-search-page={dedicated ?? section}
                    className={cn(!dedicated && section === "stats" ? "max-w-[58rem]" : "max-w-[44rem]")}
                    key={`${primaryTab}:${dedicated ?? ""}:${section}:${project?.path ?? ""}:${section === "repositories" ? page : ""}:${organization?.id ?? ""}:${organization ? organizationPageShown : ""}`}
                  >
                  {leaveWarning && (
                    <p role="alert" className="mb-3 rounded-xl border border-pill-error-border bg-pill-error-bg px-3.5 py-2.5 text-xs text-pill-error-fg">
                      Save your changes before leaving Settings. If a save is in progress, wait for it to finish.
                    </p>
                  )}

                  <SettingsHeaderSlotProvider value={headerSlot}>
                    <SettingControlSlots.Provider value={searching ? slots : null}>
                      <Suspense fallback={<div className="py-6 text-xs text-faint">Loading section…</div>}>
                        {dedicated === "browser" ? (
                          <BrowserSettingsTab
                            onOpenProjectPreview={repositories[0] ? () => choose("repositories", { path: repositories[0].path, page: "general" }) : undefined}
                            onOpenPortForwarding={() => choose("integrations")}
                          />
                        ) : dedicated === "bots" ? (
                          <BotsSettingsTab
                            selectedBotId={selectedBotId}
                            onSelectBot={setSelectedBotId}
                            onOpenBot={(botId) => {
                              onBack();
                              openBot(botId);
                            }}
                            onOpenRoleMemory={(botId) => {
                              onBack();
                              showBotRoleMemory(botId);
                            }}
                            onOpenSetup={(botId) => {
                              onBack();
                              openBotInspector(botId, "setup");
                            }}
                            onManageHosts={() => choose("machines")}
                            onManageProjects={() => choose("repositories")}
                            onOpenMcp={() => choose("mcp")}
                          />
                        ) : dedicated === "conversations" ? (
                          <ConversationsSettingsTab />
                        ) : dedicated === "feedback" ? (
                          <GiveFeedbackSettingsTab />
                        ) : (
                          settingsSectionRenderers[section]({
                            onOpenSkills,
                            onOpenSearch: openSearch,
                            projectPath: project?.path,
                            projectPage: page,
                            row: target,
                            openRequest,
                            onSelectRow: (row) => choose(section, { path: project?.path, row, organization: organization?.id }),
                            organizationId: organization?.id,
                            organizationPage: organizationPageShown,
                            onOpenOrganization: (id) => chooseOrganization(id),
                          })
                        )}
                      </Suspense>
                    </SettingControlSlots.Provider>
                  </SettingsHeaderSlotProvider>

                  {!dedicated && section === "repositories" && project && (
                    <details className="group mt-6">
                      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                        <span>Advanced Settings</span>
                        <ChevronRight aria-hidden className="size-3.5 transition-transform group-open:rotate-90" />
                      </summary>
                      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-veil-card/40 p-3.5">
                        <OpenSettingsFileButton projectPath={project.kind !== "folder" ? project.path : null} />
                        <Button type="button" variant="ghost" size="sm" className="rounded-full text-xs text-muted-foreground" onClick={openSearch}>
                          <Search className="size-3.5" aria-hidden /> Search settings ({bindingText("mod+f")})
                        </Button>
                      </div>
                    </details>
                  )}

                  </div>
                </div>
              </section>
              <div
                aria-hidden
                data-testid="settings-scroll-fade"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-[linear-gradient(to_bottom,transparent,var(--color-background))]"
              />
            </div>
          </div>
        </div>
        <CantSaveToast settingTitle={userKeySettingTitle} />
      </main>
    </SettingsLeaveGuardContext.Provider>
  );
}

/** Beneath a project page's title: its folder and GitHub repository, or what Settings files lists. */
function ProjectPageSubtitle({ project, page, id }: { project: Project; page: ProjectPage; id?: string }) {
  const [repository, setRepository] = useState<{ path: string; name: string | null } | null>(null);
  useEffect(() => {
    if (project.kind === "folder") return;
    let live = true;
    Promise.resolve().then(() => issues.githubRepo(project.path)).then((name) => { if (live) setRepository({ path: project.path, name: name ?? null }); }, () => {});
    return () => { live = false; };
  }, [project.path, project.kind]);
  if (page === "actions") return <p id={id} className="mt-1 text-xs leading-relaxed text-muted-foreground">{ACTIONS_SUBTITLE}</p>;
  if (page === "settingsFiles") return <p id={id} className="mt-1 text-xs leading-relaxed text-muted-foreground">Where {project.name}’s values come from, highest first. Edits made in an editor show up here within a second.</p>;
  const name = repository?.path === project.path ? repository.name : null;
  return <p id={id} className="mt-1 break-words text-xs leading-relaxed text-muted-foreground"><span className="font-mono text-xs">{shortPath(project.path)}</span>{name && <> · {name}</>}</p>;
}

/**
 * The alerts (role="alert") of the hidden pages a search lists, shown above its results.
 */
function SearchPageAlerts({ root, pages }: { root: RefObject<HTMLElement | null>; pages: readonly { section: SettingsSection; title: string }[] }) {
  const [alerts, setAlerts] = useState<readonly { key: string; title: string; text: string }[]>([]);
  const listed = pages.map((page) => page.section).join(" ");
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const titles = new Map(pages.map((page) => [page.section as string, page.title]));
    const read = () => {
      const next = [...element.querySelectorAll<HTMLElement>("[data-search-page] [role=alert]")].flatMap((alert, index) => {
        const page = alert.closest<HTMLElement>("[data-search-page]")!.dataset.searchPage!;
        const text = alert.textContent?.trim();
        return text && titles.has(page) ? [{ key: `${page}:${index}`, title: titles.get(page)!, text }] : [];
      });
      setAlerts((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(element, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [root, listed]);
  if (!alerts.length) return null;
  return (
    <div className="mt-3 flex flex-col gap-1">
      {alerts.map((alert) => <p key={alert.key} role="alert" className="text-xs text-destructive">{alert.title}: {alert.text}</p>)}
    </div>
  );
}
