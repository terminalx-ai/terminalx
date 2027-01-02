import { dashboardPreferences, DEFAULT_DASHBOARD_PREFERENCES, type DashboardPreferences } from "@terminalx/portable/dashboard";
import { useCallback, useSyncExternalStore } from "react";
import { appWindow } from "@/lib/appWindow";
import { FIRST_RUN_PERMISSION_MODE } from "@terminalx/portable/agentSettings";
import { SHORTCUTS_VERSION, migrateShortcuts, shortcutsVersionOf } from "@/lib/shortcutMigration";
import { applyTypographyVars, clampTerminalFontSize, coerceCodeFont, DEFAULT_TERMINAL_FONT_SIZE, sanitizeFontName } from "@/lib/fonts";
import { applyCodeThemeCss, coerceCodeTheme, coerceMarkdownStyle } from "@/lib/codeThemes";
import { syncAppZoom, zoomFactorToPercent, zoomPercentToFactor } from "@/lib/appZoom";
import type { IssueListFilter } from "@/lib/issueListFilter";
import type { IssuePipelineSettings } from "@/types/issuePipeline";
import { DEFAULT_COMPLETION_SOUND, isCompletionSoundId } from "@/lib/completionSounds";
import { emptyFavouriteSlots, normalizeFavouriteSlots, type FavouriteModelSlot } from "@/lib/favouriteModels";
import { migrateFavourites, normalizeFavourites, type FavouriteModel } from "@/lib/favourites";
import { normalizeReviewModel, type ReviewModelChoice } from "@/lib/modelChoice";
import {
  clampTerminalScrollbackMb,
  DEFAULT_TERMINAL_SCROLLBACK_MB,
  normalizeDefaultNewTab,
  normalizeNewTabPresets,
  type DefaultNewTab,
  type NewTabPreset,
} from "@/lib/newTabPresets";
import userPreferenceDefaults from "./userPreferenceDefaults.json";

/**
 * User-facing preferences live in settings.json after the one-time migration.
 * Transient navigation/layout state stays in localStorage.
 */
/** A prompt kept to send again: offered as `/name` and `;keyword` in the composer, which puts its text in. */
export interface PromptSnippet {
  id: string;
  name: string;
  title?: string;
  keyword?: string;
  text: string;
}

/** One favourite model slot: what a new chat starts with when it is picked. */
export interface FavouriteSlot {
  agent: string;
  model: string;
  effort: string | null;
  mode: string | null;
  fast: boolean;
}

export type PersonalPromptKey = "general" | "review" | "createPr" | "resolveConflicts" | "branchNames";
export type SidebarGroupBy = "project" | "repo" | "environment" | "status" | "none";
export type SidebarLastActivity = "any" | "7d" | "14d" | "21d";
export type SidebarEnvironmentFilter = "all" | "local" | "remote";
export type ConversationWidth = "compact" | "default" | "wide" | "full";
export type ContextQuotaIndicator = "off" | "menu" | "inline";
export type OnboardingStatus = "pending" | "completed" | "dismissed";

/** Effective sidebar grouping derived from `sidebarLayout` and `sidebarGroupBy`. */
export function effectiveSidebarGroupBy(prefs: Pick<Prefs, "sidebarLayout" | "sidebarGroupBy">): SidebarGroupBy {
  if (prefs.sidebarLayout === "status") return "status";
  if (prefs.sidebarLayout === "list") return "none";
  if (prefs.sidebarGroupBy === "repo" || prefs.sidebarGroupBy === "environment") return prefs.sidebarGroupBy;
  return "project";
}

