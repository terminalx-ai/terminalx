import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : () => null) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  WithTooltip: ({ children }: { children: ReactNode }) => children,
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import { Chat, visibleTurns } from "./Chat";
import { buildTranscript } from "@/lib/transcript";
import { syntheticLog } from "@/demo/synthetic";
import type { StreamBlock } from "@/lib/agentEvents";
import type { AgentEvent } from "@/types/events";
import { READER_SCROLL_EVENT } from "@/lib/shellScroll";
import { TooltipProvider } from "@/components/ui/tooltip";
import { registerShortcut } from "@/lib/hotkeys";
import { setPrefs } from "@/lib/prefs";

// jsdom lays nothing out, so this models the one box that matters: a scroller
// of fixed height over content whose children stack at known heights. Like a
// browser, writing scrollTop clamps it and the scroll event arrives later, in
// frame(), which also delivers ResizeObserver notifications.
const VIEWPORT = 600;
const TURN = 300;
const OTHER = 20;

let heights: Map<string, number>;
let scroller: HTMLElement;
let content: HTMLElement;
let top = 0;
let dispatchedTop = 0;
const observers: ResizeObserverCallback[] = [];

const heightOf = (el: Element) => {
  // A spacer standing for turns that are not drawn is as tall as its style says.
  if (el.hasAttribute("data-spacer")) return parseFloat((el as HTMLElement).style.height) || 0;
  if (el.hasAttribute("data-before-turns")) return heights.get("__before_turns__") ?? 0;
  const key = el.getAttribute("data-turn");
  return key ? heights.get(key) ?? TURN : OTHER;
};
const contentHeight = () => [...content.children].reduce((sum, c) => sum + heightOf(c), 0);
const maxTop = () => Math.max(0, contentHeight() - VIEWPORT);
const setTop = (value: number) => {
  top = Math.min(Math.max(0, value), maxTop());
};

class CapturingResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    observers.push(callback);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function mountScrollModel(container: HTMLElement) {
  content = container.querySelector("[data-turn]")!.parentElement!;
  scroller = content.parentElement!;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => VIEWPORT });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => contentHeight() });
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: setTop });
  scroller.scrollTo = ((opts: ScrollToOptions) => setTop(opts.top ?? top)) as typeof scroller.scrollTo;
}

/** One rendering frame: pending scroll event, then resize notifications. */
function frame() {
  act(() => {
    if (top !== dispatchedTop) {
      dispatchedTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    }
    observers.forEach((notify) => notify([], {} as ResizeObserver));
  });
}

/** A wheel/trackpad step: the wheel event, then the scroll it causes. */
function wheel(deltaY: number) {
  act(() => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY }));
  });
  setTop(top + deltaY);
  frame();
}

const distFromBottom = () => maxTop() - top;
/** How many pixels of the view lie over the space that stands for turns not drawn. */
const overSpacer = () =>
  [...content.querySelectorAll<HTMLElement>(":scope > [data-spacer]")].reduce((sum, spacer) => {
    const { top: from, bottom: to } = spacer.getBoundingClientRect();
    return sum + Math.max(0, Math.min(to, VIEWPORT) - Math.max(from, 0));
  }, 0);
/** Turns of 180–540 px. */
const shortTurn = (index: number) => 180 + (index % 7) * 60;
/** Every third turn 3000–6000 px, far taller than the drawn band reaches past the view (#771). */
const tallTurn = (index: number) => (index % 3 === 1 ? 3000 + (index % 4) * 1000 : shortTurn(index));
const latestShown = () => {
  // Keep the role/name check local: a long transcript has thousands of prompt-map buttons.
  const button = screen.getByText("Latest", { selector: "button" });
  return within(button.parentElement!).getByRole("button", { name: /latest/i }).parentElement!.classList.contains("opacity-100");
};

function setup(turnCount: number, log = syntheticLog(turnCount, true)) {
  const transcript = buildTranscript(log, true);
  const lastKey = transcript.turns[transcript.turns.length - 1].key;
  const props = {
    sessionId: "s",
    transcript,
    cwd: "/tmp/repo",
    live: true,
    progressing: false,
    answering: false,
    onAnswerPermission: () => {},
    onAnswerQuestions: () => {},
    footer: null,
  };
  let seq = 0;
  const stream = (): StreamBlock[] => [
    { ref: { messageId: "m-live", index: 0 }, kind: "text", text: `streamed delta ${++seq}`, partialJson: "", done: false },
  ];
  const view = render(<Chat {...props} stream={stream()} />, { wrapper: TooltipProvider });
  mountScrollModel(view.container);
  setTop(maxTop());
  frame();
  /** Output arrives: the live turn grows, React commits, the observer fires. */
  const output = (grow = 120) => {
    heights.set(lastKey, (heights.get(lastKey) ?? TURN) + grow);
    view.rerender(<Chat {...props} stream={stream()} />);
    frame();
  };
  const turnTop = (key: string) => content.querySelector<HTMLElement>(`[data-turn="${key}"]`)!.getBoundingClientRect().top;
  return { view, transcript, output, turnTop };
}

