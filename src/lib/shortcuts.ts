import { PLATFORM_PROFILES, isMac, profile, type PlatformProfile } from "@/lib/platform";
import { getPrefs, setPrefs, setPrefsWithResult, usePrefs } from "@/lib/prefs";
import { organizationSwitchingEnabled, useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { getExperimentalSettings } from "@/lib/experimentalSettings";

/**
 * Every keyboard shortcut the app has: one registry of actions, each with its
 * default keys, and the reader's own keys over them (Settings → Shortcuts).
 *
 * A binding is a string, in one of three kinds:
 *   - a chord, `mod+k`: modifiers and one key, pressed together;
 *   - a key in a context, `escape`, `up`, `shift+enter`: no command modifier,
 *     so it only means something where the action lives (the composer, a
 *     running turn);
 *   - a held modifier, `hold:AltRight`: one side-specific modifier key held on
 *     its own, which acts while it is down and stops when it is released.
 *
 * "mod" is ⌘ on macOS and Ctrl elsewhere. The reader's keys are stored per
 * machine in the preferences (`shortcuts`: action id → bindings; an empty list
 * is an action with no keys). An id this build does not know is left alone.
 */

export { isMac };

export type ShortcutGroup = "App" | "Navigation" | "Organizations" | "Session" | "Panel" | "Files" | "Review" | "Issues" | "Composer";

export type NativeMenuSection = "app" | "file" | "view" | "go" | "help";

interface ActionDef {
  id: string;
  label: string;
  group: ShortcutGroup;
  /** Native menus are a projection of this registry, using the same action IDs. */
  menu?: { section: NativeMenuSection; order: number; label: string; separator?: boolean; target?: "focused" };
  /** Default bindings. */
  keys: readonly string[];
  /** Default bindings on macOS, when they differ. */
  macKeys?: readonly string[];
  /**
   * `context`: handled where the action lives, so a key without a command
   * modifier is allowed. Otherwise the action works anywhere in the window and
   * needs a modifier, or it would be typed into the field that has the focus.
   */
  scope?: "context";
  /** May be bound to a held modifier key. */
  hold?: boolean;
  /** A character typed in the composer, not a key that can be moved. */
  fixed?: boolean;
  /** The Experimental switch the action is behind: while it is off, Settings and ⌘K do not list it. */
  requires?: "bots" | "intro";
}

export const ORGANIZATION_SHORTCUTS = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((position) => ({
  id: `organization.switch${position}` as const,
  label: `Switch to organization choice ${position}`,
  group: "Organizations" as const,
  // Ctrl is already Mod outside macOS. Keep Overview and session tab defaults.
  macKeys: [`ctrl+${position}`],
  keys: [`mod+alt+shift+${position}`],
}));

const STANDARD_ACTIONS = [
  // No default keys: ⇧⌘C belongs to git.createPr, ⌥⌘C to session.copyConciseTranscript,
  // and ⌥⇧⌘C to files.copyContents (same policy as session.copyLink).
  { id: "workspace.copyLink", label: "Copy workspace link", group: "Session", keys: [] },
  { id: "app.about", label: "About TerminalX", group: "App", keys: [], menu: { section: "app", order: 0, label: "About TerminalX" } },
  { id: "app.checkUpdates", label: "Check for updates", group: "App", keys: [], menu: { section: "app", order: 2, label: "Check for Updates…" } },
  { id: "app.newWindow", label: "New window", group: "App", keys: [], menu: { section: "file", order: 1, label: "New Window" } },
  { id: "app.addProject", label: "Add project", group: "App", keys: ["mod+o"], menu: { section: "file", order: 2, label: "Add Project…" } },
  { id: "app.openRecent", label: "Open recent", group: "App", keys: [], menu: { section: "file", order: 3, label: "Open Recent" } },
  { id: "app.closeWindow", label: "Close window", group: "App", keys: ["mod+shift+w"], menu: { section: "file", order: 5, label: "Close Window", target: "focused" } },
  { id: "app.zoomIn", label: "Zoom in", group: "App", keys: ["mod+=", "mod+shift+="], menu: { section: "view", order: 4, label: "Zoom In", separator: true, target: "focused" } },
  { id: "app.zoomOut", label: "Zoom out", group: "App", keys: ["mod+-"], menu: { section: "view", order: 5, label: "Zoom Out", target: "focused" } },
  { id: "app.zoomReset", label: "Actual size", group: "App", keys: ["mod+0"], menu: { section: "view", order: 6, label: "Actual Size", target: "focused" } },
  { id: "app.fullscreen", label: "Toggle full screen", group: "App", keys: ["f11"], macKeys: ["mod+ctrl+f"], menu: { section: "view", order: 7, label: "Toggle Full Screen", separator: true, target: "focused" } },
  { id: "app.zenMode", label: "Toggle zen mode", group: "App", keys: ["mod+."], menu: { section: "view", order: 1.5, label: "Zen Mode" } },
  { id: "nav.back", label: "Back", group: "Navigation", keys: ["mod+["], menu: { section: "go", order: -2, label: "Back" } },
  { id: "nav.forward", label: "Forward", group: "Navigation", keys: ["mod+]"], menu: { section: "go", order: -1, label: "Forward" } },
  { id: "app.nextSession", label: "Next session", group: "Navigation", keys: ["mod+alt+down"], menu: { section: "go", order: 3, label: "Next Session", separator: true } },
  { id: "app.nextAttention", label: "Go to next session needing attention", group: "Navigation", keys: ["mod+alt+l"], menu: { section: "go", order: 5, label: "Next Session Needing Attention" } },
  { id: "app.previousSession", label: "Previous session", group: "Navigation", keys: ["mod+alt+up"], menu: { section: "go", order: 4, label: "Previous Session" } },
  { id: "nav.session1", label: "Switch to session 1", group: "Navigation", keys: [] },
  { id: "nav.session2", label: "Switch to session 2", group: "Navigation", keys: [] },
  { id: "nav.session3", label: "Switch to session 3", group: "Navigation", keys: [] },
  { id: "nav.session4", label: "Switch to session 4", group: "Navigation", keys: [] },
  { id: "nav.session5", label: "Switch to session 5", group: "Navigation", keys: [] },
  { id: "nav.session6", label: "Switch to session 6", group: "Navigation", keys: [] },
  { id: "nav.session7", label: "Switch to session 7", group: "Navigation", keys: [] },
  { id: "nav.session8", label: "Switch to session 8", group: "Navigation", keys: [] },
  { id: "nav.session9", label: "Switch to session 9", group: "Navigation", keys: [] },
  { id: "nav.menuItem1", label: "Select menu item 1", group: "Navigation", keys: ["1"], scope: "context" },
  { id: "nav.menuItem2", label: "Select menu item 2", group: "Navigation", keys: ["2"], scope: "context" },
  { id: "nav.menuItem3", label: "Select menu item 3", group: "Navigation", keys: ["3"], scope: "context" },
  { id: "nav.menuItem4", label: "Select menu item 4", group: "Navigation", keys: ["4"], scope: "context" },
  { id: "nav.menuItem5", label: "Select menu item 5", group: "Navigation", keys: ["5"], scope: "context" },
  { id: "nav.menuItem6", label: "Select menu item 6", group: "Navigation", keys: ["6"], scope: "context" },
  { id: "nav.menuItem7", label: "Select menu item 7", group: "Navigation", keys: ["7"], scope: "context" },
  { id: "nav.menuItem8", label: "Select menu item 8", group: "Navigation", keys: ["8"], scope: "context" },
  { id: "nav.menuItem9", label: "Select menu item 9", group: "Navigation", keys: ["9"], scope: "context" },
  // ⌘↵ already belongs to composer.sendAlternate; ConfirmDialog accepts ⌘↵ while open and also runs any custom binding set here.
  { id: "nav.confirmDialog", label: "Confirm dialog", group: "Navigation", keys: [], scope: "context" },
  { id: "app.docs", label: "Documentation", group: "App", keys: [], menu: { section: "help", order: 0, label: "Documentation" } },
  { id: "app.shortcuts", label: "Keyboard shortcuts", group: "App", keys: [], menu: { section: "help", order: 1, label: "Keyboard Shortcuts" } },
  { id: "app.shortcutCheatSheet", label: "Shortcut cheat sheet", group: "App", keys: ["mod+alt+/"] },
  // PRO-241 (17.14): the first-run intro again, while its switch is on (Settings → Experimental → Intro).
  { id: "app.showIntro", label: "Show intro", group: "App", keys: [], menu: { section: "help", order: 1.5, label: "Show Intro" }, requires: "intro" },
  { id: "app.reportIssue", label: "Send feedback", group: "App", keys: ["mod+alt+f"], menu: { section: "help", order: 2, label: "Send Feedback…" } },
  { id: "app.supportReport", label: "Send a support report", group: "App", keys: [], menu: { section: "help", order: 3, label: "Send a Support Report…" } },

  { id: "app.commandPalette", label: "Command palette", group: "App", keys: ["mod+k"] },
  // Keep Mod+G / Mod+Shift+G for next/previous search matches in editors and chats.
  { id: "app.home", label: "Home", group: "App", keys: ["mod+alt+0"] },
  { id: "app.newSession", label: "New session", group: "App", keys: ["mod+n"], menu: { section: "file", order: 0, label: "New Session", target: "focused" } },
  { id: "app.startFrom", label: "Start session from…", group: "App", keys: ["mod+shift+n"], menu: { section: "file", order: 1.5, label: "Start From…" } },
  { id: "app.issues", label: "Issues", group: "App", keys: ["mod+i"], menu: { section: "go", order: 1, label: "Issues" } },
  { id: "app.agentDashboard", label: "Overview", group: "App", keys: ["mod+shift+0"], menu: { section: "go", order: 0, label: "Overview" } },
  { id: "app.stats", label: "Stats & usage", group: "App", keys: ["mod+shift+u"] },
  { id: "app.automations", label: "Automations", group: "App", keys: ["mod+shift+r"], menu: { section: "go", order: 2, label: "Automations" } },
  // The Bots page (PRO-467); does nothing while Settings → Experimental → Bots is off.
  { id: "app.bots", label: "Bots", group: "App", keys: ["mod+shift+j"], requires: "bots" },
  // PRO-474: the designs' ⇧⌘P is the markdown preview's (`files.togglePreview`), so Pause all takes ⌥⇧⌘P.
  { id: "app.pauseAllBots", label: "Pause all bots", group: "App", keys: ["mod+alt+shift+p"], requires: "bots" },
  // The open session's Run view, while it leads a run (Settings → Experimental → Orchestration runs). The drafts
  // (18.01) drew ⇧⌘R, but that is Automations; ⇧⌘O (Ctrl+Shift+O), O for orchestrator, is bound to nothing else.
  { id: "app.runView", label: "Run view", group: "App", keys: ["mod+shift+o"], menu: { section: "go", order: 2.5, label: "Run View" } },
  { id: "app.skills", label: "Skills", group: "App", keys: ["mod+shift+k"] },
  { id: "app.settings", label: "Settings", group: "App", keys: ["mod+,"], menu: { section: "app", order: 1, label: "Settings…" } },
  { id: "app.toggleSidebar", label: "Toggle sidebar", group: "App", keys: ["mod+b"], menu: { section: "view", order: 0, label: "Toggle Sidebar" } },
  // #1131 owner decision (https://github.com/terminalx-ai/terminalx/issues/1131): match the design. Light/dark is
  // ⌥⌘T on macOS (⇧⌘T is Switch chat / terminal view, so Reopen closed tab moves to ⌥⇧⌘T); elsewhere it keeps
  // Ctrl+Alt+Shift+L, since Ctrl+Alt+T opens a terminal on GNOME/Ubuntu. A saved binding still wins over either default.
  { id: "app.toggleMode", label: "Switch light and dark", group: "App", keys: ["mod+alt+shift+l"], macKeys: ["mod+alt+t"] },
  { id: "app.togglePanel", label: "Toggle right panel", group: "App", keys: ["mod+e"], menu: { section: "view", order: 1, label: "Toggle Right Panel" } },
  // No keys inside the window by default: the floating window has a system-wide shortcut of its own (Settings → Shortcuts).
  { id: "app.quickChat", label: "Open the floating chat window", group: "App", keys: [] },
  { id: "session.archive", label: "Archive session", group: "Session", keys: [] },
  // The title bar's '…' menu (PRO-397). No keys by default: the design's ⌘I is Issues' and ⇧⌘C is Create pull request's.
  { id: "session.linkIssue", label: "Link an issue to the session", group: "Session", keys: [] },
  { id: "session.copyLink", label: "Copy a link to the session", group: "Session", keys: [] },
  { id: "session.newTab", label: "New tab", group: "Session", keys: ["mod+t"] },
  // PRO-381: the new-tab menu's Browser. ⌘B is the sidebar; with Shift it is free.
  { id: "session.newBrowserTab", label: "New browser tab", group: "Session", keys: ["mod+shift+b"] },
  // PRO-236, PRO-381: fork the on-screen tab into a new tab in the same workspace.
  { id: "session.forkTab", label: "Fork to new tab", group: "Session", keys: ["mod+alt+enter"] },
  // PRO-363: the Run menu's first visible action, or the menu itself as a picker when there are several. ⌘R is free in the
  // terminal and the editor on macOS; elsewhere Ctrl+R is the shell's history search, so the default adds Alt.
  { id: "session.runAction", label: "Run the project's action", group: "Session", keys: ["mod+alt+r"], macKeys: ["mod+r"] },
  { id: "git.commitPush", label: "Commit and push", group: "Session", keys: ["mod+shift+y"] },
  { id: "git.pull", label: "Pull latest", group: "Session", keys: ["mod+shift+l"] },
  // Main's "Fix failing CI checks" owns mod+shift+x: defaults are claimed first-listed-first,
  // so a second default here would leave one of the two without keys.
  { id: "git.fixChecks", label: "Fix checks", group: "Session", keys: [] },
  { id: "git.merge", label: "Merge pull request", group: "Session", keys: ["mod+shift+m"] },
  { id: "git.createPr", label: "Create pull request", group: "Session", keys: ["mod+shift+c"] },
  // PRO-242 (design 05.03 / 09.16): jump straight to the Uncommitted changes scope in Changes.
  { id: "git.uncommittedChanges", label: "Show uncommitted changes", group: "Session", keys: ["mod+alt+u"] },
  { id: "session.fixErrors", label: "Fix failing CI checks", group: "Session", keys: ["mod+shift+x"] },
  { id: "session.closeTab", label: "Close tab or file", group: "Session", keys: ["mod+w"], menu: { section: "file", order: 4, label: "Close Tab", target: "focused", separator: true } },
  { id: "session.nextTab", label: "Next tab", group: "Session", keys: ["mod+shift+]", "mod+tab"], macKeys: ["mod+shift+]", "ctrl+tab"] },
  { id: "session.previousTab", label: "Previous tab", group: "Session", keys: ["mod+shift+[", "mod+shift+tab"], macKeys: ["mod+shift+[", "ctrl+shift+tab"] },
  // Unshifted mod+1..9 belong to sidebar session quick-jump (matching the ⌘1..⌘9 row badges).
  // Tab positions use Shift (⇧⌘1..⇧⌘9) uniformly; explicit saved bindings still win over these defaults.
  { id: "session.tab1", label: "Switch to tab 1", group: "Session", keys: ["mod+shift+1"] },
  { id: "session.tab2", label: "Switch to tab 2", group: "Session", keys: ["mod+shift+2"] },
  { id: "session.tab3", label: "Switch to tab 3", group: "Session", keys: ["mod+shift+3"] },
  { id: "session.tab4", label: "Switch to tab 4", group: "Session", keys: ["mod+shift+4"] },
  { id: "session.tab5", label: "Switch to tab 5", group: "Session", keys: ["mod+shift+5"] },
  { id: "session.tab6", label: "Switch to tab 6", group: "Session", keys: ["mod+shift+6"] },
  { id: "session.tab7", label: "Switch to tab 7", group: "Session", keys: ["mod+shift+7"] },
  { id: "session.tab8", label: "Switch to tab 8", group: "Session", keys: ["mod+shift+8"] },
  { id: "session.lastTab", label: "Switch to last tab", group: "Session", keys: ["mod+shift+9"] },
  { id: "session.focusOtherPane", label: "Focus next pane", group: "Session", keys: ["mod+alt+]"] },
  // PRO-232: expand or collapse every folded turn and tool call in the open chat (17.04).
  { id: "session.expandAllToolCalls", label: "Expand all tool calls", group: "Session", keys: ["mod+alt+o"] },
  // The terminal drawer under the chat: physical Ctrl+` everywhere (⌃` on macOS, where ⌘` cycles windows).
  { id: "session.toggleTerminalDrawer", label: "Toggle terminal drawer", group: "Session", keys: ["mod+`"], macKeys: ["ctrl+`"] },
  { id: "chat.previousPrompt", label: "Previous prompt", group: "Session", keys: ["alt+shift+up"], scope: "context" },
  { id: "chat.nextPrompt", label: "Next prompt", group: "Session", keys: ["alt+shift+down"], scope: "context" },
  // PRO-232: copy concise markdown transcript of the active chat tab (03.27).
  { id: "session.copyConciseTranscript", label: "Copy concise transcript", group: "Session", keys: ["mod+alt+c"] },
  // ⌘\ is the design's (PRO-381); Ctrl+\ is the shell's quit key elsewhere, so it is macOS's alone.
  { id: "session.moveTabToOtherPane", label: "Move tab to next pane", group: "Session", keys: ["mod+alt+shift+o"], macKeys: ["mod+\\", "mod+alt+shift+o"] },
  { id: "session.moveTabLeft", label: "Move tab left", group: "Session", keys: ["mod+alt+shift+["] },
  { id: "session.moveTabRight", label: "Move tab right", group: "Session", keys: ["mod+alt+shift+]"] },
  // The browser's own keys for this (mod+shift+t) switch the tab to its terminal view here; Ctrl+Alt+T opens a terminal on most Linux desktops.
  { id: "session.reopenTab", label: "Reopen closed tab", group: "Session", keys: ["mod+alt+shift+t"] },
  { id: "session.latestShell", label: "Activate latest shell tab", group: "Session", keys: ["mod+j"], menu: { section: "view", order: 2, label: "Terminal", target: "focused" } },
  { id: "session.toggleTerminalView", label: "Switch the tab between chat and terminal view", group: "Session", keys: ["mod+shift+t"], menu: { section: "view", order: 3, label: "Switch Chat / Terminal", target: "focused" } },
  // Escape in the chat is Escape in the agent: the turn is interrupted and the agent's process stays (#427).
  { id: "session.interrupt", label: "Interrupt the running turn", group: "Session", keys: ["escape"], scope: "context" },
  // No keys by default: it ends the agent's process, so it is never a key pressed out of habit.
  { id: "session.stop", label: "Stop the session (ends the agent's process)", group: "Session", keys: [] },
  { id: "panel.changes", label: "Changes", group: "Panel", keys: ["mod+alt+1"] },
  { id: "panel.repository", label: "Branch", group: "Panel", keys: ["mod+alt+2"] },
  { id: "panel.pullRequests", label: "Pull request", group: "Panel", keys: ["mod+alt+3"] },
  { id: "panel.files", label: "Files", group: "Panel", keys: ["mod+alt+4"] },
  { id: "files.quickOpen", label: "Open file by name", group: "Files", keys: ["mod+p"] },
  { id: "files.search", label: "Search in project", group: "Files", keys: ["mod+shift+f"] },
  { id: "files.replace", label: "Replace in project", group: "Files", keys: ["mod+shift+h"] },
  { id: "files.find", label: "Find in the focused chat, file or terminal", group: "Files", keys: ["mod+f"] },
  { id: "files.save", label: "Save the open file", group: "Files", keys: ["mod+s"] },
  { id: "files.copyContents", label: "Copy the open file's contents", group: "Files", keys: ["mod+alt+shift+c"] },
  { id: "files.togglePreview", label: "Preview or source for a markdown file", group: "Files", keys: ["mod+shift+p"] },
  { id: "files.closeAll", label: "Close all open files", group: "Files", keys: ["mod+alt+w"] },
  // PRO-242 (designs 05.04, 09.15, 09.16): on-demand review and diff navigation.
  // ⇧⌘R is Automations; on macOS ⌥⌘R is free (session.runAction uses ⌘R), elsewhere Ctrl+Alt+Shift+R avoids Ctrl+Alt+R.
  { id: "review.startReview", label: "Start review", group: "Review", keys: ["mod+alt+shift+r"], macKeys: ["mod+alt+r"] },
  // Plain ↑/↓ belong to composer history globally; diffs accept both bare ↑/↓ when focused and these non-colliding chords.
  { id: "review.previousFile", label: "Previous changed file", group: "Review", keys: ["alt+up"], scope: "context" },
  { id: "review.nextFile", label: "Next changed file", group: "Review", keys: ["alt+down"], scope: "context" },
  { id: "review.previousComment", label: "Previous comment", group: "Review", keys: ["mod+alt+k"], scope: "context" },
  { id: "review.nextComment", label: "Next comment", group: "Review", keys: ["mod+alt+j"], scope: "context" },
  // ⌃V on macOS (09.15); off macOS Ctrl+V is paste, so Ctrl+Alt+V avoids editing collisions.
  { id: "review.toggleViewed", label: "Mark file as viewed", group: "Review", keys: ["mod+alt+v"], macKeys: ["ctrl+v"], scope: "context" },
  // Handled by the Issues view, while the focus is in it and not in a text field.
  { id: "issues.status", label: "Change the open issue's status", group: "Issues", keys: ["s", "mod+shift+s"], scope: "context" },
  { id: "issues.assignee", label: "Change the open issue's assignees", group: "Issues", keys: ["a"], scope: "context" },
  { id: "issues.labels", label: "Change the open issue's labels", group: "Issues", keys: ["l"], scope: "context" },
  { id: "issues.comment", label: "Write a comment on the open issue", group: "Issues", keys: ["c"], scope: "context" },
  // Right Option is AltGr on many Windows and Linux layouts, so holding it to dictate is a macOS default only.
  { id: "composer.dictate", label: "Start or stop dictation", group: "Composer", keys: ["mod+shift+d"], macKeys: ["hold:AltRight", "mod+shift+d"], hold: true },
  { id: "composer.aiEditor", label: "Open the AI Editor", group: "Composer", keys: ["mod+alt+e"], scope: "context" },
  // Avoid mod+alt+q: macOS reserves ⌥⌘Q for Quit and Keep Windows, and shortcutSearch tests treat mod+alt+q as unbound.
  { id: "composer.sideQuestion", label: "Toggle side question", group: "Composer", keys: ["mod+alt+s"], scope: "context" },
  { id: "composer.togglePlanMode", label: "Toggle plan mode", group: "Composer", keys: ["shift+tab"], scope: "context" },
  { id: "composer.toggleFastMode", label: "Toggle Fast mode", group: "Composer", keys: ["mod+shift+e"], scope: "context" },
  { id: "composer.favouriteModel1", label: "Use favourite model 1", group: "Composer", keys: ["alt+1"], macKeys: ["mod+ctrl+1"] },
  { id: "composer.favouriteModel2", label: "Use favourite model 2", group: "Composer", keys: ["alt+2"], macKeys: ["mod+ctrl+2"] },
  { id: "composer.favouriteModel3", label: "Use favourite model 3", group: "Composer", keys: ["alt+3"], macKeys: ["mod+ctrl+3"] },
  { id: "composer.favouriteModel4", label: "Use favourite model 4", group: "Composer", keys: ["alt+4"], macKeys: ["mod+ctrl+4"] },
  { id: "composer.favouriteModel5", label: "Use favourite model 5", group: "Composer", keys: ["alt+5"], macKeys: ["mod+ctrl+5"] },
  // Ctrl+Alt is AltGr on many Windows and Linux layouts, and ⌘⌥H hides the other apps on macOS, so neither carries Alt.
  { id: "composer.historySearch", label: "Search this chat's messages", group: "Composer", keys: ["mod+shift+g"], scope: "context" },
  { id: "composer.snippets", label: "Open prompt snippets", group: "Composer", keys: ["mod+;"], scope: "context" },
  { id: "composer.pastePaths", label: "Paste copied files as paths", group: "Composer", keys: ["mod+shift+v"], scope: "context" },
  { id: "composer.openModelPicker", label: "Open model picker", group: "Composer", keys: ["mod+/"], scope: "context" },
  { id: "composer.cycleEffort", label: "Cycle effort", group: "Composer", keys: ["mod+shift+/"], scope: "context" },
  { id: "composer.send", label: "Send", group: "Composer", keys: ["enter"], scope: "context" },
  { id: "composer.sendAlternate", label: "Send the other way (hold or interrupt)", group: "Composer", keys: ["mod+enter"], scope: "context" },
  { id: "composer.newLine", label: "New line", group: "Composer", keys: ["shift+enter"], scope: "context" },
  { id: "composer.historyPrevious", label: "Recall the previous message", group: "Composer", keys: ["up"], scope: "context" },
  { id: "composer.historyNext", label: "Recall the next message, then the draft", group: "Composer", keys: ["down"], scope: "context" },
  { id: "composer.mention", label: "Mention a file", group: "Composer", keys: ["@"], scope: "context", fixed: true },
  { id: "composer.slashCommand", label: "Slash command", group: "Composer", keys: ["/"], scope: "context", fixed: true },
] as const satisfies readonly ActionDef[];

const ACTIONS = [...STANDARD_ACTIONS, ...ORGANIZATION_SHORTCUTS];

export type StandardShortcutId = (typeof STANDARD_ACTIONS)[number]["id"];
export type ShortcutId = (typeof ACTIONS)[number]["id"];
export interface ShortcutAction extends ActionDef {
  id: ShortcutId;
}

// Static Settings search indexes these actions before native capabilities load.
export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = STANDARD_ACTIONS;
const ALL_SHORTCUT_ACTIONS: readonly ShortcutAction[] = ACTIONS;
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ["App", "Navigation", "Organizations", "Session", "Panel", "Files", "Review", "Issues", "Composer"];
const BY_ID = new Map<string, ShortcutAction>(ALL_SHORTCUT_ACTIONS.map((action) => [action.id, action]));

export function shortcutAction(id: ShortcutId): ShortcutAction {
  return BY_ID.get(id)!;
}

export function isShortcutId(id: string): id is ShortcutId {
  return BY_ID.has(id);
}

export function defaultBindings(id: ShortcutId, mac = isMac): string[] {
  const action = shortcutAction(id);
  return [...((mac && action.macKeys) || action.keys)];
}

// ---------------------------------------------------------------- bindings

const MODIFIERS = ["mod", "ctrl", "meta", "alt", "shift"] as const;
type Modifier = (typeof MODIFIERS)[number];
const HOLD = "hold:";
const CODE = "code:";
/** The modifier keys that can be held on their own, by `KeyboardEvent.code`. */
export const HOLD_CODES = ["AltRight", "AltLeft", "ControlRight", "ControlLeft", "ShiftRight", "ShiftLeft", "MetaRight", "MetaLeft"] as const;
const MODIFIER_KEYS = new Set(["meta", "control", "alt", "shift", "altgraph", "capslock", "fn", "os", "hyper", "super"]);
/** Punctuation by physical key, for when Shift or Option changes the glyph the key reports. */
const CODE_KEYS: Record<string, string> = {
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

function normalizeKey(key: string): string {
  const k = key.toLowerCase();
  if (k === " ") return "space";
  if (k === "+") return "plus";
  if (k === "arrowup") return "up";
  if (k === "arrowdown") return "down";
  if (k === "arrowleft") return "left";
  if (k === "arrowright") return "right";
  if (k === "esc") return "escape";
  return k;
}

/** Normalized key name represented by a physical `KeyboardEvent.code` (e.g. `KeyZ` -> `"z"`, `BracketLeft` -> `"["`). */
export function physicalKeyName(code: string): string {
  if (CODE_KEYS[code]) return CODE_KEYS[code];
  if (/^Key[A-Za-z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return normalizeKey(code);
}

/** The code of a held-modifier binding, or null for a chord or a key. */
export function holdCode(binding: string): string | null {
  return binding.startsWith(HOLD) ? binding.slice(HOLD.length) : null;
}

export function holdBinding(code: string): string {
  return HOLD + code;
}

/** The physical `KeyboardEvent.code` of a layout-independent `code:` binding (e.g. `KeyZ` from `mod+code:KeyZ`), or null. */
export function physicalCode(binding: string): string | null {
  if (holdCode(binding) != null) return null;
  for (const part of binding.split("+")) {
    const trimmed = part.trim();
    if (trimmed.toLowerCase().startsWith(CODE)) {
      const code = trimmed.slice(CODE.length).trim();
      return code || null;
    }
  }
  return null;
}

function parse(chord: string): { mods: Modifier[]; key: string; code: string | null } {
  const rawParts = chord.split("+").map((part) => part.trim()).filter(Boolean);
  const lowerParts = rawParts.map((part) => part.toLowerCase());
  const mods = MODIFIERS.filter((mod) => lowerParts.includes(mod));
  const nonMods = rawParts.filter((part) => !(MODIFIERS as readonly string[]).includes(part.toLowerCase()));
  if (nonMods.length === 1 && nonMods[0].toLowerCase().startsWith(CODE)) {
    const code = nonMods[0].slice(CODE.length).trim();
    return { mods, key: code ? physicalKeyName(code) : "", code: code || null };
  }
  const key = nonMods.map(normalizeKey).join("+");
  return { mods, key, code: null };
}

/** One spelling per binding: modifiers in a fixed order, then the key (preserving physical `code:` casing). */
export function normalizeBinding(binding: string): string {
  const hold = holdCode(binding);
  if (hold != null) return HOLD + hold;
  const { mods, key, code } = parse(binding);
  return [...mods, code ? `${CODE}${code}` : key].filter(Boolean).join("+");
}

export function bindingKind(binding: string): "hold" | "code" | "chord" | "key" {
  if (holdCode(binding) != null) return "hold";
  const parsed = parse(binding);
  if (parsed.code != null) return "code";
  return parsed.mods.some((mod) => mod !== "shift") ? "chord" : "key";
}

/** True for a keydown of a modifier key itself, which is not a chord yet. */
export function isModifierKey(e: KeyboardEvent): boolean {
  return MODIFIER_KEYS.has(e.key.toLowerCase());
}

/** The chord a keydown spells: "mod+shift+[", "escape". Empty for a modifier pressed on its own. */
export function chordOf(e: KeyboardEvent, mac = isMac): string {
  const parts: string[] = [];
  if (mac ? e.metaKey : e.ctrlKey) parts.push("mod");
  if (mac ? e.ctrlKey : e.metaKey) parts.push(mac ? "ctrl" : "meta");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  if (isModifierKey(e)) return "";
  let key = normalizeKey(e.key);
  const code = e.code ?? "";
  // Shift and Option change the glyph a key reports ("{" for "[", "∫" for "b", a dead key for Option+E).
  // Then the physical key is what the reader pressed; a letter or digit that came through is kept, so
  // a keyboard layout's own letters still count.
  if ((e.shiftKey || e.altKey) && (key === "dead" || (key.length === 1 && !/^[a-z0-9]$/.test(key)))) {
    if (CODE_KEYS[code]) key = CODE_KEYS[code];
    else if (code.startsWith("Digit")) key = code.slice(5);
    else if (code.startsWith("Key")) key = code.slice(3).toLowerCase();
  }
  parts.push(key);
  return parts.join("+");
}

/**
 * The layout-independent physical chord for a keydown (`mod+code:KeyZ`),
 * or empty when the event has no `code` or is a bare modifier key.
 */
export function physicalChordOf(e: KeyboardEvent, mac = isMac): string {
  if (isModifierKey(e) || !e.code) return "";
  const parts: string[] = [];
  if (mac ? e.metaKey : e.ctrlKey) parts.push("mod");
  if (mac ? e.ctrlKey : e.metaKey) parts.push(mac ? "ctrl" : "meta");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(`${CODE}${e.code}`);
  return parts.join("+");
}

function holdCap(code: string, mac: boolean): string {
  const side = code.endsWith("Right") ? "Right" : "Left";
  const base = code.replace(/(Left|Right)$/, "");
  const name = base === "Alt" ? (mac ? "⌥" : "Alt") : base === "Control" ? (mac ? "⌃" : "Ctrl") : base === "Shift" ? (mac ? "⇧" : "Shift") : mac ? "⌘" : "⊞";
  return `${side} ${name}`;
}

/**
 * How keys are drawn, from the platform profiles: a Mac's glyphs run together
 * (⇧⌘D), other systems name the keys and join them (Ctrl+Shift+D). `mac`
 * forces the Mac's way, as tests and the Mac-only key tables need.
 */
function keyProfile(mac: boolean): PlatformProfile {
  if (mac) return PLATFORM_PROFILES.macos;
  return profile.keyStyle === "words" ? profile : PLATFORM_PROFILES.linux;
}

/** The order macOS writes modifiers in, in its menus and its documentation: ⌃⌥⇧⌘, then the key. */
const MAC_MODIFIER_ORDER = ["ctrl", "alt", "shift", "mod"];

/**
 * Keycaps for a binding: ["⌘", "B"] on mac, ["Ctrl", "B"] elsewhere, ["Right ⌥"] for a held key.
 * A binding is stored with its modifiers in one fixed order (`normalizeBinding`); on a Mac they are
 * drawn in the system's order instead, so ⇧⌘D reads as it does in every other app's menus.
 */
export function keycaps(binding: string, mac = isMac): string[] {
  const code = holdCode(binding);
  if (code != null) return [holdCap(code, mac)];
  const parsed = parse(binding);
  const parts = [...parsed.mods, parsed.key].filter(Boolean);
  const glyphs = keyProfile(mac).keyStyle === "symbols";
  if (glyphs) {
    const rank = (part: string) => MAC_MODIFIER_ORDER.indexOf(part);
    const mods = parts.filter((part) => rank(part) >= 0).sort((a, b) => rank(a) - rank(b));
    parts.splice(0, parts.length, ...mods, ...parts.filter((part) => rank(part) < 0));
  }
  return parts
    .map((p) => {
      switch (p) {
        case "mod":
          return glyphs ? "⌘" : "Ctrl";
        case "shift":
          return glyphs ? "⇧" : "Shift";
        case "alt":
          return glyphs ? "⌥" : "Alt";
        case "ctrl":
          return glyphs ? "⌃" : "Ctrl";
        case "meta":
          return "⊞";
        case "enter":
          return "⏎";
        case "escape":
          return "Esc";
        case "backspace":
          return "⌫";
        case "plus":
          return "+";
        case "up":
          return "↑";
        case "down":
          return "↓";
        case "left":
          return "←";
        case "right":
          return "→";
        default:
          return p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1);
      }
    });
}

/** ARIA uses KeyboardEvent key names, not the glyphs drawn on keycaps. */
export function ariaKeyShortcut(binding: string, mac = isMac): string | undefined {
  if (holdCode(binding)) return undefined;
  const names: Record<string, string> = {
    mod: mac ? "Meta" : "Control", ctrl: "Control", meta: "Meta", alt: "Alt", shift: "Shift",
    up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
    escape: "Escape", enter: "Enter", space: "Space", plus: "Plus",
  };
  const parsed = parse(binding);
  return [...parsed.mods, parsed.key].filter(Boolean).map((key) => names[key] ?? (key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1))).join("+");
}

/** Keycaps as one label: "⇧⌘D" on a Mac, "Ctrl+Shift+D" elsewhere. */
export function joinKeycaps(keys: readonly string[], mac = isMac): string {
  return keys.join(keyProfile(mac).keyJoiner);
}

/** A binding in a sentence: "⇧⌘D", "Ctrl+Shift+D", "Right ⌥". */
export function bindingText(binding: string, mac = isMac): string {
  return joinKeycaps(keycaps(binding, mac), mac);
}

// ---------------------------------------------------------------- what a binding may be

/** Control characters the shell reads on Windows and Linux, where Ctrl is also the app's modifier. */
const TERMINAL_KEYS_ELSEWHERE = new Set(["c", "d", "z", "\\", "a", "l", "r", "u", "q"]);

/**
 * Keys a terminal needs: Ctrl with a letter is a control character to the
 * shell (interrupt, end of input, suspend…). On macOS that is every ⌃-letter,
 * because the app's own shortcuts use ⌘. Elsewhere Ctrl is the app's modifier
 * too, so the list is the ones a shell cannot do without.
 */
export function isTerminalReserved(binding: string, mac = isMac): boolean {
  if (holdCode(binding) != null) return false;
  const { mods, key } = parse(binding);
  if (mods.length !== 1 || mods[0] !== (mac ? "ctrl" : "mod")) return false;
  return mac ? /^[a-z[\]\\]$/.test(key) : TERMINAL_KEYS_ELSEWHERE.has(key);
}

/** Copy, paste, cut, select all, undo, redo and quit stay what they are. */
function isEditingKey(binding: string, mac: boolean): boolean {
  const { mods, key } = parse(binding);
  const chord = [...mods, key].filter(Boolean).join("+");
  return ["mod+c", "mod+v", "mod+x", "mod+a", "mod+z", "mod+shift+z", mac ? "mod+q" : "mod+y"].includes(chord);
}

/** Named keys that do something without a modifier (and do not type a character). */
const NAMED_KEYS = new Set(["enter", "escape", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]);
const isFunctionKey = (key: string) => /^f\d{1,2}$/.test(key);

/**
 * True when the chord is taken even while a text field has the focus: it
 * carries a command modifier, so it cannot be something being typed. Option
 * on macOS types special characters, so it does not count there.
 */
export function firesWhileTyping(chord: string, mac = isMac): boolean {
  const { mods, key } = parse(chord);
  if (mods.includes("mod") || mods.includes("ctrl") || mods.includes("meta")) return true;
  if (mods.includes("alt") && !mac) return true;
  return key === "escape" || isFunctionKey(key);
}

/** Why `binding` cannot be the keys for `id`, as a sentence for the reader; null when it can. */
export function bindingProblem(id: ShortcutId, binding: string, mac = isMac): string | null {
  const action = shortcutAction(id);
  if (action.fixed) return "This one is a character typed in the composer; it cannot be changed.";
  const code = holdCode(binding);
  if (code != null) {
    if (!(HOLD_CODES as readonly string[]).includes(code)) return "That key cannot be held as a shortcut.";
    return action.hold ? null : "A modifier key on its own only works for dictation. Press it together with another key.";
  }
  const text = bindingText(binding, mac);
  const { mods, key } = parse(binding);
  if (!key || key.includes("+")) return "Press one key, with or without modifiers.";
  if (isTerminalReserved(binding, mac)) return `${text} is a key the terminal needs (Ctrl with a letter goes to the shell), so it cannot be an app shortcut.`;
  if (isEditingKey(binding, mac)) return `${text} is used for editing text (copy, paste, select all, undo) or quitting, so it cannot be an app shortcut.`;
  // Escape is the agent's own key, in its terminal and (as the interrupt) in the chat: it never ends the process.
  if (id === "session.stop" && key === "escape" && !mods.length) return `${text} goes to the agent, which interrupts its turn. Stopping the session needs ${mac ? "⌘ or ⌃" : "Ctrl or Alt"} (or a function key).`;
  const command = mods.includes("mod") || mods.includes("ctrl") || mods.includes("meta");
  const plain = !command && !mods.includes("alt");
  if (key === "tab" && plain) return "Tab moves the focus, so it cannot be a shortcut on its own.";
  const named = NAMED_KEYS.has(key) || isFunctionKey(key);
  if (!named && plain) return `${text} types a character, so it cannot be a shortcut on its own. Add ${mac ? "⌘ or ⌃" : "Ctrl or Alt"}.`;
  if (!named && !command && mac) return `${text} types a special character on macOS. Add ⌘ or ⌃.`;
  if (action.scope !== "context" && !firesWhileTyping(binding, mac)) return `This shortcut works everywhere in the app, so it needs ${mac ? "⌘ or ⌃" : "Ctrl or Alt"} (or a function key).`;
  return null;
}

// ---------------------------------------------------------------- the reader's keys

export type Keymap = Record<ShortcutId, string[]>;
export type ShortcutOverrides = Partial<Record<ShortcutId, string[]>>;

/** The overrides worth trusting in what was stored: known actions, lists of strings. */
export function readOverrides(raw: unknown): ShortcutOverrides {
  const out: ShortcutOverrides = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!isShortcutId(id) || shortcutAction(id).fixed || !Array.isArray(value)) continue;
    const bindings = value.filter((binding): binding is string => typeof binding === "string" && !!binding.trim()).map(normalizeBinding);
    out[id] = [...new Set(bindings)];
  }
  return out;
}

