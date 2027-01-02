import type { PendingAsk } from "@/lib/transcript";
import { rawPatch } from "@/lib/approvalDiff";
import type { Question } from "@/types/events";

export function field(input: unknown, ...names: string[]): string | null {
  if (!input || typeof input !== "object") return null;
  for (const name of names) {
    const value = (input as Record<string, unknown>)[name];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/**
 * What the reader is approving. Preserve the full command, including its
 * whitespace: a suffix or a second line can change what it does.
 */
export function askDetail(ask: Pick<PendingAsk, "toolName" | "input" | "title">): string | null {
  const tool = ask.toolName ?? "";
  const detail =
    ["Bash", "shell", "shell_command", "exec_command", "functions.exec_command", "functions.shell_command"].includes(tool)
      ? field(ask.input, "command", "cmd")
      : tool === "WebFetch"
        ? field(ask.input, "url")
        : tool === "WebSearch"
          ? field(ask.input, "query")
          : tool === "apply_patch"
            // The whole patch, when the card cannot show it as a diff: its first line says nothing.
            ? rawPatch(ask.input)
            : tool === "Grep" || tool === "Glob"
              ? field(ask.input, "pattern", "path")
              : tool === "Task" || tool === "Agent"
                ? field(ask.input, "description", "prompt")
                : tool === "SendMessage"
                  ? field(ask.input, "to", "summary", "content")
                  : (field(ask.input, "file_path", "path", "notebook_path") ?? (tool.startsWith("mcp__") ? tool.replace(/^mcp__/, "").replace(/__/g, " · ") : null));
  const text = detail ?? ask.title?.trim() ?? (tool || null);
  if (!text) return null;
  return text;
}

/** Whether a question asks for a secret value (password, token, API key, etc.) and should mask its free-text input. */
export function isSecretQuestion(q: Pick<Question, "question" | "header" | "secret">): boolean {
  if (q.secret) return true;
  const text = `${q.header ?? ""} ${q.question}`;
  return /\b(secret|password|passphrase|api[\s_-]?key|access[\s_-]?key|auth[\s_-]?token|bearer[\s_-]?token|token|credential|private[\s_-]?key|client[\s_-]?secret)\b/i.test(text);
}

/** What the card asks, as a question: "Run a command?" */
export function askQuestion(verb: string): string {
  return `${verb.charAt(0).toUpperCase()}${verb.slice(1)}?`;
}

/** `files`: how many files an edit the card shows as a diff touches. */
export function verbFor(tool: string, files?: number): string {
  switch (tool) {
    case "Bash":
    case "shell":
    case "shell_command":
    case "exec_command":
    case "functions.exec_command":
    case "functions.shell_command":
      return "run a command";
    case "BashOutput":
      return "read command output";
    case "apply_patch":
      return files === 1 ? "edit a file" : files ? `edit ${files} files` : "edit files";
    case "Edit":
    case "MultiEdit":
      return "edit a file";
    case "NotebookEdit":
      return "edit a notebook";
    case "Write":
    case "write_file":
    case "create_file":
      return "write a file";
    case "Read":
    case "read_file":
    case "NotebookRead":
      return "read a file";
    case "Glob":
    case "Grep":
    case "file_search":
    case "grep":
    case "glob":
      return "search files";
    case "LS":
      return "list files";
    case "WebFetch":
      return "fetch a URL";
    case "WebSearch":
    case "web_search":
      return "search the web";
    case "Task":
    case "Agent":
    case "spawn_agent":
      return "delegate to a subagent";
    case "SendMessage":
      return "send a message to an agent";
    case "request_permissions":
      return "give the agent more access";
    case "Skill":
      return "run a skill";
    case "ScheduleWakeup":
      return "schedule a wakeup";
    case "ExitPlanMode":
      return "exit plan mode";
    case "TodoWrite":
      return "update the todo list";
    default:
      return tool.startsWith("mcp__") ? `use ${tool.replace(/^mcp__/, "").replace(/__/g, " · ")}` : tool ? `use ${tool}` : "run a tool";
  }
}
