const CHUNK = 1500;

export interface ChunkStreamState {
  text: string;
  settled: string[];
  start: number;
  scanIndex: number;
  fences: number;
  lastBreak: number;
}

/**
 * Incrementally advance `state` as `text` grows by appended deltas, scanning
 * only newly added bytes (O(delta)) instead of re-scanning from 0 (O(L²)).
 */
export function chunkStreamIncremental(text: string, prev: ChunkStreamState | null): { chunks: string[]; state: ChunkStreamState } {
  if (text.length < CHUNK) {
    return {
      chunks: [text],
      state: { text, settled: [], start: 0, scanIndex: 0, fences: 0, lastBreak: -1 },
    };
  }
  const canResume = prev !== null && text.length >= prev.text.length && text.startsWith(prev.text);
  const settled = canResume ? prev.settled.slice() : [];
  let start = canResume ? prev.start : 0;
  let fences = canResume ? prev.fences : 0;
  let lastBreak = canResume ? prev.lastBreak : -1;
  // Re-check up to 2 chars before previous end in case a ``` fence or \n\n straddled a delta boundary.
  let i = canResume ? Math.max(start, prev.scanIndex) : 0;
  const limit = text.length;
  for (; i < limit; i++) {
    if (text.charCodeAt(i) === 96 && text.startsWith("```", i)) {
      fences++;
      i += 2;
      continue;
    }
    if (text.charCodeAt(i) === 10 && fences % 2 === 0) {
      // If `\n` is the very last byte of the current streaming delta, hold scanIndex
      // here so a `\n` arriving in the next delta still sees a `\n\n` paragraph break.
      if (i + 1 === limit) break;
      const para = text.charCodeAt(i + 1) === 10;
      if (para || i - start > CHUNK * 2) lastBreak = i + (para ? 2 : 1);
      if (i - start >= CHUNK && lastBreak > start) {
        settled.push(text.slice(start, lastBreak));
        start = lastBreak;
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
    state: { text, settled, start, scanIndex: nextScan, fences, lastBreak },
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