/**
 * The keys in force: the reader's where they set them, the defaults elsewhere.
 * No binding ever belongs to two actions. The reader's choice wins over a
 * default (a later version can add a default that someone already uses for
 * something else), and between two stored overrides the first action keeps it.
 */
export function resolveKeymap(raw: unknown, mac = isMac, switchingEnabled = organizationSwitchingEnabled()): Keymap {
  const overrides = readOverrides(raw);
  const keymap = {} as Keymap;
  const taken = new Set<string>();
  const claim = (bindings: string[]) =>
    bindings.filter((binding) => {
      if (taken.has(binding)) return false;
      taken.add(binding);
      return true;
    });
  for (const action of ORGANIZATION_SHORTCUTS) if (!switchingEnabled) keymap[action.id] = [];
  for (const action of ALL_SHORTCUT_ACTIONS) if (action.fixed) keymap[action.id] = claim(defaultBindings(action.id, mac));
  for (const action of ALL_SHORTCUT_ACTIONS) if (!keymap[action.id] && overrides[action.id]) keymap[action.id] = claim(overrides[action.id]!);
  // Gated actions take default keys after ordinary actions.
  for (const action of ALL_SHORTCUT_ACTIONS) if (!keymap[action.id] && !gated(action)) keymap[action.id] = claim(defaultBindings(action.id, mac).map(normalizeBinding));
  for (const action of ALL_SHORTCUT_ACTIONS) if (!keymap[action.id]) keymap[action.id] = claim(defaultBindings(action.id, mac).map(normalizeBinding));
  return keymap;
}

