import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  check: vi.fn(),
  relaunch: vi.fn(),
  openExternalWebUrl: vi.fn(async () => {}),
  openStartupDiagnostics: vi.fn(),
  runtimeWork: vi.fn(),
  planUpdate: vi.fn(),
  handOverInstalled: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "0.2.43") }));
vi.mock("@/lib/nativeUpdater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: mocks.openExternalWebUrl }));
vi.mock("@/lib/startupDiagnostics", () => ({ openStartupDiagnostics: mocks.openStartupDiagnostics }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  localRuntime: {
    work: mocks.runtimeWork,
    planUpdate: mocks.planUpdate,
    handOverInstalled: mocks.handOverInstalled,
  },
}));

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.check.mockReset();
  mocks.relaunch.mockReset().mockResolvedValue(undefined);
  mocks.openExternalWebUrl.mockReset().mockResolvedValue(undefined);
  mocks.openStartupDiagnostics.mockReset();
  mocks.runtimeWork.mockReset().mockResolvedValue({ epoch: "e1", work: [], readAt: 1000 });
  mocks.planUpdate.mockReset().mockResolvedValue({});
  mocks.handOverInstalled.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PRO-304 About updates, failure toasts, and Help group", () => {
  it("shows Checking… and raises Already checking for updates without starting a second check", async () => {
    vi.resetModules();
    let resolveCheck!: (value: null) => void;
    mocks.check.mockImplementation(() => new Promise<null>((resolve) => { resolveCheck = resolve; }));

    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { getErrorToasts } = await import("@/lib/errorToasts");

    render(<AboutUpdatesSection version="0.2.43" />);

    const button = screen.getByRole("button", { name: "Check for updates" });
    fireEvent.click(button);

    expect(screen.getByRole("button", { name: "Checking…" })).toBeTruthy();
    expect(mocks.check).toHaveBeenCalledTimes(1);

    // Second click during check shows Already checking for updates and starts no second check.
    fireEvent.click(screen.getByRole("button", { name: "Checking…" }));
    expect(mocks.check).toHaveBeenCalledTimes(1);
    expect(getErrorToasts().some((t) => t.title === "Already checking for updates")).toBe(true);

    await act(async () => {
      resolveCheck(null);
    });
    expect(screen.getByText("You have the latest version.")).toBeTruthy();
  });

  it("shows Update download failed toast with stopped progress, Try again, and manual download", async () => {
    vi.resetModules();
    const { UpdateStageError, MANUAL_DOWNLOAD_URL } = await import("@/lib/updateErrors");
    let attempts = 0;
    const downloadAndInstall = vi.fn(async (progress: (event: unknown) => void) => {
      attempts++;
      progress({ event: "Started", data: { contentLength: 10_000_000 } });
      progress({ event: "Progress", data: { chunkLength: 4_200_000 } });
      if (attempts === 1) {
        throw new UpdateStageError("download", "connection reset by peer");
      }
      progress({ event: "Finished" });
    });
    mocks.check.mockResolvedValue({ version: "0.2.44", downloadAndInstall });

    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { getErrorToasts, runErrorAction } = await import("@/lib/errorToasts");

    render(<AboutUpdatesSection version="0.2.43" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install and relaunch" }));
    });

    await waitFor(() => {
      expect(getErrorToasts().some((t) => t.title === "Update download failed")).toBe(true);
    });
    const toast = getErrorToasts().find((t) => t.title === "Update download failed")!;
    expect(toast.action).toContain("42%");
    expect(toast.actions?.map((a) => a.label)).toEqual(["Try again", "Download from terminalx.ai"]);

    // Manual download opens terminalx.ai/download in browser.
    const manual = toast.actions!.find((a) => a.label === "Download from terminalx.ai")!;
    await act(async () => {
      await runErrorAction(toast.id, manual);
    });
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(MANUAL_DOWNLOAD_URL);

    // Try again restarts the download and succeeds.
    const retry = toast.actions!.find((a) => a.label === "Try again")!;
    await act(async () => {
      await runErrorAction(toast.id, retry);
    });
    await waitFor(() => expect(mocks.relaunch).toHaveBeenCalledOnce());
    expect(downloadAndInstall).toHaveBeenCalledTimes(2);
  });

  it("shows Update install failed toast with Show in Finder and keeps unfinished state on About until install succeeds", async () => {
    vi.resetModules();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const { UpdateStageError, MANUAL_DOWNLOAD_URL } = await import("@/lib/updateErrors");
    let attempts = 0;
    const downloadAndInstall = vi.fn(async (progress: (event: unknown) => void) => {
      attempts++;
      progress({ event: "Started", data: { contentLength: 100 } });
      progress({ event: "Progress", data: { chunkLength: 100 } });
      progress({ event: "Finished" });
      if (attempts === 1) {
        throw new UpdateStageError("install", "Read-only file system (os error 30)");
      }
    });
    mocks.check.mockResolvedValue({ version: "0.2.44", downloadAndInstall });

    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { getErrorToasts, runErrorAction } = await import("@/lib/errorToasts");

    render(<AboutUpdatesSection version="0.2.43" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install and relaunch" }));
    });

    await waitFor(() => {
      expect(getErrorToasts().some((t) => t.title === "Update install failed")).toBe(true);
    });
    const toast = getErrorToasts().find((t) => t.title === "Update install failed")!;
    expect(toast.action).toMatch(/read-only/i);
    expect(toast.actions?.map((a) => a.label)).toEqual(["Show in Finder", "Try again"]);

    // Show in Finder reveals the app bundle via Rust command.
    const reveal = toast.actions!.find((a) => a.label === "Show in Finder")!;
    await act(async () => {
      await runErrorAction(toast.id, reveal);
    });
    expect(mocks.invoke).toHaveBeenCalledWith("reveal_app_in_finder");

    // About shows the unfinished state and current version beside manual download & retry.
    const card = screen.getByTestId("about-failed-install");
    expect(card.textContent).toContain("Version 0.2.44 is available.");
    expect(card.textContent).toContain("Last install didn't finish · still on 0.2.43");

    fireEvent.click(screen.getByRole("button", { name: /Download from terminalx\.ai/i }));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(MANUAL_DOWNLOAD_URL);

    // Retrying install clears the unfinished state once it succeeds.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install and relaunch" }));
    });
    await waitFor(() => expect(mocks.relaunch).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("about-failed-install")).toBeNull();
  });

  it("renders Restart to update when idle and Help actions on About", async () => {
    vi.resetModules();
    const { AboutUpdatesSection, AboutHelpSection } = await import("./AboutUpdateSection");
    const { getPrefs } = await import("@/lib/prefs");

    render(
      <>
        <AboutUpdatesSection version="0.2.43" />
        <AboutHelpSection />
      </>,
    );

    const idleToggle = screen.getByRole("switch", { name: "Restart to update when idle" });
    expect(idleToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(idleToggle);
    expect(getPrefs().restartToUpdateWhenIdle).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Documentation/i }));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(expect.stringContaining("README.md"));

    fireEvent.click(screen.getByRole("button", { name: /Send feedback/i }));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(expect.stringContaining("/issues/new"));

    fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
    expect(mocks.openStartupDiagnostics).toHaveBeenCalledOnce();
  });
});
