import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnBlock } from "./TurnBlock";
import { extractTurnFocus, extractTurnSteps, RunningStepsBox, summarizeTurnSteps } from "./RunningStepsBox";
import type { Turn } from "@/lib/transcript";
import { setPrefs } from "@/lib/prefs";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (p: string) => `asset://${p}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn() }));
vi.mock("@/lib/imageViewer", () => ({ openImageViewer: vi.fn() }));

afterEach(() => {
  cleanup();
  setPrefs({ foldToolCalls: true });
});

function makeTurn(work: Turn["work"], live = true): Turn {
  return {
    key: "turn-steps",
    seq: 1,
    ts: "2026-12-07T18:10:00.000Z",
    live,
    prompt: { seq: 1, text: "both", ts: "2026-12-07T18:10:00.000Z" },
    work,
    toolCount: work.filter((w) => w.kind === "tool").length,
    editedFiles: 0,
  };
}

describe("RunningStepsBox and TurnBlock live step box", () => {
  it("extracts latest steps from update_steps, TodoWrite, update_plan, and ACP plan", () => {
    const turn = makeTurn([
      {
        kind: "tool",
        key: "s1",
        call: {
          callId: "c1",
          seq: 2,
          name: "update_steps",
          toolType: "plan",
          input: {
            steps: [
              { title: "Commit sidebar PR", status: "in_progress" },
              { title: "Run server tests", status: "pending" },
            ],
          },
          result: { text: "OK", isError: false },
        },
      },
      {
        kind: "tool",
        key: "s2",
        call: {
          callId: "c2",
          seq: 3,
          name: "update_steps",
          toolType: "plan",
          input: {
            steps: [
              { title: "Commit sidebar PR", status: "done" },
              { title: "Run server tests", status: "in_progress" },
            ],
          },
          result: { text: "OK", isError: false },
        },
      },
    ]);

    const extracted = extractTurnSteps(turn.work);
    expect(extracted?.latestKey).toBe("s2");
    expect(extracted?.allKeys.size).toBe(2);
    expect(extracted?.items).toEqual([
      { title: "Commit sidebar PR", activeTitle: undefined, status: "done" },
      { title: "Run server tests", activeTitle: undefined, status: "in_progress" },
    ]);
  });

  it("extracts latest focus string from update_focus", () => {
    const turn = makeTurn([
      {
        kind: "tool",
        key: "f1",
        call: {
          callId: "c1",
          seq: 2,
          name: "update_focus",
          toolType: "plan",
          input: { focus: "Inspecting auth" },
          result: { text: "OK", isError: false },
        },
      },
      {
        kind: "tool",
        key: "f2",
        call: {
          callId: "c2",
          seq: 3,
          name: "update_focus",
          toolType: "plan",
          input: { focus: "Running integration tests" },
          result: { text: "OK", isError: false },
        },
      },
    ]);

    const focus = extractTurnFocus(turn.work);
    expect(focus?.focus).toBe("Running integration tests");
    expect(focus?.allKeys.size).toBe(2);
  });

  it("renders bordered step box with 4-dot animated active step pinned above shimmering live focus row", () => {
    const turn = makeTurn(
      [
        {
          kind: "tool",
          key: "steps-1",
          call: {
            callId: "steps-1",
            seq: 2,
            name: "update_steps",
            toolType: "plan",
            input: {
              steps: [
                { title: "Commit and open sidebar PR", status: "done" },
                { title: "Auto-unlink GitHub and idle providers", status: "in_progress" },
                { title: "Run server tests and open PR", status: "pending" },
              ],
            },
            result: { text: "OK", isError: false },
          },
        },
        {
          kind: "tool",
          key: "focus-1",
          call: {
            callId: "focus-1",
            seq: 3,
            name: "update_focus",
            toolType: "plan",
            input: { focus: "Installing deps and reading deleteOrganization + tests" },
            result: { text: "OK", isError: false },
          },
        },
        {
          kind: "tool",
          key: "cmd-1",
          call: {
            callId: "cmd-1",
            seq: 4,
            name: "Bash",
            toolType: "shell",
            input: { command: "git status", description: "Check diff before commit" },
            result: { text: "clean", isError: false, exitCode: 0 },
          },
        },
      ],
      true,
    );

    render(
      <TurnBlock
        turn={turn}
        sessionId="sess-1"
        stream={[]}
        working
        progressing
        workingSince={Date.now() - 35_000}
      />,
    );

    const box = screen.getByTestId("running-steps-box");
    expect(box).toBeTruthy();
    expect(within(box).getByText("Commit and open sidebar PR")).toBeTruthy();
    expect(within(box).getByText("Auto-unlink GitHub and idle providers")).toBeTruthy();
    expect(within(box).getByText("Run server tests and open PR")).toBeTruthy();
    expect(within(box).getByTestId("running-dots-icon")).toBeTruthy();

    const fold = screen.getByTestId("turn-fold");
    expect(fold.textContent).toContain("Installing deps and reading deleteOrganization + tests");
    expect(fold.querySelector(".text-shimmer")).toBeTruthy();

    // Expanding shows only actual work steps (not duplicated update_steps / update_focus rows)
    fireEvent.click(fold);
    const body = screen.getByTestId("turn-fold-body");
    expect(body.textContent).toContain("check diff before commit");
    expect(body.textContent).not.toContain("update_steps");
    expect(body.textContent).not.toContain("update_focus");
  });

  it("renders RunningStepsBox cleanly with contextual headers for Steps, Tasks (TodoWrite), and Plan (update_plan)", () => {
    const items = [
      { title: "Done step", status: "done" as const },
      { title: "Active step", activeTitle: "Running active step", status: "in_progress" as const },
      { title: "Pending step", status: "pending" as const },
    ];
    const { rerender } = render(<RunningStepsBox steps={items} />);
    const doneEl = screen.getByText("Done step");
    expect(doneEl.className).not.toContain("line-through");
    expect(screen.getByRole("region", { name: "Running steps" })).toBeTruthy();
    expect(screen.getByTestId("running-steps-header").textContent).toContain("Steps");
    expect(screen.getByTestId("running-steps-progress").textContent).toBe("1/3 done");
    expect(screen.getByText("Running active step")).toBeTruthy();
    expect(screen.getByText("Pending step")).toBeTruthy();

    rerender(<RunningStepsBox steps={items} kind="tasks" />);
    expect(screen.getByTestId("running-steps-header").textContent).toContain("Tasks");

    rerender(<RunningStepsBox steps={items} kind="plan" />);
    expect(screen.getByTestId("running-steps-header").textContent).toContain("Plan");

    expect(
      extractTurnSteps([
        { kind: "tool", key: "t1", call: { seq: 1, callId: "c1", name: "TodoWrite", toolType: "other", input: { todos: [{ content: "A", status: "in_progress" }] } } },
      ])?.kind,
    ).toBe("tasks");
    expect(
      extractTurnSteps([
        { kind: "tool", key: "t2", call: { seq: 2, callId: "c2", name: "update_plan", toolType: "other", input: { plan: [{ step: "B", status: "in_progress" }] } } },
      ])?.kind,
    ).toBe("plan");
    expect(
      extractTurnSteps([
        { kind: "tool", key: "t3", call: { seq: 3, callId: "c3", name: "update_steps", toolType: "other", input: { steps: [{ title: "C", status: "in_progress" }] } } },
      ])?.kind,
    ).toBe("steps");
  });

  it("exposes accessible list/status semantics and wraps long unbreakable step labels", () => {
    const longPath = "packages/very-long-unbreakable-directory/extremely-long-filename-without-spaces.tsx";
    render(
      <RunningStepsBox
        steps={[
          { title: longPath, status: "in_progress" },
          { title: "Verify tests", status: "pending" },
        ]}
      />,
    );

    const list = screen.getByRole("list", { name: "Current steps" });
    expect(list).toBeTruthy();

    const activeIcon = within(list).getByRole("img", { name: "In progress" });
    expect(activeIcon.getAttribute("data-testid")).toBe("running-dots-icon");

    const longStep = within(list).getByText(longPath);
    expect(longStep.className).toContain("min-w-0");
    expect(longStep.className).toContain("break-words");
  });

  it("summarizes step completion counts for completed turn fold headers", () => {
    expect(summarizeTurnSteps([])).toBeNull();
    expect(
      summarizeTurnSteps([
        { title: "Step 1", status: "done" },
        { title: "Step 2", status: "done" },
        { title: "Step 3", status: "done" },
        { title: "Step 4", status: "done" },
      ]),
    ).toEqual({ done: 4, failed: 0, total: 4, allDone: true, label: "4/4 steps" });
    expect(
      summarizeTurnSteps([
        { title: "Step 1", status: "done" },
        { title: "Step 2", status: "failed" },
        { title: "Step 3", status: "pending" },
      ]),
    ).toEqual({ done: 1, failed: 1, total: 3, allDone: false, label: "1/3 steps" });
    expect(summarizeTurnSteps([{ title: "Only step", status: "done" }])).toEqual({
      done: 1,
      failed: 0,
      total: 1,
      allDone: true,
      label: "1/1 step",
    });
  });

  it("keeps live header shimmering with active step and timer when a mid-turn progress note arrives during incomplete steps", () => {
    const midTurn = makeTurn(
      [
        {
          kind: "tool",
          key: "steps-1",
          call: {
            callId: "steps-1",
            seq: 2,
            name: "update_steps",
            toolType: "plan",
            input: {
              steps: [
                { title: "Audit state machine", status: "done" },
                { title: "Patch fold header", activeForm: "Patching fold header", status: "in_progress" },
                { title: "Verify unit tests", status: "pending" },
              ],
            },
            result: { text: "OK", isError: false },
          },
        },
        {
          kind: "tool",
          key: "cmd-1",
          call: {
            callId: "cmd-1",
            seq: 3,
            name: "Bash",
            toolType: "shell",
            input: { command: "git status", description: "Check git status" },
            result: { text: "clean", isError: false, exitCode: 0 },
          },
        },
        {
          kind: "text",
          key: "note-1",
          seq: 4,
          text: "Finished auditing the state machine; moving on to the fold header patch.",
        },
      ],
      true,
    );

    const view = render(
      <TurnBlock
        turn={midTurn}
        sessionId="sess-1"
        stream={[]}
        working
        progressing
        workingSince={Date.now() - 22_000}
      />,
    );

    const fold = screen.getByTestId("turn-fold");
    expect(fold.textContent).toContain("Patching fold header");
    expect(fold.textContent).toMatch(/2[23]s/);
    expect(fold.textContent).not.toContain("Ran command");
    expect(fold.querySelector(".text-shimmer")?.textContent).toBe("Patching fold header");
    expect(screen.getByText(/Finished auditing the state machine/)).toBeTruthy();

    // Even with only a pending step left (no in_progress step) while still working, do not freeze to "Ran command".
    const pendingOnlyTurn = makeTurn(
      [
        {
          kind: "tool",
          key: "steps-2",
          call: {
            callId: "steps-2",
            seq: 5,
            name: "update_steps",
            toolType: "plan",
            input: {
              steps: [
                { title: "Audit state machine", status: "done" },
                { title: "Patch fold header", status: "done" },
                { title: "Verify unit tests", status: "pending" },
              ],
            },
            result: { text: "OK", isError: false },
          },
        },
        midTurn.work[1],
        midTurn.work[2],
      ],
      true,
    );

    view.rerender(
      <TurnBlock
        turn={pendingOnlyTurn}
        sessionId="sess-1"
        stream={[
          { kind: "text", ref: { messageId: "m1", index: 0 }, text: "Starting test run next.", partialJson: "", done: false },
        ]}
        working
        progressing
        workingSince={Date.now() - 25_000}
      />,
    );

    expect(fold.querySelector(".text-shimmer")?.textContent).toBe("Working");
    expect(fold.textContent).toMatch(/2[56]s/);
    expect(fold.textContent).not.toContain("Ran command");

    // Once all steps are marked done and the final answer streams, the live fold settles cleanly.
    const allDoneStreamingTurn = makeTurn(
      [
        {
          kind: "tool",
          key: "steps-3",
          call: {
            callId: "steps-3",
            seq: 6,
            name: "update_steps",
            toolType: "plan",
            input: {
              steps: [
                { title: "Audit state machine", status: "done" },
                { title: "Patch fold header", status: "done" },
                { title: "Verify unit tests", status: "done" },
              ],
            },
            result: { text: "OK", isError: false },
          },
        },
        midTurn.work[1],
      ],
      true,
    );

    view.rerender(
      <TurnBlock
        turn={allDoneStreamingTurn}
        sessionId="sess-1"
        stream={[
          { kind: "text", ref: { messageId: "m2", index: 0 }, text: "All changes verified.", partialJson: "", done: false },
        ]}
        working
        progressing
        workingSince={Date.now() - 28_000}
      />,
    );

    expect(fold.querySelector(".text-shimmer")).toBeNull();
    expect(fold.textContent).toBe("Ran command");
  });

  it("collapses RunningStepsBox into turn-fold-body once completed and shows inline step count on the fold header", () => {
    const stepsCall = {
      kind: "tool" as const,
      key: "steps-done",
      call: {
        callId: "steps-done",
        seq: 2,
        name: "update_steps",
        toolType: "plan",
        input: {
          steps: [
            { title: "Inspect transcript", status: "done" },
            { title: "Fix live shimmer", status: "done" },
            { title: "Collapse completed steps", status: "done" },
            { title: "Run tests", status: "done" },
          ],
        },
        result: { text: "OK", isError: false },
      },
    };
    const cmdCall = {
      kind: "tool" as const,
      key: "cmd-done",
      call: {
        callId: "cmd-done",
        seq: 3,
        name: "Bash",
        toolType: "shell",
        input: { command: "pnpm test", description: "Run unit tests" },
        result: { text: "121 passed", isError: false, exitCode: 0 },
      },
    };

    const liveTurn = makeTurn([stepsCall, cmdCall], true);
    const view = render(
      <TurnBlock
        turn={liveTurn}
        sessionId="sess-1"
        stream={[]}
        working
        progressing
        workingSince={Date.now() - 67_000}
      />,
    );

    // While live, RunningStepsBox stays pinned above the fold header.
    expect(screen.getByTestId("running-steps-box")).toBeTruthy();
    expect(screen.queryByTestId("turn-fold-steps-summary")).toBeNull();

    // Once completed, RunningStepsBox collapses inside turn-fold-body and the fold header shows "· 4/4 steps".
    const completedTurn: Turn = {
      ...makeTurn(
        [
          stepsCall,
          cmdCall,
          { kind: "text", key: "final-1", seq: 4, text: "All four steps are complete." },
        ],
        false,
      ),
      completed: { status: "ok", ts: "2026-12-07T18:11:07.000Z", durationMs: 67_000 },
    };

    view.rerender(<TurnBlock turn={completedTurn} sessionId="sess-1" stream={[]} working={false} />);

    expect(screen.queryByTestId("running-steps-box")).toBeNull();
    const fold = screen.getByTestId("turn-fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toBe("Worked for 1m 7s · 4/4 steps");
    expect(within(fold).getByTestId("turn-fold-steps-summary").textContent).toContain("4/4 steps");

    // Expanding the completed fold reveals RunningStepsBox inside turn-fold-body alongside the timeline steps.
    fireEvent.click(fold);
    const body = screen.getByTestId("turn-fold-body");
    const insideBox = within(body).getByTestId("running-steps-box");
    expect(within(insideBox).getByText("Inspect transcript")).toBeTruthy();
    expect(within(insideBox).getByText("Run tests")).toBeTruthy();
    expect(body.textContent).toContain("run unit tests");
  });
});
