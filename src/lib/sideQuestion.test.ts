import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "@/lib/transcript";
import { askSideQuestion, buildContextSnapshot, resetSideQuestionsForTest } from "@/lib/sideQuestions";

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const {
  buildSideQuestionContextSummary,
  cancelRemoteSideQuestion,
  cancelSideQuestion,
  createRemoteSideQuestionResponder,
  createSideQuestionResponder,
  invokeAskSideQuestion,
} = await import("./sideQuestion");

const sampleTurns: Turn[] = [
  {
    key: "turn-1",
    seq: 1,
    ts: "2026-12-08T00:00:00Z",
    prompt: { text: "Why does the reconnect loop trigger twice?", ts: "2026-12-08T00:00:00Z", seq: 1 },
    work: [{ kind: "text", key: "w-1", text: "StrictMode mounts the effect twice without cleanup.", seq: 2 }],
    finalText: "StrictMode mounts the effect twice without cleanup.",
    toolCount: 0,
    editedFiles: 0,
    live: false,
  },
];

beforeEach(() => {
  invoke.mockReset();
  resetSideQuestionsForTest();
});

describe("sideQuestion IPC wrapper", () => {
  it("invokes ask_side_question with trimmed camelCase payload and returns structured response", async () => {
    invoke.mockResolvedValueOnce({
      answer: "Use an AbortController inside the effect cleanup.",
      harness: "claude",
      model: "haiku",
      durationMs: 312,
    });

    const result = await invokeAskSideQuestion({
      question: "  How do I cancel cleanly?  ",
      contextSummary: "Recent session turns:\nUser: Why does reconnect trigger twice?",
      cwd: "/repo/app",
      harness: "claude",
      model: "haiku",
      sessionId: "sess-1",
      tabId: "tab-1",
      requestId: "sq-1",
    });

    expect(invoke).toHaveBeenCalledWith("ask_side_question", {
      request: {
        question: "How do I cancel cleanly?",
        contextSummary: "Recent session turns:\nUser: Why does reconnect trigger twice?",
        cwd: "/repo/app",
        harness: "claude",
        model: "haiku",
        sessionId: "sess-1",
        tabId: "tab-1",
        requestId: "sq-1",
      },
    });
    expect(result).toEqual({
      answer: "Use an AbortController inside the effect cleanup.",
      harness: "claude",
      model: "haiku",
      durationMs: 312,
    });
  });

  it("omits blank optional fields and rejects empty questions without calling IPC", async () => {
    await expect(invokeAskSideQuestion({ question: "   " })).rejects.toThrow("Type a side question first.");
    expect(invoke).not.toHaveBeenCalled();

    invoke.mockResolvedValueOnce({ answer: "Short reply.", harness: "codex", model: "gpt-5-mini", durationMs: 42 });
    await invokeAskSideQuestion({
      question: "Quick check?",
      contextSummary: "   ",
      cwd: "",
      harness: "codex",
    });
    expect(invoke).toHaveBeenCalledWith("ask_side_question", {
      request: {
        question: "Quick check?",
        harness: "codex",
      },
    });
  });

  it("rejects empty backend answers cleanly", async () => {
    invoke.mockResolvedValueOnce({ answer: "   ", harness: "claude", model: "haiku", durationMs: 10 });
    await expect(invokeAskSideQuestion({ question: "Hello?" })).rejects.toThrow(
      "No answer was returned. Try again.",
    );
  });

  it("cancels an in-flight side question without throwing on IPC failure", () => {
    invoke.mockRejectedValueOnce(new Error("closed"));
    cancelSideQuestion("sq-42");
    expect(invoke).toHaveBeenCalledWith("cancel_side_question", { requestId: "sq-42" });

    invoke.mockReset();
    cancelSideQuestion("   ");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("builds a bounded context summary without duplicating the newly asked question", () => {
    const snapshot = buildContextSnapshot("sess-1", sampleTurns);
    const summary = buildSideQuestionContextSummary(
      snapshot,
      [
        { id: "m-1", role: "user", text: "Is AbortController enough?", createdAt: "2026-12-08T00:01:00Z" },
        { id: "m-2", role: "assistant", text: "Yes, pass its signal to fetch.", createdAt: "2026-12-08T00:01:02Z" },
        { id: "m-3", role: "user", text: "What about WebSocket?", createdAt: "2026-12-08T00:02:00Z" },
      ],
      "What about WebSocket?",
    );

    expect(summary).toContain("Recent session turns:");
    expect(summary).toContain("StrictMode mounts the effect twice");
    expect(summary).toContain("Prior side-question exchange:");
    expect(summary).toContain("Is AbortController enough?");
    expect(summary).toContain("Yes, pass its signal to fetch.");
    expect(summary).not.toContain("What about WebSocket?");
  });

  it("wires createSideQuestionResponder end-to-end with askSideQuestion and tracks active request lifecycle", async () => {
    const seenIds: Array<string | null> = [];
    invoke.mockResolvedValueOnce({
      answer: "Call socket.close() in the cleanup function.",
      harness: "claude",
      model: "claude-sonnet-4-6",
      durationMs: 250,
    });

    const responder = createSideQuestionResponder({
      sessionId: "sess-live",
      tabId: "tab-live",
      cwd: "/workspace/demo",
      harness: "claude",
      model: "claude-sonnet-4-6",
      onActiveRequestChange: (id) => seenIds.push(id),
    });

    const reply = await askSideQuestion("tab-live", "How to close WebSocket?", responder, sampleTurns);
    expect(reply?.text).toBe("Call socket.close() in the cleanup function.");
    expect(seenIds).toHaveLength(2);
    expect(seenIds[0]).toMatch(/^sq-/);
    expect(seenIds[1]).toBeNull();
    expect(invoke).toHaveBeenCalledWith("ask_side_question", {
      request: expect.objectContaining({
        question: "How to close WebSocket?",
        cwd: "/workspace/demo",
        harness: "claude",
        model: "claude-sonnet-4-6",
        sessionId: "sess-live",
        tabId: "tab-live",
        requestId: seenIds[0],
        contextSummary: expect.stringContaining("StrictMode mounts the effect twice"),
      }),
    });
  });

  it("does not clobber a newer active request ID when an earlier cancelled request settles late", async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (value: { answer: string; harness: string; model: string; durationMs: number }) => void;

    invoke
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    let activeRef: string | null = null;
    const onActiveRequestChange = (requestId: string | null, settledRequestId?: string) => {
      if (requestId !== null) {
        activeRef = requestId;
      } else if (!settledRequestId || activeRef === settledRequestId) {
        activeRef = null;
      }
    };

    const responderA = createSideQuestionResponder({
      sessionId: "sess-1",
      tabId: "tab-a",
      harness: "claude",
      onActiveRequestChange,
    });
    const responderB = createSideQuestionResponder({
      sessionId: "sess-1",
      tabId: "tab-b",
      harness: "claude",
      onActiveRequestChange,
    });

    const firstPromise = askSideQuestion("tab-a", "Question A", responderA, sampleTurns);
    const reqA = activeRef;
    expect(reqA).toMatch(/^sq-/);

    // Switch to tab B and start a second request before request A settles.
    const secondPromise = askSideQuestion("tab-b", "Question B", responderB, sampleTurns);
    const reqB = activeRef;
    expect(reqB).toMatch(/^sq-/);
    expect(reqB).not.toBe(reqA);

    // Request A settles late with cancellation error: must NOT clear activeRef holding reqB.
    rejectFirst(new Error("Side question cancelled."));
    await firstPromise;
    expect(activeRef).toBe(reqB);

    // Once request B settles, activeRef clears cleanly.
    resolveSecond({ answer: "Answer B", harness: "claude", model: "haiku", durationMs: 25 });
    const replyB = await secondPromise;
    expect(replyB?.text).toBe("Answer B");
    expect(activeRef).toBeNull();
  });

  it("executes remote cloud side questions strictly on the VM via RPC and never calls local Tauri invoke (C7 security invariant)", async () => {
    const askSideQuestionRpc = vi.fn(async () => ({
      answer: "Answered on the VM",
      harness: "claude",
      model: "haiku",
      durationMs: 18,
    }));
    const cancelSideQuestionRpc = vi.fn(async () => ({ ok: true }));
    const fakeClient = {
      askSideQuestion: askSideQuestionRpc,
      cancelSideQuestion: cancelSideQuestionRpc,
    } as never;

    const responder = createRemoteSideQuestionResponder(fakeClient, {
      sessionId: "s-cloud",
      tabId: "t-cloud",
      model: "sonnet",
    });

    const reply = await askSideQuestion("t-cloud", "What did the VM change?", responder, sampleTurns);
    expect(reply?.text).toBe("Answered on the VM");
    expect(askSideQuestionRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s-cloud",
        tabId: "t-cloud",
        question: "What did the VM change?",
        model: "sonnet",
      }),
    );
    await cancelRemoteSideQuestion(fakeClient, "sq-remote-1");
    expect(cancelSideQuestionRpc).toHaveBeenCalledWith("sq-remote-1");
    // SECURITY INVARIANT: cloud chat text MUST NEVER be routed to local Tauri invoke.
    expect(invoke).not.toHaveBeenCalled();
  });
});