export interface Prefs {
  dashboard: DashboardPreferences;
  linkBrowser: "terminalx" | "system" | "ask";
  /** The reader used Settings or remembered a browser choice, rather than inheriting a default. */
  linkBrowserChosen: boolean;
  linkActions: boolean;
  /** Has made a share link: Share opens on its settings, with How sharing works for the introduction. */
  shareOnboarded: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  /** Zen mode (PRO-134): hides sidebar, right panel, tab strip and status bar across session switches. */
  zenMode: boolean;
  colourLineCounts: boolean;
  panelOpen: boolean;
  /** A session's tabs as a row under the title bar. Off leaves them to the sidebar alone. */
  tabStrip: boolean;
  /**
   * Where several sessions on one branch are kept: as tabs beside each other
   * in the tab bar, with one row for the branch in the sidebar, or listed
   * under the branch in the sidebar, with the tab bar holding only the open
   * session's own tabs. One or the other, never both. With no tab bar it is
   * the sidebar (see `branchSessionsAsTabs` in `@/lib/tabLayouts`).
   */
  branchSessions: "tabs" | "sidebar";
  panelWidth: number;
  diffMode: "unified" | "split";
  diffHideWhitespace: boolean;
  diffWrap: boolean;
  /** Explicit per-source, per-path choices. Missing keys follow diffWrap. */
  diffWrapFiles: Record<string, boolean>;
  /**
   * The terminal dock below the right panel's tabs: whether it is shown at all
   * (`panelTerminalDock`, on by default as a collapsed bar), whether it is
   * unfolded (`panelTerminalOpen`), and its height. Unfolding it from anywhere
   * ("Move to dock", "Show setup log", a run) also shows it, and it stays shown
   * until hidden from the dock's header button or the panel's + More menu.
   */
  panelTerminalDock: boolean;
  panelTerminalOpen: boolean;
  panelTerminalHeight: number;
  /**
   * The terminal drawer under the chat in the middle column: whether it is
   * open and its height. The height starts from the right panel dock's saved
   * one; it starts closed. Unfolding the panel's dock (`panelTerminalOpen`)
   * never opens it: each place opens on its own.
   */
  terminalDrawerOpen: boolean;
  terminalDrawerHeight: number;
  editorPaneWidth: number;
  /** A file tab's source view (PRO-297): wrap long lines, and draw spaces and tabs. Separate from the diff view's options. */
  editorWrap: boolean;
  editorShowWhitespace: boolean;
  updateChannel: "stable" | "beta";
  /** Install and relaunch a downloaded update once no tab is working or holding a queued message (PRO-147 / PRO-304). */
  restartToUpdateWhenIdle: boolean;
  /** Look for new releases of the agents' CLIs, and say so in the corner and the sidebar. */
  agentUpdateNotices: boolean;
  sounds: boolean;
  /** Agent sound volume percentage (0–100). */
  soundVolume: number;
  /** Automatically sync files for new cloud workspaces when opening a local terminal or running a local task (PRO-143). */
  syncFilesInNewCloudWorkspaces: boolean;
  /** Completion tone played when a turn finishes (PRO-147). */
  completionSound: "none" | "soft-chime" | "two-tone" | "glass-tap" | "typewriter-bell" | "shutter-click" | "raccoon-chirp" | "bubble-pop" | "wood-block";
  /** Composer send key preference; kept in sync with composer.send / composer.newLine (PRO-147). */
  sendKey: "enter" | "mod+enter";
  /** Hide the stock "You're absolutely right!" opener in agent replies (PRO-147). */
  hideSycophanticOpener: boolean;
  /** PRO-141: an in-app notification and a macOS banner when a teammate @mentions you. Who follows is unchanged. */
  mentionNotifications: boolean;
  /** A notice when an Autopilot pull request is ready for a person to merge. */
  readyToMergeNotifications: boolean;
  /** The island beside the notch, and how much it says. macOS only; elsewhere it is kept and does nothing. */
  island: "everything" | "sessionName" | "nothing" | "off";
  /** Show running sessions in the island. */
  islandShowRunning: boolean;
  /** Show sessions that need approval, an answer, or attention in the island. */
  islandShowNeedsYou: boolean;
  /** Show recently completed sessions in the island. */
  islandShowRecentCompleted: boolean;
  /** Show stopped Autopilot issues and Linear/GitHub tickets in the island. */
  islandShowIssues: boolean;
  animations: boolean;
  fontScale: "sm" | "md" | "lg";
  /** App-wide webview zoom percentage (50–300 in 10% steps, PRO-165). */
  appZoom: number;
  /** Code font preset for editors, diffs and code blocks (PRO-165). */
  codeFont: "geist-mono" | "ia-writer-mono" | "custom";
  /** Custom font family name when `codeFont` is "custom" (PRO-165). */
  codeFontCustom: string;
  /** Enable programming ligatures in editors, diffs and code blocks (PRO-165). */
  codeLigatures: boolean;
  /** Syntax highlighting theme for editors, diffs and chat code blocks (PRO-168). */
  codeTheme: "den" | "catppuccin-mocha" | "dracula" | "nord" | "tokyo-night" | "gruvbox-dark" | "solarized-dark" | "catppuccin-latte" | "github-light";
  /** Document style for markdown file previews only (PRO-168). */
  markdownStyle: "default" | "tufte";
  /** Optional custom terminal font family name; empty uses Geist Mono (PRO-165). */
  terminalFont: string;
  /** Terminal font size in pixels, 10–20 (PRO-165). */
  terminalFontSize: number;
  /** Terminal scrollback size in MB, 1–64, default 10 (PRO-192). */
  terminalScrollbackMb: number;
  /** User-defined terminal command presets shown under Presets in the + menu (PRO-192). */
  newTabPresets: NewTabPreset[];
  /** Default tab opened on ⌘T and primary + click (PRO-192). Empty opens the menu. */
  defaultNewTab: DefaultNewTab;
  transcriptLayout: "wide" | "chat";
  /** Maximum column width of the chat transcript and composer. */
  conversationWidth: ConversationWidth;
  /** Where the composer's context and quota indicator is shown. */
  contextQuotaIndicator: ContextQuotaIndicator;
  /** Optimize animations, focus outlines, hover controls, and live announcements for screen readers. */
  screenReaderMode: boolean;
  foldToolCalls: boolean;
  /** Under each finished turn, a chip per file it changed with the lines added and removed. */
  turnChanges: boolean;
  /** Show overlapping provider brand icons inside multi-provider session rows in the left sidebar. */
  sidebarProviderIcons: boolean;
  secondOpinionButton: boolean;
  /** Explicit consent to send staged diffs to the selected agent for a commit subject. */
  writeCommitMessagesWithAgent: boolean;
  /** A mark per prompt down the transcript's right edge: hover to read one, click to go to it. */
  promptMap: boolean;
  /** "Also reset files" in the Reset chat dialog: the reader's last choice. */
  resetFiles: boolean;
  /** Appended to the prompt that sends failed CI logs to an agent. */
  fixErrorsInstructions: string;
  /** Extra instructions appended to agent Create PR prompts (PRO-253). */
  createPrInstructions: string;
  /** Hide Merge while any check has failed, including optional checks (PRO-255). */
  treatOptionalChecksAsBlocking: boolean;
  /** Where to open pull requests externally: GitHub, Linear, or Graphite (PRO-255). */
  openPrIn: "github" | "linear" | "graphite";
  /** Automatically suggest and rename unpushed placeholder branches after the first message (PRO-255). */
  nameBranchesFromFirstMessage: boolean;
  /** Rename the session title when its branch is automatically named (PRO-255). */
  renameSessionWithBranch: boolean;
  /** Show a GitHub Automerge toggle button in the PR panel (PRO-255). */
  showAutomergeButton: boolean;
  /** Allow coding sessions to run `gh pr merge` directly; off enforces TerminalX's merge-gate prompt policy. */
  allowSessionsToMergePrs: boolean;
  /** Tell agents they may split work into stacked pull requests (PRO-257). */
  useStackedPrs: boolean;
  /** Prompts saved from a turn's menu (PRO-379), offered by name under / in the composer. */
  promptSnippets: PromptSnippet[];
  /** Favourite model slots (PRO-154): five places, slot 1 the default for new chats. */
  favouriteSlots: (FavouriteSlot | null)[];
  /** Personal per-action prompts (PRO-154), sent after the organization's. Fix failing checks is `fixErrorsInstructions`. */
  actionPrompts: Partial<Record<PersonalPromptKey, string>>;
  /**
   * The system's spelling correction, smart quotes and dashes, and text
   * replacements in the fields where the reader writes to an agent, and in the
   * notes beside them (see `@/lib/autocorrect`). Off unless the reader turned it on.
   */
  autocorrect: boolean;
  /** Pasting plain text over 5,000 characters attaches it as a file with an `@path` mention (PRO-238). */
  longPasteAsAttachment: boolean;
  /** Render the composer with inline atom chips for mentions, commands, skills and linked folders (PRO-205). */
  richComposer: boolean;
  /** The composer's AI Editor button. A draft leaves only when the reader asks. */
  aiEditor: boolean;
  /** Verified writing model used by the AI Editor. */
  aiEditorModel: "claude:haiku" | "claude:sonnet";
  /** Spelling variant the AI Editor uses; "system" follows the OS locale. */
  englishVariant: "system" | "en-US" | "en-GB";
  /**
   * On a Mac, Option in a terminal is Meta, for the shell's Option-B and
   * Option-F. Off, Option types what the keyboard layout puts on it, such as
   * `@`, `[` or `|` on many European layouts. On unless the reader turned it off.
   */
  optionAsMeta: boolean;
  followUps: "now" | "hold";
  lastProject: string | null;
  lastAgent: string;
  /** True once the user explicitly chose an agent (or configured Slot 1), distinguishing it from the built-in `"claude"` fallback. */
  lastAgentChosen: boolean;
  lastModel: Record<string, string>;
  lastEffort: Record<string, string>;
  /** @deprecated Migrated into `favourites`. Slot 1 mirrors supported defaults for older launchers. */
  favouriteModelSlots: (FavouriteModelSlot | null)[];
  /** Unified Favourites list (`@/lib/favourites`): first 5 carry shortcuts, index 0 is the new-chat default when chosen. */
  favourites: FavouriteModel[];
  /** True once the earlier saved-model stores have been migrated into `favourites`. */
  favouritesMigrated: boolean;
  /** Model used by on-demand Review and second-opinion actions (PRO-242); null follows the default model. */
  reviewModel: ReviewModelChoice | null;
  /** Default external editor/IDE/terminal id for Open in (PRO-247). */
  defaultExternalApp: string | null;
  /** Most recently used external app ids, newest first (PRO-247). */
  recentExternalApps: string[];
  /**
   * The permission mode new chats start in: the last one the reader picked,
   * and Ask every time on a profile where they never picked one.
   */
  lastMode: string;
  prActivityOrder: "newest" | "oldest";
  issueProvider: "github" | "linear" | "jira";
  /** The cloud project the Issues view shows (`cloud:<orgId>:<identity>`); null for `lastProject`, a project on this computer. */
  issueCloudProject: string | null;
  /** Issue pipeline settings of cloud projects, by project key. Kept here; each issue session started from here takes them to its workspace. */
  cloudIssuePipelines: Record<string, IssuePipelineSettings>;
  /** 1: `cloudIssuePipelines` stores a launch switch only once it is chosen (#700). */
  cloudIssuePipelinesVersion: number;
  /** The Issues list's filter and sort, by project and tracker (`issueFilterKey`). */
  issueFilters: Record<string, Partial<IssueListFilter>>;
  useWorktree: boolean;
  /** The reader ticked "don't ask again" on the bypass warning. */
  bypassConfirmed: boolean;
  /**
   * Sidebar sections the reader expanded or collapsed, by key (`local`, or
   * `org:<orgId>`). Local and live organizations with projects start
   * expanded; empty organizations start collapsed until opened deliberately.
   */
  sidebarSections: Record<string, "expanded" | "collapsed">;
  /** Organization visibility on this desktop. Local is always shown. */
  hiddenOrganizations: string[];
  organizationDisplay: "all" | "one";
  selectedOrganization: string | null;
  /**
   * The sidebar's shape: "simple" groups the conversations under their
   * projects; "list" is one flat list of chats, newest first, as a messaging
   * app draws it; "status" groups individual sessions by their manual status.
   */
  sidebarLayout: "simple" | "list" | "status";
  sidebarSort: "updated" | "created" | "custom";
  sidebarProject: string | null;
  sidebarShowArchived: boolean;
  /** Sidebar grouping mode (project, repo, environment, status, or none). */
  sidebarGroupBy: SidebarGroupBy;
  /** Recency window filter for sidebar sessions. */
  sidebarLastActivity: SidebarLastActivity;
  /** Environment filter for sidebar sessions (all, local, or remote). */
  sidebarEnvironment: SidebarEnvironmentFilter;
  /** Show automation-spawned sessions in the sidebar. */
  sidebarShowAutomations: boolean;
  /** Show plugin/bot-started sessions in the sidebar. */
  sidebarShowPlugins: boolean;
  /** Show a second-line worktree/branch subtitle on sidebar conversation rows. */
  sidebarSubtitleWorktree: boolean;
  /** Show quiet pull-request state icons on sidebar conversation rows. */
  sidebarDecorationsPr: boolean;
  /** Automatically pin active conversations when sending a prompt. */
  sidebarAutoPin: boolean;
  /**
   * Cloud projects the reader added with "+ Add project", per organization:
   * repository identities (`host/owner/name`). Projects with workspaces show
   * without being added.
   */
  cloudProjects: Record<string, string[]>;
  /**
   * Blank cloud projects (no repository) added with "New project…" but not
   * created yet, per organization, by name. Adding one spends nothing: its
   * workspace is created when its first session starts, and from then on it
   * is known by that workspace's name on every device.
   */
  cloudBlankProjects: Record<string, string[]>;
  /**
   * Cloud projects the reader pinned, per organization, as repository
   * identities, as windows kept them before #1403. The app keeps them now
   * (`@/lib/cloudPins`), where a paired phone reads them too: what is left
   * here is moved there once and then cleared. Nothing else reads it.
   */
  cloudPinned: Record<string, string[]>;
  /** Cloud projects the reader collapsed, by project key (`cloud:<orgId>:<identity>`); expanded by default. */
  cloudCollapsed: Record<string, true>;
  /**
   * Personal named sections of cloud projects (see `@/lib/cloudSidebarSections`),
   * by account email, then organization id, in the reader's order.
   */
  cloudSections: Record<string, Record<string, CloudSidebarSection[]>>;
  /**
   * Keyboard shortcuts the reader changed, by action id (see `@/lib/shortcuts`):
   * the bindings that replace the action's defaults, an empty list for none.
   * Kept per machine. An action not listed uses its defaults.
   */
  shortcuts: Record<string, string[]>;
  /** Which version's action ids `shortcuts` is written in (see `@/lib/shortcutMigration`). */
  shortcutsVersion: number;
  /**
   * The sidebar's session filter per person, by account email (`local` while
   * signed out). Only a filter that is on is kept; someone not listed sees
   * every session. One person's choice never carries over to another.
   */
  sidebarFilters: Record<string, "unread" | "needs">;
  /** The folder the reader last cloned or created a project in; the next one is suggested there. */
  projectsDir: string | null;
  /**
   * PRO-241: the first-run intro beside sign-in, behind its key (`desktop.intro-slides.v1`, off by default; Settings →
   * Experimental → Intro). The slide it was on, so a quit resumes there, and whether signing in or Continue ended it.
   */
  introSlides: boolean;
  introStep: number;
  introDone: boolean;
  /** First-run 60-second Quick Setup status stored in settings.json so returning users are never nagged. */
  onboardingStatus: OnboardingStatus;
}

