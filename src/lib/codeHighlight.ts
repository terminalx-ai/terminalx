import { useEffect } from "react";
import type { CodeHighlighterPlugin, HighlightOptions, HighlightResult } from "@streamdown/code";

type Line = HighlightResult["tokens"][number];
type Asked = { code: string; show?: (result: HighlightResult) => void };

/** One block of code, from its first line to its last while an answer is being written. */
interface Block {
  kind: string;
  /** The newest text asked for; every earlier one is a beginning of it. */
  latest: string;
  /** What is shown. `partly`: more colours are on their way. */
  done?: { code: string; result: HighlightResult; partly: boolean };
  /** The lines that are finished, and what has to be read before the next one (see `leadFor`). */
  finished: Line[];
  lead: string[];
  asked: Asked[];
  run?: { startedAt: number };
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Coloured code kept for blocks drawn again, in characters: its colours take some forty times that in bytes. A single
 * block longer than this stays plain.
 */
export const MAX_KEPT_CODE = 500_000;
/** Also cap block count so thousands of short snippets cannot accumulate unboundedly under `MAX_KEPT_CODE`. */
export const MAX_KEPT_BLOCKS = 256;
/** What is coloured in one go. The window stands still meanwhile, for up to 1.5 ms a line. */
export const PIECE_LINES = 50;
export const PIECE_CODE = 10_000;
/** How long the small steps between two pieces may keep the window. */
const TURN_MS = 12;
/** The most lines read again before a piece. */
export const LEAD_LINES = 150;
/** A block of more lines is drawn in parts (`LinkedCode`) and shows each piece as it comes, any other its colours in one go. */
export const LONG_LINES = 400;
/** A block being written is coloured again after this long, or after five times what the last colouring took. */
export const RECOLOUR_MS = 120;
const MAX_RECOLOUR_MS = 3_000;
/** The library says nothing when a colouring fails; after this long it is asked again. */
const GIVEN_UP_MS = 10_000;

const plain = (content: string): Line => (content ? [{ content, color: "inherit", offset: 0 }] : []);
export const linesOf = (code: string) => code.split(/\r?\n/);

/** Where a piece from line `at` ends: before a line at the left edge after an empty one, if there is one. */
function pieceEnd(lines: string[], at: number): number {
  let end = at;
  for (let size = 0; end < lines.length && end - at < PIECE_LINES && (size += lines[end].length) <= PIECE_CODE;) end++;
  if (end < lines.length) for (let i = end; i > at + PIECE_LINES / 2; i--) if (!lines[i - 1].trim() && /^\S/.test(lines[i])) return i;
  return end;
}

/** The lines that enclose line `at`, by their indentation. One that begins with a bracket closing needs the line it belongs to as well. */
function enclosing(lines: string[], at: number): string[] {
  const width = (line: string) => line.search(/\S/) + (/^\s*[\])}>]/.test(line) ? 1 : 0);
  const next = lines.slice(at).find((line) => line.trim());
  const found: string[] = [];
  let inside = next ? width(next) : 0;
  for (let i = at - 1; i >= 0 && inside > 0; i--) {
    if (!lines[i].trim() || lines[i].search(/\S/) >= inside) continue;
    found.unshift(lines[i]);
    inside = width(lines[i]);
  }
  return found.slice(-LEAD_LINES);
}

/** Whether the highlighter ended both in the same place, say in a comment inside a function. */
function sameEnd(a: HighlightResult, b: HighlightResult): boolean {
  const [one, other] = [a, b].map((result) => result.grammarState?.getInternalStack());
  return !!one && !!other && one.equals(other);
}

/** A coloured line for `content`, which begins as it does or is its beginning: what is not coloured yet is plain. */
function fitted(line: Line, content: string): Line {
  const fit: Line = [];
  let at = 0;
  for (const token of line) {
    if (at >= content.length) break;
    fit.push(at + token.content.length <= content.length ? token : { ...token, content: content.slice(at) });
    at += token.content.length;
  }
  return at < content.length ? [...fit, ...plain(content.slice(at))] : fit;
}

