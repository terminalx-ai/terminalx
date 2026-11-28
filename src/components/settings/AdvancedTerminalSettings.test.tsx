import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  harnesses: [
    { id: "claude", name: "Claude Code", binary: "claude", available: true },
    { id: "codex", name: "Codex", binary: "codex", available: true },
    { id: "gemini", name: "Gemini", binary: "gemini", available: false },
  ],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/lib/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sessions")>()),
  useSessionStore: () => ({ harnesses: mocks.harnesses }),
}));

import { AdvancedTerminalSettings } from "./AdvancedTerminalSettings";
import { getPrefs, setPrefs } from "@/lib/prefs";

beforeEach(() => {
  localStorage.clear();
  setPrefs({ terminalScrollbackMb: 10, newTabPresets: [], defaultNewTab: "" });
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "terminal_settings") return { scrollbackMb: 10 };
    if (command === "set_terminal_scrollback_mb") return { scrollbackMb: args?.scrollbackMb ?? 10 };
    return undefined;
  });
});

afterEach(() => {
  cleanup();
});

describe("AdvancedTerminalSettings (PRO-192)", () => {
  it("persists terminal scrollback size in MB (1–64, default 10) to backend and prefs", async () => {
    render(<AdvancedTerminalSettings />);
    const input = await screen.findByRole("spinbutton", { name: "Terminal scrollback" });
    expect((input as HTMLInputElement).value).toBe("10");

    await act(async () => {
      fireEvent.change(input, { target: { value: "20" } });
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("set_terminal_scrollback_mb", { scrollbackMb: 20 });
    });
    expect(getPrefs().terminalScrollbackMb).toBe(20);

    // Out-of-range values clamp cleanly to 64 MB.
    await act(async () => {
      fireEvent.change(input, { target: { value: "120" } });
    });
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("set_terminal_scrollback_mb", { scrollbackMb: 64 });
    });
    expect(getPrefs().terminalScrollbackMb).toBe(64);
  });

  it("adds, edits, and deletes new tab presets and exposes them in Default for new tabs", async () => {
    render(<AdvancedTerminalSettings />);

    // Add a preset.
    fireEvent.click(screen.getByRole("button", { name: "Add preset" }));
    fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "Tail server logs" } });
    fireEvent.change(screen.getByLabelText("Preset command"), { target: { value: "tail -f server.log" } });
    fireEvent.click(screen.getByRole("button", { name: "Add preset" }));

    expect(getPrefs().newTabPresets).toHaveLength(1);
    const created = getPrefs().newTabPresets[0];
    expect(created).toMatchObject({ name: "Tail server logs", command: "tail -f server.log" });

    // Edit the preset.
    fireEvent.click(screen.getByRole("button", { name: "Edit preset Tail server logs" }));
    fireEvent.change(screen.getByLabelText("Preset name"), { target: { value: "Dev server" } });
    fireEvent.change(screen.getByLabelText("Preset command"), { target: { value: "pnpm dev" } });
    fireEvent.click(screen.getByRole("button", { name: "Save preset" }));
    expect(getPrefs().newTabPresets[0]).toMatchObject({ id: created.id, name: "Dev server", command: "pnpm dev" });

    // Select the preset as Default for new tabs (installed agents & Terminal are also listed; unavailable agent excluded).
    const select = screen.getByRole("combobox", { name: "Default for new tabs" }) as HTMLSelectElement;
    const optionValues = Array.from(select.options).map((option) => option.value);
    expect(optionValues).toContain("terminal");
    expect(optionValues).toContain("agent:claude");
    expect(optionValues).toContain("agent:codex");
    expect(optionValues).not.toContain("agent:gemini");
    expect(optionValues).toContain(`preset:${created.id}`);

    fireEvent.change(select, { target: { value: `preset:${created.id}` } });
    expect(getPrefs().defaultNewTab).toBe(`preset:${created.id}`);

    // Deleting the preset resets defaultNewTab back to ask/menu.
    fireEvent.click(screen.getByRole("button", { name: "Delete preset Dev server" }));
    expect(getPrefs().newTabPresets).toHaveLength(0);
    expect(getPrefs().defaultNewTab).toBe("");
  });
});
