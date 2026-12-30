// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCall, Turn, WorkItem } from "@terminalx/portable/transcript";
import { progressOf } from "@terminalx/portable/progress";
import { conversationSteps } from "@terminalx/portable/steps";
import { ProgressLine } from "./ProgressLine";
import { extractTurnSteps } from "./RunningStepsBox";
import { MOBILE_ACTIVITY_MAX_HEIGHT, TurnActivityFold, activityFoldLabel } from "./TurnActivityFold";
import { richTurnRows } from "./transcript-rows";
import { hasLocalTtsSupport } from "@mobile/voice/read-aloud";

vi.mock("react-native", () => {
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style && typeof style === "object" ? (style as Record<string, unknown>) : {};
  const Box = ({ children, testID, accessibilityLabel, style }: any) => {
    const flat = flatten(style);
    return (
      <div
        data-testid={testID}
        aria-label={accessibilityLabel}
        data-max-height={flat.maxHeight !== undefined ? String(flat.maxHeight) : undefined}
      >
        {children}
      </div>
    );
  };
  return {
    useColorScheme: () => "dark",
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Animated: { View: Box, Value: class { setValue() {} interpolate() { return "0deg"; } }, loop: () => ({ start: () => undefined, stop: () => undefined }), timing: () => ({}) },
    Easing: { linear: (v: number) => v },
    Platform: { OS: "ios", select: ({ ios, default: d }: any) => ios ?? d },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: Box,
    Text: Box,
    ScrollView: Box,
    Pressable: ({ children, onPress, disabled, testID, accessibilityLabel, accessibilityState }: any) => (
      <button
        type="button"
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-expanded={accessibilityState?.expanded}
        onClick={disabled ? undefined : onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

vi.mock("./theme", async (actual) => {
  const real = await actual<typeof import("./theme")>();
  return {
    ...real,
    useTheme: () => ({ name: "Den" as const, palette: real.themePalette("Den", "dark"), setName: vi.fn() }),
  };
});

const makeCall = (overrides: Partial<ToolCall>): ToolCall => ({
  callId: "c1",
  name: "Bash",
  toolType: "shell",
  input: { command: "pnpm test" },
  seq: 2,
  result: { text: "All 12 tests passed", isError: false },
  ...overrides,
});

describe("Mobile RunningStepsBox, ProgressLine, TurnActivityFold, and Read Aloud gating", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const tap = async (el: HTMLElement | null) => {
    expect(el).not.toBeNull();
    await act(async () => { el!.click(); });
  };

  it("extracts steps from update_steps, TodoWrite, and Claude TaskCreate/TaskUpdate", () => {
    const work: WorkItem[] = [
      {
        kind: "tool",
        key: "t-steps",
        call: makeCall({
          callId: "u1",
          name: "update_steps",
          toolType: "plan",
          input: {
            steps: [
              { title: "Inspect Rust steering", status: "done" },
              { title: "Implement mobile fold", status: "in_progress" },
              { title: "Record simulator video", status: "pending" },
            ],
          },
          result: { text: "OK", isError: false },
        }),
      },
    ];
    const extracted = extractTurnSteps(work);
    expect(extracted?.items).toEqual([
      { title: "Inspect Rust steering", activeTitle: undefined, status: "done" },
      { title: "Implement mobile fold", activeTitle: undefined, status: "in_progress" },
      { title: "Record simulator video", activeTitle: undefined, status: "pending" },
    ]);

    const turn: Turn = {
      key: "turn-1",
      seq: 1,
      ts: "2026-12-13T10:00:00.000Z",
      work,
      toolCount: 1,
      editedFiles: 0,
      live: true,
    };
    expect(conversationSteps([turn])?.items).toHaveLength(3);
  });

  it("resumes interrupted steps under the follow-up and applies task updates to the original IDs", () => {
    const ts = "2026-12-13T10:00:00.000Z";
    const task = (id: string, subject: string): WorkItem => ({
      kind: "tool", key: id, call: makeCall({
        callId: id, name: "TaskCreate", input: { subject }, result: { text: "Task #" + id, isError: false },
      }),
    });
    const update = (taskId: string, status: string): WorkItem => ({
      kind: "tool", key: "update-" + taskId,
      call: makeCall({ name: "TaskUpdate", callId: "update-" + taskId, input: { taskId, status } }),
    });
    const first: Turn = {
      key: "first", seq: 1, ts, live: false, prompt: { seq: 1, ts, text: "Fix it" },
      completed: { ts, status: "aborted" }, toolCount: 4, editedFiles: 0,
      work: [task("1", "Inspect"), task("2", "Fix"), update("1", "completed"), update("2", "in_progress")],
    };
    const next: Turn = {
      key: "next", seq: 8, ts, live: true, prompt: { seq: 8, ts, text: "Also check mobile" },
      work: [], toolCount: 0, editedFiles: 0,
    };
    expect(conversationSteps([first, next])).toMatchObject({
      earlier: true, items: [{ title: "Inspect", status: "done" }, { title: "Fix", status: "in_progress" }],
    });
    expect(conversationSteps([first, { ...next, work: [update("2", "completed")] }])?.items.map(s => s.status))
      .toEqual(["done", "done"]);
    // Steps left open by a turn that ended stay open; a finished list goes with the next message.
    expect(conversationSteps([{ ...first, completed: { ts, status: "ok" } }, next])?.items).toHaveLength(2);
    expect(conversationSteps([{ ...first, work: [...first.work, update("2", "completed")] }, next])).toBeNull();
  });

  it("says the standing line in one row and unfolds it to the steps", async () => {
    const progress = progressOf({ phase: "ended", now: 0, endedAt: "2026-12-13T12:00:00.000Z", steps: { changedAt: "2026-12-13T10:00:00.000Z", items: [
      { title: "Audit desktop CSS", status: "done" }, { title: "Build mobile work fold", status: "in_progress" }, { title: "Publish", status: "pending" },
    ] } }, "en-GB", "UTC");
    await act(async () => { root.render(<ProgressLine progress={progress} chatKey="t1" />); });
    // Cut off at its end on a narrow phone: how old the steps are stands before what they call next.
    expect(byId("progress-toggle")?.textContent).toBe("Ended · 1 of 3 done, 2 open · unchanged since 10:00 · Next: Build mobile work fold");
    expect(byId("progress-steps")).toBeNull();
    await tap(byId("progress-toggle"));
    expect(byId("progress-steps")?.textContent).toContain("Publish");
    await tap(byId("progress-toggle"));
    expect(byId("progress-steps")).toBeNull();
  });

  it("takes no room without anything to say, and nothing to press without steps", async () => {
    await act(async () => { root.render(<ProgressLine progress={null} chatKey="t2" />); });
    expect(container.innerHTML).toBe("");
    await act(async () => { root.render(<ProgressLine progress={progressOf({ phase: "ended", now: 0, tests: { outcome: "passed" } })} chatKey="t2" stateBelow />); });
    expect(byId("progress-line")?.textContent).toBe("Tests passed");
    expect(byId("progress-toggle")).toBeNull();
  });

  it("ticks live Working for Xs and expands 2 levels (steps -> actual command & output) with bounded 240px maxHeight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T10:00:02.000Z"));

    const liveTurn: Turn = {
      key: "turn-live",
      seq: 10,
      ts: "2026-12-13T10:00:00.000Z",
      work: [
        {
          kind: "tool",
          key: "k-cmd",
          call: makeCall({
            callId: "cmd-1",
            name: "Bash",
            toolType: "shell",
            input: { command: "git status --short" },
            result: { text: "M src/styles/app.css", isError: false },
          }),
        },
        {
          kind: "tool",
          key: "k-ls",
          call: makeCall({
            callId: "ls-1",
            name: "list_dir",
            toolType: "file_read",
            input: { path: "mobile/src/ui" },
            result: { text: "RunningStepsBox.tsx\nTurnActivityFold.tsx", isError: false },
          }),
        },
      ],
      toolCount: 2,
      editedFiles: 0,
      live: true,
    };

    const rich = richTurnRows(liveTurn);
    const foldRow = rich.find((row) => row.kind === "activity_fold");
    expect(foldRow?.kind).toBe("activity_fold");

    await act(async () => {
      root.render(
        <TurnActivityFold
          turn={liveTurn}
          items={liveTurn.work}
          steps={[{ title: "Check git status", status: "in_progress" }]}
          focus="Inspecting changed files"
          showLiveSteps={true}
        />,
      );
    });

    // Live pinned RunningStepsBox + ticking Working for 2s -> 4s
    expect(byId("running-steps-box")).not.toBeNull();
    expect(byId("turn-activity-fold-header")?.textContent).toContain("Working for 2s");
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(byId("turn-activity-fold-header")?.textContent).toContain("Working for 4s");

    // Level 1 expand -> shows bounded scroll box (240px < desktop 360px) and readable step labels
    await tap(byId("turn-activity-fold-header"));
    const body = byId("turn-activity-fold-body");
    expect(body).not.toBeNull();
    expect(body?.getAttribute("data-max-height")).toBe(String(MOBILE_ACTIVITY_MAX_HEIGHT));
    expect(MOBILE_ACTIVITY_MAX_HEIGHT).toBeLessThan(360);
    expect(body?.textContent).toContain("Ran command");
    expect(body?.textContent).toContain("Listed directory");

    // Level 2 expand -> tapping a step shows actual command & output
    await tap(byId("activity-step-cmd-1"));
    expect(byId("activity-step-command")?.textContent).toContain("git status --short");
    expect(byId("activity-step-output")?.textContent).toContain("M src/styles/app.css");
  });

  it("keeps normal agent progress messages outside activity_fold on mobile when tools continue after text", () => {
    const liveWithTextBetweenTools: Turn = {
      key: "turn-mid-text",
      seq: 15,
      ts: "2026-12-13T10:00:00.000Z",
      work: [
        {
          kind: "tool",
          key: "k1",
          call: makeCall({ callId: "c1", name: "Bash", toolType: "shell", input: { command: "pnpm lint" }, result: { text: "ok", isError: false } }),
        },
        {
          kind: "text",
          key: "t1",
          seq: 16,
          text: "Implemented fixes for all 10 findings. Running tests now.",
        },
        {
          kind: "tool",
          key: "k2",
          call: makeCall({ callId: "c2", name: "Bash", toolType: "shell", input: { command: "cargo test" } }),
        },
      ],
      toolCount: 2,
      editedFiles: 0,
      live: true,
    };

    const rows = richTurnRows(liveWithTextBetweenTools);
    const foldRow = rows.find((row) => row.kind === "activity_fold");
    expect(foldRow?.kind).toBe("activity_fold");
    if (foldRow?.kind === "activity_fold") {
      expect(foldRow.items.every((item) => item.kind !== "text")).toBe(true);
      expect(foldRow.items).toHaveLength(2);
    }
    const markdownRows = rows.filter((row) => row.kind === "markdown");
    expect(markdownRows.length).toBeGreaterThan(0);
  });

  it("renders completed Worked for Xs header with steps summary pill", async () => {
    const doneTurn: Turn = {
      key: "turn-done",
      seq: 20,
      ts: "2026-12-13T10:00:00.000Z",
      completed: { status: "ok", ts: "2026-12-13T10:00:13.000Z", seq: 25 },
      work: [
        {
          kind: "tool",
          key: "k1",
          call: makeCall({ callId: "r1", name: "read_file", toolType: "file_read", input: { path: "src/styles/app.css" } }),
        },
      ],
      toolCount: 1,
      editedFiles: 0,
      live: false,
    };

    await act(async () => {
      root.render(
        <TurnActivityFold
          turn={doneTurn}
          items={doneTurn.work}
          steps={[
            { title: "Step A", status: "done" },
            { title: "Step B", status: "done" },
          ]}
          focus={null}
        />,
      );
    });

    expect(byId("turn-activity-fold-header")?.textContent).toContain("Worked for 13s");
    expect(byId("turn-fold-steps-summary")?.textContent).toContain("2/2 steps");
    // Completed RunningStepsBox stays collapsed inside fold body until opened
    expect(byId("running-steps-box")).toBeNull();
    await tap(byId("turn-activity-fold-header"));
    expect(byId("running-steps-box")).not.toBeNull();
  });

  it("hides Read Aloud when local TTS support is unavailable and enables it when available", () => {
    const prevSynth = (globalThis as any).speechSynthesis;
    const prevUtterance = (globalThis as any).SpeechSynthesisUtterance;
    try {
      delete (globalThis as any).speechSynthesis;
      delete (globalThis as any).SpeechSynthesisUtterance;
      expect(hasLocalTtsSupport()).toBe(false);
      expect(hasLocalTtsSupport({ speechAdapter: null })).toBe(false);
      expect(
        hasLocalTtsSupport({
          speechAdapter: { speak: () => undefined, stop: () => undefined },
        }),
      ).toBe(true);
    } finally {
      (globalThis as any).speechSynthesis = prevSynth;
      (globalThis as any).SpeechSynthesisUtterance = prevUtterance;
    }
  });

  it("renders human-readable verbs and summaries for ACP/Antigravity tools instead of Used tool / Used a tool", async () => {
    const turn: Turn = {
      key: "turn-acp",
      seq: 30,
      ts: "2026-12-13T10:00:00.000Z",
      completed: { status: "ok", ts: "2026-12-13T10:00:08.000Z", seq: 35 },
      work: [
        {
          kind: "tool",
          key: "k-exec",
          call: makeCall({
            callId: "acp-1",
            name: "default_api:run_command",
            toolType: "other",
            input: { CommandLine: "xcrun devicectl list devices", toolSummary: "List physical devices" },
            result: { text: "iPhone 17 Pro Max", isError: false },
          }),
        },
        {
          kind: "tool",
          key: "k-exec2",
          call: makeCall({
            callId: "acp-2",
            name: "execute",
            toolType: "other",
            input: { command: 'git grep -n "Steering" src/' },
            result: { text: "src/components/session/TabView.tsx:1829", isError: false },
          }),
        },
        {
          kind: "tool",
          key: "k-read",
          call: makeCall({
            callId: "acp-3",
            name: "default_api:read_file",
            toolType: "other",
            input: { Path: "/workspace/app/mobile/src/ui/TurnActivityFold.tsx" },
            result: { text: "export function TurnActivityFold", isError: false },
          }),
        },
        {
          kind: "tool",
          key: "k-task",
          call: makeCall({
            callId: "acp-4",
            name: "default_api:manage_task",
            toolType: "other",
            input: { Action: "status", TaskId: "task-3075" },
            result: { text: "RUNNING", isError: false },
          }),
        },
        {
          kind: "tool",
          key: "k-custom",
          call: makeCall({
            callId: "acp-5",
            name: "mcp__terminalx__workspace_diff",
            toolType: "other",
            input: {},
            result: { text: "0 files changed", isError: false },
          }),
        },
      ],
      toolCount: 5,
      editedFiles: 0,
      live: false,
    };

    await act(async () => {
      root.render(<TurnActivityFold turn={turn} items={turn.work} steps={[]} focus={null} />);
    });

    await tap(byId("turn-activity-fold-header"));
    const body = byId("turn-activity-fold-body");
    expect(body).not.toBeNull();
    const text = body!.textContent ?? "";
    expect(text).not.toContain("Used tool");
    expect(text).not.toContain("Used a tool");
    expect(text).toContain("Ran command");
    expect(text).toContain("List physical devices");
    expect(text).toContain('git grep -n "Steering" src/');
    expect(text).toContain("Read file");
    expect(text).toContain("ui/TurnActivityFold.tsx");
    expect(text).toContain("Checked task");
    expect(text).toContain("Workspace diff");
  });
});

describe("turn duration on a failed or stopped turn", () => {
  const turn = (completed: Record<string, unknown>, work: unknown[] = []) =>
    ({
      key: "t",
      seq: 1,
      ts: "2026-10-06T17:24:00Z",
      prompt: { text: "Summarize the project", images: [], ts: "2026-10-06T17:24:00Z", seq: 1 },
      completed,
      toolCount: 0,
      editedFiles: 0,
      work,
      live: false,
    }) as unknown as Turn;
  // Noticed the next day, when the runtime restarted.
  const nextDay = "2026-10-07T13:25:00Z";

  it("says no time when the agent never did anything, rather than the hours until the end was noticed", () => {
    expect(activityFoldLabel(turn({ status: "error", ts: nextDay }), 0, Date.now())).toBe("Failed");
  });

  it("ends at the agent's last activity, and prefers the duration the runtime saved", () => {
    const work = [{ kind: "text", key: "a", seq: 2, text: "Reading.", messageTs: "2026-10-06T17:27:00Z" }];
    expect(activityFoldLabel(turn({ status: "aborted", ts: nextDay }, work), 1, Date.now())).toBe("Stopped after 3m");
    expect(activityFoldLabel(turn({ status: "error", ts: nextDay, durationMs: 90_000 }, work), 1, Date.now())).toBe("Failed after 1m 30s");
  });
});
