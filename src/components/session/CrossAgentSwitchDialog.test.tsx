import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CrossAgentSwitchDialog } from "./CrossAgentSwitchDialog";

afterEach(cleanup);

describe("CrossAgentSwitchDialog (P6)", () => {
  it("renders brand logos, title, explanation, and choices with initial focus on Continue", () => {
    const onContinue = vi.fn();
    const onNewTab = vi.fn();
    const onCancel = vi.fn();

    render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Antigravity"
        fromProvider="claude"
        toProvider="antigravity"
        toModel="Gemini 4 Neon"
        onContinue={onContinue}
        onNewTab={onNewTab}
        onCancel={onCancel}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Switch to Antigravity · Gemini 4 Neon?");
    expect(dialog.textContent).toContain("This chat runs Claude Code.");

    const logos = screen.getByTestId("cross-agent-logos");
    const claudeIcon = logos.querySelector('svg[data-agent-id="claude"]');
    const antigravityIcon = logos.querySelector('svg[data-agent-id="antigravity"]');
    expect(claudeIcon?.getAttribute("fill")).toBe("#D97757");
    expect(antigravityIcon?.getAttribute("fill")).toBe("#4285F4");

    const continueBtn = screen.getByRole("button", { name: "Continue this chat in Antigravity · Gemini 4 Neon" });
    const newTabBtn = screen.getByRole("button", { name: "New empty Antigravity chat" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });

    expect(document.activeElement).toBe(continueBtn);

    fireEvent.click(continueBtn);
    expect(onContinue).toHaveBeenCalledTimes(1);

    fireEvent.click(newTabBtn);
    expect(onNewTab).toHaveBeenCalledTimes(1);

    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("handles missing model name and canContinue=false gracefully", () => {
    render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Codex"
        toModel=""
        canContinue={false}
        onContinue={vi.fn()}
        onNewTab={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("cross-agent-continue")).toBeNull();
    const newChatBtn = screen.getByRole("button", { name: "New empty Codex chat" });
    expect(document.activeElement).toBe(newChatBtn);
  });
});
