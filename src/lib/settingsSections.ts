import { getExperimentalSettings } from "@/lib/experimentalSettings";
import { getAccount } from "@/lib/account";
import { sharedSetupsOrg } from "@/lib/sharedSetups";
import { isMac, thisComputer } from "@/lib/platform";
import { getPrefs } from "@/lib/prefs";
import type { SettingRegistration } from "@/components/settings/settingsRegistry";

// The pages ⌘K lists; searching goes by row (settingsSearch.ts), whose metadata lives in settingsRegistry.
// In the order design 07.05 draws the pages it has (General first, then Account, Appearance, Shortcuts,
// Integrations, Devices, Agents, Environment), each page the design does not draw after the one it sits with
// in Settings. The names are the ones Settings gives its pages, so a row here and the page it opens read the same.
export const SETTINGS_SECTIONS = [
  { id: "general", title: "General", description: "Quitting, staying awake, the command line tool and your settings file", terms: ["quit background sleep awake command line cli quick setup user settings file json config preferences reload layered configuration trust managed locked branch prefix"] },
  { id: "account", title: "Account", description: "Sign in, profile and account diagnostics", terms: ["login email subscription"] },
  { id: "appearance", title: "Appearance", description: "Theme, text size, the sidebar and the status bar", terms: ["light dark mode theme colors colours text size font zoom sidebar diffs line counts status bar usage resources custom order drag reorder contrast"] },
  { id: "shortcuts", title: "Keyboard shortcuts", description: "Customize keyboard shortcuts", terms: ["key bindings hotkeys"] },
  { id: "notifications", title: "Notifications", description: "System notifications, agent sounds, volume and @mention alerts", terms: ["desktop notifications banners alerts sounds volume completion chime audio bell mention"] },
  { id: "integrations", title: "Connections", description: "Connect GitHub, Linear, and configure cloud port forwarding", terms: ["integrations token api key login oauth port forwarding range fixed mappings"] },
  { id: "devices", title: "Devices", description: "Pair a phone and manage connected devices", terms: ["mobile pairing remote revoke"] },
  { id: "machines", title: "Machines", description: `Let other computers operate ${thisComputer}, and add machines to operate`, terms: ["operate remote computer pairing code fingerprint revoke mac mini server"] },
  { id: "stats", title: "Usage", description: "Activity totals, usage limits by account and local token analytics", terms: ["statistics usage tokens cost limits rate windows analytics token mix providers daily intensity agents spawned prs created"] },
  { id: "agents", title: "Agents", description: "Install and sign in to agents, permissions and skills", terms: ["claude codex gemini executable binary path program homebrew npm idle failover skills"] },
  { id: "conversations", title: "Chats", description: "How you write to agents, how chats read, and how new ones start", terms: ["send key enter queue steer follow-ups transcript layout width fold tool calls files changed prompt map pixel raccoon autocorrect spelling writing snippets quick chat floating window worktree archive"] },
  { id: "browser", title: "Browser and links", description: "Where links open, and which sites agents are signed in to", terms: ["website links default browser link actions chromium profiles cookies logins import"] },
  { id: "defaultModels", title: "Default models", description: "Favourite model slots, review model, sharing, Claude output style and Codex personality", terms: ["favourite favorite model slots review model second opinion effort fast output style personality claude codex proactive concise explanatory learning pragmatic friendly share equip link teammate"] },
  { id: "swarm", title: "Agent teams", description: "How several agents share one task: their number, models and where they change files", terms: ["swarm multi agent coordinator worker workspace parallel consecutive sticky"] },
  { id: "prompts", title: "Prompts", description: "Instructions added to the agent for each action, yours and your organization's", terms: ["prompts instructions review pull request checks conflicts branch names shared organization"] },
  { id: "orchestrator", title: "Runs", description: "How a run asks, how many agents it may use, its budget and their permission mode", terms: ["orchestrator orchestration run plan pieces lead workers approve bypass deny rules", "queue concurrent budget points dollars window stall"] },
  { id: "environment", title: "Secrets and variables", description: "Keys and settings your agents and terminals can use", terms: ["env dotenv secrets keychain 1password proxy hosts overrides import"] },
  { id: "securitySandbox", title: "Limits and safety", description: "What agents can reach: files, internet and git push", terms: ["permissions computer use full disk access read-only commands approval cloud control security sandbox seatbelt bwrap seccomp profile preset workspace strict unrestricted writable paths denied paths network allowlist domains git push guard mcp allowlist enforcement"] },
  { id: "mcp", title: "MCP servers", description: "Outside tools your agents can use", terms: ["model context protocol gateway executor executor.sh servers tools oauth bearer token headers import claude codex acp shared"] },
  { id: "localVms", title: "Local VMs", description: "Set up a local Cua VM and run selected tasks in it", terms: ["vm virtual machine cua lume sandbox guest macos linux environments"] },
  { id: "transcription", title: "Voice", description: "Dictation, microphone and speech models", terms: ["voice recording audio mute noise personalization language download"] },
  { id: "projects", title: "Project templates", description: "Starting points for new projects: built in or added from a folder", terms: ["template templates quick start create a project new project starter folder vite react agent"] },
  { id: "repositories", title: "Projects", description: "Project paths, preview URLs, files to copy, scripts, actions and workspace cleanup", terms: ["repositories repository project git root worktrees ignored glob patterns env worktreeinclude setup archive hooks terminal"] },
  { id: "organizations", title: "Organizations", description: "Members, cloud VMs and organization settings", terms: ["cloud workspaces team invite billing compute environment agent logins routes github setup"] },
  { id: "storage", title: "Storage", description: "Clean up merged worktrees and leftover files", terms: ["disk space remove delete cleanup"] },
  { id: "git", title: "Git defaults", description: "Branches, pull requests and removing workspaces", terms: ["git branch worktree remove delete keep ask"] },
  { id: "experimental", title: "Experimental", description: "Try Native Codex, session cost, local VM tasks, OpenCode and Bots", terms: ["app server stdio", "session cost", "tokens", "local vm tasks computer", "opencode providers models", "bots roles employees"] },
  { id: "advanced", title: "Terminal and folders", description: "New tabs, terminal history and where workspaces are kept", terms: ["advanced scrollback presets worktree folder option meta sync cloud"] },
  { id: "about", title: "Updates and about", description: "Version, updates and changelog", terms: ["release channel beta"] },
] as const;

