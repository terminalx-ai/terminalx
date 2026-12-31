import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  advanceTextReveal,
  beginTextReveal,
  clampToSafeRevealBoundary,
  completeTextReveal,
  computeRevealStep,
  isTextRevealSettled,
  nextTextRevealFrame,
  retargetTextReveal,
  TEXT_REVEAL_FRAME_INTERVAL_MS,
  TEXT_REVEAL_HORIZON_MS,
  usePacedTextReveal,
  visibleRevealedText,
  withholdPartialClosingFence,
} from "./textReveal";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("computeRevealStep", () => {
  it("reveals nothing when there is no backlog or zero elapsed time", () => {
    expect(computeRevealStep({ backlog: 0, elapsedMs: 16 })).toBe(0);
    expect(computeRevealStep({ backlog: -5, elapsedMs: 16 })).toBe(0);
    expect(computeRevealStep({ backlog: 100, elapsedMs: 0 })).toBe(0);
    expect(computeRevealStep({ backlog: 100, elapsedMs: -16 })).toBe(0);
  });

  it("drains the backlog proportionally over the horizon with a 1-char floor", () => {
    expect(computeRevealStep({ backlog: 300, elapsedMs: TEXT_REVEAL_HORIZON_MS / 2 })).toBe(150);
    expect(computeRevealStep({ backlog: 42, elapsedMs: TEXT_REVEAL_HORIZON_MS })).toBe(42);
    expect(computeRevealStep({ backlog: 1, elapsedMs: 0.5 })).toBe(1);
    const slow = computeRevealStep({ backlog: 20, elapsedMs: 16 });
    const fast = computeRevealStep({ backlog: 200, elapsedMs: 16 });
    expect(fast).toBeGreaterThan(slow);
  });

  it("smooths bursty arrival patterns without wild per-frame jumps", () => {
    const arrivals = [4, 180, 6, 240, 2, 90, 300, 8];
    const steps: number[] = [];
    let backlog = 0;
    for (const arrival of arrivals) {
      backlog += arrival;
      for (let frame = 0; frame < 4; frame += 1) {
        const step = computeRevealStep({ backlog, elapsedMs: 16 });
        backlog -= step;
        steps.push(step);
      }
    }
    expect(Math.max(...steps)).toBeLessThan(Math.max(...arrivals) / 2);
    expect(Math.min(...steps)).toBeGreaterThan(0);
  });
});

describe("clampToSafeRevealBoundary", () => {
  it("never splits surrogate pairs, combining marks, ZWJ emojis, modifiers, or flags", () => {
    expect(clampToSafeRevealBoundary("hello world", 5)).toBe(5);
    expect(clampToSafeRevealBoundary("hello", -3)).toBe(0);
    expect(clampToSafeRevealBoundary("hello", 99)).toBe(5);

    // Surrogate pair
    expect(clampToSafeRevealBoundary("a😀b", 2)).toBe(1);
    expect(clampToSafeRevealBoundary("a😀b", 3)).toBe(3);

    // Combining acute accent
    expect(clampToSafeRevealBoundary("e\u0301x", 1)).toBe(0);
    expect(clampToSafeRevealBoundary("e\u0301x", 2)).toBe(2);

    // ZWJ family emoji
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    for (let i = 1; i < family.length; i += 1) {
      expect(clampToSafeRevealBoundary(`${family}!`, i)).toBe(0);
    }
    expect(clampToSafeRevealBoundary(`${family}!`, family.length)).toBe(family.length);

    // Skin-tone modifier
    expect(clampToSafeRevealBoundary("\u{1F44D}\u{1F3FD} nice", 2)).toBe(0);
    expect(clampToSafeRevealBoundary("\u{1F44D}\u{1F3FD} nice", 4)).toBe(4);

    // Regional indicator flag
    expect(clampToSafeRevealBoundary("a\u{1F1FA}\u{1F1F8}b", 3)).toBe(1);
    expect(clampToSafeRevealBoundary("a\u{1F1FA}\u{1F1F8}b", 5)).toBe(5);
  });

  it("matches full-string Intl.Segmenter across long strings, CRLF, ZWJ emojis, long flag runs, and oversized combining clusters", () => {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const referenceClamp = (text: string, index: number) => {
      if (index <= 0) return 0;
      if (index >= text.length) return text.length;
      return segmenter.segment(text).containing(index)?.index ?? 0;
    };

    const longPrefix = "ascii prose line\r\n".repeat(600);
    const flagRun = "\u{1F1FA}\u{1F1F8}\u{1F1EC}\u{1F1E7}\u{1F1EF}\u{1F1F5}".repeat(45);
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const zalgo = `a${"\u0301".repeat(220)}b`;
    const corpus = `${longPrefix}start ${family} \u{1F44D}\u{1F3FD} e\u0301 1\uFE0F\u20E3 \r\n ${flagRun} ${zalgo} 日本語العربية end`;

    // Exhaustively check every boundary inside the rich Unicode tail (well past 10 KB offset).
    for (let idx = longPrefix.length - 4; idx <= corpus.length; idx++) {
      expect(clampToSafeRevealBoundary(corpus, idx)).toBe(referenceClamp(corpus, idx));
    }
    // Check CRLF and ASCII positions in the prefix too.
    for (let idx = 0; idx < 80; idx++) {
      expect(clampToSafeRevealBoundary(corpus, idx)).toBe(referenceClamp(corpus, idx));
    }
  });
});

