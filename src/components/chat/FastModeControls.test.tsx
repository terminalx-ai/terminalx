import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { isMac } from "@/lib/platform";
import { Composer } from "./Composer";
import { FastModeChip, FastModeMenuRow, FastModeNoticeBar, supportsFastMode } from "./FastModeControls";
import type { TabEntry } from "@/types/session";

afterEach(cleanup);

function claudeTab(overrides: Partial<TabEntry> = {}): TabEntry {
  return {
    id: "tab-1",
    harness: "claude",
    model: "opus",
    effort: "high",
    permissionMode: "default",
    status: "waiting",
    created: "2026-11-28T00:00:00Z",
    modified: "2026-11-28T00:00:00Z",
    ...overrides,
  };
}

describe("FastModeControls (PRO-216)", () => {
  it("supports Fast mode on Claude non-Haiku models only", () => {
    expect(supportsFastMode("claude", "opus")).toBe(true);
    expect(supportsFastMode("claude", "claude-sonnet-5-5")).toBe(true);
    expect(supportsFastMode("claude", "claude-haiku-5-5")).toBe(false);
    expect(supportsFastMode("codex", "gpt-5.6-sol")).toBe(false);
  });

  it("renders Fast toggle for Claude with mismatch display and unavailable state", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <DropdownMenu open>
        <DropdownMenuContent>
          <FastModeMenuRow
            harness="claude"
            modelId="opus"
            modelLabel="Opus 5.5"
            effective={false}
            requested={true}
            onToggle={onToggle}
          />
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(screen.getByText("Fast")).toBeTruthy();
    expect(screen.getByText("Uses credits 2× faster")).toBeTruthy();
    expect(screen.getByTestId("fast-mode-pending").textContent).toContain("effective: Off");

    rerender(
      <DropdownMenu open>
        <DropdownMenuContent>
          <FastModeMenuRow
            harness="claude"
            modelId="claude-haiku-5-5"
            modelLabel="Haiku 5.5"
            effective={false}
            requested={null}
            onToggle={onToggle}
          />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(screen.getByText("Not available for Haiku 5.5")).toBeTruthy();
  });

  it("renders Fast mode credit warning with Dismiss and Fast on chip", () => {
    const onDismiss = vi.fn();
    render(
      <>
        <FastModeChip effective={true} requested={null} />
        <FastModeNoticeBar
          notice="Fast mode is off: your extra usage is out of credits."
          effective={false}
          requested={null}
          onDismiss={onDismiss}
        />
      </>,
    );

    expect(screen.getByTestId("fast-mode-chip").textContent).toContain("Fast on");
    expect(screen.getByText("Fast mode is off: your extra usage is out of credits.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("wires Shift+Tab and Shift+Cmd+E in Composer for Claude tabs", () => {
    const onCycleMode = vi.fn();
    const onSetFastMode = vi.fn();
    render(
      <TooltipProvider>
        <Composer
          tab={claudeTab({ fastMode: false })}
          busy={false}
          draft=""
          onDraftChange={vi.fn()}
          onSend={vi.fn()}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
          onCycleMode={onCycleMode}
          onSetFastMode={onSetFastMode}
        />
      </TooltipProvider>,
    );

    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    expect(onCycleMode).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(textarea, { key: "e", code: "KeyE", ...(isMac ? { metaKey: true } : { ctrlKey: true }), shiftKey: true });
    expect(onSetFastMode).toHaveBeenCalledWith(true);
  });
});
