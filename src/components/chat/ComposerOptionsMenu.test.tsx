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

    fireEvent.click(await screen.findByTestId("composer-plus-more"));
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

describe("ComposerOptionsMenu composer tools", () => {
  const open = async () => {
    mouseClick(screen.getByTestId("composer-options-menu"));
    return screen.findByTestId("composer-plus-popover");
  };

  it("shows Spell check while typing and AI Editor grouped under Writing", async () => {
    const onToggleAutocorrect = vi.fn();
    const onOpenAiEditor = vi.fn();
    const { rerender } = render(
      <TooltipProvider>
        <ComposerOptionsMenu autocorrect={false} onToggleAutocorrect={onToggleAutocorrect} onOpenAiEditor={onOpenAiEditor} />
      </TooltipProvider>,
    );
    await open();
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    expect(screen.getByRole("group", { name: "Writing" })).toBeTruthy();
    expect(screen.getByTestId("composer-overflow-ai-editor").textContent).toContain("AI editor");
    const row = screen.getByTestId("composer-option-autocorrect");
    // The popover is no menu, so its toggles are buttons that are pressed or not.
    expect(row.getAttribute("role")).toBeNull();
    expect(row.getAttribute("aria-pressed")).toBe("false");
    expect(row.textContent).toContain("Spell check while typing");
    fireEvent.click(row);
    expect(onToggleAutocorrect).toHaveBeenCalledOnce();
    // A checkbox row keeps the menu open, so the new state shows in place.
    rerender(
      <TooltipProvider>
        <ComposerOptionsMenu autocorrect onToggleAutocorrect={onToggleAutocorrect} onOpenAiEditor={onOpenAiEditor} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("composer-option-autocorrect").getAttribute("aria-pressed")).toBe("true");
  });

  it("offers Search history with its shortcut", async () => {
    const onSearchHistory = vi.fn();
    render(<TooltipProvider><ComposerOptionsMenu onSearchHistory={onSearchHistory} historySearchShortcut="⇧⌘G" /></TooltipProvider>);
    await open();
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    const row = screen.getByTestId("composer-option-search-history");
    expect(row.textContent).toContain("Search history");
    expect(row.textContent).toContain("⇧⌘G");
    fireEvent.click(row);
    expect(onSearchHistory).toHaveBeenCalledOnce();
  });

  it("always offers snippets: the picker when some exist, Create snippet… when none", async () => {
    const onOpenSnippets = vi.fn();
    const onCreateSnippet = vi.fn();
    const { unmount } = render(<TooltipProvider><ComposerOptionsMenu hasSnippets onOpenSnippets={onOpenSnippets} onCreateSnippet={onCreateSnippet} snippetsShortcut="⌘;" /></TooltipProvider>);
    await open();
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    const pick = screen.getByTestId("composer-option-add-snippet");
    expect(pick.textContent).toContain("Snippets");
    expect(pick.textContent).toContain("⌘;");
    expect(screen.queryByTestId("composer-option-create-snippet")).toBeNull();
    fireEvent.click(pick);
    expect(onOpenSnippets).toHaveBeenCalledOnce();
    unmount();

    render(<TooltipProvider><ComposerOptionsMenu hasSnippets={false} onOpenSnippets={onOpenSnippets} onCreateSnippet={onCreateSnippet} /></TooltipProvider>);
    await open();
    expect(screen.queryByTestId("composer-option-add-snippet")).toBeNull();
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    const create = screen.getByTestId("composer-option-create-snippet");
    expect(create.textContent).toContain("Create snippet…");
    fireEvent.click(create);
    expect(onCreateSnippet).toHaveBeenCalledOnce();
  });
});
