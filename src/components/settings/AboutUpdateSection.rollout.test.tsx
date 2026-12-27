import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeCanaryBucket } from "@/lib/releaseSafety";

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
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "0.3.0") }));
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

function findInstallIdForBucket(version: string, predicate: (bucket: number) => boolean): string {
  for (let i = 0; i < 5000; i += 1) {
    const candidate = `install-test-${i}`;
    if (predicate(computeCanaryBucket(candidate, version))) {
      return candidate;
    }
  }
  throw new Error("Could not find matching install ID");
}

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.check.mockReset().mockResolvedValue(null);
  mocks.relaunch.mockReset().mockResolvedValue(undefined);
  mocks.runtimeWork.mockReset().mockResolvedValue({ epoch: "e1", work: [], readAt: 1000 });
  mocks.planUpdate.mockReset().mockResolvedValue({});
  mocks.handOverInstalled.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PRO-618 ReleaseRolloutCard mounting and updates.ts canary/downgrade guard", () => {
  it("mounts ReleaseRolloutCard in AboutUpdatesSection wired to evaluate_release_rollout, plan_remote_update, and UI hang watchdog", async () => {
    vi.resetModules();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "evaluate_release_rollout") {
        return {
          eligible: true,
          canaryBucket: 120,
          canaryThresholdBps: 500,
          cooldownHours: 24,
          cooldownEndsAt: "2026-12-05T00:00:00Z",
          outcome: { decision: "upToDate", reason: "Already running latest build." },
        };
      }
      if (cmd === "plan_remote_update") {
        return {
          prepared: {
            phase: "prepared",
            token: "tok-123",
            previousVersion: "0.3.0",
            targetVersion: "0.3.1",
            targetChannel: "stable",
            sha256Hex: "abcdef1234567890",
            requestedByDevice: "iPhone 16 Pro",
            preparedAt: "2026-12-04T06:00:00Z",
          },
          applied: {
            phase: "readyToApply",
            token: "tok-123",
            targetVersion: "0.3.1",
            persistedState: {
              token: "tok-123",
              previousVersion: "0.3.0",
              targetVersion: "0.3.1",
              targetChannel: "stable",
              sha256Hex: "abcdef1234567890",
              requestedByDevice: "iPhone 16 Pro",
              activeTurnsAtApply: 0,
              forcedAfterDrainTimeout: false,
              persistedAt: "2026-12-04T06:05:00Z",
            },
            committedAt: "2026-12-04T06:05:00Z",
          },
        };
      }
      return undefined;
    });

    const { AboutUpdatesSection } = await import("./AboutUpdateSection");
    const { setRemoteUpdatePhase } = await import("@/lib/updates");

    render(<AboutUpdatesSection version="0.3.0" />);

    expect(screen.getByTestId("release-rollout-card")).toBeTruthy();
    expect(screen.getByTestId("watchdog-status-row").textContent).toContain("The window answers: yes");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "evaluate_release_rollout",
        expect.objectContaining({
          request: expect.objectContaining({
            currentVersion: "0.3.0",
            manualCheck: true,
          }),
        }),
      );
    });

    // Simulate a prepared 2-phase mobile remote update and trigger Phase 2 apply.
    await act(async () => {
      setRemoteUpdatePhase({
        phase: "prepared",
        token: "tok-123",
        previousVersion: "0.3.0",
        targetVersion: "0.3.1",
        targetChannel: "stable",
        sha256Hex: "abcdef1234567890",
        requestedByDevice: "iPhone 16 Pro",
        preparedAt: "2026-12-04T06:00:00Z",
      });
    });

    expect(screen.getByTestId("remote-update-status").textContent).toContain("Downloaded and checked");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Get it ready" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "plan_remote_update",
        expect.objectContaining({
          request: expect.objectContaining({ applyImmediately: true }),
        }),
      );
      expect(screen.getByTestId("remote-update-status").textContent).toContain(
        "Ready to install",
      );
    });
  });

  it("defers background updates during 24h canary cooldown for non-canary installs and guards beta->stable downgrades", async () => {
    vi.resetModules();
    const targetVersion = "0.4.0";
    const nonCanaryId = findInstallIdForBucket(targetVersion, (bucket) => bucket >= 500);
    localStorage.setItem("raccoon.update.installId", nonCanaryId);

    const recentPublish = new Date(Date.now() - 2 * 3_600_000).toISOString();
    mocks.check.mockResolvedValue({
      version: targetVersion,
      date: recentPublish,
      downloadAndInstall: vi.fn(),
    });

    const updates = await import("@/lib/updates");
    const prefs = await import("@/lib/prefs");

    // Background (quiet) check is deferred by the 24h canary cooldown.
    const quietState = await updates.checkForUpdate({ quiet: true, currentVersion: "0.3.9" });
    expect(quietState.kind).toBe("idle");
    expect(updates.getDeferredRolloutReason()).toContain("24h post-publish cooldown");

    // Manual check bypasses staged rollout cooldown.
    const manualState = await updates.checkForUpdate({ quiet: false, currentVersion: "0.3.9" });
    expect(manualState.kind).toBe("available");

    // Downgrade guard blocks beta -> stable channel switch unless reset risk is acknowledged.
    prefs.setPrefs({ updateChannel: "beta" });
    const blocked = updates.switchUpdateChannel("stable", {
      currentVersion: "0.5.0-beta.1",
      targetVersion: "0.4.0",
      allowDowngradeWithReset: false,
    });
    expect(blocked.changed).toBe(false);
    expect(blocked.downgrade?.blocked).toBe(true);
    expect(prefs.getPrefs().updateChannel).toBe("beta");

    const allowed = updates.switchUpdateChannel("stable", {
      currentVersion: "0.5.0-beta.1",
      targetVersion: "0.4.0",
      allowDowngradeWithReset: true,
    });
    expect(allowed.changed).toBe(true);
    expect(prefs.getPrefs().updateChannel).toBe("stable");
  });
});
