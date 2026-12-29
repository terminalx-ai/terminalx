import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import defaults from "./userPreferenceDefaults.json";
import type { SettingsFileStatus } from "./settingsFile";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, listener: () => void) => { mocks.listeners.set(name, listener); return () => mocks.listeners.delete(name); }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: vi.fn() }) }));

let file: SettingsFileStatus;
let migrated: boolean;
// Keep cold Vite compilation outside the row's five-second behavior check.
// beforeEach still resets modules so each case starts with its own stores.
beforeAll(async () => {
  await import("../components/settings/AgentIdleSettings");
  await import("../components/settings/RecoveryIncidentSettings");
}, 60_000);
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  mocks.listeners.clear();
  mocks.invoke.mockReset();
  migrated = false;
  file = { path: "/fixture/settings.json", displayPath: "/fixture/settings.json", exists: false, error: null, problem: null, setKeys: [], preferences: {} };
  mocks.invoke.mockImplementation(async (command: string, args?: { patch: Record<string, unknown>; migrate: boolean }) => {
    if (command === "settings_file_status") return structuredClone(file);
    if (command === "create_settings_file") file.exists = true;
    if (command === "update_user_preferences" && args) {
      if (args.migrate) {
        if (!migrated) file.preferences = { ...args.patch, ...file.preferences };
        migrated = true;
      } else file.preferences = { ...file.preferences, ...args.patch };
    }
    return structuredClone(file);
  });
});
afterEach(cleanup);

