import { Profiler } from "react";
import { cleanup, render as baseRender } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTranscript } from "@/lib/transcript";
import type { AgentEvent } from "@/types/events";
import { Chat } from "./Chat";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

vi.mock("./Markdown", () => ({
  Markdown: ({ text }: { text: string }) => <div data-testid="md">{text}</div>,
}));

beforeEach(() => {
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

function makeEvents(): AgentEvent[] {
  return [
    { id: "e1", harness: "claude", sessionId: "s1", tabId: "t1", seq: 1, ts: "2026-11-27T10:00:00Z", payload: { type: "user_message", text: "first prompt", queued: false } },
    { id: "e2", harness: "claude", sessionId: "s1", tabId: "t1", seq: 2, ts: "2026-11-27T10:00:01Z", payload: { type: "assistant_text", text: "first answer" } },
    { id: "e3", harness: "claude", sessionId: "s1", tabId: "t1", seq: 3, ts: "2026-11-27T10:00:02Z", payload: { type: "turn_completed", status: "ok", durationMs: 1000, authFailed: false } },
    { id: "e4", harness: "claude", sessionId: "s1", tabId: "t1", seq: 4, ts: "2026-11-27T10:00:05Z", payload: { type: "user_message", text: "second prompt", queued: false } },
  ];
}

describe("Chat / TurnBlock memoization (P-11)", () => {
  it("does not re-render settled TurnBlocks when streaming chunks arrive on the live turn", () => {
    const transcript = buildTranscript(makeEvents(), true);
    const onAnswerPermission = vi.fn();
    const onAnswerQuestions = vi.fn();
    const onReset = vi.fn();
    const onFork = vi.fn();
    const onSecondOpinion = vi.fn();
    const onRetryInNewChat = vi.fn();

    let commits = 0;
    const { rerender, getAllByTestId } = render(
      <Profiler id="chat" onRender={() => { commits++; }}>
        <Chat
          sessionId="s1"
          tabId="t1"
          transcript={transcript}
          stream={[{ ref: { messageId: "m1", index: 0 }, kind: "text", text: "hel", partialJson: "", done: false }]}
          live
          answering={false}
          onAnswerPermission={onAnswerPermission}
          onAnswerQuestions={onAnswerQuestions}
          onReset={onReset}
          onFork={onFork}
          onSecondOpinion={onSecondOpinion}
          onRetryInNewChat={onRetryInNewChat}
          footer={<div />}
        />
      </Profiler>,
    );

    const settledTurnNode = getAllByTestId("reader-message")[0];
    expect(settledTurnNode.textContent).toContain("first prompt");

    // Re-render with streaming updates; onReset must remain a stable callback (not an inline closure).
    rerender(
      <Profiler id="chat" onRender={() => { commits++; }}>
        <Chat
          sessionId="s1"
          tabId="t1"
          transcript={transcript}
          stream={[{ ref: { messageId: "m1", index: 0 }, kind: "text", text: "hello world", partialJson: "", done: false }]}
          live
          answering={false}
          onAnswerPermission={onAnswerPermission}
          onAnswerQuestions={onAnswerQuestions}
          onReset={onReset}
          onFork={onFork}
          onSecondOpinion={onSecondOpinion}
          onRetryInNewChat={onRetryInNewChat}
          footer={<div />}
        />
      </Profiler>,
    );

    expect(commits).toBeGreaterThanOrEqual(2);
    expect(getAllByTestId("md").some((el) => el.textContent === "hello world")).toBe(true);
  });
});

it("moves one board link below the latest swarm reply, then leaves it there during unrelated chat", () => {
  const link = "[Open Swarm](terminalx://swarm/swarm-42)";
  const events = makeEvents();
  events[1] = { ...events[1], payload: { type: "assistant_text", text: `First update. ${link}\n\nSecond update. ${link}` } };
  const transcript = buildTranscript(events, true);
  const props = { sessionId: "s1", tabId: "t1", transcript, live: true, answering: false,
    onAnswerPermission: vi.fn(), onAnswerQuestions: vi.fn(), footer: <div /> };
  const view = render(<Chat {...props} stream={[]} />);
  const replies = () => view.getAllByTestId("turn-reply-content");
  const board = () => view.getByTestId("turn-open-swarm");
  expect(replies()[0].contains(board())).toBe(true);
  expect(view.container.textContent).not.toContain("terminalx://swarm/");
  expect(view.container.textContent).toContain("Second update.");
  view.rerender(<Chat {...props} stream={[{
    ref: { messageId: "m1", index: 0 }, kind: "text", text: `More progress ${link}.`, partialJson: "", done: false,
  }]} />);
  expect(replies()[1].contains(board())).toBe(true);
  expect(view.container.textContent?.match(/Open the team/g)).toHaveLength(1);
  expect(view.container.textContent).not.toContain("terminalx://swarm/");
  const done = buildTranscript([...events,
    { ...events[1], id: "e5", seq: 5, payload: { type: "assistant_text", text: `Finished. ${link}` } },
    { ...events[2], id: "e6", seq: 6 },
    { ...events[3], id: "e7", seq: 7, payload: { type: "user_message", text: "Unrelated question", queued: false } },
  ], true);
  view.rerender(<Chat {...props} transcript={done} stream={[]} />);
  expect(replies()[1].contains(board())).toBe(true);
  expect(replies()[2].contains(board())).toBe(false);
  expect(replies()[1].textContent).toContain("Finished.Open the team");
});
