import { createElement, type ComponentType } from "react";
import {
  Activity,
  Bookmark,
  Bot,
  Brain,
  Bug,
  CircleHelp,
  Code,
  Coins,
  Cpu,
  Download,
  Eraser,
  FilePlus,
  FileSearch,
  FoldVertical,
  FolderPlus,
  Gauge,
  GitCompare,
  History,
  KeyRound,
  Keyboard,
  ListTodo,
  LogIn,
  LogOut,
  MessageSquare,
  Package,
  Palette,
  Plug,
  Puzzle,
  RotateCw,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlashSquare,
  Sparkles,
  SquarePen,
  Stethoscope,
  Target,
  TerminalSquare,
  Undo2,
  UserRound,
  Webhook,
  Zap,
} from "@/icons";
import { PluginGlyph } from "@/components/skills/PluginLogo";
import type { SlashCommand } from "@/lib/api";
import type { ActivePluginSlashCommand } from "@/lib/marketplacePlugins";
import type { PromptSnippet } from "@/lib/prefs";
import type { PickerItem } from "./PickerMenu";
import { SwarmBeeIcon } from "./SwarmBeeIcon";
import { AgentMark } from "@/components/AgentMark";

/** A picker row that is a saved snippet, not an agent command: its id follows. */
export const SNIPPET_PREFIX = "snippet:";

/** Swarm Mode slash command surfaced in the composer palette (PRO-616). */
export const SWARM_SLASH_COMMAND = {
  name: "swarm",
  description: "Launch a multi-agent swarm board for a goal",
  argumentHint: "<goal> [--workers N]",
} as const;

/** TerminalX app-level slash commands listed first in the `/` menu (PRO-211, design 03.07). */
export type AppSlashCommandName = "clear" | "restart" | "plan" | "compact" | "fast" | "add-dir";

export interface AppSlashCommandDef {
  name: AppSlashCommandName;
  description: string;
  argumentHint?: string;
  /** Restrict to specific harnesses; omitted means all harnesses. */
  harnesses?: readonly string[];
}

export const APP_SLASH_COMMANDS: readonly AppSlashCommandDef[] = [
  { name: "clear", description: "Start a new chat with the same settings" },
  { name: "restart", description: "Restart the agent and reload config" },
  { name: "plan", description: "Switch this chat to plan mode" },
  { name: "compact", description: "Compact conversation to free context" },
  { name: "fast", description: "Turn on Fast mode · uses extra usage", harnesses: ["claude"] },
  { name: "add-dir", description: "Link a folder or session worktree", argumentHint: "[path]" },
];

const APP_COMMAND_NAMES = new Set<string>(APP_SLASH_COMMANDS.map((c) => c.name));

/**
 * Interactive CLI slash commands that open a TUI screen; sending one from chat
 * switches the tab to terminal view and shows the "Back to chat" bar (PRO-211).
 */
export const TERMINAL_VIEW_SLASH_COMMANDS = new Set([
  "mcp",
  "agents",
  "hooks",
  "memory",
  "permissions",
  "plugins",
]);

const AGENT_GROUP_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

export function agentGroupLabel(harness: string): string {
  return AGENT_GROUP_LABELS[harness] ?? harness;
}

/** Parse a leading single-line slash command such as `/clear` or `/add-dir ~/code`. */
export function parseLeadingSlashCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\n")) return null;
  const rest = trimmed.slice(1);
  if (!rest || /^\s/.test(rest)) return null;
  const space = rest.search(/\s/);
  if (space === -1) return { name: rest.toLowerCase(), args: "" };
  return { name: rest.slice(0, space).toLowerCase(), args: rest.slice(space + 1).trim() };
}

/** Match one of TerminalX's own app commands (`/clear`, `/restart`, `/plan`, `/fast`, `/add-dir`, `/compact`). */
export function parseAppSlashCommand(text: string): { name: AppSlashCommandName; args: string } | null {
  const parsed = parseLeadingSlashCommand(text);
  if (!parsed || !APP_COMMAND_NAMES.has(parsed.name)) return null;
  return { name: parsed.name as AppSlashCommandName, args: parsed.args };
}

/** Return the command name if sending `text` should switch the tab to terminal view. */
export function terminalViewSlashCommand(text: string): string | null {
  const parsed = parseLeadingSlashCommand(text);
  if (!parsed || !TERMINAL_VIEW_SLASH_COMMANDS.has(parsed.name)) return null;
  return parsed.name;
}

export type SlashIcon = ComponentType<{ className?: string }>;

/** Where a `/` row comes from: an agent's own list (`SlashCommand["source"]`) or TerminalX itself. */
export type SlashIconSource = SlashCommand["source"] | "app";

