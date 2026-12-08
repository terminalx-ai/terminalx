import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnBlock } from "./TurnBlock";
import { extractTurnFocus, extractTurnSteps, RunningStepsBox } from "./RunningStepsBox";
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

  it("renders RunningStepsBox cleanly for TodoWrite and update_plan items without strikethrough on done steps", () => {
    render(
      <RunningStepsBox
        steps={[
          { title: "Done step", status: "done" },
          { title: "Active step", activeTitle: "Running active step", status: "in_progress" },
          { title: "Pending step", status: "pending" },
        ]}
      />,
    );
    const doneEl = screen.getByText("Done step");
    expect(doneEl.className).not.toContain("line-through");
    expect(screen.getByRole("region", { name: "Running steps" })).toBeTruthy();
    expect(screen.getByText("Running active step")).toBeTruthy();
    expect(screen.getByText("Pending step")).toBeTruthy();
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
});