const CLOUD_ISSUE_PIPELINES_VERSION = 1;

const DEFAULTS: Prefs = {
  dashboard: DEFAULT_DASHBOARD_PREFERENCES,
  linkBrowser: "ask",
  linkBrowserChosen: false,
  linkActions: true,
  shareOnboarded: false,
  sidebarOpen: true,
  sidebarWidth: 280,
  zenMode: false,
  colourLineCounts: false,
  panelOpen: false,
  tabStrip: false,
  branchSessions: "sidebar",
  panelWidth: 400,
  diffMode: "unified",
  diffHideWhitespace: false,
  diffWrap: true,
  diffWrapFiles: {},
  panelTerminalDock: true,
  panelTerminalOpen: false,
  panelTerminalHeight: 260,
  terminalDrawerOpen: false,
  terminalDrawerHeight: 260,
  editorPaneWidth: 520,
  editorWrap: false,
  editorShowWhitespace: false,
  updateChannel: "stable",
  restartToUpdateWhenIdle: false,
  agentUpdateNotices: true,
  sounds: true,
  soundVolume: 100,
  syncFilesInNewCloudWorkspaces: false,
  completionSound: DEFAULT_COMPLETION_SOUND,
  sendKey: "enter",
  hideSycophanticOpener: false,
  mentionNotifications: true,
  readyToMergeNotifications: true,
  island: "everything",
  islandShowRunning: true,
  islandShowNeedsYou: true,
  islandShowRecentCompleted: true,
  islandShowIssues: false,
  animations: true,
  fontScale: "md",
  appZoom: 100,
  codeFont: "geist-mono",
  codeFontCustom: "",
  codeLigatures: false,
  codeTheme: "den",
  markdownStyle: "default",
  terminalFont: "",
  terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
  terminalScrollbackMb: DEFAULT_TERMINAL_SCROLLBACK_MB,
  newTabPresets: [],
  defaultNewTab: "",
  transcriptLayout: "chat",
  conversationWidth: "default",
  contextQuotaIndicator: "menu",
  screenReaderMode: false,
  // On: a settled turn's steps fold behind one summary row; opened, they read in the order the agent did them.
  foldToolCalls: true,
  turnChanges: true,
  sidebarProviderIcons: true,
  secondOpinionButton: false,
  writeCommitMessagesWithAgent: false,
  promptMap: true,
  resetFiles: false,
  fixErrorsInstructions: "",
  createPrInstructions: "",
  treatOptionalChecksAsBlocking: false,
  openPrIn: "github",
  nameBranchesFromFirstMessage: true,
  renameSessionWithBranch: false,
  showAutomergeButton: false,
  allowSessionsToMergePrs: true,
  useStackedPrs: false,
  promptSnippets: [],
  favouriteSlots: [],
  actionPrompts: {},
  autocorrect: false,
  longPasteAsAttachment: true,
  richComposer: false,
  aiEditor: true,
  aiEditorModel: "claude:haiku",
  englishVariant: "system",
  optionAsMeta: true,
  followUps: "now",
  lastProject: null,
  lastAgent: "claude",
  lastAgentChosen: false,
  lastModel: {},
  lastEffort: {},
  favouriteModelSlots: emptyFavouriteSlots(),
  favourites: [],
  favouritesMigrated: false,
  reviewModel: null,
  defaultExternalApp: null,
  recentExternalApps: [],
  lastMode: FIRST_RUN_PERMISSION_MODE,
  prActivityOrder: "newest",
  issueProvider: "github",
  issueCloudProject: null,
  cloudIssuePipelines: {},
  cloudIssuePipelinesVersion: CLOUD_ISSUE_PIPELINES_VERSION,
  issueFilters: {},
  useWorktree: true,
  bypassConfirmed: false,
  sidebarSections: {},
  sidebarLayout: "simple",
  sidebarSort: "updated",
  sidebarProject: null,
  sidebarShowArchived: false,
  sidebarGroupBy: "project",
  sidebarLastActivity: "any",
  sidebarEnvironment: "all",
  sidebarShowAutomations: true,
  sidebarShowPlugins: true,
  sidebarSubtitleWorktree: false,
  sidebarDecorationsPr: true,
  sidebarAutoPin: false,
  hiddenOrganizations: [],
  organizationDisplay: "all",
  selectedOrganization: null,
  cloudProjects: {},
  cloudBlankProjects: {},
  cloudPinned: {},
  cloudCollapsed: {},
  cloudSections: {},
  shortcuts: {},
  shortcutsVersion: SHORTCUTS_VERSION,
  sidebarFilters: {},
  projectsDir: null,
  introSlides: false,
  introStep: 0,
  introDone: false,
  onboardingStatus: "pending",
};

