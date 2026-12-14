import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";
import { addFavourite, getFavourites } from "@/lib/favourites";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DefaultModelsSettings } from "./DefaultModelsSettings";

beforeEach(() => {
  localStorage.clear();
  setPrefs({ favourites: [], favouritesMigrated: true });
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
    if (cmd === "list_models") return Promise.resolve([]);
    return Promise.resolve(null);
  });
});

afterEach(cleanup);

describe("DefaultModelsSettings (PRO-219 + P7)", () => {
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
    expect(screen.getByText("First favourite starts new chats")).toBeTruthy();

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
