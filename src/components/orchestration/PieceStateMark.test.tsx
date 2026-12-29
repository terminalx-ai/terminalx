import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PieceStateIcon, PieceStateWord } from "./PieceStateMark";

afterEach(() => cleanup());

function pinwheelOf(container: HTMLElement): string | null {
  return container.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel") ?? null;
}

describe("a piece's state", () => {
  it("draws a busy piece with the shared status pinwheel, not a spinning loader", () => {
    for (const state of ["running", "verifying"] as const) {
      const { container, unmount } = render(<PieceStateIcon state={state} />);
      expect(pinwheelOf(container)).toBe("working");
      expect(container.querySelector(".animate-spin")).toBeNull();
      unmount();
    }
  });

  it("draws finished, failed and stopped pieces as still pinwheels", () => {
    const expected = { done: "done", failed: "failed", stopped: "stopped" } as const;
    for (const [state, glyph] of Object.entries(expected)) {
      const { container, unmount } = render(<PieceStateIcon state={state as keyof typeof expected} />);
      expect(pinwheelOf(container)).toBe(glyph);
      unmount();
    }
  });

  it("keeps a blocked piece the person must decide on as the alert that holds the run up (18.03)", () => {
    const { container } = render(<PieceStateIcon state="blocked" />);
    expect(pinwheelOf(container)).toBeNull();
    expect(container.firstElementChild?.className).toContain("text-destructive");
  });

  it("draws a blocked piece the run hands to the lead as waiting on another agent, not on the person", () => {
    const { container } = render(<PieceStateIcon state="blocked" toLead />);
    expect(pinwheelOf(container)).toBe("subagent");
    expect(container.innerHTML).not.toContain("destructive");
    expect(container.innerHTML).not.toContain("warning");
  });

  it("keeps the worker row's piece mark and name on the icon alone", () => {
    const { container } = render(<PieceStateIcon state="running" />);
    const mark = container.querySelector("[data-piece-mark]")!;
    expect(mark.getAttribute("data-piece-mark")).toBe("running");
    expect(mark.getAttribute("aria-label")).toBe("Working");
    expect(pinwheelOf(container)).toBe("working");
  });

  it("says the state in a word with its dot, which breathes only while something is at work", () => {
    render(<><PieceStateWord state="blocked" /><PieceStateWord state="running" /><PieceStateWord state="done" /></>);
    expect(screen.getByText("Stuck").parentElement?.className).toContain("text-destructive");
    expect(screen.getByText("Working").parentElement?.querySelector(".tx-breathe")).toBeTruthy();
    expect(screen.getByText("Done").parentElement?.querySelector(".tx-breathe")).toBeNull();
  });

  it("does not call a piece the run gives to the main agent stuck: nothing waits on the person", () => {
    render(<PieceStateWord state="blocked" toLead />);
    expect(screen.queryByText("Stuck")).toBeNull();
    expect(screen.getByText("Going to the main agent").parentElement?.className).not.toContain("destructive");
  });
});
