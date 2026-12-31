import type { CodeHighlighterPlugin, HighlightOptions, HighlightResult } from "@streamdown/code";

type Line = HighlightResult["tokens"][number];
type Asked = { code: string; show?: (result: HighlightResult) => void };

/** One block of code, from its first line to its last while an answer is being written. */
interface Block {
  kind: string;
  /** The newest text asked for; every earlier one is a beginning of it. */
  latest: string;
  done?: { code: string; result: HighlightResult };
  asked: Asked[];
  startedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Coloured code kept for blocks drawn again, in characters: its colours take some forty times that in bytes. */
export const MAX_KEPT_CODE = 500_000;
/** A longer block stays plain: it is coloured in one go, and the window stands still meanwhile, some 0.4 ms for each line. */
export const MAX_COLOURED_LINES = 2_000;
export const MAX_COLOURED_CODE = 200_000;
/** A block being written is coloured again after this long, or after five times what the last colouring took. */
export const RECOLOUR_MS = 120;
const MAX_RECOLOUR_MS = 3_000;
/** The library says nothing when a colouring fails; after this long it is asked again. */
const GIVEN_UP_MS = 10_000;

const plain = (content: string): Line => (content ? [{ content, color: "inherit", offset: 0 }] : []);
const linesOf = (code: string) => code.split(/\r?\n/);

export function tooLongForColours(code: string): boolean {
  if (code.length > MAX_COLOURED_CODE) return true;
  let lines = 1;
  for (let at = code.indexOf("\n"); at >= 0; at = code.indexOf("\n", at + 1)) if (++lines > MAX_COLOURED_LINES) return true;
  return false;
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
function coloured(done: { code: string; result: HighlightResult }, code: string): HighlightResult {
  if (done.code === code) return done.result;
  const lines = linesOf(code);
  const same = Math.min(lines.length, done.result.tokens.length) - 1;
  return {
    ...done.result,
    tokens: lines.map((content, i) => (i < same ? done.result.tokens[i] : i === same ? fitted(done.result.tokens[i], content) : plain(content))),
  };
}

/**
 * `base` with a store of its own. The library's own store tells two blocks
 * apart by their length and their first and last hundred characters, so one
 * that differs in the middle was drawn with the words of the other, and it
 * keeps every state of a block being written for good. Here a block is its
 * whole text, what is kept has a limit, and a block being written shows each
 * new line at once and is coloured now and then.
 */
export function withOwnStore(base: CodeHighlighterPlugin): CodeHighlighterPlugin {
  /** Least recently asked for first. */
  let blocks: Block[] = [];
  let calls = 0;

  const run = (block: Block, options: HighlightOptions) => {
    const code = block.latest;
    const startedAt = performance.now();
    block.startedAt = startedAt;
    // A last line of its own makes each call a new one to the library's store. It changes no line before it.
    base.highlight({ ...options, code: `${code}\n${++calls}` }, (kept) => {
      if (block.startedAt !== startedAt) return;
      block.startedAt = undefined;
      const result = { ...kept, tokens: kept.tokens.slice(0, -1) };
      // The library holds on to its result for good, so nothing is left in it.
      kept.tokens.length = 0;
      const done = { code, result };
      block.done = done;
      const asked = block.asked;
      block.asked = asked.filter((one) => one.code.length > code.length);
      // The newest last: that is what stays on screen.
      for (const one of asked) one.show?.(coloured(done, one.code));
      const took = performance.now() - startedAt;
      block.timer = setTimeout(() => {
        block.timer = undefined;
        if (block.latest !== code) run(block, options);
      }, Math.min(MAX_RECOLOUR_MS, Math.max(RECOLOUR_MS, took * 5)));
    });
  };

  const drop = () => {
    let kept = 0;
    blocks = blocks.reduceRight<Block[]>((list, block) => {
      kept += block.latest.length;
      if (!list.length || kept <= MAX_KEPT_CODE || block.asked.length) list.unshift(block);
      return list;
    }, []);
  };

  return {
    ...base,
    highlight(options, show) {
      const { code } = options;
      const kind = [options.language, ...options.themes.map((theme) => (typeof theme === "string" ? theme : theme.name))].join("\n");
      const block = blocks.find((one) => one.kind === kind && one.done?.code === code)
        ?? [...blocks].reverse().find((one) => one.kind === kind && one.latest !== "" && code.startsWith(one.latest))
        ?? { kind, latest: code, asked: [] };
      blocks = [...blocks.filter((one) => one !== block), block];
      if (block.done?.code === code) return block.done.result;
      if (tooLongForColours(code)) {
        // The block as it was before it grew so long stays as it is, for its colours.
        blocks = blocks.filter((one) => one !== block || !!one.done || one.asked.length > 0);
        return block.done ? coloured(block.done, code) : { tokens: linesOf(code).map(plain) };
      }
      block.latest = code;
      block.asked.push({ code, show });
      drop();
      const stuck = block.startedAt !== undefined && performance.now() - block.startedAt > GIVEN_UP_MS;
      if (stuck || (block.startedAt === undefined && block.timer === undefined)) run(block, options);
      return block.done ? coloured(block.done, code) : null;
    },
  };
}
