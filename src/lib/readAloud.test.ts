// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { estimateSpeechSeconds, formatSpeechTime, readAloud, speakable, stopReading, useReadAloudState, useReadingAloudStatus } from "./readAloud";

class FakeUtterance {
  text: string;
  onstart: (() => void) | null = null;
  onboundary: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

describe("an answer read aloud (PRO-232, PRO-379)", () => {
  afterEach(() => {
    stopReading();
    vi.restoreAllMocks();
  });

  it("says the words, not the marks, and names a code block instead of spelling it", () => {
    expect(speakable("## Done\n\n**Dedupe:** `cardsFor()` keeps the [first card](https://x.test).\n\n```ts\nconst a = 1;\n```\n- one\n- two"))
      .toBe("Done\n\nDedupe: cardsFor() keeps the first card.\n\n (code block) \none\ntwo");
  });

  it("formats speech time and estimates duration from word count", () => {
    expect(formatSpeechTime(0)).toBe("0:00");
    expect(formatSpeechTime(21)).toBe("0:21");
    expect(formatSpeechTime(64)).toBe("1:04");
    expect(estimateSpeechSeconds("")).toBe(0);
    expect(estimateSpeechSeconds("one two three")).toBeGreaterThanOrEqual(1);
  });

  it("transitions through idle, loading, playing, and back to idle via Web Speech API", () => {
    const spoken: FakeUtterance[] = [];
    const speak = vi.fn((u: FakeUtterance) => { spoken.push(u); });
    const cancel = vi.fn();
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: { speak, cancel } });

    const { result: status } = renderHook(() => useReadingAloudStatus("k1"));
    const { result: state } = renderHook(() => useReadAloudState());
    expect(status.current).toBe("idle");
    expect(state.current).toBeNull();

    act(() => readAloud("k1", "**Hello** world"));
    expect(status.current).toBe("loading");
    expect(state.current?.status).toBe("loading");
    expect(speak).toHaveBeenCalledTimes(1);
    expect(spoken[0]?.text).toBe("Hello world");

    act(() => spoken[0]?.onstart?.());
    expect(status.current).toBe("playing");
    expect(state.current?.status).toBe("playing");
    expect(state.current?.startedAt).not.toBeNull();

    act(() => stopReading());
    expect(status.current).toBe("idle");
    expect(state.current).toBeNull();
    expect(cancel).toHaveBeenCalled();
  });
});