describe("chat scroll follow", () => {
  it.each(["aborted", "new prompt", "absorbed", "queued", "queued then started"])("keeps unfinished steps under the latest follow-up (%s)", (mode) => {
    const events: AgentEvent[] = [];
    const push = (payload: AgentEvent["payload"]) => {
      const seq = events.length + 1;
      events.push({ id: String(seq), seq, ts: "2026-12-14T07:00:00Z", sessionId: "s", tabId: "t", harness: "codex", payload });
      return seq;
    };
    const plan = (done: number) => {
      const steps = ["Inspect", "Assign", "Implement", "Verify", "Report"].map((title, i) => ({
        title, status: i < done ? "done" : i === done ? "in_progress" : "pending",
      }));
      const callId = "steps-" + done;
      push({ type: "tool_call_started", name: "mcp__terminalx__update_steps", toolType: "plan", callId, input: { steps } });
      push({ type: "tool_call_completed", callId, result: { text: "OK", isError: false } });
    };
    push({ type: "user_message", text: "Fix the issue", queued: false });
    plan(2);
    if (mode === "aborted") push({ type: "turn_completed", status: "aborted", authFailed: false });
    const promptSeq = push({ type: "user_message", text: "Include mobile", queued: mode === "absorbed" || mode.startsWith("queued") });
    if (mode === "absorbed") push({ type: "prompt_absorbed", promptSeq });
    if (mode === "queued then started") {
      push({ type: "turn_completed", status: "aborted", authFailed: false });
      push({ type: "turn_started", promptSeq });
    }
    const chat = () => <Chat sessionId="s" transcript={buildTranscript(events, true)} live progressing answering={false}
      stream={[]} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />;
    const view = render(chat(), { wrapper: TooltipProvider });
    const current = () => within(Array.from(view.container.querySelectorAll<HTMLElement>("[data-turn]")).at(-1)!);
    const box = current().getByTestId("running-steps-box");
    expect(current().getByText("Include mobile").compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(box).getByTestId("running-steps-progress").textContent).toBe("2/5 done");
    expect([...box.querySelectorAll("li")].map((li) => li.dataset.stepStatus)).toEqual(["done", "done", "in_progress", "pending", "pending"]);
    plan(3);
    view.rerender(chat());
    expect(current().getByTestId("running-steps-progress").textContent).toBe("3/5 done");
    push({ type: "turn_completed", status: "ok", authFailed: false });
    push({ type: "user_message", text: "A new task", queued: false });
    view.rerender(chat());
    expect(current().queryByTestId("running-steps-box")).toBeNull();
  });

  it("shows a reported goal above the scroller before the first turn and hides a cleared goal", () => {
    const event: AgentEvent = { id: "goal", seq: 1, sessionId: "s", tabId: "t", harness: "codex", ts: "",
      payload: { type: "goal_updated", goal: { objective: "Finish the migration", status: "active", tokenBudget: 1000, tokensUsed: 0 } } };
    const props = { sessionId: "s", live: false, progressing: false, answering: false, stream: [], onAnswerPermission: () => {}, onAnswerQuestions: () => {}, footer: null };
    const view = render(<Chat {...props} transcript={buildTranscript([event], false)} />, { wrapper: TooltipProvider });
    const banner = screen.getByRole("region", { name: "Codex goal" });
    expect(banner.textContent).toContain("Finish the migration");
    expect(view.container.querySelector("[data-chat-scroller]")?.contains(banner)).toBe(false);
    // The banner shares main's focusable chat root; it must not replace search.
    fireEvent.pointerDown(banner);
    const region = view.container.querySelector('[data-find-scope="chat"]');
    expect(document.activeElement).toBe(region);
    fireEvent.keyDown(document.activeElement!, { key: "f", ctrlKey: true });
    expect(screen.getByRole("textbox", { name: "Find in chat" })).toBeDefined();
    expect(screen.getByRole("region", { name: "Codex goal" })).toBe(banner);
    view.rerender(<Chat {...props} transcript={buildTranscript([event, { ...event, id: "clear", seq: 2, payload: { type: "goal_cleared" } }], false)} />);
    expect(screen.queryByRole("region", { name: "Codex goal" })).toBeNull();
  });

  it("shows confirmed compaction while ordinary work is idle", () => {
    const scope = { sessionId: "s", tabId: "t", conversationId: null, provider: "claude", threadId: "thread", subagentId: null };
    const events: AgentEvent[] = [
      { id: "open", seq: 1, sessionId: "s", tabId: "t", harness: "claude", ts: "", payload: { type: "context_compaction_lifecycle", persisted: true, evidence: { scope, type: "connection_opened", generation: 1 } } },
      { id: "start", seq: 2, sessionId: "s", tabId: "t", harness: "claude", ts: "", payload: { type: "context_compaction_lifecycle", persisted: true, confirmedStart: true, evidence: { scope, type: "item_started", generation: 1, turnId: "turn", itemId: "item" } } },
    ];
    const transcript = buildTranscript(events, false, { compactionContinuityKnown: true });
    render(<Chat sessionId="s" transcript={transcript} cwd="/tmp/repo" live={false} progressing={false} answering={false} stream={[]} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />);
    expect(screen.getByText("Compacting context…")).toBeDefined();
    expect(screen.queryByText("Context compacted")).toBeNull();
  });

  beforeEach(() => {
    heights = new Map();
    top = 0;
    dispatchedTop = 0;
    observers.length = 0;
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    // Nor does it answer media queries; reduced motion keeps the raccoon still.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduced-motion"),
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      let y = 0;
      if (this !== content) {
        // Something inside a turn is taken to be at the turn's top.
        const turn = this.parentElement?.closest<HTMLElement>("[data-turn]");
        if (turn && content.contains(turn)) return turn.getBoundingClientRect();
        if (this.parentElement !== content) return new DOMRect(0, 0, 0, 0);
        for (let c = this.previousElementSibling; c; c = c.previousElementSibling) y += heightOf(c);
      }
      return new DOMRect(0, y - top, 0, this === content ? contentHeight() : heightOf(this));
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("follows new output while at the bottom", () => {
    const { output } = setup(4);
    output();
    output();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
  });

  it("does not revisit offscreen turns for streaming deltas, including live height growth", () => {
    const { transcript, output } = setup(1000);
    const offscreenKeyReads = vi.fn();
    for (const turn of transcript.turns.slice(0, 900)) {
      const key = turn.key;
      Object.defineProperty(turn, "key", { get: () => { offscreenKeyReads(); return key; } });
    }
    expect(content.querySelectorAll("[data-turn]").length).toBeLessThan(25);
    for (let i = 0; i < 60; i++) output(i % 2 ? 0 : 12);
    expect(offscreenKeyReads).not.toHaveBeenCalled();
    expect(distFromBottom()).toBe(0);
    expect(overSpacer()).toBe(0);
  });

  it("rebuilds cached offsets when a transcript is shortened", () => {
    const { view, transcript } = setup(100);
    expect(heightOf(content.querySelector("[data-spacer]")!)).toBeGreaterThan(1000);
    const shortened = { ...transcript, turns: transcript.turns.slice(0, 4) };
    view.rerender(<Chat sessionId="s" transcript={shortened} stream={[]} live answering={false}
      onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />);
    frame();
    expect([...content.querySelectorAll<HTMLElement>("[data-turn]")].map((node) => node.dataset.turn))
      .toEqual(shortened.turns.map((turn) => turn.key));
    expect([...content.querySelectorAll("[data-spacer]")].map(heightOf)).toEqual([0, 0]);
    expect(distFromBottom()).toBe(0);
  });

  it.each(["activity", "prompt"])("keeps following the chat while scrolling inside a long %s", (kind) => {
    const { output } = setup(4);
    const list = document.createElement("div");
    list.dataset.chatScrollbox = kind;
    Object.defineProperties(list, { clientHeight: { value: 380 }, scrollHeight: { value: 3500 } });
    scroller.append(list);
    list.scrollTop = 200;
    fireEvent.wheel(list, { deltaY: -20 });
    list.scrollTop = 0;
    fireEvent.wheel(list, { deltaY: -20 });
    output();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
    list.remove();
  });

  it("keeps a small upward step inside the near-bottom zone through a render and resize", () => {
    const { output } = setup(4);
    wheel(-8);
    const kept = top;
    output();
    expect(top).toBe(kept);
    expect(latestShown()).toBe(true);
  });

  it("walks upward in slow increments without snapping back, idle or streaming", () => {
    const { output } = setup(4);
    const start = top;
    for (let i = 1; i <= 12; i++) {
      wheel(-3);
      if (i % 2) output();
      else frame();
      expect(top).toBe(start - 3 * i);
    }
  });

  it("releases following on an upward scrollbar drag with no wheel", () => {
    const { output } = setup(4);
    fireEvent.pointerDown(scroller);
    setTop(top - 20);
    frame();
    fireEvent.pointerUp(window);
    const kept = top;
    output();
    expect(top).toBe(kept);
  });

  it("keeps following through an upward layout nudge the reader didn't make", () => {
    const { output } = setup(12);
    // Chromium moved a pinned scroller up 16.5px mid-backfill with no input.
    setTop(top - 16.5);
    frame();
    output();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
  });

  it("takes the bottom back from a layout nudge at once, with no output to wait for", () => {
    setup(12);
    // An idle transcript (or one about to grow by someone else's turn): a
    // nudge with no input left it short of the bottom until the next output.
    setTop(top - 16);
    frame();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
  });

  it("follows a turn another person drives, start to finish", () => {
    const { view, transcript, output } = setup(4);
    // Their prompt and its output arrive as events like the reader's own: a new last turn, then growth.
    const theirs = buildTranscript(syntheticLog(5, true), true);
    expect(theirs.turns.length).toBeGreaterThan(transcript.turns.length);
    view.rerender(
      <Chat sessionId="s" transcript={theirs} stream={[]} cwd="/tmp/repo" live progressing={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />,
    );
    frame();
    expect(distFromBottom()).toBe(0);
    output();
    output();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
  });

  it("lets go when the reader scrolls up with the keyboard, and stays where they went", () => {
    const { output } = setup(4);
    act(() => {
      scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    });
    setTop(top - 300);
    frame();
    const kept = top;
    output();
    expect(top).toBe(kept);
    expect(latestShown()).toBe(true);
  });

  it("lets go for a link that jumps within the transcript", () => {
    const { output } = setup(4);
    act(() => {
      scroller.dispatchEvent(new Event(READER_SCROLL_EVENT));
    });
    setTop(top - 250);
    frame();
    const kept = top;
    output();
    expect(top).toBe(kept);
  });

  it("resumes following when the reader scrolls back down to the bottom", () => {
    const { output } = setup(4);
    wheel(-200);
    output();
    expect(distFromBottom()).toBeGreaterThan(200);
    wheel(distFromBottom() - 10);
    output();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
  });

  it("offers no way down when a jump leaves the end of the chat on screen", () => {
    // One short turn: the whole chat fits, so nothing the reader does can scroll back to its end.
    const { output } = setup(1);
    expect(maxTop()).toBe(0);
    act(() => { scroller.dispatchEvent(new Event(READER_SCROLL_EVENT)); });
    frame();
    expect(latestShown()).toBe(false);
    // Once the answer outgrows the view there is something below, and the view still stays where the reader went.
    output(900);
    expect(top).toBe(0);
    expect(latestShown()).toBe(true);
  });

  it("jump to latest restores following", () => {
    const { output } = setup(4);
    wheel(-500);
    fireEvent.click(screen.getByRole("button", { name: /latest/i }));
    frame();
    output();
    expect(distFromBottom()).toBe(0);
    expect(latestShown()).toBe(false);
  });

  it("keeps a clamp from shrinking content pinned", () => {
    const { transcript, output } = setup(4);
    const lastKey = transcript.turns[transcript.turns.length - 1].key;
    output(400);
    heights.set(lastKey, TURN);
    frame();
    output();
    expect(distFromBottom()).toBe(0);
  });

  // #727: only the turns near the view are drawn. One drawn for the first
  // time is rarely as tall as its spacer took it to be; the turn the reader
  // is on stays exactly where their scrolling put it.
  // #771: a turn taller than the overscan is drawn the whole time it is on
  // screen, its first screen too, not left out of the band for a spacer.
  it.each([
    ["of 180–540 px", shortTurn],
    ["up to 6000 px, taller than the overscan", tallTurn],
  ])("draws only the turns near the view, and holds the reader's turn as turns above are drawn: turns %s", (_, turnHeight) => {
    const keys = buildTranscript(syntheticLog(100, true), true).turns.map((turn) => turn.key);
    keys.forEach((key, index) => heights.set(key, turnHeight(index)));
    const { turnTop } = setup(100);
    const drawn = () => content.querySelectorAll("[data-turn]").length;
    expect(drawn()).toBeLessThan(25);
    expect(content.querySelector(`[data-turn="${keys.at(-1)}"]`)).not.toBeNull();
    expect(distFromBottom()).toBe(0);

    for (let step = 0; step < 15; step++) {
      // The turn at the view's top: the first drawn one with any of it on screen.
      const node = [...content.querySelectorAll<HTMLElement>("[data-turn]")].find((turn) => turn.getBoundingClientRect().bottom > 0);
      expect(node?.getBoundingClientRect().top, `step ${step}: a drawn turn at the view's top`).toBeLessThan(VIEWPORT);
      const reading = node!.dataset.turn!;
      const seen = turnTop(reading);
      wheel(-250);
      expect(turnTop(reading), `step ${step}`).toBe(seen + 250);
      expect(overSpacer(), `step ${step}: the view over spacers`).toBe(0);
      expect(drawn()).toBeLessThan(25);
    }
    expect(content.querySelector(`[data-turn="${keys.at(-1)}"]`)).toBeNull();
    expect(latestShown()).toBe(true);
  });

  // #771: the band is worked out on the heights just measured, and runs
  // through the turn holding its lower edge, so a reply taller than the
  // overscan never leaves the view empty, scrolling either way, right after
  // a step or once the reader holds still.
  it("never leaves the view over spacers while scrolling past turns taller than the overscan", () => {
    const keys = buildTranscript(syntheticLog(120, true), true).turns.map((turn) => turn.key);
    keys.forEach((key, index) => heights.set(key, tallTurn(index)));
    setup(120);
    // A fixed sequence, so a failing step can be told apart and replayed.
    let seed = 771;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const runs: [string, number[]][] = [
      ["small steps up", Array.from({ length: 40 }, () => -120)],
      ["large steps, mostly up", Array.from({ length: 40 }, () => (random() < 0.7 ? -1 : 1) * Math.round(200 + random() * 1300))],
      ["small steps both ways", Array.from({ length: 40 }, () => (random() < 0.5 ? -1 : 1) * Math.round(40 + random() * 300))],
      ["large steps down", Array.from({ length: 20 }, () => Math.round(200 + random() * 1300))],
    ];
    for (const [run, steps] of runs) {
      steps.forEach((delta, step) => {
        wheel(delta);
        expect(overSpacer(), `${run}, step ${step} (${delta} px) at ${top}: right after it`).toBe(0);
        frame();
        frame();
        frame();
        expect(overSpacer(), `${run}, step ${step} (${delta} px) at ${top}: settled`).toBe(0);
      });
    }
  }, Math.max(60_000, Number(process.env.VITEST_SLOW_TEST_TIMEOUT_MS) || 0));

  // #727: a turn scrolled far from the view is not drawn. What the reader
  // opened in it is the chat's to keep, so it comes back as they left it.
  it("keeps a turn's tool calls unfolded after it was scrolled out of the drawn band and back", () => {
    setPrefs({ foldToolCalls: true });
    const { transcript } = setup(100);
    const key = transcript.turns.at(-2)!.key;
    const fold = () => content.querySelector<HTMLElement>(`[data-turn="${key}"]`)?.querySelector<HTMLElement>("button[aria-expanded]") ?? null;
    expect(fold()!.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold()!);
    expect(fold()!.getAttribute("aria-expanded")).toBe("true");
    for (let step = 0; step < 40 && fold(); step++) wheel(-400);
    expect(fold(), "scrolled out of the drawn band").toBeNull();
    setTop(maxTop());
    frame();
    frame();
    expect(fold()!.getAttribute("aria-expanded")).toBe("true");
    // Another turn's fold was never opened, and is not now.
    const other = content.querySelector<HTMLElement>(`[data-turn="${transcript.turns.at(-3)!.key}"] button[aria-expanded]`)!;
    expect(other.getAttribute("aria-expanded")).toBe("false");
  });

  // #727: a link to a place in a turn that is not drawn draws every turn to
  // find it, brings it to the top, and goes back to drawing the turns near it.
  it("follows a link to a place in a turn that is not drawn", () => {
    const log = syntheticLog(80, true);
    const answers = log.flatMap((event, index) => (event.payload.type === "assistant_text" ? [index] : []));
    const place = (index: number, text: string) => {
      log[index] = { ...log[index], payload: { type: "assistant_text", text } };
    };
    place(answers[3], 'The plan is <span id="the-plan">here</span>.');
    place(answers.at(-1)!, "As [the plan](#the-plan) says.");
    const { transcript } = setup(80, log);
    scroller.style.overflowY = "auto";
    const far = transcript.turns[3].key;
    const drawn = () => content.querySelectorAll("[data-turn]").length;
    expect(content.querySelector(`[data-turn="${far}"]`)).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "the plan" }));
    expect(content.querySelector("#the-plan")).not.toBeNull();
    expect(content.querySelector<HTMLElement>(`[data-turn="${far}"]`)!.getBoundingClientRect().top).toBe(0);
    expect(drawn()).toBeLessThan(25);
    frame();
    expect(content.querySelector<HTMLElement>(`[data-turn="${far}"]`)!.getBoundingClientRect().top).toBe(0);
    expect(latestShown()).toBe(true);
  });

  it("finds and highlights a far-off Markdown phrase without mounting the full transcript", async () => {
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal("Highlight", class extends Set<Range> { priority = 0; constructor(...ranges: Range[]) { super(ranges); } });
    vi.stubGlobal("CSS", { escape: CSS.escape.bind(CSS), highlights });
    const log = syntheticLog(150, true);
    const answer = log.filter((event) => event.payload.type === "assistant_text")[3];
    answer.payload = { type: "assistant_text", text: "The **elusive** [file](https://example.test) is here. Another elusive file." };
    const { transcript, view } = setup(150, log);
    const far = transcript.turns[3].key;
    expect(content.querySelector(`[data-turn="${far}"]`)).toBeNull();
    const region = scroller.closest<HTMLElement>('[data-find-scope="chat"]')!;
    fireEvent.pointerDown(content);
    expect(document.activeElement).toBe(region);
    fireEvent.keyDown(region, { key: "f", ctrlKey: true });
    const field = screen.getByRole("textbox", { name: "Find in chat" });
    fireEvent.change(field, { target: { value: "elusive file" } });
    expect(screen.getByRole("status").textContent).toBe("1 of 2");
    expect(content.querySelector(`[data-turn="${far}"]`)).not.toBeNull();
    expect(content.querySelectorAll("[data-turn]").length).toBeLessThan(25);
    const shownTop = content.querySelector<HTMLElement>(`[data-turn="${far}"]`)!.getBoundingClientRect().top;
    expect(shownTop).toBeGreaterThanOrEqual(0);
    expect(shownTop).toBeLessThan(VIEWPORT);
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    }); // MutationObserver schedules rAF paint for the newly mounted row (P-74).
    const selected = () => [...highlights.entries()].find(([name]) => name.endsWith("-active"))![1];
    expect([...selected()].map((range) => range.toString())).toEqual(["elusive file"]);
    fireEvent.keyDown(field, { key: "g", ctrlKey: true });
    expect(screen.getByRole("status").textContent).toBe("2 of 2");
    fireEvent.keyDown(field, { key: "g", ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("status").textContent).toBe("1 of 2");
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(screen.getByRole("status").textContent).toBe("2 of 2");
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("status").textContent).toBe("2 of 2");
    const updated = { ...transcript, turns: [...transcript.turns, { ...transcript.turns.at(-1)!, key: "new", work: [], prompt: { seq: 99999, ts: "", text: "A new prompt" } }] };
    view.rerender(<Chat sessionId="s" transcript={updated} stream={[]} live answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />);
    frame();
    expect(content.querySelector(`[data-turn="${far}"]`)).not.toBeNull();
    expect(latestShown()).toBe(true);
    const interrupt = vi.fn();
    const unbind = registerShortcut("session.interrupt", interrupt, { global: true });
    try {
      fireEvent.keyDown(field, { key: "Escape" });
      expect(screen.queryByRole("search", { name: "Find in chat" })).toBeNull();
      expect(interrupt).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(region);
      expect(highlights.size).toBe(0);
    } finally { unbind(); }
  });

  it("reveals folded reasoning and grouped Read output beyond its preview, then restores folds", () => {
    setPrefs({ foldToolCalls: true });
    const { transcript, view } = setup(4);
    const first = transcript.turns[0];
    const updated = { ...transcript, turns: [{ ...first, completed: { status: "ok", ts: "" }, work: [
      { kind: "reasoning" as const, key: "thought", seq: 1, text: "Consider the hidden clue" },
      { kind: "tool_group" as const, key: "group", name: "Read", calls: [
        { callId: "one", seq: 2, name: "Read", toolType: "file_read", input: {}, result: { isError: false, text: "x".repeat(21000) + "hidden clue" } },
        { callId: "two", seq: 3, name: "Read", toolType: "file_read", input: {}, result: { isError: false, text: "other" } },
      ] },
      { kind: "text" as const, key: "answer", seq: 4, text: "Finished." },
    ] }, ...transcript.turns.slice(1)] };
    view.rerender(<Chat sessionId="s" transcript={updated} stream={[]} live={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={<textarea aria-label="Composer" />} />);
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    fireEvent.keyDown(composer, { key: "f", ctrlKey: true });
    const field = screen.getByRole("textbox", { name: "Find in chat" });
    fireEvent.change(field, { target: { value: "hidden clue" } });
    expect(screen.getByRole("status").textContent).toBe("1 of 2");
    expect(screen.getByText("Consider the hidden clue")).toBeTruthy();
    fireEvent.keyDown(field, { key: "g", ctrlKey: true });
    expect(screen.getByRole("status").textContent).toBe("2 of 2");
    expect(screen.getByText("x".repeat(21000) + "hidden clue")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Tool output" }));
    expect(screen.getByRole("status").textContent).toBe("1 of 1");
    expect(screen.queryByText("x".repeat(21000) + "hidden clue")).toBeNull();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByText("Consider the hidden clue")).toBeNull();
    expect(document.activeElement).toBe(composer);
  });

  it("jumps cleanly to a far virtualized turn from the prompt dot rail and briefly highlights it", () => {
    vi.useFakeTimers();
    setPrefs({ promptMap: true });
    const { transcript } = setup(60);
    const map = screen.getByTestId("prompt-map");
    const dots = within(map.querySelector("ol")!).getAllByRole("button");
    expect(dots).toHaveLength(60);
    // At the bottom edge of a 60-prompt session, the very last dot is active.
    act(() => {
      vi.advanceTimersByTime(32);
    });
    expect(dots[59].getAttribute("aria-current")).toBe("true");

    const farKey = transcript.turns[4].key;
    expect(content.querySelector(`[data-turn="${farKey}"]`)).toBeNull();

    // Clicking dot #5 jumps to the off-screen turn, mounts it, and applies a brief highlight pulse.
    fireEvent.click(dots[4]);
    frame();
    const targetNode = content.querySelector<HTMLElement>(`[data-turn="${farKey}"]`);
    expect(targetNode).not.toBeNull();
    expect(targetNode!.getAttribute("data-jump-highlighted")).toBe("true");
    expect(dots[4].getAttribute("aria-current")).toBe("true");

    // Highlight clears automatically after its ~1.15s pulse.
    act(() => {
      vi.advanceTimersByTime(1250);
    });
    expect(targetNode!.getAttribute("data-jump-highlighted")).toBeNull();
  });

  it("toggles the prompt dot rail cleanly via the general.promptMap preference", () => {
    setPrefs({ promptMap: true });
    setup(4);
    expect(screen.getByTestId("prompt-map")).toBeTruthy();

    act(() => {
      setPrefs({ promptMap: false });
    });
    expect(screen.queryByTestId("prompt-map")).toBeNull();

    act(() => {
      setPrefs({ promptMap: true });
    });
    expect(screen.getByTestId("prompt-map")).toBeTruthy();
  });

  it("navigates between prompts with Previous/Next prompt keyboard shortcuts without hijacking text inputs", () => {
    vi.useFakeTimers();
    setPrefs({ promptMap: true });
    const { transcript } = setup(5);
    const region = scroller.closest<HTMLElement>('[data-find-scope="chat"]')!;
    fireEvent.pointerDown(content);
    expect(document.activeElement).toBe(region);

    // Starting at the bottom (prompt 5), Alt+Shift+Up jumps to prompt 4 and highlights it.
    fireEvent.keyDown(region, { key: "ArrowUp", code: "ArrowUp", altKey: true, shiftKey: true });
    frame();
    const prevKey = transcript.turns[3].key;
    expect(content.querySelector<HTMLElement>(`[data-turn="${prevKey}"]`)?.getAttribute("data-jump-highlighted")).toBe("true");

    // Alt+Shift+Down returns to prompt 5 and highlights it.
    fireEvent.keyDown(region, { key: "ArrowDown", code: "ArrowDown", altKey: true, shiftKey: true });
    frame();
    const lastKey = transcript.turns[4].key;
    expect(content.querySelector<HTMLElement>(`[data-turn="${lastKey}"]`)?.getAttribute("data-jump-highlighted")).toBe("true");
  });

  it("offsets the prompt rail cleanly below ChatFind and above dynamic footer / SideQuestionDrawer height", () => {
    setPrefs({ promptMap: true });
    setup(4);
    const railWrapper = screen.getByTestId("prompt-map").parentElement!;
    expect(railWrapper.style.top).toBe("0px");
    expect(railWrapper.className).toContain("@container/prompt-rail");

    // Opening ChatFind offsets the prompt rail top by 52px so it clears the find bar.
    const region = scroller.closest<HTMLElement>('[data-find-scope="chat"]')!;
    fireEvent.pointerDown(content);
    fireEvent.keyDown(region, { key: "f", ctrlKey: true });
    expect(screen.getByTestId("chat-find")).toBeTruthy();
    expect(railWrapper.style.top).toBe("52px");

    // Closing ChatFind restores top to 0px.
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Find in chat" }), { key: "Escape" });
    expect(railWrapper.style.top).toBe("0px");

    // Growing footer (e.g. when SideQuestionDrawer opens) updates the rail bottom clearance.
    const footerWrapper = screen.getByText("Latest", { selector: "button" }).parentElement!.parentElement!;
    Object.defineProperty(footerWrapper, "offsetHeight", { configurable: true, get: () => 260 });
    frame();
    expect(railWrapper.style.bottom).toBe("260px");
  });

  it("tracks numeric unread count on the Latest pill while scrolled away and resets on return to bottom", () => {
    const idleLog4 = syntheticLog(4, false);
    const { view } = setup(4, idleLog4);
    const baseProps = {
      sessionId: "s",
      cwd: "/tmp/repo",
      live: false,
      progressing: false,
      answering: false,
      stream: [] as StreamBlock[],
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      footer: null,
    };
    view.rerender(<Chat {...baseProps} transcript={buildTranscript(idleLog4, false)} />);
    setTop(maxTop());
    frame();

    // Scroll away from bottom: no unread count badge yet.
    wheel(-260);
    expect(screen.queryByTestId("latest-unread-count")).toBeNull();

    // One new turn arrives while scrolled up -> "1 new".
    view.rerender(<Chat {...baseProps} transcript={buildTranscript(syntheticLog(5, false), false)} />);
    frame();
    expect(screen.getByTestId("latest-unread-count").textContent).toBe("1 new");
    const latestBtn = screen.getByText("Latest", { selector: "button" });
    expect(latestBtn.getAttribute("aria-label")).toContain("1 new");

    // Second new turn arrives -> "2 new".
    view.rerender(<Chat {...baseProps} transcript={buildTranscript(syntheticLog(6, false), false)} />);
    frame();
    expect(screen.getByTestId("latest-unread-count").textContent).toBe("2 new");
    expect(latestBtn.getAttribute("aria-label")).toContain("2 new");

    // Clicking Latest jumps back to bottom and clears the unread counter.
    fireEvent.click(latestBtn);
    frame();
    expect(screen.queryByTestId("latest-unread-count")).toBeNull();
  });

  it("surfaces streaming, unread, and pending activity cues on the Latest button while scrolled up", () => {
    const { view, transcript, output } = setup(4);
    wheel(-200);
    // Live streaming turn surfaces streaming indicator dot while scrolled away.
    const latestBtn = screen.getByText("Latest", { selector: "button" });
    expect(latestBtn.getAttribute("data-latest-state")).toBe("streaming");
    expect(within(latestBtn).getByTestId("latest-activity-dot").getAttribute("data-status-pinwheel")).toBe("working");

    // Settled idle transcript with new turn arriving while scrolled up surfaces unread cue.
    const idleTranscript = buildTranscript(syntheticLog(4, false), false);
    const props = {
      sessionId: "s",
      cwd: "/tmp/repo",
      live: false,
      progressing: false,
      answering: false,
      stream: [] as StreamBlock[],
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      footer: null,
    };
    view.rerender(<Chat {...props} transcript={idleTranscript} />);
    fireEvent.click(latestBtn);
    frame();
    wheel(-200);
    expect(latestBtn.getAttribute("data-latest-state")).toBe("idle");
    expect(within(latestBtn).queryByTestId("latest-activity-dot")).toBeNull();

    const newerTranscript = buildTranscript(syntheticLog(5, false), false);
    view.rerender(<Chat {...props} transcript={newerTranscript} />);
    expect(latestBtn.getAttribute("data-latest-state")).toBe("unread");
    expect(within(latestBtn).getByTestId("latest-activity-dot")).toBeTruthy();

    // Pending approval/question escalates the Latest pill to pending state.
    view.rerender(
      <Chat
        {...props}
        transcript={{
          ...transcript,
          pendingAsks: [{
            kind: "permission",
            requestId: "req-1",
            toolUseId: "tu-1",
            seq: 99,
            toolName: "Bash",
            input: { command: "ls" },
            options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }],
          }],
        }}
      />,
    );
    expect(latestBtn.getAttribute("data-latest-state")).toBe("pending");
    expect(within(latestBtn).getByTestId("latest-activity-dot").getAttribute("data-status-pinwheel")).toBe("needs-you");
    output(0);
  });

  it("detaches auto-follow on an upward touch swipe during streaming", () => {
    const { output } = setup(4);
    act(() => {
      scroller.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientY: 200 } as Touch] }));
      scroller.dispatchEvent(new TouchEvent("touchmove", { touches: [{ clientY: 240 } as Touch] }));
      scroller.dispatchEvent(new TouchEvent("touchend"));
    });
    setTop(top - 40);
    frame();
    const kept = top;
    output();
    expect(top).toBe(kept);
    expect(latestShown()).toBe(true);
  });

  it("auto-loads older messages when scrolling up near top, suppresses duplicates while loading, and anchors scroll position on prepend", () => {
    const onLoadOlder = vi.fn();
    const allEvents = syntheticLog(12, false);
    const allTranscript = buildTranscript(allEvents, false);
    const tailTranscript = { ...allTranscript, turns: allTranscript.turns.slice(6) };
    const baseProps = {
      sessionId: "s",
      cwd: "/tmp/repo",
      stream: [] as StreamBlock[],
      live: false,
      progressing: false,
      answering: false,
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      onLoadOlder,
      footer: null,
    };
    const view = render(<Chat {...baseProps} transcript={tailTranscript} hasMoreOlder />, { wrapper: TooltipProvider });
    mountScrollModel(view.container);
    setTop(maxTop());
    frame();

    // Pinned at bottom with older history remaining: no manual button and no eager fetch.
    expect(screen.queryByTestId("chat-load-earlier")).toBeNull();
    expect(screen.queryByRole("button", { name: /load earlier/i })).toBeNull();
    expect(onLoadOlder).not.toHaveBeenCalled();

    // Scrolling up into the top 240px threshold auto-loads once and unpins follow mode.
    const anchorKey = tailTranscript.turns[0]!.key;
    wheel(-(maxTop() - 120));
    expect(top).toBe(120);
    expect(latestShown()).toBe(true);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // Additional upward input before loadingOlder commits does not fire duplicate calls.
    wheel(-40);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // While loadingOlder is true, show subtle loading status and keep suppressing duplicates.
    view.rerender(<Chat {...baseProps} transcript={tailTranscript} hasMoreOlder loadingOlder />);
    frame();
    expect(screen.getByTestId("chat-load-earlier-loading").textContent).toContain("Loading earlier messages…");
    wheel(-80);
    act(() => {
      scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // Prepending 6 older turns anchors scrollTop below the prepended turns so reading position does not jump or re-trigger.
    view.rerender(<Chat {...baseProps} transcript={allTranscript} hasMoreOlder loadingOlder={false} />);
    frame();
    expect(screen.queryByTestId("chat-load-earlier-loading")).toBeNull();
    expect(top).toBeGreaterThanOrEqual(240);
    const anchorRect = content.querySelector<HTMLElement>(`[data-turn="${anchorKey}"]`)!.getBoundingClientRect();
    expect(anchorRect.bottom).toBeGreaterThan(0);
    expect(anchorRect.top).toBeLessThan(VIEWPORT);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["upward wheel", () => {
      act(() => { scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 })); });
    }],
    ["keyboard PageUp", () => {
      act(() => { scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })); });
    }],
    ["keyboard Home", () => {
      act(() => { scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    }],
    ["upward touch swipe", () => {
      act(() => {
        scroller.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientY: 200 } as Touch] }));
        scroller.dispatchEvent(new TouchEvent("touchmove", { touches: [{ clientY: 240 } as Touch] }));
        scroller.dispatchEvent(new TouchEvent("touchend"));
      });
    }],
  ])("auto-loads older messages and unpins follow mode on %s at scrollTop 0", (_, trigger) => {
    const onLoadOlder = vi.fn();
    const transcript = buildTranscript(syntheticLog(4, true), true);
    const lastKey = transcript.turns[transcript.turns.length - 1]!.key;
    const baseProps = {
      sessionId: "s",
      transcript,
      cwd: "/tmp/repo",
      live: true,
      progressing: false,
      answering: false,
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      hasMoreOlder: true,
      onLoadOlder,
      footer: null,
    };
    const view = render(<Chat {...baseProps} stream={[]} />, { wrapper: TooltipProvider });
    mountScrollModel(view.container);
    // Position at scrollTop === 0 while still pinned so scrollTop cannot decrease further.
    setTop(0);
    dispatchedTop = 0;
    expect(top).toBe(0);
    expect(onLoadOlder).not.toHaveBeenCalled();

    trigger();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // Unpinned follow mode stays at top rather than snapping back to bottom on new output.
    heights.set(lastKey, (heights.get(lastKey) ?? TURN) + 120);
    view.rerender(<Chat {...baseProps} stream={[{ ref: { messageId: "m1", index: 0 }, kind: "text", text: "delta", partialJson: "", done: false }]} />);
    frame();
    expect(top).toBe(0);
    expect(latestShown()).toBe(true);
  });

  it("auto-loads older messages for an underfilled viewport and stops once filled", () => {
    const onLoadOlder = vi.fn();
    const allTranscript = buildTranscript(syntheticLog(6, false), false);
    const shortTail = { ...allTranscript, turns: allTranscript.turns.slice(-1) };
    const baseProps = {
      sessionId: "s",
      cwd: "/tmp/repo",
      stream: [] as StreamBlock[],
      live: false,
      progressing: false,
      answering: false,
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      hasMoreOlder: true,
      onLoadOlder,
      footer: null,
    };
    const view = render(<Chat {...baseProps} transcript={shortTail} />, { wrapper: TooltipProvider });
    mountScrollModel(view.container);
    expect(contentHeight()).toBeLessThanOrEqual(VIEWPORT);
    frame();
    expect(screen.queryByTestId("chat-load-earlier")).toBeNull();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // Once older turns fill past the viewport height, auto-loading stops while pinned at the bottom.
    view.rerender(<Chat {...baseProps} transcript={shortTail} loadingOlder />);
    view.rerender(<Chat {...baseProps} transcript={allTranscript} loadingOlder={false} />);
    frame();
    expect(contentHeight()).toBeGreaterThan(VIEWPORT);
    expect(distFromBottom()).toBe(0);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it("auto-loads the next older page when an unpinned reader remains within 240px of the top after a page settles", () => {
    const onLoadOlder = vi.fn();
    const transcript = buildTranscript(syntheticLog(6, false), false);
    const baseProps = {
      sessionId: "s",
      transcript,
      cwd: "/tmp/repo",
      stream: [] as StreamBlock[],
      live: false,
      progressing: false,
      answering: false,
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      hasMoreOlder: true,
      onLoadOlder,
      footer: null,
    };
    const view = render(<Chat {...baseProps} />, { wrapper: TooltipProvider });
    mountScrollModel(view.container);
    setTop(maxTop());
    frame();

    wheel(-(maxTop() - 80));
    expect(top).toBe(80);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    // Page finishes loading without adding enough content to move scrollTop past 240px.
    view.rerender(<Chat {...baseProps} loadingOlder />);
    view.rerender(<Chat {...baseProps} loadingOlder={false} />);
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
  });

  it("stops automatic retries when olderLoadError is set and only retries on manual Retry click", () => {
    const onLoadOlder = vi.fn();
    const transcript = buildTranscript(syntheticLog(6, false), false);
    const view = render(
      <Chat
        sessionId="s"
        transcript={transcript}
        cwd="/tmp/repo"
        stream={[]}
        live={false}
        progressing={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        hasMoreOlder
        olderLoadError="connection dropped"
        onLoadOlder={onLoadOlder}
        footer={null}
      />,
      { wrapper: TooltipProvider },
    );
    mountScrollModel(view.container);
    setTop(maxTop());
    frame();

    expect(screen.queryByTestId("chat-load-earlier")).toBeNull();
    const errorBanner = screen.getByTestId("chat-load-earlier-error");
    expect(errorBanner.textContent).toContain("Couldn't load earlier messages. Try again.");

    // Scrolling up to the top, wheeling at 0, pressing PageUp/Home, and touch swiping must not auto-retry.
    wheel(-maxTop());
    wheel(-120);
    act(() => {
      scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
      scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      scroller.dispatchEvent(new TouchEvent("touchstart", { touches: [{ clientY: 200 } as Touch] }));
      scroller.dispatchEvent(new TouchEvent("touchmove", { touches: [{ clientY: 240 } as Touch] }));
      scroller.dispatchEvent(new TouchEvent("touchend"));
    });
    frame();
    expect(onLoadOlder).not.toHaveBeenCalled();

    // Clicking the manual Retry button triggers onLoadOlder.
    fireEvent.click(within(errorBanner).getByRole("button", { name: "Retry" }));
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it("anchors scrollTop across beforeTurns mount, async growth taller than scrollTop, and unmount", () => {
    const transcript = buildTranscript(syntheticLog(40, false), false);
    const props = {
      sessionId: "s",
      transcript,
      cwd: "/tmp/repo",
      stream: [] as StreamBlock[],
      live: false,
      answering: false,
      onAnswerPermission: () => {},
      onAnswerQuestions: () => {},
      beforeTurns: <div data-testid="anchored-earlier">Earlier</div>,
      footer: null,
    };
    heights.set("__before_turns__", 2500);
    const view = render(<Chat {...props} />, { wrapper: TooltipProvider });
    mountScrollModel(view.container);
    setTop(maxTop());
    frame();

    // Pinned at the bottom of a 40-turn chat: beforeTurns is deferred (start > 0).
    expect(screen.queryByTestId("anchored-earlier")).toBeNull();

    // Unpin and scroll up into the top overscan window so start transitions to 0
    // and beforeTurns mounts with height 2500 (taller than remaining scrollTop).
    const anchorTurn = transcript.turns[4]!;
    wheel(-50);
    setTop(1100);
    frame();
    expect(screen.getByTestId("anchored-earlier")).toBeTruthy();
    const anchoredRectAfterMount = content.querySelector<HTMLElement>(`[data-turn="${anchorTurn.key}"]`)!.getBoundingClientRect();
    // Anchor turn stays on screen rather than teleporting +2500px offscreen into beforeTurns.
    expect(anchoredRectAfterMount.bottom).toBeGreaterThan(0);
    expect(anchoredRectAfterMount.top).toBeLessThan(VIEWPORT);

    // Async growth of beforeTurns taller than current scrollTop keeps the anchor turn fixed.
    heights.set("__before_turns__", 6500);
    frame();
    const anchoredTopAfterGrow = content.querySelector<HTMLElement>(`[data-turn="${anchorTurn.key}"]`)!.getBoundingClientRect().top;
    expect(anchoredTopAfterGrow).toBe(anchoredRectAfterMount.top);

    // Scrolling back down past OVERSCAN_PX unmounts beforeTurns and subtracts its removed
    // height from scrollTop so the turn in view moves by the wheel delta, not delta + 6500px.
    const downAnchor = transcript.turns[6]!;
    expect(screen.getByTestId("anchored-earlier")).toBeTruthy();
    const downTopBeforeUnmount = content.querySelector<HTMLElement>(`[data-turn="${downAnchor.key}"]`)!.getBoundingClientRect().top;
    wheel(700);
    expect(screen.queryByTestId("anchored-earlier")).toBeNull();
    const downTopAfterUnmount = content.querySelector<HTMLElement>(`[data-turn="${downAnchor.key}"]`)!.getBoundingClientRect().top;
    expect(downTopBeforeUnmount - downTopAfterUnmount).toBe(700);
    view.unmount();
  });
});

// #771: the band of turns drawn runs through the turn holding its lower
// edge, which is on screen when it is taller than the overscan.
describe("the turns drawn for a view", () => {
  it("draws a turn taller than the overscan while the view is wholly inside it", () => {
    const { start, end } = visibleTurns([0, 500, 5500, 6000], 1000, 600, false);
    expect(start).toBeLessThanOrEqual(1);
    expect(end).toBeGreaterThan(1);
  });

  it("draws every turn on screen, wherever the view is over turns of 1500, 3000 and 6000 px", () => {
    const sizes = [300, 1500, 220, 3000, 6000, 180, 1500, 400, 6000, 3000, 260, 1500, 6000];
    const tops = sizes.reduce((list, size) => [...list, list[list.length - 1] + size], [0]);
    const listEnd = tops[sizes.length];
    const missed: string[] = [];
    for (const viewport of [200, 600, 900, 2000]) {
      for (let top = 0; top + viewport <= listEnd; top += 10) {
        const { start, end } = visibleTurns(tops, top, viewport, false);
        for (let turn = 0; turn < sizes.length; turn++) {
          const onScreen = tops[turn] < top + viewport && tops[turn + 1] > top;
          if (onScreen && (turn < start || turn >= end)) missed.push(`turn ${turn}, view of ${viewport} px at ${top}: drew [${start}, ${end})`);
        }
      }
    }
    expect(missed.slice(0, 10)).toEqual([]);
  });
});

// #250: a prompt typed into the agent's own terminal reaches the chat from
// the CLI's record of it, so its event has text and nothing the composer adds.
describe("a prompt the composer never saw", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduced-motion"),
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("is drawn as the reader's message, ahead of the reply to it", () => {
    const base = { sessionId: "s", tabId: "t", harness: "claude" };
    const at = (seq: number) => new Date(1_700_000_000_000 + seq * 1000).toISOString();
    const transcript = buildTranscript(
      [
        { ...base, id: "e1", seq: 1, ts: at(1), payload: { type: "user_message", text: "sent from the composer", queued: false, baseline: "abc", cwd: "/tmp/repo" } },
        { ...base, id: "e2", seq: 2, ts: at(2), payload: { type: "assistant_text", text: "first reply" } },
        { ...base, id: "e3", seq: 3, ts: at(3), payload: { type: "turn_completed", status: "ok", authFailed: false } },
        // Text only: no baseline, cwd, images or `queued`.
        { ...base, id: "e4", seq: 4, ts: at(4), payload: { type: "user_message", text: "typed in the terminal" } as never },
        { ...base, id: "e5", seq: 5, ts: at(5), payload: { type: "assistant_text", text: "second reply" } },
        { ...base, id: "e6", seq: 6, ts: at(6), payload: { type: "turn_completed", status: "ok", authFailed: false } },
      ],
      false,
    );
    const view = render(
      <Chat
        sessionId="s"
        transcript={transcript}
        stream={[]}
        cwd="/tmp/repo"
        live={false}
        progressing={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );
    const text = view.container.textContent ?? "";
    const order = ["sent from the composer", "first reply", "typed in the terminal", "second reply"].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text.match(/typed in the terminal/g)).toHaveLength(1);
  });
});

// #551: a note left in a turn that is over offered a Send now that could only fail.
describe("a message sent while the agent worked", () => {
  const base = { sessionId: "s", tabId: "t", harness: "claude" };
  const at = (seq: number) => new Date(1_700_000_000_000 + seq * 1000).toISOString();

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("can be sent now only while it waits behind the running turn", () => {
    const transcript = buildTranscript(
      [
        { ...base, id: "e1", seq: 1, ts: at(1), payload: { type: "user_message", text: "go", queued: false } },
        // Taken mid-turn in a log from before `prompt_absorbed`: nothing says so.
        { ...base, id: "e2", seq: 2, ts: at(2), payload: { type: "user_message", text: "taken long ago", queued: true } },
        { ...base, id: "e3", seq: 3, ts: at(3), payload: { type: "assistant_text", text: "done" } },
        { ...base, id: "e4", seq: 4, ts: at(4), payload: { type: "turn_completed", status: "ok", authFailed: false } },
        { ...base, id: "e5", seq: 5, ts: at(5), payload: { type: "user_message", text: "next", queued: false } },
        { ...base, id: "e6", seq: 6, ts: at(6), payload: { type: "user_message", text: "waiting now", queued: true } },
      ],
      true,
    );
    const sendNow = vi.fn();
    render(
      <TooltipProvider>
        <Chat sessionId="s" transcript={transcript} stream={[]} live answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} onSendQueuedNow={sendNow} />
      </TooltipProvider>,
    );
    expect(screen.getAllByTestId("queued-message").map((card) => card.textContent)).toEqual([expect.stringContaining("taken long ago"), expect.stringContaining("waiting now")]);
    expect(screen.getAllByTestId("reader-message").map((bubble) => bubble.textContent)).toEqual([expect.stringContaining("go"), expect.stringContaining("next")]);
    // One Send now, on the message behind the running turn.
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(sendNow).toHaveBeenCalledWith(6);
  });

  it("keeps a stopped turn historical while accepted queued input continues working (#627)", () => {
    const events: AgentEvent[] = [
      { ...base, id: "e1", seq: 1, ts: at(1), payload: { type: "user_message", text: "go", queued: false } },
      { ...base, id: "e2", seq: 2, ts: at(2), payload: { type: "user_message", text: "Please summarize progress before continuing.", queued: true } },
      { ...base, id: "e3", seq: 3, ts: at(3), payload: { type: "user_message", text: "Then list the remaining steps.", queued: true } },
      { ...base, id: "e4", seq: 4, ts: at(4), payload: { type: "turn_completed", status: "aborted", authFailed: false } },
      { ...base, id: "e5", seq: 5, ts: at(5), payload: { type: "turn_started", promptSeq: 2 } },
      { ...base, id: "e6", seq: 6, ts: at(6), payload: { type: "model_request_started" } },
    ];
    const sendNow = vi.fn();
    const view = (log: AgentEvent[]) => (
      <TooltipProvider>
        <Chat sessionId="s" transcript={buildTranscript(log, true)} stream={[]} live answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} onSendQueuedNow={sendNow} />
      </TooltipProvider>
    );
    const { rerender } = render(view(events));
    expect(screen.getByText(/^Stopped(?: · |$)/)).toBeTruthy();
    expect(screen.getByTestId("working-line").textContent).toMatch(/^Working/);
    expect(screen.getAllByTestId("queued-message")).toHaveLength(1);
    expect(screen.getByTestId("queued-message").textContent).toContain("Then list the remaining steps.");
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(sendNow).toHaveBeenCalledWith(3);

    rerender(view([...events, { ...base, id: "e7", seq: 7, ts: at(7), payload: { type: "prompt_absorbed", promptSeq: 3 } }]));
    expect(screen.queryByTestId("queued-message")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.getAllByTestId("reader-message")).toHaveLength(3);
    expect(screen.getByTestId("working-line").textContent).toMatch(/^Working/);
  });

  it("offers no Send now once the turn it waited behind is over: the agent sends it itself", () => {
    const transcript = buildTranscript(
      [
        { ...base, id: "e1", seq: 1, ts: at(1), payload: { type: "user_message", text: "go", queued: false } },
        { ...base, id: "e2", seq: 2, ts: at(2), payload: { type: "user_message", text: "then this", queued: true } },
        { ...base, id: "e3", seq: 3, ts: at(3), payload: { type: "turn_completed", status: "ok", authFailed: false } },
      ],
      true,
    );
    render(
      <TooltipProvider>
        <Chat sessionId="s" transcript={transcript} stream={[]} live answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} onSendQueuedNow={vi.fn()} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("queued-message").textContent).toContain("then this");
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });
});

