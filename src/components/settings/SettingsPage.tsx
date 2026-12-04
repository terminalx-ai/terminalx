import { SettingsDescription } from "./SettingsDescription";
import { bindingText } from "@/lib/shortcuts";
import { SettingsLeaveBoundaryContext, SettingsLeaveGuardContext, useSettingsLeaveBoundary } from "./settingsLeaveGuard";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { settingsSectionOffered } from "@/lib/settingsSections";
import { useSharedSetupsOrg } from "@/lib/sharedSetups";
import { mcpSettingsOffered } from "@/lib/mcpServers";
import { SettingsFileError } from "./SettingsFile";
import { useInvites } from "@/lib/myInvites";
import { BadgeLegend, CantSaveToast, OpenSettingsFileButton } from "./SettingSources";
import { useSettingsFile } from "@/lib/settingsFile";
import type { SourceBadgeKind } from "@/lib/settingSources";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  AppWindow,
  ArrowLeft,
  BarChart3,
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
  Plug,
  Plus,
  Return,
  Search,
  Server,
  Settings,
  Smartphone,
  Sparkles,
  UserRound,
  Wrench,
  X,
} from "@/icons";
import type { LucideIcon } from "lucide-react";
import { ProjectGlyph } from "@/components/layout/ProjectRail";
import { OrgMark } from "@/components/layout/OrgMark";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { hasEscapeOverlay, isEditable, useHotkey } from "@/lib/hotkeys";
import { useSessionStore } from "@/lib/sessions";
import { userFileKeys } from "@/lib/settingSources";
import {
  isRowLink,
  resolveSetting,
  sectionShowsUserValues,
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
import { BrowserSettingsTab } from "./BrowserSettingsTab";
import { ConversationsSettingsTab } from "./ConversationsSettingsTab";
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

/** The 9 primary tabs in the centered Onyx Settings modal left navigation rail. */
export type PrimarySettingsTab =
  | "general"
  | "application"
  | "appearance"
  | "shortcuts"
  | "models"
  | "browser"
  | "project"
  | "conversations"
  | "account";

/** Legacy section names, primary tab names, and stable row ids are all accepted by every entry point. */
export type SettingsTab = SettingsSection | SettingId | PrimarySettingsTab;
export const DEFAULT_SETTINGS_TAB: SettingsTab = "general";

type DedicatedView = "browser" | "conversations" | null;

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
  { id: "models", label: "Models", icon: Sparkles, defaultSection: "agents", sections: ["agents", "defaultModels", "stats", "environment", "transcription", "mcp", "orchestrator", "localVms"] },
  { id: "browser", label: "Browser", icon: Globe, defaultSection: "general", dedicated: "browser", sections: [] },
  { id: "project", label: "Project", icon: FolderGit2, defaultSection: "repositories", sections: ["repositories", "git", "projects"] },
  { id: "conversations", label: "Conversations", icon: MessageSquare, defaultSection: "general", dedicated: "conversations", sections: ["prompts"] },
  { id: "account", label: "Account", icon: UserRound, defaultSection: "account", sections: ["account", "integrations", "organizations"] },
];

const DEDICATED_COPY: Record<Exclude<DedicatedView, null>, { title: string; subtitle: string }> = {
  browser: {
    title: "Browser",
    subtitle: "Built-in browser runtime, website link routing, link actions, and preview defaults.",
  },
  conversations: {
    title: "Conversations",
    subtitle: "Defaults for standalone and project conversations, transcript layout, and worktree behavior.",
  },
};

