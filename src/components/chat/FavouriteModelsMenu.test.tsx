import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/menu";
import { setPrefs } from "@/lib/prefs";
import {
  addFavouriteSlot,
  clearFavouriteSlot,
  emptyFavouriteSlots,
  getFavouriteSlots,
  makeDefaultFavouriteSlot,
  reorderFavouriteSlots,
  setFavouriteSlot,
} from "@/lib/favouriteModels";
import { FavouriteModelsMenu } from "./FavouriteModelsMenu";

beforeEach(() => {
  localStorage.clear();
  setPrefs({ favouriteModelSlots: emptyFavouriteSlots() });
});

afterEach(cleanup);

describe("FavouriteModelsMenu & favouriteModels store (PRO-219)", () => {
  it("persists 5 slots, reorders by drag, and promotes Slot 1 as default", () => {
    setFavouriteSlot(0, { agent: "claude", model: "opus", effort: "high", fast: true });
    setFavouriteSlot(1, { agent: "codex", model: "gpt-5.6-sol", effort: "xhigh", fast: false });

    const addedIdx = addFavouriteSlot({ agent: "claude", model: "sonnet", effort: "medium", fast: false });
    expect(addedIdx).toBe(2);
    expect(getFavouriteSlots()[2]).toEqual({ agent: "claude", model: "sonnet", effort: "medium", fast: false });

    reorderFavouriteSlots(1, 0);
    expect(getFavouriteSlots()[0]).toEqual({ agent: "codex", model: "gpt-5.6-sol", effort: "xhigh", fast: false });
    expect(getFavouriteSlots()[1]).toEqual({ agent: "claude", model: "opus", effort: "high", fast: true });

    makeDefaultFavouriteSlot(2);
    expect(getFavouriteSlots()[0]).toEqual({ agent: "claude", model: "sonnet", effort: "medium", fast: false });

    clearFavouriteSlot(1);
    expect(getFavouriteSlots()[1]).toBeNull();
  });

  it("renders Favourites at top of model picker, notes non-matching agent, and reorders on drop", () => {
    setFavouriteSlot(0, { agent: "claude", model: "opus", effort: "high", fast: true });
    setFavouriteSlot(1, { agent: "codex", model: "gpt-5.6-sol", effort: "high", fast: false });
    const onApplySlot = vi.fn();

    render(
      <DropdownMenu open>
        <DropdownMenuContent>
          <FavouriteModelsMenu
            currentHarness="claude"
            currentModel="sonnet"
            currentEffort="medium"
            currentFast={false}
            onApplySlot={onApplySlot}
          />
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(screen.getByText("Favourites")).toBeTruthy();
    expect(screen.getByTestId("favourite-menu-slot-0")).toBeTruthy();
    expect(screen.getByTestId("favourite-menu-slot-1")).toBeTruthy();
    expect(screen.getByTestId("favourite-menu-new-tab-1").textContent).toBe("Opens in new tab");
    expect(screen.queryByTestId("favourite-menu-new-tab-0")).toBeNull();
    expect(screen.getByTestId("favourite-menu-add")).toBeTruthy();
    expect(screen.getByTestId("favourite-menu-edit")).toBeTruthy();

    // Drag slot 1 onto slot 0
    const dt = {
      effectAllowed: "move",
      data: {} as Record<string, string>,
      setData(k: string, v: string) {
        this.data[k] = v;
      },
      getData(k: string) {
        return this.data[k] ?? "";
      },
    };
    fireEvent.dragStart(screen.getByTestId("favourite-menu-slot-1"), { dataTransfer: dt });
    fireEvent.dragOver(screen.getByTestId("favourite-menu-slot-0"), { dataTransfer: dt });
    fireEvent.drop(screen.getByTestId("favourite-menu-slot-0"), { dataTransfer: dt });
    expect(getFavouriteSlots()[0]?.agent).toBe("codex");
    expect(getFavouriteSlots()[1]?.agent).toBe("claude");
  });
});
