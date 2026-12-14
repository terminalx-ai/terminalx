import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingAsk, ToolCall } from "@/lib/transcript";

const copyTextMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));

import { PlanCard, ReadOnlyPlanCard, isLongPlanMarkdown } from "./PlanCard";
import { ToolCallRow } from "./ToolCallRow";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("ReadOnlyPlanCard cohesion and collapsible markdown", () => {
  it("matches PlanCard/RunningStepsBox geometry and renders RunningDotsIcon for in_progress Codex steps", () => {
    const { rerender } = render(
      <ReadOnlyPlanCard
        input={{
          explanation: "Shipping cleanly",
          plan: [
            { step: "Inspect files", status: "completed" },
            { step: "Polish plan cards", status: "in_progress" },
            { step: "Verify tests", status: "pending" },
          ],
        }}
      />,
    );

    const card = screen.getByTestId("readonly-plan-card");
    expect(card.className).toContain("rounded-xl");
    expect(card.className).not.toContain("rounded-panel");
    expect(within(card).getByTestId("readonly-plan-progress").textContent).toBe("1 of 3 done");

    // In-progress step uses RunningDotsIcon (static when historical/inactive), not a spinner
    const dots = within(card).getByTestId("running-dots-icon");
    expect(dots.getAttribute("data-status-pinwheel")).toBe("queued");
    expect(dots.getAttribute("data-motion")).toBe("still");
    expect(card.querySelector(".animate-spin")).toBeNull();

    // Completed step uses subtle muted text without strikethrough
    const doneText = within(card).getByText("Inspect files");
    expect(doneText.className).toContain("text-faint");
    expect(doneText.className).not.toContain("line-through");

    // Active mode enables dot animation
    rerender(
      <ReadOnlyPlanCard
        active
        input={{
          plan: [{ step: "Polish plan cards", status: "in_progress" }],
        }}
      />,
    );
    expect(within(screen.getByTestId("readonly-plan-card")).getByTestId("running-dots-icon").getAttribute("data-status-pinwheel")).toBe("working");
    expect(within(screen.getByTestId("readonly-plan-card")).getByTestId("running-dots-icon").getAttribute("data-motion")).toBe("live");
  });

  it("keeps short markdown plans expanded by default and lets users collapse and expand them", () => {
    const shortPlan = "## Short plan\n\n- Step 1\n- Step 2";
    expect(isLongPlanMarkdown(shortPlan)).toBe(false);

    render(<ReadOnlyPlanCard input={{ plan: shortPlan }} label="Proposed plan" />);

    const toggle = screen.getByTestId("readonly-plan-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("Collapse");
    expect(screen.getByTestId("readonly-plan-body").textContent).toContain("Short plan");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Expand");
    expect(screen.queryByTestId("readonly-plan-body")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("readonly-plan-body")).toBeTruthy();
  });

  it("starts long historical markdown plans collapsed while keeping Copy and Expand accessible", () => {
    const longPlan = Array.from({ length: 18 }, (_, i) => `- Step ${i + 1}: implement detail ${i + 1}`).join("\n");
    expect(isLongPlanMarkdown(longPlan)).toBe(true);

    render(<ReadOnlyPlanCard input={{ plan: longPlan }} label="Proposed plan" />);

    const toggle = screen.getByTestId("readonly-plan-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Expand");
    expect(screen.queryByTestId("readonly-plan-body")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(copyTextMock).toHaveBeenCalledWith(longPlan);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("readonly-plan-body").textContent).toContain("Step 18");
  });

  it("never snaps shut mid-read when a plan streams across the long threshold, and resets cleanly on planKey change", () => {
    const shortPlan = "## Streaming plan\n\n- Step 1\n- Step 2";
    const longPlan = Array.from({ length: 18 }, (_, i) => `- Step ${i + 1}: detailed work ${i + 1}`).join("\n");
    const anotherLongPlan = Array.from({ length: 16 }, (_, i) => `- Other step ${i + 1}: more details ${i + 1}`).join("\n");

    const { rerender } = render(
      <ReadOnlyPlanCard input={{ plan: shortPlan }} label="Proposed plan" planKey="call-1" />,
    );
    expect(screen.getByTestId("readonly-plan-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("readonly-plan-body")).toBeTruthy();

    // Growing across the 12-line / 600-char threshold must not collapse the plan mid-read.
    rerender(<ReadOnlyPlanCard input={{ plan: longPlan }} label="Proposed plan" planKey="call-1" />);
    expect(screen.getByTestId("readonly-plan-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("readonly-plan-body").textContent).toContain("Step 18");

    // Switching to a different plan identity resets collapse state to the new plan's default.
    rerender(<ReadOnlyPlanCard input={{ plan: anotherLongPlan }} label="Proposed plan" planKey="call-2" />);
    expect(screen.getByTestId("readonly-plan-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("readonly-plan-body")).toBeNull();

    // Manually expanding a long plan persists across updates for the same planKey.
    fireEvent.click(screen.getByTestId("readonly-plan-toggle"));
    expect(screen.getByTestId("readonly-plan-toggle").getAttribute("aria-expanded")).toBe("true");
    rerender(
      <ReadOnlyPlanCard
        input={{ plan: `${anotherLongPlan}\n- Step 17: appended` }}
        label="Proposed plan"
        planKey="call-2"
      />,
    );
    expect(screen.getByTestId("readonly-plan-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("readonly-plan-body").textContent).toContain("Step 17: appended");
  });

  it("wires live active state from ToolCallRow update_plan into ReadOnlyPlanCard RunningDotsIcon", () => {
    const liveCall: ToolCall = {
      seq: 10,
      callId: "plan-call-1",
      name: "update_plan",
      toolType: "other",
      input: {
        explanation: "Working through changes",
        plan: [
          { step: "Inspect", status: "completed" },
          { step: "Apply fix", status: "in_progress" },
        ],
      },
    };

    const { rerender } = render(<ToolCallRow call={liveCall} />);
    expect(screen.getByTestId("running-dots-icon").getAttribute("data-status-pinwheel")).toBe("working");
    expect(screen.getByTestId("running-dots-icon").getAttribute("data-motion")).toBe("live");

    // Paused suppresses dot animation.
    rerender(<ToolCallRow call={liveCall} paused />);
    expect(screen.getByTestId("running-dots-icon").getAttribute("data-status-pinwheel")).toBe("queued");
    expect(screen.getByTestId("running-dots-icon").getAttribute("data-motion")).toBe("still");

    // Completed call (with result) suppresses dot animation.
    rerender(<ToolCallRow call={{ ...liveCall, result: { text: "Updated plan", isError: false } }} />);
    expect(screen.getByTestId("running-dots-icon").getAttribute("data-status-pinwheel")).toBe("queued");
    expect(screen.getByTestId("running-dots-icon").getAttribute("data-motion")).toBe("still");
  });
});

describe("PlanCard header and actions", () => {
  it("renders crisp header with Proposed plan pill, Copy, and Approve action", () => {
    const onAnswer = vi.fn();
    const ask: PendingAsk = {
      requestId: "req-plan-1",
      toolUseId: "tu-1",
      seq: 1,
      kind: "permission",
      toolName: "ExitPlanMode",
      input: { plan: "# Migration plan\n\n- Update schema" },
      options: [
        { id: "allow", label: "Allow", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "deny" },
      ],
    };

    render(<PlanCard ask={ask} onAnswer={onAnswer} meta="Plan mode · repo" />);

    const card = screen.getByTestId("plan-card");
    expect(card.className).toContain("rounded-xl");
    expect(within(card).getByTestId("ask-header").textContent).toContain("Proposed plan");
    expect(within(card).getByTestId("ask-meta").textContent).toBe("Plan mode · repo");

    fireEvent.click(within(card).getByRole("button", { name: "Copy" }));
    expect(copyTextMock).toHaveBeenCalledWith("# Migration plan\n\n- Update schema");

    fireEvent.click(within(card).getByTestId("plan-approve"));
    expect(onAnswer).toHaveBeenCalledWith("allow");
  });
});

describe("PlanCard chips", () => {
  it("draws the plan status pill without an outline", () => {
    const ask: PendingAsk = { requestId: "p", toolUseId: "t", seq: 1, kind: "permission", toolName: "ExitPlanMode", input: { plan: "# Plan\n\n- Step" },
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }] };
    render(<PlanCard ask={ask} onAnswer={vi.fn()} />);
    const pills = [...document.querySelectorAll(".tx-status-pill")];
    expect(pills.length).toBeGreaterThan(0);
    for (const pill of pills) expect(pill.classList.contains("tx-pill-flat")).toBe(true);
    cleanup();
    render(<PlanCard ask={{ ...ask, input: { plan: "" } }} onAnswer={vi.fn()} />);
    for (const pill of document.querySelectorAll(".tx-status-pill")) expect(pill.classList.contains("tx-pill-flat")).toBe(true);
  });
});
