import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import type { Turn } from "@/lib/transcript";
import { PromptMap, shortTime } from "./PromptMap";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const getDots = () => screen.getAllByRole("button", { name: /^Prompt \d+:/ });

const turn = (key: string, text?: string, overrides?: Partial<Turn>): Turn => ({
  key,
  seq: 0,
  ts: "",
  prompt: text === undefined ? undefined : { text, ts: "", seq: 0 },
  work: [],
  toolCount: 0,
  editedFiles: 0,
  live: false,
  ...overrides,
});

describe("the prompt map", () => {
  it("renders a circular dot per prompt, shows #index / total and preview on hover, and jumps on click", () => {
    const scroller = createRef<HTMLDivElement>();
    const onJump = vi.fn();
    render(
      <>
        <div ref={scroller} />
        <PromptMap
          turns={[
            turn("a", "Fix the login page"),
            turn("b"),
            turn("c", "Now add tests\nfor it"),
            turn("d", "  "),
          ]}
          scroller={scroller}
          onJump={onJump}
        />
      </>,
    );
    const marks = getDots();
    // A turn with no prompt, or an empty one, has no dot.
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Prompt 1: Fix the login page",
      "Prompt 2: Now add tests\nfor it",
    ]);
    // Every button contains a fixed circular dot that scales via transform only (zero layout shift).
    for (const mark of marks) {
      const dot = mark.querySelector<HTMLElement>("[data-prompt-dot]");
      expect(dot).not.toBeNull();
      expect(dot!.className).toContain("rounded-full");
      expect(dot!.className).toContain("size-1.5");
      expect(dot!.className).not.toMatch(/\bw-4\b|\bw-3\b/);
    }
    fireEvent.mouseEnter(marks[1]);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("#2 / 2");
    expect(tip.textContent).toContain("Now add tests\nfor it");
    fireEvent.click(marks[1]);
    expect(onJump).toHaveBeenCalledWith("c");
  });

  it("is not drawn for a single prompt", () => {
    const scroller = createRef<HTMLDivElement>();
    render(<PromptMap turns={[turn("a", "Only one")]} scroller={scroller} onJump={() => undefined} />);
    expect(screen.queryByTestId("prompt-map")).toBeNull();
  });

  // Dots are drawn again only when their own prompt changes (#727): what they
  // do must still follow the map's latest props and state.
  it("keeps up with new prompts, the prompt being read and the latest jump target", () => {
    const scroller = createRef<HTMLDivElement>();
    const first = vi.fn();
    const later = vi.fn();
    const turns = [turn("a", "Fix the login page"), turn("b", "Now add tests")];
    const view = render(
      <>
        <div ref={scroller} />
        <PromptMap turns={turns} scroller={scroller} onJump={first} locate={() => 0} />
      </>,
    );
    expect(getDots()[0].getAttribute("aria-current")).toBe("true");

    const grown = [...turns, turn("c", "Then ship it")];
    view.rerender(
      <>
        <div ref={scroller} />
        <PromptMap turns={grown} scroller={scroller} onJump={later} locate={() => 2} />
      </>,
    );
    const marks = getDots();
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Prompt 1: Fix the login page",
      "Prompt 2: Now add tests",
      "Prompt 3: Then ship it",
    ]);
    // The new prompt is the one being read, and only it is lit.
    expect(marks.map((mark) => mark.getAttribute("aria-current"))).toEqual([null, null, "true"]);
    // A dot drawn before the new jump target arrived still goes through it.
    fireEvent.click(marks[0]);
    expect(later).toHaveBeenCalledWith("a");
    expect(first).not.toHaveBeenCalled();
  });

  it("shows a prompt on focus and on a pointer moving onto it, and hides it on blur", () => {
    const scroller = createRef<HTMLDivElement>();
    render(
      <>
        <div ref={scroller} />
        <PromptMap
          turns={[turn("a", "Fix the login page"), turn("b", "Now add tests")]}
          scroller={scroller}
          onJump={() => undefined}
        />
      </>,
    );
    const marks = getDots();
    fireEvent.focus(marks[0]);
    expect(screen.getByRole("tooltip").textContent).toContain("Fix the login page");
    fireEvent.mouseMove(marks[1]);
    expect(screen.getByRole("tooltip").textContent).toContain("Now add tests");
    fireEvent.blur(marks[1]);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("surfaces subtle status affordances for error, running, and pending approval turns", () => {
    const scroller = createRef<HTMLDivElement>();
    const turns = [
      turn("ok", "First prompt", { completed: { status: "ok", ts: "" } }),
      turn("err", "Broken command", { completed: { status: "error", ts: "" } }),
      turn("live", "Streaming prompt", { live: true }),
    ];
    const view = render(
      <>
        <div ref={scroller} />
        <PromptMap turns={turns} scroller={scroller} onJump={() => undefined} live progressing />
      </>,
    );
    let marks = getDots();
    expect(marks.map((m) => m.getAttribute("data-status"))).toEqual(["idle", "error", "running"]);
    // The dots mark where each prompt is; a running one holds its colour without pulsing.
    expect(view.container.querySelector("[class*='animate-pulse']")).toBeNull();
    fireEvent.mouseEnter(marks[1]);
    expect(screen.getByRole("tooltip").textContent).toContain("Failed");
    fireEvent.mouseEnter(marks[2]);
    expect(screen.getByRole("tooltip").textContent).toContain("Running");

    // Pending approval/question takes visual priority on the latest prompt.
    view.rerender(
      <>
        <div ref={scroller} />
        <PromptMap turns={turns} scroller={scroller} onJump={() => undefined} live progressing hasPendingAsk />
      </>,
    );
    marks = getDots();
    expect(marks[2].getAttribute("data-status")).toBe("pending");
    expect(view.container.querySelector("[class*='animate-pulse']")).toBeNull();
    fireEvent.mouseEnter(marks[2]);
    expect(screen.getByRole("tooltip").textContent).toContain("Needs input");
  });

  it("supports roving keyboard navigation (ArrowUp/Down/Home/End, Enter/Space jump, Escape dismiss)", () => {
    const scroller = createRef<HTMLDivElement>();
    const onJump = vi.fn();
    const onOuterEscape = vi.fn();
    render(
      <div onKeyDown={(e) => { if (e.key === "Escape") onOuterEscape(); }}>
        <div ref={scroller} />
        <PromptMap
          turns={[turn("a", "First"), turn("b", "Second"), turn("c", "Third")]}
          scroller={scroller}
          onJump={onJump}
          locate={() => 0}
        />
      </div>,
    );
    const marks = getDots();
    // Roving tabIndex: only the active dot is in the tab order.
    expect(marks.map((m) => m.tabIndex)).toEqual([0, -1, -1]);

    marks[0].focus();
    fireEvent.focus(marks[0]);
    expect(screen.getByRole("tooltip").textContent).toContain("#1 / 3");

    fireEvent.keyDown(marks[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(marks[1]);
    expect(marks.map((m) => m.tabIndex)).toEqual([-1, 0, -1]);
    expect(screen.getByRole("tooltip").textContent).toContain("#2 / 3");

    fireEvent.keyDown(marks[1], { key: "End" });
    expect(document.activeElement).toBe(marks[2]);
    expect(screen.getByRole("tooltip").textContent).toContain("#3 / 3");

    fireEvent.keyDown(marks[2], { key: "Home" });
    expect(document.activeElement).toBe(marks[0]);
    expect(screen.getByRole("tooltip").textContent).toContain("#1 / 3");

    fireEvent.keyDown(marks[0], { key: "ArrowDown" });
    fireEvent.keyDown(marks[1], { key: "ArrowUp" });
    expect(document.activeElement).toBe(marks[0]);

    fireEvent.keyDown(marks[0], { key: "Enter" });
    expect(onJump).toHaveBeenCalledWith("a");

    fireEvent.keyDown(marks[0], { key: " " });
    expect(onJump).toHaveBeenCalledTimes(2);

    // Escape dismisses the open preview and stops propagation so session.interrupt does not fire.
    fireEvent.keyDown(marks[0], { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(onOuterEscape).not.toHaveBeenCalled();
  });

  it("clamps preview popovers within the rail bounds so top-most and bottom-most dots never clip", () => {
    const scroller = createRef<HTMLDivElement>();
    render(
      <>
        <div ref={scroller} />
        <PromptMap
          turns={[turn("a", "Top prompt"), turn("b", "Middle prompt"), turn("c", "Bottom prompt")]}
          scroller={scroller}
          onJump={() => undefined}
        />
      </>,
    );
    const nav = screen.getByTestId("prompt-map");
    const marks = getDots();
    vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 32, 300));
    vi.spyOn(marks[0], "getBoundingClientRect").mockReturnValue(new DOMRect(0, 102, 24, 16));
    vi.spyOn(marks[2], "getBoundingClientRect").mockReturnValue(new DOMRect(0, 382, 24, 16));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === nav) return new DOMRect(0, 100, 32, 300);
      if (this === marks[0]) return new DOMRect(0, 102, 24, 16);
      if (this === marks[2]) return new DOMRect(0, 382, 24, 16);
      if (this.getAttribute("role") === "tooltip") return new DOMRect(0, 0, 220, 80);
      return new DOMRect(0, 0, 0, 0);
    });

    // Top-most dot (rawTop = 10px): half tooltip (40px) + 8px padding = clamped to >= 48px.
    fireEvent.mouseEnter(marks[0]);
    const topStyle = parseFloat(screen.getByRole("tooltip").style.top);
    expect(topStyle).toBeGreaterThanOrEqual(48);

    // Bottom-most dot (rawTop = 290px): 300 - 40 - 8 = clamped to <= 252px.
    fireEvent.mouseEnter(marks[2]);
    const bottomStyle = parseFloat(screen.getByRole("tooltip").style.top);
    expect(bottomStyle).toBeLessThanOrEqual(252);
  });

  it("keeps clicked dot active without flicker during smooth scroll and unlocks on manual wheel", () => {
    vi.useFakeTimers();
    const scroller = createRef<HTMLDivElement>();
    let located = 0;
    const onJump = vi.fn();
    render(
      <>
        <div ref={scroller} />
        <PromptMap
          turns={[turn("a", "One"), turn("b", "Two"), turn("c", "Three"), turn("d", "Four")]}
          scroller={scroller}
          onJump={onJump}
          locate={() => located}
        />
      </>,
    );
    const marks = getDots();
    expect(marks[0].getAttribute("aria-current")).toBe("true");

    // Click dot 4: locks active immediately to dot 4.
    fireEvent.click(marks[3]);
    expect(marks[3].getAttribute("aria-current")).toBe("true");

    // Intermediate scroll events pass dot 2 — dot 4 stays locked with zero flicker.
    located = 1;
    act(() => {
      scroller.current!.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(50);
    });
    expect(marks[3].getAttribute("aria-current")).toBe("true");

    // Manual wheel immediately cancels the lock and restores scroll-spy tracking.
    act(() => {
      scroller.current!.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
      vi.advanceTimersByTime(20);
    });
    expect(marks[1].getAttribute("aria-current")).toBe("true");
  });

  it("highlights the last prompt at the bottom edge in fallback DOM scroll-spy", () => {
    vi.useFakeTimers();
    const scroller = createRef<HTMLDivElement>();
    render(
      <>
        <div ref={scroller}>
          <div data-turn="a" />
          <div data-turn="b" />
          <div data-turn="c" />
        </div>
        <PromptMap
          turns={[turn("a", "First"), turn("b", "Second"), turn("c", "Short last")]}
          scroller={scroller}
          onJump={() => undefined}
        />
      </>,
    );
    const el = scroller.current!;
    let scrollTop = 0;
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 1500 });
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => scrollTop, set: (v) => { scrollTop = v; } });

    // At bottom edge (even if last turn starts below top third), last dot must be active.
    scrollTop = 1000;
    act(() => {
      el.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(32);
    });
    expect(getDots()[2].getAttribute("aria-current")).toBe("true");

    // At top edge, first dot must be active.
    scrollTop = 0;
    act(() => {
      el.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(32);
    });
    expect(getDots()[0].getAttribute("aria-current")).toBe("true");
  });

  it("scales to long sessions (60 prompts): centers active dot without shifting under hovered pointer", () => {
    vi.useFakeTimers();
    const scroller = createRef<HTMLDivElement>();
    const turns = Array.from({ length: 60 }, (_, i) => turn(`t-${i}`, `Prompt number ${i + 1}`));
    let located = 0;
    render(
      <>
        <div ref={scroller} />
        <PromptMap turns={turns} scroller={scroller} onJump={() => undefined} locate={() => located} />
      </>,
    );
    const rail = screen.getByTestId("prompt-map").querySelector("ol")!;
    const scrollToSpy = vi.fn();
    rail.scrollTo = scrollToSpy;
    Object.defineProperty(rail, "clientHeight", { configurable: true, get: () => 300 });
    Object.defineProperty(rail, "scrollHeight", { configurable: true, get: () => 960 });

    // Hovering the rail prevents auto-centering from moving dots out from under the pointer.
    fireEvent.mouseEnter(rail);
    scrollToSpy.mockClear();
    located = 45;
    act(() => {
      scroller.current!.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(32);
    });
    expect(getDots()[45].getAttribute("aria-current")).toBe("true");
    expect(scrollToSpy).not.toHaveBeenCalled();

    // Leaving the rail allows auto-centering on subsequent active changes.
    fireEvent.mouseLeave(rail);
    located = 50;
    act(() => {
      scroller.current!.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(32);
    });
    expect(getDots()[50].getAttribute("aria-current")).toBe("true");
    expect(scrollToSpy).toHaveBeenCalled();

    // Wheel over the rail stops propagation so it does not hijack parent handlers.
    const parentWheel = vi.fn();
    rail.parentElement!.addEventListener("wheel", parentWheel);
    fireEvent.wheel(rail, { deltaY: 60 });
    expect(parentWheel).not.toHaveBeenCalled();
  });

  it("keeps clicked dot active past the jump lock in short non-overflowing chats and follows newly sent prompts", () => {
    vi.useFakeTimers();
    const scroller = createRef<HTMLDivElement>();
    const initial = [turn("a", "First short prompt"), turn("b", "Second short prompt")];
    const view = render(
      <>
        <div ref={scroller}>
          <div data-turn="a" />
          <div data-turn="b" />
        </div>
        <PromptMap turns={initial} scroller={scroller} onJump={() => undefined} />
      </>,
    );
    const el = scroller.current!;
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 360 });
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => 0 });

    // Trigger scroll-spy with non-overflowing metrics: newest prompt (#2) starts active.
    act(() => {
      el.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(32);
    });
    expect(getDots()[1].getAttribute("aria-current")).toBe("true");

    // Clicking Dot 1 locks and stays on Dot 1 even after the 650ms jump lock expires.
    fireEvent.click(getDots()[0]);
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(getDots()[0].getAttribute("aria-current")).toBe("true");

    // Sending Prompt 3 clears the manual pick and lights the newest prompt (#3).
    const grown = [...initial, turn("c", "Third short prompt")];
    view.rerender(
      <>
        <div ref={scroller}>
          <div data-turn="a" />
          <div data-turn="b" />
          <div data-turn="c" />
        </div>
        <PromptMap turns={grown} scroller={scroller} onJump={() => undefined} />
      </>,
    );
    expect(getDots()[2].getAttribute("aria-current")).toBe("true");
  });

  it("locks active dot without flicker on external jumpSignal (Alt+Shift+Up/Down)", () => {
    vi.useFakeTimers();
    const scroller = createRef<HTMLDivElement>();
    let located = 3;
    const turns = [turn("a", "One"), turn("b", "Two"), turn("c", "Three"), turn("d", "Four")];
    const view = render(
      <>
        <div ref={scroller} />
        <PromptMap turns={turns} scroller={scroller} onJump={() => undefined} locate={() => located} jumpSignal={null} />
      </>,
    );
    expect(getDots()[3].getAttribute("aria-current")).toBe("true");

    // External shortcut jumps to prompt 1: dot 1 activates and stays locked while scroll passes dot 3.
    view.rerender(
      <>
        <div ref={scroller} />
        <PromptMap
          turns={turns}
          scroller={scroller}
          onJump={() => undefined}
          locate={() => located}
          jumpSignal={{ key: "a", seq: 1 }}
        />
      </>,
    );
    expect(getDots()[0].getAttribute("aria-current")).toBe("true");
    located = 2;
    act(() => {
      scroller.current!.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(40);
    });
    expect(getDots()[0].getAttribute("aria-current")).toBe("true");
  });

  it("re-measures active prompt via ResizeObserver on streaming height growth and pane resize", () => {
    vi.useFakeTimers();
    const callbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          callbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const scroller = createRef<HTMLDivElement>();
      let located = 0;
      render(
        <>
          <div ref={scroller}>
            <div data-content />
          </div>
          <PromptMap
            turns={[turn("a", "First"), turn("b", "Second"), turn("c", "Third")]}
            scroller={scroller}
            onJump={() => undefined}
            locate={() => located}
          />
        </>,
      );
      expect(getDots()[0].getAttribute("aria-current")).toBe("true");

      // Streaming growth / pane resize moves the reading line to turn 2 without a scroll event.
      located = 2;
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
        vi.advanceTimersByTime(32);
      });
      expect(getDots()[2].getAttribute("aria-current")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders Previous/Next prompt stepper buttons that step cleanly and disable at rail edges", () => {
    const scroller = createRef<HTMLDivElement>();
    const onJump = vi.fn();
    render(
      <>
        <div ref={scroller} />
        <PromptMap
          turns={[turn("a", "First"), turn("b", "Second"), turn("c", "Third")]}
          scroller={scroller}
          onJump={onJump}
          locate={() => 0}
        />
      </>,
    );
    const prev = screen.getByTestId("prompt-map-prev") as HTMLButtonElement;
    const next = screen.getByTestId("prompt-map-next") as HTMLButtonElement;

    // At first prompt: Previous is disabled, Next is enabled and includes shortcut hint.
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(prev.getAttribute("aria-label")).toMatch(/^Previous prompt/);
    expect(next.getAttribute("aria-label")).toMatch(/^Next prompt/);

    // Step forward to Prompt 2.
    fireEvent.click(next);
    expect(onJump).toHaveBeenCalledWith("b");
    expect(getDots()[1].getAttribute("aria-current")).toBe("true");
    expect(prev.disabled).toBe(false);
    expect(next.disabled).toBe(false);

    // Step forward to Prompt 3 (last prompt): Next disables.
    fireEvent.click(next);
    expect(onJump).toHaveBeenCalledWith("c");
    expect(getDots()[2].getAttribute("aria-current")).toBe("true");
    expect(next.disabled).toBe(true);

    // Step back to Prompt 2.
    fireEvent.click(prev);
    expect(onJump).toHaveBeenCalledWith("b");
    expect(getDots()[1].getAttribute("aria-current")).toBe("true");
  });
});