const KEY = "raccoon.prefs";
// Window layout choices have their own record; another window cannot overwrite them.
const WINDOW_KEYS = [
  "sidebarLayout",
  "sidebarSort",
  "sidebarProject",
  "sidebarShowArchived",
  "sidebarFilters",
  "sidebarSections",
  "sidebarGroupBy",
  "sidebarLastActivity",
  "sidebarEnvironment",
  "sidebarShowAutomations",
  "sidebarShowPlugins",
  "sidebarSubtitleWorktree",
  "sidebarDecorationsPr",
  "sidebarAutoPin",
] as const;
const windowKey = () => `${KEY}.sidebar.${appWindow()}`;
/** Independent chat labels are never reused. Keep only records for windows that still exist. */
export function sidebarChatWindowLabels(): string[] {
  try {
    const prefix = `${KEY}.sidebar.`;
    return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? "")
      .filter((key) => key.startsWith(`${prefix}chat-`)).map((key) => key.slice(prefix.length));
  } catch { return []; }
}

export function forgetSidebarWindow(label: string) {
  if (!label.startsWith("chat-")) return;
  try { localStorage.removeItem(`${KEY}.sidebar.${label}`); } catch { /* Storage may be unavailable. */ }
}

export function pruneSidebarWindows(active: readonly string[], candidates: readonly string[]) {
  for (const label of candidates) if (!active.includes(label)) forgetSidebarWindow(label);
}