// A shared cloud tab opened here for the first time: its conversation is on its way.
describe("an empty chat", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const empty = (loading?: boolean) =>
    render(<Chat sessionId="s" transcript={buildTranscript([], false)} stream={[]} live={false} loading={loading} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />);

  it("says it is loading while the conversation has not been read, not that nothing was said", () => {
    empty(true);
    expect(screen.getByRole("status").textContent).toContain("Loading the conversation…");
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
  });

  it("invites a first message cleanly without any cartoon pixel raccoon or divider line", () => {
    const { container } = empty();
    const state = screen.getByTestId("empty-chat-state");
    expect(state.textContent).toBe("Nothing here yet. Ask for something below.");
    expect(container.querySelector("canvas")).toBeNull();
    expect(state.querySelector("svg")).toBeNull();
  });

  describe("a load that takes long or fails", () => {
    afterEach(() => { vi.useRealTimers(); });
    const slow = (props: { loading?: boolean; loadError?: string | null; onRetryLoad?: () => void }) =>
      render(<Chat sessionId="s" transcript={buildTranscript([], false)} stream={[]} live={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} {...props} />);

    it("keeps the plain label for 8 seconds, then counts the wait and offers Retry", () => {
      vi.useFakeTimers();
      const onRetryLoad = vi.fn();
      slow({ loading: true, onRetryLoad });
      act(() => { vi.advanceTimersByTime(7_900); });
      expect(screen.getByRole("status").textContent).toBe("Loading the conversation…");
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      act(() => { vi.advanceTimersByTime(200); });
      const status = screen.getByTestId("chat-load-slow");
      expect(status.textContent).toContain("Still loading the conversation…");
      expect(within(status).getByTestId("chat-load-elapsed").textContent).toBe("0:08");
      expect(within(status).getByTestId("chat-load-elapsed").className).toContain("tabular-nums");
      expect(status.textContent).toContain("This can take a while after the app or PC closed unexpectedly.");
      act(() => { vi.advanceTimersByTime(65_000); });
      expect(within(status).getByTestId("chat-load-elapsed").textContent).toBe("1:13");
      fireEvent.click(within(status).getByRole("button", { name: "Retry" }));
      expect(onRetryLoad).toHaveBeenCalledOnce();
      expect(screen.queryByTestId("empty-chat-state")).toBeNull();
    });

    it("says the conversation could not be loaded, never that it is empty, and offers Retry", () => {
      const onRetryLoad = vi.fn();
      slow({ loading: false, loadError: "database is locked", onRetryLoad });
      const failure = screen.getByTestId("chat-load-error");
      expect(failure.getAttribute("role")).toBe("alert");
      expect(failure.textContent).toContain("Couldn't load this conversation.");
      expect(failure.textContent).toContain("Your messages are still saved. Try again in a moment.");
      expect(within(failure).getByTestId("chat-load-error-detail").textContent).toBe("database is locked");
      expect(within(failure).getByTestId("chat-load-error-icon").className).toContain("text-warning");
      expect(screen.queryByTestId("empty-chat-state")).toBeNull();
      expect(screen.queryByText("Loading the conversation…")).toBeNull();
      fireEvent.click(within(failure).getByRole("button", { name: "Retry" }));
      expect(onRetryLoad).toHaveBeenCalledOnce();
    });

    it("hides the manual load button while older history remains, shows loading status and error retry only on failure, and loads full history when Find opens", () => {
      const onLoadOlder = vi.fn();
      const onEnsureAllLoaded = vi.fn();
      const transcript = buildTranscript([
        { id: "u1", sessionId: "s", tabId: "t", harness: "claude", seq: 10, ts: "2026-12-25T00:00:00Z", payload: { type: "user_message", text: "Latest question", queued: false } },
      ], false);
      const { rerender } = render(
        <Chat
          sessionId="s"
          transcript={transcript}
          stream={[]}
          live={false}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
          hasMoreOlder
          onLoadOlder={onLoadOlder}
          onEnsureAllLoaded={onEnsureAllLoaded}
        />,
      );
      expect(screen.queryByTestId("chat-load-earlier")).toBeNull();
      expect(screen.queryByRole("button", { name: /load earlier/i })).toBeNull();
      expect(screen.queryByTestId("chat-load-earlier-error")).toBeNull();
      expect(screen.queryByTestId("chat-load-earlier-loading")).toBeNull();

      rerender(
        <Chat
          sessionId="s"
          transcript={transcript}
          stream={[]}
          live={false}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
          hasMoreOlder
          loadingOlder
          onLoadOlder={onLoadOlder}
          onEnsureAllLoaded={onEnsureAllLoaded}
        />,
      );
      expect(screen.getByTestId("chat-load-earlier-loading").textContent).toContain("Loading earlier messages…");
      expect(screen.queryByTestId("chat-load-earlier")).toBeNull();

      rerender(
        <Chat
          sessionId="s"
          transcript={transcript}
          stream={[]}
          live={false}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
          hasMoreOlder
          olderLoadError="disk busy"
          onLoadOlder={onLoadOlder}
          onEnsureAllLoaded={onEnsureAllLoaded}
        />,
      );
      const olderError = screen.getByTestId("chat-load-earlier-error");
      expect(olderError.textContent).toContain("Couldn't load earlier messages. Try again.");
      fireEvent.click(within(olderError).getByRole("button", { name: "Retry" }));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      // Opening Find in chat while older turns remain triggers loading full history on demand.
      const chatRegion = screen.getByTestId("chat-load-earlier-error").closest("[data-find-scope='chat']") as HTMLElement;
      chatRegion.focus();
      fireEvent.keyDown(chatRegion, { key: "f", ctrlKey: true });
      expect(screen.getByTestId("chat-find")).toBeTruthy();
      expect(onEnsureAllLoaded).toHaveBeenCalledTimes(1);
    });

    it("auto-loads older messages and hides the empty state when turns is empty but hasMoreOlder is true", () => {
      const onLoadOlder = vi.fn();
      const { rerender } = render(
        <Chat
          sessionId="s"
          transcript={buildTranscript([], false)}
          stream={[]}
          live={false}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
          loading={false}
          hasMoreOlder
          onLoadOlder={onLoadOlder}
        />,
      );
      expect(screen.queryByTestId("empty-chat-state")).toBeNull();
      expect(screen.queryByTestId("chat-load-earlier")).toBeNull();
      expect(onLoadOlder).toHaveBeenCalledTimes(1);

      // If loading fails, empty state stays hidden and the manual Retry button becomes visible without auto-retrying.
      rerender(
        <Chat
          sessionId="s"
          transcript={buildTranscript([], false)}
          stream={[]}
          live={false}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
          loading={false}
          hasMoreOlder
          olderLoadError="disk busy"
          onLoadOlder={onLoadOlder}
        />,
      );
      expect(screen.queryByTestId("empty-chat-state")).toBeNull();
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      fireEvent.click(within(screen.getByTestId("chat-load-earlier-error")).getByRole("button", { name: "Retry" }));
      expect(onLoadOlder).toHaveBeenCalledTimes(2);
    });

    it("shows Loading the conversation… while a remote/cloud conversation is loading, and keeps loadError + Retry intact (S2)", () => {
      vi.useFakeTimers();
      const onRetryLoad = vi.fn();
      const { rerender } = render(
        <Chat
          sessionId="s"
          transcript={buildTranscript([], false)}
          stream={[]}
          remote
          live={false}
          loading
          loadError={null}
          onRetryLoad={onRetryLoad}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
        />,
      );
      expect(screen.getByRole("status").textContent).toContain("Loading the conversation…");
      expect(screen.queryByTestId("empty-chat-state")).toBeNull();

      act(() => { vi.advanceTimersByTime(8_100); });
      const slowStatus = screen.getByTestId("chat-load-slow");
      expect(slowStatus.textContent).toContain("Still loading the conversation…");
      expect(slowStatus.textContent).toContain("Reconnecting to the cloud VM and loading history…");
      fireEvent.click(within(slowStatus).getByRole("button", { name: "Retry" }));
      expect(onRetryLoad).toHaveBeenCalledTimes(1);

      rerender(
        <Chat
          sessionId="s"
          transcript={buildTranscript([], false)}
          stream={[]}
          remote
          live={false}
          loading={false}
          loadError="Timed out loading conversation history"
          onRetryLoad={onRetryLoad}
          answering={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          footer={null}
        />,
      );
      const failure = screen.getByTestId("chat-load-error");
      expect(within(failure).getByTestId("chat-load-error-detail").textContent).toBe("Timed out loading conversation history");
      fireEvent.click(within(failure).getByRole("button", { name: "Retry" }));
      expect(onRetryLoad).toHaveBeenCalledTimes(2);
    });
  });

  it("shows a non-blocking expired-decision note on pending ask cards and clears it when re-sent (S10)", () => {
    const onAnswerPermission = vi.fn();
    const transcript = {
      ...buildTranscript([], false),
      pendingAsks: [
        {
          kind: "permission" as const,
          requestId: "req-plan",
          toolUseId: "tu-plan",
          seq: 1,
          toolName: "ExitPlanMode",
          input: { plan: "# Plan\n\n- Step 1" },
          options: [
            { id: "allow", label: "Allow", kind: "allow_once" as const },
            { id: "deny", label: "Deny", kind: "deny" as const },
          ],
        },
      ],
    };
    const { rerender } = render(
      <Chat
        sessionId="s"
        transcript={transcript}
        stream={[]}
        live={false}
        answering={false}
        expiredDecisionIds={new Set(["req-plan"])}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
      { wrapper: TooltipProvider },
    );
    const note = screen.getByTestId("expired-decision-note");
    expect(note.textContent).toContain("Your answer didn't reach the workspace");
    const approve = screen.getByTestId("plan-approve") as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    expect(onAnswerPermission).toHaveBeenCalledWith("req-plan", "allow", undefined);

    rerender(
      <Chat
        sessionId="s"
        transcript={transcript}
        stream={[]}
        live={false}
        answering={false}
        expiredDecisionIds={undefined}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );
    expect(screen.queryByTestId("expired-decision-note")).toBeNull();
  });
});