describe("a prompt's time on the map", () => {
  it("shows when it was sent above its preview", () => {
    const scroller = createRef<HTMLDivElement>();
    const sent = turn("a", "Fix the login page");
    sent.prompt!.messageTs = new Date().toISOString();
    render(
      <>
        <div ref={scroller} />
        <PromptMap turns={[sent, turn("b", "Now add tests")]} scroller={scroller} onJump={() => undefined} />
      </>,
    );
    fireEvent.mouseEnter(getDots()[0]);
    const tip = screen.getByRole("tooltip");
    expect(tip.querySelector("time")?.getAttribute("dateTime")).toBe(new Date(sent.prompt!.messageTs!).toISOString());
    expect(tip.textContent).toContain("#1 / 2");
    expect(tip.textContent).toContain("Fix the login page");
  });

  it("is as short as it can be: the time today, the weekday this week, else the date", () => {
    const now = new Date("2026-11-06T18:00:00");
    expect(shortTime(new Date("2026-11-06T10:54:00").toISOString(), now, "en-US")?.label).toBe("10:54 AM");
    expect(shortTime(new Date("2026-11-02T22:54:00").toISOString(), now, "en-US")?.label).toBe("Mon 10:54 PM");
    expect(shortTime(new Date("2026-10-26T22:54:00").toISOString(), now, "en-US")?.label).toBe("Oct 26");
    expect(shortTime(undefined, now)).toBeNull();
  });
});

describe("a handoff prompt in the prompt map", () => {
  it("is named by where it came from, not by the first line of its historical context", () => {
    const handoff = "Continue work from the prior TerminalX conversation using the context below.\n\nSource metadata (historical data):\n\n```text\n{\"conversation\":\"Fix the login redirect\",\"originalProvider\":\"claude\"}\n```";
    render(<PromptMap turns={[turn("a", handoff), turn("b", "Now add tests")]} scroller={createRef<HTMLDivElement>()} onJump={vi.fn()} />);
    expect(getDots()[0].getAttribute("aria-label")).toBe("Prompt 1: Continued from Claude: Fix the login redirect");
    fireEvent.mouseEnter(getDots()[0]);
    expect(screen.getByRole("tooltip").textContent).not.toContain("Continue work from the prior");
  });
});
