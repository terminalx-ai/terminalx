const CHUNK = 1500;
const EMPTY_INDENTS: readonly number[] = [];

export interface OpenCodeFence {
  /** First whitespace-delimited token of the info string (e.g. "ts", "diff", "mermaid"), or "" if untyped. */
  language: string;
  /** Code body after the opening fence line's newline, with up to `fenceIndent` leading spaces stripped per line. */
  code: string;
  /** Fence delimiter character (` or ~). */
  fenceChar: "`" | "~";
  /** Number of delimiter characters in the opening fence (>= 3). */
  fenceLen: number;
  /** Leading space count of the opening fence (0..3). */
  fenceIndent: number;
  /** Offset of the start of the opening fence line in `text`. */
  fenceStart: number;
  /** Offset immediately after the opening fence line's `\n` in `text`. */
  bodyStart: number;
  /** Unsettled prose before the opening fence inside the active tail chunk (may be ""). */
  proseBefore: string;
}

interface ActiveFenceState {
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string;
  fenceStart: number;
  bodyStart: number;
  /** True only for CommonMark top-level fences (not inside a list item or blockquote). */
  topLevel: boolean;
  /** When inside a list item (`topLevel === false`), the content indent required to remain inside that list item. */
  containerIndent: number;
}

export interface ChunkStreamState {
  text: string;
  settled: string[];
  start: number;
  scanIndex: number;
  /** 1 when inside an open fence at `scanIndex`, 0 otherwise. */
  fences: number;
  lastBreak: number;
  /** Offset past the newline pair that triggered the latest settled chunk, for tail-shrink resume. */
  settledAt?: number;
  /** Cached chunks array for identical-string short-circuiting. */
  chunks?: string[];
  /** Cached open top-level fence for identical-string short-circuiting. */
  openFence?: OpenCodeFence | null;
  /** Scanner fence state at `scanIndex`. */
  activeFence?: ActiveFenceState | null;
  /** Stack of active list item content indents at `scanIndex`. */
  listIndents?: readonly number[];
  /** Stack of active list item content indents at `lastBreak`. */
  lastBreakListIndents?: readonly number[];
  /** Stack of active list item content indents at `start`, for tail-shrink resume. */
  settledListIndents?: readonly number[];
  /** Whether the line immediately before `scanIndex` ended with `\n` outside a fence. */
  prevOutsideFence?: boolean;
}

/** Measure visual indentation (spaces and tab stops of 4) up to the first non-whitespace byte on `[lineStart, contentEnd)`. */
function measureIndent(text: string, lineStart: number, contentEnd: number): { col: number; pos: number; blank: boolean } {
  let col = 0;
  let pos = lineStart;
  while (pos < contentEnd) {
    const ch = text.charCodeAt(pos);
    if (ch === 32) {
      col++;
      pos++;
    } else if (ch === 9) {
      col += 4 - (col % 4);
      pos++;
    } else {
      return { col, pos, blank: false };
    }
  }
  return { col, pos, blank: true };
}

/** Check whether `[pos, contentEnd)` is a CommonMark thematic break using `markerChar` (`-` or `*`). */
function isThematicBreak(text: string, pos: number, contentEnd: number, markerChar: number): boolean {
  let count = 0;
  for (let p = pos; p < contentEnd; p++) {
    const ch = text.charCodeAt(p);
    if (ch === markerChar) count++;
    else if (ch !== 32 && ch !== 9) return false;
  }
  return count >= 3;
}

/** Parse a CommonMark list item marker at `pos` (visual column `col`). */
function parseListMarker(
  text: string,
  pos: number,
  contentEnd: number,
  col: number,
): { contentIndent: number; afterSpacesPos: number; afterSpacesCol: number } | null {
  if (pos >= contentEnd) return null;
  const ch = text.charCodeAt(pos);
  let markerEnd = -1;
  let markerEndCol = col;
  if (ch === 45 || ch === 42 || ch === 43) {
    // `-`, `*`, `+`: guard against `- - -` / `* * *` thematic breaks.
    if ((ch === 45 || ch === 42) && isThematicBreak(text, pos, contentEnd, ch)) return null;
    markerEnd = pos + 1;
    markerEndCol = col + 1;
  } else if (ch >= 48 && ch <= 57) {
    let d = pos;
    while (d < contentEnd && d - pos < 9 && text.charCodeAt(d) >= 48 && text.charCodeAt(d) <= 57) d++;
    if (d < contentEnd) {
      const delim = text.charCodeAt(d);
      if (delim === 46 || delim === 41) {
        markerEnd = d + 1;
        markerEndCol = col + (d - pos) + 1;
      }
    }
  }
  if (markerEnd < 0) return null;
  if (markerEnd === contentEnd) {
    return { contentIndent: markerEndCol + 1, afterSpacesPos: contentEnd, afterSpacesCol: markerEndCol };
  }
  const after = text.charCodeAt(markerEnd);
  if (after !== 32 && after !== 9) return null;
  let nextPos = markerEnd;
  let nextCol = markerEndCol;
  while (nextPos < contentEnd) {
    const c = text.charCodeAt(nextPos);
    if (c === 32) {
      nextCol++;
      nextPos++;
    } else if (c === 9) {
      nextCol += 4 - (nextCol % 4);
      nextPos++;
    } else {
      break;
    }
  }
  const spaces = nextCol - markerEndCol;
  const contentIndent = nextPos === contentEnd || spaces > 4 ? markerEndCol + 1 : nextCol;
  return { contentIndent, afterSpacesPos: nextPos, afterSpacesCol: nextCol };
}

