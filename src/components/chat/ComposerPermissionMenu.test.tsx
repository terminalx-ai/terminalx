import "@testing-library/dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BYPASS_MODE, PERMISSION_MODES } from "@/lib/models";
import { ComposerPermissionMenu } from "./ComposerPermissionMenu";

afterEach(cleanup);

describe("ComposerPermissionMenu Plan Mode pill", () => {
  it("applies calm info border and tint when Plan Mode is active", () => {
    render(
      <ComposerPermissionMenu
        picked="plan"
        label="Plan mode"
        planShortcut={["⇧", "Tab"]}
        onChoose={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId("permission-mode");
    expect(trigger.getAttribute("data-mode")).toBe("plan");
    expect(trigger.getAttribute("data-plan-active")).toBe("true");
    expect(trigger.getAttribute("data-bypass-active")).toBe("false");
    expect(trigger.className).toContain("border-info/35");
    expect(trigger.className).toContain("bg-info/10");
    expect(trigger.className).toContain("text-info");
    expect(screen.getByTestId("permission-mode-label").textContent).toBe("Plan");
  });

  it("keeps neutral border-transparent pill styling for Ask and Auto modes", () => {
    const { rerender } = render(
      <ComposerPermissionMenu picked="manual" label="Ask every time" onChoose={vi.fn()} />,
    );

    const askTrigger = screen.getByTestId("permission-mode");
    expect(askTrigger.getAttribute("data-plan-active")).toBe("false");
    expect(askTrigger.className).toContain("border-transparent");
    expect(askTrigger.className).not.toContain("bg-info/10");
    expect(screen.getByTestId("permission-mode-label").textContent).toBe("Ask every time");

    rerender(<ComposerPermissionMenu picked="auto" label="Auto" onChoose={vi.fn()} />);
    const autoTrigger = screen.getByTestId("permission-mode");
    expect(autoTrigger.getAttribute("data-plan-active")).toBe("false");
    expect(autoTrigger.className).toContain("border-transparent");
    expect(autoTrigger.className).not.toContain("bg-info/10");
    expect(screen.getByTestId("permission-mode-label").textContent).toBe("Auto");
  });

  it("shows a mode the agent refuses where it runs, says why, and does not take it", () => {
    const onChoose = vi.fn();
    render(<ComposerPermissionMenu picked="auto" label="Auto" withheld={(mode) => (mode === BYPASS_MODE ? "TerminalX runs as root here." : null)} onChoose={onChoose} />);
    fireEvent.click(screen.getByTestId("permission-mode"));
    const refused = screen.getByTestId(`permission-option-${BYPASS_MODE}`);
    expect(refused.getAttribute("aria-disabled")).toBe("true");
    expect(refused.textContent).toContain("TerminalX runs as root here.");
    fireEvent.click(refused);
    expect(onChoose).not.toHaveBeenCalled();
    expect(screen.getByTestId("permission-option-manual").getAttribute("aria-disabled")).toBeNull();
  });

  it("preserves permission-option-plan, planShortcut, and onChoose selection", () => {
    const onChoose = vi.fn();
    render(
      <ComposerPermissionMenu
        picked="manual"
        label="Ask every time"
        heading="Local Permissions"
        planShortcut={["⇧", "Tab"]}
        onChoose={onChoose}
      />,
    );

    fireEvent.click(screen.getByTestId("permission-mode"));
    const planOption = screen.getByTestId("permission-option-plan");
    expect(planOption.textContent).toContain("Plan");
    expect(planOption.textContent).toContain("⇧");
    expect(planOption.textContent).toContain("Tab");

    fireEvent.click(planOption);
    expect(onChoose).toHaveBeenCalledWith("plan");
  });

  it("names each mode once: the pill and the menu use the shared label and hint", () => {
    render(<ComposerPermissionMenu picked={BYPASS_MODE} label="Bypass permissions" onChoose={vi.fn()} />);
    expect(screen.getByTestId("permission-mode-label").textContent).toBe("Bypass permissions");
    fireEvent.click(screen.getByTestId("permission-mode"));
    for (const mode of PERMISSION_MODES) {
      expect(screen.getByTestId(`permission-option-${mode.id}`).textContent).toBe(`${mode.label}${mode.hint}`);
    }
  });
});
