import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildTranscript, TranscriptReducer, type ToolCall, type Turn } from "@/lib/transcript";
import type { StreamBlock } from "@/lib/agentEvents";
import type { AgentEvent } from "@/types/events";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { TurnBlock } from "./TurnBlock";

const { renderCall } = vi.hoisted(() => ({ renderCall: vi.fn() }));
vi.mock("./ToolCallRow", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ToolCallRow")>(),
  ToolCallRow: ({ call }: { call: ToolCall }) => {
    renderCall(call.callId);
    return <div data-testid="settled-call">{call.callId}</div>;
  },
}));

let originalFold: boolean;
beforeEach(() => {
  originalFold = getPrefs().foldToolCalls;
  setPrefs({ foldToolCalls: true });
  renderCall.mockClear();
});
afterEach(() => { cleanup(); setPrefs({ foldToolCalls: originalFold }); });

it("keeps completed shell rows memoized across live deltas and updates only a replaced call", () => {
  const calls: ToolCall[] = Array.from({ length: 100 }, (_, i) => ({
    callId: `shell-${i}`, name: "Bash", toolType: "shell", seq: i + 2,
    input: { command: "pwd" }, result: { text: "/repo", isError: false },
  }));
  const base = buildTranscript([{
    id: "prompt", seq: 1, harness: "claude", sessionId: "s", tabId: "t", ts: "2026-12-01T00:00:00Z",
    payload: { type: "user_message", text: "Inspect the repository", queued: false },
  }], true).turns[0];
  const withCalls = (items: ToolCall[]): Turn => ({
    ...base, live: true, toolCount: items.length,
    work: [{ kind: "tool_group", key: "shells", name: "Bash", calls: items }],
  });
  const turn = withCalls(calls);
  const tool = (i: number): StreamBlock => ({
    ref: { messageId: "stream", index: 0 }, kind: "tool_use", toolId: "next-shell", toolName: "Bash",
    text: "", partialJson: `{"command":"${"x".repeat(i)}`, done: false,
  });
  const draw = (value: Turn, i: number) => {
    const streamingTool = tool(i);
    return <TurnBlock sessionId="s" turn={value} stream={[streamingTool]} streamingTool={streamingTool} working progressing />;
  };
  const view = render(draw(turn, 0));
  fireEvent.click(screen.getByTestId("turn-fold"));
  fireEvent.click(screen.getByTestId("activity-group-toggle"));
  expect(screen.getAllByTestId("settled-call")).toHaveLength(100);
  expect(renderCall).toHaveBeenCalledTimes(100);
  renderCall.mockClear();
  for (let i = 1; i <= 60; i++) view.rerender(draw(turn, i));
  expect(renderCall).not.toHaveBeenCalled();

  const changed = calls.map((call, i) => i === 50 ? { ...call, result: { text: "/new", isError: false } } : call);
  view.rerender(draw(withCalls(changed), 61));
  expect(renderCall).toHaveBeenCalledExactlyOnceWith("shell-50");
});

it("does not re-render completed ToolCallRow entries when new tool calls start and complete in a live TranscriptReducer turn", () => {
  setPrefs({ foldToolCalls: false });
  const reducer = new TranscriptReducer();
  let seq = 1;
  const push = (payload: AgentEvent["payload"]) => {
    reducer.push({
      id: `ev-${seq}`,
      harness: "claude",
      sessionId: "s1",
      tabId: "t1",
      seq: seq++,
      ts: new Date(Date.UTC(2026, 11, 1) + seq * 500).toISOString(),
      payload,
    });
  };

  push({ type: "user_message", text: "Run checks", queued: false });
  const names = ["Read", "Grep", "Edit", "Bash"];
  const settledCount = 25;
  for (let i = 0; i < settledCount; i++) {
    const callId = `settled-${i}`;
    const name = names[i % names.length];
    push({
      type: "tool_call_started",
      callId,
      name,
      toolType: name === "Bash" ? "shell" : "other",
      input: name === "Bash" ? { command: `echo ${i}` } : { file_path: `src/f${i}.ts` },
    });
    push({
      type: "tool_call_completed",
      callId,
      result: { text: `ok ${i}`, isError: false },
    });
  }

  let snap = reducer.snapshot(true);
  const view = render(<TurnBlock sessionId="s1" turn={snap.turns[0]} stream={[]} working progressing />);
  expect(renderCall).toHaveBeenCalledTimes(settledCount);
  renderCall.mockClear();

  for (let i = 0; i < 5; i++) {
    const callId = `live-${i}`;
    const name = names[(settledCount + i) % names.length];
    push({
      type: "tool_call_started",
      callId,
      name,
      toolType: name === "Bash" ? "shell" : "other",
      input: name === "Bash" ? { command: `echo live-${i}` } : { file_path: `src/live-${i}.ts` },
    });
    snap = reducer.snapshot(true);
    view.rerender(<TurnBlock sessionId="s1" turn={snap.turns[0]} stream={[]} working progressing />);

    push({
      type: "tool_call_completed",
      callId,
      result: { text: `done ${i}`, isError: false },
    });
    snap = reducer.snapshot(true);
    view.rerender(<TurnBlock sessionId="s1" turn={snap.turns[0]} stream={[]} working progressing />);
  }

  expect(renderCall).toHaveBeenCalledTimes(10);
  expect(renderCall.mock.calls.map(([id]) => id)).toEqual([
    "live-0", "live-0",
    "live-1", "live-1",
    "live-2", "live-2",
    "live-3", "live-3",
    "live-4", "live-4",
  ]);
});
