/** One run of a word-level comparison. */
export interface WordDiffPart {
  kind: "same" | "add" | "remove";
  text: string;
}

/** One unchanged run or one reviewable change hunk (removal + addition grouped together). */
export type DiffSegment =
  | { kind: "same"; text: string }
  | { kind: "change"; id: number; removed: string; added: string };

/** Past this many changed words on a side, the middle is shown as one replacement. */
const MAX_COMPARED_TOKENS = 2000;

/**
 * Cap the edit distance explored by Myers so completely dissimilar long lines
 * fall back to a single replacement in bounded time and linear memory.
 */
const MAX_EDIT_DISTANCE = 1024;

/** Words (with their apostrophes and hyphens), whitespace runs, and single other characters. */
export function wordTokens(text: string): string[] {
  return text.match(/\s+|[\p{L}\p{M}\p{N}_]+(?:['’-][\p{L}\p{M}\p{N}_]+)*|[\s\S]/gu) ?? [];
}

class PartBuilder {
  readonly parts: WordDiffPart[] = [];
  private removed = "";
  private added = "";

  remove(text: string) {
    if (text) this.removed += text;
  }

  add(text: string) {
    if (text) this.added += text;
  }

  same(text: string) {
    if (!text) return;
    this.flushChanges();
    const last = this.parts[this.parts.length - 1];
    if (last?.kind === "same") last.text += text;
    else this.parts.push({ kind: "same", text });
  }

  private flushChanges() {
    if (this.removed) {
      this.parts.push({ kind: "remove", text: this.removed });
      this.removed = "";
    }
    if (this.added) {
      this.parts.push({ kind: "add", text: this.added });
      this.added = "";
    }
  }

  finish(): WordDiffPart[] {
    this.flushChanges();
    return this.parts;
  }
}

interface MiddleSnake {
  xStart: number;
  yStart: number;
  xEnd: number;
  yEnd: number;
}

/**
 * Finds the middle snake of a shortest edit script between `a[aStart..aStart+n)` and
 * `b[bStart..bStart+m)` using Myers' linear-space bidirectional O((N+M)·D) search.
 * Returns `null` when the minimal edit distance exceeds `2 * maxHalfD`.
 */
function findMiddleSnake(
  a: readonly string[],
  b: readonly string[],
  aStart: number,
  n: number,
  bStart: number,
  m: number,
  vf: Int32Array,
  vb: Int32Array,
  maxHalfD: number,
): MiddleSnake | null {
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const limit = Math.min(Math.ceil((n + m) / 2), maxHalfD);
  const offset = limit + 1;
  vf[offset + 1] = 0;
  vb[offset + 1] = 0;

  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && vf[offset + k - 1] < vf[offset + k + 1])) {
        x = vf[offset + k + 1];
      } else {
        x = vf[offset + k - 1] + 1;
      }
      let y = x - k;
      const xStart = x;
      const yStart = y;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
      }
      vf[offset + k] = x;
      if (odd) {
        const c = delta - k;
        if (c >= -(d - 1) && c <= d - 1 && x + vb[offset + c] >= n) {
          return { xStart, yStart, xEnd: x, yEnd: y };
        }
      }
    }

    for (let c = -d; c <= d; c += 2) {
      let u: number;
      if (c === -d || (c !== d && vb[offset + c - 1] < vb[offset + c + 1])) {
        u = vb[offset + c + 1];
      } else {
        u = vb[offset + c - 1] + 1;
      }
      let v = u - c;
      const uStart = u;
      const vStart = v;
      while (u < n && v < m && a[aStart + n - 1 - u] === b[bStart + m - 1 - v]) {
        u++;
        v++;
      }
      vb[offset + c] = u;
      if (!odd) {
        const k = delta - c;
        if (k >= -d && k <= d && vf[offset + k] + u >= n) {
          return { xStart: n - u, yStart: m - v, xEnd: n - uStart, yEnd: m - vStart };
        }
      }
    }
  }
  return null;
}