function windowChoices(value: unknown): Partial<Prefs> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const prefs = value as Partial<Prefs>;
  return Object.fromEntries(WINDOW_KEYS.filter((key) => key in prefs).map((key) => [key, prefs[key]]));
}

/** One personal section of an organization's cloud projects. */
export interface CloudSidebarSection {
  id: string;
  name: string;
  /** Project identities (`host/owner/name` or `blank/<name>`), each in one section at most. */
  projects: string[];
  /** Workspace ids; absent on legacy project sections until migration. */
  workspaces?: string[];
  icon?: string;
  sort?: "active" | "created" | "name";
  collapsed?: boolean;
}

/** Saved sections as written, minus anything malformed (a hand-edited or older file never breaks the sidebar). */
function cleanCloudSections(value: unknown): Prefs["cloudSections"] {
  const isObject = (item: unknown): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item);
  if (!isObject(value)) return {};
  const out: Prefs["cloudSections"] = {};
  for (const [who, orgs] of Object.entries(value)) {
    if (!isObject(orgs)) continue;
    for (const [orgId, sections] of Object.entries(orgs)) {
      if (!Array.isArray(sections)) continue;
      const kept = sections.filter((section): section is CloudSidebarSection => isObject(section) && typeof section.id === "string" && typeof section.name === "string" && Array.isArray(section.projects)).map((section) => ({ id: section.id, name: section.name, projects: section.projects.filter((id): id is string => typeof id === "string"),
        ...(Array.isArray(section.workspaces) ? { workspaces: section.workspaces.filter((id): id is string => typeof id === "string") } : {}),
        ...(typeof section.icon === "string" ? { icon: section.icon.slice(0, 16) } : {}),
        ...(["active", "created", "name"].includes(section.sort ?? "") ? { sort: section.sort } : {}),
        ...(typeof section.collapsed === "boolean" ? { collapsed: section.collapsed } : {}),
      }));
      if (kept.length) (out[who] ??= {})[orgId] = kept;
    }
  }
  return out;
}

let preferenceFileValues: Partial<Prefs> = {};
let hasSidebarSortChoice = false;

