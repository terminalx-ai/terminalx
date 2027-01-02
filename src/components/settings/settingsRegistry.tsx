import { cloneElement, createContext, isValidElement, useContext, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { ThisComputer, thisComputer, profile, secretStore, secretStoreShort, secretStoreThe, secretStoreWord } from "@/lib/platform";
import { createPortal } from "react-dom";
import { SETTING_ROW_CLASS, type SettingRow } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { SHORTCUT_ACTIONS } from "@/lib/shortcuts";
import { setPrefs } from "@/lib/prefs";
import { setDesktopNotifications } from "@/lib/desktopNotifications";
import { DEFAULT_COMPLETION_SOUND } from "@/lib/completionSounds";
import { SettingRowActions } from "./SettingRowActions";
import { userFileKeys } from "@/lib/settingSources";
import { SettingChanged } from "./SettingChanged";

export const NATIVE_CODEX_DESCRIPTION =
  "New Codex sessions connect to Codex directly, so the chat shows when it shortens its memory. Needs Codex 0.164.0 or newer.";

export const LOCAL_VM_TASKS_DESCRIPTION =
  "An agent can work in a virtual machine on this computer instead of on the computer itself.";

export const BOTS_DESCRIPTION =
  "Teammates with a standing role: each has a name, its own memory and a home folder. Also turns on the terminalx bots commands.";

export const ORCHESTRATOR_RUNS_DESCRIPTION =
  "A session can lead a run: it splits one goal into pieces, each done by an agent in its own session. Shows the Run view and Settings → Runs.";

// PRO-131: the group of a person's projects is "Projects"; its templates page is "Project templates". Ids stay as they were.
// PRO-464: projects and organizations share one heading, each one collapsible row in the menu.
export const SETTINGS_GROUPS = ["Personal", "Agents & environment", "Projects & organizations", "More"] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];
// PRO-374: Personal is ordered as designed (General first, Settings opens there); each page has one introductory description.
export const SETTINGS_SECTIONS = {
  general: { title: "General", group: "Personal", entry: "general.quickSetup", subtitle: "What happens when you quit, the command line tool, and the file your settings live in." },
  notifications: { title: "Notifications", group: "Personal", entry: "general.notifications", subtitle: "What TerminalX tells you about, here and on your phone." },
  account: { title: "Account", group: "Personal", entry: "account.identity", subtitle: `Your TerminalX account, ${thisComputer}’s name and what it shares.` },
  appearance: { title: "Appearance", group: "Personal", entry: "appearance.theme", subtitle: "Colours, text, the sidebar and the status bar." },
  shortcuts: { title: "Keyboard shortcuts", group: "Personal", entry: "shortcuts.systemWide", subtitle: "Press a shortcut to change it." },
  devices: { title: "Devices", group: "Personal", entry: "devices.remoteControl", subtitle: `Phones paired with ${thisComputer}.` },
  machines: { title: "Machines", group: "Personal", entry: "machines.allowOperating", subtitle: `Operate TerminalX on your other computers from ${thisComputer}, and let them operate it. Sessions, terminals and files stay on the machine that runs them.` },
  // PRO-463, design 09.44: reference information, looked at now and then, so a page of Settings rather than a view of the main window.
  stats: { title: "Usage", group: "Personal", entry: "stats.activity", subtitle: "What your agents have used on this computer. Cloud chats are not counted here." },
  agents: { title: "Agents", group: "Agents & environment", entry: "agents.setup", subtitle: `The agent CLIs TerminalX runs on ${thisComputer}, their sign-ins, and how they work while you wait. Each keeps its own login; local work needs no TerminalX account.` },
  defaultModels: { title: "Default models", group: "Agents & environment", entry: "defaultModels.slots", subtitle: "Which models are one key away, and how new chats speak." },
  // Each setting has one home: how chats look and take what you type is here, where links go is under Browser and links.
  conversations: { title: "Chats", group: "Agents & environment", entry: "general.sendKey", subtitle: "How you write to agents, how chats read, and how new ones start." },
  browser: { title: "Browser and links", group: "More", entry: "general.websiteLinks", subtitle: "Where links open, and which sites agents are signed in to." },
  // PRO-154, designs 10.04 and 10.05: per-action prompts, yours and the organization's.
  prompts: { title: "Prompts", group: "Agents & environment", entry: "prompts.actions", subtitle: "Instructions TerminalX adds to the agent for each action." },
  swarm: { title: "Agent teams", group: "Agents & environment", entry: "swarm.enabledByDefault", subtitle: "How several agents share one task. A chat or a project can choose otherwise." },
  orchestrator: { title: "Runs", group: "Agents & environment", entry: "orchestrator.requireApproval", subtitle: "How a main agent splits a goal into pieces for other agents." },
  environment: { title: "Secrets and variables", group: "Agents & environment", entry: "environment.variables", subtitle: "Keys and settings your agents and terminals can use." },
  securitySandbox: { title: "Limits and safety", group: "Agents & environment", entry: "securitySandbox.profile", subtitle: "What agents can reach on this computer, whatever they are asked to do." },
  // PRO-239, designs 10.09–10.18 + opt-in Executor MCP Gateway.
  mcp: { title: "MCP servers", group: "Agents & environment", entry: "mcp.servers", subtitle: "Outside tools your agents can use, beside the ones TerminalX has built in." },
  localVms: { title: "Local VMs", group: "Agents & environment", entry: "localVms.tasks", subtitle: "Virtual machines an agent can use as its computer." },
  transcription: { title: "Voice", group: "Agents & environment", entry: "transcription.model", subtitle: "Dictation: the model, your microphone and your words." },
  integrations: { title: "Connections", group: "Agents & environment", entry: "integrations.github", subtitle: "Where your issues and pull requests come from, and how cloud ports reach this computer." },
  git: { title: "Git defaults", group: "Projects & organizations", entry: "git.removeWorkspaceBehavior", subtitle: "For every project, unless a project sets its own." },
  projects: { title: "Project templates", group: "Projects & organizations", entry: "projects.templates", subtitle: "Starting points for new projects." },
  repositories: { title: "Projects", group: "Projects & organizations", entry: "repositories.rootPath", subtitle: "Where this project’s workspaces live and what runs in them." },
  organizations: { title: "Organizations", group: "Projects & organizations", entry: "organizations.sidebar", subtitle: "Organizations you belong to: members, compute and logins." },
  storage: { title: "Storage", group: "More", entry: "storage.mergedCleanup", subtitle: "When finished workspaces are deleted, and what is left behind." },
  experimental: { title: "Experimental", group: "More", entry: "experimental.nativeCodex", subtitle: "Early features. They may change or go away." },
  advanced: { title: "Terminal and folders", group: "More", entry: "advanced.defaultNewTab", subtitle: "What new tabs open, how much a terminal remembers, and where workspaces are kept." },
  about: { title: "Updates and about", group: "More", entry: "about.version", subtitle: "Version, updates and changes." },
} as const satisfies Record<string, { title: string; group: SettingsGroup; entry: string; subtitle: string }>;
export type SettingsSection = keyof typeof SETTINGS_SECTIONS;
export type SettingsScope = "user" | "repository" | "organization";
export interface SettingStorage {
  kind: "localStorage" | "file" | "system" | "service" | "action";
  /** Address of the existing store, never its contents. $TERMINALX_HOME defaults to ~/.raccoon. */
  location: string;
}
type RowProps = Omit<ComponentProps<typeof SettingRow>, "label" | "control"> & { label?: string; control?: ReactNode; instance?: string; children?: ReactElement };
interface SettingDefinition {
  id: string;
  section: SettingsSection;
  title: string;
  description: string;
  /** What someone weighing the change may want to know as well: behind "More" on the row, and searched. */
  detail?: string;
  searchTerms: readonly string[];
  /** What the row was called before it got its present name: someone who types the old one gets this row first. */
  formerTitle?: string;
  scope: SettingsScope;
  storage: SettingStorage;
  layout?: "row" | "content";
  /** Some existing rows have no visible help text; metadata remains searchable. */
  hideDescription?: boolean;
  /** No “…” menus beside the title: the theme cards are the whole row (design 09.08, PRO-377). */
  hideRowMenu?: boolean;
  /**
   * A setting link with `?enable=1` may turn this row on from outside the app
   * (PRO-127). `enable` calls the row's existing setter. Only reversible,
   * local, non-secret on/off switches belong here: never one that widens
   * permissions or approvals, a bypass or auto mode, computer use, cloud or
   * network sharing, the account, or an Experimental switch.
   */
  linkable?: { enable: () => Promise<void> };
  /**
   * The Experimental switch this row is behind. While it is off the row is
   * not shown on its page, so Settings search and ⌘K must not offer it either
   * (lib/settingsSections.ts `settingOffered`). A whole section behind a
   * switch is `settingsSectionOffered`'s.
   */
  requires?: "orchestratorRuns" | "localVmTasks" | "bots" | "intro";
  /** Only a Mac has it, so elsewhere neither its page nor Settings search offers it. */
  macOnly?: boolean;
}
export interface SettingRegistration extends SettingDefinition {
  render: (props: RowProps) => ReactNode;
}