function gated(action: ShortcutAction): boolean {
  return !!action.requires || action.group === "Organizations";
}

/** Whether a gated action is available to edit on this client. */
export function shortcutOffered(action: ShortcutAction): boolean {
  if (action.group === "Organizations") return organizationSwitchingEnabled();
  return actionAvailable(action, getExperimentalSettings());
}

/**
 * Whether an action's switch is on: an Experimental switch the runtime keeps, or the intro's (PRO-241), a preference
 * of this app's own. Settings, ⌘K and the Help menu list an action only while it is.
 */
export function actionAvailable(action: Pick<ShortcutAction, "requires">, switches: { bots?: boolean } | null | undefined): boolean {
  if (!action.requires) return true;
  if (action.requires === "intro") return getPrefs().introSlides;
  return switches?.[action.requires] === true;
}

let cached: { raw: unknown; switchingEnabled: boolean; keymap: Keymap } | null = null;

function cachedKeymap(raw: unknown, switchingEnabled: boolean): Keymap {
  if (!cached || cached.raw !== raw || cached.switchingEnabled !== switchingEnabled) {
    cached = { raw, switchingEnabled, keymap: resolveKeymap(raw, isMac, switchingEnabled) };
  }
  return cached.keymap;
}

/** The keys in force now. Read on every keydown, so it is kept until the preference changes. */
export function currentKeymap(): Keymap {
  return cachedKeymap(getPrefs().shortcuts, organizationSwitchingEnabled());
}

