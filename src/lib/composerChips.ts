/**
 * Inline atom-chip parser & paste-as-chip model for the rich composer editor (PRO-205, PRO-611).
 *
 * Inline token & paste-as-chip ergonomics adapted in part from t3code (MIT License).
 *
 * Parses plain-text composer drafts into typed chip ranges (`file`, `command`,
 * `skill`, `dir`, `thread`, `paste`) without altering the underlying string,
 * guaranteeing that serialized sent text is byte-identical to the plain textarea
 * for any standard input, while supporting lossless expansion of pasted snippet chips.
 */

export type ComposerChipKind = "file" | "command" | "skill" | "dir" | "thread" | "paste";

export interface PastedSnippetChip {
  id: string;
  /** Compact display label shown on the chip (e.g. "Pasted snippet · 24 lines"). */
  label: string;
  /** Exact original pasted text. */
  content: string;
  /** UTF-16 character count of `content`. */
  charCount: number;
  /** Line count of `content`. */
  lineCount: number;
  /** Short multi-line preview shown when inspecting the chip. */
  preview: string;
  /** ISO timestamp when the chip was created. */
  createdAt: string;
}

export interface ComposerChipToken {
  kind: ComposerChipKind;
  /** Start UTF-16 offset in the plain-text draft (inclusive). */
  from: number;
  /** End UTF-16 offset in the plain-text draft (exclusive). */
  to: number;
  /** Exact raw slice in the draft (e.g. `@src/components/chat/Composer.tsx`, `#PRO-611`, `$tdd`, `/review`). */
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
  /** Optional map of thread ids/slugs to human-readable titles for `#thread` tooltips. */
  threadLabels?: Readonly<Record<string, string>>;
  /** Optional active pasted snippet chips so inline `[[paste:id]]` tokens render as paste chips. */
  pasteChips?: readonly PastedSnippetChip[];
}

export const PASTE_AS_CHIP_CHAR_THRESHOLD = 800;
export const PASTE_AS_CHIP_LINE_THRESHOLD = 15;
export const PASTE_PREVIEW_MAX_LINES = 6;
export const PASTE_PREVIEW_MAX_CHARS = 320;

export interface PasteThresholdOptions {
  minChars?: number;
  minLines?: number;
}

export interface CreatePasteChipOptions {
  id?: string;
  existingCount?: number;
  createdAt?: string;
}

let pasteChipCounter = 0;

function countLines(text: string): number {
  if (!text) return 0;
  return text.split(/\r\n|\r|\n/).length;
}

/** Decide whether a pasted plain-text snippet is large enough to convert into a paste chip. */
export function shouldConvertPasteToChip(text: string, options: PasteThresholdOptions = {}): boolean {
  if (!text) return false;
  const minChars = options.minChars ?? PASTE_AS_CHIP_CHAR_THRESHOLD;
  const minLines = options.minLines ?? PASTE_AS_CHIP_LINE_THRESHOLD;
  if (text.length >= minChars) return true;
  return countLines(text) >= minLines;
}

/** Build a bounded preview string for inspecting a pasted snippet chip. */
export function buildPastePreview(
  text: string,
  maxLines = PASTE_PREVIEW_MAX_LINES,
  maxChars = PASTE_PREVIEW_MAX_CHARS,
): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const clippedLines = lines.slice(0, maxLines).join("\n");
  const needsLineEllipsis = lines.length > maxLines;
  if (clippedLines.length > maxChars) {
    return `${clippedLines.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return needsLineEllipsis ? `${clippedLines}\n…` : clippedLines;
}

/** Create a PastedSnippetChip record from a large pasted plain-text block. */
export function createPasteSnippetChip(text: string, options: CreatePasteChipOptions = {}): PastedSnippetChip {
  const id = options.id ?? `paste-${Date.now().toString(36)}-${++pasteChipCounter}`;
  const lineCount = countLines(text);
  const charCount = text.length;
  const index = (options.existingCount ?? 0) + 1;
  const prefix = index > 1 ? `Pasted #${index}` : "Pasted snippet";
  const metric =
    lineCount > 1
      ? `${lineCount} lines · ${charCount.toLocaleString("en-US")} chars`
      : `${charCount.toLocaleString("en-US")} chars`;
  return {
    id,
    label: `${prefix} · ${metric}`,
    content: text,
    charCount,
    lineCount,
    preview: buildPastePreview(text),
    createdAt: options.createdAt ?? new Date().toISOString(),
  };
}

/** Canonical inline token string representing a pasted snippet chip inside a draft. */
export function formatPasteChipPlaceholder(chip: Pick<PastedSnippetChip, "id">): string {
  return `[[paste:${chip.id}]]`;
}

