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
    expect(screen.getByRole("dialog").textContent).toContain("This chat's context can't be carried to Codex here.");
    expect(screen.getByRole("dialog").textContent).not.toContain("Continue here with handoff context");
  });

  it("says a switch did not start, why, and that this chat is unchanged, with a retry first", () => {
    render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Codex"
        toModel="GPT-5.4"
        error="The chat's history could not be read."
        onContinue={vi.fn()}
        onNewTab={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Couldn't switch to Codex · GPT-5.4");
    expect(dialog.textContent).not.toContain("Switch to Codex · GPT-5.4?");
    expect(dialog.textContent).toContain("This chat is still on Claude Code.");
    expect(screen.getByRole("alert").textContent).toBe("The chat's history could not be read.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Continue this chat in Codex · GPT-5.4" }));
  });

  it("renders exact reasons for old-runtime and need-admin when handoff is unavailable (A13)", () => {
    const { rerender } = render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Antigravity"
        canContinue={false}
        handoffOffReason="old-runtime"
        onContinue={vi.fn()}
        onNewTab={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("dialog").textContent).toContain("too old");
    expect(screen.getByRole("dialog").textContent).not.toContain("This chat's context can't be carried to Antigravity here.");

    rerender(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Antigravity"
        canContinue={false}
        handoffOffReason="need-admin"
        onContinue={vi.fn()}
        onNewTab={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("dialog").textContent).toContain("admin");
    expect(screen.getByRole("dialog").textContent).not.toContain("This chat's context can't be carried to Antigravity here.");
  });

  it("shows waking progress on button and keeps dialog open with Retry when waking fails (A14)", () => {
    const onNewTab = vi.fn();
    const { rerender } = render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Antigravity"
        canContinue={false}
        waking
        busy
        busyAction="new-tab"
        onContinue={vi.fn()}
        onNewTab={onNewTab}
        onCancel={vi.fn()}
      />,
    );
    const newTabBtn = screen.getByTestId("cross-agent-new-tab");
    expect(newTabBtn.textContent).toContain("Waking the workspace…");
    expect((newTabBtn as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <CrossAgentSwitchDialog
        open
        fromAgent="Claude Code"
        toAgent="Antigravity"
        canContinue={false}
        waking={false}
        busy={false}
        error="Workspace failed to wake."
        onContinue={vi.fn()}
        onNewTab={onNewTab}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Workspace failed to wake.");
    const retryBtn = screen.getByTestId("cross-agent-new-tab");
    expect(retryBtn.textContent).toMatch(/Retry/i);
    fireEvent.click(retryBtn);
    expect(onNewTab).toHaveBeenCalledTimes(1);
  });

  it("makes Back to your <Agent> chat the primary button when that tab already exists (A11)", () => {
    const onBack = vi.fn();
    render(
      <CrossAgentSwitchDialog
        open
        fromAgent="Antigravity"
        toAgent="Claude Code"
        fromProvider="antigravity"
        toProvider="claude"
        onBackToExistingTab={onBack}
        onContinue={vi.fn()}
        onNewTab={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const backBtn = screen.getByTestId("cross-agent-back-to-existing");
    expect(backBtn.textContent).toContain("Back to your Claude Code chat");
    expect(document.activeElement).toBe(backBtn);
    fireEvent.click(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
