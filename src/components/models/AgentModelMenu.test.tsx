import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/menu";
import { setPrefs } from "@/lib/prefs";
import { addFavourite, getFavourites, type ModelSwitchRequest } from "@/lib/favourites";
import type { ModelInfo } from "@/lib/api";
import type { UnifiedModelChoice } from "@/lib/modelLoadouts";
import { AgentModelMenu } from "./AgentModelMenu";

const CLAUDE_MODELS: ModelInfo[] = [
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    harness: "claude",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
    acceptsImages: true,
    isDefault: true,
    upgrade: null,
    description: null,
  },
  {
    id: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    harness: "claude",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    acceptsImages: true,
    isDefault: false,
    upgrade: null,
    description: null,
  },
];

const ALL_CHOICES: UnifiedModelChoice[] = [
  { provider: "claude", model: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { provider: "codex", model: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { provider: "antigravity", model: "gemini-4-neon", label: "Gemini 4 Neon", efforts: [], defaultEffort: null },
];

const AGENTS = [
  { id: "claude", name: "Claude Code", state: "ready" as const },
  { id: "codex", name: "Codex", state: "ready" as const },
  { id: "antigravity", name: "Antigravity", state: "ready" as const },
];

function renderMenu(props: Partial<React.ComponentProps<typeof AgentModelMenu>> = {}) {
  const onPickAgent = vi.fn();
  const onPickModel = vi.fn();
  const onPickEffort = vi.fn();
  const onToggleFast = vi.fn();
  const onSwitch = vi.fn<(req: ModelSwitchRequest) => void>();
  const onEditFavourites = vi.fn();
  const onClose = vi.fn();

  render(
    <DropdownMenu open>
      <DropdownMenuTrigger asChild>
        <button type="button">Open</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <AgentModelMenu
          context="running"
          current={{ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false }}
          agents={AGENTS}
          models={CLAUDE_MODELS}
          allChoices={ALL_CHOICES}
          efforts={["low", "medium", "high"]}
          fastSupported
          onPickAgent={onPickAgent}
          onPickModel={onPickModel}
          onPickEffort={onPickEffort}
          onToggleFast={onToggleFast}
          onSwitch={onSwitch}
          onEditFavourites={onEditFavourites}
          onClose={onClose}
          {...props}
        />
      </DropdownMenuContent>
    </DropdownMenu>,
  );

  return { onPickAgent, onPickModel, onPickEffort, onToggleFast, onSwitch, onEditFavourites, onClose };
}

beforeEach(() => {
  localStorage.clear();
  setPrefs({ favourites: [], favouritesMigrated: true });
});

afterEach(cleanup);

describe("AgentModelMenu (P8 + P7 + P6)", () => {
  it("renders sections in the same order with one Favourites section and empty hint", () => {
    renderMenu();
    const menu = screen.getByRole("menu");
    const sections = [...menu.querySelectorAll("[data-picker-section]")].map((el) => el.getAttribute("data-picker-section"));
    expect(sections).toEqual(["search", "favourites", "agent", "model", "effort", "fast"]);
    expect(screen.getByText("Star a model to pin it here")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add current model to favourites" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit favourites" })).toBeTruthy();
    expect(menu.textContent).not.toMatch(/Favorites|Quick Slots|All providers/);
  });

  it("pins current model via +, renders brand marks and new-tab indicator for other agents in running context", () => {
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
    addFavourite({ provider: "antigravity", model: "gemini-4-neon", effort: null, fast: false, label: "Gemini 4 Neon" });
    const { onSwitch } = renderMenu({ context: "running" });

    const favSection = screen.getByTestId("model-picker-favourites");
    const rows = favSection.querySelectorAll("[data-favourite-row]");
    expect(rows).toHaveLength(2);
    expect(favSection.querySelectorAll('[data-opens-new-tab="true"]')).toHaveLength(1);
    expect(favSection.querySelectorAll('[data-agent-icon="brand"]').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(within(favSection).getByText("Gemini 4 Neon"));
    expect(onSwitch).toHaveBeenCalledWith({
      provider: "antigravity",
      model: "gemini-4-neon",
      effort: null,
      fast: false,
      source: "favourite",
    });
  });

  it("does not show new-tab indicator in new-session context and supports starring via search across all providers", () => {
    addFavourite({ provider: "antigravity", model: "gemini-4-neon", effort: null, fast: false, label: "Gemini 4 Neon" });
    const { onSwitch } = renderMenu({ context: "new", onToggleFast: undefined });

    const favSection = screen.getByTestId("model-picker-favourites");
    expect(favSection.querySelectorAll('[data-opens-new-tab="true"]')).toHaveLength(0);

    const search = screen.getByTestId("model-picker-search");
    fireEvent.change(search, { target: { value: "gpt-6.1" } });

    const starBtn = screen.getByTestId("favorite-toggle-codex-gpt-6.1-sol");
    fireEvent.click(starBtn);
    expect(getFavourites().some((f) => f.provider === "codex" && f.model === "gpt-6.1-sol")).toBe(true);

    fireEvent.click(screen.getByTestId("unified-model-codex-gpt-6.1-sol"));
    expect(onSwitch).toHaveBeenCalledWith({
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      fast: false,
      source: "search",
    });
  });

  it("reorders favourites via drag-and-drop and adds current model via + button", () => {
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: true });
    addFavourite({ provider: "codex", model: "gpt-6.1-sol", effort: "medium", fast: false });
    renderMenu({ context: "running", current: { provider: "claude", model: "claude-sonnet-5-5", effort: "medium", fast: false } });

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
    expect(getFavourites()[0]?.provider).toBe("codex");
    expect(getFavourites()[1]?.provider).toBe("claude");

    fireEvent.click(screen.getByTestId("favourite-menu-add"));
    expect(getFavourites().some((f) => f.provider === "claude" && f.model === "claude-sonnet-5-5")).toBe(true);
  });
});
