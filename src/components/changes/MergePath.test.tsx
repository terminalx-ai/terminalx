import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BRANCH_STATES, type BranchSnapshot, type BranchState } from "@/lib/branchStep";
import { noteBranchStep, type BranchStepView } from "@/lib/branchStepView";
import { showPanelTab } from "@/lib/panelTab";
import type { PrCheck } from "@/lib/api";
import { MergePath } from "./MergePath";

vi.mock("@/lib/panelTab", () => ({ showPanelTab: vi.fn() }));

const check = (name: string, state: string, summary?: string) => ({ name, state, summary: summary ?? null, url: null, actions: null }) as unknown as PrCheck;
const view = (state: BranchState, over: Partial<BranchStepView> = {}, checks: PrCheck[] = []): BranchStepView => ({
  state, label: BRANCH_STATES[state].label, action: BRANCH_STATES[state].action, enabled: !!BRANCH_STATES[state].action,
  busy: false, error: null, notice: null, run: vi.fn(),
  snapshot: { state, base: "origin/main", pr: { number: 7, url: "https://github.com/a/b/pull/7", headSha: "abc", state: "OPEN", checks } } as unknown as BranchSnapshot,
  ...over,
});
afterEach(() => { cleanup(); noteBranchStep("s1", null); vi.clearAllMocks(); });

it("says nothing where the session's header has no step", () => {
  const { container } = render(<MergePath sessionId="s1" />);
  expect(container.textContent).toBe("");
});

it("offers the header's own step under the header's own label, and runs it there", () => {
  const step = view("uncommitted");
  noteBranchStep("s1", step);
  render(<MergePath sessionId="s1" />);
  expect(screen.getByTestId("merge-path-title").textContent).toBe("Changes not committed yet");
  fireEvent.click(screen.getByRole("button", { name: "Commit and push" }));
  expect(step.run).toHaveBeenCalledTimes(1);
  act(() => noteBranchStep("s1", view("ready")));
  expect(screen.getByRole("button", { name: "Merge" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Commit and push" })).toBeNull();
});

it("names each failing check once with what failed, and opens the checks", () => {
  noteBranchStep("s1", view("checksFailing", { label: "Fix 2 failing checks" }, [check("test", "failure"), check("test", "failure", "2 tests failing"), check("lint", "failure"), check("build", "success")]));
  render(<MergePath sessionId="s1" />);
  expect(screen.getByTestId("merge-path-title").textContent).toBe("2 checks failed");
  const rows = within(screen.getByRole("list", { name: "Failed checks" })).getAllByRole("button");
  expect(rows.map((row) => row.textContent)).toEqual(["test2 tests failing", "lintSee the log"]);
  fireEvent.click(rows[0]);
  expect(showPanelTab).toHaveBeenCalledWith("branch");
});

it("shows no dead button while there is only waiting to do", () => {
  noteBranchStep("s1", view("checksPending"));
  render(<MergePath sessionId="s1" />);
  expect(screen.getByText("Waiting for checks")).toBeTruthy();
  expect(screen.getAllByRole("button").map((button) => button.dataset.testid)).toEqual(["merge-path-pr"]);
});
