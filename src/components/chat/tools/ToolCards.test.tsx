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

it("renders dedicated cards for all 6 TerminalX MCP tools and server badges on generic MCP calls (PRO-229)", () => {
  const { rerender } = render(
    <ToolCallRow
      progressUpdateCount={3}
      call={base({
        callId: "tx-prog",
        name: "mcp__terminalx__update_progress",
        toolType: "mcp",
        input: {
          title: "Release build",
          project: "terminalx",
          step: "Running clippy",
          step_index: 2,
          step_total: 4,
        },
        result: { text: JSON.stringify({ ok: true, status: "running" }), isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("progress-card")).toBeTruthy();
  expect(screen.getByTestId("progress-title").textContent).toBe("Release build");
  expect(screen.getByTestId("progress-project").textContent).toBe("terminalx");
  expect(screen.getByTestId("progress-step-text").textContent).toBe("Running clippy");
  expect(screen.getByTestId("progress-step-counter").textContent).toBe("Step 2 of 4");
  expect(screen.getByTestId("progress-footer").textContent).toContain("Updated 3 times");

  rerender(
    <ToolCallRow
      defaultOpen
      call={base({
        callId: "tx-diff",
        name: "mcp__terminalx__workspace_diff",
        toolType: "mcp",
        input: { path: "src/main.rs", staged: true },
        result: {
          text: JSON.stringify({
            fileCount: 1,
            files: [{ path: "src/main.rs", added: 10, removed: 2 }],
            diff: "+fn run_mcp_cli() {}",
          }),
          isError: false,
        },
      })}
    />,
  );
  expect(screen.getByTestId("terminalx-workspace-diff-card").textContent).toContain("src/main.rs");
  expect(screen.getByTestId("terminalx-workspace-diff-card").textContent).toContain("+10");
  expect(screen.getByTestId("terminalx-workspace-diff-card").textContent).toContain("run_mcp_cli");

  rerender(
    <ToolCallRow
      defaultOpen
      call={base({
        callId: "tx-term",
        name: "mcp__terminalx__terminal_output",
        toolType: "mcp",
        input: { pane_id: "shell:s1:1", lines: 20 },
        result: { text: JSON.stringify({ paneId: "shell:s1:1", lines: 2, output: "ok 1\nok 2" }), isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("terminalx-terminal-output-card").textContent).toContain("shell:s1:1");
  expect(screen.getByTestId("terminalx-terminal-output-card").textContent).toContain("2 lines");

  rerender(
    <ToolCallRow
      defaultOpen
      call={base({
        callId: "tx-comments",
        name: "mcp__terminalx__diff_comments",
        toolType: "mcp",
        input: { path: "src/app.ts" },
        result: {
          text: JSON.stringify({
            count: 1,
            comments: [{ path: "src/app.ts", startLine: 42, note: "Check null case" }],
          }),
          isError: false,
        },
      })}
    />,
  );
  expect(screen.getByTestId("terminalx-diff-comments-card").textContent).toContain("1 comment");
  expect(screen.getByTestId("terminalx-diff-comments-card").textContent).toContain("Check null case");

  rerender(
    <ToolCallRow
      sessionId="sess-1"
      call={base({
        callId: "tx-browser",
        name: "mcp__terminalx__open_browser_tab",
        toolType: "mcp",
        input: { url: "http://localhost:5173", title: "Preview" },
        result: { text: JSON.stringify({ url: "http://localhost:5173" }), isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("terminalx-open-browser-card").textContent).toContain("http://localhost:5173");

  rerender(
    <ToolCallRow
      call={base({
        callId: "tx-ask",
        name: "mcp__terminalx__ask_user_question",
        toolType: "mcp",
        input: { header: "Deploy", question: "Ship to prod?", options: [{ label: "Yes" }, { label: "No" }] },
        result: { text: JSON.stringify({ answer: "Yes", answered: true }), isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("terminalx-ask-question-card").textContent).toContain("Ship to prod?");
  expect(screen.getByTestId("ask-question-answer").textContent).toContain("Yes");

  // Generic third-party MCP call renders its server badge (GitHub -> GH)
  rerender(
    <ToolCallRow
      call={base({
        callId: "gh-1",
        name: "mcp__github__list_pull_requests",
        toolType: "mcp",
        input: { repo: "terminalx" },
        result: { text: "[]", isError: false },
      })}
    />,
  );
  expect(screen.getByTestId("mcp-server-badge-github").textContent).toBe("GH");
});

it("exposes accessible button aria-expanded toggles on BashOutput, Skill, SendMessage, Grep, and TaskTool cards", () => {
  const { rerender } = render(
    <ToolCallRow
      call={base({ callId: "kb-bo", name: "BashOutput", toolType: "shell", input: { bash_id: "bg-1" }, result: { text: "server started", isError: false } })}
    />,
  );
  let btn = screen.getByTestId("bash-output-card").querySelector("button[aria-expanded]") as HTMLButtonElement;
  expect(btn).toBeTruthy();
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("bash-output-card").textContent).toContain("server started");

  rerender(
    <ToolCallRow
      call={base({ callId: "kb-sk", name: "Skill", toolType: "other", input: { skill: "review" }, result: { text: "skill output", isError: false } })}
    />,
  );
  btn = screen.getByTestId("skill-card").querySelector("button[aria-expanded]") as HTMLButtonElement;
  expect(btn).toBeTruthy();
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("skill-card").textContent).toContain("skill output");

  rerender(
    <ToolCallRow
      call={base({ callId: "kb-sm", name: "SendMessage", toolType: "other", input: { to: "peer", content: "full body text" }, result: { text: "ok", isError: false } })}
    />,
  );
  btn = screen.getByTestId("send-message-card").querySelector("button[aria-expanded]") as HTMLButtonElement;
  expect(btn).toBeTruthy();
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("send-message-card").textContent).toContain("full body text");

  rerender(
    <ToolCallRow
      cwd="/repo"
      call={base({ callId: "kb-gr", name: "Grep", toolType: "search", input: { pattern: "needle" }, result: { text: "/repo/a.ts:1:needle", isError: false } })}
    />,
  );
  btn = screen.getByTestId("grep-card").querySelector("button[aria-expanded]") as HTMLButtonElement;
  expect(btn).toBeTruthy();
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("grep-card").textContent).toContain("a.ts");

  rerender(
    <ToolCallRow
      call={base({ callId: "kb-tk", name: "TaskCreate", toolType: "other", input: { subject: "Ship polish" }, result: { text: "Task #9 created", isError: false } })}
    />,
  );
  btn = screen.getByTestId("task-tool-card").querySelector("button[aria-expanded]") as HTMLButtonElement;
  expect(btn).toBeTruthy();
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(btn);
  expect(btn.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("task-tool-card").textContent).toContain("Task #9 created");
});

it("draws every running tool card with the status pinwheel, never an amber spinner; only a question waiting on the reader is amber", () => {
  const running: [string, Record<string, unknown>, string][] = [
    ["WebSearch", { query: "pinwheel" }, "working"],
    ["WebFetch", { url: "https://example.com" }, "working"],
    ["BashOutput", { bash_id: "b1" }, "working"],
    ["Skill", { skill: "review" }, "working"],
    ["ScheduleWakeup", { delaySeconds: 60 }, "working"],
    ["SendMessage", { to: "lead", message: "hi" }, "working"],
    ["ToolSearch", { query: "select:Read" }, "working"],
    ["Task", { description: "Look around", prompt: "Look", subagent_type: "Explore" }, "subagent"],
    ["mcp__terminalx__workspace_diff", {}, "working"],
    ["mcp__terminalx__terminal_output", {}, "working"],
    ["mcp__terminalx__diff_comments", {}, "working"],
    ["mcp__terminalx__open_browser_tab", { url: "https://example.com" }, "working"],
    ["mcp__terminalx__manage_swarm", { action: "status" }, "working"],
    ["mcp__terminalx__post_message", { to: "lead", body: "hi" }, "working"],
    ["mcp__terminalx__read_board", {}, "working"],
    ["mcp__terminalx__swarm_wait", {}, "working"],
    ["mcp__terminalx__ask_user_question", { questions: [{ question: "Which?", options: [{ label: "A" }] }] }, "needs-you"],
  ];
  for (const [name, input, state] of running) {
    const { container, unmount } = render(<ToolCallRow call={base({ name, input })} />);
    expect(container.querySelector(`[data-status-pinwheel="${state}"]`), name).toBeTruthy();
    expect(container.querySelector(".animate-spin"), name).toBeNull();
    if (state !== "needs-you") expect(container.querySelector(".text-warning"), name).toBeNull();
    unmount();
  }
});

it("marks the TodoWrite item in progress with the working pinwheel", () => {
  const { container } = render(
    <ToolCallRow
      call={base({
        name: "TodoWrite",
        toolType: "plan",
        input: { todos: [{ content: "Write it", activeForm: "Writing it", status: "in_progress" }, { content: "Ship it", status: "pending" }] },
      })}
    />,
  );
  const item = container.querySelector('[data-todo-status="in_progress"]')!;
  expect(item.querySelector('[data-status-pinwheel="working"]')?.getAttribute("aria-label")).toBe("In progress");
  expect(item.querySelector(".animate-spin, .text-warning")).toBeNull();
});
