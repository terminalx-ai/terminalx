import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "./Chat";
import { buildTranscript } from "@/lib/transcript";
import { setPrefs } from "@/lib/prefs";
import { stopReading } from "@/lib/readAloud";
import type { AgentEvent } from "@/types/events";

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
      at(6, { type: "turn_completed", status: "ok", finalText: "All tests pass with `pnpm test`." }),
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

    // Folded turn shows tool icon strip and expands/collapses on Mod+Alt+O
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("tool-kinds")).toBeTruthy();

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
    const undoBtn = screen.getByTestId("prompt-undo");
    expect(undoBtn.getAttribute("aria-label")).toBe("Undo to this point");
    expect(screen.getByTestId("prompt-undo-tooltip").textContent).toBe("Undo to this point");

    fireEvent.click(screen.getAllByRole("button", { name: "Copy prompt" })[0]);
    await waitFor(() => expect(copyMock).toHaveBeenCalledWith("First prompt"));

    fireEvent.click(undoBtn);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledWith(4, expect.objectContaining({ turn: 1, removed: [2] }));
  });
});
