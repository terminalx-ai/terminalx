// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "./tooltip";
import { HEADER_ICON_BUTTON, PanelToggleButton } from "./PanelToggleButton";

afterEach(cleanup);

function renderToggle(props: Partial<React.ComponentProps<typeof PanelToggleButton>> = {}) {
  const onToggle = vi.fn();
  const view = render(
    <TooltipProvider>
      <PanelToggleButton side="right" open={false} onToggle={onToggle} label="panel" {...props} />
    </TooltipProvider>,
  );
  return { onToggle, ...view };
}

const icon = (button: HTMLElement) => button.querySelector("svg")?.getAttribute("data-icon");

describe("PanelToggleButton", () => {
  it("closed: the panel icon and Show …, its label alone saying the state (no aria-pressed)", () => {
    renderToggle();
    const button = screen.getByRole("button", { name: "Show panel" });
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    expect(button.getAttribute("data-state")).toBe("closed");
    expect(icon(button)).toBe("panel-right");
  });

  it("open: the same icon with its side filled, and Hide …, never read as \"Hide panel, pressed\"", () => {
    renderToggle({ open: true });
    const button = screen.getByRole("button", { name: "Hide panel" });
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    expect(button.getAttribute("data-state")).toBe("open");
    expect(icon(button)).toBe("panel-right-filled");
  });

  it("a left panel uses the left icons", () => {
    const { rerender } = renderToggle({ side: "left", label: "sidebar" });
    expect(icon(screen.getByRole("button", { name: "Show sidebar" }))).toBe("panel-left");
    rerender(
      <TooltipProvider>
        <PanelToggleButton side="left" open onToggle={() => {}} label="sidebar" />
      </TooltipProvider>,
    );
    expect(icon(screen.getByRole("button", { name: "Hide sidebar" }))).toBe("panel-left-filled");
  });

  it("a panel at the bottom uses the bottom icons", () => {
    renderToggle({ side: "bottom", label: "terminal drawer" });
    expect(icon(screen.getByRole("button", { name: "Show terminal drawer" }))).toBe("panel-bottom");
    cleanup();
    renderToggle({ side: "bottom", open: true, label: "terminal drawer" });
    expect(icon(screen.getByRole("button", { name: "Hide terminal drawer" }))).toBe("panel-bottom-filled");
  });

  it("keeps the same button across states, so focus stays put", () => {
    const { rerender } = renderToggle();
    const before = screen.getByRole("button");
    rerender(
      <TooltipProvider>
        <PanelToggleButton side="right" open onToggle={() => {}} label="panel" />
      </TooltipProvider>,
    );
    expect(screen.getByRole("button")).toBe(before);
  });

  it("calls onToggle on click", () => {
    const { onToggle } = renderToggle();
    fireEvent.click(screen.getByRole("button"));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("is the header's 28px button with an inset ring; compact is 24px", () => {
    renderToggle({ "data-testid": "t" } as never);
    const button = screen.getByTestId("t");
    for (const cls of HEADER_ICON_BUTTON.split(" ")) expect(button.className).toContain(cls);
    cleanup();
    renderToggle({ compact: true, "data-testid": "c" } as never);
    const compact = screen.getByTestId("c");
    expect(compact.className).toContain("size-6");
    expect(compact.className).not.toContain("size-7");
    expect(compact.className).toContain("focus-visible:ring-inset");
  });

  it("draws a badge after the icon, inside the button", () => {
    renderToggle({ badge: <span data-testid="badge">3</span> });
    const button = screen.getByRole("button", { name: "Show panel" });
    expect(button.contains(screen.getByTestId("badge"))).toBe(true);
    expect(button.className).toContain("size-auto");
    expect(button.className).not.toMatch(/(^|\s)size-7(\s|$)/);
  });
});
