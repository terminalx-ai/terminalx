import { renderHook } from "@testing-library/react";
import { createCodePlugin, type CodeHighlighterPlugin, type HighlightOptions, type HighlightResult } from "@streamdown/code";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codePlugin } from "@/components/chat/Markdown";
import { LEAD_LINES, LONG_LINES, MAX_KEPT_BLOCKS, MAX_KEPT_CODE, PIECE_CODE, PIECE_LINES, RECOLOUR_MS, stopColouring, StopsColouring, withOwnStore } from "./codeHighlight";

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

  const many = (count: number, line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i));
  /** The colour of every character that shows one: the library may cut a line into words elsewhere. */
  const painted = (result: HighlightResult) => result.tokens.map((line) => line.flatMap((token) => [...token.content].map((char) => (char.trim() ? `${char}${token.htmlStyle?.color ?? token.color}${token.htmlStyle?.["--shiki-dark"]}` : " "))));
  it.each([
    ["a comment", "typescript", ["const a = 1;", "", "/**", ...many(300, (i) => ` * Line ${i}: if (x) return "a";`), " */", "const b = 2;"]],
    ["a string", "typescript", ["function b() {", "  return `start", ...many(300, (i) => `const x${i} = 1; \${i + ${i}}`), "`;", "}", "const c = 3;"]],
    ["a long function", "tsx", ["export function View({", "  a,", "}: {", "  a: number;", "}) {", ...many(150, (i) => `  const b${i} = "x"; // note\n  if (b${i}) return <p title="t">{a}</p>;`), "}"]],
    ["nested data", "json", ["{", '  "items": [', ...many(150, (i) => `    { "id": ${i},\n      "name": "a" },`), "    null", "  ]", "}"]],
  ] as const)("colours %s that runs over many pieces as the library does in one go", async (_, language, lines) => {
    const code = lines.join("\n");
    const theirs = await finished(createCodePlugin({ themes: ["github-light", "github-dark"] }), code, language);
    const ours = await finished(withOwnStore(createCodePlugin({ themes: ["github-light", "github-dark"] })), code, language);
    expect(words(ours)).toBe(code);
    expect(painted(ours)).toEqual(painted(theirs));
  });

  it("goes on with the right colours wherever it was stopped", async () => {
    const code = ["const a = 1;", ...many(30, (i) => `const x${i} = ${i};`), "/**", ...many(160, (i) => ` * Line ${i}: if (x) return "a";`), " */", "const z = 2;"].join("\n");
    const right = painted(await finished(createCodePlugin({ themes: ["github-light", "github-dark"] }), code));
    for (let step = 1; step <= 9; step++) {
      const library = createCodePlugin({ themes: ["github-light", "github-dark"] });
      let calls = 0;
      let stopped = () => {};
      const stop = new Promise<void>((done) => { stopped = done; });
      const plugin = withOwnStore({ ...library, highlight: (options, show) => {
        if (++calls === step) { stopColouring(code); stopped(); }
        return library.highlight(options, show);
      } });
      plugin.highlight({ code, language: "typescript", themes }, () => {});
      await stop;
      const again = await finished(plugin, code);
      expect(words(again), `stopped at step ${step}`).toBe(code);
      expect(painted(again), `stopped at step ${step}`).toEqual(right);
    }
  });

  it("produces both light and dark theme colours and matches custom themes", async () => {
    const code = "export const count: number = 42;\n/* block\ncomment */\nconst label = `hi ${count}`;";
    const result = await finished(codePlugin, code);
    const hasLightAndDark = result.tokens.flat().some((token) => {
      const light = token.htmlStyle?.color ?? token.color;
      const dark = token.htmlStyle?.["--shiki-dark"];
      return Boolean(light && dark && light !== dark);
    });
    expect(hasLightAndDark).toBe(true);

    const customThemes: HighlightOptions["themes"] = ["catppuccin-latte", "catppuccin-mocha"];
    const direct = createCodePlugin({ themes: customThemes });
    const wrapped = withOwnStore(createCodePlugin({ themes: customThemes }));
    const askCustom = (plugin: CodeHighlighterPlugin) => new Promise<HighlightResult>((resolve) => {
      const now = plugin.highlight({ code, language: "typescript", themes: customThemes }, resolve);
      if (now) resolve(now);
    });
    expect(colours(await askCustom(wrapped))).toEqual(colours(await askCustom(direct)));
  });

  it("falls back to plain text when asked to highlight an unknown language", async () => {
    const code = "alpha = 1\nbeta = 'two'";
    const result = await finished(codePlugin, code, "nonexistent-language-xyz");
    expect(words(result)).toBe(code);
    expect(result.tokens).toHaveLength(2);
  });

  it("evicts older entries from the underlying library cache instead of retaining them forever", async () => {
    const direct = createCodePlugin({ themes: ["github-light", "github-dark"] });
    const first = "const entry0 = 0;";
    await finished(direct, first);
    // Still cached synchronously right after highlighting.
    expect(direct.highlight({ code: first, language: "typescript", themes })).not.toBeNull();
    // Highlight more than the 64-entry LRU capacity so the oldest entry must be evicted.
    for (let i = 1; i <= 70; i++) {
      await finished(direct, `const entry${i} = ${i};`);
    }
    expect(direct.highlight({ code: first, language: "typescript", themes })).toBeNull();
    expect(direct.highlight({ code: "const entry70 = 70;", language: "typescript", themes })).not.toBeNull();
  });

  it("keeps cached results bounded across 1,000+ streaming highlight calls", async () => {
    const plugin = withOwnStore(createCodePlugin({ themes: ["github-light", "github-dark"] }));
    const total = 1_050;
    let lastResult: HighlightResult | null = null;
    for (let i = 0; i < total; i++) {
      const code = `export const v${i} = ${i}; /* line ${i} */`;
      lastResult = await finished(plugin, code);
      expect(lastResult.grammarState).toBeUndefined();
    }
    expect(words(lastResult)).toBe(`export const v${total - 1} = ${total - 1}; /* line ${total - 1} */`);
    // The oldest short block was evicted by the block-count cap even though total characters stayed below MAX_KEPT_CODE.
    expect(plugin.highlight({ code: "export const v0 = 0; /* line 0 */", language: "typescript", themes })).toBeNull();
    expect(plugin.highlight({ code: `export const v${total - 1} = ${total - 1}; /* line ${total - 1} */`, language: "typescript", themes })).not.toBeNull();
  }, 30_000);
});

