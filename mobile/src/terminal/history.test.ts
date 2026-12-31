import { describe, expect, it, vi } from "vitest";
import { replayTerminalScrollback, ScreenHistory, scrolledOff, type ReplayableTerminalSession } from "./history";
import { TerminalScreen, type Row } from "./screen";

const rows = (texts: string[]): Row[] => texts.map((text, index) => ({ key: `normal:${index}`, spans: [{ text }] }));
const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}`);
// A program's screen as Claude Code draws it: its transcript scrolling above a footer that stays put.
const screen = (from: number, spinner = "✻ Working") => [...lines(from, from + 14), "────────", `> ${spinner}`, "⏵⏵ bypass permissions on"];

describe("what moved off the top of a screen redrawn in place", () => {
  it("is how far its rows reappear higher, whatever the footer does", () => {
    expect(scrolledOff(screen(0), screen(2))).toBe(2);
    expect(scrolledOff(screen(0), screen(5))).toBe(5);
  });

  it("is nothing when only a spinner or the input changed, or the screen was drawn anew", () => {
    expect(scrolledOff(screen(0), screen(0, "✢ Working"))).toBe(0);
    expect(scrolledOff(screen(0), ["Welcome", ...Array<string>(16).fill("")])).toBe(0);
  });
});

describe("a phone-kept history", () => {
  it("keeps each row that moves off the top, once and in order", () => {
    const history = new ScreenHistory();
    history.observe(rows(screen(0)));
    history.observe(rows(screen(0, "✢ Working")));
    history.observe(rows(screen(2)));
    history.observe(rows(screen(5)));
    expect(history.rows.map((row) => row.spans[0].text)).toEqual(lines(0, 5));
    expect(new Set(history.rows.map((row) => row.key)).size).toBe(5);
  });

  it("keeps no more than its limit, the oldest going first", () => {
    const history = new ScreenHistory(3);
    for (let from = 0; from <= 10; from++) history.observe(rows(screen(from)));
    expect(history.rows.map((row) => row.spans[0].text)).toEqual(lines(7, 10));
  });
});

describe("replayTerminalScrollback", () => {
  function wrap(term: TerminalScreen): { session: ReplayableTerminalSession; writeCalls: number } {
    const state = { writeCalls: 0 };
    const session: ReplayableTerminalSession = {
      get cols() { return term.cols; },
      get rows() { return term.rows; },
      async writeOutput(data: string) {
        state.writeCalls += 1;
        await term.write(data);
      },
      modes: () => term.modes(),
      hasHistory: () => term.hasHistory(),
      viewport: () => term.viewport(),
    };
    return { session, get writeCalls() { return state.writeCalls; } };
  }

  it("flushes plain scrolling scrollback and alternate-screen payloads in a single write without redundant viewport scans", async () => {
    const normalTerm = new TerminalScreen(80, 12, 500);
    const normalWrapped = wrap(normalTerm);
    const normalHistory = new ScreenHistory();
    const normalPayload = Array.from({ length: 400 }, (_, i) => `\x1b[32m[${i}]\x1b[0m build log line ${i}\r\n`).join("");
    await replayTerminalScrollback(normalWrapped.session, normalPayload, normalHistory);
    expect(normalWrapped.writeCalls).toBe(1);
    expect(normalTerm.hasHistory()).toBe(true);
    expect(normalHistory.rows).toHaveLength(0);
    expect(normalTerm.extractedRowsCount).toBe(0);
    normalTerm.dispose();

    const altTerm = new TerminalScreen(80, 24, 500);
    const altWrapped = wrap(altTerm);
    const altHistory = new ScreenHistory();
    const altPayload = "\x1b[?1049h" + Array.from({ length: 80 }, (_, f) => `\x1b[H\x1b[2JFrame ${f} ${"x".repeat(400)}`).join("");
    await replayTerminalScrollback(altWrapped.session, altPayload, altHistory);
    expect(altWrapped.writeCalls).toBe(1);
    expect(altTerm.modes().alternate).toBe(true);
    expect(altHistory.rows).toHaveLength(0);
    expect(altTerm.extractedRowsCount).toBe(0);
    altTerm.dispose();
  });

  it("captures scrolled-off rows on normal-screen in-place redraws and across rapid alternate/normal transitions", async () => {
    const term = new TerminalScreen(60, 18, 500);
    const wrapped = wrap(term);
    const history = new ScreenHistory();
    const frames: string[] = [];
    for (let f = 0; f < 16; f += 1) {
      const body = Array.from({ length: 14 }, (_, r) => `\x1b[${r + 1};1H\x1b[2Krow-${f + r} ${"a".repeat(24)}`).join("");
      const footer = `\x1b[15;1H\x1b[2K────────\x1b[16;1H\x1b[2K> prompt ${f}\x1b[17;1H\x1b[2Kbypass`;
      frames.push(`\x1b[H${body}${footer}`);
      if (f === 6) {
        // Brief alternate screen detour mid-replay must flush in one write without polluting ScreenHistory.
        frames.push(`\x1b[?1049h\x1b[H\x1b[2JALT-DETOUR ${"z".repeat(16_384)}\x1b[?1049l`);
      }
    }
    const payload = frames.join("");
    await replayTerminalScrollback(wrapped.session, payload, history);

    const keptTexts = history.rows.map((r) => r.spans.map((s) => s.text).join("").trimEnd());
    expect(keptTexts.length).toBeGreaterThan(0);
    expect(keptTexts.some((line) => line.startsWith("row-0 "))).toBe(true);
    expect(keptTexts.some((line) => line.includes("ALT-DETOUR"))).toBe(false);
    // Uses far fewer writes than naive 2 KB chunking.
    expect(wrapped.writeCalls).toBeLessThan(Math.ceil(payload.length / 2048));
    term.dispose();
  });

  it("sends native libghostty-vt scrollback in one writeOutput call with reset=true", async () => {
    const writeOutput = vi.fn(async () => undefined);
    const session: ReplayableTerminalSession = {
      cols: 120,
      rows: 60,
      writeOutput,
      modes: () => ({ alternate: false }),
      hasHistory: () => false,
      viewport: () => [],
    };
    const history = new ScreenHistory();
    await replayTerminalScrollback(session, "x".repeat(50_000), history, { useNativeDirect: true });
    expect(writeOutput).toHaveBeenCalledTimes(1);
    expect(writeOutput).toHaveBeenCalledWith("x".repeat(50_000), true);
  });
});