const SUBTAB_LABELS: Partial<Record<SettingsSection, string>> = {
  about: "Updates & About",
  machines: "Machines & SSH",
  agents: "Agents",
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
  appearance: Palette,
  agents: Bot,
  defaultModels: Sparkles,
  prompts: MessageSquare,
  orchestrator: Network,
  environment: KeyRound,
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
const LIVE_CONTROL_SECTIONS: ReadonlySet<SettingsSection> = new Set<SettingsSection>(["general", "appearance", "orchestrator", "experimental"]);

/** The row kept at a user-file key, for the Can't save toast to name. */
const userKeySettingTitle = (key: string) => SETTINGS_ROWS.find((row) => row.layout !== "content" && userFileKeys(row.storage.location).includes(key))?.title;

const ROLE_LABEL: Record<string, string> = { owner: "Owner", admin: "Admin", member: "Member" };

interface Destination {
  path?: string;
  row?: SettingId;
  page?: ProjectPage;
  organization?: string;
  organizationPage?: OrganizationPage;
  dedicated?: DedicatedView;
  primaryTab?: PrimarySettingsTab;
}

const navClass = (selected: boolean) => cn(
  "flex h-9 w-full min-w-0 items-center gap-2.5 rounded-full px-3 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
  selected
    ? "bg-selected font-medium text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
    : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
);

const subTabClass = (active: boolean) => cn(
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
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
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [selectionRequest, setSelectionRequest] = useState(0);

  const switches = useExperimentalSettings();
  const orchestratorRuns = switches?.orchestratorRuns === true;
  const localVmTasks = switches?.localVmTasks === true;
  const sharedSetups = useSharedSetupsOrg() !== null;
  const mcpOffered = mcpSettingsOffered(useAccount().status);
  const offered = useCallback(
    (key: string) => settingsSectionOffered(key as Parameters<typeof settingsSectionOffered>[0]),
    [orchestratorRuns, localVmTasks, sharedSetups, mcpOffered],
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
  )), [query, orchestratorRuns, localVmTasks, searchRole, searchBilling, sharedSetups, mcpOffered]);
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
    if (value.trim()) clearHighlight();
    setQuery(value);
    setSelected(0);
  };

  const { projects } = useSessionStore();
  const repositories = projects.filter((project) => !project.archived);
  const project = repositories.find((candidate) => candidate.path === projectPath)
    ?? (section === "repositories" && target ? repositories[0] : undefined);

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
    setSelected(0);
    setSelectionRequest((request) => request + 1);
  }, [initial.primaryTab, initial.section, initial.dedicated, initial.target, initial.scope, initialTab, initialProjectPath, openRequest]);

  useEffect(() => {
    if (section !== "organizations" || !activeOrganizationId || !target || settingById(target)?.scope !== "organization") return;
    setOrganizationId((open) => open ?? activeOrganizationId);
  }, [section, target, activeOrganizationId, openRequest]);

  useEffect(() => {
    const root = content.current;
    if (!root) return;
    root.scrollTop = 0;
    if (!target) {
      if (!hasEscapeOverlay(resultsRef.current)) headingRef.current?.focus({ preventScroll: true });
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
      if (!hasEscapeOverlay()) { visible.tabIndex = -1; visible.focus({ preventScroll: true }); }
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

  useHotkey("escape", (event) => {
    if (hasEscapeOverlay(resultsRef.current)) return false;
    const eventTarget = event.target;
    const isReadOnlyField = (eventTarget instanceof HTMLInputElement || eventTarget instanceof HTMLTextAreaElement) && eventTarget.readOnly;
    if (eventTarget !== inputRef.current && isEditable(eventTarget) && !isReadOnlyField) return false;
    if (query) {
      changeQuery("");
      inputRef.current?.focus();
      return;
    }
    close();
  });

  useHotkey("mod+f", () => {
    if (hasEscapeOverlay(resultsRef.current)) return false;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, { global: true });

  const choose = (next: SettingsSection, to: Destination = {}) => {
    if (!canLeave()) return;
    if (!to.row) clearHighlight();
    setPrimaryTab(to.primaryTab ?? primaryTabForSection(next));
    setDedicated(to.dedicated ?? null);
    setSection(next);
    setProjectPath(to.path);
    setProjectPage(to.page ?? null);
    setOrganizationId(to.organization);
    setOrganizationPage(to.organizationPage ?? null);
    setTarget(to.row ?? null);
    changeQuery("");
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
    if (tab.id !== "account") {
      setOrganizationId(undefined);
      setOrganizationPage(null);
    }
    setTarget(null);
    changeQuery("");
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
  const mountedSectionForSearch = dedicated ? null : section;

  return (
    <SettingsLeaveGuardContext.Provider value={leaveGuards}>
      <main
        aria-label="Settings"
        onClick={(event) => { if (event.target === event.currentTarget) close(); }}
        className="fixed inset-0 z-(--z-dialog-overlay) flex items-center justify-center bg-black/50 p-3 backdrop-blur-[2px] sm:p-6"
      >
        <div
          data-testid="settings-modal"
          className="flex h-[min(680px,calc(100dvh-2rem))] w-full max-w-[960px] min-h-0 min-w-0 overflow-hidden rounded-[24px] bg-popover text-popover-foreground shadow-[0_24px_80px_rgba(0,0,0,0.48),inset_0_0_0_0.5px_var(--border)]"
        >
          <aside className="flex h-full min-h-0 w-[228px] shrink-0 flex-col border-r border-hairline bg-chrome/90">
            <div className="flex h-13 shrink-0 items-center justify-between gap-2 px-3.5 pt-1">
              <h1 className="text-sm font-semibold tracking-tight text-foreground">Settings</h1>
              <button
                type="button"
                aria-label="Back to app"
                aria-keyshortcuts="Escape"
                onClick={close}
                className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <ArrowLeft aria-hidden className="size-3 shrink-0" />
                <span className="whitespace-nowrap">Back to app</span>
                <kbd aria-hidden className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 font-sans text-2xs leading-4 text-faint">esc</kbd>
              </button>
            </div>

            <div className="mx-3 mb-2 flex h-9 shrink-0 items-center gap-2 rounded-full border border-border-subtle bg-surface-subtle px-3 transition-colors hover:border-border-control focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-ring/20">
              <Search className="size-3.5 shrink-0 text-faint" />
              <input
                ref={inputRef}
                role="combobox"
                aria-label="Search settings"
                aria-autocomplete="list"
                aria-expanded={searching}
                aria-controls={searching ? "settings-search-results" : undefined}
                aria-activedescendant={searching && results[selected] ? resultId(results[selected].id) : undefined}
                placeholder="Search settings…"
                autoComplete="off"
                spellCheck={false}
                value={query}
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
              {!query && <kbd className="shrink-0 rounded border border-hairline px-1 font-sans text-xs leading-4 text-faint">{bindingText("mod+f")}</kbd>}
              {query && <Button variant="ghost" size="icon-sm" aria-label="Clear settings search" className="-mr-1.5 size-6 rounded-full" onClick={() => { changeQuery(""); inputRef.current?.focus(); }}><X /></Button>}
            </div>

            <nav aria-label="Settings sections" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2.5 pb-4 pt-1 scrollbar-thin">
              {PRIMARY_SETTINGS_TABS.map((tab) => {
                const Icon = tab.icon;
                const active = !searching && primaryTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => choosePrimaryTab(tab)}
                    className={navClass(active)}
                  >
                    <Icon aria-hidden className="size-4 shrink-0" />
                    <span className="truncate">{tab.label}</span>
                    {tab.id === "account" && pendingInvites > 0 && <InviteBadge count={pendingInvites} className="ml-auto" />}
                  </button>
                );
              })}
            </nav>
          </aside>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-popover">
            <div className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline px-6 empty:hidden">
              {!dedicated && section === "repositories" && project && !searching && (
                <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-xs text-faint">
                  <Settings aria-hidden className="size-3.5 shrink-0" />
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                  <span className="whitespace-nowrap">Projects</span>
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                  <span className="min-w-0 truncate">{project.name}</span>
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                  <span aria-current="page" className="whitespace-nowrap text-muted-foreground">{pageLabel}</span>
                </nav>
              )}
              {!dedicated && organization && !searching && (
                <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-xs text-faint">
                  <Settings aria-hidden className="size-3.5 shrink-0" />
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                  <span className="whitespace-nowrap">Organizations</span>
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                  <span className="min-w-0 truncate">{organizationName(organization)}</span>
                  <ChevronRight aria-hidden className="size-3 shrink-0" />
                  <span aria-current="page" className="whitespace-nowrap text-muted-foreground">{organizationPageLabel}</span>
                </nav>
              )}
              <div className="ml-auto flex min-w-0 items-center gap-2 empty:hidden">
                <OpenSettingsFileButton projectPath={!dedicated && section === "repositories" && project && project.kind !== "folder" ? project.path : null} />
              </div>
            </div>

            <div className="flex min-h-0 flex-1">
              <section
                ref={content}
                className={cn(
                  "min-w-0 flex-1 overflow-y-auto scrollbar-thin",
                  "[&_[data-setting-highlight]]:rounded-md [&_[data-setting-highlight]]:transition-[background-color,box-shadow] [&_[data-setting-highlight]]:duration-700 [&_[data-setting-highlight]]:ease-out motion-reduce:[&_[data-setting-highlight]]:transition-none",
                  "[&_[data-setting-highlight=on]]:bg-selected [&_[data-setting-highlight=on]]:shadow-[0_0_0_6px_var(--color-selected),0_0_0_7px_color-mix(in_oklab,var(--color-accent)_40%,transparent)]",
                )}
                aria-labelledby={searching ? "settings-results-title" : "settings-section-title"}
              >
                <div className="mx-auto w-full max-w-[46rem] px-7 pt-2 empty:hidden"><SettingsFileError /></div>

                {searching && (
                  <div className="mx-auto w-full max-w-[46rem] px-7 pb-8 pt-3">
                    <h2 id="settings-results-title" className="break-words text-xl font-semibold tracking-tight">Results for “{query.trim()}”</h2>
                    {results.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{settingsSearchSummary(results)} · ↑↓ to move · ↵ opens the setting · esc clears</p>}
                    <div ref={resultsRef} id="settings-search-results" role="grid" aria-label="Settings search results" className="mt-3">
                      {pages.map((pageGroup) => {
                        const Icon = SECTION_ICONS[pageGroup.section];
                        return (
                          <div key={pageGroup.section} role="rowgroup" aria-labelledby={`settings-results-${pageGroup.section}`}>
                            <div id={`settings-results-${pageGroup.section}`} className="mb-1.5 mt-4 px-3 text-2xs font-medium uppercase tracking-[0.07em] text-faint">{pageGroup.title}</div>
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
                                    "flex w-full cursor-default items-center gap-5 rounded-xl px-3.5 py-2.5 text-left outline-none transition-colors",
                                    current ? "bg-selected ring-1 ring-accent/35" : "hover:bg-surface-hover",
                                  )}
                                >
                                  <div role="gridcell" className="flex min-w-0 flex-1 items-center gap-4">
                                    <button
                                      type="button"
                                      tabIndex={-1}
                                      onClick={(event) => { event.stopPropagation(); open(match); }}
                                      className="flex min-w-0 flex-1 items-center gap-4 text-left outline-none"
                                    >
                                      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                                      <span className="flex min-w-0 flex-1 flex-col [&_mark]:rounded-[3px] [&_mark]:bg-accent/25 [&_mark]:px-px [&_mark]:[font-weight:inherit]">
                                        <span className="text-sm font-medium text-foreground"><HighlightedText text={match.row.title} ranges={match.titleRanges} /></span>
                                        <span title={match.row.description} className="truncate text-xs text-muted-foreground"><HighlightedText text={match.row.description} ranges={match.descriptionRanges} /></span>
                                      </span>
                                    </button>
                                  </div>
                                  <div role="gridcell" ref={slotRef(match.id)} data-result-control="" className="flex shrink-0 items-center empty:hidden" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} />
                                  {current && <Return aria-hidden className="size-3.5 shrink-0 text-faint" />}
                                </div>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                    <SearchPageAlerts root={content} pages={pages} />
                    <SettingControlSlots.Provider value={slots}>
                      <div hidden aria-hidden>
                        {pages
                          .filter((pageGroup) => pageGroup.section !== mountedSectionForSearch && LIVE_CONTROL_SECTIONS.has(pageGroup.section) && pageGroup.matches.some((match) => slots.has(match.id)))
                          .map((pageGroup) => (
                            <div key={pageGroup.section} data-search-page={pageGroup.section}>{settingsSectionRenderers[pageGroup.section]({ onOpenSkills })}</div>
                          ))}
                      </div>
                    </SettingControlSlots.Provider>
                    {!results.length && (
                      <div role="status" className="tx-card-calm mt-4 rounded-2xl px-4 py-8 text-center">
                        <p className="text-sm font-medium text-foreground">No settings match “{query.trim()}”</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          Try fewer letters, or{" "}
                          <button
                            type="button"
                            className="text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            onClick={() => choose("shortcuts")}
                          >
                            search keyboard shortcuts
                          </button>.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                <div
                  hidden={searching}
                  className={cn("mx-auto w-full px-7 pb-12 pt-5", !dedicated && section === "stats" ? "max-w-[58rem]" : "max-w-[46rem]")}
                >
                  {showSubTabs && (
                    <div
                      role="tablist"
                      aria-label={`${activePrimarySpec.label} sections`}
                      className="mb-5 flex flex-wrap items-center gap-1.5 border-b border-hairline pb-3"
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
                  )}

                  {!dedicated && section === "repositories" && (
                    <div className="mb-5 flex flex-col gap-2.5 rounded-2xl border border-hairline bg-veil-card/70 p-3">
                      <div role="group" aria-label="Projects" className="flex flex-wrap items-center gap-1.5">
                        {repositories.length ? repositories.map((repository) => {
                          const selectedRepo = project?.path === repository.path;
                          return (
                            <button
                              key={repository.path}
                              type="button"
                              title={repository.path}
                              aria-pressed={selectedRepo}
                              onClick={() => choose("repositories", { path: repository.path, page: "general" })}
                              className={cn(
                                "inline-flex h-8 max-w-full items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                                selectedRepo
                                  ? "border-ring/50 bg-selected text-foreground"
                                  : "border-hairline bg-surface-subtle text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                              )}
                            >
                              <ProjectGlyph project={repository} size={15} />
                              <span className="truncate">{repository.name}</span>
                            </button>
                          );
                        }) : <span className="px-2 py-1 text-xs text-faint">No projects added.</span>}
                      </div>
                      {project && (
                        <div role="group" aria-label={`${project.name} settings`} className="flex flex-wrap items-center gap-1 border-t border-hairline pt-2.5">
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
                      )}
                    </div>
                  )}

                  {!dedicated && section === "organizations" && (
                    <div className="mb-5 flex flex-col gap-2.5 rounded-2xl border border-hairline bg-veil-card/70 p-3">
                      <div role="group" aria-label="Organizations" className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          aria-current={!organization ? "page" : undefined}
                          onClick={() => chooseOrganization(null)}
                          className={subTabClass(!organization)}
                        >
                          <Building2 aria-hidden className="size-3.5 shrink-0" />
                          <span>All organizations</span>
                          <InviteBadge count={pendingInvites} />
                        </button>
                        {memberships.map((candidate) => {
                          const selectedOrg = organization?.id === candidate.id;
                          const name = organizationName(candidate);
                          return (
                            <button
                              key={candidate.id}
                              type="button"
                              title={name}
                              aria-pressed={selectedOrg}
                              onClick={() => chooseOrganization(candidate.id)}
                              className={cn(
                                "inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                                selectedOrg
                                  ? "border-ring/50 bg-selected text-foreground"
                                  : "border-hairline bg-surface-subtle text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                              )}
                            >
                              <OrgMark name={name} />
                              <span className="truncate">{name}</span>
                              <span className="shrink-0 text-xs font-normal text-faint">{ROLE_LABEL[candidate.role] ?? candidate.role}</span>
                            </button>
                          );
                        })}
                        {!privacy && (
                          <button
                            type="button"
                            onClick={createOrganization}
                            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-dashed border-hairline-strong px-3 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                          >
                            <Plus aria-hidden className="size-3.5 shrink-0" />
                            <span>Create organization</span>
                          </button>
                        )}
                      </div>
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
                    className={cn(!dedicated && section === "stats" ? "max-w-[58rem]" : "max-w-[46rem]")}
                    key={`${primaryTab}:${dedicated ?? ""}:${section}:${project?.path ?? ""}:${section === "repositories" ? page : ""}:${organization?.id ?? ""}:${organization ? organizationPageShown : ""}`}
                  >
                  <div className={cn("flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle pb-4", (!dedicated && ((section === "repositories" && project) || organization)) ? "mb-3" : "mb-5")}>
                    {dedicated ? (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id="settings-section-title" aria-describedby="settings-section-subtitle" className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">
                          {DEDICATED_COPY[dedicated].title}
                        </h2>
                        <p id="settings-section-subtitle" className="mt-1 text-xs leading-relaxed text-muted-foreground">
                          {DEDICATED_COPY[dedicated].subtitle}
                        </p>
                      </div>
                    ) : section === "repositories" && project ? (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id="settings-section-title" className="break-words text-xl font-semibold tracking-tight outline-none">{pageLabel}</h2>
                        <ProjectPageSubtitle project={project} page={page} />
                      </div>
                    ) : organization ? (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id="settings-section-title" className="break-words text-xl font-semibold tracking-tight outline-none">{organizationPageLabel}</h2>
                        <p className="mt-1 break-words text-xs text-muted-foreground">{organizationName(organization)} · you are {ORGANIZATION_ROLE[organization.role] ?? organization.role}</p>
                      </div>
                    ) : (
                      <div className="min-w-0 flex-1 basis-48">
                        <h2 ref={headingRef} tabIndex={-1} id="settings-section-title" aria-describedby="settings-section-subtitle" className="break-words text-xl font-semibold leading-7 tracking-tight outline-none">{SETTINGS_SECTIONS[section].title}</h2>
                        <SettingsDescription section={section} id="settings-section-subtitle" className="mt-1" />
                      </div>
                    )}
                    <div ref={setHeaderSlot} className="flex flex-wrap justify-end gap-2 empty:hidden" />
                  </div>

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
                        ) : dedicated === "conversations" ? (
                          <ConversationsSettingsTab />
                        ) : (
                          settingsSectionRenderers[section]({
                            onOpenSkills,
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

                  {!dedicated && <SectionBadgeLegend section={section} />}
                  </div>
                </div>
              </section>
            </div>
          </div>
        </div>
        <CantSaveToast settingTitle={userKeySettingTitle} />
      </main>
    </SettingsLeaveGuardContext.Provider>
  );
}

/** Beneath a project page's title: its folder and GitHub repository, or what Settings files lists. */
function ProjectPageSubtitle({ project, page }: { project: Project; page: ProjectPage }) {
  const [repository, setRepository] = useState<{ path: string; name: string | null } | null>(null);
  useEffect(() => {
    if (project.kind === "folder") return;
    let live = true;
    Promise.resolve().then(() => issues.githubRepo(project.path)).then((name) => { if (live) setRepository({ path: project.path, name: name ?? null }); }, () => {});
    return () => { live = false; };
  }, [project.path, project.kind]);
  if (page === "actions") return <p className="mt-1 text-xs text-muted-foreground">{ACTIONS_SUBTITLE}</p>;
  if (page === "settingsFiles") return <p className="mt-1 text-xs text-muted-foreground">Where {project.name}’s values come from, highest first. Edits made in an editor show up here within a second.</p>;
  const name = repository?.path === project.path ? repository.name : null;
  return <p className="mt-1 break-words text-xs text-muted-foreground"><span className="font-mono text-xs">{shortPath(project.path)}</span>{name && <> · {name}</>}</p>;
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

/** The badges a page can show: "Your value" on rows kept in the user file. */
function SectionBadgeLegend({ section }: { section: SettingsSection }) {
  const { file } = useSettingsFile();
  if (section === "general") return null;
  const kinds: readonly SourceBadgeKind[] = file && sectionShowsUserValues(section) ? ["yours"] : [];
  return <BadgeLegend kinds={kinds} />;
}
