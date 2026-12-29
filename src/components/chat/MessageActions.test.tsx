import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "./Chat";
import { buildTurnLink, parseTurnAnchorHash, turnAnchorHash } from "./MessageActions";
import { buildTranscript } from "@/lib/transcript";
import { setPrefs } from "@/lib/prefs";
import { stopReading } from "@/lib/readAloud";
import type { AgentEvent } from "@/types/events";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const copyMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/clipboard", () => ({ copyText: copyMock }));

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

const at = (seq: number, payload: object): AgentEvent =>
  ({ id: `e${seq}`, sessionId: "s1", tabId: "t1", harness: "claude", seq, ts: "2026-11-28T10:00:00Z", payload }) as AgentEvent;

beforeEach(() => {
  localStorage.clear();
  setPrefs({ foldToolCalls: true, turnChanges: false });
  copyMock.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  stopReading();
  cleanup();
  vi.restoreAllMocks();
});

describe("message actions, context-limit retry, read aloud, and expand-all (PRO-232)", () => {
  it("copies exact prompt and answer markdown, drives read aloud bar, and toggles all folded tool calls on Cmd+Opt+O", async () => {
    const spoken: FakeUtterance[] = [];
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: vi.fn((u: FakeUtterance) => { spoken.push(u); }),
        cancel: vi.fn(),
      },
    });

    const events: AgentEvent[] = [
      at(1, { type: "user_message", text: "Fix **bold** `code` prompt", queued: false }),
      at(2, { type: "turn_started" }),
      at(3, { type: "tool_call_started", callId: "c1", name: "Bash", toolType: "shell", input: { command: "pnpm test" } }),
      at(4, { type: "tool_call_completed", callId: "c1", result: { text: "ok", isError: false } }),
      at(5, { type: "assistant_text", text: "All tests pass with `pnpm test`." }),
      at(6, { type: "turn_completed", status: "ok", durationMs: 60_000, finalText: "All tests pass with `pnpm test`." }),
    ];

    render(
      <Chat
        sessionId="s1"
        tabId="t1"
        transcript={buildTranscript(events, false)}
        stream={[]}
        live={false}
        takesKeys
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        answering={false}
        footer={null}
      />,
    );

    // Exact prompt markdown copy
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    await waitFor(() => expect(copyMock).toHaveBeenCalledWith("Fix **bold** `code` prompt"));

    // Exact answer markdown copy
    fireEvent.click(screen.getByRole("button", { name: "Copy answer" }));
    await waitFor(() => expect(copyMock).toHaveBeenCalledWith("All tests pass with `pnpm test`."));

    // Read aloud transitions loading -> playing -> stopped via compact Reading aloud bar
    const answerReadBtn = screen.getByRole("button", { name: "Read aloud" });
    fireEvent.click(answerReadBtn);
    expect(screen.getByRole("button", { name: "Stop reading aloud" }).getAttribute("data-read-aloud-state")).toBe("loading");
    expect(screen.getByTestId("reading-aloud-bar").textContent).toContain("Starting speech");
    act(() => spoken[0]?.onstart?.());
    expect(screen.getByRole("button", { name: "Stop reading aloud" }).getAttribute("data-read-aloud-state")).toBe("playing");
    expect(screen.getByTestId("reading-aloud-bar").textContent).toContain("Reading aloud");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(screen.queryByTestId("reading-aloud-bar")).toBeNull();

    // Folded turn shows calm Worked for <duration> toggle above the reply and expands/collapses on Mod+Alt+O
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toBe("Worked for 1m1 command");
    expect(fold.lastElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(screen.getByTestId("turn-footer").textContent).not.toContain("Worked");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", code: "KeyO", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    });
    expect(screen.getByTestId("turn-fold").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("turn-fold-body")).toBeTruthy();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", code: "KeyO", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    });
    expect(screen.getByTestId("turn-fold").getAttribute("aria-expanded")).toBe("false");
  });

  it("resends a failed prompt once on Retry and shows Compact now + Continue in new session on context-limit errors", () => {
    const onRetry = vi.fn();
    const onRetryInNewChat = vi.fn();
    const onCompact = vi.fn();

    const failedEvents: AgentEvent[] = [
      at(1, { type: "user_message", text: "Run migration", queued: false }),
      at(2, { type: "turn_started" }),
      at(3, { type: "turn_completed", status: "error", finalText: "Network timeout" }),
    ];

    const first = render(
      <Chat
        sessionId="s1"
        tabId="t1"
        transcript={buildTranscript(failedEvents, false)}
        stream={[]}
        live={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        answering={false}
        onRetry={onRetry}
        onRetryInNewChat={onRetryInNewChat}
        onCompact={onCompact}
        footer={null}
      />,
    );

    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(1);
    first.unmount();

    const contextLimitEvents: AgentEvent[] = [
      at(1, { type: "user_message", text: "Summarize everything", queued: false }),
      at(2, { type: "turn_started" }),
      at(3, { type: "turn_completed", status: "error", finalText: "Prompt is too long for model context window" }),
    ];

    render(
      <Chat
        sessionId="s1"
        tabId="t1"
        transcript={buildTranscript(contextLimitEvents, false)}
        stream={[]}
        live={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        answering={false}
        onRetry={onRetry}
        onRetryInNewChat={onRetryInNewChat}
        onCompact={onCompact}
        footer={null}
      />,
    );

    expect(screen.getByTestId("turn-failure").textContent).toContain("context limit");
    fireEvent.click(screen.getByRole("button", { name: "Compact now" }));
    expect(onCompact).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    expect(onRetryInNewChat).toHaveBeenCalledTimes(1);
  });

  it("renders relative time, Copy, and Undo to this point tooltip under completed user prompts", async () => {
    const onReset = vi.fn();
    const nowIso = new Date().toISOString();
    const events: AgentEvent[] = [
      { ...at(1, { type: "user_message", text: "First prompt", queued: false }), ts: nowIso, messageTs: nowIso },
      at(2, { type: "turn_started" }),
      at(3, { type: "assistant_text", text: "First reply" }),
      at(4, { type: "turn_completed", status: "ok", finalText: "First reply" }),
      { ...at(5, { type: "user_message", text: "Second prompt", queued: false }), ts: nowIso, messageTs: nowIso },
      at(6, { type: "turn_started" }),
      at(7, { type: "assistant_text", text: "Second reply" }),
      at(8, { type: "turn_completed", status: "ok", finalText: "Second reply" }),
    ];

    render(
      <Chat
        sessionId="s1"
        tabId="t1"
        transcript={buildTranscript(events, false)}
        stream={[]}
        live={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        answering={false}
        onReset={onReset}
        footer={null}
      />,
    );

    expect(screen.getAllByTestId("prompt-relative-time")[0].textContent).toBe("just now");
    const undoBtns = screen.getAllByTestId("prompt-undo");
    expect(undoBtns).toHaveLength(2);
    const undoBtn = undoBtns[0];
    expect(undoBtn.getAttribute("aria-label")).toBe("Undo to this point");
    expect(undoBtn.hasAttribute("title")).toBe(false);
    expect(screen.queryByTestId("prompt-undo-tooltip")).toBeNull();

    // Hovering mid-viewport renders the portaled tooltip above the button and dims this turn's reply + later turns.
    vi.spyOn(undoBtn, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 300, 24, 24));
    fireEvent.mouseEnter(undoBtn);
    const undoTooltip = screen.getByTestId("prompt-undo-tooltip");
    expect(undoTooltip.parentElement).toBe(document.body);
    expect(undoTooltip.textContent).toBe("Undo to this point");
    expect(undoBtn.getAttribute("aria-describedby")).toBe(undoTooltip.id);
    expect(undoTooltip.getAttribute("data-placement")).toBe("top");
    const replies = screen.getAllByTestId("turn-reply-content");
    expect(replies[0].className).toContain("opacity-55");
    expect(document.querySelectorAll('[data-undo-preview="after"]').length).toBe(1);

    // Pressing Escape dismisses the tooltip without leaving it open.
    fireEvent.keyDown(undoBtn, { key: "Escape" });
    expect(screen.queryByTestId("prompt-undo-tooltip")).toBeNull();

    // Focusing when flush under the top edge flips placement to bottom so it never clips.
    vi.spyOn(undoBtn, "getBoundingClientRect").mockReturnValue(new DOMRect(400, 12, 24, 24));
    fireEvent.focus(undoBtn);
    const flippedTooltip = screen.getByTestId("prompt-undo-tooltip");
    expect(flippedTooltip.getAttribute("data-placement")).toBe("bottom");
    expect(Number.parseFloat(flippedTooltip.style.top)).toBeGreaterThanOrEqual(36);
    fireEvent.blur(undoBtn);
    expect(screen.queryByTestId("prompt-undo-tooltip")).toBeNull();
    expect(document.querySelectorAll('[data-undo-preview="after"]').length).toBe(0);

    fireEvent.click(screen.getAllByRole("button", { name: "Copy prompt" })[0]);
    await waitFor(() => expect(copyMock).toHaveBeenCalledWith("First prompt"));

    fireEvent.click(undoBtn);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledWith(1, expect.objectContaining({ turn: 1, boundary: "beforeTurn", removed: [1, 2] }));

    // Last turn also offers Undo to this point (`beforeTurn` using its own prompt seq).
    fireEvent.click(undoBtns[1]);
    expect(onReset).toHaveBeenCalledWith(5, expect.objectContaining({ turn: 2, boundary: "beforeTurn", removed: [2] }));
  });

  it("shows hover actions on image/file-only prompts and updates 'just now' live as time passes", () => {
    vi.useFakeTimers();
    const baseTime = new Date("2026-12-11T12:00:00Z");
    vi.setSystemTime(baseTime);
    const onReset = vi.fn();
    const onEditMessage = vi.fn();
    const nowIso = baseTime.toISOString();
    const events: AgentEvent[] = [
      {
        ...at(1, {
          type: "user_message",
          text: "",
          images: [{ url: "/tmp/screenshot.png", name: "screenshot.png" }],
          queued: false,
        }),
        ts: nowIso,
        messageTs: nowIso,
      },
      at(2, { type: "turn_started" }),
      at(3, { type: "turn_completed", status: "aborted" }),
    ];

    try {
      render(
        <Chat
          sessionId="s1"
          tabId="t1"
          transcript={buildTranscript(events, false)}
          stream={[]}
          live={false}
          onAnswerPermission={() => {}}
          onAnswerQuestions={() => {}}
          answering={false}
          onReset={onReset}
          onEditMessage={onEditMessage}
          footer={null}
        />,
      );

      expect(screen.getByTestId("prompt-hover-actions")).toBeTruthy();
      expect(screen.getByTestId("prompt-relative-time").textContent).toBe("just now");
      expect(screen.queryByRole("button", { name: "Copy prompt" })).toBeNull();
      expect(screen.getByTestId("prompt-undo")).toBeTruthy();
      expect(screen.getByTestId("prompt-edit-resend")).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(65_000);
      });
      expect(screen.getByTestId("prompt-relative-time").textContent).toBe("1m ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("encodes/parses turn anchor hashes and supports Copy link to turn + Edit & resend", async () => {
    expect(turnAnchorHash("turn:1/a")).toBe("#turn=turn%3A1%2Fa");
    expect(parseTurnAnchorHash("#turn=turn%3A1%2Fa")).toBe("turn:1/a");
    expect(parseTurnAnchorHash("https://app.terminalx.ai/s/1#turn=t-2")).toBe("t-2");
    expect(parseTurnAnchorHash("#other=1")).toBeNull();
    expect(parseTurnAnchorHash("#turn=")).toBeNull();
    expect(parseTurnAnchorHash("#turn=%E0%A4%A")).toBeNull();
    expect(buildTurnLink("t-2", "https://app.terminalx.ai/chat?tab=1#old")).toBe("https://app.terminalx.ai/chat?tab=1#turn=t-2");
    expect(buildTurnLink("t-2", "about:blank")).toBe("#turn=t-2");

    const onEditPrompt = vi.fn();
    const onReset = vi.fn();
    const events: AgentEvent[] = [
      at(1, { type: "user_message", text: "Refactor **parser** with `vitest`", queued: false }),
      at(2, { type: "turn_started" }),
      at(3, { type: "assistant_text", text: "Done refactoring." }),
      at(4, { type: "turn_completed", status: "ok", finalText: "Done refactoring." }),
    ];
    const transcript = buildTranscript(events, false);
    const turnKey = transcript.turns[0].key;

    render(
      <Chat
        sessionId="s1"
        tabId="t1"
        transcript={transcript}
        stream={[]}
        live={false}
        onAnswerPermission={() => {}}
        onAnswerQuestions={() => {}}
        answering={false}
        onEditPrompt={onEditPrompt}
        onReset={onReset}
        turnLinkFor={async (key) => `terminalx://tab/s1/t1?turn=${key}`}
        footer={null}
      />,
    );

    // The link opens this turn of this tab from anywhere the app's links reach (G29), not the window's own address.
    const copyLinkBtn = screen.getByTestId("prompt-copy-link");
    expect(copyLinkBtn.getAttribute("aria-label")).toBe("Copy link to turn");
    fireEvent.click(copyLinkBtn);
    await waitFor(() => expect(copyMock).toHaveBeenCalledWith(`terminalx://tab/s1/t1?turn=${turnKey}`));
    expect(copyLinkBtn.getAttribute("title")).toBe("Link copied");

    // A chat with no link to give (a remote tab, a preview) offers no link rather than one that opens nothing.
    cleanup();
    render(<Chat sessionId="s1" tabId="t1" transcript={transcript} stream={[]} live={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} answering={false} footer={null} />);
    expect(screen.queryByTestId("prompt-copy-link")).toBeNull();
    cleanup();
    render(
      <Chat sessionId="s1" tabId="t1" transcript={transcript} stream={[]} live={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} answering={false}
        onEditPrompt={onEditPrompt} onReset={onReset} turnLinkFor={async (key) => `terminalx://tab/s1/t1?turn=${key}`} footer={null} />,
    );

    const editBtn = screen.getByTestId("prompt-edit-resend");
    expect(editBtn.getAttribute("aria-label")).toBe("Edit & resend");
    fireEvent.click(editBtn);
    expect(onEditPrompt).toHaveBeenCalledTimes(1);
    expect(onEditPrompt).toHaveBeenCalledWith("Refactor **parser** with `vitest`");
    expect(onReset).not.toHaveBeenCalled();
  });
});
