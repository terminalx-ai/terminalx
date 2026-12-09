import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserSettingsTab } from "./BrowserSettingsTab";

const mocks = vi.hoisted(() => ({
  browserRuntimeStatus: vi.fn(),
  browserInstallBrowser: vi.fn(),
  profiles: vi.fn(),
  createProfile: vi.fn(),
  deleteProfile: vi.fn(),
  detectImportSources: vi.fn(),
  listImportDomains: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      browserRuntimeStatus: mocks.browserRuntimeStatus,
      browserInstallBrowser: mocks.browserInstallBrowser,
    },
    browser: {
      ...actual.browser,
      profiles: mocks.profiles,
      createProfile: mocks.createProfile,
      deleteProfile: mocks.deleteProfile,
      detectImportSources: mocks.detectImportSources,
      listImportDomains: mocks.listImportDomains,
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.browserRuntimeStatus.mockResolvedValue({
    binary: "/usr/local/bin/agent-browser",
    version: "1.2.3",
    expectedVersion: "1.2.3",
    browser: "Google Chrome",
    socketDir: "/tmp/tx",
    ownsSocketDir: true,
    liveSessions: [],
  });
  mocks.profiles.mockResolvedValue([
    { id: "default", label: "Default", created: "" },
    { id: "work", label: "Work", created: "2026-12-08T00:00:00Z" },
  ]);
  mocks.createProfile.mockResolvedValue({ id: "qa", label: "QA", created: "2026-12-08T00:00:00Z" });
  mocks.deleteProfile.mockResolvedValue({ id: "work", label: "Work", created: "2026-12-08T00:00:00Z" });
  mocks.detectImportSources.mockResolvedValue([]);
  mocks.listImportDomains.mockResolvedValue([]);
});

afterEach(cleanup);

describe("BrowserSettingsTab", () => {
  it("lists managed profiles, creates and deletes profiles, and opens the browser login importer", async () => {
    render(<BrowserSettingsTab />);

    const list = await screen.findByTestId("settings-browser-profiles");
    expect(list.textContent).toContain("Default");
    expect(list.textContent).toContain("Work");

    // Create a profile.
    fireEvent.click(screen.getByRole("button", { name: /Add profile/i }));
    fireEvent.change(screen.getByLabelText("New browser profile name"), { target: { value: "QA" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(mocks.createProfile).toHaveBeenCalledWith("QA"));

    // Delete non-default profile.
    fireEvent.click(screen.getByRole("button", { name: "Delete profile Work" }));
    await waitFor(() => expect(mocks.deleteProfile).toHaveBeenCalledWith("work"));

    // Open Import logins dialog.
    fireEvent.click(screen.getByTestId("settings-browser-import-btn"));
    expect(await screen.findByTestId("browser-import-dialog")).toBeTruthy();
  });

  it("uses zero native select/checkbox controls and cancels inline profile creation on Escape", async () => {
    render(<BrowserSettingsTab />);

    const tab = await screen.findByTestId("browser-settings-tab");
    expect(tab.querySelectorAll("select").length).toBe(0);
    expect(tab.querySelectorAll('input[type="checkbox"]').length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /Add profile/i }));
    const input = screen.getByLabelText("New browser profile name") as HTMLInputElement;
    expect(input.className).toContain("focus-visible:ring-inset");
    fireEvent.change(input, { target: { value: "Temporary" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByLabelText("New browser profile name")).toBeNull();
    expect(mocks.createProfile).not.toHaveBeenCalled();

    const deleteBtn = screen.getByRole("button", { name: "Delete profile Work" });
    expect(deleteBtn.className).toContain("focus-visible:ring-inset");
  });
});
