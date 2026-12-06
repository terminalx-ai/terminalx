import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
vi.mock("@/lib/sessions", () => ({ getSessions: () => ({ sessions: [] }), patchTab: vi.fn(), refreshWorkspaces: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
import { applyEvent, dropTabLog, getTabLog, useTabLog } from "@/lib/agentEvents";
import { useConversationView } from "@/lib/conversationView";
import { setPrefs } from "@/lib/prefs";
import { Chat } from "./Chat";

// The store draws once per animation frame; frames run when the test says.
let frames: FrameRequestCallback[] = [];
const nextFrame = () => act(() => {
  const due = frames;
  frames = [];
  due.forEach((run) => run(0));
});

let seq = 0;
const send = (payload: Payload) => act(() => {
  seq += 1;
  applyEvent({ id: `e${seq}`, seq, sessionId: "preview", tabId: "tab", harness: "codex", ts: "2026-11-02T12:00:00Z", messageTs: "2026-11-02T12:00:00Z", payload } as AgentEvent);
});

/** The live chat as a tab draws it: the store's log, its transcript and its stream. */
function LiveTab() {
  const log = useTabLog("preview", "tab");
  const view = useConversationView(log, undefined);
  return <Chat sessionId="preview" transcript={view.transcript(true)} stream={log.stream} live progressing answering={false} onAnswerPermission={() => {}} onAnswerQuestions={() => {}} footer={null} />;
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  // jsdom answers no media queries; reduced motion keeps the working raccoon still.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  cleanup();
  setPrefs({ foldToolCalls: true });
  act(() => dropTabLog("preview", "tab"));
  vi.unstubAllGlobals();
});

it("draws each streamed piece of a reply at the next frame, not only the first", () => {
  const view = render(<LiveTab />);
  send({ type: "user_message", text: "Say something", queued: false });
  const block = { messageId: "msg_2", index: 0 };
  send({ type: "delta", delta: "text_delta", block, text: "w0" });
  nextFrame();
  expect(view.container.textContent).toContain("w0");
  send({ type: "delta", delta: "text_delta", block, text: " w1" });
  expect(view.container.textContent).not.toContain("w0 w1"); // batched to the frame, not drawn per piece
  nextFrame();
  expect(view.container.textContent).toContain("w0 w1");
  send({ type: "delta", delta: "text_delta", block, text: " w2" });
  nextFrame();
  expect(view.container.textContent).toContain("w0 w1 w2");
});

it("redraws a streaming thought, its end, and a tool call's input as they change", () => {
  setPrefs({ foldToolCalls: false });
  const view = render(<LiveTab />);
  send({ type: "user_message", text: "List the files", queued: false });
  const thought = { messageId: "rs_1", index: 0 };
  send({ type: "delta", delta: "thinking_delta", block: thought, text: "Reading" });
  nextFrame();
  send({ type: "delta", delta: "thinking_delta", block: thought, text: " the tree" });
  nextFrame();
  expect(view.container.textContent).toContain("Reading the tree");
  send({ type: "delta", delta: "block_stop", block: thought });
  nextFrame();
  expect(view.container.textContent).not.toContain("Reading the tree");

  const tool = { messageId: "msg_3", index: 1 };
  send({ type: "delta", delta: "input_delta", block: tool, partialJson: '{"command":"ls' });
  nextFrame();
  expect(view.container.textContent).toContain("Calling a tool");
  send({ type: "delta", delta: "input_delta", block: tool, partialJson: ' -la"}' });
  send({ type: "status", text: "tool_pending:call-1:Bash" });
  nextFrame();
  expect(view.container.textContent).toContain("Running");
  expect(view.container.textContent).toContain("list directory");
});

it("closes open streaming thinking immediately when tool_call_started, text_delta with same ref, assistant_text, or recovery arrives", () => {
  setPrefs({ foldToolCalls: false });
  const view = render(<LiveTab />);
  send({ type: "user_message", text: "Check CI", queued: false });

  // Structured/ACP drivers emit thinking_delta without block_stop and reuse the same synthetic BlockRef.
  const sharedRef = { messageId: "structured", index: 0 };
  send({ type: "delta", delta: "thinking_delta", block: sharedRef, text: "Inspecting CI workflow" });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeTruthy();

  // Tool start immediately closes stale thinking even without block_stop.
  send({ type: "tool_call_started", callId: "c1", name: "Bash", toolType: "shell", input: { command: "dotnet build" } });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeNull();

  // Subsequent thinking followed by text_delta on the SAME BlockRef closes thinking and renders text cleanly.
  send({ type: "delta", delta: "thinking_delta", block: sharedRef, text: "Drafting summary" });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeTruthy();
  send({ type: "delta", delta: "text_delta", block: sharedRef, text: "Build succeeded with 0 warnings." });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeNull();
  expect(view.container.textContent).toContain("Build succeeded with 0 warnings.");

  // Recovery closes any open thinking stream immediately on a fresh turn.
  send({ type: "turn_completed", status: "ok", authFailed: false });
  send({ type: "user_message", text: "Retry CI", queued: false });
  send({ type: "delta", delta: "thinking_delta", block: sharedRef, text: "Still thinking" });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeTruthy();
  send({ type: "recovery", kind: "timeout" });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeNull();
});

it("keeps active parent thinking open when late or subagent events arrive", () => {
  setPrefs({ foldToolCalls: false });
  const view = render(<LiveTab />);
  send({ type: "user_message", text: "Investigate", queued: false });
  // Advance committed seq so we can deliver an out-of-order late event later.
  const baseSeq = seq;
  act(() => {
    seq += 5;
    applyEvent({
      id: `e${seq}`,
      seq,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:05Z",
      messageTs: "2026-11-02T12:00:05Z",
      payload: { type: "tool_call_started", callId: "parent-1", name: "Bash", toolType: "shell", input: { command: "git status" } },
    } as AgentEvent);
    seq += 1;
    applyEvent({
      id: `e${seq}`,
      seq,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:06Z",
      messageTs: "2026-11-02T12:00:06Z",
      payload: { type: "tool_call_completed", callId: "parent-1", result: { text: "clean", isError: false, exitCode: 0 } },
    } as AgentEvent);
  });

  const thoughtRef = { messageId: "structured", index: 0 };
  send({ type: "delta", delta: "thinking_delta", block: thoughtRef, text: "Analyzing results" });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeTruthy();

  // Late (out-of-order) tool/text events must not close what is streaming now.
  act(() => {
    applyEvent({
      id: `late-tool-start`,
      seq: baseSeq + 1,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:01Z",
      messageTs: "2026-11-02T12:00:01Z",
      payload: { type: "tool_call_started", callId: "older-1", name: "Bash", toolType: "shell", input: { command: "ls" } },
    } as AgentEvent);
    applyEvent({
      id: `late-tool-done`,
      seq: baseSeq + 2,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:02Z",
      messageTs: "2026-11-02T12:00:02Z",
      payload: { type: "tool_call_completed", callId: "older-1", result: { text: "a", isError: false, exitCode: 0 } },
    } as AgentEvent);
    applyEvent({
      id: `late-text`,
      seq: baseSeq + 3,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:03Z",
      messageTs: "2026-11-02T12:00:03Z",
      payload: { type: "assistant_text", text: "Earlier note" },
    } as AgentEvent);
  });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeTruthy();

  // Subagent events must not close the parent tab's active thinking preview.
  act(() => {
    seq += 1;
    applyEvent({
      id: `sub-tool-start`,
      seq,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:07Z",
      messageTs: "2026-11-02T12:00:07Z",
      subagent: { id: "sub-1", label: "Helper" },
      payload: { type: "tool_call_started", callId: "sub-c1", name: "Bash", toolType: "shell", input: { command: "pwd" } },
    } as AgentEvent);
    seq += 1;
    applyEvent({
      id: `sub-tool-done`,
      seq,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:08Z",
      messageTs: "2026-11-02T12:00:08Z",
      subagent: { id: "sub-1", label: "Helper" },
      payload: { type: "tool_call_completed", callId: "sub-c1", result: { text: "/repo", isError: false, exitCode: 0 } },
    } as AgentEvent);
  });
  nextFrame();
  expect(view.queryByTestId("streaming-thinking")).toBeTruthy();

  act(() => {
    seq += 1;
    applyEvent({
      id: `sub-text`,
      seq,
      sessionId: "preview",
      tabId: "tab",
      harness: "codex",
      ts: "2026-11-02T12:00:09Z",
      messageTs: "2026-11-02T12:00:09Z",
      subagent: { id: "sub-1", label: "Helper" },
      payload: { type: "assistant_text", text: "Subagent report" },
    } as AgentEvent);
  });
  nextFrame();
  expect(getTabLog("preview", "tab").stream).toEqual([
    expect.objectContaining({ kind: "thinking", text: "Analyzing results", done: false }),
  ]);
});