/** Remove a paste chip and clean up any inline placeholder referencing it in the draft. */
export function removePasteChip(
  draft: string,
  chips: readonly PastedSnippetChip[],
  id: string,
): { draft: string; chips: PastedSnippetChip[] } {
  const nextChips = chips.filter((chip) => chip.id !== id);
  const token = formatPasteChipPlaceholder({ id });
  let nextDraft = draft;
  if (nextDraft.includes(token)) {
    nextDraft = nextDraft
      .replace(new RegExp(` ?${escapeRegExp(token)} ?`, "g"), (match) =>
        match.startsWith(" ") && match.endsWith(" ") ? " " : "",
      )
      .replace(/[ \t]{2,}/g, " ");
  }
  return { draft: nextDraft, chips: nextChips };
}

/** Expand a paste chip's full text back into the draft and remove the chip. */
export function expandPasteChipToDraft(
  draft: string,
  chips: readonly PastedSnippetChip[],
  id: string,
): { draft: string; chips: PastedSnippetChip[] } {
  const target = chips.find((chip) => chip.id === id);
  if (!target) return { draft, chips: [...chips] };
  const nextChips = chips.filter((chip) => chip.id !== id);
  const token = formatPasteChipPlaceholder(target);
  if (draft.includes(token)) {
    return {
      draft: draft.split(token).join(target.content),
      chips: nextChips,
    };
  }
  const sep = draft.trim().length === 0 ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return {
    draft: `${draft}${sep}${target.content}`,
    chips: nextChips,
  };
}

/** Expand all active pasted snippet chips into the final outgoing prompt text. */
export function expandPasteChipsForSend(draft: string, chips: readonly PastedSnippetChip[]): string {
  if (chips.length === 0) return draft;
  let result = draft;
  const trailing: string[] = [];
  for (const chip of chips) {
    const token = formatPasteChipPlaceholder(chip);
    if (result.includes(token)) {
      result = result.split(token).join(chip.content);
    } else {
      trailing.push(chip.content);
    }
  }
  if (trailing.length === 0) return result;
  const trimmed = result.trimEnd();
  return trimmed ? `${trimmed}\n\n${trailing.join("\n\n")}` : trailing.join("\n\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function looksLikeThreadRef(slug: string): boolean {
  // Accept numeric refs (#42), ticket/thread slugs (#PRO-611, #thread-auth, #thread:123),
  // while ignoring pure hex colors (#fff, #ff00aa) unless prefixed with thread/issue style.
  if (!slug) return false;
  if (/^[0-9a-f]{3}$/i.test(slug) || /^[0-9a-f]{6}$/i.test(slug)) {
    return /^\d+$/.test(slug);
  }
  return /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/.test(slug);
}

/**
 * Find all finalized inline atom-chip ranges in `text`.
 *
 * A token is finalized into a chip once it is followed by whitespace (or is a
 * complete recognized `/command`, `@path`, `#thread`, `$skill`, or `[[paste:id]]`
 * not actively being typed at `activeCaret`, so completion menus keep filtering
 * smoothly while typing).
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

  // 2. Inline `[[paste:<id>]]` placeholders when paste chips are supplied.
  if (context.pasteChips && context.pasteChips.length > 0) {
    const byId = new Map(context.pasteChips.map((chip) => [chip.id, chip]));
    const pasteRe = /\[\[paste:([a-zA-Z0-9_-]+)\]\]/g;
    let pm: RegExpExecArray | null;
    while ((pm = pasteRe.exec(text)) !== null) {
      const from = pm.index;
      const to = from + pm[0].length;
      const pasteChip = byId.get(pm[1]);
      if (!pasteChip) continue;
      if (chips.some((chip) => from < chip.to && to > chip.from)) continue;
      if (isTypingAt(from, to)) continue;
      chips.push({
        kind: "paste",
        from,
        to,
        raw: pm[0],
        label: pasteChip.label,
        fullPath: pasteChip.preview,
      });
    }
  }

  // 3. `@path` (file or linked directory), `#thread` references, and `$skill` inline tokens at word boundaries.
  const tokenRe = /(^|\s)(@(?:"[^"\n]+"|\S+)|\$[a-zA-Z0-9_:-]+|#[a-zA-Z0-9][a-zA-Z0-9_.:/-]*)(?=\s|$)/g;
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

    if (raw.startsWith("#")) {
      const threadSlug = raw.slice(1);
      const knownTitle = context.threadLabels?.[threadSlug] ?? context.threadLabels?.[raw];
      const isFinalized = to < text.length || Boolean(knownTitle);
      if (isFinalized && looksLikeThreadRef(threadSlug)) {
        chips.push({
          kind: "thread",
          from,
          to,
          raw,
          label: raw,
          fullPath: knownTitle ? `Thread: ${knownTitle} (${raw})` : `Thread: ${raw}`,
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