/** Parse a CommonMark opening code fence starting at `pos` with visual column `col` inside `baseIndent`. */
function parseOpeningFence(
  text: string,
  pos: number,
  contentEnd: number,
  col: number,
  baseIndent: number,
): { fenceChar: "`" | "~"; fenceLen: number; fenceIndent: number; language: string } | null {
  const relIndent = col - baseIndent;
  if (relIndent < 0 || relIndent > 3 || pos >= contentEnd) return null;
  const first = text.charCodeAt(pos);
  if (first !== 96 && first !== 126) return null;
  let p = pos;
  while (p < contentEnd && text.charCodeAt(p) === first) p++;
  const fenceLen = p - pos;
  if (fenceLen < 3) return null;
  // CommonMark: backtick fence info strings may not contain backticks.
  if (first === 96) {
    for (let q = p; q < contentEnd; q++) {
      if (text.charCodeAt(q) === 96) return null;
    }
  }
  let langStart = p;
  while (langStart < contentEnd && (text.charCodeAt(langStart) === 32 || text.charCodeAt(langStart) === 9)) langStart++;
  let langEnd = langStart;
  while (langEnd < contentEnd && text.charCodeAt(langEnd) !== 32 && text.charCodeAt(langEnd) !== 9) langEnd++;
  const language = langEnd > langStart ? text.slice(langStart, langEnd) : "";
  return {
    fenceChar: first === 96 ? "`" : "~",
    fenceLen,
    fenceIndent: relIndent,
    language,
  };
}

/** Check whether `[lineStart, contentEnd)` is a valid CommonMark closing fence for `fence`. */
function isClosingFenceLine(
  text: string,
  lineStart: number,
  contentEnd: number,
  fenceCharCode: number,
  fenceLen: number,
  baseIndent: number,
): boolean {
  let col = 0;
  let pos = lineStart;
  const maxCol = baseIndent + 3;
  while (pos < contentEnd) {
    const ch = text.charCodeAt(pos);
    if (ch === 32) {
      col++;
      if (col > maxCol) return false;
      pos++;
    } else if (ch === 9) {
      col += 4 - (col % 4);
      if (col > maxCol) return false;
      pos++;
    } else {
      break;
    }
  }
  if (col < baseIndent || pos >= contentEnd) return false;
  if (text.charCodeAt(pos) !== fenceCharCode) return false;
  let p = pos;
  while (p < contentEnd && text.charCodeAt(p) === fenceCharCode) p++;
  if (p - pos < fenceLen) return false;
  while (p < contentEnd) {
    const ch = text.charCodeAt(p);
    if (ch !== 32 && ch !== 9) return false;
    p++;
  }
  return true;
}

/** Strip up to `indent` leading ASCII spaces from every line of `raw` per CommonMark §4.5. */
function stripFenceIndent(raw: string, indent: number): string {
  if (indent <= 0 || raw.length === 0) return raw;
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let drop = 0;
    while (drop < indent && drop < line.length && line.charCodeAt(drop) === 32) drop++;
    if (drop > 0) lines[i] = line.slice(drop);
  }
  return lines.join("\n");
}

function buildOpenFence(text: string, start: number, activeFence: ActiveFenceState): OpenCodeFence {
  const rawCode = text.slice(activeFence.bodyStart);
  const code = activeFence.fenceIndent > 0 ? stripFenceIndent(rawCode, activeFence.fenceIndent) : rawCode;
  return {
    language: activeFence.language,
    code,
    fenceChar: activeFence.fenceChar,
    fenceLen: activeFence.fenceLen,
    fenceIndent: activeFence.fenceIndent,
    fenceStart: activeFence.fenceStart,
    bodyStart: activeFence.bodyStart,
    proseBefore: activeFence.fenceStart > start ? text.slice(start, activeFence.fenceStart) : "",
  };
}

/**
 * Incrementally advance `state` as `text` grows by appended deltas, scanning
 * only newly added bytes (O(delta)) instead of re-scanning from 0 (O(L²)).
 * Also tracks an active CommonMark top-level open code fence so streaming
 * renderers can bypass full Markdown re-parsing while the fence is open.
 */