// PRO-378 review: a turn that failed with no recovery standing leaves the tab idle, not live; Retry is still offered.
describe("a failed last turn", () => {
  const base = { sessionId: "s", tabId: "t", harness: "claude" };
  const at = (seq: number) => new Date(1_700_000_000_000 + seq * 1000).toISOString();
  const events: AgentEvent[] = [
    { ...base, id: "e1", seq: 1, ts: at(1), payload: { type: "user_message", text: "first", queued: false } },
    { ...base, id: "e2", seq: 2, ts: at(2), payload: { type: "turn_completed", status: "error", finalText: "Anthropic error: overloaded (529)", authFailed: false } },
    { ...base, id: "e3", seq: 3, ts: at(3), payload: { type: "user_message", text: "second", queued: false } },
    { ...base, id: "e4", seq: 4, ts: at(4), payload: { type: "error", message: "Anthropic error: overloaded (529)", fatal: false } },
    { ...base, id: "e5", seq: 5, ts: at(5), payload: { type: "turn_completed", status: "error", finalText: "Anthropic error: overloaded (529)", authFailed: false } },
  ] as AgentEvent[];

  it("offers Retry on an idle tab, for the last turn only, and sends that turn's prompt again", () => {
    const onRetry = vi.fn();
    render(<TooltipProvider><Chat sessionId="s" transcript={buildTranscript(events, false)} stream={[]} live={false} answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} onRetry={onRetry} /></TooltipProvider>);
    const cards = screen.getAllByTestId("turn-failure");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]).queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(within(cards[1]).getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith(3);
  });
});