function load(legacyOnly = false): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    const legacy = raw ? JSON.parse(raw) : {};
    const fileValues = legacyOnly ? {} : preferenceFileValues;
    const savedWindow = legacyOnly ? null : localStorage.getItem(windowKey());
    let own = windowChoices({ ...legacy, ...fileValues });
    try { if (savedWindow) own = windowChoices(JSON.parse(savedWindow)); } catch { /* Ignore only the broken window record. */ }
    const parsed = { ...legacy, ...fileValues, ...own };
    const prefs = { ...DEFAULTS, ...parsed };
    prefs.dashboard = dashboardPreferences(prefs.dashboard);
    prefs.hiddenOrganizations = Array.isArray(prefs.hiddenOrganizations) ? [...new Set(prefs.hiddenOrganizations.filter((id: unknown) => typeof id === "string"))] : [];
    prefs.organizationDisplay = prefs.organizationDisplay === "one" ? "one" : "all";
    prefs.selectedOrganization = typeof prefs.selectedOrganization === "string" ? prefs.selectedOrganization : null;
    // The project tree ("detailed") is gone; anyone who had it gets the default.
    prefs.sidebarLayout = ["list", "status"].includes(prefs.sidebarLayout) ? prefs.sidebarLayout : "simple";
    prefs.sidebarSort = ["created", "custom"].includes(prefs.sidebarSort) ? prefs.sidebarSort : "updated";
    if (!legacyOnly) hasSidebarSortChoice = ["updated", "created", "custom"].includes(parsed.sidebarSort);
    prefs.sidebarProject = typeof prefs.sidebarProject === "string" ? prefs.sidebarProject : null;
    prefs.sidebarShowArchived = prefs.sidebarShowArchived === true;
    prefs.sidebarGroupBy = ["project", "repo", "environment", "status", "none"].includes(prefs.sidebarGroupBy)
      ? prefs.sidebarGroupBy
      : prefs.sidebarLayout === "status"
        ? "status"
        : prefs.sidebarLayout === "list"
          ? "none"
          : "project";
    prefs.sidebarLastActivity = ["any", "7d", "14d", "21d"].includes(prefs.sidebarLastActivity) ? prefs.sidebarLastActivity : "any";
    prefs.sidebarEnvironment = ["all", "local", "remote"].includes(prefs.sidebarEnvironment) ? prefs.sidebarEnvironment : "all";
    prefs.sidebarShowAutomations = prefs.sidebarShowAutomations !== false;
    prefs.sidebarShowPlugins = prefs.sidebarShowPlugins !== false;
    prefs.sidebarSubtitleWorktree = prefs.sidebarSubtitleWorktree === true;
    prefs.sidebarDecorationsPr = prefs.sidebarDecorationsPr !== false;
    prefs.sidebarAutoPin = prefs.sidebarAutoPin === true;
    prefs.zenMode = prefs.zenMode === true;
    prefs.panelTerminalDock = prefs.panelTerminalDock !== false;
    prefs.panelTerminalOpen = prefs.panelTerminalOpen === true;
    // A saved old-dock state is not carried over: that dock started folded, so the drawer starts closed (its height is kept).
    prefs.terminalDrawerOpen = parsed.terminalDrawerOpen === true;
    prefs.terminalDrawerHeight = [parsed.terminalDrawerHeight, parsed.panelTerminalHeight].find((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0) ?? DEFAULTS.terminalDrawerHeight;
    for (const key of ["sidebarFilters", "sidebarSections"] as const) {
      if (!prefs[key] || typeof prefs[key] !== "object" || Array.isArray(prefs[key])) prefs[key] = {};
    }
    prefs.introSlides = prefs.introSlides === true;
    prefs.introDone = prefs.introDone === true;
    prefs.introStep = Number.isInteger(prefs.introStep) && prefs.introStep >= 0 && prefs.introStep <= 3 ? prefs.introStep : 0;
    prefs.turnChanges = prefs.turnChanges !== false;
    prefs.sidebarProviderIcons = prefs.sidebarProviderIcons !== false;
    prefs.autocorrect = prefs.autocorrect === true;
    prefs.longPasteAsAttachment = prefs.longPasteAsAttachment !== false;
    prefs.richComposer = prefs.richComposer === true;
    prefs.aiEditor = prefs.aiEditor !== false;
    prefs.aiEditorModel = prefs.aiEditorModel === "claude:sonnet" ? "claude:sonnet" : "claude:haiku";
    prefs.englishVariant = prefs.englishVariant === "en-US" || prefs.englishVariant === "en-GB" ? prefs.englishVariant : "system";
    prefs.optionAsMeta = prefs.optionAsMeta !== false;
    prefs.followUps = prefs.followUps === "hold" ? "hold" : "now";
    prefs.sendKey = prefs.sendKey === "mod+enter" ? "mod+enter" : "enter";
    prefs.island = prefs.island === "sessionName" || prefs.island === "nothing" || prefs.island === "off" ? prefs.island : "everything";
    prefs.islandShowRunning = prefs.islandShowRunning !== false;
    prefs.islandShowNeedsYou = prefs.islandShowNeedsYou !== false;
    prefs.islandShowRecentCompleted = prefs.islandShowRecentCompleted !== false;
    prefs.islandShowIssues = prefs.islandShowIssues === true;
    prefs.completionSound = isCompletionSoundId(prefs.completionSound) ? prefs.completionSound : (prefs.sounds === false ? "none" : DEFAULT_COMPLETION_SOUND);
    prefs.soundVolume = typeof prefs.soundVolume === "number" && Number.isFinite(prefs.soundVolume)
      ? Math.max(0, Math.min(100, Math.round(prefs.soundVolume)))
      : 100;
    prefs.hideSycophanticOpener = prefs.hideSycophanticOpener === true;
    prefs.promptMap = prefs.promptMap !== false;
    prefs.restartToUpdateWhenIdle = prefs.restartToUpdateWhenIdle === true;
    prefs.agentUpdateNotices = prefs.agentUpdateNotices !== false;
    prefs.syncFilesInNewCloudWorkspaces = prefs.syncFilesInNewCloudWorkspaces === true;
    prefs.prActivityOrder = prefs.prActivityOrder === "oldest" ? "oldest" : "newest";
    prefs.diffMode = prefs.diffMode === "split" ? "split" : "unified";
    prefs.diffHideWhitespace = prefs.diffHideWhitespace === true;
    prefs.diffWrap = prefs.diffWrap !== false;
    prefs.editorWrap = prefs.editorWrap === true;
    prefs.editorShowWhitespace = prefs.editorShowWhitespace === true;
    prefs.appZoom = zoomFactorToPercent(zoomPercentToFactor(typeof prefs.appZoom === "number" ? prefs.appZoom : 100));
    prefs.codeFont = coerceCodeFont(prefs.codeFont);
    prefs.codeFontCustom = typeof prefs.codeFontCustom === "string" ? sanitizeFontName(prefs.codeFontCustom) : "";
    prefs.codeLigatures = prefs.codeLigatures === true;
    prefs.codeTheme = coerceCodeTheme(prefs.codeTheme);
    prefs.markdownStyle = coerceMarkdownStyle(prefs.markdownStyle);
    prefs.terminalFont = typeof prefs.terminalFont === "string" ? sanitizeFontName(prefs.terminalFont) : "";
    prefs.terminalFontSize = clampTerminalFontSize(prefs.terminalFontSize);
    prefs.terminalScrollbackMb = clampTerminalScrollbackMb(prefs.terminalScrollbackMb);
    prefs.newTabPresets = normalizeNewTabPresets(prefs.newTabPresets);
    prefs.defaultNewTab = normalizeDefaultNewTab(prefs.defaultNewTab);
    prefs.diffWrapFiles = prefs.diffWrapFiles && typeof prefs.diffWrapFiles === "object" && !Array.isArray(prefs.diffWrapFiles)
      ? Object.fromEntries(Object.entries(prefs.diffWrapFiles).filter(([, value]) => typeof value === "boolean")) : {};
    prefs.cloudSections = cleanCloudSections(prefs.cloudSections);
    prefs.issueCloudProject = typeof prefs.issueCloudProject === "string" && prefs.issueCloudProject.startsWith("cloud:") ? prefs.issueCloudProject : null;
    const pipelines = prefs.cloudIssuePipelines;
    prefs.cloudIssuePipelines = pipelines && typeof pipelines === "object" && !Array.isArray(pipelines) ? Object.fromEntries(Object.entries(pipelines).filter(([, value]) => !!value && typeof value === "object" && !Array.isArray(value))) : {};
    // Each entry is checked as it is read (`issueFilterFor`); only the map itself is checked here.
    if (!prefs.issueFilters || typeof prefs.issueFilters !== "object" || Array.isArray(prefs.issueFilters)) prefs.issueFilters = {};
    if (typeof prefs.fixErrorsInstructions !== "string") prefs.fixErrorsInstructions = "";
    if (typeof prefs.resetFiles !== "boolean") prefs.resetFiles = false;
    if (prefs.conversationWidth !== "compact" && prefs.conversationWidth !== "default" && prefs.conversationWidth !== "wide" && prefs.conversationWidth !== "full") {
      prefs.conversationWidth = "default";
    }
    if (prefs.contextQuotaIndicator !== "off" && prefs.contextQuotaIndicator !== "menu" && prefs.contextQuotaIndicator !== "inline") {
      prefs.contextQuotaIndicator = "menu";
    }
    if (typeof prefs.screenReaderMode !== "boolean") prefs.screenReaderMode = false;
    if (prefs.onboardingStatus !== "pending" && prefs.onboardingStatus !== "completed" && prefs.onboardingStatus !== "dismissed") {
      prefs.onboardingStatus = "pending";
    }
    prefs.fixErrorsInstructions = prefs.fixErrorsInstructions.slice(0, 8000);
    prefs.promptSnippets = Array.isArray(prefs.promptSnippets) ? prefs.promptSnippets.filter((snippet: Partial<PromptSnippet> | null): snippet is PromptSnippet =>
      !!snippet && typeof snippet.id === "string" && typeof snippet.name === "string" && typeof snippet.text === "string") : [];
    prefs.favouriteModelSlots = normalizeFavouriteSlots(prefs.favouriteModelSlots);
    if (parsed.favouritesMigrated === true) {
      prefs.favourites = normalizeFavourites(prefs.favourites);
      prefs.favouritesMigrated = true;
    } else {
      prefs.favourites = migrateFavourites(parsed);
      prefs.favouritesMigrated = true;
    }
    prefs.lastAgentChosen = typeof parsed.lastAgentChosen === "boolean"
      ? parsed.lastAgentChosen
      : prefs.lastAgent !== DEFAULTS.lastAgent;
    prefs.reviewModel = normalizeReviewModel(prefs.reviewModel);
    prefs.defaultExternalApp = typeof prefs.defaultExternalApp === "string" && prefs.defaultExternalApp.trim()
      ? prefs.defaultExternalApp.trim()
      : null;
    prefs.recentExternalApps = Array.isArray(prefs.recentExternalApps)
      ? [...new Set(prefs.recentExternalApps.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0))]
      : [];
    prefs.favouriteSlots = Array.isArray(prefs.favouriteSlots) ? prefs.favouriteSlots.slice(0, 5).map((slot: Partial<FavouriteSlot> | null) =>
      slot && typeof slot.agent === "string" && typeof slot.model === "string"
        ? { agent: slot.agent, model: slot.model, effort: typeof slot.effort === "string" ? slot.effort : null, mode: typeof slot.mode === "string" ? slot.mode : null, fast: slot.fast === true }
        : null) : [];
    prefs.actionPrompts = prefs.actionPrompts && typeof prefs.actionPrompts === "object" && !Array.isArray(prefs.actionPrompts)
      ? Object.fromEntries(Object.entries(prefs.actionPrompts).filter(([, value]) => typeof value === "string").map(([key, value]) => [key, (value as string).slice(0, 8000)]))
      : {};
    let migrated = false;
    // Older versions saved the whole object, including the TerminalX default,
    // without recording whether it was chosen. Migrate unmarked values once;
    // choices made in Settings or remembered in the chooser survive this migration.
    if (prefs.linkBrowser === "terminalx" && prefs.linkBrowserChosen !== true) {
      prefs.linkBrowser = "system";
      migrated = true;
    }
    // Before #700 every save of a cloud project's pipeline wrote both launch
    // switches, `false` unless turned on: that `false` was no choice, so it is
    // forgotten once and the switch follows where each session starts.
    // An older build keeps the version it does not know (it spreads what it
    // read), so a switch it saves as off afterwards reads as Off, never as no choice.
    const pipelinesVersion = Number(parsed.cloudIssuePipelinesVersion) || 0;
    if (pipelinesVersion < CLOUD_ISSUE_PIPELINES_VERSION) {
      for (const settings of Object.values(prefs.cloudIssuePipelines as Record<string, IssuePipelineSettings>)) {
        for (const key of ["autoMerge", "resolveConflicts"] as const) {
          if (settings[key] !== false) continue;
          delete settings[key];
          migrated = true;
        }
      }
    }
    // Never lowered: a newer build's migrations are not run again after a downgrade.
    prefs.cloudIssuePipelinesVersion = Math.max(pipelinesVersion, CLOUD_ISSUE_PIPELINES_VERSION);
    // Shortcuts saved under an older version's action ids, once. A newer version's are left as they are.
    const version = shortcutsVersionOf(parsed.shortcutsVersion);
    if (version < SHORTCUTS_VERSION) {
      const shortcuts = migrateShortcuts(prefs.shortcuts, version);
      migrated ||= shortcuts !== prefs.shortcuts;
      prefs.shortcuts = shortcuts;
      prefs.shortcutsVersion = SHORTCUTS_VERSION;
    }
    if (migrated) {
      try {
        localStorage.setItem(KEY, JSON.stringify({
          ...prefs, ...windowChoices({ ...DEFAULTS, ...legacy }),
          // An unrelated migration must not turn the default into a sort choice
          // or publish this window's override. Undefined stays absent in JSON.
          sidebarSort: legacy.sidebarSort,
        }));
      } catch {
        // Still use the migrated preferences when storage is unavailable.
      }
    }
    return prefs;
  } catch {
    return { ...DEFAULTS };
  }
}

