const CHUNK = 1500;

export interface ChunkStreamState {
  text: string;
  settled: string[];
  start: number;
  scanIndex: number;
  fences: number;
  lastBreak: number;
  /** Offset past the newline pair that triggered the latest settled chunk, for tail-shrink resume. */
  settledAt?: number;
  /** Cached chunks array for identical-string short-circuiting. */
  chunks?: string[];
}

/**
 * Incrementally advance `state` as `text` grows by appended deltas, scanning
 * only newly added bytes (O(delta)) instead of re-scanning from 0 (O(L²)).
 */
export function chunkStreamIncremental(text: string, prev: ChunkStreamState | null): { chunks: string[]; state: ChunkStreamState } {
  if (prev !== null && text === prev.text) {
    const chunks = prev.chunks ?? [...prev.settled, text.slice(prev.start)];
    return { chunks, state: prev };
  }
  if (text.length < CHUNK) {
    const chunks = [text];
    return {
      chunks,
      state: { text, settled: [], start: 0, scanIndex: 0, fences: 0, lastBreak: -1, settledAt: 0, chunks },
    };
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
  let fences = canResumeAppend ? prev.fences : 0;
  let lastBreak = canResumeAppend ? prev.lastBreak : -1;
  let settledAt = canResumeAppend || canResumeSettled ? (prev.settledAt ?? 0) : 0;
  // Re-check up to 2 chars before previous end in case a ``` fence or \n\n straddled a delta boundary.
  // On tail-shrink resume, step 1 char before `start` so a triple newline spanning `start` updates `lastBreak`.
  let i = canResumeAppend ? Math.max(start, prev.scanIndex) : canResumeSettled ? Math.max(0, start - 1) : 0;
  const limit = text.length;
  for (; i < limit; i++) {
    const code = text.charCodeAt(i);
    if (code === 96 && i + 2 < limit && text.charCodeAt(i + 1) === 96 && text.charCodeAt(i + 2) === 96) {
      fences++;
      i += 2;
      continue;
    }
    if (code === 10 && fences % 2 === 0) {
      // If `\n` is the very last byte of the current streaming delta, hold scanIndex
      // here so a `\n` arriving in the next delta still sees a `\n\n` paragraph break.
      if (i + 1 === limit) break;
      const para = text.charCodeAt(i + 1) === 10;
      if (para || i - start > CHUNK * 2) lastBreak = i + (para ? 2 : 1);
      if (i - start >= CHUNK && lastBreak > start) {
        if (!settledOwned) {
          settled = settled.slice();
          settledOwned = true;
        }
        settled.push(text.slice(start, lastBreak));
        start = lastBreak;
        settledAt = Math.max(start, i + 2);
      }
    }
  }
  // Hold scanIndex back by up to 2 chars if the tail ends with ` or `` (possible split fence).
  let nextScan = i;
  if (nextScan === limit && limit > start && text.charCodeAt(limit - 1) === 96) {
    nextScan = Math.max(start, limit - 2);
  }
  const chunks = [...settled, text.slice(start)];
  return {
    chunks,
    state: { text, settled, start, scanIndex: nextScan, fences, lastBreak, settledAt, chunks },
  };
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