/**
 * One icon per well-known command, so the `/` menu and the composer chip read at a
 * glance. Names not listed here fall back to an icon for where they come from.
 */
const SLASH_COMMAND_ICONS: Readonly<Record<string, SlashIcon>> = {
  // TerminalX app commands and swarm.
  clear: Eraser,
  restart: RotateCw,
  plan: Shield,
  compact: FoldVertical,
  fast: Zap,
  "add-dir": FolderPlus,
  swarm: SwarmBeeIcon,
  // Common agent built-ins.
  mcp: Plug,
  agents: Bot,
  hooks: Webhook,
  memory: Brain,
  permissions: KeyRound,
  approvals: ShieldCheck,
  plugins: Package,
  plugin: Package,
  model: Cpu,
  review: FileSearch,
  "security-review": ShieldAlert,
  "pr-comments": MessageSquare,
  init: FilePlus,
  cost: Coins,
  usage: Gauge,
  context: Gauge,
  status: Activity,
  config: Settings,
  settings: Settings,
  help: CircleHelp,
  resume: History,
  rewind: Undo2,
  undo: Undo2,
  export: Download,
  login: LogIn,
  logout: LogOut,
  exit: LogOut,
  quit: LogOut,
  doctor: Stethoscope,
  bug: Bug,
  vim: Keyboard,
  ide: Code,
  "terminal-setup": TerminalSquare,
  todos: ListTodo,
  theme: Palette,
  "output-style": Palette,
  goal: Target,
  new: SquarePen,
  diff: GitCompare,
};

const SOURCE_ICONS: Readonly<Record<SlashIconSource, SlashIcon>> = {
  app: SlashSquare,
  builtin: SlashSquare,
  plugin: Puzzle,
  user: UserRound,
  skill: Sparkles,
};

/** The icon for a `/name` row or chip: a skill always shows as a skill; others by name, then by source. */
export function slashCommandIcon(name: string, source: SlashIconSource = "builtin"): SlashIcon {
  if (source === "skill") return Sparkles;
  return SLASH_COMMAND_ICONS[name.toLowerCase()] ?? SOURCE_ICONS[source] ?? SlashSquare;
}

function iconElement(name: string, source: SlashIconSource) {
  return createElement(slashCommandIcon(name, source), { className: "size-3.5" });
}

/**
 * A known `/command ` (name, then a space) at the very start of a draft: the part
 * the composer shows as a chip. `length` covers the slash, the name and the space.
 */
export function leadingCommandChip(text: string, known: ReadonlySet<string>): { name: string; length: number } | null {
  const match = /^\/([^\s/]+) /.exec(text);
  if (!match) return null;
  const name = match[1];
  if (!known.has(name) && !known.has(name.toLowerCase())) return null;
  return { name, length: match[0].length };
}

/**
 * Build the grouped `/` picker rows in design order (PRO-211, design 03.07):
 *   1. `TerminalX` (app commands first)
 *   2. `Snippets` (saved prompt snippets, if any match)
 *   3. `Claude Code` / `Codex` (agent built-ins, user prompts, plugins; with `opens terminal view` tags)
 *   4. `Skills` (discovered skills)
 */
export interface SlashSnippetLike {
  id: string;
  name: string;
  keyword?: string;
  body?: string;
  text?: string;
  hint?: string;
}

