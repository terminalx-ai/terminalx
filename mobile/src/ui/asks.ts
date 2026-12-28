import type { PendingAsk } from "@terminalx/portable/transcript";

/**
 * An agent's request for approval as a question a person can answer at a glance: what it wants to do, and the one
 * thing it wants to do it to. `rest` is everything else the call carries; the card offers it rather than hiding it.
 */
export interface AskWords { question: string; subject: string | null; rest: Record<string, unknown> | null }

const COMMAND = /^(bash|shell|exec|exec_command|local_shell|run_command|terminal)$/i;
const CHANGE = /^(edit|multiedit|write|notebookedit|apply_patch|applypatch|patch|str_replace.*)$/i;
const READ = /^(read|glob|grep|ls|list|search_files)$/i;

const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : Array.isArray(value) && value.length && value.every((part) => typeof part === "string") ? value.join(" ") : null;

function questionFor(tool: string, title: string | undefined): string {
  if (COMMAND.test(tool)) return "Run this command?";
  if (CHANGE.test(tool)) return "Change this file?";
  if (READ.test(tool)) return "Read this?";
  if (/^webfetch$/i.test(tool)) return "Open this page?";
  if (/^websearch$/i.test(tool)) return "Search the web for this?";
  if (/^(exitplanmode|exit_plan_mode)$/i.test(tool)) return "Start work on this plan?";
  const server = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (server) return `Use ${server[2].replace(/_/g, " ")} from ${server[1].replace(/_/g, " ")}?`;
  const said = title?.trim();
  if (said && said !== tool) return said;
  return tool ? `Use ${tool}?` : "Permission request";
}

const SUBJECTS = ["command", "cmd", "file_path", "path", "notebook_path", "url", "query", "plan", "pattern"] as const;

/** A command's description is the agent's words about it; any other tool's is something the call sends. */
export const isCommandTool = (tool: string | undefined) => COMMAND.test(tool?.trim() ?? "");

/**
 * A call whose one named thing is all there is to it: a command, something to read, a page or a search. Any other,
 * a change to a file or a tool only the agent knows, may do more than its request says here.
 */
export const isPlainTool = (tool: string | undefined) => [COMMAND, READ, /^web(?:fetch|search)$/i].some((known) => known.test(tool?.trim() ?? ""));

export function askWords(ask: Pick<PendingAsk, "toolName" | "title" | "input">): AskWords {
  const tool = ask.toolName?.trim() ?? "";
  const question = questionFor(tool, ask.title);
  const input = ask.input;
  if (input === undefined || input === null) return { question, subject: ask.title && ask.title !== tool && ask.title !== question ? ask.title : null, rest: null };
  if (typeof input !== "object" || Array.isArray(input)) return { question, subject: text(input) ?? JSON.stringify(input), rest: null };
  const fields = input as Record<string, unknown>;
  const key = SUBJECTS.find((name) => text(fields[name]) !== null);
  // The description is the agent's own words, which the card shows as the agent's.
  const rest = Object.fromEntries(Object.entries(fields).filter(([name]) => name !== key && name !== "description"));
  return { question, subject: key ? text(fields[key]) : null, rest: Object.keys(rest).length ? rest : null };
}