/** The keymap, re-read when the preference changes (in this window or another). */
export function useKeymap(): Keymap {
  return cachedKeymap(usePrefs().shortcuts, useOrganizationSwitchingEnabled());
}

export function bindingsOf(id: ShortcutId): string[] {
  return currentKeymap()[id];
}

/** The other action that has `binding`, if any. */
export function conflictOf(binding: string, id: ShortcutId, keymap: Keymap = currentKeymap()): ShortcutAction | null {
  const wanted = normalizeBinding(binding);
  return ALL_SHORTCUT_ACTIONS.find((action) => action.id !== id && shortcutOffered(action) && keymap[action.id].includes(wanted)) ?? null;
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((binding, i) => binding === b[i]);

/** True when the action's keys are not its defaults. */
export function isCustomized(id: ShortcutId, keymap: Keymap = currentKeymap(), mac = isMac): boolean {
  return !sameList(keymap[id], defaultBindings(id, mac).map(normalizeBinding));
}

export type SaveResult = { ok: true } | { ok: false; problem: string } | { ok: false; conflict: ShortcutAction; binding: string };
export type AsyncSaveResult = SaveResult | { ok: false; saveError: string };

function stored(): Record<string, unknown> {
  const raw = getPrefs().shortcuts as unknown;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

function prepareWrite(
  id: ShortcutId,
  bindings: string[],
  replace: boolean,
  mac: boolean,
): { ok: true; next: Record<string, string[]> } | { ok: false; conflict: ShortcutAction; binding: string } {
  const keymap = resolveKeymap(getPrefs().shortcuts, mac);
  const next = stored();
  for (const binding of bindings) {
    const owner = conflictOf(binding, id, keymap);
    if (!owner) continue;
    if (!replace) return { ok: false, conflict: owner, binding };
    keymap[owner.id] = keymap[owner.id].filter((other) => other !== binding);
    next[owner.id] = keymap[owner.id];
  }
  // Defaults are not stored, so a later version's defaults reach whoever never changed them.
  if (sameList(bindings, defaultBindings(id, mac).map(normalizeBinding))) delete next[id];
  else next[id] = bindings;
  return { ok: true, next: next as Record<string, string[]> };
}

function write(id: ShortcutId, bindings: string[], replace: boolean, mac: boolean): SaveResult {
  const prepared = prepareWrite(id, bindings, replace, mac);
  if (!prepared.ok) return prepared;
  setPrefs({ shortcuts: prepared.next });
  return { ok: true };
}

async function writeAsync(id: ShortcutId, bindings: string[], replace: boolean, mac: boolean): Promise<AsyncSaveResult> {
  const prepared = prepareWrite(id, bindings, replace, mac);
  if (!prepared.ok) return prepared;
  try {
    await setPrefsWithResult({ shortcuts: prepared.next });
    return { ok: true };
  } catch (error) {
    return { ok: false, saveError: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Give an action these keys (none unbinds it). Refused with the reason when a
 * binding is not allowed, and with the owner when another action has it: pass
 * `replace` to take it from that action.
 */
export function saveShortcut(id: ShortcutId, bindings: string[], opts: { replace?: boolean; mac?: boolean } = {}): SaveResult {
  const mac = opts.mac ?? isMac;
  const wanted = [...new Set(bindings.map(normalizeBinding))];
  for (const binding of wanted) {
    const problem = bindingProblem(id, binding, mac);
    if (problem) return { ok: false, problem };
  }
  return write(id, wanted, !!opts.replace, mac);
}

/** Like `saveShortcut`, awaiting persistence to settings.json and reporting write errors (PRO-302). */
export async function saveShortcutAsync(id: ShortcutId, bindings: string[], opts: { replace?: boolean; mac?: boolean } = {}): Promise<AsyncSaveResult> {
  const mac = opts.mac ?? isMac;
  const wanted = [...new Set(bindings.map(normalizeBinding))];
  for (const binding of wanted) {
    const problem = bindingProblem(id, binding, mac);
    if (problem) return { ok: false, problem };
  }
  return writeAsync(id, wanted, !!opts.replace, mac);
}

/** Put an action back on its default keys; a default another action now uses is a conflict like any other. */
export function resetShortcut(id: ShortcutId, opts: { replace?: boolean; mac?: boolean } = {}): SaveResult {
  const mac = opts.mac ?? isMac;
  return write(id, defaultBindings(id, mac).map(normalizeBinding), !!opts.replace, mac);
}

/** Like `resetShortcut`, awaiting persistence to settings.json (PRO-302). */
export async function resetShortcutAsync(id: ShortcutId, opts: { replace?: boolean; mac?: boolean } = {}): Promise<AsyncSaveResult> {
  const mac = opts.mac ?? isMac;
  return writeAsync(id, defaultBindings(id, mac).map(normalizeBinding), !!opts.replace, mac);
}

export function resetAllShortcuts() {
  setPrefs({ shortcuts: {} });
}

// ---------------------------------------------------------------- matching a key event

let forced: { event: Event; id: ShortcutId } | null = null;

/** True when this keydown is the keys for `id` (a chord, a physical `code:` binding, or a key; a held modifier is the binder's). */
export function matchesShortcut(e: KeyboardEvent, id: ShortcutId): boolean {
  if (forced?.event === e) return forced.id === id;
  const bindings = currentKeymap()[id];
  const chord = chordOf(e);
  if (chord && bindings.includes(chord)) return true;
  const physical = physicalChordOf(e);
  return !!physical && bindings.includes(physical);
}

/**
 * Run an action that is handled where the focus is (the composer's keys), by
 * sending that element a keydown which matches the action whatever its keys
 * are, even none. Used by the command palette.
 */
export function sendShortcut(id: ShortcutId, target: EventTarget): void {
  const event = new KeyboardEvent("keydown", { key: "Unidentified", bubbles: true, cancelable: true });
  forced = { event, id };
  try {
    target.dispatchEvent(event);
  } finally {
    forced = null;
  }
}