let state: Prefs = load();
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
type FileWriter = (patch: Record<string, unknown>) => Promise<void> | void;
let fileWriter: FileWriter | null = null;
const fileKeys = Object.keys(userPreferenceDefaults).filter((key) => key !== "theme" && key !== "mode" && key !== "accent" && key !== "colourVision" && key !== "lowContrast" && key !== "contrast") as (keyof Prefs)[];

/** Only choices actually kept by the old build, with its migrations applied. */
export function legacyUserPreferences(): Record<string, unknown> {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const legacy = load(true);
    return Object.fromEntries(fileKeys.filter((key) => key in saved || (key === "shortcutsVersion" && "shortcuts" in saved)).map((key) => [key, legacy[key]]));
  } catch { return {}; }
}

/** A preference's built-in value, for "Reset to default" to name (PRO-374). */
export function preferenceDefault(key: string): unknown {
  return Object.hasOwn(DEFAULTS, key) ? (DEFAULTS as unknown as Record<string, unknown>)[key] : undefined;
}

export function connectPreferenceFile(writer: FileWriter | null) { fileWriter = writer; }

export function hasPreferenceFileWriter(): boolean { return fileWriter !== null; }

/** Apply a complete file view: removing a key restores its default. */
export function applyFilePreferences(values: Record<string, unknown>, persist = true) {
  const patch = Object.fromEntries(fileKeys.map((key) => [key, values[key] ?? DEFAULTS[key]]));
  preferenceFileValues = patch;
  let own: Partial<Prefs> = {};
  try { own = windowChoices(JSON.parse(localStorage.getItem(windowKey()) ?? "{}")); } catch { /* Ignore a broken window record. */ }
  state = { ...state, ...patch, ...own };
  if (typeof values.appZoom === "number") syncAppZoom(zoomPercentToFactor(values.appZoom));
  if (persist) persistLocal();
  applyFontScale();
  applyDisplayPrefs();
  applyTypography();
  for (const listener of listeners) listener();
}

