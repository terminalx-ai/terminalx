import { describe, expect, it } from "vitest";
import {
  TEXT_REVEAL_FRAME_INTERVAL_MS,
  advanceTextReveal,
  beginTextReveal,
  clampToSafeRevealBoundary,
  completeTextReveal,
  computeRevealStep,
  isTextRevealPacingSupported,
  isTextRevealSettled,
  nextTextRevealFrame,
  retargetTextReveal,
  visibleRevealedText,
  withholdPartialClosingFence,
} from "./textReveal";

describe("60 Hz grapheme-safe textReveal", () => {
  it("reports Intl.Segmenter support and paces backlog proportionally with a 1-char floor", () => {
    expect(isTextRevealPacingSupported()).toBe(true);
    expect(computeRevealStep({ backlog: 0, elapsedMs: 16.67 })).toBe(0);
    expect(computeRevealStep({ backlog: 1, elapsedMs: 16.67 })).toBe(1);
    const smallStep = computeRevealStep({ backlog: 15, elapsedMs: 16.67 });
    const burstStep = computeRevealStep({ backlog: 150, elapsedMs: 16.67 });
    expect(burstStep).toBeGreaterThan(smallStep);
    expect(computeRevealStep({ backlog: 50, elapsedMs: 200 })).toBe(50);
  });

  it("throttles high-refresh timestamps to 60 Hz and preserves fractional remainder", () => {
    const first = nextTextRevealFrame(null, 100);
    expect(first).toEqual({ elapsedMs: TEXT_REVEAL_FRAME_INTERVAL_MS, frameAtMs: 100 });
    // 8ms later (120Hz frame) -> skipped
    expect(nextTextRevealFrame(first!.frameAtMs, 108)).toBeNull();
    // 20ms later -> fires and carries ~3.33ms remainder
    const second = nextTextRevealFrame(first!.frameAtMs, 120);
    expect(second).not.toBeNull();
    expect(second!.elapsedMs).toBe(20);
    expect(second!.frameAtMs).toBeCloseTo(100 + TEXT_REVEAL_FRAME_INTERVAL_MS, 5);
  });

  it("never slices inside a multi-codepoint emoji ZWJ cluster or flag pair", () => {
    const family = "Hi 👨‍👩‍👧‍👦!";
    const familyStart = family.indexOf("👨");
    const familyEnd = family.indexOf("!");
    // Cutting anywhere inside the ZWJ family snaps back to its start.
    for (let cut = familyStart + 1; cut < familyEnd; cut++) {
      expect(clampToSafeRevealBoundary(family, cut)).toBe(familyStart);
    }
    expect(clampToSafeRevealBoundary(family, familyEnd)).toBe(familyEnd);

    const flag = "Go 🇯🇵 now";
    const flagStart = flag.indexOf("🇯");
    expect(clampToSafeRevealBoundary(flag, flagStart + 2)).toBe(flagStart);
  });

  it("withholds trailing dangling surrogates, ZWJ, and odd regional indicators while streaming", () => {
    const halfFlag = "Flag 🇯";
    const state = beginTextReveal(halfFlag);
    expect(visibleRevealedText(state, { streaming: true })).toBe("Flag ");
    expect(visibleRevealedText(state, { streaming: false })).toBe(halfFlag);

    const danglingZwj = "👩\u200d";
    expect(visibleRevealedText(beginTextReveal(danglingZwj), { streaming: true })).toBe("👩");
  });

  it("withholds partial closing code fences while inside an open fence", () => {
    const open = "```ts\nconst x = 1;\n``";
    expect(withholdPartialClosingFence(open)).toBe("```ts\nconst x = 1;\n");

    const closed = "```ts\nconst x = 1;\n```";
    expect(withholdPartialClosingFence(closed)).toBe(closed);

    const outsideFence = "Regular prose\n``";
    expect(withholdPartialClosingFence(outsideFence)).toBe(outsideFence);
  });

  it("paces newly appended text monotonically and settles on completeTextReveal", () => {
    let state = beginTextReveal("Hello");
    expect(isTextRevealSettled(state)).toBe(true);

    state = retargetTextReveal(state, "Hello world, streaming smoothly!");
    expect(isTextRevealSettled(state)).toBe(false);
    expect(state.revealed).toBe(5);

    state = advanceTextReveal(state, TEXT_REVEAL_FRAME_INTERVAL_MS);
    expect(state.revealed).toBeGreaterThan(5);
    expect(state.revealed).toBeLessThan(state.target.length);

    state = completeTextReveal(state);
    expect(isTextRevealSettled(state)).toBe(true);
    expect(visibleRevealedText(state, { streaming: false })).toBe("Hello world, streaming smoothly!");
  });
});
