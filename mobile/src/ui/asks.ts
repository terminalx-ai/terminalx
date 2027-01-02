import { askAgentNote, type PendingAsk } from "@terminalx/portable/transcript";

/**
 * An agent's request for approval as a question a person can answer at a glance: what it wants to do, and the one
 * thing it wants to do it to, or the request's own title where the call names nothing. `rest` is everything the call
 * carries that is not said by `subject` or `agentNoteOf`: whoever draws a request shows it or says that there is more.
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
  if (tool === "request_permissions") return "Give the agent more access?";
  const server = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (server) return `Use ${server[2].replace(/_/g, " ")} from ${server[1].replace(/_/g, " ")}?`;
  const said = title?.trim();
  if (said && said !== tool) return said;
  return tool ? `Use ${tool}?` : "Permission request";
}

const SUBJECTS = ["command", "cmd", "file_path", "filePath", "filepath", "path", "notebook_path", "url", "query", "plan", "pattern"] as const;

/** A command's description is the agent's words about it; any other tool's is something the call sends. */
export const isCommandTool = (tool: string | undefined) => COMMAND.test(tool?.trim() ?? "");

/**
 * A call whose one named thing is all there is to it: a command, something to read, a page or a search. Any other,
 * a change to a file or a tool only the agent knows, may do more than its request says here.
 */
export const isPlainTool = (tool: string | undefined) => [COMMAND, READ, /^web(?:fetch|search)$/i].some((known) => known.test(tool?.trim() ?? ""));

/**
 * What the agent says of its call, to be shown as the agent's. Beside a command that is its description; any other
 * tool's description is something the call sends, such as the body of an issue, and is not passed off as a remark.
 */
export function agentNoteOf(ask: Pick<PendingAsk, "toolName" | "input">): string | null {
  const note = askAgentNote(ask);
  if (note === null || isCommandTool(ask.toolName)) return note;
  return (ask.input as Record<string, unknown>).justification === note ? note : null;
}

/** The files an ACP agent says its call is about, where it sends no call of its own to read them from. */
function located(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const paths = value.flatMap((place) => text((place as { path?: unknown } | null)?.path) ?? []);
  return paths.length ? [...new Set(paths)].join("\n") : null;
}

export function askWords(ask: Pick<PendingAsk, "toolName" | "title" | "input">): AskWords {
  const tool = ask.toolName?.trim() ?? "";
  const question = questionFor(tool, ask.title);
  const input = ask.input;
  const title = ask.title?.trim() && ask.title !== tool && ask.title !== question ? ask.title : null;
  if (input === undefined || input === null) return { question, subject: title, rest: null };
  if (typeof input !== "object" || Array.isArray(input)) return { question, subject: text(input) ?? JSON.stringify(input), rest: null };
  const fields = input as Record<string, unknown>;
  const key = SUBJECTS.find((name) => text(fields[name]) !== null);
  const note = agentNoteOf(ask);
  // Only a description that is shown as the agent's words is left out: any other would be missing from the request.
  const rest = Object.fromEntries(Object.entries(fields).filter(([name, value]) => name !== key && !(name === "description" && value === note)));
  return { question, subject: key ? text(fields[key]) : located(fields.locations) ?? title, rest: Object.keys(rest).length ? rest : null };
}