/** The colours of `done` on `code`, where one is the beginning of the other. The words are always those of `code`. */
export function coloured(done: { code: string; result: HighlightResult }, code: string): HighlightResult {
  if (done.code === code) return done.result;
  const lines = linesOf(code);
  const same = Math.min(lines.length, done.result.tokens.length) - 1;
  return {
    ...done.result,
    tokens: lines.map((content, i) => (i < same ? done.result.tokens[i] : i === same ? fitted(done.result.tokens[i], content) : plain(content))),
  };
}

/** One count for all: the library has a single store behind every plugin, and does not answer for what it finds there. */
let calls = 0;
const stores = new Set<(code: string) => void>();
const onScreen = new Map<string, number>();

/** Colour nothing more of a block; asked for again, it goes on from there. */
export const stopColouring = (code: string) => stores.forEach((stop) => stop(code));

/** Beside a block of code: its colouring stops when it leaves the screen everywhere. */
export function StopsColouring({ code }: { code: string }) {
  useEffect(() => {
    onScreen.set(code, (onScreen.get(code) ?? 0) + 1);
    return () => {
      const left = onScreen.get(code)! - 1;
      if (left) onScreen.set(code, left);
      else onScreen.delete(code);
      // Not at once: a block drawn elsewhere, or anew, comes in the same go.
      setTimeout(() => { if (!onScreen.has(code)) stopColouring(code); });
    };
  }, [code]);
  return null;
}

/**
 * `base` with a store of its own. The library's own store tells two blocks
 * apart by their length and their first and last hundred characters, so one
 * that differs in the middle was drawn with the words of the other, and it
 * keeps every state of a block being written for good. Here a block is its
 * whole text, what is kept has a limit, and a block being written shows each
 * new line at once and is coloured now and then.
 *
 * A block is coloured piece by piece, with the window free in between. The
 * highlighter begins each piece anew, so it is first given a few lines that
 * bring it to where it ended the one before.
 */
