import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunStrip } from "./RunStrip";

afterEach(() => cleanup());

describe("RunStrip", () => {
  it("marks a plan waiting for approval with the needs-you pinwheel, not a pulsing dot", () => {
    const { container } = render(<RunStrip runShown waiting onChange={vi.fn()} />);
    const mark = screen.getByRole("status", { name: "A plan waits for your approval" });
    expect(mark.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("needs-you");
    expect(container.querySelector(".animate-pulse-soft")).toBeNull();
  });

  it("marks a run paused at its budget with the needs-you pinwheel", () => {
    render(<RunStrip runShown waiting={false} paused onChange={vi.fn()} />);
    const mark = screen.getByRole("status", { name: "The run reached its budget and waits for you" });
    expect(mark.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("needs-you");
  });
});