describe("turn anchor links (#turn=<key>)", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduced-motion"),
      addEventListener() {},
      removeEventListener() {},
    }));
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  });

  afterEach(() => {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    cleanup();
    vi.unstubAllGlobals();
  });

  it("jumps to and highlights the referenced turn on initial load and on hashchange", () => {
    const transcript = buildTranscript(syntheticLog(4, false), false);
    const secondKey = transcript.turns[1].key;
    const fourthKey = transcript.turns[3].key;
    window.history.replaceState(null, "", `#turn=${encodeURIComponent(secondKey)}`);

    const { container } = render(
      <Chat
        sessionId="s"
        transcript={transcript}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );

    const secondTurn = container.querySelector<HTMLElement>(`[data-turn="${CSS.escape(secondKey)}"]`);
    expect(secondTurn?.getAttribute("data-jump-highlighted")).toBe("true");

    act(() => {
      window.history.replaceState(null, "", `#turn=${encodeURIComponent(fourthKey)}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    const fourthTurn = container.querySelector<HTMLElement>(`[data-turn="${CSS.escape(fourthKey)}"]`);
    expect(fourthTurn?.getAttribute("data-jump-highlighted")).toBe("true");
    expect(secondTurn?.hasAttribute("data-jump-highlighted")).toBe(false);
  });

  it("ignores turn anchor hashes while the chat tab is inactive", () => {
    const transcript = buildTranscript(syntheticLog(3, false), false);
    const firstKey = transcript.turns[0].key;
    window.history.replaceState(null, "", `#turn=${encodeURIComponent(firstKey)}`);

    const { container } = render(
      <Chat
        sessionId="s"
        transcript={transcript}
        active={false}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );

    const firstTurn = container.querySelector<HTMLElement>(`[data-turn="${CSS.escape(firstKey)}"]`);
    expect(firstTurn?.hasAttribute("data-jump-highlighted")).toBe(false);
  });
});

describe("PromptMap scroller clearance by conversationWidth", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduced-motion"),
      addEventListener() {},
      removeEventListener() {},
    }));
    setPrefs({ promptMap: true, conversationWidth: "default" });
  });

  afterEach(() => {
    setPrefs({ promptMap: true, conversationWidth: "default" });
    cleanup();
    vi.unstubAllGlobals();
  });

  it("reserves right-side PromptMap clearance across compact, default, wide, and full conversation widths", () => {
    const transcript = buildTranscript(syntheticLog(3, false), false);
    const { container } = render(
      <Chat
        sessionId="s"
        transcript={transcript}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );

    const chatScroller = container.querySelector<HTMLElement>("[data-chat-scroller]")!;
    const chatFooter = container.querySelector<HTMLElement>("[data-find-scope='chat'] > div:last-child")!;
    const latestWrap = container.querySelector<HTMLElement>("[data-testid='latest-button-wrap']")!;
    expect(chatScroller.className).toContain("overflow-y-scroll");
    expect(chatScroller.className).toContain("scrollbar-visible");
    expect(chatScroller.className).toContain("@max-[860px]/chat-scroll:pr-5");
    expect(chatFooter.className).toContain("right-(--scrollbar-size)");
    expect(chatFooter.className).toContain("@max-[860px]/chat-scroll:pr-5");
    expect(latestWrap.className).toContain("inset-x-0");
    expect(latestWrap.className).toContain("justify-center");
    expect(latestWrap.className).toContain("@max-[860px]/chat-scroll:pr-5");

    act(() => setPrefs({ conversationWidth: "full" }));
    expect(chatScroller.className).toContain("pr-7");
    expect(chatScroller.className).not.toContain("@max-[860px]/chat-scroll:pr-5");
    expect(chatFooter.className).toContain("pr-7");
    expect(chatFooter.className).not.toContain("@max-[860px]/chat-scroll:pr-5");
    expect(latestWrap.className).toContain("pr-7");
    expect(latestWrap.className).not.toContain("@max-[860px]/chat-scroll:pr-5");

    act(() => setPrefs({ conversationWidth: "wide" }));
    expect(chatScroller.className).toContain("@max-[1040px]/chat-scroll:pr-6");
    expect(chatFooter.className).toContain("@max-[1040px]/chat-scroll:pr-6");
    expect(latestWrap.className).toContain("@max-[1040px]/chat-scroll:pr-6");

    act(() => setPrefs({ conversationWidth: "compact" }));
    expect(chatScroller.className).toContain("@max-[760px]/chat-scroll:pr-5");
    expect(chatFooter.className).toContain("@max-[760px]/chat-scroll:pr-5");
    expect(latestWrap.className).toContain("@max-[760px]/chat-scroll:pr-5");

    act(() => setPrefs({ promptMap: false, conversationWidth: "full" }));
    expect(chatScroller.className).not.toContain("pr-7");
    expect(chatFooter.className).not.toContain("pr-7");
    expect(latestWrap.className).not.toContain("pr-7");
  });

  it("shows running background task count below the last reply and expands to list running tasks", () => {
    const base = buildTranscript(syntheticLog(1, false), false);
    const withTasks = {
      ...base,
      tasks: [
        { id: "bg-1", label: "all --skip-checks", kind: "a background command" },
        { id: "bg-2", label: "Monitor build pipeline", kind: "a monitor" },
      ],
    };
    const { rerender } = render(
      <Chat
        sessionId="s"
        transcript={withTasks}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );

    const indicator = screen.getByTestId("chat-background-tasks");
    expect(indicator.textContent).toContain("2 tasks running");
    // Running is the working pinwheel, decorative beside its own label.
    const glyph = indicator.querySelector('[data-status-pinwheel="working"]');
    expect(glyph?.getAttribute("aria-hidden")).toBe("true");
    expect(indicator.querySelector(".animate-pulse-soft, [class*='animate-pulse']")).toBeNull();
    expect(screen.queryByTestId("chat-background-tasks-list")).toBeNull();

    fireEvent.click(indicator.querySelector("button")!);
    const list = screen.getByTestId("chat-background-tasks-list");
    expect(list.textContent).toContain("all --skip-checks");
    expect(list.textContent).toContain("Monitor build pipeline");

    rerender(
      <Chat
        sessionId="s"
        transcript={{ ...base, tasks: [{ id: "bg-1", label: "all --skip-checks" }] }}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );
    expect(screen.getByTestId("chat-background-tasks").textContent).toContain("1 task running");

    rerender(
      <Chat
        sessionId="s"
        transcript={{ ...base, tasks: [] }}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );
    expect(screen.queryByTestId("chat-background-tasks")).toBeNull();
  });

  it("keeps running background tasks in the fixed part above the message box, out of the scrolled conversation", () => {
    const base = buildTranscript(syntheticLog(2, false), false);
    const withTasks = {
      ...base,
      tasks: [
        { id: "bg-vitest", label: "Vitest watch runner (src/components/chat)", kind: "daemon" },
        { id: "bg-ci-watch", label: "CI status watcher · every 2m", kind: "cron" },
      ],
    };
    const { container, rerender } = render(
      <Chat
        sessionId="s"
        transcript={withTasks}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={<div data-testid="message-box" />}
      />,
    );

    const turns = container.querySelectorAll<HTMLElement>("[data-turn]");
    const prevTurn = turns[turns.length - 2]!;
    const lastTurn = turns[turns.length - 1]!;
    expect(prevTurn.className).toContain("pb-9");
    expect(lastTurn.className).toContain("pb-9");

    const indicator = screen.getByTestId("chat-background-tasks");
    expect(container.querySelector("[data-chat-scroller]")!.contains(indicator)).toBe(false);
    expect(indicator.compareDocumentPosition(screen.getByTestId("message-box")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(indicator.className).toContain("relative");
    expect(indicator.className).toContain("z-10");
    expect(indicator.className).not.toContain("-mt-4");

    const toggle = screen.getByTestId("chat-background-tasks-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.className).toContain("focus-visible:ring-inset");
    expect(toggle.className).toContain("min-w-0");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByTestId("chat-background-tasks-list");
    const taskButtons = [...list.querySelectorAll<HTMLButtonElement>('[data-testid^="chat-background-task-item-"]')];
    expect(taskButtons).toHaveLength(2);
    expect(taskButtons[0].getAttribute("title")).toBe("Vitest watch runner (src/components/chat)");
    expect(taskButtons[1].getAttribute("title")).toBe("CI status watcher · every 2m");
    for (const btn of taskButtons) {
      expect(btn.className).toContain("focus-visible:ring-inset");
      expect(btn.className).toContain("min-w-0");
      expect(btn.className).toContain("truncate");
      expect(btn.className).toContain("-ml-1.5");
      expect(btn.className).not.toContain("-mx-1.5");
    }
    expect(within(list).getByTestId("chat-background-task-kill-bg-vitest")).toBeTruthy();
    expect(within(list).getByTestId("chat-background-task-panel-bg-vitest")).toBeTruthy();

    // Restores normal bottom padding once all background tasks complete.
    rerender(
      <Chat
        sessionId="s"
        transcript={{ ...base, tasks: [] }}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );
    expect(screen.queryByTestId("chat-background-tasks")).toBeNull();
    const settledTurns = container.querySelectorAll<HTMLElement>("[data-turn]");
    expect(settledTurns[settledTurns.length - 1]!.className).toContain("pb-9");
  });

  it("expands a running task's inline terminal below the row on click and renders persisted cancelled task traces in chat history", () => {
    const events: AgentEvent[] = [
      ...syntheticLog(1, false),
      {
        id: "bg-cancel-1",
        sessionId: "s",
        tabId: "t",
        harness: "claude",
        seq: 100,
        ts: "2026-12-19T19:34:00Z",
        payload: {
          type: "background_task_cancelled",
          taskId: "b-api",
          label: "Start local API dev server",
          kind: "shell",
          command: "pnpm --filter api dev",
          cwd: "/repo/api",
          output: "API listening on http://localhost:4000\nReceived SIGTERM",
          outputFile: "/tmp/tasks/b-api.output",
        },
      },
    ];
    const base = buildTranscript(events, false);
    const withTasks = {
      ...base,
      tasks: [
        {
          id: "b-console",
          label: "Start local Console dev server",
          kind: "shell",
          command: "pnpm --filter console dev",
          outputFile: "/tmp/tasks/b-console.output",
        },
      ],
    };

    render(
      <Chat
        sessionId="s"
        tabId="t"
        cwd="/repo"
        transcript={withTasks}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        footer={null}
      />,
    );

    // Clicking the running task expands the inline terminal card directly below it with command + Stop button.
    fireEvent.click(screen.getByTestId("chat-background-tasks-toggle"));
    const itemBtn = screen.getByTestId("chat-background-task-item-b-console");
    expect(itemBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(itemBtn);
    expect(itemBtn.getAttribute("aria-expanded")).toBe("true");
    const inlineCard = screen.getByTestId("chat-background-task-output-b-console");
    expect(inlineCard.textContent).toContain("pnpm --filter console dev");
    expect(screen.getByTestId("chat-background-task-inline-kill-b-console").textContent).toContain("Stop");

    // The persisted cancelled task event appears directly in the chat timeline and expands to show its saved trace.
    const cancelledRow = screen.getByTestId("cancelled-background-task-b-api");
    expect(cancelledRow.textContent).toContain("Cancelled");
    expect(cancelledRow.textContent).toContain("Start local API dev server");
    expect(screen.queryByTestId("cancelled-background-task-card-b-api")).toBeNull();

    fireEvent.click(screen.getByTestId("cancelled-background-task-toggle-b-api"));
    const cancelledCard = screen.getByTestId("cancelled-background-task-card-b-api");
    expect(cancelledCard.textContent).toContain("pnpm --filter api dev");
    expect(cancelledCard.textContent).toContain("API listening on http://localhost:4000");
    expect(cancelledCard.textContent).toContain("Received SIGTERM");
    expect(screen.getByTestId("cancelled-background-task-status-b-api").textContent).toBe("cancelled");
  });

  it("fades the floating footer backdrop over the fixed 1.5rem lip so tall banners above the composer stay opaque", () => {
    setup(3);
    const backdrop = screen.getByTestId("chat-footer-backdrop");
    expect(backdrop.className).toContain("var(--color-chat)_1.5rem");
    expect(backdrop.className).not.toContain("var(--color-chat)_70%");
  });

  it("defers beforeTurns when the chat is pinned below the first turn and mounts it when turn 0 is in view", () => {
    const many = buildTranscript(syntheticLog(40, false), false);
    const view = render(
      <Chat
        sessionId="s"
        transcript={many}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        beforeTurns={<div data-testid="deferred-earlier">Earlier</div>}
        footer={null}
      />,
    );
    // With 40 turns pinned at the tail, turn 0 is outside the virtualized band so beforeTurns stays unmounted.
    expect(screen.queryByTestId("deferred-earlier")).toBeNull();

    // With a short conversation (turn 0 in view), beforeTurns mounts immediately.
    const few = buildTranscript(syntheticLog(2, false), false);
    view.rerender(
      <Chat
        sessionId="s"
        transcript={few}
        stream={[]}
        live={false}
        answering={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        beforeTurns={<div data-testid="deferred-earlier">Earlier</div>}
        footer={null}
      />,
    );
    expect(screen.getByTestId("deferred-earlier")).toBeTruthy();
  });
});
