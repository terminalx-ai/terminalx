import "@testing-library/dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import { resetModelLoadoutsForTest, setModelLoadoutSlot, type UnifiedModelChoice } from "@/lib/modelLoadouts";
import { ModelLoadoutsPicker } from "./ModelLoadoutsPicker";

const catalog: UnifiedModelChoice[] = [
  { provider: "claude", model: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { provider: "codex", model: "gpt-5.4", label: "GPT-5.4", efforts: ["medium", "high"], defaultEffort: "medium" },
  { provider: "gemini", model: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: [], defaultEffort: null },
];

beforeEach(() => {
  resetModelLoadoutsForTest(true);
});

afterEach(() => {
  cleanup();
  resetModelLoadoutsForTest(true);
});

describe("ModelLoadoutsPicker (PRO-611)", () => {
  it("assigns, highlights, applies, and clears 5 keyboard loadout slots", () => {
    const onApplySlot = vi.fn();
    render(
      <ModelLoadoutsPicker
        currentProvider="claude"
        currentModel="claude-opus-5-5"
        currentEffort="high"
        currentLabel="Opus 5.5"
        models={catalog}
        onApplySlot={onApplySlot}
      />,
    );

    // Save current model into Slot 1.
    fireEvent.click(screen.getByTestId("loadout-slot-assign-1"));
    expect(screen.getByTestId("loadout-slot-1").getAttribute("data-active")).toBe("true");

    // Click Slot 1 to apply.
    fireEvent.click(screen.getByTestId("loadout-slot-apply-1"));
    expect(onApplySlot).toHaveBeenCalledWith(
      { provider: "claude", model: "claude-opus-5-5", effort: "high", label: "Opus 5.5" },
      1,
    );

    // Pressing bare "1" when focused on picker applies Slot 1.
    onApplySlot.mockClear();
    fireEvent.keyDown(screen.getByTestId("model-loadouts-picker"), { key: "1", code: "Digit1" });
    expect(onApplySlot).toHaveBeenCalledWith(
      { provider: "claude", model: "claude-opus-5-5", effort: "high", label: "Opus 5.5" },
      1,
    );

    // Clear Slot 1 returns it to empty state.
    fireEvent.click(screen.getByTestId("loadout-slot-clear-1"));
    expect(screen.getByTestId("loadout-slot-assign-1")).toBeTruthy();
  });

  it("supports provider-agnostic search, starring favorites, and selecting cross-provider models", () => {
    setModelLoadoutSlot(2, { provider: "codex", model: "gpt-5.4", effort: "medium", label: "GPT-5.4" });
    const onApplySlot = vi.fn();
    const onSelectModel = vi.fn();

    render(
      <ModelLoadoutsPicker
        currentProvider="claude"
        currentModel="claude-opus-5-5"
        currentLabel="Opus 5.5"
        models={catalog}
        onApplySlot={onApplySlot}
        onSelectModel={onSelectModel}
      />,
    );

    // Star Gemini 2.5 Pro as a provider-agnostic favorite.
    const starBtn = screen.getByTestId("favorite-toggle-gemini-gemini-2.5-pro");
    expect(starBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(starBtn);
    expect(screen.getByTestId("favorite-toggle-gemini-gemini-2.5-pro").getAttribute("aria-pressed")).toBe("true");

    // Search narrows down to Gemini.
    fireEvent.change(screen.getByTestId("loadout-picker-search"), { target: { value: "gemini" } });
    expect(screen.getByTestId("unified-model-gemini-gemini-2.5-pro")).toBeTruthy();
    expect(screen.queryByTestId("unified-model-codex-gpt-5.4")).toBeNull();

    // Selecting Gemini calls onSelectModel with provider info.
    fireEvent.click(screen.getByText("Gemini 2.5 Pro"));
    expect(onSelectModel).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "gemini", model: "gemini-2.5-pro" }),
    );
  });
});
