import { createElement } from "react";
import { Bot, FileText, FolderPlus, TerminalSquare } from "@/icons";
import type { ClaudeSubagent, FileHit } from "@/lib/api";
import type { TerminalPane } from "@/lib/terminal";
import type { PickerItem } from "./PickerMenu";

export const MENTION_TERMINAL_GROUP = "__mention__:terminal-group";
export const MENTION_TERMINAL_PREFIX = "__mention__:terminal:";
export const MENTION_ADD_DIR = "__mention__:add-dir";
export const MENTION_SUBAGENT_PREFIX = "__mention__:subagent:";

export type MentionAction =
  | { kind: "expand-terminals" }
  | { kind: "terminal"; paneId: string }
  | { kind: "add-dir" }
  | { kind: "subagent"; name: string }
  | { kind: "file"; path: string };

/** Decode a picked `@` row id into its structured action. */
export function parseMentionItem(id: string): MentionAction {
  if (id === MENTION_TERMINAL_GROUP) return { kind: "expand-terminals" };
  if (id.startsWith(MENTION_TERMINAL_PREFIX)) {
    return { kind: "terminal", paneId: id.slice(MENTION_TERMINAL_PREFIX.length) };
  }
  if (id === MENTION_ADD_DIR) return { kind: "add-dir" };
  if (id.startsWith(MENTION_SUBAGENT_PREFIX)) {
    return { kind: "subagent", name: id.slice(MENTION_SUBAGENT_PREFIX.length) };
  }
  return { kind: "file", path: id };
}

/** Claude Code's agent-mention syntax for sub-agents (PRO-213). */
export function formatSubagentMention(name: string): string {
  return `@agent-${name} `;
}

/** Format a file path mention, quoting if the path contains whitespace. */
export function formatPathMention(path: string): string {
  return `@${/\s/.test(path) ? JSON.stringify(path) : path} `;
}

/**
 * Build the `@` picker items (PRO-213, designs 03.08 and 03.18):
 * - When `includeExtras` is false, returns the plain file list (preserving legacy/remote/test callers).
 * - When `terminalExpanded` is true, lists the session's shells under "Attach what a shell printed".
 * - Otherwise groups: Context (`Terminal output`, `Add directory…`), `Sub-agents` (Claude only), and `Files and folders`.
 */
export function buildMentionPickerItems({
  harness,
  query,
  shells,
  subagents,
  fileHits,
  terminalExpanded = false,
  includeExtras = true,
}: {
  harness: string;
  query: string;
  shells: readonly TerminalPane[];
  subagents: readonly ClaudeSubagent[];
  fileHits: readonly FileHit[];
  terminalExpanded?: boolean;
  includeExtras?: boolean;
}): PickerItem[] {
  if (!includeExtras) {
    return fileHits.map((h) => ({
      id: h.path,
      label: h.name,
      detail: h.path,
      icon: createElement(FileText, { className: "size-3.5" }),
    }));
  }

  const q = query.trim().toLowerCase();
  const matches = (text: string) => !q || text.toLowerCase().includes(q);

  if (terminalExpanded) {
    return shells
      .filter((shell) => matches(shell.title))
      .map((shell) => ({
        id: `${MENTION_TERMINAL_PREFIX}${shell.id}`,
        label: shell.title,
        detail: shell.exited ? "exited · last 400 lines" : "live · last 400 lines",
        group: "Attach what a shell printed",
        icon: createElement(TerminalSquare, { className: "size-3.5" }),
      }));
  }

  const items: PickerItem[] = [];

  const shellCount = shells.length;
  const terminalLabel = shellCount > 0
    ? `Terminal output · ${shellCount} ${shellCount === 1 ? "shell" : "shells"}`
    : "Terminal output";

  if (matches("terminal output") || shells.some((s) => matches(s.title))) {
    if (q && shells.length > 0 && shells.some((s) => s.title.toLowerCase().includes(q))) {
      for (const shell of shells) {
        if (!matches(shell.title)) continue;
        items.push({
          id: `${MENTION_TERMINAL_PREFIX}${shell.id}`,
          label: shell.title,
          detail: shell.exited ? "exited · last 400 lines" : "live · last 400 lines",
          group: "Terminal output",
          icon: createElement(TerminalSquare, { className: "size-3.5" }),
        });
      }
    } else {
      items.push({
        id: MENTION_TERMINAL_GROUP,
        label: terminalLabel,
        detail: shellCount > 0 ? "Attach what a shell printed" : "No terminal output in this session yet",
        group: "Context",
        icon: createElement(TerminalSquare, { className: "size-3.5" }),
      });
    }
  }

  if (matches("add directory link folder session")) {
    items.push({
      id: MENTION_ADD_DIR,
      label: "Add directory…",
      detail: "Link a folder or session worktree",
      hint: "/add-dir",
      group: "Context",
      icon: createElement(FolderPlus, { className: "size-3.5" }),
    });
  }

  // Sub-agents appear for Claude tabs ONLY (PRO-213).
  if (harness === "claude") {
    for (const agent of subagents) {
      if (!matches(`${agent.name} ${agent.description}`)) continue;
      items.push({
        id: `${MENTION_SUBAGENT_PREFIX}${agent.name}`,
        label: agent.name,
        detail: agent.description,
        hint: agent.source,
        group: "Sub-agents",
        icon: createElement(Bot, { className: "size-3.5" }),
      });
    }
  }

  for (const hit of fileHits) {
    items.push({
      id: hit.path,
      label: hit.name,
      detail: hit.path,
      group: "Files and folders",
      icon: createElement(FileText, { className: "size-3.5" }),
    });
  }

  return items;
}
