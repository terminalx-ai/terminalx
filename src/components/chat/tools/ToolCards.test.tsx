import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToolCallRow } from "../ToolCallRow";
import { registerToolRenderer, unregisterToolRenderer } from "./registry";
import type { ToolCall } from "@/lib/transcript";
import type { SidechainTranscript } from "@/lib/api";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (p: string) => `asset://${p}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn() }));
vi.mock("@/lib/imageViewer", () => ({ openImageViewer: vi.fn() }));

afterEach(() => {
  cleanup();
  unregisterToolRenderer("ExplodingTool");
  vi.restoreAllMocks();
});

const base = (overrides: Partial<ToolCall>): ToolCall => ({
  callId: "c1",
  name: "Tool",
  toolType: "other",
  input: {},
  seq: 1,
  ...overrides,
});

it("renders TodoWrite as a checklist with progress bar and update count (PRO-227)", () => {
  render(
    <ToolCallRow
      todoUpdateCount={4}
      call={base({
        name: "TodoWrite",
        toolType: "plan",
        endedTs: "2026-11-10T14:21:48.000Z",
        input: {
          todos: [
            { content: "Parse schema", status: "completed" },
            { content: "Add cards", status: "completed" },
            { content: "Wire sidechain", status: "completed" },
            { content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
            { content: "Verify lint", status: "pending" },
          ],
        },
        result: { text: "Updated", isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("todo-card")).toBeTruthy();
  expect(screen.getByTestId("todo-progress").textContent).toBe("3 of 5 done");
  expect(screen.getByText("Writing tests")).toBeTruthy();
  expect(screen.getByTestId("todo-footer").textContent).toContain("Updated 4 times");
});

it("expands a Task call to the sub-agent's tool calls and answer with Formatted and Raw views (PRO-227)", async () => {
  const transcript: SidechainTranscript = {
    available: true,
    callId: "task-1",
    agentId: "a7f3c2",
    model: "claude-sonnet-5-5",
    durationMs: 64_000,
    toolCount: 5,
    steps: [
      { kind: "tool_call", callId: "s1", name: "Grep", toolType: "search", title: "Grep exp", input: { pattern: "exp" }, output: "jwt.ts:42", isError: false },
      { kind: "tool_call", callId: "s2", name: "Read", toolType: "file_read", title: "Read src/auth/jwt.ts", input: {}, output: "ok", isError: false },
      { kind: "tool_call", callId: "s3", name: "Read", toolType: "file_read", title: "Read src/auth/session.ts", input: {}, output: "ok", isError: false },
      { kind: "tool_call", callId: "s4", name: "Grep", toolType: "search", title: "Grep refresh", input: {}, output: "ok", isError: false },
      { kind: "tool_call", callId: "s5", name: "Bash", toolType: "shell", title: "Bash pnpm test", input: {}, output: "ok", isError: false },
      { kind: "text", text: "Found a clock-skew bug in `src/auth/jwt.ts:42`." },
    ],
    finalAnswer: "Found a clock-skew bug in `src/auth/jwt.ts:42`.",
    rawLines: [
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep"}]}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Found a clock-skew bug"}]}}',
    ],
  };
  const loader = vi.fn().mockResolvedValue(transcript);

  render(
    <ToolCallRow
      sessionId="sess-1"
      tabId="tab-1"
      loadSubagentTranscript={loader}
      call={base({
        callId: "task-1",
        name: "Task",
        toolType: "subagent_spawn",
        input: { description: "Audit auth middleware", subagent_type: "Explore", prompt: "Inspect src/auth/" },
        result: { text: "Found a clock-skew bug in src/auth/jwt.ts:42.", isError: false },
      })}
    />,
  );

  expect(screen.getByTestId("subagent-card").textContent).toContain("Audit auth middleware");
  fireEvent.click(screen.getByRole("button", { name: /Expand subagent/ }));

  await waitFor(() => expect(loader).toHaveBeenCalledWith("sess-1", "tab-1", "task-1", "Inspect src/auth/"));
  await waitFor(() => expect(screen.getAllByTestId("subagent-tool-step")).toHaveLength(3));
  expect(screen.getByTestId("subagent-more-tools").textContent).toBe("+ 2 more tool calls");
  fireEvent.click(screen.getByTestId("subagent-more-tools"));
  expect(screen.getAllByTestId("subagent-tool-step")).toHaveLength(5);

  expect(screen.getByTestId("subagent-answer").textContent).toContain("src/auth/jwt.ts:42");
  expect(screen.getByTestId("subagent-footer").textContent).toContain("Sonnet 5.5");
  expect(screen.getByTestId("subagent-footer").textContent).toContain("5 tool calls");

  // Switch to Raw view
  fireEvent.click(screen.getByTestId("subagent-view-raw"));
  expect(screen.getByTestId("subagent-raw-body").textContent).toContain('"tool_use"');
});

it("shows Transcript unavailable when a sub-agent sidechain layout is unknown (PRO-227)", async () => {
  const loader = vi.fn().mockResolvedValue({
    available: false,
    callId: "task-unknown",
    toolCount: 0,
    steps: [],
    rawLines: [],
    unavailableReason: "Transcript unavailable",
  } satisfies SidechainTranscript);

  render(
    <ToolCallRow
      sessionId="sess-1"
      tabId="tab-1"
      defaultOpen
      loadSubagentTranscript={loader}
      call={base({
        callId: "task-unknown",
        name: "Task",
        toolType: "subagent_spawn",
        input: { description: "Unknown format run" },
        result: { text: "Done", isError: false },
      })}
    />,
  );

  await waitFor(() => expect(screen.getByTestId("subagent-transcript-unavailable").textContent).toBe("Transcript unavailable"));
});

it("renders WebSearch and WebFetch cards with query, result count, and URL (PRO-227)", () => {
  const { rerender } = render(
    <ToolCallRow
      defaultOpen
      call={base({
        callId: "ws-1",
        name: "WebSearch",
        toolType: "web",
        input: { query: "tauri 2 webview security" },
        result: { text: "[Tauri Security](https://v2.tauri.app/security/)\n[CSP Guide](https://v2.tauri.app/security/csp/)", isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("web-search-card").textContent).toContain("tauri 2 webview security");
  expect(screen.getByTestId("web-search-count").textContent).toBe("2 results");
  expect(screen.getByText("Tauri Security")).toBeTruthy();

  rerender(
    <ToolCallRow
      defaultOpen
      call={base({
        callId: "wf-1",
        name: "WebFetch",
        toolType: "web",
        input: { url: "https://v2.tauri.app/security/", prompt: "Summarize CSP rules" },
        result: { text: "Configure security.csp in tauri.conf.json.", isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("web-fetch-card").textContent).toContain("https://v2.tauri.app/security/");
  expect(screen.getByText("Summarize CSP rules")).toBeTruthy();
});

it("renders Grep card with match counts and grouped matches, plus image read and image gen cards (PRO-227)", () => {
  const { rerender } = render(
    <ToolCallRow
      cwd="/repo"
      defaultOpen
      call={base({
        callId: "g-1",
        name: "Grep",
        toolType: "search",
        input: { pattern: "PermissionCard", path: "/repo/src" },
        result: {
          text: "/repo/src/a.tsx:10:export function PermissionCard()\n/repo/src/a.tsx:42:PermissionCard\n/repo/src/b.tsx:5:import { PermissionCard }",
          isError: false,
        },
      })}
    />,
  );
  expect(screen.getByTestId("grep-card")).toBeTruthy();
  expect(screen.getByTestId("grep-match-count").textContent).toBe("3 matches in 2 files");
  expect(screen.getByText("src/a.tsx")).toBeTruthy();

  rerender(
    <ToolCallRow
      cwd="/repo"
      call={base({
        callId: "img-r",
        name: "Read",
        toolType: "file_read",
        input: { file_path: "/repo/assets/screen.png" },
        result: { text: "Image read", isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("image-read-card").textContent).toContain("assets/screen.png");

  rerender(
    <ToolCallRow
      call={base({
        callId: "img-g",
        name: "GenerateImage",
        toolType: "other",
        input: { prompt: "Minimalist raccoon icon", size: "1024x1024" },
        result: { text: "Generated", isError: false, images: [{ url: "/tmp/icon.png", name: "icon.png" }] },
      })}
    />,
  );
  expect(screen.getByTestId("image-gen-card").textContent).toContain("Minimalist raccoon icon");
  expect(screen.getByTestId("image-gen-card").textContent).toContain("1024x1024");
});

it("renders BashOutput, Skill, ScheduleWakeup, TaskCreate, and SendMessage cards (PRO-227)", () => {
  const { rerender } = render(
    <ToolCallRow
      defaultOpen
      call={base({ callId: "bo", name: "BashOutput", toolType: "shell", input: { bash_id: "bg-7" }, result: { text: "ready on :3000", isError: false } })}
    />,
  );
  expect(screen.getByTestId("bash-output-card").textContent).toContain("bg-7");
  expect(screen.getByTestId("bash-output-card").textContent).toContain("ready on :3000");

  rerender(
    <ToolCallRow
      call={base({ callId: "sk", name: "Skill", toolType: "other", input: { skill: "code-review", args: "main" }, result: { text: "ok", isError: false } })}
    />,
  );
  expect(screen.getByTestId("skill-card").textContent).toContain("/code-review");

  rerender(
    <ToolCallRow
      call={base({ callId: "sw", name: "ScheduleWakeup", toolType: "other", input: { delaySeconds: 300, reason: "Check CI run" }, result: { text: "ok", isError: false } })}
    />,
  );
  expect(screen.getByTestId("schedule-wakeup-card").textContent).toContain("5m");
  expect(screen.getByTestId("schedule-wakeup-card").textContent).toContain("Check CI run");

  rerender(
    <ToolCallRow
      call={base({ callId: "tc", name: "TaskCreate", toolType: "other", input: { subject: "Verify build" }, result: { text: "Created #3", isError: false } })}
    />,
  );
  expect(screen.getByTestId("task-tool-card").textContent).toContain("Verify build");

  rerender(
    <ToolCallRow
      defaultOpen
      call={base({ callId: "sm", name: "SendMessage", toolType: "other", input: { to: "verifier-2", content: "Ready for review" }, result: { text: "Sent", isError: false } })}
    />,
  );
  expect(screen.getByTestId("send-message-card").textContent).toContain("to verifier-2");
  expect(screen.getByTestId("send-message-card").textContent).toContain("Ready for review");
});

it("falls back to the generic ToolCallRow when a specialized renderer throws (PRO-227)", () => {
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  registerToolRenderer("ExplodingTool", () => {
    throw new Error("boom");
  });

  render(
    <ToolCallRow
      call={base({
        callId: "boom-1",
        name: "ExplodingTool",
        toolType: "other",
        input: { key: "value" },
        result: { text: "fallback output", isError: false },
      })}
    />,
  );

  // Generic row rendered instead of crashing the tree
  expect(screen.getByTestId("tool-row").textContent).toContain("ExplodingTool");
  expect(errSpy).toHaveBeenCalled();
});