describe("user preference files", () => {
  it("migrates old choices once, keeps file overrides, and leaves transient state local", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ sounds: false, fontScale: "lg", sidebarWidth: 310, shortcuts: { "session.stop": ["mod+."] } }));
    localStorage.setItem("raccoon.theme", "moss");
    file.preferences = { sounds: true };
    const prefs = await import("./prefs");
    const settings = await import("./settingsFile");
    await settings.bootSettingsFile();
    expect(file.preferences).toMatchObject({ sounds: true, fontScale: "lg", theme: "moss", shortcuts: { "session.interrupt": ["mod+."] }, shortcutsVersion: 2 });
    expect(prefs.getPrefs()).toMatchObject({ sounds: true, fontScale: "lg", sidebarWidth: 310 });
    const local = JSON.parse(localStorage.getItem("raccoon.prefs")!);
    expect(local.sidebarWidth).toBe(310);
    expect(local).not.toHaveProperty("sounds");
    expect(local).not.toHaveProperty("shortcuts");
    expect(localStorage.getItem("raccoon.theme")).toBeNull();
    expect(document.documentElement.dataset.theme).toBe("moss");
    await settings.bootSettingsFile();
    expect(mocks.invoke.mock.calls.filter(([command, args]) => command === "update_user_preferences" && args.migrate)).toHaveLength(1);
  });

  it("restores folded tool calls once for a file that still holds the old unfolded migration value, and never again", async () => {
    file = { ...file, exists: true, preferences: { foldToolCalls: false } };
    const prefs = await import("./prefs");
    const settings = await import("./settingsFile");
    await settings.bootSettingsFile();
    await waitFor(() => expect(file.preferences.foldToolCalls).toBe(true));
    expect(prefs.getPrefs().foldToolCalls).toBe(true);

    // Turned back off by the reader (Verbose mode): the next start leaves it off.
    file.preferences = { foldToolCalls: false };
    vi.resetModules();
    const again = await import("./settingsFile");
    await again.bootSettingsFile();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(file.preferences.foldToolCalls).toBe(false);
  });

  it("keeps the second opinion button off for an existing file until enabled, then restores the choice on startup", async () => {
    file.exists = true;
    await (await import("./settingsFile")).bootSettingsFile();
    const prefs = await import("./prefs");
    expect(prefs.getPrefs().secondOpinionButton).toBe(false);
    prefs.setPrefs({ secondOpinionButton: true });
    await waitFor(() => expect(file.preferences.secondOpinionButton).toBe(true));

    vi.resetModules();
    await (await import("./settingsFile")).bootSettingsFile();
    expect((await import("./prefs")).getPrefs().secondOpinionButton).toBe(true);
  });

  it("keeps every bundled default consistent with the existing preference defaults", async () => {
    const { getPrefs } = await import("./prefs");
    const { getTheme } = await import("./theme");
    const themeOwned = new Set(["theme", "mode", "accent", "colourVision", "lowContrast", "contrast"]);
    for (const [key, value] of Object.entries(defaults)) {
      if (themeOwned.has(key)) {
        expect(getTheme()[key as keyof ReturnType<typeof getTheme>], key).toEqual(value);
        continue;
      }
      expect(getPrefs()[key as keyof ReturnType<typeof getPrefs>], key).toEqual(value);
    }
  });

  it("updates an open page on a file event and restores defaults when keys are removed", async () => {
    const settings = await import("./settingsFile");
    const prefs = await import("./prefs");
    function Row() { return <span>{prefs.usePrefs().sounds ? "Sounds on" : "Sounds off"}</span>; }
    await settings.bootSettingsFile();
    render(<Row />);
    expect(screen.getByText("Sounds on")).toBeTruthy();
    file.preferences = { sounds: false, theme: "ember" };
    await act(async () => mocks.listeners.get("settings_file_changed")!());
    await waitFor(() => expect(screen.getByText("Sounds off")).toBeTruthy());
    expect(document.documentElement.dataset.theme).toBe("ember");
    file.preferences = {};
    await act(async () => mocks.listeners.get("settings_file_changed")!());
    await waitFor(() => expect(screen.getByText("Sounds on")).toBeTruthy());
    expect(document.documentElement.dataset.theme).toBe("den");
  });

  it("serializes changes and retains a newer optimistic choice while an earlier save completes", async () => {
    const settings = await import("./settingsFile");
    const prefs = await import("./prefs");
    await settings.bootSettingsFile();
    let finish!: (value: SettingsFileStatus) => void;
    mocks.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    prefs.setPrefs({ sounds: false });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    prefs.setPrefs({ fontScale: "lg" });
    file.preferences.sounds = false;
    finish(structuredClone(file));
    await waitFor(() => expect(file.preferences.fontScale).toBe("lg"));
    expect(prefs.getPrefs()).toMatchObject({ sounds: false, fontScale: "lg" });
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!)).not.toHaveProperty("fontScale");
  });

  it("reloads an already open native setting row after a file edit", async () => {
    const settings = await import("./settingsFile");
    await settings.bootSettingsFile();
    const original = mocks.invoke.getMockImplementation()!;
    let minutes = 60;
    mocks.invoke.mockImplementation((command, args) => command === "agent_settings"
      ? Promise.resolve({ idleStopMinutes: minutes, readOnlyCommands: true })
      : original(command, args));
    const { AgentIdleSettings } = await import("../components/settings/AgentIdleSettings");
    render(<AgentIdleSettings />);
    await waitFor(() => expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Stop idle agents after" }).selectedOptions[0].textContent).toBe("1 hour"));
    minutes = 30;
    await act(async () => mocks.listeners.get("settings_file_changed")!());
    await waitFor(() => expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Stop idle agents after" }).selectedOptions[0].textContent).toBe("30 min"));
  });

  it("reloads recovery recording after a file edit without writing the setting", async () => {
    const settings = await import("./settingsFile");
    await settings.bootSettingsFile();
    const original = mocks.invoke.getMockImplementation()!;
    let enabled = true;
    mocks.invoke.mockImplementation((command, args) => {
      if (command === "diagnostics_settings") return Promise.resolve({ recoveryIncidents: enabled });
      if (command === "recovery_incidents_summary") return Promise.resolve({ incidents: 0, lines: 0 });
      return original(command, args);
    });
    const { RecoveryIncidentSettings } = await import("../components/settings/RecoveryIncidentSettings");
    render(<RecoveryIncidentSettings />);
    const toggle = screen.getByRole("switch", { name: "Keep a log of false warnings" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    enabled = false;
    await act(async () => mocks.listeners.get("settings_file_changed")!());
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(mocks.invoke.mock.calls.some(([command]) => command === "set_recovery_incidents")).toBe(false);
  });

  it("retains legacy storage when migration fails, retries after repair, and shows one file error", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ sounds: false }));
    file.error = "preferences.sounds, line 3: expected true or false";
    const settings = await import("./settingsFile");
    const { SettingsFileError } = await import("../components/settings/SettingsFile");
    await settings.bootSettingsFile();
    render(<SettingsFileError />);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("preferences.sounds, line 3");
    expect(screen.getByRole("alert").textContent).toContain("Invalid entries use their previous value or a default.");
    expect(screen.getByRole("alert").textContent).toContain("when the file is a JSON object. Otherwise, previous settings or defaults are used.");
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).sounds).toBe(false);
    file.error = null;
    await act(async () => mocks.listeners.get("settings_file_changed")!());
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(file.preferences.sounds).toBe(false);
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!)).not.toHaveProperty("sounds");
  });

  it("rolls back a refused save and exposes its error", async () => {
    const settings = await import("./settingsFile");
    const prefs = await import("./prefs");
    const { SettingsFileError } = await import("../components/settings/SettingsFile");
    await settings.bootSettingsFile();
    render(<SettingsFileError />);
    mocks.invoke.mockRejectedValueOnce("Disk full");
    await act(async () => prefs.setPrefs({ sounds: false }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Disk full"));
    expect(prefs.getPrefs().sounds).toBe(true);
  });

  it("shows the valid file when a legacy migration patch is rejected, without a fictional line", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ fontScale: "invalid", sounds: false }));
    file.exists = true;
    file.preferences = { sounds: true, theme: "moss" };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command, args) => command === "update_user_preferences"
      ? Promise.reject("Cannot save settings: preferences.fontScale: unknown option")
      : original(command, args));
    const settings = await import("./settingsFile");
    const prefs = await import("./prefs");
    const { SettingsFileError, SettingsFileRow } = await import("../components/settings/SettingsFile");
    await settings.bootSettingsFile();
    render(<><SettingsFileError /><SettingsFileRow /></>);
    expect(prefs.getPrefs().sounds).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("moss");
    expect(screen.getByText(file.path)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Cannot save settings: preferences.fontScale");
    expect(screen.getByRole("alert").textContent).not.toMatch(/line \d/);
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).fontScale).toBe("invalid");
  });

  it("opens on the last valid file view without replacing legacy choices before migration succeeds", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ sounds: false, fontScale: "lg" }));
    localStorage.setItem("raccoon.theme", "moss");
    file.exists = true;
    file.error = "preferences.sounds, line 3: expected true or false";
    file.preferences = { sounds: true, theme: "ember" };
    const settings = await import("./settingsFile");
    const prefs = await import("./prefs");
    await settings.bootSettingsFile();
    expect(prefs.getPrefs()).toMatchObject({ sounds: true, fontScale: "lg" });
    expect(document.documentElement.dataset.theme).toBe("ember");
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).sounds).toBe(false);
    expect(localStorage.getItem("raccoon.theme")).toBe("moss");

    file.error = null;
    file.preferences = {};
    await act(async () => mocks.listeners.get("settings_file_changed")!());
    await waitFor(() => expect(file.preferences.sounds).toBe(false));
    expect(file.preferences.theme).toBe("moss");
    expect(prefs.getPrefs().sounds).toBe(false);
    expect(document.documentElement.dataset.theme).toBe("moss");
    expect(localStorage.getItem("raccoon.theme")).toBeNull();
  });

  it("offers Create only for a missing file and displays its actual path", async () => {
    const settings = await import("./settingsFile");
    const { SettingsFileRow } = await import("../components/settings/SettingsFile");
    await settings.bootSettingsFile();
    render(<SettingsFileRow />);
    expect(screen.getByText(file.path)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create file" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Create file" })).toBeNull());
    expect(screen.getByText("Reloads when edited")).toBeTruthy();
  });

  it("skips redundant update_user_preferences migration IPC on boot when no legacy storage exists", async () => {
    file.exists = true;
    file.preferences = { sounds: true };
    const settings = await import("./settingsFile");
    await settings.bootSettingsFile();
    expect(mocks.invoke.mock.calls.filter(([command, args]) => command === "update_user_preferences" && args?.migrate)).toHaveLength(0);
  });
});