export function chunkStreamIncremental(
  text: string,
  prev: ChunkStreamState | null,
): { chunks: string[]; state: ChunkStreamState; openFence: OpenCodeFence | null } {
  if (prev !== null && text === prev.text) {
    const chunks = prev.chunks ?? [...prev.settled, text.slice(prev.start)];
    return { chunks, state: prev, openFence: prev.openFence ?? null };
  }
  // Use slice equality instead of `startsWith` so V8 compares flat/sliced buffers
  // via fast memcmp while still verifying every prefix byte on non-monotonic edits.
  const canResumeAppend =
    prev !== null &&
    text.length >= prev.text.length &&
    text.slice(0, prev.text.length) === prev.text;
  // When a trailing guard (partial closing fence, citation, or status fence) temporarily
  // trims a few bytes from the unsettled tail, keep all already-settled chunks intact
  // and re-scan only the unsettled tail.
  const canResumeSettled =
    !canResumeAppend &&
    prev !== null &&
    prev.start > 0 &&
    prev.settledAt !== undefined &&
    prev.settledAt > 0 &&
    text.length >= prev.settledAt &&
    text.slice(0, prev.settledAt) === prev.text.slice(0, prev.settledAt);

  // Copy-on-write: reuse `prev.settled` without cloning when no new chunk settles on this frame.
  let settled = canResumeAppend || canResumeSettled ? prev.settled : [];
  let settledOwned = !(canResumeAppend || canResumeSettled);
  let start = canResumeAppend || canResumeSettled ? prev.start : 0;
  let lastBreak = canResumeAppend ? prev.lastBreak : -1;
  let settledAt = canResumeAppend || canResumeSettled ? (prev.settledAt ?? 0) : 0;
  let activeFence: ActiveFenceState | null = canResumeAppend ? (prev.activeFence ?? null) : null;
  let listIndents: readonly number[] = canResumeAppend
    ? (prev.listIndents ?? EMPTY_INDENTS)
    : canResumeSettled
      ? (prev.settledListIndents ?? EMPTY_INDENTS)
      : EMPTY_INDENTS;
  let lastBreakListIndents: readonly number[] = canResumeAppend
    ? (prev.lastBreakListIndents ?? EMPTY_INDENTS)
    : listIndents;
  let settledListIndents: readonly number[] = canResumeAppend || canResumeSettled
    ? (prev.settledListIndents ?? EMPTY_INDENTS)
    : EMPTY_INDENTS;
  let prevOutsideFence = canResumeAppend
    ? (prev.prevOutsideFence ?? false)
    : canResumeSettled
      ? start > 0
      : false;

  const limit = text.length;
  // `i` is always at a line start (0 or immediately after `\n`).
  let i = canResumeAppend ? Math.max(start, prev.scanIndex) : canResumeSettled ? start : 0;
  // On append resume, `[i, prev.text.length)` is guaranteed to contain no `\n`, so start
  // searching for the first `\n` at `prev.text.length` to stay O(delta) even on huge single lines.
  let firstSearchFrom = canResumeAppend ? Math.max(i, prev.text.length) : i;

  while (i < limit) {
    const nl = text.indexOf("\n", firstSearchFrom);
    if (nl < 0) break;
    const contentEnd = nl > i && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    firstSearchFrom = nl + 1;

    if (activeFence !== null) {
      const fenceCharCode = activeFence.fenceChar === "`" ? 96 : 126;
      const baseIndent = activeFence.topLevel ? 0 : activeFence.containerIndent;
      if (isClosingFenceLine(text, i, contentEnd, fenceCharCode, activeFence.fenceLen, baseIndent)) {
        activeFence = null;
        prevOutsideFence = true;
        if (nl - start > CHUNK * 2) {
          lastBreak = nl + 1;
          lastBreakListIndents = listIndents;
        }
        if (nl - start >= CHUNK && lastBreak > start) {
          if (!settledOwned) {
            settled = settled.slice();
            settledOwned = true;
          }
          settled.push(text.slice(start, lastBreak));
          start = lastBreak;
          settledAt = Math.max(start, nl + 1);
          settledListIndents = lastBreakListIndents;
        }
        i = nl + 1;
        continue;
      }
      // A non-blank line indented less than a list item's content indent closes
      // the list item (and any fenced code block inside it) per CommonMark.
      if (!activeFence.topLevel) {
        const { col, blank } = measureIndent(text, i, contentEnd);
        if (!blank && col < activeFence.containerIndent) {
          activeFence = null;
          // Fall through to process this line outside the closed nested fence.
        } else {
          i = nl + 1;
          continue;
        }
      } else {
        i = nl + 1;
        continue;
      }
    }

    // Outside any code fence: handle paragraph breaks (`\n\n` or `\r\n\r\n`).
    if (contentEnd === i) {
      if (prevOutsideFence) {
        lastBreak = nl + 1;
        lastBreakListIndents = listIndents;
        if ((i - 1) - start >= CHUNK && lastBreak > start) {
          if (!settledOwned) {
            settled = settled.slice();
            settledOwned = true;
          }
          settled.push(text.slice(start, lastBreak));
          start = lastBreak;
          settledAt = Math.max(start, nl + 1);
          settledListIndents = lastBreakListIndents;
        }
      }
      prevOutsideFence = true;
      i = nl + 1;
      continue;
    }

    const { col, pos, blank } = measureIndent(text, i, contentEnd);
    if (!blank) {
      // Pop any list items whose content indent exceeds this non-blank line's indentation.
      if (listIndents.length > 0 && col < listIndents[listIndents.length - 1]) {
        let keep = listIndents.length;
        while (keep > 0 && col < listIndents[keep - 1]) keep--;
        listIndents = keep === 0 ? EMPTY_INDENTS : listIndents.slice(0, keep);
      }
      const baseIndent = listIndents.length > 0 ? listIndents[listIndents.length - 1] : 0;

      if (col >= baseIndent && col <= baseIndent + 3) {
        const marker = parseListMarker(text, pos, contentEnd, col);
        if (marker !== null) {
          listIndents = listIndents.length === 0 ? [marker.contentIndent] : [...listIndents, marker.contentIndent];
          // Check for a fence immediately following a list marker on the same line (e.g. `- ```ts`).
          if (marker.afterSpacesPos < contentEnd) {
            const nestedFence = parseOpeningFence(
              text,
              marker.afterSpacesPos,
              contentEnd,
              marker.afterSpacesCol,
              marker.contentIndent,
            );
            if (nestedFence !== null) {
              activeFence = {
                ...nestedFence,
                fenceStart: i,
                bodyStart: nl + 1,
                topLevel: false,
                containerIndent: marker.contentIndent,
              };
              prevOutsideFence = false;
              i = nl + 1;
              continue;
            }
          }
        } else {
          const opened = parseOpeningFence(text, pos, contentEnd, col, baseIndent);
          if (opened !== null) {
            activeFence = {
              ...opened,
              fenceStart: i,
              bodyStart: nl + 1,
              topLevel: listIndents.length === 0,
              containerIndent: baseIndent,
            };
            prevOutsideFence = false;
            i = nl + 1;
            continue;
          }
        }
      }
    }

    prevOutsideFence = true;
    if (nl - start > CHUNK * 2) {
      lastBreak = nl + 1;
      lastBreakListIndents = listIndents;
    }
    if (nl - start >= CHUNK && lastBreak > start) {
      if (!settledOwned) {
        settled = settled.slice();
        settledOwned = true;
      }
      settled.push(text.slice(start, lastBreak));
      start = lastBreak;
      settledAt = Math.max(start, nl + 1);
      settledListIndents = lastBreakListIndents;
    }
    i = nl + 1;
  }

  // Compute the visible open top-level fence for this snapshot.
  // If the trailing incomplete line (at `i..limit`, no `\n` yet) already forms a valid
  // closing fence, treat the fence as closed for this snapshot while keeping `scanIndex = i`
  // so a subsequent non-whitespace byte (e.g. "```foo\n") re-opens it seamlessly.
  let openFence: OpenCodeFence | null = null;
  if (activeFence !== null && activeFence.topLevel) {
    const trailingEnd = limit > i && text.charCodeAt(limit - 1) === 13 ? limit - 1 : limit;
    const fenceCharCode = activeFence.fenceChar === "`" ? 96 : 126;
    const closedAtEof =
      i < trailingEnd &&
      isClosingFenceLine(text, i, trailingEnd, fenceCharCode, activeFence.fenceLen, 0);
    if (!closedAtEof) {
      openFence = buildOpenFence(text, start, activeFence);
    }
  }

  const chunks = [...settled, text.slice(start)];
  const state: ChunkStreamState = {
    text,
    settled,
    start,
    scanIndex: i,
    fences: activeFence !== null ? 1 : 0,
    lastBreak,
    settledAt,
    chunks,
    openFence,
    activeFence,
    listIndents,
    lastBreakListIndents,
    settledListIndents,
    prevOutsideFence,
  };
  return { chunks, state, openFence };
}

/**
 * A long stream is cut into settled chunks at paragraph breaks outside code
 * fences, so every delta re-parses only the tail instead of the whole text.
 * Chunks are keyed by index while settled prefixes stay immutable, keeping
 * their rendered output memoised.
 */
export function chunkStream(text: string): string[] {
  return chunkStreamIncremental(text, null).chunks;
}