export function withOwnStore(base: CodeHighlighterPlugin): CodeHighlighterPlugin {
  /** Least recently asked for first. */
  let blocks: Block[] = [];

  const colour = (lines: string[], options: HighlightOptions) => new Promise<HighlightResult>((resolve) => {
    let settled = false;
    const finish = (kept: HighlightResult) => {
      if (settled) return;
      settled = true;
      const result = { ...kept, tokens: kept.tokens.slice(0, -1) };
      // Clear retained payloads on the library's cached object so even its bounded LRU entries stay empty.
      kept.tokens.length = 0;
      kept.tokens = [];
      kept.grammarState = undefined;
      resolve(result);
    };
    // A last line of its own makes each call a new one to the library's store. It changes no line before it.
    const sync = base.highlight({ ...options, code: `${lines.join("\n")}\n${++calls}` }, finish);
    if (sync) finish(sync);
  });

  const run = async (block: Block, options: HighlightOptions) => {
    const code = block.latest, lines = linesOf(code), me = { startedAt: performance.now() };
    block.run = me;
    let turnAt = me.startedAt;
    /** The window's turn, after what is shown or a good while of work: each one waits for a frame. False when the block was stopped or begun again meanwhile. */
    const pause = async (shown: boolean) => {
      if (shown || performance.now() - turnAt > TURN_MS) {
        await new Promise((go) => setTimeout(go));
        turnAt = performance.now();
      }
      return block.run === me;
    };
    for (let at = block.finished.length; at < lines.length;) {
      const end = pieceEnd(lines, at);
      if (end === at) {
        // A line too long to be coloured in one go. The last one may still grow, so it is not finished.
        if (at === lines.length - 1) break;
        block.finished.push(plain(lines[at++]));
        continue;
      }
      const piece = await colour([...block.lead, ...lines.slice(at, end)], options);
      if (block.run !== me) return;
      const tokens = piece.tokens.slice(block.lead.length);
      const last = end === lines.length;
      const lead0 = block.lead, before = [...lead0, ...lines.slice(at, end)];
      if (!last) {
        block.finished.push(...tokens);
        // Stopped from here on, it goes on with these.
        block.lead = before.slice(-LEAD_LINES);
      }
      if (last || lines.length > LONG_LINES) {
        // What was coloured before it grew keeps its colours until its turn comes again.
        const rest = last ? { tokens } : { tokens: coloured(block.done ?? { code: "", result: { tokens: [[]] } }, code).tokens.slice(end) };
        show(block, { code, result: { ...piece, grammarState: undefined, tokens: [...block.finished, ...rest.tokens] }, partly: !last });
      }
      at = end;
      if (last) break;
      if (!await pause(true)) return;
      let lead: string[] | undefined;
      for (const some of piece.grammarState ? [[], enclosing(lines, end), lead0] : []) {
        const tried = await colour(some, options);
        if (!await pause(false)) return;
        if (sameEnd(tried, piece)) { lead = some; break; }
      }
      // The piece itself always leads there. Only where even that is too long can a colour be another than in one go.
      if (lead) block.lead = lead;
      me.startedAt = performance.now();
    }
    if (block.done?.code !== code || block.done.partly) show(block, { code, result: { ...block.done?.result, grammarState: undefined, tokens: [...block.finished, ...lines.slice(block.finished.length).map(plain)] }, partly: false });
    block.run = undefined;
    const took = performance.now() - me.startedAt;
    block.timer = setTimeout(() => {
      block.timer = undefined;
      if (block.latest !== code) void run(block, options);
    }, Math.min(MAX_RECOLOUR_MS, Math.max(RECOLOUR_MS, took * 5)));
  };

  const show = (block: Block, done: NonNullable<Block["done"]>) => {
    block.done = done;
    const asked = block.asked;
    if (!done.partly) block.asked = asked.filter((one) => one.code.length > done.code.length);
    // The newest last: that is what stays on screen. Of what is still being coloured only that one is shown: a block
    // being written asks again with each new word, and to answer every one of them took the window's whole time.
    for (const one of done.partly ? asked.slice(-1) : asked) one.show?.(coloured(done, one.code));
  };

  const drop = () => {
    let kept = 0;
    blocks = blocks.reduceRight<Block[]>((list, block) => {
      kept += block.latest.length;
      if (!list.length || (kept <= MAX_KEPT_CODE && list.length < MAX_KEPT_BLOCKS) || block.asked.length) list.unshift(block);
      return list;
    }, []);
  };

  stores.add((code) => {
    for (const block of blocks) {
      if (block.latest.trimEnd() !== code.trimEnd()) continue;
      // A shorter block that begins like this one shares its colouring, and may still be on the screen.
      block.asked = block.asked.filter((one) => one.code.trimEnd() !== code.trimEnd() && onScreen.has(one.code.trimEnd()));
      if (block.asked.length) continue;
      clearTimeout(block.timer);
      block.run = block.timer = undefined;
    }
  });

  return {
    ...base,
    highlight(options, callback) {
      const { code } = options;
      const kind = [options.language, ...options.themes.map((theme) => (typeof theme === "string" ? theme : theme.name))].join("\n");
      const block = blocks.find((one) => one.kind === kind && one.done?.code === code)
        ?? [...blocks].reverse().find((one) => one.kind === kind && one.latest !== "" && code.startsWith(one.latest))
        ?? { kind, latest: code, asked: [], finished: [], lead: [] };
      blocks = [...blocks.filter((one) => one !== block), block];
      if (block.done?.code === code && !block.done.partly) return block.done.result;
      if (code.length > MAX_KEPT_CODE) {
        // The block as it was before it grew so long stays as it is, for its colours.
        blocks = blocks.filter((one) => one !== block || !!one.done || one.asked.length > 0);
        return block.done ? coloured(block.done, code) : { tokens: linesOf(code).map(plain) };
      }
      // Another view may already have asked for more of it.
      if (code.length > block.latest.length) block.latest = code;
      block.asked.push({ code, show: callback });
      drop();
      const stuck = block.run && performance.now() - block.run.startedAt > GIVEN_UP_MS;
      if (stuck || (!block.run && block.timer === undefined)) void run(block, options);
      return block.done ? coloured(block.done, code) : null;
    },
  };
}