export function buildSlashPickerItems({
  harness,
  query,
  commands,
  snippets,
  pluginCommands = [],
  fastEnabled = false,
  includeAppCommands = true,
  availableAppCommands,
  includeSwarmCommand = false,
}: {
  harness: string;
  query: string;
  commands: readonly SlashCommand[];
  snippets: readonly (PromptSnippet | SlashSnippetLike)[];
  /** Active slash commands provided by enabled Marketplace plugins (e.g. `/gdocs`, `/gsheets`, `/gmail`). */
  pluginCommands?: readonly ActivePluginSlashCommand[];
  fastEnabled?: boolean;
  includeAppCommands?: boolean;
  /** Restrict TerminalX app commands to a supported subset without duplicating `APP_SLASH_COMMANDS`. */
  availableAppCommands?: readonly AppSlashCommandName[];
  includeSwarmCommand?: boolean;
}): PickerItem[] {
  const q = query.trim().toLowerCase();
  const matches = (name: string, description = "") =>
    !q || name.toLowerCase().includes(q) || description.toLowerCase().includes(q);

  const allowedAppNames = availableAppCommands ? new Set<AppSlashCommandName>(availableAppCommands) : null;
  const shownAppCommands = includeAppCommands
    ? APP_SLASH_COMMANDS.filter(
      (cmd) => (!allowedAppNames || allowedAppNames.has(cmd.name)) && (!cmd.harnesses || cmd.harnesses.includes(harness)),
    )
    : [];
  const shownAppNames = new Set<string>(shownAppCommands.map((cmd) => cmd.name));

  const appItems: PickerItem[] = shownAppCommands
    .map((cmd) => ({
      ...cmd,
      description: cmd.name === "fast" && fastEnabled ? "Turn off Fast mode" : cmd.description,
    }))
    .filter((cmd) => matches(cmd.name, cmd.description))
    .map((cmd) => ({
      id: cmd.name,
      label: `/${cmd.name}`,
      detail: cmd.description,
      hint: cmd.argumentHint,
      group: "TerminalX",
      icon: iconElement(cmd.name, "app"),
    }));

  if (includeSwarmCommand && matches(SWARM_SLASH_COMMAND.name, SWARM_SLASH_COMMAND.description)) {
    appItems.push({
      id: SWARM_SLASH_COMMAND.name,
      label: `/${SWARM_SLASH_COMMAND.name}`,
      detail: SWARM_SLASH_COMMAND.description,
      hint: SWARM_SLASH_COMMAND.argumentHint,
      group: "TerminalX",
      icon: iconElement(SWARM_SLASH_COMMAND.name, "app"),
    });
  }

  const snippetItems: PickerItem[] = snippets
    .filter((snippet) => {
      const key = "keyword" in snippet && snippet.keyword ? snippet.keyword : snippet.name;
      const content = ("body" in snippet && snippet.body !== undefined ? snippet.body : ("text" in snippet ? snippet.text : "")) ?? "";
      return matches(key, content) || matches(snippet.name, content);
    })
    .map((snippet) => {
      const key = "keyword" in snippet && snippet.keyword ? snippet.keyword : snippet.name;
      const content = ("body" in snippet && snippet.body !== undefined ? snippet.body : ("text" in snippet ? snippet.text : "")) ?? "";
      return {
        id: `${SNIPPET_PREFIX}${snippet.id}`,
        label: `/${key}`,
        detail: content.split("\n")[0],
        hint: ("hint" in snippet && snippet.hint) || "Snippet",
        group: "Snippets",
        icon: createElement(Bookmark, { className: "size-3.5" }),
      };
    });

  const pluginItems: PickerItem[] = [];
  const shownPluginNames = new Set<string>();
  for (const cmd of pluginCommands) {
    const key = cmd.name.toLowerCase();
    if (shownAppNames.has(key) || shownPluginNames.has(key)) continue;
    if (includeSwarmCommand && key === SWARM_SLASH_COMMAND.name) continue;
    if (!matches(cmd.name, cmd.description) && !matches(cmd.pluginTitle, cmd.description)) continue;
    shownPluginNames.add(key);
    pluginItems.push({
      id: cmd.name,
      label: `/${cmd.name}`,
      detail: cmd.description,
      hint: cmd.pluginTitle,
      group: "Plugins",
      icon: createElement(PluginGlyph, {
        name: cmd.pluginName,
        icon: cmd.icon,
        tint: cmd.tint,
        className: "size-3.5",
      }),
    });
  }

  const agentCommands: PickerItem[] = [];
  const skillCommands: PickerItem[] = [];
  const agentLabel = agentGroupLabel(harness);
  const agentLogo = createElement(AgentMark, { id: harness, decorative: true, className: "size-3" });

  for (const cmd of commands) {
    if (shownAppNames.has(cmd.name.toLowerCase())) continue;
    if (shownPluginNames.has(cmd.name.toLowerCase())) continue;
    if (includeSwarmCommand && cmd.name.toLowerCase() === SWARM_SLASH_COMMAND.name) continue;
    if (!matches(cmd.name, cmd.description)) continue;
    if (cmd.source === "skill") {
      skillCommands.push({
        id: cmd.name,
        label: `/${cmd.name}`,
        detail: cmd.description,
        hint: cmd.argumentHint,
        group: "Skills",
        icon: iconElement(cmd.name, "skill"),
      });
    } else {
      const opensTerminal = TERMINAL_VIEW_SLASH_COMMANDS.has(cmd.name.toLowerCase());
      agentCommands.push({
        id: cmd.name,
        label: `/${cmd.name}`,
        detail: cmd.description,
        badge: opensTerminal ? "opens terminal view" : undefined,
        hint: cmd.argumentHint ?? (!opensTerminal && cmd.source !== "builtin" ? cmd.source : undefined),
        group: agentLabel,
        groupIcon: agentLogo,
        icon: iconElement(cmd.name, cmd.source),
      });
    }
  }

  return [
    ...appItems,
    ...pluginItems.slice(0, 30),
    ...snippetItems,
    ...agentCommands.slice(0, 30),
    ...skillCommands.slice(0, 30),
  ];
}
