/**
 * Grapheme-safe 60 Hz paced text reveal for streaming assistant responses.
 *
 * Adapted and modified for TerminalX Mobile from Paseo's Apache-2.0 paced
 * streaming reveal design (`getpaseo/paseo`, see THIRD-PARTY-NOTICES.md).
 * Re-implemented for TerminalX mobile with pure fence-state tracking and a
 * React 60 Hz requestAnimationFrame hook.
 */
import { useEffect, useState } from "react";

/** Backlog is drained smoothly over this horizon (ms). */
export const TEXT_REVEAL_HORIZON_MS = 150;

/** Cap reveal commits to 60 Hz even on 120 Hz ProMotion displays. */
export const TEXT_REVEAL_FRAME_INTERVAL_MS = 1000 / 60;

/** Clamp single-frame elapsed time so background stalls do not cause huge jumps. */
const MAX_ELAPSED_MS = 250;
const ZERO_WIDTH_JOINER = 0x200d;

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Returns whether this JS runtime supports Intl.Segmenter grapheme pacing. */
export function isTextRevealPacingSupported(): boolean {
  return graphemeSegmenter !== null;
}

/**
 * Characters to reveal on one frame. Proportional to the backlog so bursts
 * catch up smoothly, with a 1-character floor so the tail always completes.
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

/**
 * Pulls a cut index back to a safe grapheme cluster boundary so a multi-unit
 * emoji, ZWJ sequence, or combining character is never sliced mid-cluster.
 */
export function clampToSafeRevealBoundary(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;

  if (graphemeSegmenter) {
    const segment = graphemeSegmenter.segment(text).containing(index);
    return segment?.index ?? 0;
  }

  // Fallback when Intl.Segmenter is absent: avoid splitting a UTF-16 surrogate pair.
  const prev = text.charCodeAt(index - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) return index - 1;
  return index;
}

export interface TextRevealFrame {
  elapsedMs: number;
  frameAtMs: number;
}

/**
 * Throttles frame commits to 60 Hz while preserving fractional timing remainder.
 */
export function nextTextRevealFrame(
  previousFrameAtMs: number | null,
  timestampMs: number,
): TextRevealFrame | null {
  const elapsedMs =
    previousFrameAtMs === null ? TEXT_REVEAL_FRAME_INTERVAL_MS : timestampMs - previousFrameAtMs;
  if (elapsedMs < TEXT_REVEAL_FRAME_INTERVAL_MS) return null;
  return {
    elapsedMs,
    frameAtMs: timestampMs - (elapsedMs % TEXT_REVEAL_FRAME_INTERVAL_MS),
  };
}

export interface TextRevealState {
  /** Full text received so far. */
  readonly target: string;
  /** Monotonic revealed character cursor within the current message. */
  readonly revealed: number;
}

/** Initial state reveals existing text immediately; only subsequent growth is paced. */
export function beginTextReveal(text: string): TextRevealState {
  return { target: text, revealed: text.length };
}

/** Points the reveal state at newly arrived text while keeping the reveal cursor monotonic. */
export function retargetTextReveal(state: TextRevealState, text: string): TextRevealState {
  if (state.target === text) return state;
  return { target: text, revealed: Math.min(state.revealed, text.length) };
}

/** Advances the reveal cursor by one frame's worth of characters. */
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

/** Flushes all remaining characters immediately when streaming completes. */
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
    if (codePoint === undefined || codePoint < 0x1f1e6 || codePoint > 0x1f1ff) break;
    count += 1;
    cursor -= 2;
  }
  return count;
}

function trimIncompleteTrailingCluster(text: string): string {
  if (text.length === 0) return text;
  const lastUnit = text.charCodeAt(text.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) return text.slice(0, -1);
  if (lastUnit === ZERO_WIDTH_JOINER) return text.slice(0, -1);
  if (countTrailingRegionalIndicators(text) % 2 === 1) return text.slice(0, -2);
  return text;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const UNFINISHED_FENCE_RUN = /^ {0,3}(`+|~+)$/;

/**
 * Holds back a partial closing fence line (e.g., `` ` `` or `` `` ``) while
 * inside an open fenced code block so layout does not jump back and forth.
 */
export function withholdPartialClosingFence(text: string): string {
  const lineStart = text.lastIndexOf("\n") + 1;
  if (lineStart === 0) return text;
  const tail = text.slice(lineStart);
  const run = UNFINISHED_FENCE_RUN.exec(tail)?.[1];
  if (!run) return text;

  // Scan prior lines to determine whether a fenced code block is currently open.
  const priorLines = text.slice(0, lineStart - 1).split("\n");
  let openChar: "`" | "~" | null = null;
  let openLen = 0;

  for (const line of priorLines) {
    if (openChar === null) {
      const match = FENCE_OPEN_RE.exec(line);
      if (match) {
        const marker = match[1];
        const char = marker[0] as "`" | "~";
        // Backtick info strings cannot contain backticks (CommonMark §4.5).
        const rest = line.slice(match[0].length);
        if (char === "`" && rest.includes("`")) continue;
        openChar = char;
        openLen = marker.length;
      }
    } else {
      const closeMatch = /^ {0,3}(`+|~+) *$/.exec(line);
      if (closeMatch && closeMatch[1][0] === openChar && closeMatch[1].length >= openLen) {
        openChar = null;
        openLen = 0;
      }
    }
  }

  if (openChar === null || openChar !== run[0] || run.length >= openLen) {
    return text;
  }
  return text.slice(0, lineStart);
}

/**
 * Returns the exact substring safe to paint on the current frame.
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

/**
 * React hook that smoothly reveals streaming text at 60 Hz on grapheme
 * boundaries, flushing immediately when `streaming` becomes `false`.
 */
export function useStreamingTextReveal(text: string, streaming = false): string {
  const [state, setState] = useState<TextRevealState>(() => beginTextReveal(text));
  const canPace = streaming && isTextRevealPacingSupported() && typeof requestAnimationFrame === "function";
  const effectiveState = canPace ? retargetTextReveal(state, text) : beginTextReveal(text);
  const needsAdvance = canPace && !isTextRevealSettled(effectiveState);

  useEffect(() => {
    if (!needsAdvance) return;

    let rafId: number | null = null;
    let previousFrameAtMs: number | null = null;

    const tick = (timestampMs: number) => {
      const frame = nextTextRevealFrame(previousFrameAtMs, timestampMs);
      let keepRunning = true;
      if (frame) {
        previousFrameAtMs = frame.frameAtMs;
        setState((prev) => {
          const next = advanceTextReveal(retargetTextReveal(prev, text), frame.elapsedMs);
          if (isTextRevealSettled(next)) keepRunning = false;
          return next;
        });
      }
      if (keepRunning) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
    };
  }, [needsAdvance, text]);

  return visibleRevealedText(effectiveState, { streaming });
}
