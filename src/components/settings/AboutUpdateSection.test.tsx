import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  check: vi.fn(),
  relaunch: vi.fn(),
  openExternalWebUrl: vi.fn(async () => {}),
  openSendFeedback: vi.fn(),
  runtimeWork: vi.fn(),
  planUpdate: vi.fn(),
  handOverInstalled: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "0.2.43") }));
vi.mock("@/lib/nativeUpdater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: mocks.openExternalWebUrl }));
vi.mock("@/lib/localDiagnostics", () => ({ openSendFeedback: mocks.openSendFeedback }));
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
  mocks.openSendFeedback.mockReset();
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

  it("says when it last knew that the version is the latest, also after later checks failed", async () => {
    vi.resetModules();
    const now = vi.spyOn(Date, "now");
    const start = Date.parse("2026-12-01T10:00:00Z");
    now.mockReturnValue(start);
    mocks.check.mockResolvedValueOnce(null);
    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { checkForUpdate } = await import("@/lib/updates");
    await checkForUpdate();
    const view = render(<AboutUpdatesSection version="0.2.43" />);
    expect(view.container.textContent).toContain("You have the latest version. Checked just now.");
    view.unmount();
    now.mockReturnValue(start + 3 * 24 * 60 * 60 * 1000);
    mocks.check.mockRejectedValueOnce(new Error("offline"));
    await checkForUpdate({ quiet: true });
    expect(render(<AboutUpdatesSection version="0.2.43" />).container.textContent).toContain("You have the latest version. Checked 3d ago.");
  });

  it("says that data privacy mode stops update checks, and offers none", async () => {
    vi.resetModules();
    mocks.invoke.mockImplementation(async (command: string) => (command === "data_privacy_status" ? { enabled: true, managed: false } : undefined));
    const { refreshDataPrivacy } = await import("@/lib/dataPrivacy");
    await refreshDataPrivacy();
    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { container } = render(<AboutUpdatesSection version="0.2.43" />);
    expect(container.textContent).toContain("Data privacy mode is on, so TerminalX does not look for new versions. Turn it off under Account to check.");
    expect(container.textContent).not.toContain("by itself");
    expect((screen.getByRole("button", { name: "Check for updates" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
  });

  it("never calls a version the latest when there is no update information for the system, and shows no error for it", async () => {
    vi.resetModules();
    const { NoUpdateFeed } = await import("@/lib/updateErrors");
    mocks.check.mockRejectedValue(new NoUpdateFeed());
    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { getErrorToasts } = await import("@/lib/errorToasts");
    render(<AboutUpdatesSection version="0.2.43" />);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Couldn't check: there is no update information for this computer's system yet. You have 0.2.43.")).toBeTruthy();
    expect(screen.queryByText("You have the latest version.")).toBeNull();
    expect(getErrorToasts()).toHaveLength(0);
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

    const idleToggle = screen.getByRole("switch", { name: "Update when nothing is running" });
    expect(idleToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(idleToggle);
    expect(getPrefs().restartToUpdateWhenIdle).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Documentation/i }));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(expect.stringContaining("README.md"));

    fireEvent.click(screen.getByRole("button", { name: /Send feedback/i }));
    expect(mocks.openSendFeedback).toHaveBeenCalledOnce();

  });

  it("mounts ReleaseRolloutCard in Settings → Updates wired to channel prefs, downgrade guard, and rollout check", async () => {
    vi.resetModules();
    mocks.check.mockResolvedValue(null);
    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { getPrefs, setPrefs } = await import("@/lib/prefs");
    const { searchSettings } = await import("@/lib/settingsSearch");

    // Rollout and canary keywords discover the Updates rows in Settings search.
    expect(searchSettings("rollout").map((match) => match.id)).toContain("about.updates");
    expect(searchSettings("canary").map((match) => match.id)).toContain("about.checkUpdates");

    setPrefs({ updateChannel: "beta" });
    render(
      <AboutUpdatesSection
        version="0.3.0-beta.2"
        stableVersion="0.2.45"
      />,
    );

    const rolloutCard = screen.getByTestId("release-rollout-card");
    expect(rolloutCard).toBeTruthy();
    expect(screen.getByTestId("release-current-version").textContent).toContain("v0.3.0-beta.2 · Beta");
    // It says only what happens: no staged release, and nothing about another device while none has asked.
    expect(rolloutCard.textContent).toContain("A new version is offered to everyone on your channel at once.");
    expect(rolloutCard.textContent).not.toMatch(/few computers|another device|paired device/i);
    expect(screen.queryByTestId("remote-update-status")).toBeNull();
    expect(screen.getByTestId("watchdog-status-row").textContent).toContain("The window answers: yes");

    // Only one authoritative Stable/Beta channel switch is rendered (no duplicate inside ReleaseRolloutCard).
    expect(screen.queryByRole("radiogroup", { name: "Release channel" })).toBeNull();
    const updateChannelGroup = screen.getByRole("radiogroup", { name: "Version you get" });

    // Switching Beta -> Stable via the single Update channel switch invokes the downgrade guard in ReleaseRolloutCard.
    fireEvent.click(updateChannelGroup.querySelectorAll('[role="radio"]')[0]);
    expect(getPrefs().updateChannel).toBe("beta");
    expect(screen.getByTestId("downgrade-warning-banner")).toBeTruthy();

    // Confirming downgrade updates prefs.updateChannel to stable.
    fireEvent.click(screen.getByRole("button", { name: "Switch anyway" }));
    expect(getPrefs().updateChannel).toBe("stable");
    expect(screen.queryByTestId("downgrade-warning-banner")).toBeNull();

    // Check rollout button delegates to checkForUpdate.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    });
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });
});
