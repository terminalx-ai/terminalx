import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildTranscript, type ToolCall, type Turn } from "@/lib/transcript";
import type { StreamBlock } from "@/lib/agentEvents";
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
