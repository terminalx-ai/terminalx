import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { launchDefaults } from "@/lib/useSessionAgent";
import { resolveReviewModel } from "@/lib/onDemandReview";
import { addFavourite, getFavourites } from "@/lib/favourites";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DefaultModelsSettings } from "./DefaultModelsSettings";

beforeEach(() => {
  localStorage.clear();
  setPrefs({ favourites: [], favouritesMigrated: true, reviewModel: null });
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "agent_settings") {
      return Promise.resolve({
        readOnlyCommands: true,
        idleStopMinutes: 60,
        claudeOutputStyle: "default",
        codexPersonality: "pragmatic",
      });
    }
    if (cmd === "set_claude_output_style") {
      return Promise.resolve({
        readOnlyCommands: true,
        idleStopMinutes: 60,
        claudeOutputStyle: args?.style ?? "default",
        codexPersonality: "pragmatic",
      });
    }
    if (cmd === "set_codex_personality") {
      return Promise.resolve({
        readOnlyCommands: true,
        idleStopMinutes: 60,
        claudeOutputStyle: "default",
        codexPersonality: args?.personality ?? "pragmatic",
      });
    }
    if (cmd === "list_models") return Promise.resolve([
      { harness: "codex", id: "gpt-6-astra", label: "Astra", efforts: ["high"], defaultEffort: "high" },
      { harness: "antigravity", id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium"], defaultEffort: "medium" },
      { harness: "opencode", id: "local/custom", label: "Custom model", efforts: [], defaultEffort: null },
      { harness: "pi", id: "", label: "Default", isDefault: true, efforts: ["low", "high"], defaultEffort: null },
    ]);
    return Promise.resolve(null);
  });
});

afterEach(cleanup);

describe("DefaultModelsSettings (PRO-219 + P7)", () => {
  const open = (id: string) => fireEvent.pointerDown(screen.getByTestId(id), { button: 0, ctrlKey: false });

  it("searches the full chat catalog and keeps the chosen default across one-off picks", async () => {
    render(<DefaultModelsSettings />);
    open("add-favourite-button");
    fireEvent.change(await screen.findByTestId("model-picker-search"), { target: { value: "Neon" } });
    fireEvent.click(screen.getByTestId("unified-model-antigravity-gemini-4-neon"));
    expect(getFavourites()[0]).toMatchObject({ provider: "antigravity", model: "gemini-4-neon", effort: "medium", fast: false });
    expect(screen.queryByTestId("model-picker-search")).toBeNull();
    expect(launchDefaults({ ...getPrefs(), lastAgent: "codex" })).toMatchObject({ harness: "antigravity", model: "gemini-4-neon", effort: "medium" });
    expect(resolveReviewModel()).toMatchObject({ agent: "antigravity", model: "gemini-4-neon" });
  });

  it("browses another agent before replacing a favourite with a specific model", async () => {
    addFavourite({ provider: "claude", model: "opus", effort: "high", fast: true });
    render(<DefaultModelsSettings />);
    open("favourite-slot-menu-0");
    fireEvent.click(await screen.findByTestId("model-picker-agent"));
    fireEvent.click(await screen.findByTestId("model-picker-agent-opencode"));
    expect(getFavourites()[0].provider).toBe("claude");
    fireEvent.click(screen.getByTestId("model-picker-model"));
    fireEvent.click(await screen.findByText("Custom model"));
    expect(getFavourites()).toEqual([{ provider: "opencode", model: "local/custom", label: "Custom model", effort: null, fast: false }]);
    expect(launchDefaults()).toMatchObject({ harness: "opencode", model: "local/custom", effort: null });
  });

  it("uses the shared picker for the review model without changing favourites", async () => {
    render(<DefaultModelsSettings />);
    open("review-model-trigger");
    fireEvent.change(await screen.findByTestId("model-picker-search"), { target: { value: "opencode" } });
    fireEvent.click(screen.getByTestId("unified-model-opencode-local/custom"));
    expect(resolveReviewModel()).toEqual({ agent: "opencode", model: "local/custom", effort: null });
    expect(getFavourites()).toEqual([]);
  });

  it("saves an agent whose catalog only offers its own Default and lets the user edit effort", async () => {
    render(<DefaultModelsSettings />);
    open("add-favourite-button");
    fireEvent.change(await screen.findByTestId("model-picker-search"), { target: { value: "pi" } });
    fireEvent.click(screen.getByTestId("unified-model-pi-"));
    expect(screen.getByTestId("favourite-slot-0").textContent).toContain("Pi · Default");
    await act(async () => { open("favourite-slot-menu-0"); });
    fireEvent.click(screen.getByTestId("model-picker-effort"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
    await waitFor(() => expect(launchDefaults()).toMatchObject({ harness: "pi", model: "", effort: "high" }));
  });

  it("shows empty hint when no favourites are saved", () => {
    render(<DefaultModelsSettings />);
    expect(screen.getByTestId("favourites-empty").textContent).toContain("Star a model to pin it here");
  });

  it("renders unified favourites with DEFAULT badge on index 0 and reorders via drag-and-drop", async () => {
    addFavourite({ provider: "claude", model: "opus", effort: "high", fast: true });
    addFavourite({ provider: "codex", model: "gpt-5.6-sol", effort: "high", fast: false });

    render(<DefaultModelsSettings />);

    expect(screen.getByTestId("favourite-slot-0")).toBeTruthy();
    expect(screen.getByTestId("favourite-slot-1")).toBeTruthy();
    expect(screen.getByTestId("slot-default-badge").textContent).toBe("DEFAULT");
    expect(screen.getByText("First favourite starts new sessions")).toBeTruthy();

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
    fireEvent.dragStart(screen.getByTestId("favourite-slot-1"), { dataTransfer: dt });
    fireEvent.dragOver(screen.getByTestId("favourite-slot-0"), { dataTransfer: dt });
    fireEvent.drop(screen.getByTestId("favourite-slot-0"), { dataTransfer: dt });
    expect(getFavourites()[0]?.provider).toBe("codex");
  });

  it("loads and saves Claude output style and Codex personality via Tauri commands", async () => {
    render(<DefaultModelsSettings />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("agent_settings"));
    expect(screen.getByTestId("claude-output-style-trigger").textContent).toContain("Default");
    expect(screen.getByTestId("codex-personality-trigger").textContent).toContain("Pragmatic");
  });
});