describe("nextTextRevealFrame", () => {
  it("flushes immediately on leading edge and caps high-refresh displays at 60Hz", () => {
    expect(nextTextRevealFrame(null, 0)).toEqual({
      elapsedMs: TEXT_REVEAL_FRAME_INTERVAL_MS,
      frameAtMs: 0,
    });
    expect(nextTextRevealFrame(0, 8)).toBeNull();
    expect(nextTextRevealFrame(0, 17)).toEqual({
      elapsedMs: 17,
      frameAtMs: expect.closeTo(TEXT_REVEAL_FRAME_INTERVAL_MS, 5),
    });
  });
});

describe("text reveal state & trailing guards", () => {
  it("performs 0ms leading-edge flush on initial text and empty -> non-empty transitions", () => {
    const initial = beginTextReveal("Hello");
    expect(visibleRevealedText(initial)).toBe("Hello");
    expect(isTextRevealSettled(initial)).toBe(true);

    const fromEmpty = retargetTextReveal(beginTextReveal(""), "First token");
    expect(visibleRevealedText(fromEmpty, { streaming: true })).toBe("First token");
    expect(isTextRevealSettled(fromEmpty)).toBe(true);
  });

  it("paces subsequent growth smoothly and releases all text on completion", () => {
    const full = `a${"b".repeat(300)}`;
    let state = retargetTextReveal(beginTextReveal("a"), full);
    expect(visibleRevealedText(state, { streaming: true })).toBe("a");

    state = advanceTextReveal(state, 16);
    const partial = visibleRevealedText(state, { streaming: true });
    expect(partial.length).toBeGreaterThan(1);
    expect(partial.length).toBeLessThan(full.length);

    state = completeTextReveal(state);
    expect(visibleRevealedText(state, { streaming: false })).toBe(full);
  });

  it("holds back incomplete trailing clusters while streaming and paints them on turn end", () => {
    expect(visibleRevealedText(beginTextReveal("flag: \u{1F1EC}"), { streaming: true })).toBe("flag: ");
    expect(visibleRevealedText(beginTextReveal("flag: \u{1F1EC}"), { streaming: false })).toBe("flag: \u{1F1EC}");
    expect(visibleRevealedText(beginTextReveal("flag: \u{1F1EC}\u{1F1E7}"), { streaming: true })).toBe("flag: \u{1F1EC}\u{1F1E7}");
    expect(visibleRevealedText(beginTextReveal("zwj: \u{1F468}\u200D"), { streaming: true })).toBe("zwj: \u{1F468}");
    expect(visibleRevealedText(beginTextReveal(`hi ${String.fromCharCode(0xd83d)}`), { streaming: true })).toBe("hi ");
  });

  it("withholds partial closing code fences until the fence closes or turns out to be code", () => {
    const code = "Intro\n\n```ts\nconst a = 1;\n";
    expect(withholdPartialClosingFence(`${code}\``)).toBe(code);
    expect(withholdPartialClosingFence(`${code}\`\``)).toBe(code);
    expect(withholdPartialClosingFence(`${code}\`\`\``)).toBe(`${code}\`\`\``);
    expect(withholdPartialClosingFence(`${code}\`x`)).toBe(`${code}\`x`);
    expect(withholdPartialClosingFence(`${code}\`\` `)).toBe(`${code}\`\` `);
    expect(withholdPartialClosingFence("Prose\n`")).toBe("Prose\n`");
    expect(withholdPartialClosingFence("    code\n    ```\n\n`")).toBe("    code\n    ```\n\n`");
    expect(withholdPartialClosingFence("````md\nInside\n```")).toBe("````md\nInside\n");
    expect(withholdPartialClosingFence("~~~\ncode\n~~")).toBe("~~~\ncode\n");
  });

  it("matches reference line-by-line fence scanning across nested, CRLF, list-indented, and long multi-block replies", () => {
    const UNFINISHED = /^(?:[ \t]*)(`+|~+)$/;
    const OPENER = /^((?: {0,3}>)*)(?: {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)? {0,3}(`{3,}|~{3,})(.*)$/;
    const referenceWithhold = (text: string): string => {
      const lineStart = text.lastIndexOf("\n") + 1;
      if (lineStart === 0) return text;
      const lastLineText = text.slice(lineStart);
      const runMatch = UNFINISHED.exec(lastLineText);
      if (!runMatch) return text;
      const run = runMatch[1];
      const lines = text.slice(0, lineStart).split(/\r?\n/);
      let open: { char: "`" | "~"; len: number; indentMax: number } | null = null;
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i];
        if (open === null) {
          if (/^(?: {4}|\t)/.test(line)) continue;
          const m = OPENER.exec(line);
          if (!m) continue;
          const fence = m[2];
          const ch = fence[0] as "`" | "~";
          if (ch === "`" && m[3].includes("`")) continue;
          open = { char: ch, len: fence.length, indentMax: line.slice(0, line.indexOf(fence)).length + 3 };
        } else {
          const stripped = line.replace(/^[ \t]+/, "");
          const leading = line.length - stripped.length;
          if (leading <= open.indentMax && stripped.length >= open.len && stripped[0] === open.char) {
            let count = 0;
            while (count < stripped.length && stripped[count] === open.char) count++;
            if (count >= open.len && /^[ \t]*$/.test(stripped.slice(count))) open = null;
          }
        }
      }
      if (!open || run[0] !== open.char || run.length >= open.len) return text;
      const leading = lastLineText.length - lastLineText.replace(/^[ \t]+/, "").length;
      if (leading > open.indentMax) return text;
      return text.slice(0, lineStart);
    };

    const blocks = [
      "prose\n```ts\nconst x = 1;\n```\n",
      "prose\r\n````md\r\n```js\r\ninside\r\n```\r\n",
      "- ```py\n  print(1)\n",
      "> ~~~sh\n> echo hi\n",
      "    ```indented\n    not a fence\n",
      "```inline``` prose\n",
      "~~~\nalpha\n~~~\n```ts\nopen\n",
    ];
    const tails = ["`", "``", "```", "````", "  ``", "      ``", "~", "~~", "~~~", "`x", "`` ", ""];
    const longFiller = "ordinary prose line\n".repeat(400);
    for (const block of blocks) {
      for (const tail of tails) {
        const sample = longFiller + block + tail;
        expect(withholdPartialClosingFence(sample)).toBe(referenceWithhold(sample));
      }
    }
  });
});

describe("usePacedTextReveal", () => {
  it("flushes leading edge at 0ms, paces growth at 60Hz, and completes when streaming stops", () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      callbacks.push(cb);
      return callbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));

    const { result, rerender } = renderHook(
      ({ text, streaming }) => usePacedTextReveal(text, streaming),
      { initialProps: { text: "Hello", streaming: true } },
    );
    expect(result.current).toBe("Hello");

    const grown = `Hello ${"world ".repeat(40)}`;
    rerender({ text: grown, streaming: true });
    expect(result.current).toBe("Hello");

    act(() => {
      callbacks.shift()?.(16.7);
    });
    expect(result.current.length).toBeGreaterThan("Hello".length);
    expect(result.current.length).toBeLessThan(grown.length);

    rerender({ text: grown, streaming: false });
    expect(result.current).toBe(grown);
  });
});