export type SettingsTab = (typeof SETTINGS_SECTIONS)[number]["id"];

/** A section behind a switch in Settings → Experimental is found only while the switch is on. Shared with the row search. */
export function settingsSectionOffered(tab: SettingsTab): boolean {
  if (tab === "orchestrator") return getExperimentalSettings()?.orchestratorRuns === true;
  if (tab === "localVms") return getExperimentalSettings()?.localVmTasks === true;
  // PRO-154: Prompts is offered where team.shared-setups.v1 is on for the active organization;
  // Default models is always offered (PRO-219) and shows org sharing when shared setups are active.
  if (tab === "prompts") return sharedSetupsOrg(getAccount().status) !== null;
  // Settings → MCP servers is always offered for the opt-in Executor MCP Gateway;
  // org-shared MCP servers remain gated inside McpSettings via mcpSettingsOffered.
  return true;
}

/**
 * Whether a row is shown, and so findable: its section is offered and, when the
 * row names an Experimental switch (`requires`), that switch is on. Off until
 * the switches are read, as everywhere else. A Mac-only row is on a Mac only.
 */
export function settingOffered(row: Pick<SettingRegistration, "section" | "requires" | "macOnly">, mac = isMac): boolean {
  return settingsSectionOffered(row.section) && (!row.requires || (row.requires === "intro" ? getPrefs().introSlides : getExperimentalSettings()?.[row.requires] === true)) && (!row.macOnly || mac);
}