function diffRange(
  a: readonly string[],
  b: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  vf: Int32Array,
  vb: Int32Array,
  maxHalfD: number,
  builder: PartBuilder,
): void {
  // Trim common prefix and suffix on every recursive subproblem so base cases shrink fast.
  let prefixLen = 0;
  const maxPrefix = Math.min(aEnd - aStart, bEnd - bStart);
  while (prefixLen < maxPrefix && a[aStart + prefixLen] === b[bStart + prefixLen]) {
    prefixLen++;
  }
  if (prefixLen > 0) {
    builder.same(a.slice(aStart, aStart + prefixLen).join(""));
    aStart += prefixLen;
    bStart += prefixLen;
  }

  let suffixLen = 0;
  const maxSuffix = Math.min(aEnd - aStart, bEnd - bStart);
  while (suffixLen < maxSuffix && a[aEnd - 1 - suffixLen] === b[bEnd - 1 - suffixLen]) {
    suffixLen++;
  }
  const midAEnd = aEnd - suffixLen;
  const midBEnd = bEnd - suffixLen;
  const n = midAEnd - aStart;
  const m = midBEnd - bStart;

  if (n === 0) {
    if (m > 0) builder.add(b.slice(bStart, midBEnd).join(""));
  } else if (m === 0) {
    builder.remove(a.slice(aStart, midAEnd).join(""));
  } else {
    const snake = findMiddleSnake(a, b, aStart, n, bStart, m, vf, vb, maxHalfD);
    if (
      !snake ||
      (snake.xStart === 0 && snake.yStart === 0 && snake.xEnd === 0 && snake.yEnd === 0) ||
      (snake.xStart === n && snake.yStart === m && snake.xEnd === n && snake.yEnd === m)
    ) {
      builder.remove(a.slice(aStart, midAEnd).join(""));
      builder.add(b.slice(bStart, midBEnd).join(""));
    } else {
      if (snake.xStart > 0 || snake.yStart > 0) {
        diffRange(a, b, aStart, aStart + snake.xStart, bStart, bStart + snake.yStart, vf, vb, maxHalfD, builder);
      }
      if (snake.xEnd > snake.xStart) {
        builder.same(a.slice(aStart + snake.xStart, aStart + snake.xEnd).join(""));
      }
      if (snake.xEnd < n || snake.yEnd < m) {
        diffRange(a, b, aStart + snake.xEnd, midAEnd, bStart + snake.yEnd, midBEnd, vf, vb, maxHalfD, builder);
      }
    }
  }

  if (suffixLen > 0) {
    builder.same(a.slice(midAEnd, aEnd).join(""));
  }
}

/** What changed from `before` to `after`, word by word. Removals come before additions. */
export function wordDiff(before: string, after: string): WordDiffPart[] {
  const a = wordTokens(before);
  const b = wordTokens(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const builder = new PartBuilder();
  if (start > 0) builder.same(a.slice(0, start).join(""));
  const rows = endA - start;
  const columns = endB - start;
  if (rows > MAX_COMPARED_TOKENS || columns > MAX_COMPARED_TOKENS || rows === 0 || columns === 0) {
    if (rows > 0) builder.remove(a.slice(start, endA).join(""));
    if (columns > 0) builder.add(b.slice(start, endB).join(""));
  } else {
    // Allocate forward and reverse diagonal frontiers once and reuse them across recursive splits.
    const maxHalfD = Math.min(Math.ceil((rows + columns) / 2), MAX_EDIT_DISTANCE >> 1);
    const frontierSize = 2 * maxHalfD + 3;
    const vf = new Int32Array(frontierSize);
    const vb = new Int32Array(frontierSize);
    diffRange(a, b, start, endA, start, endB, vf, vb, maxHalfD, builder);
  }
  if (endA < a.length) builder.same(a.slice(endA).join(""));
  return builder.finish();
}

/** How many separate places a comparison changed: a replacement counts once. */
export function changeCount(parts: WordDiffPart[]): number {
  let count = 0;
  let inChange = false;
  for (const part of parts) {
    const change = part.kind !== "same";
    if (change && !inChange) count++;
    inChange = change;
  }
  return count;
}

/** Group word-diff parts into reviewable hunks with stable sequential ids. */
export function diffHunks(parts: WordDiffPart[]): DiffSegment[] {
  const segments: DiffSegment[] = [];
  let nextId = 0;
  for (const part of parts) {
    if (part.kind === "same") {
      segments.push({ kind: "same", text: part.text });
      continue;
    }
    const last = segments[segments.length - 1];
    if (last?.kind === "change") {
      if (part.kind === "remove") last.removed += part.text;
      else last.added += part.text;
    } else {
      segments.push({
        kind: "change",
        id: nextId++,
        removed: part.kind === "remove" ? part.text : "",
        added: part.kind === "add" ? part.text : "",
      });
    }
  }
  return segments;
}

/** Reconstruct the resulting text given which change hunk ids are accepted. */
export function applyDiffDecisions(segments: readonly DiffSegment[], accepted: ReadonlySet<number>): string {
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "same") out += seg.text;
    else out += accepted.has(seg.id) ? seg.added : seg.removed;
  }
  return out;
}
