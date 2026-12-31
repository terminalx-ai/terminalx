import type { Row, ScreenModes } from "./screen";

const textOf = (row: Row) => row.spans.map((span) => span.text).join("").trimEnd();
/** Rows that must stay put, at least, for a change to be a scroll rather than a new screen. */
const MIN_KEPT = 3;
/** The share of the compared rows that must stay put. */
const KEPT_SHARE = 0.6;

/**
 * Escape sequences that can redraw a screen in place (cursor positioning, cursor up,
 * erase display, scroll region, full reset, or alternate-screen mode switch). Plain
 * text and SGR colour codes only scroll normally into xterm's own scrollback buffer.
 */
const IN_PLACE_REDRAW_RE = /\x1b(?:\[[0-9;?]*[HfAFJdsur]|[78Mc])/;
const ENTER_ALTERNATE_RE = /\x1b\[\?(?:1049|1047|47)h/g;
const LEAVE_ALTERNATE_RE = /\x1b\[\?(?:1049|1047|47)l/g;
const FRAME_BOUNDARY_RE = /\x1b\[(?:H|1;1H|2J)/g;

/** Minimal terminal session interface required by `replayTerminalScrollback`. */
export interface ReplayableTerminalSession {
  readonly cols: number;
  readonly rows: number;
  writeOutput(data: string, reset?: boolean): Promise<void>;
  modes(): Pick<ScreenModes, "alternate">;
  hasHistory(): boolean;
  viewport(): Row[];
}

/**
 * How many rows a screen moved up between two draws: by how far the rows of
 * the first reappear, higher, in the second (`prev[d + i]` is `next[i]` for
 * most of them, a footer that stays put set aside first). 0 when it did not
 * move, or when it is a screen drawn anew.
 */
export function scrolledOff(prev: string[], next: string[]): number {
  // A footer that stays put (a prompt box, a status line) is no part of what scrolls: it is set aside.
  let n = Math.min(prev.length, next.length);
  while (n > 0 && prev[n - 1] === next[n - 1]) n -= 1;
  if (n <= MIN_KEPT) return 0;

  // Precompute blank-row flags once in O(R) instead of calling `.trim()` O(R^2) times.
  const prevBlank = new Uint8Array(n);
  const nextBlank = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    prevBlank[i] = prev[i]!.trim().length === 0 ? 1 : 0;
    nextBlank[i] = next[i]!.trim().length === 0 ? 1 : 0;
  }

  const kept = (d: number, minToBeat: number) => {
    let compared = 0;
    let same = 0;
    const limit = n - d;
    for (let i = 0; i < limit; i += 1) {
      if (prevBlank[i + d] && nextBlank[i]) continue;
      compared += 1;
      if (prev[i + d] === next[i]) same += 1;
      // Early exit when even matching every remaining row cannot beat `minToBeat`.
      if (minToBeat > 0 && same + (limit - 1 - i) <= minToBeat) return 0;
    }
    return same >= MIN_KEPT && same / Math.max(compared, 1) >= KEPT_SHARE ? same : 0;
  };
  const still = kept(0, 0);
  let best = 0;
  let bestKept = still;
  for (let d = 1; d < n - MIN_KEPT && n - d > bestKept; d += 1) {
    const score = kept(d, bestKept);
    if (score > bestKept) { best = d; bestKept = score; }
  }
  return best;
}

/**
 * Replays retained terminal scrollback without unnecessary 2 KB chunking or
 * redundant `viewport()` / `ScreenHistory.observe()` work:
 * - Native `libghostty-vt` sessions and plain scrolling output (no in-place redraw
 *   escapes) are written in a single `writeOutput` call.
 * - Alternate-screen spans jump straight to the matching leave-alternate sequence
 *   (or end of buffer) in one write because alternate screens have no scrollback.
 * - Once a normal screen builds xterm scrollback (`hasHistory()`) and no clear/reset
 *   follows, the rest of the buffer flushes in one write.
 * - Normal-screen in-place redraw TUIs (e.g. Claude Code) step across screen-sized
 *   frame boundaries so `ScreenHistory.observe` captures scrolled-off rows cleanly.
 */
export async function replayTerminalScrollback(
  session: ReplayableTerminalSession,
  retained: string,
  history: ScreenHistory,
  options: { useNativeDirect?: boolean; replayPiece?: number; isActive?: () => boolean } = {},
): Promise<void> {
  const { useNativeDirect = false, replayPiece = 2048, isActive } = options;
  if (retained.length === 0) {
    await session.writeOutput("", true);
    return;
  }
  if (useNativeDirect) {
    await session.writeOutput(retained, true);
    return;
  }

  // Fast path: plain output / ANSI colours with no cursor-repositioning or alternate-screen escapes.
  if (retained.indexOf("\x1b") === -1 || !IN_PLACE_REDRAW_RE.test(retained)) {
    await session.writeOutput(retained, true);
    if (isActive && !isActive()) return;
    if (!session.modes().alternate && !session.hasHistory()) {
      history.observe(session.viewport());
    }
    return;
  }

  const total = retained.length;
  const frameStride = Math.max(replayPiece, Math.min(16_384, session.cols * session.rows * 2));
  const frameSnapWindow = Math.min(8_192, frameStride);
  let at = 0;

  while (at < total) {
    if (isActive && !isActive()) return;
    const isFirst = at === 0;
    let end: number;

    ENTER_ALTERNATE_RE.lastIndex = at;
    const nextEnterAlt = ENTER_ALTERNATE_RE.exec(retained);
    const startsInAlternate = isFirst
      ? Boolean(nextEnterAlt && nextEnterAlt.index < Math.min(total, 64))
      : session.modes().alternate || Boolean(nextEnterAlt && nextEnterAlt.index === at);

    if (startsInAlternate) {
      LEAVE_ALTERNATE_RE.lastIndex = at;
      const leave = LEAVE_ALTERNATE_RE.exec(retained);
      end = leave ? leave.index + leave[0].length : total;
    } else if (!isFirst && session.hasHistory()
      && retained.indexOf("\x1b[3J", at) === -1
      && retained.indexOf("\x1bc", at) === -1) {
      // xterm owns scrollback history and no reset/clear-scrollback follows.
      end = total;
    } else {
      const target = Math.min(total, at + frameStride);
      end = target;
      if (isFirst && total > 32) {
        // Capture the very first frame before later frames overwrite row 0.
        FRAME_BOUNDARY_RE.lastIndex = at + 32;
        const firstBoundary = FRAME_BOUNDARY_RE.exec(retained);
        if (firstBoundary && firstBoundary.index > at && firstBoundary.index <= target + frameSnapWindow) {
          end = firstBoundary.index;
        }
      } else if (target < total) {
        // Prefer splitting on a frame redraw boundary so `ScreenHistory` observes complete frames.
        FRAME_BOUNDARY_RE.lastIndex = target;
        const boundary = FRAME_BOUNDARY_RE.exec(retained);
        if (boundary && boundary.index > at && boundary.index <= target + frameSnapWindow) {
          end = boundary.index;
        }
      }
      // Stop right before an alternate-screen entry so normal-screen rows are observed first,
      // then the entire alternate-screen span flushes in one write on the next iteration.
      if (nextEnterAlt && nextEnterAlt.index > at && nextEnterAlt.index < end) {
        end = nextEnterAlt.index;
      }
    }

    await session.writeOutput(retained.slice(at, end), isFirst);
    at = end;
    if (isActive && !isActive()) return;
    // Leaving an alternate-screen span only restores the previous normal screen; skip redundant observe.
    if (!startsInAlternate && !session.modes().alternate && !session.hasHistory()) {
      history.observe(session.viewport());
    }
  }
}

/**
 * The history of a program that redraws its screen in place, as Claude Code
 * does: no terminal keeps one for it, so what moves off the top of its screen
 * is kept here, oldest first, up to `limit` rows.
 */
export class ScreenHistory {
  private kept: Row[] = [];
  private last: { texts: string[]; rows: Row[] } | null = null;
  private count = 0;

  constructor(private readonly limit = 5000) {}

  /** Sees the screen as it is now; rows that moved off its top since the last look are kept. */
  observe(rows: Row[]) {
    const texts = rows.map(textOf);
    const moved = this.last ? scrolledOff(this.last.texts, texts) : 0;
    for (let i = 0; i < moved; i++) this.kept.push({ ...this.last!.rows[i], key: `history:${this.count++}` });
    if (this.kept.length > this.limit) this.kept.splice(0, this.kept.length - this.limit);
    this.last = { texts, rows };
  }

  get rows(): Row[] { return this.kept; }
}