describe("a block being written", () => {
  /** Colours every word red, at the next turn of the event loop, and keeps what it gave out as the library does. */
  function library(sameEnd = true) {
    const kept: HighlightResult[] = [];
    const highlight = vi.fn((options: HighlightOptions, show?: (result: HighlightResult) => void) => {
      void Promise.resolve().then(() => {
        // It ends every piece in the same place, so none needs lines before it.
        const grammarState = { getInternalStack: () => ({ equals: () => sameEnd }) } as unknown as HighlightResult["grammarState"];
        const result: HighlightResult = { grammarState, tokens: options.code.split("\n").map((content) => (content ? [{ content, color: "red", offset: 0 }] : [])) };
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
    const pieces = highlight.mock.calls.filter(([options]) => options.code.includes("line"));
    expect(pieces.length).toBeLessThanOrEqual(Math.ceil(4_800 / RECOLOUR_MS) + 1 + 300 / PIECE_LINES);
    // Only what is new: never the block from its start again.
    expect(pieces.every(([options]) => options.code.split("\n").length <= PIECE_LINES + 1)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shown!.tokens.flat().every((token) => token.color === "red")).toBe(true);
    // Nothing of all those states is left where the library keeps it.
    expect(kept.every((result) => result.tokens.length === 0 && result.grammarState === undefined)).toBe(true);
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

  const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");
  const red = (result: HighlightResult | null | undefined) => result!.tokens.filter((line) => line[0]?.color === "red").length;

  it("colours a very long block from the top down, a piece at a time, with its own words all the while", async () => {
    // As if no lines were ever found that bring the highlighter back to where it was.
    const { plugin, highlight } = library(false);
    const states: number[] = [];
    let shown: HighlightResult | null | undefined;
    expect(ask(plugin, lines(2_100), (result) => { shown = result; states.push(red(result)); expect(words(result)).toBe(lines(2_100)); })).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(red(shown)).toBe(2_100);
    expect(states).toEqual([...states].sort((a, b) => a - b));
    expect(states.length).toBeGreaterThan(2_100 / PIECE_LINES - 1);
    for (const [options] of highlight.mock.calls) expect(options.code.split("\n").length).toBeLessThanOrEqual(PIECE_LINES + LEAD_LINES + 1);
  });

  it("shows the colours of any other block in one go", async () => {
    const { plugin } = library();
    const states: number[] = [];
    ask(plugin, lines(LONG_LINES), (result) => { states.push(red(result)); });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(states).toEqual([LONG_LINES]);
  });

  it("keeps the finished pieces of a block that grows, and colours only what is new", async () => {
    const { plugin, highlight } = library();
    ask(plugin, lines(2_000));
    await vi.advanceTimersByTimeAsync(10_000);
    highlight.mockClear();
    let shown = ask(plugin, lines(2_005), (result) => { shown = result; });
    expect(words(shown)).toBe(lines(2_005));
    expect(red(shown)).toBe(2_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(red(shown)).toBe(2_005);
    // The piece that was not full yet, and the new one, with the few lines that go before it.
    expect(highlight.mock.calls.length).toBeLessThanOrEqual(3);
    expect(highlight.mock.calls.every(([options]) => !options.code.includes("line 5\n"))).toBe(true);
  });

  it("stops when the block is no longer on screen, and goes on from there when it is again", async () => {
    const { plugin, highlight } = library();
    ask(plugin, lines(2_100));
    await vi.advanceTimersByTimeAsync(5);
    stopColouring(lines(2_100));
    const until = highlight.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(highlight.mock.calls.length).toBeLessThanOrEqual(until + 1);
    let shown: HighlightResult | null | undefined;
    ask(plugin, lines(2_100), (result) => { shown = result; });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(red(shown)).toBe(2_100);
    expect(highlight.mock.calls.filter(([options]) => options.code.startsWith("line 0\n"))).toHaveLength(1);
  });

  it("shows all of a line without end while it is still being written", async () => {
    const { plugin } = library();
    let shown: HighlightResult | null | undefined;
    const line = "x".repeat(PIECE_CODE + 5);
    for (const code of [`one\n${line}`, `one\n${line}yyy`, `one\n${line}yyyzzz\ntwo`]) {
      shown = ask(plugin, code, (result) => { shown = result; }) ?? shown;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(words(shown)).toBe(code);
      expect(words(ask(plugin, code))).toBe(code);
    }
  });

  it("colours all of a block though a shorter one with the same beginning is drawn again", async () => {
    const { plugin } = library();
    const shown: Record<number, HighlightResult> = {};
    const draw = (count: number) => ask(plugin, lines(count), (result) => { shown[count] = result; });
    draw(900);
    draw(1_200);
    // Drawn again while its colours are still coming.
    while (!shown[1_200]) await vi.advanceTimersByTimeAsync(1);
    expect(red(shown[1_200])).toBeLessThan(900);
    draw(900);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([red(shown[900]), red(shown[1_200])]).toEqual([900, 1_200]);
    expect([words(shown[900]), words(shown[1_200])]).toEqual([lines(900), lines(1_200)]);
  });

  it("answers only the newest of many states of a block while it is still being coloured", async () => {
    const { plugin } = library();
    let answers = 0;
    for (let count = 2_000; count < 2_100; count++) ask(plugin, lines(count), () => { answers++; });
    while (!answers) await vi.advanceTimersByTimeAsync(1);
    expect(answers, "one for each piece").toBeLessThan(10);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(answers, "and in the end every one of them").toBeGreaterThanOrEqual(100);
  });

  it("goes on for a shorter block when the longer one that begins like it leaves the screen", async () => {
    const { plugin } = library();
    let shown: HighlightResult | null | undefined;
    renderHook(() => StopsColouring({ code: lines(900) }));
    const longer = renderHook(() => StopsColouring({ code: lines(1_200) }));
    ask(plugin, lines(900), (result) => { shown = result; });
    ask(plugin, lines(1_200));
    await vi.advanceTimersByTimeAsync(1);
    longer.unmount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(red(shown)).toBe(900);
  });

  it("goes on as long as one view of the block is left", async () => {
    const { plugin, highlight } = library();
    const view = () => renderHook(() => StopsColouring({ code: lines(2_100) }));
    const [one, other] = [view(), view()];
    ask(plugin, lines(2_100));
    one.unmount();
    await vi.advanceTimersByTimeAsync(5);
    const until = highlight.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5);
    expect(highlight.mock.calls.length).toBeGreaterThan(until);
    other.unmount();
    await vi.advanceTimersByTimeAsync(5);
    const stopped = highlight.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(highlight).toHaveBeenCalledTimes(stopped);
    expect(stopped).toBeLessThan(40);
  });

  it("leaves a line without end plain, and a block larger than all that is kept", async () => {
    const { plugin, highlight } = library();
    let shown: HighlightResult | null | undefined;
    const code = `one\n${"x".repeat(PIECE_CODE + 1)}\nthree`;
    ask(plugin, code, (result) => { shown = result; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(words(shown)).toBe(code);
    expect(shown!.tokens.map((line) => line[0].color)).toEqual(["red", "inherit", "red"]);
    highlight.mockClear();
    const huge = "x\n".repeat(MAX_KEPT_CODE / 2 + 1);
    expect(words(ask(plugin, huge))).toBe(huge);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(highlight).not.toHaveBeenCalled();
  });

  it("keeps a finished block for when it is drawn again, and no more than its limit", async () => {
    const { plugin, highlight } = library();
    const block = (name: string) => `${name}\n${`${"x".repeat(999)}\n`.repeat(MAX_KEPT_CODE / 4_000)}`;
    for (const name of ["a", "b"]) { ask(plugin, block(name)); await vi.advanceTimersByTimeAsync(1_000); }
    highlight.mockClear();
    expect(words(ask(plugin, block("a")))).toBe(block("a"));
    expect(highlight).not.toHaveBeenCalled();
    for (const name of ["c", "d", "e"]) { ask(plugin, block(name)); await vi.advanceTimersByTimeAsync(1_000); }
    // "b" was drawn longest ago.
    expect(ask(plugin, block("e"))).not.toBeNull();
    expect(ask(plugin, block("b"))).toBeNull();
  });

  it("evicts older short blocks once more than MAX_KEPT_BLOCKS are cached", async () => {
    const { plugin } = library();
    for (let i = 0; i < MAX_KEPT_BLOCKS + 20; i++) {
      ask(plugin, `const s${i} = ${i};`);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(ask(plugin, "const s0 = 0;")).toBeNull();
    expect(ask(plugin, `const s${MAX_KEPT_BLOCKS + 19} = ${MAX_KEPT_BLOCKS + 19};`)).not.toBeNull();
  });

  it("handles a base highlighter that returns tokens synchronously", async () => {
    const syncBase: CodeHighlighterPlugin = {
      ...codePlugin,
      highlight(options) {
        return { tokens: options.code.split("\n").map((content) => (content ? [{ content, color: "blue", offset: 0 }] : [])) };
      },
    };
    const plugin = withOwnStore(syncBase);
    let shown: HighlightResult | null | undefined;
    ask(plugin, "const a = 1;", (result) => { shown = result; });
    await vi.advanceTimersByTimeAsync(10);
    expect(words(shown)).toBe("const a = 1;");
    expect(shown!.tokens[0][0].color).toBe("blue");
  });
});
