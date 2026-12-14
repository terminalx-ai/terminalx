import { beforeEach, describe, expect, it } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import {
  addFavourite,
  defaultFavourite,
  FAVOURITES_MAX,
  findFavourite,
  getFavourites,
  isFavourite,
  makeDefaultFavourite,
  migrateFavourites,
  moveFavourite,
  removeFavourite,
  replaceLeadingFavourites,
  restoreFavourites,
  shareableFavourites,
  toggleFavourite,
  updateFavourite,
} from "./favourites";

const initial = getPrefs();

beforeEach(() => {
  localStorage.clear();
  setPrefs({
    ...initial,
    favourites: [],
    favouritesMigrated: true,
    lastAgent: "claude",
    lastAgentChosen: false,
    lastModel: {},
    lastEffort: {},
  });
});

describe("unified favourites store (P7)", () => {
  it("adds, toggles, updates, and removes favourites without altering the new-chat default", () => {
    expect(addFavourite({ provider: "Claude", model: "claude-sonnet-4-6", effort: "high", fast: true })).toBe(0);
    expect(isFavourite("claude", "claude-sonnet-4-6")).toBe(true);
    expect(getPrefs().lastAgentChosen).toBe(false);

    // Adding an existing provider+model updates effort/fast in place rather than duplicating
    expect(addFavourite({ provider: "claude", model: "claude-sonnet-4-6", effort: "medium", fast: false })).toBe(0);
    expect(getFavourites()).toHaveLength(1);
    expect(getFavourites()[0]).toMatchObject({ provider: "claude", model: "claude-sonnet-4-6", effort: "medium", fast: false });

    // Non-claude fast is normalized to false
    expect(addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high", fast: true })).toBe(1);
    expect(getFavourites()[1]?.fast).toBe(false);

    // Toggle removes existing and re-adds when absent
    expect(toggleFavourite({ provider: "codex", model: "gpt-5.4" })).toBe(false);
    expect(findFavourite("codex", "gpt-5.4")).toBe(-1);
    expect(toggleFavourite({ provider: "antigravity", model: "gemini-4-neon" })).toBe(true);
    expect(getFavourites()).toHaveLength(2);

    updateFavourite(1, { effort: "low" });
    expect(getFavourites()[1]?.effort).toBe("low");
    removeFavourite(1);
    expect(getFavourites()).toHaveLength(1);
  });

  it("updates the launch settings when the pinned model is starred again with a different effort", () => {
    const model = { provider: "codex", model: "gpt-6-astra" };
    addFavourite({ ...model, effort: "low" });
    makeDefaultFavourite(0);
    addFavourite({ ...model, effort: "high" });
    expect(getPrefs().favouriteModelSlots[0]?.effort).toBe("high");
    expect(getPrefs().favouriteSlots[0]?.effort).toBe("high");
  });

  it("only promotes the next favourite when removing a pinned default", () => {
    addFavourite({ provider: "claude", model: "opus" });
    addFavourite({ provider: "codex", model: "gpt-6-astra" });
    addFavourite({ provider: "opencode", model: "local/custom" });
    removeFavourite(0);
    expect(getPrefs().lastAgentChosen).toBe(false);

    makeDefaultFavourite(0);
    removeFavourite(0);
    expect(getPrefs().favouriteModelSlots[0]).toBeNull();
    expect(getPrefs().favouriteSlots[0]).toMatchObject({ agent: "opencode", model: "local/custom" });
  });

  it("syncs new-chat defaults only when explicitly making or moving a favourite to index 0", () => {
    addFavourite({ provider: "claude", model: "claude-sonnet-4-6", effort: "medium" });
    addFavourite({ provider: "codex", model: "gpt-5.4", effort: "high" });
    expect(getPrefs().lastAgentChosen).toBe(false);

    makeDefaultFavourite(1);
    expect(defaultFavourite()).toMatchObject({ provider: "codex", model: "gpt-5.4", effort: "high" });
    expect(getPrefs().lastAgent).toBe("codex");
    expect(getPrefs().lastAgentChosen).toBe(true);
    expect(getPrefs().lastModel.codex).toBe("gpt-5.4");
    expect(getPrefs().lastEffort.codex).toBe("high");

    moveFavourite(1, 0);
    expect(defaultFavourite()?.provider).toBe("claude");
    expect(getPrefs().lastAgent).toBe("claude");
  });

  it("migrates all four legacy stores in priority order, dedupes by provider::model, and caps at FAVOURITES_MAX", () => {
    localStorage.setItem(
      "terminalx:model-loadouts:v1",
      JSON.stringify({
        slots: [
          { provider: "codex", model: "gpt-5.4", effort: "high", label: "Codex High" },
          { provider: "claude", model: "claude-opus-4-6", effort: "low" }, // duplicate of favouriteModelSlots[0]
        ],
        favorites: [
          { provider: "opencode", model: "deepseek-r1", addedAt: "2026-12-01T08:00:00.000Z" },
          { provider: "antigravity", model: "gemini-4-neon", addedAt: "2026-12-01T09:00:00.000Z" },
        ],
      }),
    );

    const migrated = migrateFavourites({
      favouriteModelSlots: [
        { agent: "claude", model: "claude-opus-4-6", effort: "high", fast: true },
        null,
      ],
      favouriteSlots: [
        { agent: "opencode", model: "qwen-coder", effort: null, mode: "plan", fast: false },
      ],
    });

    expect(migrated.map((m) => `${m.provider}::${m.model}`)).toEqual([
      "claude::claude-opus-4-6",
      "codex::gpt-5.4",
      "antigravity::gemini-4-neon",
      "opencode::deepseek-r1",
      "opencode::qwen-coder",
    ]);
    // First entry kept favouriteModelSlots' effort/fast
    expect(migrated[0]).toMatchObject({ effort: "high", fast: true });
    // Cap enforced
    for (let i = 0; i < FAVOURITES_MAX + 5; i++) {
      addFavourite({ provider: "claude", model: `model-${i}` });
    }
    expect(getFavourites()).toHaveLength(FAVOURITES_MAX);
  });

  it("supports equip with undo and exports first 5 in shareable v1 shape", () => {
    addFavourite({ provider: "claude", model: "claude-sonnet-4-6", effort: "medium", fast: true });
    const prev = replaceLeadingFavourites([
      { provider: "codex", model: "gpt-5.4", effort: "high", fast: false, mode: "plan" },
      null,
    ]);
    expect(getFavourites().map((f) => f.model)).toEqual(["gpt-5.4", "claude-sonnet-4-6"]);
    expect(shareableFavourites()).toHaveLength(5);
    expect(shareableFavourites()[0]).toEqual({
      agent: "codex",
      model: "gpt-5.4",
      effort: "high",
      mode: "plan",
      fast: false,
    });

    restoreFavourites(prev);
    expect(getFavourites().map((f) => f.model)).toEqual(["claude-sonnet-4-6"]);
  });
});
