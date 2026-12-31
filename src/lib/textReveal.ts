/**
 * 60Hz grapheme-safe paced reveal for streaming assistant text.
 *
 * Adapted and modified for TerminalX from Paseo's Apache-2.0 paced text-reveal
 * design (`getpaseo/paseo`, see THIRD-PARTY-NOTICES.md) — using `Intl.Segmenter`
 * grapheme clusters, a 150 ms backlog-proportional drain horizon, 0 ms
 * leading-edge flush, trailing cluster protection, and partial closing-fence
 * withholding.
 *
 * All policy functions are pure so they can be tested deterministically
 * without a renderer; `usePacedTextReveal` layers a 60 Hz animation-frame
 * clock on top for live React components.
 */

import { useEffect, useRef, useState } from "react";

/** Backlog drain horizon in milliseconds. */
export const TEXT_REVEAL_HORIZON_MS = 150;

/** Cap reveal commits at 60 Hz even on 120 Hz / ProMotion displays. */
export const TEXT_REVEAL_FRAME_INTERVAL_MS = 1000 / 60;

/** Clamp large frame deltas (e.g. backgrounded tab) to avoid wild jumps. */
const MAX_ELAPSED_MS = 250;

const ZERO_WIDTH_JOINER = 0x200d;

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * True when the runtime provides `Intl.Segmenter` for grapheme-safe slicing.
 * Older runtimes render arrivals whole instead of risking broken glyphs.
 */
export function isTextRevealPacingSupported(): boolean {
  return graphemeSegmenter !== null;
}

/**
 * Characters to reveal on this frame. Proportional to the remaining backlog
 * over `horizonMs` with a 1-character floor so the tail always finishes.
 */
export function computeRevealStep(input: {
  backlog: number;
  elapsedMs: number;
  horizonMs?: number;
}): number {
  const { backlog } = input;
  if (backlog <= 0) return 0;

  const horizonMs = input.horizonMs ?? TEXT_REVEAL_HORIZON_MS;
  if (horizonMs <= 0) return backlog;

  const elapsedMs = Math.min(Math.max(input.elapsedMs, 0), MAX_ELAPSED_MS);
  if (elapsedMs <= 0) return 0;
  if (elapsedMs >= horizonMs) return backlog;

  const step = Math.ceil((backlog * elapsedMs) / horizonMs);
  return Math.min(backlog, Math.max(1, step));
}

/** Printable ASCII plus tab/LF always forms a standalone grapheme boundary with another such character (UAX #29). */
function isSimpleAscii(code: number): boolean {
  return (code >= 0x20 && code <= 0x7e) || code === 0x0a || code === 0x09;
}

