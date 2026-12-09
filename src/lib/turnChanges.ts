import type { FileEdit } from "@terminalx/portable/events";
import type { ToolCall, Turn } from "@/lib/transcript";
import { diffLines, patchLines } from "@/lib/diff";

/** One file a turn changed, and by how many lines, over all of the turn's edits to it. */
export interface TurnFileChange {
  path: string;
  kind: FileEdit["kind"];
  added: number;
  removed: number;
}

/** Lines one edit adds and removes: a line diff of its two texts, or its patch's own +/- lines. */
export function editLineCounts(edit: Pick<FileEdit, "oldText" | "newText" | "unified">): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  if (edit.oldText == null && edit.newText == null && edit.unified) {
    for (const line of patchLines(edit.unified)) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
    return { added, removed };
  }
  for (const line of diffLines(edit.oldText ?? "", edit.newText ?? "")) {
    if (line.kind === "add") added++;
    else if (line.kind === "del") removed++;
  }
  return { added, removed };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function pickOptionalString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Fallback edit extraction from raw tool inputs for providers/harnesses (such as ACP)
 * that report file mutations in `call.input` without populating structured `call.edits`.
 */
function fallbackEditsFromInput(call: ToolCall): FileEdit[] {
  const input = asRecord(call.input);
  if (!input) return [];
  const path = pickString(input, ["Path", "path", "file_path", "filePath", "TargetFile", "target_file", "AbsolutePath", "CodeFile"]);
  if (!path) return [];

  // Multi-edit arrays: Edits / edits / ReplacementChunks
  const rawEdits = Array.isArray(input.Edits)
    ? input.Edits
    : Array.isArray(input.edits)
      ? input.edits
      : Array.isArray(input.ReplacementChunks)
        ? input.ReplacementChunks
        : null;
  if (rawEdits && rawEdits.length > 0) {
    const out: FileEdit[] = [];
    for (const entry of rawEdits) {
      const rec = asRecord(entry);
      if (!rec) continue;
      const oldText = pickOptionalString(rec, ["Target", "old_string", "old_str", "oldText", "TargetContent", "search"]);
      const newText = pickOptionalString(rec, ["Replacement", "new_string", "new_str", "newText", "ReplacementContent", "replace"]);
      if (oldText !== undefined || newText !== undefined) {
        out.push({ path, kind: "update", oldText: oldText ?? "", newText: newText ?? "" });
      }
    }
    if (out.length > 0) return out;
  }

  // Single search/replace edit: edit_file, Edit, replace_file_content, File <path>
  const oldText = pickOptionalString(input, ["Target", "old_string", "old_str", "oldText", "TargetContent"]);
  const newText = pickOptionalString(input, ["Replacement", "new_string", "new_str", "newText", "ReplacementContent"]);
  if (oldText !== undefined || newText !== undefined) {
    return [{ path, kind: "update", oldText: oldText ?? "", newText: newText ?? "" }];
  }

  // Unified patch payload on a file edit tool
  const unified = pickOptionalString(input, ["unified", "patch", "diff"]);
  if (unified && unified.trim().length > 0) {
    return [{ path, kind: "update", unified }];
  }

  // Full-file write / create: write_file, Write, create_file, write_to_file
  const content = pickOptionalString(input, ["Content", "content", "CodeContent", "file_text", "text"]);
  if (content !== undefined) {
    const isOverwriteOrAppend = input.Overwrite === true || input.Append === true;
    const lowerName = (call.name ?? "").toLowerCase();
    const isWriteTool = call.toolType === "file_edit" || /\b(write|create|file|save)\b/.test(lowerName);
    if (isWriteTool) {
      return [{ path, kind: isOverwriteOrAppend ? "update" : "create", oldText: "", newText: content }];
    }
  }

  // Explicit delete tool
  const lowerName = (call.name ?? "").toLowerCase();
  if (/\b(delete_file|remove_file|unlink)\b/.test(lowerName)) {
    return [{ path, kind: "delete" }];
  }

  return [];
}

const WINDOWS_ABSOLUTE_RE = /^(?:[a-zA-Z]:\/|\/\/)/;

/** Forward slashes, `.`/`..` resolved, no trailing slash. A `..` that climbs above the start is kept. */
function normalizeSlashPath(path: string): string {
  const unified = path.replace(/\\/g, "/");
  const leading = unified.startsWith("//") ? "//" : unified.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of unified.slice(leading.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return leading + parts.join("/");
}

function isAbsoluteLike(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || path.startsWith("~") || /^[a-zA-Z]:[\\/]/.test(path);
}

/**
 * Whether `path` lies inside the workspace `root`. Relative paths count as inside unless
 * they climb out with `..`. Windows paths compare case-insensitively.
 */
export function isPathInsideRoot(path: string, root: string): boolean {
  const target = normalizeSlashPath(path.trim());
  if (!target) return false;
  if (!isAbsoluteLike(path.trim())) return target !== ".." && !target.startsWith("../");
  const base = normalizeSlashPath(root.trim());
  if (!base) return true;
  const windows = WINDOWS_ABSOLUTE_RE.test(base) || WINDOWS_ABSOLUTE_RE.test(target);
  const a = windows ? target.toLowerCase() : target;
  const b = windows ? base.toLowerCase() : base;
  if (a === b) return true;
  return a.startsWith(b.endsWith("/") ? b : `${b}/`);
}

/**
 * The files a turn's tool calls changed, in the order it first touched them.
 * A file created and then edited stays "create"; one deleted in the end is "delete".
 * With a workspace `root`, files outside it are left out.
 */
export function turnFileChanges(turn: Turn, root?: string): TurnFileChange[] {
  const byPath = new Map<string, TurnFileChange>();
  for (const item of turn.work) {
    const calls = item.kind === "tool" ? [item.call] : item.kind === "tool_group" ? item.calls : [];
    for (const call of calls) {
      if (call.result?.isError) continue;
      const edits = call.edits && call.edits.length > 0 ? call.edits : fallbackEditsFromInput(call);
      for (const edit of edits) {
        if (root && !isPathInsideRoot(edit.path, root)) continue;
        const { added, removed } = editLineCounts(edit);
        const seen = byPath.get(edit.path);
        if (!seen) {
          byPath.set(edit.path, { path: edit.path, kind: edit.kind, added, removed });
          continue;
        }
        seen.added += added;
        seen.removed += removed;
        if (edit.kind === "delete" || (edit.kind !== "update" && seen.kind === "update")) seen.kind = edit.kind;
      }
    }
  }
  return [...byPath.values()];
}
