/**
 * Inline atom-chip parser for the rich composer editor (PRO-205).
 *
 * Parses plain-text composer drafts into typed chip ranges (`file`, `command`,
 * `skill`, `dir`) without altering the underlying string, guaranteeing that
 * serialized sent text is byte-identical to the plain textarea for any input.
 */

export type ComposerChipKind = "file" | "command" | "skill" | "dir";

export interface ComposerChipToken {
  kind: ComposerChipKind;
  /** Start UTF-16 offset in the plain-text draft (inclusive). */
  from: number;
  /** End UTF-16 offset in the plain-text draft (exclusive). */
  to: number;
  /** Exact raw slice in the draft (e.g. `@src/components/chat/Composer.tsx`, `/review`). */
  raw: string;
  /** Compact display label shown inside the chip pill. */
  label: string;
  /** Full path or canonical token shown on hover (`title`). */
  fullPath: string;
}

export interface ChipParseContext {
  /** Known slash command names (e.g. `compact`, `review`). */
  commandNames?: ReadonlySet<string>;
  /** Known skill command names (slash commands whose source is `skill` or `$skill` mentions). */
  skillNames?: ReadonlySet<string>;
  /** Explicit linked directory paths (also detected from trailing `/` or `/add-dir <path>`). */
  linkedDirs?: readonly string[];
}

function compactPathLabel(path: string): string {
  const cleaned = path.replace(/^"|"$/g, "");
  const trimmed = cleaned.replace(/\/+$/, "");
  if (!trimmed) return cleaned;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}${cleaned.endsWith("/") ? "/" : ""}`;
}

function looksLikePath(token: string): boolean {
  const unquoted = token.replace(/^"|"$/g, "");
  if (!unquoted) return false;
  return (
    unquoted.includes("/") ||
    unquoted.includes("\\") ||
    unquoted.startsWith("~") ||
    /\.[a-z0-9]{1,8}$/i.test(unquoted)
  );
}

function looksLikeDirectory(unquoted: string, linkedDirs?: readonly string[]): boolean {
  if (linkedDirs?.some((dir) => dir === unquoted || `${dir}/` === unquoted)) return true;
  if (unquoted.endsWith("/") && unquoted.length > 1) return true;
  if (/^~\/[^.\s]+$/.test(unquoted)) return true;
  return false;
}

/**
 * Find all finalized inline atom-chip ranges in `text`.
 *
 * A token is finalized into a chip once it is followed by whitespace (or is a
 * complete recognized `/command` or `@path` not actively being typed at `activeCaret`,
 * so completion menus keep filtering smoothly while typing).
 */
export function findComposerChips(
  text: string,
  context: ChipParseContext = {},
  activeCaret?: number | null,
): ComposerChipToken[] {
  const chips: ComposerChipToken[] = [];
  if (!text) return chips;

  const isTypingAt = (from: number, to: number) =>
    activeCaret != null && activeCaret >= from && activeCaret <= to;

  // 1. Leading `/command` or `/add-dir <path>` or skill command at position 0.
  if (text.startsWith("/")) {
    const match = /^\/([a-zA-Z0-9_:-]+)(?=\s|$)/.exec(text);
    if (match) {
      const cmdEnd = match[0].length;
      const name = match[1];
      const hasFollowingSpace = cmdEnd < text.length && /\s/.test(text[cmdEnd]);
      const isKnownSkill = context.skillNames?.has(name) ?? false;
      const isKnownCmd = context.commandNames?.has(name) ?? false;

      // Special case: `/add-dir <path>` creates a linked-directory chip for the argument too.
      if (name === "add-dir" && hasFollowingSpace) {
        if (!isTypingAt(0, cmdEnd)) {
          chips.push({
            kind: "command",
            from: 0,
            to: cmdEnd,
            raw: match[0],
            label: match[0],
            fullPath: match[0],
          });
        }
        const dirMatch = /^(\s+)("[^"]+"|\S+)(?=\s|$)/.exec(text.slice(cmdEnd));
        if (dirMatch) {
          const dirFrom = cmdEnd + dirMatch[1].length;
          const dirTo = dirFrom + dirMatch[2].length;
          const rawDir = dirMatch[2];
          const unquoted = rawDir.replace(/^"|"$/g, "");
          if (!isTypingAt(dirFrom, dirTo) && (dirTo < text.length || looksLikePath(rawDir))) {
            chips.push({
              kind: "dir",
              from: dirFrom,
              to: dirTo,
              raw: rawDir,
              label: `Linked ${compactPathLabel(unquoted)}`,
              fullPath: unquoted,
            });
          }
        }
      } else if (!isTypingAt(0, cmdEnd) && (hasFollowingSpace || isKnownCmd || isKnownSkill)) {
        chips.push({
          kind: isKnownSkill ? "skill" : "command",
          from: 0,
          to: cmdEnd,
          raw: match[0],
          label: match[0],
          fullPath: isKnownSkill ? `Skill: /${name}` : `Command: /${name}`,
        });
      }
    }
  }

  // 2. `@path` (file or linked directory) and `$skill` inline tokens at word boundaries.
  const tokenRe = /(^|\s)(@(?:"[^"\n]+"|\S+)|\$[a-zA-Z0-9_:-]+)(?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    const prefixLen = m[1].length;
    const raw = m[2];
    const from = m.index + prefixLen;
    const to = from + raw.length;
    // Never overlap an already-emitted token.
    if (chips.some((chip) => from < chip.to && to > chip.from)) continue;
    if (isTypingAt(from, to)) continue;

    if (raw.startsWith("$")) {
      const skillName = raw.slice(1);
      if (skillName.length > 0 && (to < text.length || (context.skillNames?.has(skillName) ?? false))) {
        chips.push({
          kind: "skill",
          from,
          to,
          raw,
          label: raw,
          fullPath: `Skill: ${skillName}`,
        });
      }
      continue;
    }

    const target = raw.slice(1);
    if (!looksLikePath(target)) continue;
    const unquoted = target.replace(/^"|"$/g, "");
    const isDir = looksLikeDirectory(unquoted, context.linkedDirs);
    chips.push({
      kind: isDir ? "dir" : "file",
      from,
      to,
      raw,
      label: isDir ? `Linked ${compactPathLabel(unquoted)}` : `@${compactPathLabel(unquoted)}`,
      fullPath: unquoted,
    });
  }

  chips.sort((a, b) => a.from - b.from);
  return chips;
}

/**
 * Compute the next draft and caret position when Backspace is pressed at `caret`.
 * If `caret` sits immediately after (or inside) a chip token with a collapsed
 * selection, deletes the entire chip in one atomic unit.
 */
export function deleteChipBeforeCaret(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  context: ChipParseContext = {},
): { text: string; caret: number } | null {
  if (selectionStart !== selectionEnd || selectionStart <= 0) return null;
  const chips = findComposerChips(text, context, null);
  const target = chips.find((chip) => selectionStart === chip.to || (selectionStart > chip.from && selectionStart <= chip.to));
  if (!target) return null;
  const next = text.slice(0, target.from) + text.slice(target.to);
  return { text: next, caret: target.from };
}
