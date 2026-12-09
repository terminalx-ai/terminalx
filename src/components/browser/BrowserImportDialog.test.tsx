import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserImportDialog } from "./BrowserImportDialog";

const mocks = vi.hoisted(() => ({
  detectImportSources: vi.fn(),
  listImportDomains: vi.fn(),
  importCookies: vi.fn(),
  profiles: vi.fn(),
  createProfile: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    browser: {
      ...actual.browser,
      detectImportSources: mocks.detectImportSources,
      listImportDomains: mocks.listImportDomains,
      importCookies: mocks.importCookies,
      profiles: mocks.profiles,
      createProfile: mocks.createProfile,
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.detectImportSources.mockResolvedValue([
    {
      id: "chrome:Default",
      browserId: "chrome",
      browserName: "Google Chrome",
      family: "chromium",
      profileDirName: "Default",
      profileLabel: "Personal (dev@example.com)",
      requiresKeychain: true,
    },
    {
      id: "firefox:abcd.default-release",
      browserId: "firefox",
      browserName: "Firefox",
      family: "firefox",
      profileDirName: "abcd.default-release",
      profileLabel: "default-release",
      requiresKeychain: false,
    },
  ]);
  mocks.profiles.mockResolvedValue([
    { id: "default", label: "Default", created: "" },
    { id: "work", label: "Work", created: "2026-12-01T00:00:00Z" },
  ]);
  mocks.listImportDomains.mockResolvedValue([
    { domain: "github.com", count: 14 },
    { domain: "linear.app", count: 6 },
    { domain: "vercel.com", count: 4 },
  ]);
  mocks.importCookies.mockResolvedValue({
    sourceId: "chrome:Default",
    profileId: "work",
    imported: 14,
    skipped: 0,
    domainsImported: 1,
  });
  mocks.createProfile.mockResolvedValue({ id: "staging", label: "Staging", created: "2026-12-08T00:00:00Z" });
});

afterEach(cleanup);

describe("BrowserImportDialog", () => {
  it("discovers installed browser profiles, previews domains, and imports selected sites into the chosen profile", async () => {
    const onImported = vi.fn();
    render(<BrowserImportDialog open onOpenChange={vi.fn()} onImported={onImported} />);

    expect(await screen.findByTestId("import-source-chrome:Default")).toBeTruthy();
    expect(await screen.findByTestId("import-domain-github.com")).toBeTruthy();

    // Submit disabled until at least one site is picked in "Selected sites" mode.
    const submit = screen.getByTestId("browser-import-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByTestId("import-domain-github.com"));
    expect(submit.disabled).toBe(false);

    // Choose the Work destination profile.
    fireEvent.click(screen.getByRole("radio", { name: "Work" }));
    fireEvent.click(submit);

    await waitFor(() =>
      expect(mocks.importCookies).toHaveBeenCalledWith("chrome:Default", "work", ["github.com"]),
    );
    expect(await screen.findByTestId("browser-import-result")).toBeTruthy();
    expect(screen.getByTestId("browser-import-result").textContent).toContain("Imported 14 cookies across 1 site into Work");
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("supports creating a new managed profile inline and importing all sites", async () => {
    render(<BrowserImportDialog open onOpenChange={vi.fn()} />);
    await screen.findByTestId("import-source-chrome:Default");

    fireEvent.click(screen.getByRole("button", { name: /New profile/i }));
    const input = screen.getByLabelText("New profile name");
    fireEvent.change(input, { target: { value: "Staging" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(mocks.createProfile).toHaveBeenCalledWith("Staging"));
    expect(await screen.findByRole("radio", { name: "Staging" })).toBeTruthy();

    // Switch scope to All sites.
    fireEvent.click(screen.getByRole("radio", { name: "All sites" }));
    fireEvent.click(screen.getByTestId("browser-import-submit"));

    await waitFor(() => expect(mocks.importCookies).toHaveBeenCalledWith("chrome:Default", "staging", null));
  });

  it("keeps the dialog open when Escape cancels inline profile creation or clears a domain filter", async () => {
    const onOpenChange = vi.fn();
    render(<BrowserImportDialog open onOpenChange={onOpenChange} />);

    const dialog = await screen.findByTestId("browser-import-dialog");
    expect(dialog.className).toContain("rounded-[24px]");
    expect(dialog.querySelectorAll("select").length).toBe(0);
    expect(dialog.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    expect(await screen.findByTestId("import-domain-github.com")).toBeTruthy();

    // Typing a domain filter shows the clear button; Escape clears the query without closing the dialog.
    const filter = screen.getByLabelText("Filter sites") as HTMLInputElement;
    fireEvent.change(filter, { target: { value: "linear" } });
    expect(screen.queryByTestId("import-domain-github.com")).toBeNull();
    expect(screen.getByTestId("import-domain-linear.app")).toBeTruthy();
    expect(screen.getByLabelText("Clear domain filter")).toBeTruthy();

    fireEvent.keyDown(filter, { key: "Escape" });
    expect(filter.value).toBe("");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByTestId("import-domain-github.com")).toBeTruthy();

    // Clear button also resets the domain filter.
    fireEvent.change(filter, { target: { value: "vercel" } });
    fireEvent.click(screen.getByLabelText("Clear domain filter"));
    expect(filter.value).toBe("");

    // Escape inside inline New profile name cancels inline creation without closing the dialog.
    fireEvent.click(screen.getByRole("button", { name: /New profile/i }));
    const profileInput = screen.getByLabelText("New profile name");
    fireEvent.change(profileInput, { target: { value: "Draft" } });
    fireEvent.keyDown(profileInput, { key: "Escape" });
    expect(screen.queryByLabelText("New profile name")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("closes immediately on Escape after filtering domains and switching scope to All sites", async () => {
    const onOpenChange = vi.fn();
    render(<BrowserImportDialog open onOpenChange={onOpenChange} />);

    const dialog = await screen.findByTestId("browser-import-dialog");
    expect(await screen.findByTestId("import-domain-github.com")).toBeTruthy();

    const filter = screen.getByLabelText("Filter sites") as HTMLInputElement;
    fireEvent.change(filter, { target: { value: "linear" } });
    expect(filter.value).toBe("linear");

    fireEvent.click(screen.getByRole("radio", { name: "All sites" }));
    expect(screen.queryByLabelText("Filter sites")).toBeNull();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
