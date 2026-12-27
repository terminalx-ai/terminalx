import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeCanaryBucket, DEFAULT_CANARY_BPS } from "@/lib/releaseSafety";
import { ReleaseRolloutCard } from "./ReleaseRolloutCard";

afterEach(() => {
  cleanup();
});

function findInstallId(version: string, wantInCanary: boolean): string {
  for (let i = 0; i < 5000; i++) {
    const id = `card-install-${i}`;
    if ((computeCanaryBucket(id, version) < DEFAULT_CANARY_BPS) === wantInCanary) {
      return id;
    }
  }
  throw new Error("could not find matching install id");
}

describe("PRO-618 ReleaseRolloutCard", () => {
  it("renders current channel, canary cooldown status, org policy badges/freeze notice, and 2-phase remote update status", () => {
    const deferredId = findInstallId("0.3.0", false);
    const onApply = vi.fn();

    render(
      <ReleaseRolloutCard
        installId={deferredId}
        currentVersion="0.2.45"
        currentChannel="stable"
        targetVersion="0.3.0"
        targetChannel="stable"
        publishedAt="2026-12-03T00:00:00.000Z"
        now="2026-12-03T10:00:00.000Z"
        orgPolicy={{
          pinnedVersion: "0.2.45",
          allowedChannels: ["stable"],
          freezeWindows: [
            {
              id: "freeze-1",
              startAt: "2026-12-01T00:00:00.000Z",
              endAt: "2026-12-05T00:00:00.000Z",
              reason: "Release freeze during launch week",
            },
          ],
        }}
        remoteUpdate={{
          phase: "readyToApply",
          token: "tok-ready-1",
          targetVersion: "0.3.0",
          committedAt: "2026-12-03T10:00:00.000Z",
          persistedState: {
            token: "tok-ready-1",
            previousVersion: "0.2.45",
            targetVersion: "0.3.0",
            targetChannel: "stable",
            sha256Hex: "a".repeat(64),
            requestedByDevice: "iphone-16",
            activeTurnsAtApply: 0,
            forcedAfterDrainTimeout: false,
            persistedAt: "2026-12-03T10:00:00.000Z",
          },
        }}
        watchdog={{
          running: true,
          healthy: true,
          totalDetected: 0,
          recentEvents: [],
          lastHeartbeatMs: 1000,
        }}
        onApplyRemoteUpdate={onApply}
      />,
    );

    expect(screen.getByTestId("release-current-version").textContent).toContain("v0.2.45 · Stable");
    expect(screen.getByTestId("org-badge-pin").textContent).toBe("Pinned to v0.2.45");
    expect(screen.getByTestId("org-freeze-notice").textContent).toContain(
      "Release freeze during launch week",
    );
    expect(screen.getByTestId("canary-status-row").textContent).toContain("Held for a day (14h left)");
    expect(screen.getByTestId("remote-update-status").textContent).toContain(
      "Ready to install",
    );
    expect(screen.getByTestId("watchdog-status-row").textContent).toContain("The window answers: yes");

    fireEvent.click(screen.getByRole("button", { name: "Install and restart" }));
    expect(onApply).toHaveBeenCalledWith("tok-ready-1");
  });

  it("blocks Beta -> Stable downgrade until user confirms the reset warning", () => {
    const onChannelChange = vi.fn();

    render(
      <ReleaseRolloutCard
        installId="inst-beta"
        currentVersion="0.3.0-beta.2"
        currentChannel="beta"
        stableVersion="0.2.45"
        onChannelChange={onChannelChange}
      />,
    );

    // Click Stable on the Segmented control -> blocked with reset warning, not switched yet.
    fireEvent.click(screen.getByRole("radio", { name: "Stable" }));
    expect(onChannelChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("downgrade-warning-banner").textContent).toContain(
      "resetting local workspace caches",
    );

    // Confirm downgrade opt-in -> invokes callback with allowDowngradeWithReset: true.
    fireEvent.click(
      screen.getByRole("button", { name: "Switch anyway" }),
    );
    expect(onChannelChange).toHaveBeenCalledWith("stable", {
      allowDowngradeWithReset: true,
    });
    expect(screen.queryByTestId("downgrade-warning-banner")).toBeNull();
  });

  it("shows 5% canary cohort eligibility and draining remote update turns", () => {
    const canaryId = findInstallId("0.3.0", true);

    render(
      <ReleaseRolloutCard
        installId={canaryId}
        currentVersion="0.2.45"
        currentChannel="stable"
        targetVersion="0.3.0"
        targetChannel="stable"
        publishedAt="2026-12-03T00:00:00.000Z"
        now="2026-12-03T02:00:00.000Z"
        remoteUpdate={{
          phase: "draining",
          token: "tok-drain",
          previousVersion: "0.2.45",
          targetVersion: "0.3.0",
          targetChannel: "stable",
          sha256Hex: "b".repeat(64),
          requestedByDevice: "iphone-16",
          activeTurns: 3,
          drainDeadline: "2026-12-03T02:05:00.000Z",
        }}
      />,
    );

    expect(screen.getByTestId("canary-status-row").textContent).toContain("You are among the first 5% to get it");
    expect(screen.getByTestId("remote-update-status").textContent).toContain(
      "Waiting for 3 turns",
    );
  });
});
