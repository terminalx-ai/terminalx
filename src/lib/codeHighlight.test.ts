// @vitest-environment node
import { createCodePlugin, type CodeHighlighterPlugin, type HighlightOptions, type HighlightResult } from "@streamdown/code";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codePlugin } from "@/components/chat/Markdown";
import { MAX_COLOURED_CODE, MAX_COLOURED_LINES, MAX_KEPT_CODE, RECOLOUR_MS, tooLongForColours, withOwnStore } from "./codeHighlight";

const themes: HighlightOptions["themes"] = ["github-light", "github-dark"];
const words = (result: HighlightResult | null | undefined) => result?.tokens.map((line) => line.map((token) => token.content).join("")).join("\n");
const colours = (result: HighlightResult | null | undefined) => result?.tokens.map((line) => line.map((token) => `${token.content}|${token.color}|${token.htmlStyle?.["--shiki-dark"]}`));

/** Asks as the chat's code block does: what comes back at once, or later. */
const finished = (plugin: CodeHighlighterPlugin, code: string, language = "typescript") => new Promise<HighlightResult>((resolve) => {
  const now = plugin.highlight({ code, language: language as HighlightOptions["language"], themes }, resolve);
  if (now) resolve(now);
});

describe("with the library itself", () => {
  it("draws each of two blocks with its own words when they differ only in the middle", async () => {
    const edge = "// The prices of the shop, as every page that lists an article reads them. Changed by hand, once a season, not more.\n";
    const block = (price: number) => `${edge}const price = ${price};\n${edge}`;
    expect(words(await finished(codePlugin, block(10)))).toBe(block(10));
    expect(words(await finished(codePlugin, block(99)))).toBe(block(99));
  });

  it("colours a block as the library does", async () => {
    const code = "/* over\n two lines */\nexport const a = `x\n${1 + 1}`;\n\nfunction b() { return a; }";
    const theirs = await finished(createCodePlugin({ themes: ["github-light", "github-dark"] }), code);
    expect(colours(await finished(codePlugin, code))).toEqual(colours(theirs));
  });
});

describe("a block being written", () => {
  /** Colours every word red, at the next turn of the event loop, and keeps what it gave out as the library does. */
  function library() {
    const kept: HighlightResult[] = [];
    const highlight = vi.fn((options: HighlightOptions, show?: (result: HighlightResult) => void) => {
      void Promise.resolve().then(() => {
        const result: HighlightResult = { tokens: options.code.split("\n").map((content) => (content ? [{ content, color: "red", offset: 0 }] : [])) };
        kept.push(result);
        show?.(result);
      });
      return null;
    });
    return { plugin: withOwnStore({ ...codePlugin, highlight }), highlight, kept };
  }
  const ask = (plugin: CodeHighlighterPlugin, code: string, show?: (result: HighlightResult) => void) => plugin.highlight({ code, language: "typescript", themes }, show);

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows each new line at once, colours it now and then, and ends fully coloured", async () => {
    const { plugin, highlight, kept } = library();
    let shown: HighlightResult | null | undefined;
    let code = "";
    for (let step = 0; step < 300; step++) {
      code += `${step ? "\n" : ""}const line${step} = ${step};`;
      shown = ask(plugin, code, (result) => { shown = result; }) ?? shown;
      if (step) expect(words(shown)).toBe(code);
      await vi.advanceTimersByTimeAsync(16);
      expect(words(shown)).toBe(code);
    }
    // 4.8 seconds of writing.
    expect(highlight.mock.calls.length).toBeLessThanOrEqual(Math.ceil(4_800 / RECOLOUR_MS) + 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shown!.tokens.flat().every((token) => token.color === "red")).toBe(true);
    // Nothing of all those states is left where the library keeps it.
    expect(kept.every((result) => result.tokens.length === 0)).toBe(true);
  });

  it("colours the written part of a line and leaves the rest of it plain until its turn", async () => {
    const { plugin } = library();
    ask(plugin, "one\ntw");
    await vi.advanceTimersByTimeAsync(1);
    expect(ask(plugin, "one\ntwo\nthree")!.tokens.map((line) => line.map((token) => [token.content, token.color]))).toEqual([
      [["one", "red"]], [["tw", "red"], ["o", "inherit"]], [["three", "inherit"]],
    ]);
  });

  it("gives two blocks on one page their own words, though one is the beginning of the other", async () => {
    const { plugin } = library();
    const shown: Record<string, string | undefined> = {};
    for (const code of ["const a", "const a = 1;\nconst b = 2;"]) ask(plugin, code, (result) => { shown[code] = words(result); });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shown).toEqual({ "const a": "const a", "const a = 1;\nconst b = 2;": "const a = 1;\nconst b = 2;" });
  });

  it("leaves a very long block plain, and keeps the colours a block had before it grew so long", async () => {
    const { plugin, highlight } = library();
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");
    expect([lines(MAX_COLOURED_LINES), lines(MAX_COLOURED_LINES + 1), "x".repeat(MAX_COLOURED_CODE + 1)].map(tooLongForColours)).toEqual([false, true, true]);
    const long = ask(plugin, lines(MAX_COLOURED_LINES + 1));
    expect(words(long)).toBe(lines(MAX_COLOURED_LINES + 1));
    expect(long!.tokens.flat().every((token) => token.color === "inherit")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(highlight).not.toHaveBeenCalled();

    ask(plugin, lines(MAX_COLOURED_LINES));
    await vi.advanceTimersByTimeAsync(1_000);
    const grown = ask(plugin, lines(MAX_COLOURED_LINES + 5));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(words(grown)).toBe(lines(MAX_COLOURED_LINES + 5));
    expect([grown!.tokens[0][0].color, grown!.tokens.at(-1)![0].color]).toEqual(["red", "inherit"]);
    expect(highlight).toHaveBeenCalledTimes(1);
  });

  it("keeps a finished block for when it is drawn again, and no more than its limit", async () => {
    const { plugin, highlight } = library();
    const block = (name: string) => `${name}\n${"x".repeat(MAX_KEPT_CODE / 4)}`;
    for (const name of ["a", "b"]) { ask(plugin, block(name)); await vi.advanceTimersByTimeAsync(1); }
    expect(words(ask(plugin, block("a")))).toBe(block("a"));
    expect(highlight).toHaveBeenCalledTimes(2);
    for (const name of ["c", "d", "e"]) { ask(plugin, block(name)); await vi.advanceTimersByTimeAsync(1); }
    // "b" was drawn longest ago.
    expect(ask(plugin, block("e"))).not.toBeNull();
    expect(ask(plugin, block("b"))).toBeNull();
  });
});