function isRegionalIndicator(codePoint: number | undefined): boolean {
  return codePoint !== undefined && codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

/**
 * Pull a raw UTF-16 cut index back to the start of the enclosing grapheme
 * cluster so streaming never splits surrogate pairs, combining marks, ZWJ
 * emoji sequences, skin-tone modifiers, variation selectors, or flags.
 */
export function clampToSafeRevealBoundary(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (!graphemeSegmenter) return 0;

  if (isSimpleAscii(text.charCodeAt(index - 1)) && isSimpleAscii(text.charCodeAt(index))) {
    return index;
  }

  // Segment only a bounded local window around `index` instead of passing the
  // entire accumulated reply to `Intl.Segmenter`.
  let winEnd = Math.min(text.length, index + 64);
  if (winEnd < text.length) {
    const endPrev = text.charCodeAt(winEnd - 1);
    if (endPrev >= 0xd800 && endPrev <= 0xdbff) winEnd += 1;
  }

  let lookback = 128;
  for (;;) {
    let winStart = Math.max(0, index - lookback);
    if (winStart > 0) {
      const startCode = text.charCodeAt(winStart);
      if (startCode >= 0xdc00 && startCode <= 0xdfff) winStart -= 1;
      // Regional indicators pair from the start of a contiguous run (UAX #29 GB12/GB13),
      // so include the full run prefix whenever `winStart` lands inside one.
      while (winStart >= 2 && isRegionalIndicator(text.codePointAt(winStart - 2))) {
        winStart -= 2;
      }
    }
    const slice = winStart === 0 && winEnd === text.length ? text : text.slice(winStart, winEnd);
    const segment = graphemeSegmenter.segment(slice).containing(index - winStart);
    const segIndex = segment?.index ?? 0;
    if (segIndex > 0 || winStart === 0) {
      return winStart + segIndex;
    }
    lookback *= 2;
  }
}

export interface TextRevealFrame {
  elapsedMs: number;
  frameAtMs: number;
}

/**
 * Pace commits to at most 60 Hz while carrying sub-frame remainder forward.
 * When `previousFrameAtMs` is `null` (leading edge), flushes immediately with
 * 0 ms wait.
 */
export function nextTextRevealFrame(
  previousFrameAtMs: number | null,
  timestampMs: number,
): TextRevealFrame | null {
  const elapsedMs =
    previousFrameAtMs === null ? TEXT_REVEAL_FRAME_INTERVAL_MS : timestampMs - previousFrameAtMs;
  if (elapsedMs < TEXT_REVEAL_FRAME_INTERVAL_MS) {
    return null;
  }
  return {
    elapsedMs,
    frameAtMs: timestampMs - (elapsedMs % TEXT_REVEAL_FRAME_INTERVAL_MS),
  };
}

export interface TextRevealState {
  /** Full text currently known to the store. */
  readonly target: string;
  /** Monotonic UTF-16 reveal cursor within the current message. */
  readonly revealed: number;
}

/**
 * 0 ms leading-edge flush: the first text seen in a slot is revealed whole so
 * TTFT, history hydration, and remounted virtual rows paint immediately.
 */
export function beginTextReveal(text: string): TextRevealState {
  return { target: text, revealed: text.length };
}

/**
 * Update the target text without jumping the reveal cursor — except on a
 * leading-edge transition from empty (`""`) to the first non-empty chunk,
 * which flushes at 0 ms.
 */
export function retargetTextReveal(state: TextRevealState, text: string): TextRevealState {
  if (state.target === text) return state;
  if (state.target.length === 0 && text.length > 0) {
    return { target: text, revealed: text.length };
  }
  return { target: text, revealed: Math.min(state.revealed, text.length) };
}

/** Advance the reveal cursor by one frame's worth of characters. */
export function advanceTextReveal(
  state: TextRevealState,
  elapsedMs: number,
  horizonMs?: number,
): TextRevealState {
  const step = computeRevealStep({
    backlog: state.target.length - state.revealed,
    elapsedMs,
    ...(horizonMs !== undefined ? { horizonMs } : {}),
  });
  if (step <= 0) return state;
  return {
    target: state.target,
    revealed: Math.min(state.target.length, state.revealed + step),
  };
}

/** Immediately release all buffered text (e.g. when a turn completes). */
export function completeTextReveal(state: TextRevealState): TextRevealState {
  if (state.revealed >= state.target.length) return state;
  return { target: state.target, revealed: state.target.length };
}

export function isTextRevealSettled(state: TextRevealState): boolean {
  return state.revealed >= state.target.length;
}

function countTrailingRegionalIndicators(text: string): number {
  let count = 0;
  let cursor = text.length;
  while (cursor >= 2) {
    const codePoint = text.codePointAt(cursor - 2);
    if (codePoint === undefined || codePoint < 0x1f1e6 || codePoint > 0x1f1ff) {
      break;
    }
    count += 1;
    cursor -= 2;
  }
  return count;
}

/**
 * Hold back trailing incomplete fragments that cannot stand on their own while
 * streaming: a dangling high surrogate, a trailing ZWJ, or an odd regional
 * indicator (half a flag emoji).
 */
function trimIncompleteTrailingCluster(text: string): string {
  if (text.length === 0) return text;
  const lastUnit = text.charCodeAt(text.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    return text.slice(0, -1);
  }
  if (lastUnit === ZERO_WIDTH_JOINER) {
    return text.slice(0, -1);
  }
  if (countTrailingRegionalIndicators(text) % 2 === 1) {
    return text.slice(0, -2);
  }
  return text;
}

const UNFINISHED_FENCE_RUN = /^(?:[ \t]*)(`+|~+)$/;
const FENCE_OPENER = /^((?: {0,3}>)*)(?: {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)? {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Hold back an incomplete closing code fence line while it is being typed
 * (e.g. ``\n` `` or ``\n`` `` inside an open ```` ``` ```` block) so the code
 * block does not briefly grow a bogus line and then collapse a frame later.
 */
export function withholdPartialClosingFence(text: string): string {
  if (text.length === 0) return text;
  // `UNFINISHED_FENCE_RUN` requires the final character to be `` ` `` or `~`.
  const lastCode = text.charCodeAt(text.length - 1);
  if (lastCode !== 96 && lastCode !== 126) return text;

  const lineStart = text.lastIndexOf("\n") + 1;
  if (lineStart === 0) return text;
  const lastLineText = text.slice(lineStart);
  const runMatch = UNFINISHED_FENCE_RUN.exec(lastLineText);
  if (!runMatch) return text;
  const run = runMatch[1];

  // Jump across fence markers (` ``` ` / `~~~`) before `lineStart` instead of
  // splitting the entire prefix into lines.
  let openFence: { char: "`" | "~"; len: number; indentMax: number } | null = null;
  let pos = 0;
  let nextTick = text.indexOf("```", 0);
  if (nextTick >= lineStart) nextTick = -1;
  let nextTilde = text.indexOf("~~~", 0);
  if (nextTilde >= lineStart) nextTilde = -1;

  while (pos < lineStart) {
    let hit: number;
    if (openFence === null) {
      if (nextTick < 0 && nextTilde < 0) break;
      hit = nextTick < 0 ? nextTilde : nextTilde < 0 ? nextTick : Math.min(nextTick, nextTilde);
    } else {
      hit = openFence.char === "`" ? nextTick : nextTilde;
      if (hit < 0) break;
    }

    const ls = hit === 0 ? 0 : text.lastIndexOf("\n", hit - 1) + 1;
    const nl = text.indexOf("\n", hit);
    const le = nl > ls && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const line = text.slice(ls, le);
    pos = nl + 1;

    if (nextTick >= 0 && nextTick < pos) {
      nextTick = pos < lineStart ? text.indexOf("```", pos) : -1;
      if (nextTick >= lineStart) nextTick = -1;
    }
    if (nextTilde >= 0 && nextTilde < pos) {
      nextTilde = pos < lineStart ? text.indexOf("~~~", pos) : -1;
      if (nextTilde >= lineStart) nextTilde = -1;
    }

    if (openFence === null) {
      // Skip 4-space indented code blocks (not fenced openers).
      if (/^(?: {4}|\t)/.test(line)) continue;
      const openMatch = FENCE_OPENER.exec(line);
      if (!openMatch) continue;
      const fence = openMatch[2];
      const info = openMatch[3];
      const ch = fence[0] as "`" | "~";
      // CommonMark: backtick info strings cannot contain backticks.
      if (ch === "`" && info.includes("`")) continue;
      const listPrefix = line.slice(0, line.indexOf(fence));
      openFence = { char: ch, len: fence.length, indentMax: listPrefix.length + 3 };
    } else {
      const stripped = line.replace(/^[ \t]+/, "");
      const leadingSpaces = line.length - stripped.length;
      if (
        leadingSpaces <= openFence.indentMax &&
        stripped.length >= openFence.len &&
        stripped[0] === openFence.char
      ) {
        let count = 0;
        while (count < stripped.length && stripped[count] === openFence.char) count++;
        if (count >= openFence.len && /^[ \t]*$/.test(stripped.slice(count))) {
          openFence = null;
        }
      }
    }
  }

  if (!openFence) return text;
  if (run[0] !== openFence.char || run.length >= openFence.len) return text;
  const leading = lastLineText.length - lastLineText.replace(/^[ \t]+/, "").length;
  if (leading > openFence.indentMax) return text;
  return text.slice(0, lineStart);
}

/**
 * Compute the exact visible slice to paint on this frame.
 */
export function visibleRevealedText(
  state: TextRevealState,
  options?: { streaming?: boolean },
): string {
  if (state.revealed >= state.target.length) {
    return options?.streaming
      ? withholdPartialClosingFence(trimIncompleteTrailingCluster(state.target))
      : state.target;
  }
  return withholdPartialClosingFence(
    state.target.slice(0, clampToSafeRevealBoundary(state.target, state.revealed)),
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * React hook for 60 Hz grapheme-safe paced reveal of streaming assistant text.
 *
 * - 0 ms leading-edge flush on initial text or empty -> non-empty transition.
 * - Immediately reveals full text when `streaming` becomes `false`.
 * - Honors `prefers-reduced-motion: reduce` while still guarding incomplete
 *   trailing grapheme clusters and partial closing code fences.
 */
export function usePacedTextReveal(text: string, streaming: boolean): string {
  const supported = isTextRevealPacingSupported() && !prefersReducedMotion();
  const [state, setState] = useState<TextRevealState>(() => beginTextReveal(text));
  const stateRef = useRef<TextRevealState>(state);
  const lastFrameAtRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  stateRef.current = state;

  useEffect(() => {
    if (!streaming || !supported) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameAtRef.current = null;
      setState((prev) =>
        prev.target === text && prev.revealed >= text.length
          ? prev
          : beginTextReveal(text),
      );
      return;
    }

    setState((prev) => retargetTextReveal(prev, text));
  }, [text, streaming, supported]);

  useEffect(() => {
    if (!streaming || !supported || isTextRevealSettled(state)) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (isTextRevealSettled(state)) {
        lastFrameAtRef.current = null;
      }
      return;
    }

    if (rafRef.current !== null) return;

    const tick = (timestampMs: number) => {
      rafRef.current = null;
      const frame = nextTextRevealFrame(lastFrameAtRef.current, timestampMs);
      if (frame !== null) {
        lastFrameAtRef.current = frame.frameAtMs;
        const next = advanceTextReveal(stateRef.current, frame.elapsedMs);
        stateRef.current = next;
        setState(next);
        if (!isTextRevealSettled(next)) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          lastFrameAtRef.current = null;
        }
      } else {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [state, streaming, supported]);

  if (!streaming) return text;
  if (!supported) {
    return visibleRevealedText(beginTextReveal(text), { streaming: true });
  }
  return visibleRevealedText(state, { streaming: true });
}
