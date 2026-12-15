import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PieceStateIcon, PieceStateMark } from "./PieceStateMark";

afterEach(() => cleanup());

function pinwheelOf(container: HTMLElement): string | null {
  return container.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel") ?? null;
}

describe("PieceStateMark", () => {
  it("draws a busy piece with the shared status pinwheel, not a spinning loader", () => {
    for (const state of ["running", "verifying"] as const) {
      const { container, unmount } = render(<PieceStateMark state={state} />);
      expect(pinwheelOf(container)).toBe("working");
      expect(container.querySelector(".animate-spin")).toBeNull();
      unmount();
    }
  });

  it("draws finished, failed and stopped pieces as still pinwheels", () => {
    const expected = { done: "done", failed: "failed", stopped: "stopped" } as const;
    for (const [state, glyph] of Object.entries(expected)) {
      const { container, unmount } = render(<PieceStateMark state={state as keyof typeof expected} />);
      expect(pinwheelOf(container)).toBe(glyph);
      unmount();
    }
  });

  it("keeps a blocked piece the person must decide on as the alert that holds the run up (18.03)", () => {
    const { container } = render(<PieceStateMark state="blocked" />);
    expect(pinwheelOf(container)).toBeNull();
    expect(container.firstElementChild?.className).toContain("text-destructive");
  });

  it("draws a blocked piece the run hands to the lead as waiting on another agent, not on the person", () => {
    const { container } = render(<PieceStateMark state="blocked" toLead />);
    expect(pinwheelOf(container)).toBe("subagent");
    expect(container.innerHTML).not.toContain("destructive");
    expect(container.innerHTML).not.toContain("warning");
  });

  it("keeps the worker row's piece mark and name on the icon alone", () => {
    const { container } = render(<PieceStateIcon state="running" />);
    const mark = container.querySelector("[data-piece-mark]")!;
    expect(mark.getAttribute("data-piece-mark")).toBe("running");
    expect(mark.getAttribute("aria-label")).toBe("Running");
    expect(pinwheelOf(container)).toBe("working");
  });
});
