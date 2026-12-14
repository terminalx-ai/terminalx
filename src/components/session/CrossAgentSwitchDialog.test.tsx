import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CrossAgentSwitchDialog } from "./CrossAgentSwitchDialog";

afterEach(cleanup);

describe("CrossAgentSwitchDialog (P6)", () => {
  it("renders title, explanation, and choices with initial focus on Continue", () => {
    const onContinue = vi.fn();
    const onNewTab = vi.fn();
    const onCancel = vi.fn();

    render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Antigravity"
        toModel="Gemini 4 Neon"
        onContinue={onContinue}
        onNewTab={onNewTab}
        onCancel={onCancel}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Switch to Antigravity · Gemini 4 Neon?");
    expect(dialog.textContent).toContain("This tab runs Claude Code.");

    const continueBtn = screen.getByRole("button", { name: "Continue this chat in Antigravity · Gemini 4 Neon" });
    const newTabBtn = screen.getByRole("button", { name: "New empty Antigravity tab" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });

    expect(document.activeElement).toBe(continueBtn);

    fireEvent.click(continueBtn);
    expect(onContinue).toHaveBeenCalledTimes(1);

    fireEvent.click(newTabBtn);
    expect(onNewTab).toHaveBeenCalledTimes(1);

    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("handles missing model name gracefully", () => {
    render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Codex"
        toModel=""
        onContinue={vi.fn()}
        onNewTab={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Continue this chat in Codex" })).toBeTruthy();
  });
});