let cachedLegacyLocal: Partial<Prefs> | null = null;
let cachedWindowLocal: Partial<Prefs> | null = null;

function persistLocal(patch: Partial<Prefs> = {}) {
  try {
    // Keep inherited choices for windows that have no record yet. File-backed
    // layout is only a default; choosing a view never edits settings.json.
    if (cachedLegacyLocal === null) {
      try { cachedLegacyLocal = windowChoices(JSON.parse(localStorage.getItem(KEY) ?? "{}")); } catch { cachedLegacyLocal = {}; }
    }
    const local: Record<string, unknown> = { ...cachedLegacyLocal, ...Object.fromEntries(Object.entries(state).filter(([key]) => !WINDOW_KEYS.includes(key as typeof WINDOW_KEYS[number]))) };
    if (fileWriter) for (const key of fileKeys) delete local[key];
    localStorage.setItem(KEY, JSON.stringify(local));
    const changed = windowChoices(patch);
    if (Object.keys(changed).length) {
      if (cachedWindowLocal === null) {
        try { cachedWindowLocal = windowChoices(JSON.parse(localStorage.getItem(windowKey()) ?? "{}")); } catch { cachedWindowLocal = {}; }
      }
      cachedWindowLocal = { ...cachedWindowLocal, ...changed };
      // Only an explicit view choice overrides the inherited file default.
      localStorage.setItem(windowKey(), JSON.stringify(cachedWindowLocal));
    }
  } catch { /* storage unavailable */ }
}

export function getPrefs(): Prefs {
  return state;
}

/** Unconfigured windows inherit the Rust index's pre-existing custom-order choice. */
export function getSidebarSortChoice(): Prefs["sidebarSort"] | null {
  return hasSidebarSortChoice ? state.sidebarSort : null;
}

function writePrefs(patch: Partial<Prefs>): Promise<void> | null {
  if (patch.sidebarSort !== undefined) hasSidebarSortChoice = true;
  state = { ...state, ...patch };
  persistLocal(patch);
  const saved = Object.fromEntries(Object.entries(patch).filter(([key]) => fileKeys.includes(key as keyof Prefs) && !WINDOW_KEYS.includes(key as typeof WINDOW_KEYS[number])));
  let pendingWrite: Promise<void> | null = null;
  if (Object.keys(saved).length && fileWriter) {
    const result = fileWriter(saved);
    if (result && typeof (result as Promise<void>).then === "function") {
      pendingWrite = result;
    }
  }
  if (patch.fontScale !== undefined) applyFontScale();
  if (patch.conversationWidth !== undefined || patch.screenReaderMode !== undefined) applyDisplayPrefs();
  if (
    patch.codeFont !== undefined ||
    patch.codeFontCustom !== undefined ||
    patch.codeLigatures !== undefined ||
    patch.terminalFont !== undefined ||
    patch.codeTheme !== undefined
  ) {
    applyTypography();
  }
  for (const l of listeners) l();
  return pendingWrite;
}

export function setPrefs(patch: Partial<Prefs>) {
  const pendingWrite = writePrefs(patch);
  if (pendingWrite) void pendingWrite.catch(() => {});
}

/** Like `setPrefs`, returning a Promise that rejects if the settings file write fails (PRO-302). */
export function setPrefsWithResult(patch: Partial<Prefs>): Promise<void> {
  return writePrefs(patch) ?? Promise.resolve();
}

function applyFontScale() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const scale = { sm: "12px", md: "14px", lg: "16px" }[state.fontScale];
  root.dataset.fontScale = state.fontScale;
  root.style.setProperty("--fs-base", scale);
}

const CONVERSATION_WIDTH_PX: Record<ConversationWidth, string> = {
  compact: "680px",
  default: "780px",
  wide: "960px",
  full: "100%",
};

const CONVERSATION_PROSE_MEASURE: Record<ConversationWidth, string> = {
  compact: "62ch",
  default: "72ch",
  wide: "90ch",
  full: "none",
};

function applyDisplayPrefs() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.conversationWidth = state.conversationWidth;
  root.style.setProperty("--conversation-max-width", CONVERSATION_WIDTH_PX[state.conversationWidth]);
  root.style.setProperty("--prose-measure", CONVERSATION_PROSE_MEASURE[state.conversationWidth]);
  if (state.screenReaderMode) root.dataset.screenReaderMode = "true";
  else delete root.dataset.screenReaderMode;
}

function applyTypography() {
  applyTypographyVars({
    codeFont: state.codeFont,
    codeFontCustom: state.codeFontCustom,
    codeLigatures: state.codeLigatures,
    terminalFont: state.terminalFont,
  });
  const mode = typeof document !== "undefined" && document.documentElement.getAttribute("data-mode") === "light" ? "light" : "dark";
  applyCodeThemeCss(state.codeTheme, mode);
}

applyFontScale();
applyDisplayPrefs();
applyTypography();

// Another window of the app changed the preferences: take them here too, so a
// shortcut changed in one window is the shortcut in every window at once.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if ((e.key !== KEY && e.key !== windowKey()) || e.storageArea !== localStorage) return;
    cachedLegacyLocal = null;
    cachedWindowLocal = null;
    const fileValues = fileWriter ? Object.fromEntries(fileKeys.filter((key) => !WINDOW_KEYS.includes(key as typeof WINDOW_KEYS[number])).map((key) => [key, state[key]])) : {};
    state = { ...load(), ...fileValues };
    applyFontScale();
    applyDisplayPrefs();
    applyTypography();
    for (const l of listeners) l();
  });
}

export function subscribePrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

export function usePrefSelector<T>(selector: (prefs: Prefs) => T): T {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => selector(state),
    () => selector(state),
  );
}

export function usePref<K extends keyof Prefs>(key: K): [Prefs[K], (v: Prefs[K]) => void] {
  const value = useSyncExternalStore(
    __subscribe_listeners,
    () => state[key],
    () => state[key],
  );
  const setValue = useCallback((v: Prefs[K]) => setPrefs({ [key]: v } as Partial<Prefs>), [key]);
  return [value, setValue];
}

// Module state lives here; a hot update would lose it, so edits reload the page.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
