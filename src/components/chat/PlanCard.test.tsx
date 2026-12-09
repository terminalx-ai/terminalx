import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingAsk } from "@/lib/transcript";

const copyTextMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));

import { PlanCard, ReadOnlyPlanCard, isLongPlanMarkdown } from "./PlanCard";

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
    expect(dots.querySelector(".running-dot-1")).toBeNull();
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
    expect(within(screen.getByTestId("readonly-plan-card")).getByTestId("running-dots-icon").querySelector(".running-dot-1")).toBeTruthy();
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
