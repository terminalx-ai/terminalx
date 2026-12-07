import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { mouseClick } from "@/test/press";
import { ComposerOptionsMenu } from "./ComposerOptionsMenu";

afterEach(cleanup);

describe("ComposerOptionsMenu tooltip & focus hygiene", () => {
  it("does not bounce focus to the + trigger or leave its tooltip stuck open after choosing an item", async () => {
    const onToggleVoiceMode = vi.fn();
    render(
      <TooltipProvider delayDuration={0}>
        <ComposerOptionsMenu onToggleVoiceMode={onToggleVoiceMode} />
      </TooltipProvider>,
    );

    const trigger = screen.getByTestId("composer-options-menu");
    mouseClick(trigger);

    const voiceItem = await screen.findByTestId("composer-option-voice-mode");
    fireEvent.click(voiceItem);
    expect(onToggleVoiceMode).toHaveBeenCalledOnce();

    // Wait for Radix Popover close-focus settlement.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.queryByTestId("composer-plus-popover")).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("does not leave the trigger tooltip stuck open when dismissed with Escape", async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <ComposerOptionsMenu onToggleVoiceMode={vi.fn()} />
      </TooltipProvider>,
    );

    const trigger = screen.getByTestId("composer-options-menu");
    mouseClick(trigger);
    const popover = await screen.findByTestId("composer-plus-popover");

    fireEvent.keyDown(popover, { key: "Escape" });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.queryByTestId("composer-plus-popover")).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