/** The rest of a row's explanation, one press away, so that a page of settings reads as a list and not as a manual. */
export function RowDetail({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return <>
    {" "}<button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="rounded-sm text-foreground/80 underline decoration-hairline-strong underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">{open ? "Less" : "More"}</button>
    {open && <span className="tx-unfold mt-1.5 block">{text}</span>}
  </>;
}

/** State stays with its existing owner. The registry owns row identity, copy and rendering;
 * adapters supply live controls and (only when needed) a status-dependent description.
 * Content rows retain the native structure of editors, lists and organization sections. */
function defineSetting<const T extends SettingDefinition>(definition: T): T & SettingRegistration {
  // A row kept in the user file says beside its title when it is not at its default, and when a change was saved.
  const keys = userFileKeys(definition.storage.location);
  return { ...definition, render: ({ children, instance, ...props }) => {
    const anchor = { "data-setting-id": definition.id, "data-setting-instance": instance, tabIndex: -1 };
    if (definition.layout === "content") {
      return children ? cloneElement(children as ReactElement<Record<string, unknown>>, anchor) : null;
    }
    // SettingRow's own structure and classes (controls.tsx), with the row's “…” actions beside the title (design 09.04, 09.23).
    const { label = definition.title, description = definition.hideDescription ? undefined : definition.description, control = null, stacked, disabled, id, titleAccessory } = props;
    const accessory = keys.length ? <SettingChanged keys={keys} title={label} /> : undefined;
    const labelId = id ?? `setting-label-${definition.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
    const labelledControl = isValidElement<Record<string, unknown>>(control)
      && !control.props["aria-label"]
      && !control.props["aria-labelledby"]
      && (control.props.children === undefined || control.type === "select")
      ? cloneElement(control, { "aria-labelledby": labelId })
      : control;
    return <div {...anchor} data-setting-layout="row" className="group/setting min-w-0 outline-none">
      <div className={cn(SETTING_ROW_CLASS, "gap-2 py-4", disabled && "opacity-60")}>
        <div className={cn("flex", stacked ? "flex-col gap-3" : "flex-wrap items-center justify-between gap-x-4 gap-y-2")}>
          <div className={cn("min-w-0", !stacked && "flex-1 basis-56")}>
            <div className="min-w-0 text-body font-medium leading-5 text-foreground">
              <span id={labelId}>{label}</span>
              {accessory}
              {titleAccessory && <span className="ml-1.5 inline-flex align-middle">{titleAccessory}</span>}
              {!definition.hideRowMenu && <SettingRowActions id={definition.id as SettingId} title={definition.title} label={label} userKeys={keys.length ? keys : undefined} />}
            </div>
            {description && <div className="mt-0.5 max-w-[62ch] text-support leading-relaxed text-muted-foreground">{description}{definition.detail && <RowDetail text={definition.detail} />}</div>}
          </div>
          <div className={cn("max-w-full", !stacked && "shrink-0")}>{labelledControl}</div>
        </div>
      </div>
    </div>;
  } };
}

export const SETTINGS_ROWS = [
  defineSetting({
    id: "conversations.width", section: "conversations", title: "Chat width",
    description: "How wide a chat and its composer may grow.",
    searchTerms: ["conversation width", "wide", "narrow", "full", "column"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#conversationWidth" },
  }),
  defineSetting({
    id: "conversations.contextIndicator", section: "conversations", title: "How full the chat is",
    description: "Shows how much of the agent’s memory and your limit is used: in the composer, in its + menu, or nowhere.",
    searchTerms: ["context and quota indicator", "context window", "tokens", "limit", "quota"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#contextQuotaIndicator" },
  }),
  defineSetting({
    id: "browser.logins", section: "browser", title: "Bring your logins",
    description: "Copies cookies from Chrome, Arc, Brave, Edge or Firefox, so agents can work in sites you are signed in to.",
    searchTerms: ["import browser logins", "cookies", "sign in", "password"], scope: "user",
    storage: { kind: "service", location: "TerminalX browser profiles" }, layout: "content",
  }),
  defineSetting({
    id: "browser.profiles", section: "browser", title: "Browser profiles",
    description: "Each keeps its own logins, cookies and downloads.",
    searchTerms: ["managed browser profiles", "separate", "work", "incognito"], scope: "user",
    storage: { kind: "service", location: "TerminalX browser profiles" }, layout: "content",
  }),
  defineSetting({
    id: "appearance.interfaceFont", section: "appearance", title: "App font",
    description: "For everything but code.",
    searchTerms: ["interface font", "font", "typeface"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.uiFont" },
  }),
  defineSetting({
    id: "appearance.screenReader", section: "appearance", title: "Screen reader mode",
    description: "Reads out what an agent does as it happens, stops animations, and keeps controls that wait for the pointer in view.",
    searchTerms: ["accessibility", "voiceover", "nvda", "blind", "motion"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#screenReaderMode" },
  }),
  defineSetting({
    id: "appearance.accountBar", section: "appearance", title: "Account in the sidebar",
    description: "Your picture, plan and sign-in at the foot of the sidebar.",
    searchTerms: ["account bar", "avatar", "plan", "sidebar"], scope: "user",
    storage: { kind: "localStorage", location: "terminalx.shell.visibility#showAccountFooter" },
  }),
  defineSetting({
    id: "appearance.statusMarks", section: "appearance", title: "A status mark on every row",
    description: "Off, only sessions that are working or need you have one.",
    searchTerms: ["sidebar status marks", "status icons", "dots"], scope: "user",
    storage: { kind: "localStorage", location: "terminalx.shell.visibility#showStatusMarks" },
  }),
  defineSetting({
    id: "appearance.rowExtras", section: "appearance", title: "Changes, pull requests and ports on rows",
    description: "Lines changed, the pull request and open ports, beside each session.",
    searchTerms: ["sidebar row extras", "badges", "counters"], scope: "user",
    storage: { kind: "localStorage", location: "terminalx.shell.visibility#showRowExtras" },
  }),
  defineSetting({
    id: "notifications.completionSound", section: "notifications", title: "Which sound",
    description: "Played when an agent finishes a turn.",
    searchTerms: ["completion sound", "chime", "tone", "ringtone"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.completionSound" },
  }),
  defineSetting({
    id: "notifications.volume", section: "notifications", title: "Volume",
    description: "Of the sounds TerminalX plays.",
    searchTerms: ["loud", "quiet", "sound"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#soundVolume" },
  }),
  defineSetting({
    id: "general.settingsFile", section: "general", title: "Settings file",
    description: "Every setting here is also in this file. Edit it, and TerminalX follows at once.",
    searchTerms: ["user settings file", "settings", "file", "json", "config", "preferences", "reload", "backup", "copy settings"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json" },
  }),
  defineSetting({
    id: "general.layeredConfiguration", section: "general", title: "Branch prefix by project",
    description: "What new branch names start with, for you or for one project, and which file decides.",
    searchTerms: ["layered configuration", "branch name", "configuration", "repository", "trust", "managed", "locked", "branch prefix"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json, system managed policy and .terminalx/settings*.json" }, layout: "content",
  }),
  defineSetting({
    id: "about.updates", section: "about", title: "Version you get",
    description: "Beta gets new versions earlier. Nothing installs without your say-so.",
    searchTerms: ["update channel", "about", "updates", "channel", "release", "rollout", "canary", "downgrade", "beta", "stable"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.updateChannel" },
  }),
  defineSetting({
    id: "about.restartWhenIdle", section: "about", title: "Update when nothing is running",
    description: "Restarts into a downloaded update once no agent is working and no message is waiting.",
    searchTerms: ["restart to update when idle", "automatic updates", "about", "updates", "restart", "idle", "auto update", "relaunch"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.restartToUpdateWhenIdle" },
  }),
  defineSetting({
    id: "advanced.worktreeDir", section: "advanced", title: "Folder for new workspaces",
    description: "Unless a project sets its own. Workspaces that exist already stay where they are.",
    searchTerms: ["worktree folder for new projects", "location", "advanced", "worktree", "folder", "directory", "path", "workspaces", "storage"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#worktreeDir" }, layout: "content",
  }),
  defineSetting({
    id: "git.removeWorkspaceBehavior", section: "git", title: "When removing a workspace",
    description: "What happens to its branch. Unpushed commits and open pull requests still ask first.",
    searchTerms: ["git", "remove", "workspace", "delete", "branch", "keep", "ask", "worktree", "storage"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#removeWorkspaceBehavior" },
  }),
  defineSetting({
    id: "git.createPrInstructions", section: "git", title: "How pull requests are written",
    description: "Added when an agent writes a pull request’s title and description.",
    searchTerms: ["create pr instructions", "git", "pr", "pull request", "create pr", "instructions", "prompt", "template"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.createPrInstructions" }, layout: "content",
  }),
  defineSetting({
    id: "git.treatOptionalChecksAsBlocking", section: "git", title: "Wait for optional checks",
    description: "No Merge button while any check has failed, even one GitHub calls optional.",
    searchTerms: ["treat optional checks as blocking", "git", "pr", "checks", "optional", "blocking", "merge", "ci"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.treatOptionalChecksAsBlocking" },
  }),
  defineSetting({
    id: "git.openPrIn", section: "git", title: "Open pull requests in",
    description: "Where a pull request opens when you open it outside TerminalX.",
    searchTerms: ["git", "pr", "pull request", "open", "github", "linear", "graphite"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.openPrIn" },
  }),
  defineSetting({
    id: "git.showAutomergeButton", section: "git", title: "Offer automerge",
    description: "On an open pull request, a switch that merges it once its checks pass.",
    searchTerms: ["show an automerge button", "git", "pr", "automerge", "auto-merge", "merge"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.showAutomergeButton" },
  }),
  defineSetting({
    id: "git.allowSessionsToMergePrs", section: "git", title: "Let agents merge pull requests",
    description: "An agent you ask may merge with gh. Off, it merges through TerminalX, after the review and checks.",
    searchTerms: ["allow sessions to merge pull requests", "git", "pr", "pull request", "merge", "gh pr merge", "merge gate", "policy", "autopilot", "session"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.allowSessionsToMergePrs" },
  }),
  defineSetting({
    id: "git.useStackedPrs", section: "git", title: "Let agents stack pull requests",
    description: "They may split work into pull requests that build on each other, with gh stack.",
    searchTerms: ["use stacked pull requests", "git", "pr", "stack", "stacked", "pull request"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.useStackedPrs" },
  }),
  defineSetting({
    id: "git.nameBranchesFromFirstMessage", section: "git", title: "Name branches from the first message",
    description: "After the first message, a branch with a made-up name is named after the session’s title, or by your own instructions for branch names. Never once it is pushed.",
    searchTerms: ["git", "branch", "rename", "first message", "placeholder", "naming"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.nameBranchesFromFirstMessage" },
  }),
  defineSetting({
    id: "git.renameSessionWithBranch", section: "git", title: "Rename the session when its branch is named",
    description: "The session takes the name too, unless you named it yourself.",
    searchTerms: ["git", "branch", "rename", "session", "title"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.renameSessionWithBranch" },
  }),
  defineSetting({
    id: "git.branchPrefix", section: "git", title: "Branch name prefix",
    description: "What new branches start with, unless a project sets its own.",
    searchTerms: ["git", "branch", "prefix", "raccoon", "github", "custom", "none"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#branchPrefix" }, layout: "content",
  }),
  defineSetting({
    id: "advanced.terminalScrollback", section: "advanced", title: "Terminal history",
    description: "How much output each terminal tab keeps, from 1 to 64 MB.",
    searchTerms: ["terminal scrollback", "lines", "advanced", "terminal", "scrollback", "buffer", "history", "memory", "mb", "replay"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#terminal.scrollbackMb" },
  }),
  defineSetting({
    id: "advanced.newTabPresets", section: "advanced", title: "Saved commands",
    description: "Offered under Presets in the + menu. Each opens in a new terminal tab.",
    searchTerms: ["new tab presets", "advanced", "new tab", "presets", "commands", "terminal", "shell", "repl"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#newTabPresets" }, layout: "content",
  }),
  defineSetting({
    id: "advanced.defaultNewTab", section: "advanced", title: "New tabs open",
    description: "What the new tab shortcut and the + button open.",
    searchTerms: ["default for new tabs", "advanced", "default", "new tab", "preset", "terminal", "agent", "shortcut"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#defaultNewTab" },
  }),
  defineSetting({
    id: "advanced.syncFilesInNewCloudWorkspaces", section: "advanced", title: "Copy cloud VMs to this computer",
    description: "Files sync here when you open a local terminal or run a task in a new cloud VM. Ignored files and secrets stay out.",
    searchTerms: ["copy cloud workspaces to this computer", "sync files in new cloud workspaces", "advanced", "cloud", "sync", "mirror", "files", "local terminal", "gitignore"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.syncFilesInNewCloudWorkspaces" },
  }),
  defineSetting({
    id: "about.version", section: "about", title: "About TerminalX",
    description: "Installed version and third-party notices.",
    searchTerms: ["about", "about", "terminalx"], scope: "user",
    storage: { kind: "action", location: "Application bundle" }, layout: "content",
  }),
  defineSetting({
    id: "about.checkUpdates", section: "about", title: "Check for updates",
    description: "Check for a new version and choose when to install it.",
    searchTerms: ["about", "check", "for", "updates", "rollout", "canary", "release", "safety", "watchdog", "remote update", "upgrade", "new version", "latest"], scope: "user",
    storage: { kind: "action", location: "Signed update feed" }, layout: "content",
  }),
  defineSetting({
    id: "about.supportReport", section: "about", title: "Support report",
    description: "Review selected diagnostics before sending them to TerminalX Support.",
    searchTerms: ["about", "support", "feedback", "diagnostics", "report", "help", "bug", "crash", "problem", "broken"], scope: "user",
    storage: { kind: "action", location: "TerminalX Support" },
  }),
  defineSetting({
    id: "about.help", section: "about", title: "Help",
    description: "Open documentation, send feedback, or inspect local diagnostics.",
    searchTerms: ["about", "help", "documentation", "docs", "feedback", "diagnostics", "bug", "question", "guide"], scope: "user",
    storage: { kind: "action", location: "Documentation, feedback dialog and local diagnostics" }, layout: "content",
  }),
  defineSetting({
    id: "about.diagnostics", section: "about", title: "Diagnostics",
    description: "Local versions, agent paths, control socket state, health checks, recent log errors and redacted JSON export.",
    searchTerms: ["about", "diagnostics", "health", "checks", "logs", "socket", "export", "json", "full disk access"], scope: "user",
    storage: { kind: "action", location: "Local diagnostics report" }, layout: "content",
  }),
  defineSetting({
    id: "about.changelog", section: "about", title: "Changelog",
    description: "Changes in each version of TerminalX.",
    searchTerms: ["about", "changelog"], scope: "user",
    storage: { kind: "action", location: "Bundled CHANGELOG.md" }, layout: "content",
  }),
  defineSetting({
    id: "account.workStatus", section: "account", title: "Show my team what I’m working on",
    description: "Teammates see which issues you have a session on, and whether an agent is working.",
    detail: `In an organization that connected a repository, they see your name, the session’s title and branch, and whether an agent is working. Your other machines always see it, with ${thisComputer}’s name. Prompts, transcripts, paths and code never leave ${thisComputer}.`,
    searchTerms: ["privacy", "share", "account", "show", "my", "team", "what", "i’m", "working", "on"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#workStatus.shareWithTeam" },
  }),
  defineSetting({
    id: "account.identity", section: "account", title: "TerminalX account",
    description: "Sign in or out of the optional TerminalX account.",
    searchTerms: ["account", "terminalx", "account"], scope: "user",
    storage: { kind: "system", location: secretStore }, layout: "content",
  }),
  defineSetting({
    id: "account.machineName", section: "account", title: `${ThisComputer}’s name`,
    description: "Name this computer for your paired devices.",
    searchTerms: ["account", "this", "mac’s", "name"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#machineName" }, layout: "content",
  }),
  defineSetting({
    id: "account.sharing", section: "account", title: `What ${thisComputer} shares`,
    description: "Inspect the fields sent to the account directory.",
    searchTerms: ["account", "what", "this", "mac", "shares"], scope: "user",
    storage: { kind: "action", location: "Account binding status" }, layout: "content",
  }),
  defineSetting({
    id: "agents.skills", section: "agents", title: "Skills",
    description: "What is installed for your agents, and what to add.",
    searchTerms: ["agents", "skills"], scope: "user",
    storage: { kind: "action", location: "Skills page" },
  }),
  defineSetting({
    id: "agents.failover", section: "agents", title: "Switch agent when one runs out",
    description: "At a usage limit, the chat goes on with the next agent that has room.",
    searchTerms: ["automatic agent failover on quota limit", "rate limit", "limit reached", "agents", "failover", "fallback", "quota", "usage limit", "auto switch", "handoff", "checkpoint"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.failover" },
  }),
  defineSetting({
    id: "agents.idleStop", section: "agents", title: "Stop idle agents after",
    description: "Frees their memory. The chat stays, and your next message starts the agent where it left off.",
    detail: "An agent at work, waiting for your answer, or waiting on something it started (a background command, a monitor, a scheduled job, a process it left running) keeps running, and so does one you started yourself in a terminal. An agent in an archived session, or one whose workspace was removed, is stopped after 10 idle minutes.",
    searchTerms: ["memory", "ram", "sleep", "agents", "stop", "idle", "after"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.idleStopMinutes" },
  }),
  defineSetting({
    id: "agents.archiveIdle", section: "conversations", title: "Archive chats idle for",
    description: "Quiet chats leave the sidebar for the archive. Nothing is deleted, and a new message brings one back.",
    detail: "View → Show archived lists them under their project, and the command palette still finds them. A chat stays while it is pinned or open, while one of its tabs is working, waiting for you or holding a queued message, while its last reply is unread, while its worktree has uncommitted or unpushed work, and while its Autopilot pull request is open.",
    searchTerms: ["archive conversations idle for", "old chats", "clean up sidebar", "hide", "agents", "archive", "conversations", "idle", "for"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#conversations.archiveIdleDays" },
  }),
  defineSetting({
    id: "agents.readOnlyCommands", section: "securitySandbox", title: "Run harmless commands without asking",
    description: "In Ask mode, commands that only look (ls, cat, rg, grep, pwd, git status, diff and log) run at once.",
    detail: "Every command in a chain or pipe must be one of these. Redirects, shell expansions, unknown options and commands that can run helpers still ask. A command you allowed for a session stays allowed in its folder until TerminalX restarts.",
    searchTerms: ["allow read-only commands in ask mode", "approval", "permission", "ask", "agents", "allow", "read-only", "commands", "in", "ask", "mode", "permissions", "approve", "ask first", "yolo"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.readOnlyCommands" },
  }),
  defineSetting({
    id: "agents.cliSkill", section: "agents", title: "TerminalX skill for agents",
    description: "Teaches Claude Code and Codex to use the terminalx command and your apps.",
    searchTerms: ["terminalx agent skill", "agents", "terminalx", "agent", "skill"], scope: "user",
    storage: { kind: "file", location: "~/.claude/skills, ~/.codex/skills" }, layout: "content",
  }),
  defineSetting({
    id: "agents.executable", section: "agents", title: "Program",
    description: "Which program TerminalX runs for this agent. Empty uses the one your terminal finds.",
    searchTerms: ["use system claude code", "use system codex", "claude code executable", "codex executable", "agents", "executable", "binary", "path", "program", "homebrew", "npm", "dev build", "which", "browse", "use system default", "version"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.executables" }, layout: "content",
  }),
  defineSetting({
    id: "agents.settingsFile", section: "agents", title: "Agent settings file",
    description: "Open an agent’s own settings file in your editor: Claude Code’s settings.json, Codex’s config.toml or OpenCode’s opencode.json.",
    searchTerms: ["agents", "settings file", "config", "settings.json", "config.toml", "opencode.json", "open in", "editor"], scope: "user",
    storage: { kind: "file", location: "~/.claude/settings.json, ~/.codex/config.toml, ~/.config/opencode/opencode.json" }, layout: "content",
  }),
  defineSetting({
    id: "agents.opencodeProviders", section: "agents", title: "OpenCode providers",
    description: "Where OpenCode gets its models: providers with their keys, and the models the composer offers from them.",
    searchTerms: ["opencode", "providers", "models", "api key", "openrouter", "ollama", "groq", "picker", "logs", "update"], scope: "user",
    storage: { kind: "file", location: "~/.local/share/opencode/auth.json, ~/.config/opencode/opencode.json" }, layout: "content",
  }),
  defineSetting({
    id: "agents.updates", section: "agents", title: "Agent updates",
    description: "New releases of the installed agents, and updating them.",
    searchTerms: ["agents", "update", "upgrade", "version", "release", "latest", "npm", "homebrew", "claude", "codex", "check now"], scope: "user",
    storage: { kind: "system", location: "Agent CLI installations" }, layout: "content",
  }),
  defineSetting({
    id: "agents.updateNotices", section: "agents", title: "Tell me about agent updates",
    description: "Checks a little after TerminalX starts and every few hours. Nothing installs until you choose Update.",
    searchTerms: ["agents", "update", "notice", "popup", "card", "new version", "release", "check"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.agentUpdateNotices" },
  }),
  defineSetting({
    id: "agents.setup", section: "agents", title: "Installed agents",
    description: `Install, sign in to, and re-check local agents, and choose between an agent's subscription login and an API key kept in ${secretStoreShort}.`,
    searchTerms: ["agents", "installed", "sign in", "login", "api key", "keychain", "anthropic_api_key", "openai_api_key", "custom provider", "switch account", "accounts", "log in", "claude", "codex"], scope: "user",
    storage: { kind: "system", location: `Agent CLI installations and credentials; API keys in ${secretStoreThe}, $TERMINALX_HOME/agent-logins.json names which login each agent uses` }, layout: "content",
  }),
  defineSetting({
    id: "defaultModels.slots", section: "defaultModels", title: "Favourites",
    description: "Models you switch to often. The first five have a key each; drag to reorder.",
    searchTerms: ["default model", "favorite models", "default models", "favourite", "favorite", "slots", "quick slots", "model", "effort", "fast", "shortcut"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#favourites" }, layout: "content",
  }),
  defineSetting({
    id: "defaultModels.reviewModel", section: "defaultModels", title: "Review model",
    description: "Used by Review and Second opinion.",
    searchTerms: ["review", "model", "default models", "second opinion", "reviewer", "diff"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#reviewModel" },
  }),
  defineSetting({
    id: "defaultModels.claudeOutputStyle", section: "defaultModels", title: "How Claude answers",
    description: "Claude Code’s output style, for new chats.",
    searchTerms: ["claude output style", "tone", "claude", "output style", "proactive", "concise", "explanatory", "learning", "default models"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.claudeOutputStyle" },
  }),
  defineSetting({
    id: "defaultModels.codexPersonality", section: "defaultModels", title: "How Codex answers",
    description: "Codex’s personality, for new chats.",
    searchTerms: ["codex personality", "tone", "codex", "personality", "pragmatic", "friendly", "none", "default models"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.codexPersonality" },
  }),
  defineSetting({
    id: "appearance.theme", hideDescription: true, hideRowMenu: true, section: "appearance", title: "Theme",
    description: "Choose the application color palette.",
    searchTerms: ["appearance", "theme"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.theme" },
  }),
  defineSetting({
    id: "appearance.mode", section: "appearance", title: "Mode",
    description: `System follows ${profile.osName} and switches with it.`,
    searchTerms: ["appearance", "mode", "dark", "light", "dark mode", "light mode", "system"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.mode" },
  }),
  defineSetting({
    id: "appearance.accent", section: "appearance", title: "Accent",
    description: "The main button, the focus ring and what is working.",
    searchTerms: ["appearance", "accent", "color", "colour", "focus", "buttons", "working"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.accent" },
  }),
  defineSetting({
    id: "appearance.lowContrast", section: "appearance", title: "Contrast",
    description: "Low softens text and borders in dark themes. Strong sharpens them in every theme.",
    searchTerms: ["appearance", "contrast", "low contrast", "strong contrast", "high contrast", "dim", "soft", "sharp", "dark", "accessibility"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.contrast, preferences.lowContrast" },
  }),
  defineSetting({
    id: "appearance.colourVision", section: "appearance", title: "Colour vision",
    description: "Swaps the green and red of changes and results for colours you can tell apart.",
    searchTerms: ["red green", "appearance", "colour vision", "color vision", "colorblind", "colourblind", "deuteranopia", "protanopia", "tritanopia", "accessibility"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.colourVision" },
  }),
  defineSetting({
    id: "appearance.appZoom", section: "appearance", title: "App zoom",
    description: "Makes everything in every window bigger or smaller.",
    searchTerms: ["ui size", "larger", "appearance", "zoom", "scale", "bigger", "smaller", "magnify", "display"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.appZoom" },
  }),
  defineSetting({
    id: "appearance.codeFont", section: "appearance", title: "Code font",
    description: "For files, changes and code in chats.",
    searchTerms: ["appearance", "font", "code font", "monospace", "geist", "ia writer", "custom font", "typography"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.codeFont, preferences.codeFontCustom" },
  }),
  defineSetting({
    id: "appearance.codeLigatures", section: "appearance", title: "Code ligatures",
    description: "Joins pairs such as => and != into one sign, if the code font can.",
    searchTerms: ["appearance", "font", "ligatures", "code ligatures", "operators"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.codeLigatures" },
  }),
  defineSetting({
    id: "appearance.codeTheme", section: "appearance", title: "Code theme",
    description: "Colours of code in files, changes and chats.",
    searchTerms: ["appearance", "code theme", "syntax", "highlighting", "dracula", "nord", "catppuccin", "tokyo night", "gruvbox", "solarized"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.codeTheme" },
  }),
  defineSetting({
    id: "appearance.markdownStyle", section: "appearance", title: "Markdown files",
    description: "How a Markdown file reads in its preview. Chats keep their own style.",
    searchTerms: ["markdown style", "md", "readme", "appearance", "markdown", "style", "tufte", "serif", "preview", "side notes"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.markdownStyle" },
  }),
  defineSetting({
    id: "appearance.terminalFont", section: "appearance", title: "Terminal font",
    description: "The name as installed, for example JetBrains Mono. Empty uses Geist Mono.",
    searchTerms: ["appearance", "font", "terminal font", "shell font", "nerd font", "monospace"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.terminalFont" },
  }),
  defineSetting({
    id: "appearance.terminalFontSize", section: "appearance", title: "Terminal font size",
    description: "In every terminal tab.",
    searchTerms: ["appearance", "font", "font size", "terminal font size", "terminal size"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.terminalFontSize" },
  }),
  defineSetting({
    id: "general.textSize", section: "appearance", title: "Text size",
    description: "The size of chats and the composer. App zoom makes everything bigger.",
    searchTerms: ["letters", "read", "text", "size", "font", "font size", "zoom", "bigger", "smaller"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.fontScale" },
  }),
  defineSetting({
    id: "general.transcriptLayout", section: "conversations", title: "Chat layout",
    description: "Chat puts your messages on the right. Wide gives each one the full width.",
    searchTerms: ["transcript layout", "bubbles", "align", "transcript", "layout"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.transcriptLayout" },
  }),
  defineSetting({
    id: "general.customOrder", section: "appearance", title: "Arrange the sidebar by hand",
    description: "Drag sessions and projects into your own order. Off sorts them by what is pinned and recent.",
    detail: "With the keyboard, press Space on a drag handle to pick a row up, the arrows to move it, Space to drop it and Escape to cancel. The order is shared by every window, and is kept while this is off.",
    searchTerms: ["custom order", "sort", "move", "custom order", "drag", "reorder", "sidebar", "sessions", "projects"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/sessions/index.json#sidebarOrder" },
  }),
  defineSetting({
    id: "appearance.colourLineCounts", section: "appearance", title: "Coloured line counts",
    description: "Lines added and removed stay green and red on every sidebar row, not only the selected one.",
    searchTerms: ["colored sidebar diffs", "sidebar", "diff", "lines", "line counts", "color", "colour", "colored", "coloured"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#colourLineCounts" },
  }),
  defineSetting({
    id: "general.statusBar", section: "appearance", title: "Status bar",
    description: "The line along the bottom of the window.",
    searchTerms: ["bottom bar", "footer", "status", "bar"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#statusBar.visible" },
  }),
  defineSetting({
    id: "general.usage", section: "appearance", title: "Usage in the status bar",
    description: "How close you are to your tightest limit, and when it resets.",
    searchTerms: ["limits", "quota", "usage"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#statusBar.usage" },
  }),
  defineSetting({
    id: "general.resources", section: "appearance", title: "Running agents and memory",
    description: "How many agents are running and how much memory they use.",
    searchTerms: ["resources", "ram", "resources"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#statusBar.resources" },
  }),
  defineSetting({
    id: "general.usageDisplay", section: "appearance", title: "Show usage as",
    description: "What you have used, or what you have left.",
    searchTerms: ["usage display", "remaining", "usage", "display"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#statusBar.percent" },
  }),
  defineSetting({
    id: "general.usageRefresh", section: "appearance", title: "Refresh usage every",
    description: "While the app is on screen. It is also refreshed when you come back to the app.",
    searchTerms: ["usage auto-refresh interval", "usage", "auto-refresh", "interval"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#statusBar.usageRefreshMinutes" },
  }),
  defineSetting({
    id: "machines.allowOperating", section: "machines", title: `Let other computers operate ${thisComputer}`,
    description: "Computers you approve can start sessions, open terminals and change files here. Connections are end-to-end encrypted; the relay only passes sealed messages.",
    searchTerms: ["machines", "operate", "remote", "allow", "computers", "host"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#machines.allowOperating" },
  }),
  defineSetting({
    id: "machines.listen", section: "machines", title: `Where ${thisComputer} listens`,
    description: "Relay only opens no port. Tailscale, Local network and All interfaces open TCP 6768 on those addresses for paired computers and phones. Callers from public addresses are refused unless you allow them.",
    searchTerms: ["machines", "listen", "listening", "port", "6768", "relay", "tailscale", "local network", "lan", "all interfaces", "public", "address", "bind", "firewall", "root", "sudo"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#machines.listen, machines.allowPublic" }, layout: "content",
  }),
  defineSetting({
    id: "machines.thisMac", section: "machines", title: ThisComputer,
    description: `The name other computers see for ${thisComputer} (the same as Account → ${ThisComputer}’s name), and the label of its key.`,
    searchTerms: ["machines", "this", "mac", "name", "rename", "fingerprint", "key"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#machineName" },
  }),
  defineSetting({
    id: "machines.pairingCode", section: "machines", title: "Create pairing code",
    description: "A one-time code another computer pastes in Add a machine. It works once and lasts five minutes.",
    searchTerms: ["machines", "pairing", "code", "pair", "create", "one-time"], scope: "user",
    storage: { kind: "service", location: "TerminalX runtime (in memory; never saved)" }, layout: "content",
  }),
  defineSetting({
    id: "machines.yours", section: "machines", title: "Your machines",
    description: `Computers ${thisComputer} can operate, each a section in the sidebar: add one from your account, by pairing code or as a headless server, open it, update it, or remove it. Agents in ${thisComputer}'s sessions can operate the paired machines with the terminalx command line.`,
    searchTerms: ["machines", "add", "a", "machine", "pair", "operate", "mac mini", "server", "headless", "account", "route", "relay", "remove", "connected", "offline", "update", "needs update", "version", "guide", "help", "cli", "terminalx"], scope: "user",
    storage: { kind: "file", location: `$TERMINALX_HOME/machines.json; ${secretStoreWord} (device tokens)` }, layout: "content",
  }),
  defineSetting({
    id: "machines.computers", section: "machines", title: `Computers that can operate ${thisComputer}`,
    description: "Each has its own credential. Revoking one closes its connection at once.",
    searchTerms: ["machines", "computers", "revoke", "operate", "paired", "credential"], scope: "user",
    storage: { kind: "service", location: "TerminalX runtime: paired computers" }, layout: "content",
  }),
  defineSetting({
    id: "stats.activity", section: "stats", title: "Activity",
    description: "Agents spawned, time agents worked and pull requests created on this installation.",
    searchTerms: ["stats", "statistics", "activity", "agents spawned", "time agents worked", "working time", "prs created", "pull requests", "lifetime", "tracking"], scope: "user",
    storage: { kind: "service", location: "TerminalX runtime: activity totals" }, layout: "content",
  }),
  defineSetting({
    id: "stats.accountLimits", section: "stats", title: "Usage limits by account",
    description: "Each signed-in account’s current usage windows and when they reset, read with that account’s own login.",
    searchTerms: ["usage", "limits", "rate limits", "account", "accounts", "window", "windows", "5-hour", "weekly", "reset", "subscription", "quota"], scope: "user",
    storage: { kind: "service", location: "Agent providers (each account’s own login)" }, layout: "content",
  }),
  defineSetting({
    id: "stats.analytics", section: "stats", title: "Usage analytics",
    description: "Tokens, estimated cost, token mix, providers and daily intensity from local Claude and Codex transcripts.",
    searchTerms: ["usage", "analytics", "usage overview", "tokens", "cost", "spend", "token mix", "cache", "providers", "daily intensity", "heatmap", "claude", "codex", "transcripts"], scope: "user",
    storage: { kind: "service", location: "TerminalX runtime: local transcript scan" }, layout: "content",
  }),
  defineSetting({
    id: "devices.remoteControl", section: "devices", title: "Allow remote control",
    description: `Paired phones can control ${thisComputer}. Connections are end-to-end encrypted; the relay only passes sealed messages.`,
    searchTerms: ["devices", "remote", "control", "phone", "relay", "lan", "pairing"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#pairing.remoteControl" },
  }),
  defineSetting({
    id: "devices.autoApproveAccount", section: "devices", title: "Auto-connect devices on my account",
    description: `Phones signed in to your TerminalX account connect to ${thisComputer} automatically without an approval prompt. Turning this off disconnects and removes auto-connected phones; phones paired by QR code or manual approval stay paired.`,
    searchTerms: ["devices", "auto", "connect", "approve", "account", "same", "email", "mobile", "phone", "pairing", "pair", "fingerprint", "iphone", "android", "tablet", "revoke"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#pairing.autoApproveAccountDevices" },
  }),
  defineSetting({
    id: "devices.keepAwake", section: "devices", title: `Keep ${thisComputer} awake while a phone is connected`,
    description: `Only while ${thisComputer} is plugged in.`,
    searchTerms: ["devices", "keep", "awake", "sleep", "phone", "power", "plugged in"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#pairing.keepAwake" },
  }),
  defineSetting({
    id: "devices.guestsMayApprove", section: "devices", title: "Guests may approve permissions",
    description: "Off by default.",
    searchTerms: ["devices", "guests", "approve", "permissions", "share", "session"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#pairing.guestsMayApprovePermissions" },
  }),
  defineSetting({
    id: "devices.pairing", section: "devices", title: "Pair a phone",
    description: "Choose Relay or LAN and create a one-time pairing code.",
    searchTerms: ["devices", "pair", "a", "phone"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/devices.json" }, layout: "content",
  }),
  defineSetting({
    id: "devices.paired", section: "devices", title: "Paired devices",
    description: "Inspect and revoke devices paired with this computer.",
    searchTerms: ["devices", "paired", "devices"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/devices.json" }, layout: "content",
  }),
  defineSetting({
    id: "environment.variables", section: "environment", title: "Environment variables",
    description: `Variables for new local agent and shell tabs. Repository values override user values. All values are stored in ${secretStoreShort} on ${thisComputer}.`,
    searchTerms: ["environment", "variables", "env", "dotenv", "secrets", "keychain", "1password", "egress", "sites", "hosts", "repository", "overrides", "import", "proxy", "api key", "token"], scope: "user",
    storage: { kind: "system", location: `${secretStore} (values); $TERMINALX_HOME/environment.json (names and revisions)` }, layout: "content",
  }),
  defineSetting({
    id: "securitySandbox.runtime", section: "securitySandbox", title: "What this computer can enforce",
    description: "Whether your system can hold chats to these limits, and how a command would run.",
    searchTerms: ["os sandbox runtime", "security", "sandbox", "seatbelt", "bwrap", "seccomp", "runtime", "kernel", "sandbox-exec"], scope: "user",
    storage: { kind: "system", location: "Host OS sandbox backend" }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "securitySandbox.profile", section: "securitySandbox", title: "What agents can reach",
    description: "Where agents may change files, and whether they have internet.",
    searchTerms: ["security profile", "restrict", "folder access", "security", "sandbox", "profile", "preset", "workspace strict", "workspace network", "unrestricted", "isolation", "permissions", "yolo", "allow"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#securityProfiles.defaultProfile" }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "securitySandbox.enforcement", section: "securitySandbox", title: "How strictly",
    description: "Off, let work go on where a limit cannot be kept, or do not start it.",
    searchTerms: ["sandbox enforcement", "security", "sandbox", "enforcement", "off", "warn", "enforce", "policy"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#securityProfiles.enforcementOverride" }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "securitySandbox.policy", section: "securitySandbox", title: "Exact rules",
    description: "Folders agents may change or never open, the sites they may reach, and checks on git push and on MCP servers agents add.",
    searchTerms: ["declarative policy rules", "security", "sandbox", "writable paths", "denied paths", "ssh", "aws", "network", "egress", "allowlist", "domains", "git push guard", "mcp allowlist"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#securityProfiles.profiles" }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "mcp.connectApps", section: "mcp", title: "Use TerminalX in another app",
    description: "Ask ChatGPT, Claude, Grok Bot or Cursor for something, and it starts and follows agents here.",
    searchTerms: ["connect an app", "mcp", "external", "connector", "chatgpt", "codex", "claude", "claude desktop", "claude code", "grok", "bot", "dots", "cursor", "phone", "remote control"], scope: "user",
    storage: { kind: "action", location: "The app's own list of MCP servers" },
  }),
  defineSetting({
    id: "mcp.externalServer", section: "mcp", title: "Let apps connect at an address",
    description: "Apps on the web need it, and “Connect an app” turns it on for them. Each one signs in, and you let it in here.",
    searchTerms: ["enable external mcp server", "connect chatgpt", "mcp", "external", "server", "http", "oauth", "chatgpt", "grok", "groq", "muse", "cursor", "claude", "tunnel", "pin"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#externalMcp.enabled" },
  }),
  defineSetting({
    id: "mcp.externalReadOnly", section: "mcp", title: "Look but not change",
    description: "Connected apps can read projects, sessions, changes and terminals, and nothing more.",
    searchTerms: ["read-only mode", "mcp", "external", "read-only", "readonly", "write", "security", "policy"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#externalMcp.readOnly" },
  }),
  defineSetting({
    id: "mcp.externalAllowMachines", section: "mcp", title: "Include your other computers",
    description: "Connected apps can also work on the machines paired with this one.",
    searchTerms: ["allow paired remote machines", "mcp", "external", "machines", "paired", "remote", "cross-machine", "security"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#externalMcp.allowPairedMachines" },
  }),
  defineSetting({
    id: "mcp.externalAllowCloud", section: "mcp", title: "Include cloud VMs",
    description: "Connected apps can also work in your cloud VMs.",
    searchTerms: ["include cloud workspaces", "allow cloud workspaces", "mcp", "external", "cloud", "workspaces", "remote", "security"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#externalMcp.allowCloud" },
  }),
  defineSetting({
    id: "mcp.externalPort", section: "mcp", title: "Port on this computer",
    description: "From 1024 to 65535; 7742 unless you change it.",
    searchTerms: ["loopback port", "mcp", "external", "port", "loopback", "server", "network"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#externalMcp.port" }, layout: "content",
  }),
  defineSetting({
    id: "mcp.externalPublicUrl", section: "mcp", title: "Public address",
    description: "Only for an app that runs elsewhere: the https:// address of your own tunnel.",
    searchTerms: ["custom https public url", "mcp", "external", "public", "url", "https", "tunnel", "cloudflare", "tailscale", "funnel"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#externalMcp.publicUrl" }, layout: "content",
  }),
  defineSetting({
    id: "mcp.gatewayEnabled", section: "mcp", title: "Use an MCP gateway",
    description: "Adds one more server, such as executor.sh, to every new chat. It brings its own tools.",
    searchTerms: ["enable executor mcp gateway", "mcp", "gateway", "executor", "executor.sh", "enable", "opt-in", "tools"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.enabled" },
  }),
  defineSetting({
    id: "mcp.gatewayMode", section: "mcp", title: "Where it runs",
    description: "On this computer, on your own server, or in the cloud.",
    searchTerms: ["gateway mode", "self-hosted", "mcp", "gateway", "executor", "mode", "local", "self_hosted", "cloud"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.mode" },
  }),
  defineSetting({
    id: "mcp.gatewayEndpointUrl", section: "mcp", title: "Address",
    description: "On this computer http:// is fine; anywhere else it must be https://. Leave passwords out of it.",
    searchTerms: ["gateway endpoint url", "mcp", "gateway", "executor", "endpoint", "url", "http", "https"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.endpointUrl" },
  }),
  defineSetting({
    id: "mcp.gatewayServerName", section: "mcp", title: "Name agents see",
    description: "executor, unless you change it. Names TerminalX uses itself cannot be taken.",
    searchTerms: ["gateway server name", "mcp", "gateway", "executor", "server", "name", "alias"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.serverName" },
  }),
  defineSetting({
    id: "mcp.gatewayDefaultProfile", section: "mcp", title: "Profile",
    description: "The gateway profile new chats use, and which saved token goes with it.",
    searchTerms: ["default gateway profile", "mcp", "gateway", "executor", "profile", "default"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.defaultProfile" },
  }),
  defineSetting({
    id: "mcp.gatewayProjectProfiles", section: "mcp", title: "Gateway by project",
    description: "A project can use another profile or address, or none.",
    searchTerms: ["project gateway overrides", "mcp", "gateway", "executor", "project", "profile", "override"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.projectProfiles" }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "mcp.gatewayAccountProfiles", section: "mcp", title: "Gateway by account",
    description: "An agent account can use another profile or address, or none. This wins over the project.",
    searchTerms: ["account gateway overrides", "mcp", "gateway", "executor", "account", "profile", "override"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mcpGateway.accountProfiles" }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "mcp.servers", section: "mcp", title: "MCP servers",
    description: `MCP servers for Claude Code and Codex on ${thisComputer}: added by URL or command, imported from the agents’ own settings, or shared by your organization.`,
    searchTerms: ["mcp", "model context protocol", "servers", "tools", "oauth", "bearer", "token", "headers", "import", "claude", "codex", "shared", "plugins", "connectors", "extensions"], scope: "user",
    storage: { kind: "file", location: `$TERMINALX_HOME/mcp-servers.json (servers); ${secretStore} (tokens); ~/.claude.json and ~/.codex/config.toml (written)` }, layout: "content", hideDescription: true,
  }),
  defineSetting({
    id: "experimental.nativeCodex", section: "experimental", title: "Native Codex",
    description: NATIVE_CODEX_DESCRIPTION,
    detail: "Opening the terminal view moves a session to Codex’s own terminal.",
    searchTerms: ["experimental", "native", "codex"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.nativeCodex" },
  }),
  defineSetting({
    id: "experimental.sessionCost", section: "experimental", title: "Session cost",
    description: "What each session has cost so far, in its header.",
    detail: "Counted from its tokens, model by model. On a subscription it is what the tokens would cost at API prices, not what you are billed.",
    searchTerms: ["experimental", "session", "cost", "tokens", "usage", "spend", "price"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.showSessionCost" },
  }),
  defineSetting({
    id: "experimental.customAgents", section: "experimental", title: "Custom ACP agents",
    description: "Add any agent that speaks ACP: a name, the program and its options.",
    detail: "Each runs with your permissions, so TerminalX asks you to approve it when you add or change it, and a changed one does not start until you approve it again.",
    searchTerms: ["experimental", "custom", "acp", "agent client protocol", "agent", "command"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.customAgents" },
  }),
  defineSetting({
    id: "experimental.jira", section: "experimental", title: "Jira",
    description: "Read, write and start work from Jira Cloud issues, on the Issues page.",
    detail: "Connect your site in Settings → Account → Connections.",
    searchTerms: ["experimental", "jira", "atlassian", "issues", "tracker"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.jira" },
  }),
  defineSetting({
    id: "experimental.gitlab", section: "experimental", title: "GitLab",
    description: "Merge requests in the right panel, for projects on GitLab.",
    detail: "TerminalX goes through the GitLab CLI (glab), which you install and sign in to yourself. While this is off, such a project offers local merges only.",
    searchTerms: ["experimental", "gitlab", "merge requests", "pull requests", "forge"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.gitlab" },
  }),
  defineSetting({
    id: "experimental.localVmTasks", section: "experimental", title: "Local VM tasks",
    description: LOCAL_VM_TASKS_DESCRIPTION,
    detail: "Adds local VMs under Agents and models → Agent teams, the choice of a computer for a tab’s agent, and cards for these tasks in a chat.",
    searchTerms: ["experimental", "local vm", "vm", "virtual machine", "computer", "desktop", "tasks", "guest", "linux", "macos"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.localVmTasks" },
  }),
  defineSetting({
    id: "experimental.bots", section: "experimental", title: "Bots",
    description: BOTS_DESCRIPTION,
    searchTerms: ["experimental", "bots", "bot", "employees", "roles", "cto", "watcher", "hire"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.bots" },
  }),
  defineSetting({
    id: "experimental.matrixWorkingIndicator", section: "experimental", title: "Matrix working indicator",
    description: "A small moving grid shows which sessions are working, in the sidebar and on Overview.",
    detail: "It stays still when your system asks for less motion.",
    searchTerms: ["experimental", "matrix", "working", "indicator", "grid", "animation", "sidebar", "overview"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.matrixWorkingIndicator" },
  }),
  defineSetting({
    id: "experimental.agentToolsMcp", section: "experimental", title: "Agent tools over MCP",
    description: "Agents in new Claude Code and Codex tabs can read a workspace’s changes and terminal, show progress and ask you questions.",
    detail: "The tools are given over MCP: workspace diff, terminal output, diff comments, progress, browser tab, your answers, and lists of projects, sessions, worktrees and issues that they can read but not change.",
    searchTerms: ["experimental", "mcp", "agent", "tools", "terminalx", "claude", "codex", "progress", "diff"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.agentToolsMcp" },
  }),
  defineSetting({
    id: "experimental.agentSessionToolsMcp", section: "experimental", title: "Let agents start and prompt sessions",
    description: "Agents in new tabs can start a session, write to another one, and rename or archive sessions.",
    detail: "Four more tools beside the agent tools over MCP. A tab in plan, manual or accept-edits mode still cannot use them.",
    searchTerms: ["experimental", "mcp", "agent", "tools", "sessions", "start", "prompt", "send", "rename", "archive", "orchestrate"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.agentSessionToolsMcp" },
  }),
  defineSetting({
    id: "experimental.graphiteStacks", section: "experimental", title: "Graphite stacks",
    description: "Shows a workspace’s Graphite stack and keeps it in sync.",
    detail: "TerminalX runs gt stack sync in the local workspace you have open. Cloud VMs are left alone. While this is off, TerminalX never runs gt.",
    searchTerms: ["experimental", "graphite", "gt", "stack", "stacked", "pr", "sync"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.graphiteStacks" },
  }),
  defineSetting({
    id: "experimental.experimentalChatTerminalHandoff", section: "experimental", title: "Chat↔Terminal handoff",
    description: "Move one conversation between the chat and the agent’s own terminal view.",
    detail: "The agent is started again with --resume. Ordinary terminals beside the chat work either way.",
    searchTerms: ["experimental", "chat", "terminal", "handoff", "resume", "pty", "terminal view"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.experimentalChatTerminalHandoff" },
  }),
  defineSetting({
    id: "experimental.experimentalLegacyPtyAgent", section: "experimental", title: "Legacy PTY agent mode",
    description: "New chats run the way they did before: the agent’s terminal program, read by TerminalX.",
    detail: "For Claude Code, Codex and ACP agents. Use it only if a chat does not work without it.",
    searchTerms: ["experimental", "legacy", "pty", "structured", "stdio", "agent", "claude", "codex", "acp"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.experimentalLegacyPtyAgent" },
  }),
  defineSetting({
    id: "experimental.computerUseOwnApp", section: "experimental", title: "Computer Use on TerminalX",
    description: "Agents that may use your apps may also see and use TerminalX itself.",
    detail: "Off, they cannot read, photograph or click TerminalX’s own windows.",
    searchTerms: ["experimental", "computer use", "own app", "self", "terminalx", "windows", "accessibility", "screenshot"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.computerUseOwnApp" },
  }),
  defineSetting({
    id: "experimental.worktreeFromRemoteMain", section: "experimental", title: "New worktrees from remote main",
    description: "New workspaces start from the newest main on the remote, so they meet fewer merge conflicts.",
    detail: "TerminalX fetches first. Offline, it uses your local copy of the branch.",
    searchTerms: ["experimental", "worktree", "remote", "main", "master", "origin", "fetch", "branch", "default", "merge", "conflicts"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.worktreeFromRemoteMain" },
  }),
  defineSetting({
    id: "experimental.antigravityClaudeGptLimits", section: "experimental", title: "Antigravity Claude & GPT limits",
    description: "How much Claude and GPT you have left in Antigravity, in the status bar and beside the agent.",
    detail: "Gemini’s limits are always shown.",
    searchTerms: ["experimental", "antigravity", "claude", "gpt", "limits", "usage", "quota", "status bar", "3p"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.antigravityClaudeGptLimits" },
  }),
  defineSetting({
    id: "experimental.portfolio", section: "experimental", title: "Portfolio & workstreams",
    description: "One page over all your projects, with the streams of work in each and how fast you use your plans.",
    detail: "Turns on the Portfolio control room, the compact sidebar by workstream, reports from workstreams, and a pace for each plan’s limits.",
    searchTerms: ["experimental", "portfolio", "workstreams", "quota", "pace", "milestones", "changelog", "control room"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#experimental.portfolio" },
  }),
  defineSetting({
    id: "experimental.intro", section: "experimental", title: "Intro",
    description: "A short tour beside sign-in on a first run, and Help › Show intro.",
    searchTerms: ["experimental", "intro", "tour", "slides", "welcome", "first run", "onboarding"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#introSlides" },
  }),
  defineSetting({
    id: "orchestrator.requireApproval", section: "orchestrator", title: "Ask before a run starts",
    description: "Show the plan and wait for Approve. Off, the agents start at once.",
    searchTerms: ["orchestrator", "run", "approve", "approval", "plan", "ask", "lead", "workers"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.requireApproval" },
  }),
  defineSetting({
    id: "orchestrator.workersPerRun", section: "orchestrator", title: "Agents at once, per run",
    description: "The rest wait in a queue and start as others finish.",
    searchTerms: ["workers at once, per run", "orchestrator", "workers", "limit", "queue", "concurrent", "parallel", "at once", "run"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.workersPerRun" },
  }),
  defineSetting({
    id: "orchestrator.workersAtOnce", section: "orchestrator", title: "Agents at once, whole app",
    description: "Across every run. Sessions you start by hand are not counted.",
    searchTerms: ["workers at once, whole app", "orchestrator", "workers", "limit", "queue", "concurrent", "app", "machine", "at once"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.workersAtOnce" },
  }),
  defineSetting({
    id: "orchestrator.pieceLimit", section: "orchestrator", title: "Pieces per run, at most",
    description: "A larger plan is refused, and the main agent is told the limit.",
    searchTerms: ["orchestrator", "pieces", "limit", "plan", "workers", "most"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.pieceLimit" },
  }),
  defineSetting({
    id: "orchestrator.workerMode", section: "orchestrator", title: "Permission mode of agents",
    description: "Push, merge and deploy stay blocked by deny rules in every mode.",
    searchTerms: ["workers run in", "orchestrator", "workers", "permissions", "mode", "bypass", "deny", "rules"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.workerMode" },
  }),
  defineSetting({
    id: "orchestrator.triesPerPiece", section: "orchestrator", title: "Tries per piece",
    description: "Retry, raise effort, then move up a model. From 1 to 6.",
    searchTerms: ["orchestrator", "tries", "attempts", "retry", "retries", "escalate", "ladder", "piece", "effort", "model"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.triesPerPiece" },
  }),
  defineSetting({
    id: "orchestrator.leadTakesOver", section: "orchestrator", title: "Let the main agent take over blocked pieces",
    description: "The run's main agent may finish a blocked piece in its own checkout without asking, also in a plan you approved. Leaving a piece out and widening its files stay yours. Off, it asks you.",
    searchTerms: ["let the lead take over blocked pieces", "orchestrator", "lead", "take over", "takeover", "blocked", "piece", "finish", "approval", "approved", "person", "ask"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.leadTakesOver" },
  }),
  defineSetting({
    id: "orchestrator.budgetDollars", section: "orchestrator", title: "Budget per run, API key",
    description: "Dollars spent on an API key; then the run pauses and asks you.",
    searchTerms: ["orchestrator", "budget", "dollars", "cost", "spend", "api key", "money", "no limit", "unlimited"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.budgetDollars" },
  }),
  defineSetting({
    id: "orchestrator.budgetPoints", section: "orchestrator", title: "Budget per run, subscription",
    description: "Points of a usage window one run may use.",
    searchTerms: ["orchestrator", "budget", "points", "subscription", "usage", "window", "plan", "limit", "no limit", "unlimited", "tokens"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.budgetPoints" },
  }),
  defineSetting({
    id: "orchestrator.windowCeiling", section: "orchestrator", title: "Pause when a window passes",
    description: "Whoever used it; the run goes on after the reset.",
    searchTerms: ["orchestrator", "window", "usage", "ceiling", "pause", "percent", "subscription", "reset", "off", "no limit"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.windowCeiling" },
  }),
  defineSetting({
    id: "orchestrator.stallMinutes", section: "orchestrator", title: "Mark an agent stalled after",
    description: "No tool call, file change or command. A long build is not a stall.",
    searchTerms: ["mark a worker stalled after", "orchestrator", "stall", "stalled", "idle", "stuck", "worker", "minutes", "timeout"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.stallMinutes" },
  }),
  defineSetting({
    id: "orchestrator.effortCeiling", section: "orchestrator", title: "Raise effort no higher than",
    description: "Past this, the next model up is tried.",
    searchTerms: ["orchestrator", "effort", "ceiling", "maximum", "raise", "escalate", "ladder", "retry", "model", "tokens"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.effortCeiling" },
  }),
  defineSetting({
    id: "orchestrator.reviewDiffLines", section: "orchestrator", title: "A verifier reads a diff over",
    description: "Changed lines. A result this size or smaller whose commands pass is accepted without a model; a larger one is read by a verifier session first. From 1 to 100000.",
    searchTerms: ["orchestrator", "verify", "verifier", "review", "diff", "lines", "threshold", "check", "tokens"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.reviewDiffLines" },
  }),
  defineSetting({
    id: "orchestrator.reaskVerifier", section: "orchestrator", title: "Ask the reviewer again when it gives no verdict",
    description: "Up to 2 more times, in its own conversation. If there is still none, the main agent reviews the diff itself. Off, the piece waits for you.",
    searchTerms: ["orchestrator", "verifier", "reviewer", "verdict", "ask again", "retry", "review", "lead", "automatic", "decide"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.reaskVerifier" },
  }),
  defineSetting({
    id: "orchestrator.acceptBaseFailures", section: "orchestrator", title: "Accept a piece whose only failing check also fails on the base",
    description: "A failing check is run again on the commit the piece started from. If it fails there the same way, it is not the piece's: no try is used, and a verifier reads the result for what the check did not get to run. Off, it counts against the piece's tries.",
    searchTerms: ["orchestrator", "base", "flaky", "failing", "test", "check", "done check", "main", "accept", "automatic", "decide"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.acceptBaseFailures" },
  }),
  defineSetting({
    id: "orchestrator.leadWhenLadderEnds", section: "orchestrator", title: "Hand a piece to the main agent when no higher model is left",
    description: "The main agent finishes it in its own checkout, with the last agent's report. Off, the piece waits for you.",
    searchTerms: ["hand a piece to the lead when no higher model is left", "orchestrator", "ladder", "model", "tier", "escalate", "take over", "lead", "blocked", "automatic", "decide"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.leadWhenLadderEnds" },
  }),
  defineSetting({
    id: "orchestrator.resumeAfterReset", section: "orchestrator", title: "Go on when the usage window resets",
    description: "A run that used its points of a window goes on by itself once the window resets. Pause when a window passes still stops every run. Off, it waits for you.",
    searchTerms: ["orchestrator", "budget", "points", "window", "reset", "resume", "subscription", "pause", "automatic", "decide"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.resumeAfterReset" },
  }),
  defineSetting({
    id: "orchestrator.routing", section: "orchestrator", title: "Starting model by kind of piece",
    description: "The model tier and effort each kind of piece starts on, for Claude Code and for Codex. A piece that falls short is retried on more effort, then on the next model up.",
    searchTerms: ["orchestrator", "routing", "table", "model", "effort", "tier", "kind", "haiku", "sonnet", "opus", "fable", "luna", "terra", "sol", "astra", "escalate", "retry"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.routing" }, layout: "content",
  }),
  defineSetting({
    id: "swarm.enabledByDefault", section: "swarm", title: "Start new sessions as a team",
    description: "Off, you start one with /swarm when a task needs it.",
    searchTerms: ["start new sessions as a swarm", "default swarm mode for new sessions", "orchestrator", "swarm", "default", "sticky", "auto", "enabled"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmEnabledByDefault" },
  }),
  defineSetting({
    id: "swarm.defaultWorkers", section: "swarm", title: "Agents",
    description: "Empty lets the main agent choose, from 1 to 15.",
    searchTerms: ["default worker count", "orchestrator", "swarm", "workers", "count", "default"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmDefaultWorkers" },
  }),
  defineSetting({
    id: "swarm.coordinatorModel", section: "swarm", title: "Main agent’s model",
    description: "Splits the task and checks the work. The one in the chat, unless you choose.",
    searchTerms: ["model that leads", "default coordinator model", "orchestrator", "swarm", "coordinator", "agent", "provider", "model", "effort", "default", "inherit"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmCoordinatorAgent, orchestrator.swarmCoordinatorModel, orchestrator.swarmCoordinatorEffort" },
  }),
  defineSetting({
    id: "swarm.workerModel", section: "swarm", title: "Other agents’ model",
    description: "The same as the main agent’s, unless you choose.",
    searchTerms: ["model that works", "default worker model", "orchestrator", "swarm", "worker", "agent", "provider", "model", "effort", "default", "inherit"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmWorkerAgent, orchestrator.swarmWorkerModel, orchestrator.swarmWorkerEffort" },
  }),
  defineSetting({
    id: "swarm.workspaceMode", section: "swarm", title: "Where agents change files",
    description: "In the main agent’s folder, or each on a branch of its own.",
    searchTerms: ["where workers change files", "default worker workspace", "worktree", "orchestrator", "swarm", "workspace", "worktree", "inherit", "share", "branch"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmWorkspaceMode" },
  }),
  defineSetting({
    id: "swarm.maxMembers", section: "swarm", title: "Agents at once",
    description: "The main agent and the others together, from 2 to 16. Finished ones do not count.",
    searchTerms: ["max swarm members", "orchestrator", "swarm", "members", "workers", "limit", "max"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmMaxMembers" },
  }),
  defineSetting({
    id: "swarm.defaultTarget", section: "swarm", title: "Run on",
    description: "This computer, the one with most room, a paired machine or a cloud VM.",
    searchTerms: ["default execution target", "orchestrator", "swarm", "target", "device", "machine", "cloud", "vm", "local", "auto", "default"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.swarmDefaultTarget" },
  }),
  // PRO-375: data privacy mode moved from General to Account; links to its old id still open it (MOVED_ROWS).
  defineSetting({
    id: "account.dataPrivacy", section: "account", title: "Data privacy mode",
    description: `Keep TerminalX cloud and remote features off on ${thisComputer}. Your agents still use their own network connections. Your sign-in stays saved.`,
    searchTerms: ["privacy", "cloud", "remote", "organisations", "organizations", "pairing", "MCP", "logging", "managed", "telemetry", "tracking"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/data-privacy.json#enabled; macOS managed DataPrivacyMode preference" },
  }),
  defineSetting({
    id: "general.websiteLinks", section: "browser", title: "Open website links in",
    description: "Which browser a link in a chat opens in.",
    searchTerms: ["website links", "default browser", "chrome", "safari", "general", "website", "links", "open links in chrome"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.linkBrowser, preferences.linkBrowserChosen" },
  }),
  defineSetting({
    id: "general.linkActions", section: "browser", title: "Offer both browsers on every link",
    description: "The menu of a link lists TerminalX’s browser and your own.",
    searchTerms: ["link actions", "general", "link", "actions"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.linkActions" },
  }),
  defineSetting({
    id: "general.cloudControl", section: "securitySandbox", title: "Let agents in local sessions control cloud VMs",
    description: "Agents on this computer can list, read, message, start and create cloud VMs. That can cost money without asking you again.",
    searchTerms: ["let agents in local sessions control cloud workspaces", "cloud vm", "billing", "permission", "general", "let", "agents", "in", "local", "sessions", "control", "cloud", "workspaces"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/cloud-control.json" },
  }),
  defineSetting({
    id: "general.teamArtifactsPublish", section: "securitySandbox", title: "Let agents publish team artifacts",
    description: "Agents may publish files from their session’s folder to everyone in your organization.",
    searchTerms: ["share", "general", "agents", "publish", "team", "artifacts", "templates", "organization"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/team-artifacts-publish.json" },
  }),
  defineSetting({
    id: "general.commandLine", section: "general", title: "Command line tool",
    description: "Lets you and your agents control this app from a terminal, with terminalx or tnx.",
    searchTerms: ["cli", "terminalx command", "tnx", "shell", "general", "command", "line", "tool"], scope: "user",
    storage: { kind: "file", location: "~/.local/bin/terminalx, ~/.local/bin/tnx" },
  }),
  defineSetting({
    id: "general.sendKey", section: "conversations", title: "Send key",
    description: "Which key sends a message in every composer.",
    searchTerms: ["return key", "new line", "shift enter", "command enter", "general", "send", "key", "enter", "newline", "composer", "shortcut"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.sendKey" },
  }),
  defineSetting({
    id: "general.followUps", section: "conversations", title: "Messages while the agent works",
    description: "Queue holds what you write until the turn ends. Steer sends it to the agent at once.",
    searchTerms: ["follow-ups while the agent works", "interrupt", "steer", "pause", "wait", "general", "follow-ups", "queue", "steer", "hold", "composer"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#followUps" },
  }),
  defineSetting({
    id: "general.notifications", section: "notifications", title: `Notifications on ${thisComputer}`,
    description: "When an agent needs you, finishes or fails while you are in another app.",
    searchTerms: ["desktop notifications", "popup", "do not disturb", "notifications", "general", "desktop", "banners", "alerts", "banner"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#notifications" },
    // Linkable (design 09.04/09.33): local desktop notification switch; reversible with the same switch.
    linkable: { enable: async () => { await setDesktopNotifications(true); } },
  }),
  defineSetting({
    id: "notifications.mobilePush", section: "notifications", title: "Notifications on your phone",
    description: "Sent to your paired phones while the app there is closed. Each phone can ask for less.",
    searchTerms: ["mobile push notifications", "notifications", "mobile", "push", "apns", "fcm", "iphone", "phone", "ios", "android"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush, mobilePush.enabled" },
  }),
  defineSetting({
    id: "notifications.mobilePush.question", section: "notifications", title: "Agent asks a question",
    description: "Send mobile push notifications when an agent or bot asks a question.",
    searchTerms: ["notifications", "mobile", "push", "phone", "question", "answer"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.question" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.mobilePush.approval", section: "notifications", title: "Agent needs approval",
    description: "Send mobile push notifications when an agent or a run needs your approval.",
    searchTerms: ["notifications", "mobile", "push", "phone", "approval", "permission"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.approval" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.mobilePush.finished", section: "notifications", title: "Agent finishes its turn",
    description: "Send mobile push notifications when an agent finishes its turn.",
    searchTerms: ["notifications", "mobile", "push", "phone", "finished", "completion", "done"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.finished" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.mobilePush.failed", section: "notifications", title: "Agent fails or stops on an error",
    description: "Send mobile push notifications when an agent fails or stops on an error.",
    searchTerms: ["notifications", "mobile", "push", "phone", "failed", "error"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.failed" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.mobilePush.usageLimit", section: "notifications", title: "Agent reaches a usage limit",
    description: "Send mobile push notifications when an agent reaches a usage limit.",
    searchTerms: ["notifications", "mobile", "push", "phone", "usage limit", "rate limit"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.usageLimit" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.mobilePush.prChecksFailed", section: "notifications", title: "Pull request checks fail",
    description: "Send mobile push notifications when a pull request's checks fail.",
    searchTerms: ["notifications", "mobile", "push", "phone", "pull request", "checks", "ci"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.prChecksFailed" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.mobilePush.prMerged", section: "notifications", title: "Pull request merged",
    description: "Send mobile push notifications when a pull request is merged.",
    searchTerms: ["notifications", "mobile", "push", "phone", "pull request", "merged"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mobilePush.prMerged" }, layout: "content",
  }),
  defineSetting({
    id: "general.mentionNotifications", section: "notifications", title: "Mentions",
    description: "When a teammate @mentions you in a shared session.",
    searchTerms: ["mention notifications", "notifications", "general", "mention", "@"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.mentionNotifications" },
  }),
  defineSetting({
    id: "notifications.readyToMerge", section: "notifications", title: "Ready to merge",
    description: "When Autopilot has a pull request ready for you to merge.",
    searchTerms: ["notifications", "general", "autopilot", "pipeline", "merge", "pull request", "ready"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.readyToMergeNotifications" },
  }),
  defineSetting({
    id: "notifications.island", section: "notifications", title: "Island at the top of the screen", macOnly: true,
    description: "Shows what your agents do beside the notch, and opens instead of a banner when one needs you.",
    searchTerms: ["notch", "dynamic island", "menu bar", "approve", "allow", "banner", "overlay"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.island" },
  }),
  defineSetting({
    id: "notifications.island.needsYou", section: "notifications", title: "Needs you", macOnly: true,
    description: "Sessions waiting for your approval, answer or attention in the island.",
    searchTerms: ["island", "notch", "dynamic island", "needs you", "approval", "waiting", "sessions"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.islandShowNeedsYou" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.island.running", section: "notifications", title: "Running sessions", macOnly: true,
    description: "Sessions where an agent is working in the island.",
    searchTerms: ["island", "notch", "dynamic island", "running", "working", "sessions"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.islandShowRunning" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.island.recentCompleted", section: "notifications", title: "Recently completed sessions", macOnly: true,
    description: "Sessions that finished recently, ready to open from the island.",
    searchTerms: ["island", "notch", "dynamic island", "completed", "finished", "recent", "done", "sessions"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.islandShowRecentCompleted" }, layout: "content",
  }),
  defineSetting({
    id: "notifications.island.issues", section: "notifications", title: "Autopilot issues and tickets", macOnly: true,
    description: "Stopped Linear and GitHub Autopilot tickets waiting for you in the island.",
    searchTerms: ["island", "notch", "dynamic island", "linear", "tickets", "issues", "autopilot", "stopped"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.islandShowIssues" }, layout: "content",
  }),
  defineSetting({
    id: "general.sounds", section: "notifications", title: "Sounds",
    description: "A short tone when an agent finishes or needs you.",
    searchTerms: ["mute", "silence", "noise", "quiet", "notifications", "general", "sounds", "completion", "sound", "volume", "chime", "audio", "bell"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.sounds" },
    // Linkable: an in-app tone on this Mac; off again with the same switch.
    linkable: { enable: async () => setPrefs({ sounds: true, completionSound: DEFAULT_COMPLETION_SOUND }) },
  }),
  defineSetting({
    id: "general.hideSycophanticOpener", section: "conversations", title: "Hide “You’re absolutely right”",
    description: "Leaves out the “You’re absolutely right!” that some replies start with.",
    searchTerms: ["flattery", "general", "hide", "absolutely", "right", "opener", "sycophancy", "replies"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.hideSycophanticOpener" },
  }),
  defineSetting({
    id: "general.longPasteAsAttachment", section: "conversations", title: "Long pastes become attachments",
    description: "A paste of over 5,000 characters is attached as a file instead of filling the composer.",
    searchTerms: ["general", "paste", "long", "attachment", "clipboard", "composer", "5000"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.longPasteAsAttachment" },
  }),
  defineSetting({
    id: "general.richComposer", section: "conversations", title: "Show mentions as chips",
    description: "Files, commands, skills and folders you mention become chips. Off, the composer is plain text.",
    searchTerms: ["rich composer with inline chips", "tags", "general", "composer", "rich", "chips", "mentions", "inline", "editor"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.richComposer" },
  }),
  defineSetting({
    id: "general.animations", section: "conversations", title: "Pixel raccoon",
    description: "The raccoon that looks for food in an empty chat and runs along the composer while an agent works.",
    searchTerms: ["animation", "mascot", "general", "pixel", "raccoon"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.animations" },
  }),
  defineSetting({
    id: "general.foldToolCalls", section: "conversations", title: "Fold finished steps",
    description: "Once an agent has answered, the steps it took fold under one line. Off keeps every step in view.",
    searchTerms: ["conversation steps", "fold tool calls", "verbose", "collapse", "details", "general", "fold", "tool", "calls"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.foldToolCalls" },
  }),
  defineSetting({
    id: "general.turnChanges", section: "conversations", title: "Show files changed",
    description: "Under each finished turn, the files the agent changed. Click one to open it.",
    searchTerms: ["diff", "changes", "general", "show", "files", "changed"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.turnChanges" },
    // Linkable: shows local diff stats under a turn; display only, off again with the same switch.
    linkable: { enable: async () => setPrefs({ turnChanges: true }) },
  }),
  defineSetting({
    id: "general.sidebarProviderIcons", section: "appearance", title: "Agent icons in the sidebar",
    description: "A session with several agents shows each one’s icon.",
    searchTerms: ["sidebar provider icons", "sidebar", "provider", "icons", "logos", "agents", "claude", "antigravity", "codex"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.sidebarProviderIcons" },
  }),
  defineSetting({
    id: "general.secondOpinionButton", section: "conversations", title: "Second opinion button",
    description: "Under each finished turn, a button that asks another agent to review it. It is always in the turn’s menu.",
    searchTerms: ["chat", "footer", "review"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.secondOpinionButton" },
  }),
  defineSetting({
    id: "general.fixErrorsInstructions", section: "conversations", title: "When fixing failed checks",
    description: "Sent to the agent with the failed logs when you choose Fix errors.",
    searchTerms: ["fix errors instructions", "failed ci", "CI", "checks", "GitHub", "fix", "errors", "prompt", "instructions"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#fixErrorsInstructions" },
  }),
  defineSetting({
    id: "general.promptMap", section: "conversations", title: "Prompt map",
    description: "A mark for each of your messages down the right edge of a chat. Click one to go back to it.",
    searchTerms: ["jump", "navigate", "scroll", "general", "prompt", "map"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.promptMap" },
    // Linkable: marks for your own prompts in the conversation; display only, off again with the same switch.
    linkable: { enable: async () => setPrefs({ promptMap: true }) },
  }),
  defineSetting({
    id: "general.autocorrect", section: "conversations", title: "Spell check while typing",
    description: "Underlines misspelled words. On macOS it also turns on smart quotes and dashes, which can change code such as --dry-run.",
    searchTerms: ["typo", "dictionary", "smart quotes", "general", "writing", "autocorrect", "spell", "spellcheck", "spelling"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.autocorrect" },
  }),
  defineSetting({
    id: "general.optionAsMeta", section: "advanced", title: "Option key works as Meta", macOnly: true,
    description: "For the shell’s Option-B and Option-F. Off, Option types your keyboard’s own characters, such as @, [ or |.",
    searchTerms: ["option key is meta in terminals", "alt key", "general", "terminal", "option", "alt", "meta", "keyboard", "layout"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.optionAsMeta" },
  }),
  defineSetting({
    id: "general.aiEditor", section: "conversations", title: "Writing help",
    description: "Checks, rewrites or translates your draft when you ask, and shows each change to accept or refuse.",
    searchTerms: ["ai editor", "general", "writing", "ai", "editor", "grammar", "spelling", "fix", "rewrite", "style", "translate", "prompt"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.aiEditor" },
  }),
  defineSetting({
    id: "general.aiEditorModel", section: "conversations", title: "Model for writing help",
    description: "Your draft is sent to this model’s provider.",
    searchTerms: ["ai editor model", "general", "writing", "ai", "editor", "model", "haiku", "sonnet", "claude"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.aiEditorModel" },
  }),
  defineSetting({
    id: "general.englishVariant", section: "conversations", title: "English spelling",
    description: "Color (US) or colour (UK), when writing help corrects you.",
    searchTerms: ["english variant", "british", "american", "general", "writing", "english", "variant", "spelling", "us", "uk", "locale"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.englishVariant" },
  }),
  defineSetting({
    id: "general.snippets", section: "conversations", title: "Saved prompts",
    description: "Type / and a name in the composer to insert one. {{name}} asks for a value each time.",
    searchTerms: ["prompt snippets", "shortcut text", "macro", "general", "snippets", "prompts", "templates", "saved", "variables"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#promptSnippets" }, layout: "content",
  }),
  defineSetting({
    id: "general.useWorktree", section: "conversations", title: "Give each new session its own copy",
    description: "Each session works in its own git worktree, so agents never step on each other. Off, they work in the project’s own folder.",
    searchTerms: ["new sessions use a worktree", "isolate", "checkout", "general", "new", "sessions", "use", "a", "worktree"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.useWorktree" },
  }),
  defineSetting({
    id: "general.copyAgentConfigs", section: "agents", title: "Copy setup between agents",
    description: "Compares the MCP servers, commands and skills of Claude Code and Codex, and copies over what one of them lacks.",
    searchTerms: ["copy agent configs", "copy", "agent", "configs", "mcp", "servers", "slash", "commands", "prompts", "skills", "claude", "codex", "compare", "sync"], scope: "user",
    storage: { kind: "file", location: "~/.claude.json, ~/.claude/commands, ~/.claude/skills, ~/.codex/config.toml, ~/.codex/prompts, ~/.codex/skills" },
  }),
  defineSetting({
    id: "general.browser", section: "browser", title: "Built-in browser",
    description: "The browser agents drive to open and test pages.",
    searchTerms: ["chromium", "install browser", "agent-browser", "general", "built-in", "browser"], scope: "user",
    storage: { kind: "file", location: "agent-browser runtime and browser installation" },
  }),
  defineSetting({
    id: "general.startupDiagnostics", section: "about", title: "Slow or stuck starts",
    description: "Look into an agent or app start that hung, and make a report about it.",
    searchTerms: ["slow start", "hangs", "local startup diagnostics", "startup", "stall", "diagnostics", "incident", "macos", "health", "report"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/startup/incidents.json" },
  }),
  defineSetting({
    id: "general.quickSetup", section: "general", title: "Set up TerminalX",
    description: "The guide from the first start: an agent, a project, what it may do, and a first task.",
    searchTerms: ["quick setup", "get started", "setup guide", "tour", "general", "quick", "setup", "onboarding", "checklist", "first run", "welcome", "guide"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.onboardingStatus" },
  }),
  defineSetting({
    id: "general.floatingOnTop", section: "conversations", title: "Keep the quick chat window on top",
    description: "It stays above other apps’ windows. The pin in the window does the same.",
    searchTerms: ["keep the floating window on top", "always on top", "pin", "general", "keep", "the", "floating", "window", "on", "top"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#floating.alwaysOnTop" },
  }),
  defineSetting({
    id: "general.quickChatRetention", section: "conversations", title: "Delete idle quick chats after",
    description: "A quick chat nobody has touched for this long is deleted with its files. Pinned, archived and running ones are kept.",
    searchTerms: ["keep idle quick chats for", "retention", "general", "keep", "idle", "quick", "chats", "for"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#floating.retentionDays" },
  }),
  defineSetting({
    id: "general.computerUse", section: "securitySandbox", title: "Let agents use your apps",
    description: "What this computer must allow before an agent can see and press things in other apps.",
    searchTerms: ["computer use", "accessibility", "screen recording", "screenshot", "mouse", "click", "general", "computer", "use"], scope: "user",
    storage: { kind: "system", location: "OS permissions" },
  }),
  defineSetting({
    id: "general.keepAwakeAgents", section: "general", title: "Keep this Mac awake while agents work", macOnly: true,
    description: "No sleep while an agent is at work. Stops if the battery drops below 10%.",
    searchTerms: ["stay awake", "prevent sleep", "general", "awake", "sleep", "power", "battery", "caffeinate", "agents"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#agents.keepAwake" },
  }),
  defineSetting({
    id: "general.fullDiskAccess", section: "securitySandbox", title: "Full Disk Access", macOnly: true,
    description: "Lets agents open folders macOS protects, such as Desktop and Mail.",
    searchTerms: ["file permissions", "general", "full", "disk", "access", "privacy", "security", "permissions", "macos"], scope: "user",
    storage: { kind: "system", location: "macOS Privacy & Security → Full Disk Access" },
  }),
  defineSetting({
    id: "general.quitBehavior", section: "general", title: "When quitting TerminalX",
    description: "Whether agents keep working in the background after you quit.",
    searchTerms: ["quit", "close the app", "background", "stop agents", "exit", "general", "when", "quitting", "terminalx"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#quitBehavior" }, layout: "content",
  }),
  defineSetting({
    id: "integrations.github", section: "integrations", title: "GitHub",
    description: "Issues and pull requests use the GitHub CLI login or a personal access token.",
    searchTerms: ["integrations", "connections", "github", "pat", "token"], scope: "user",
    storage: { kind: "system", location: "GitHub CLI credentials" }, layout: "content",
  }),
  defineSetting({
    id: "integrations.linear", section: "integrations", title: "Linear",
    description: "Connect Linear with OAuth or a personal API key for Linear issues.",
    searchTerms: ["integrations", "connections", "linear", "oauth"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#linearApiKey" }, layout: "content",
  }),
  defineSetting({
    id: "integrations.jira", section: "integrations", title: "Jira",
    description: "Connect a Jira Cloud site with your e-mail and an API token to read its issues. Shown while Settings → Experimental → Jira is on.",
    searchTerms: ["integrations", "connections", "jira", "atlassian", "api token"], scope: "user",
    storage: { kind: "system", location: secretStore }, layout: "content",
  }),
  defineSetting({
    id: "integrations.gitlab", section: "integrations", title: "GitLab",
    description: "Merge requests go through the GitLab CLI (glab) and its sign-in. Shown while Settings → Experimental → GitLab is on.",
    searchTerms: ["integrations", "connections", "gitlab", "glab", "merge requests"], scope: "user",
    storage: { kind: "system", location: "GitLab CLI credentials" }, layout: "content",
  }),
  defineSetting({
    id: "integrations.portForwardingOneAtATime", section: "integrations", title: "One VM at a time",
    description: "Opening the ports of a cloud VM closes those of another, after asking.",
    searchTerms: ["connections", "port", "forwarding", "one", "workspace", "time", "cloud"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#portForwarding.oneWorkspaceAtATime" },
  }),
  defineSetting({
    id: "integrations.portForwardingStrategy", section: "integrations", title: "Which port to use here",
    description: "The same number as in the workspace when it is free, or always one from your range.",
    searchTerms: ["local port strategy", "connections", "port", "forwarding", "strategy", "same", "range", "cloud"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#portForwarding.strategy" },
  }),
  defineSetting({
    id: "integrations.portForwardingRange", section: "integrations", title: "Your range",
    description: "Ports on this computer that may be used.",
    searchTerms: ["local port range", "connections", "port", "forwarding", "range", "local", "cloud"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#portForwarding.rangeFrom, portForwarding.rangeTo" },
  }),
  defineSetting({
    id: "integrations.portForwardingFixedMappings", section: "integrations", title: "Always the same port",
    description: "A port of a workspace that must always open on one port here.",
    searchTerms: ["fixed mappings", "connections", "port", "forwarding", "fixed", "mappings", "pin", "cloud"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#portForwarding.fixedMappings" }, layout: "content",
  }),
  defineSetting({
    id: "prompts.actions", section: "prompts", title: "Action prompts",
    description: "Your own and your organization’s instructions for new sessions, reviews, pull requests, failing checks, conflicts and branch names.",
    searchTerms: ["prompts", "instructions", "review", "pull request", "checks", "conflicts", "branch", "organization", "shared"], scope: "user",
    storage: { kind: "localStorage", location: "raccoon.prefs#actionPrompts, fixErrorsInstructions" }, layout: "content",
  }),
  defineSetting({
    id: "localVms.tasks", section: "localVms", title: "Local VM tasks",
    description: "Set up a local Cua VM and run selected tasks in it.",
    searchTerms: ["local", "vms", "vm", "virtual", "machine", "cua", "lume", "macos", "linux", "guest", "tasks"], scope: "user",
    storage: { kind: "service", location: "TerminalX runtime: $TERMINALX_HOME/local-vm/journal.json" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.sidebar", section: "organizations", title: "Organizations in sidebar",
    description: "Local is always shown. These display preferences are saved on this desktop. Showing or switching organizations never wakes a VM.",
    searchTerms: ["organizations", "in", "sidebar"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.organizationDisplay, preferences.selectedOrganization" },
  }),
  defineSetting({
    id: "organizations.organization", section: "organizations", title: "Organization",
    description: "Open an organization’s settings and choose whether it appears in the sidebar.",
    searchTerms: ["organizations", "organization"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.hiddenOrganizations" },
  }),
  defineSetting({
    id: "organizations.members", section: "organizations", title: "Members",
    description: "Members, invitations and roles.",
    searchTerms: ["organizations", "members", "invite", "invitation", "add people", "teammates"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.providers", section: "organizations", title: "Cloud providers",
    description: "Connect the cloud providers this organization's workspaces run on.",
    searchTerms: ["organizations", "cloud", "compute", "providers", "hetzner", "connect", "key"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.compute", section: "organizations", title: "Compute limits",
    description: "Cloud VM limits, pausing new VMs, and usage.",
    searchTerms: ["organizations", "cloud", "compute", "limits"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.agentLogins", section: "organizations", title: "Agent logins",
    description: "Sign in to agents for this organization.",
    searchTerms: ["organizations", "agent", "logins"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.organizationRoutes", section: "organizations", title: "Organization routes",
    description: "Custom providers owners and admins set for everyone, per repository.",
    searchTerms: ["organizations", "organization", "routes", "custom", "provider", "gateway", "endpoint", "repository"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.agentRoutes", section: "organizations", title: "Model access",
    description: "Choose model routes and provider access.",
    searchTerms: ["organizations", "model", "access"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.console", section: "organizations", title: "Organization console",
    description: "API keys and webhooks in the organization console.",
    searchTerms: ["organizations", "organization", "console"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.github", section: "organizations", title: "GitHub",
    description: "Install and configure the organization’s GitHub App.",
    searchTerms: ["organizations", "github"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.workStatus", section: "organizations", title: "Work status",
    description: "Share and configure issue-linked work status.",
    searchTerms: ["organizations", "work", "status"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.workspace", section: "organizations", title: "VM settings",
    description: "What each new cloud VM starts with, and what each repository adds.",
    searchTerms: ["organizations", "workspace", "settings"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.environment", section: "organizations", title: "Environment",
    description: "Configure and build the cloud VM environment.",
    searchTerms: ["organizations", "cloud", "compute", "environment", "build", "versions"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.billing", section: "organizations", title: "Billing",
    description: "Plan, seats and next charge.",
    searchTerms: ["organizations", "billing", "plan", "seats", "payment", "invoice", "credit card", "upgrade", "price", "subscription"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.diagnostics", section: "organizations", title: "Diagnostics",
    description: "Inspect organization cloud diagnostics.",
    searchTerms: ["organizations", "diagnostics"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.teardown", section: "organizations", title: "Remove cloud resources",
    description: "Review and remove cloud resources.",
    searchTerms: ["organizations", "remove", "cloud", "resources"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.delete", section: "organizations", title: "Delete organization",
    description: "Delete an eligible organization after confirmation.",
    searchTerms: ["organizations", "delete", "organization"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.activate", section: "organizations", title: "Active organization",
    description: "Select this organization to change its remaining settings.",
    searchTerms: ["organizations", "active", "organization"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.create", section: "organizations", title: "Create organization",
    description: "Create or join an organization.",
    searchTerms: ["organizations", "create", "organization"], scope: "user",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  defineSetting({
    id: "projects.templates", section: "projects", title: "Project templates",
    description: "Starting points for Create a project. The built-in ones ship with TerminalX; add a folder to start new projects with its files.",
    searchTerms: ["projects", "templates", "template", "quick start", "create a project", "new project", "starter", "folder"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/project-templates.json#templates" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.icon", section: "repositories", title: "Icon",
    description: "Shown next to the project in the sidebar.",
    searchTerms: ["repositories", "projects", "general", "icon", "emoji", "favicon", "github", "avatar", "logo", "mascot", "colour", "color"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects.icon" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.rootPath", section: "repositories", title: "Project folder",
    description: "Where the project is on this computer.",
    searchTerms: ["root path", "repositories", "projects", "general", "root", "path", "remove project", "delete project"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects.path" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.workspacesPath", section: "repositories", title: "Workspace folder",
    description: "Where this project’s new workspaces are made.",
    searchTerms: ["worktree folder", "repositories", "projects", "general", "workspaces path", "workspaces", "worktrees", "folder", "path"], scope: "repository",
    storage: { kind: "action", location: "Repository worktree directory" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.sparseCheckout", section: "repositories", title: "Check out only some folders",
    description: "New workspaces check out only the folders you pick. Useful in a large repository. Existing workspaces are unaffected.",
    searchTerms: ["repositories", "general", "sparse", "checkout", "folders", "cone", "large", "monorepo", "partial"], scope: "repository",
    storage: { kind: "file", location: ".terminalx/settings.json#sparseCheckout" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.filesToCopy", section: "repositories", title: "Files to copy",
    description: "Copy matching ignored, untracked files into new workspaces. On the project's General page.",
    searchTerms: ["repositories", "projects", "general", "files", "copy", "ignored", "globs", "worktreeinclude", "env"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects.repositorySettings.filesToCopy; repository .worktreeinclude overrides" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.mergedCleanup", section: "repositories", title: "Workspace cleanup",
    description: "Override automatic merged-workspace cleanup for this repository.",
    searchTerms: ["repositories", "workspace", "cleanup"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.projects" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.orchestrator", section: "repositories", title: "Runs", formerTitle: "Orchestrator",
    description: "Override for this repository whether a run asks first, how many pieces it may have, the permission mode of its agents, the model each kind of piece starts on, and its budget.",
    searchTerms: ["repositories", "orchestrator", "runs", "approval", "pieces", "workers", "permissions", "routing", "model", "effort", "tier", "budget", "points", "dollars", "window"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.projects" }, layout: "content",
    requires: "orchestratorRuns",
  }),
  defineSetting({
    id: "repositories.swarm", section: "repositories", title: "Agent teams",
    description: "Whether sessions start as a team in this project, how many agents it has, and where they change files.",
    searchTerms: ["repositories", "projects", "swarm", "workers", "workspace", "default", "sticky"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#orchestrator.projects" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.scripts", section: "repositories", title: "Scripts",
    description: "Setup and archive scripts for this repository, saved on this computer or read from its trusted .terminalx/settings.json.",
    searchTerms: ["repository", "setup", "archive", "scripts", "hooks", "timeout", "trust", "override"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects[].scripts; .terminalx/settings*.json#setupScript,archiveScript,archiveTimeoutMinutes" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.actions", section: "repositories", title: "Actions",
    description: "Commands this project's sessions can run, in order: name, command, run after setup.",
    searchTerms: ["repository", "actions", "run", "commands", "dev server", "tests"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects[].actions" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.prompts", section: "repositories", title: "Action prompts",
    description: "General instructions and per-action prompts for agents working in this repository.",
    searchTerms: ["repository", "project", "prompts", "instructions", "general", "review", "create pr", "fix checks", "resolve conflicts", "branch names"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects[].repositorySettings.prompts" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.previewUrls", section: "repositories", title: "Preview URLs",
    description: "Addresses to open for this project's sessions; $PORT and $PORT_n use the session's ports. On the project's General page.",
    searchTerms: ["repository", "projects", "general", "preview", "urls", "localhost", "port", "browser"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects[].previewUrls" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.environment", section: "repositories", title: "Environment",
    description: "Environment variables for this repository's agents and shells, and the ones its settings file documents.",
    searchTerms: ["repository", "environment", "variables", "env", "secrets", "keychain", "dotenv"], scope: "repository",
    storage: { kind: "system", location: `${secretStore} (values); $TERMINALX_HOME/environment.json (names, repository scope)` }, layout: "content",
  }),
  defineSetting({
    id: "repositories.defaultBaseBranch", section: "repositories", title: "Base branch for new workspaces",
    description: "New workspaces branch from here unless you pick another base.",
    searchTerms: ["repository", "project", "git", "base", "branch", "default", "workspaces"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects[].repositorySettings.defaultBaseBranch" },
  }),
  defineSetting({
    id: "repositories.remote", section: "repositories", title: "Remote",
    description: "Where TerminalX pushes, pulls and opens pull requests.",
    searchTerms: ["repository", "project", "git", "remote", "origin", "upstream", "push", "pull", "pr"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/projects.json#projects[].repositorySettings.remote" },
  }),
  defineSetting({
    id: "repositories.branchPrefix", section: "repositories", title: "Branch name prefix",
    description: "Put in front of every new workspace branch in this repository.",
    searchTerms: ["repository", "project", "git", "branch", "prefix", "naming"], scope: "repository",
    storage: { kind: "file", location: ".terminalx/settings*.json#branchPrefix" }, layout: "content",
  }),
  defineSetting({
    id: "repositories.removeWorkspaceBehavior", section: "repositories", title: "When removing a workspace",
    description: "The default in the remove dialog for this project.",
    searchTerms: ["repository", "project", "git", "remove", "workspace", "delete", "branch", "keep", "ask"], scope: "repository",
    storage: { kind: "file", location: ".terminalx/settings.local.json#removeWorkspaceBehavior" },
  }),
  defineSetting({
    id: "shortcuts.systemWide", section: "shortcuts", title: "System-wide shortcut",
    description: "Show or hide the floating chat window from any app.",
    searchTerms: ["shortcuts", "system-wide", "shortcut"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#floating.shortcut" }, layout: "content",
  }),
  defineSetting({
    id: "shortcuts.islandToggle", section: "shortcuts", title: "Open or close the island", macOnly: true,
    description: "Open or close the island beside the notch from any app, then press 1–9 to jump to a session.",
    searchTerms: ["shortcuts", "system-wide", "shortcut", "island", "notch", "dynamic island", "sessions"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#island.shortcut" }, layout: "content",
  }),
  defineSetting({
    id: "shortcuts.reset", section: "shortcuts", title: "Reset shortcuts",
    description: "Restore every app shortcut to its default.",
    searchTerms: ["shortcuts", "reset", "shortcuts"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#preferences.shortcuts" }, layout: "content",
  }),
  defineSetting({
    id: "storage.mergedCleanup", section: "storage", title: "Delete a workspace once its pull request is merged",
    description: "Its folder and branch go. One with work that is not merged stays, and its row says why.",
    detail: "Only workspaces TerminalX created. The branch on the remote goes too while it still points at the merged commit. Nothing is forced: a workspace with uncommitted or unmerged work, ignored local files, a turn running or a terminal open stays.",
    searchTerms: ["clean up", "merged", "disk space", "storage", "delete", "the", "workspace", "when", "its", "pull", "request", "is", "merged"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.enabled" },
  }),
  defineSetting({
    id: "storage.gracePeriod", section: "storage", title: "Wait before deleting",
    description: "Counted from the merge, or from the last thing done there. You are told first, and can keep it.",
    searchTerms: ["grace period", "delay", "storage", "wait", "before", "deleting"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.graceMinutes" },
  }),
  defineSetting({
    id: "storage.deleteConversations", section: "storage", title: "Also delete its chats",
    description: "Permanently, with their attachments. Off keeps them under the project.",
    searchTerms: ["also delete its conversations", "storage", "also", "delete", "its", "conversations"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.deleteConversations" },
  }),
  defineSetting({
    id: "storage.cleanStaleNoPr", section: "storage", title: "Also delete idle workspaces with no pull request",
    description: "Clean workspaces with zero commits ahead of the default branch go after the idle window.",
    searchTerms: ["idle", "stale", "no pr", "no pull request", "zero diff", "automation", "storage", "disk space", "clean up"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.cleanStaleNoPr" },
  }),
  defineSetting({
    id: "storage.staleGraceHours", section: "storage", title: "Wait before deleting idle workspaces",
    description: "How long an unarchived workspace with no pull request or local commits must sit idle first.",
    searchTerms: ["idle", "stale", "grace", "hours", "days", "wait", "storage", "no pull request"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.staleGraceHours" },
  }),
  defineSetting({
    id: "storage.projects", section: "storage", title: "Project cleanup overrides",
    description: "Choose workspace cleanup separately for each local or cloud project.",
    searchTerms: ["storage", "project", "cleanup", "overrides"], scope: "repository",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#mergedCleanup.projects" }, layout: "content",
  }),
  defineSetting({
    id: "storage.removed", section: "storage", title: "Removed automatically",
    description: "Review and restore workspaces removed after their pull request merged.",
    searchTerms: ["storage", "removed", "automatically"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/merged-cleanup.json" }, layout: "content",
  }),
  defineSetting({
    id: "storage.leftovers", section: "storage", title: "Leftovers",
    description: "Review and remove safe leftover worktrees, branches and agent data.",
    searchTerms: ["storage", "leftovers", "disk space", "free up space", "clean up", "full disk"], scope: "user",
    storage: { kind: "action", location: "Local repositories and agent conversation stores" }, layout: "content",
  }),
  defineSetting({
    id: "storage.recoveryIncidents", section: "about", title: "Keep a log of false warnings",
    description: "Notes when a session said it needed attention and what came of it, so you can report a wrong one.",
    detail: `On ${thisComputer} only: when the warning was raised, how long it was on screen, what you pressed and what became of the turn. Only labels, counts and times are kept: never a message, code, a command's output or a file path. Export it to attach to a report; sessions are named by codes that change with every export.`,
    searchTerms: ["record recovery incidents", "storage", "record", "recovery", "incidents", "diagnostics", "needs attention", "warnings", "privacy", "export"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#diagnostics.recoveryIncidents, $TERMINALX_HOME/diagnostics/recovery-incidents.jsonl" },
  }),
  defineSetting({
    id: "transcription.microphone", hideDescription: true, section: "transcription", title: "Microphone",
    description: "Choose the microphone used for dictation.",
    searchTerms: ["transcription", "microphone"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#transcriptionInputDevice" },
  }),
  defineSetting({
    id: "transcription.mute", section: "transcription", title: "Mute while recording",
    description: "Keeps whatever is playing out of the transcript. Unmuted automatically when recording stops.",
    searchTerms: ["transcription", "mute", "while", "recording"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#transcriptionMute" },
  }),
  defineSetting({
    id: "transcription.model", section: "transcription", title: "Model",
    description: "Select, download, or delete an on-device speech recognition model.",
    searchTerms: ["transcription", "model"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/settings.json#transcriptionModel" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.sensitiveTargets", section: "transcription", title: "Sensitive tabs",
    description: "Exclude tabs from context, personalisation and learning.",
    searchTerms: ["transcription", "sensitive", "tabs"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.sensitiveTargets" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.entries", section: "transcription", title: "Dictionary entries",
    description: "Edit dictionary terms, replacements, snippets and learned corrections.",
    searchTerms: ["transcription", "dictionary", "entries"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#entries" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.transfer", section: "transcription", title: "Import and export",
    description: "Import or export transcription settings and dictionary entries as JSON.",
    searchTerms: ["transcription", "import", "and", "export"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.detector", section: "transcription", title: "Speech detector",
    description: "Install, verify, or remove the noise guard’s local detector.",
    searchTerms: ["transcription", "speech", "detector"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/models" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.test", section: "transcription", title: "Test dictation",
    description: "Test the selected engine and personalisation locally.",
    searchTerms: ["transcription", "test", "dictation"], scope: "user",
    storage: { kind: "action", location: "In-memory dictation diagnostics" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.reset", section: "transcription", title: "Reset personalisation",
    description: "Delete entries and turn every personalisation feature off.",
    searchTerms: ["transcription", "reset", "personalisation"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json" }, layout: "content",
  }),
  defineSetting({
    id: "transcription.context", section: "transcription", title: "Listen for words from your work",
    description: "Words from what you have open help dictation spell them. They are used for one recording and not kept.",
    searchTerms: ["use context from terminalx", "transcription", "use", "context", "from", "terminalx"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.context" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.project", section: "transcription", title: "File names and branch",
    description: "Of the project you are in.",
    searchTerms: ["project file names and branch", "transcription", "project", "file", "names", "and", "branch"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.project" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.projectSymbols", section: "transcription", title: "Names in your code",
    description: "Functions and types from recent files. Ignored files and secrets stay out.",
    searchTerms: ["project code symbols", "transcription", "project", "code", "symbols", "identifiers", "vocabulary"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.projectSymbols" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.session", section: "transcription", title: "The session’s tools and files",
    description: "Names of the tools and files the agent used.",
    searchTerms: ["session tools and file identifiers", "transcription", "session", "tools", "and", "file", "identifiers"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.session" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.terminal", section: "transcription", title: "What the terminal shows",
    description: "Only what is on screen.",
    searchTerms: ["visible terminal text", "transcription", "visible", "terminal", "text"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.terminal" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.composer", section: "transcription", title: "What you have typed",
    description: "The draft you are dictating into.",
    searchTerms: ["composer draft", "transcription", "composer", "draft"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.composer" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.remoteContext", section: "transcription", title: "Sessions elsewhere",
    description: "Sessions on other machines and in the cloud may help too. The words come here and stay here.",
    searchTerms: ["transcription", "allow", "remote", "workspace", "context", "on", "this", "mac"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.remoteContext" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.noiseGuard", section: "transcription", title: "Ignore noise",
    description: "Leaves out what is not speech. Needs a small download, below.",
    searchTerms: ["local-model noise guard", "transcription", "local-model", "noise", "guard"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.noiseGuard" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.guards", section: "transcription", title: "Stop echoes and repeats",
    description: "Leaves out a phrase the model repeats by mistake.",
    searchTerms: ["prompt echo and repetition guards", "transcription", "prompt", "echo", "and", "repetition", "guards"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.guards" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.identifierRepair", section: "transcription", title: "Fix file and code names",
    description: "“Settings page dot tsx” becomes SettingsPage.tsx.",
    searchTerms: ["identifier and filename repair", "transcription", "identifier", "filename", "repair", "parakeet", "nemotron", "streaming"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.identifierRepair" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.retakes", section: "transcription", title: "Let me correct myself",
    description: "“Tuesday, no, Wednesday” becomes Wednesday.",
    searchTerms: ["unambiguous spoken retakes", "transcription", "unambiguous", "spoken", "retakes"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.retakes" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.normalize", section: "transcription", title: "Write numbers and symbols",
    description: "“Twenty five percent” becomes 25%.",
    searchTerms: ["number, symbol and extension formatting", "transcription", "number,", "symbol", "and", "extension", "formatting"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.normalize" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.code", section: "transcription", title: "Write code as code",
    description: "Brackets, dots and dashes where you say them.",
    searchTerms: ["code formatting", "transcription", "code", "formatting"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.code" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.fillers", section: "transcription", title: "Leave out um and uh",
    description: "Filler words are not written.",
    searchTerms: ["filler removal", "transcription", "filler", "removal"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.fillers" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.hexBridge", section: "transcription", title: "Use the Hex app",
    description: "If Hex is installed it listens for TerminalX. Without it, dictation works as before.",
    searchTerms: ["use local hex integration when installed", "transcription", "hex", "push-to-talk", "ptt", "bridge", "local"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.hexBridge" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.dictionary", section: "transcription", title: "Words to know",
    description: "Names and terms dictation should spell your way.",
    searchTerms: ["dictionary", "transcription", "dictionary"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.dictionary" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.replacements", section: "transcription", title: "Always write instead",
    description: "When you say one thing, write another.",
    searchTerms: ["replacements", "transcription", "replacements"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.replacements" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.snippets", section: "transcription", title: "Say a word, get a text",
    description: "A short word you say becomes a longer saved text.",
    searchTerms: ["snippets", "transcription", "snippets"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.snippets" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.learn", section: "transcription", title: "Learn from my corrections",
    description: "When you fix a word before sending, it is remembered on this computer.",
    searchTerms: ["learn from my corrections", "transcription", "learn", "from", "my", "corrections"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.learn" }, layout: "row",
  }),
  defineSetting({
    id: "transcription.language", section: "transcription", title: "Language",
    description: "What you speak. Some models know only their own languages.",
    searchTerms: ["transcription", "language"], scope: "user",
    storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.language" }, layout: "row",
  }),
  defineSetting({ id: "transcription.sensitiveTab", hideDescription: true, section: "transcription", title: "Sensitive tab", description: "Exclude this tab from transcription context, personalisation and learning.", searchTerms: ["dictation", "privacy", "context"], scope: "user", storage: { kind: "file", location: "$TERMINALX_HOME/transcription-personalization.json#options.sensitiveTargets" } }),
  defineSetting({
    id: "account.signOut", section: "account", title: "Sign out",
    description: "Sign out after confirming which account pairings will be removed.", searchTerms: ["account", "organization", "membership", "logout", "log out"], scope: "user",
    storage: { kind: "system", location: secretStore }, layout: "content",
  }),
  defineSetting({
    id: "account.organizationSettings", section: "account", title: "Organization settings",
    description: "Open the settings of your active organization.", searchTerms: ["account", "organization", "membership"], scope: "user",
    storage: { kind: "action", location: "Organization settings page" }, layout: "content",
  }),
  defineSetting({
    id: "organizations.overview", section: "organizations", title: "Organization",
    description: "Organization identity, membership role and active status.", searchTerms: ["account", "organization", "membership"], scope: "organization",
    storage: { kind: "service", location: "TerminalX organization service" }, layout: "content",
  }),
  ...SHORTCUT_ACTIONS.map((action) => defineSetting({
    id: `shortcuts.${action.id}`, section: "shortcuts", title: action.label,
    description: `${action.group} keyboard shortcut.`, searchTerms: [action.group, action.label, "keyboard", "keys", "hotkeys", "key bindings", "shortcut"],
    scope: "user", storage: { kind: "file", location: `$TERMINALX_HOME/settings.json#preferences.shortcuts.${action.id}` }, layout: "content",
    ...(action.requires ? { requires: action.requires } : {}),
  } as const)),
] as const;
export type SettingId = (typeof SETTINGS_ROWS)[number]["id"];
const byId = new Map<string, SettingRegistration>(SETTINGS_ROWS.map((row) => [row.id, row]));
if (byId.size !== SETTINGS_ROWS.length) throw new Error("Duplicate settings row id");
/** Rows that moved to another section, by their old id, so links copied before still open them. */
const MOVED_ROWS: Readonly<Record<string, SettingId>> = {
  // Settings that were shown in two places keep the one row; a link to the other opens it.
  "agents.followUps": "general.followUps",
  "general.restartWhenIdle": "about.restartWhenIdle",
  "account.github": "integrations.github",
  "account.linear": "integrations.linear",
  "advanced.claudeExecutable": "agents.executable",
  "advanced.codexExecutable": "agents.executable",
  "general.dataPrivacy": "account.dataPrivacy",
  // These rows were Appearance's, then General's, and are Appearance's again; their ids say general.
  ...Object.fromEntries(
    (["textSize", "transcriptLayout", "customOrder", "statusBar", "usage", "resources", "usageDisplay", "usageRefresh"] as const)
      .map((key) => [`appearance.${key}`, `general.${key}` satisfies SettingId]),
  ),
  // PRO-463: the row that left Settings for the usage view; the usage is a page of Settings now.
  "general.openUsage": "stats.activity",
  "appearance.openUsage": "stats.activity",
  "connections": "integrations.github",
  "orchestrator.swarmEnabledByDefault": "swarm.enabledByDefault",
  "orchestrator.swarmDefaultWorkers": "swarm.defaultWorkers",
  "orchestrator.swarmCoordinatorAgent": "swarm.coordinatorModel",
  "orchestrator.swarmCoordinatorModel": "swarm.coordinatorModel",
  "orchestrator.swarmCoordinatorEffort": "swarm.coordinatorModel",
  "orchestrator.swarmWorkerAgent": "swarm.workerModel",
  "orchestrator.swarmWorkerModel": "swarm.workerModel",
  "orchestrator.swarmWorkerEffort": "swarm.workerModel",
  "orchestrator.swarmWorkspaceMode": "swarm.workspaceMode",
  "orchestrator.swarmMaxMembers": "swarm.maxMembers",
  "orchestrator.swarmDefaultTarget": "swarm.defaultTarget",
};
/** The agent an old link was about, where one row now stands for each agent's own. */
const MOVED_ROW_AGENTS: Readonly<Record<string, string>> = { "advanced.claudeExecutable": "claude", "advanced.codexExecutable": "codex" };
export function movedRowAgent(id: string): string | null { return Object.hasOwn(MOVED_ROW_AGENTS, id) ? MOVED_ROW_AGENTS[id] : null; }
export function settingById(id: string): SettingRegistration | undefined { return byId.get(id) ?? (Object.hasOwn(MOVED_ROWS, id) ? byId.get(MOVED_ROWS[id]) : undefined); }
export function settingsInSection(section: SettingsSection): readonly SettingRegistration[] { return SETTINGS_ROWS.filter((row) => row.section === section); }
/** Whether a section has rows that show a selected value badge (rows kept in the user file, drawn as rows). */
export function sectionShowsUserValues(section: SettingsSection): boolean {
  return settingsInSection(section).some((row) => row.layout !== "content" && userFileKeys(row.storage.location).length > 0);
}
type ContentSettingId = Extract<(typeof SETTINGS_ROWS)[number], { layout: "content" }>["id"];
type RegisteredProps = Omit<RowProps, "children" | "control"> & (
  | { setting: ContentSettingId; children: ReactElement; control?: never }
  | { setting: Exclude<SettingId, ContentSettingId>; control: ReactNode; children?: never }
);
/**
 * Settings search (PRO-374, design 09.01): each result row carries its live control. The result's page is
 * rendered (hidden) inside this context, so its state adapters run as on the page itself: a row drawn as a row
 * draws itself as usual and also puts a copy of its control in the slot of its result. Both read and write the
 * same state. The row stays in one shape (a fragment) with or without slots, so the page and its editors keep
 * their state when a search starts or ends.
 */
export const SettingControlSlots = createContext<ReadonlyMap<string, HTMLElement> | null>(null);
export function RegisteredSetting({ setting, ...props }: RegisteredProps) {
  const slots = useContext(SettingControlSlots);
  const definition = byId.get(setting)!;
  const slot = slots && definition.layout !== "content" && !props.instance ? slots.get(setting) : undefined;
  const portalControl = slot && props.control
    ? (isValidElement<Record<string, unknown>>(props.control)
      && !props.control.props["aria-label"]
      && !props.control.props["aria-labelledby"]
      && (props.control.props.children === undefined || props.control.type === "select")
      ? cloneElement(props.control, { "aria-label": props.label ?? definition.title })
      : props.control)
    : null;
  return <>{definition.render(props)}{slot && portalControl ? createPortal(portalControl, slot) : null}</>;
}
/** Whether a link names one row (by its id, or a moved row's old id) rather than a section or nothing known. */
export function isRowLink(target: unknown): boolean {
  return typeof target === "string" && settingById(target) !== undefined;
}
/** Accept old section entry points, moved rows' old ids and new row links; reject events and unknown strings. */
export function resolveSetting(target: unknown): SettingRegistration {
  if (typeof target === "string") {
    const row = settingById(target);
    if (row) return row;
    if (Object.hasOwn(SETTINGS_SECTIONS, target)) return byId.get(SETTINGS_SECTIONS[target as SettingsSection].entry)!;
  }
  return byId.get(SETTINGS_SECTIONS.general.entry)!;
}
