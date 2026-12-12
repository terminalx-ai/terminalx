import type { ToolCall } from "./transcript";

export const SHELL_TOOL_NAMES = new Set(["Bash", "shell", "commandExecution", "exec_command", "execute", "run_command"]);

export function isShell(call: ToolCall): boolean {
  return call.toolType === "shell" || SHELL_TOOL_NAMES.has(call.name);
}

/** Codex persists the whole shell invocation as a string. Other adapters send named fields or argv. */
export function shellCommandInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const fields = input as Record<string, unknown>;
  for (const value of [fields.command, fields.cmd, fields.CommandLine, fields.argv, input]) {
    if (typeof value === "string" && value.trim()) return value;
    if (Array.isArray(value) && value.length && value.every((arg) => typeof arg === "string")) {
      return value.map((arg) => /^[\w./:=+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    }
  }
  return "";
}
