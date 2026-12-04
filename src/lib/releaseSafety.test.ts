import { describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import {
  buildOrgPolicyBadges,
  compareSemver,
  computeCanaryBucket,
  createUiHangWatchdog,
  DEFAULT_CANARY_BPS,
  evaluateCanaryEligibility,
  evaluateChannelDowngrade,
  invokeEvaluateReleaseRollout,
  invokePlanRemoteUpdate,
  normalizeVersion,
  sha256Bytes,
} from "./releaseSafety";

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("PRO-618 releaseSafety helpers", () => {
  it("computes standard FIPS 180-4 SHA-256 and deterministic 5% canary buckets", () => {
    // Known FIPS test vector for "abc"
    expect(toHex(sha256Bytes(new TextEncoder().encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );

    const b1 = computeCanaryBucket("device-alpha", "0.3.0");
    const b2 = computeCanaryBucket("device-alpha", "v0.3.0");
    expect(b1).toBe(b2);
    expect(b1).toBeGreaterThanOrEqual(0);
    expect(b1).toBeLessThan(10_000);

    // Verify ~5% distribution over 1000 installs.
    let inCanary = 0;
    for (let i = 0; i < 1000; i++) {
      if (computeCanaryBucket(`inst-${i}`, "0.3.0") < DEFAULT_CANARY_BPS) {
        inCanary++;
      }
    }
    expect(inCanary).toBeGreaterThanOrEqual(20);
    expect(inCanary).toBeLessThanOrEqual(85);
  });

  it("evaluates 5% canary cohort and 24h post-publish cooldown accurately", () => {
    let canaryId = "";
    let deferredId = "";
    for (let i = 0; i < 5000; i++) {
      const id = `desktop-${i}`;
      const bucket = computeCanaryBucket(id, "0.3.0");
      if (!canaryId && bucket < DEFAULT_CANARY_BPS) canaryId = id;
      if (!deferredId && bucket >= DEFAULT_CANARY_BPS) deferredId = id;
      if (canaryId && deferredId) break;
    }

    const publishedAt = "2026-12-01T00:00:00.000Z";
    const duringCooldown = "2026-12-01T10:00:00.000Z";
    const afterCooldown = "2026-12-02T01:00:00.000Z";

    const canaryRes = evaluateCanaryEligibility({
      installId: canaryId,
      targetVersion: "0.3.0",
      targetChannel: "stable",
      publishedAt,
      now: duringCooldown,
    });
    expect(canaryRes.eligible).toBe(true);
    expect(canaryRes.stage).toBe("canary");
    expect(canaryRes.inCanaryCohort).toBe(true);

    const deferredRes = evaluateCanaryEligibility({
      installId: deferredId,
      targetVersion: "0.3.0",
      targetChannel: "stable",
      publishedAt,
      now: duringCooldown,
    });
    expect(deferredRes.eligible).toBe(false);
    expect(deferredRes.stage).toBe("cooldown");
    expect(deferredRes.cooldownRemainingMs).toBe(14 * 3_600_000);

    const gaRes = evaluateCanaryEligibility({
      installId: deferredId,
      targetVersion: "0.3.0",
      targetChannel: "stable",
      publishedAt,
      now: afterCooldown,
    });
    expect(gaRes.eligible).toBe(true);
    expect(gaRes.stage).toBe("generalAvailability");
  });

  it("blocks beta -> stable downgrades unless user opts in with reset warning", () => {
    expect(compareSemver("0.3.0-beta.2", "0.3.0")).toBeLessThan(0);
    expect(compareSemver("0.3.0-beta.2", "0.2.45")).toBeGreaterThan(0);

    const blocked = evaluateChannelDowngrade({
      currentVersion: "0.3.0-beta.2",
      fromChannel: "beta",
      targetVersion: "0.2.45",
      toChannel: "stable",
    });
    expect(blocked.isDowngrade).toBe(true);
    expect(blocked.blocked).toBe(true);
    expect(blocked.resetWarning).toContain("resetting");

    const optedIn = evaluateChannelDowngrade({
      currentVersion: "0.3.0-beta.2",
      fromChannel: "beta",
      targetVersion: "0.2.45",
      toChannel: "stable",
      allowDowngradeWithReset: true,
    });
    expect(optedIn.isDowngrade).toBe(true);
    expect(optedIn.blocked).toBe(false);

    // Beta promoted to same stable version is an upgrade, not a downgrade.
    const promotion = evaluateChannelDowngrade({
      currentVersion: "0.3.0-beta.2",
      fromChannel: "beta",
      targetVersion: "0.3.0",
      toChannel: "stable",
    });
    expect(promotion.isDowngrade).toBe(false);
    expect(promotion.blocked).toBe(false);
  });

  it("builds org policy badges for pins, version bounds, channel restrictions, and active freezes", () => {
    const badges = buildOrgPolicyBadges(
      {
        pinnedVersion: "0.2.45",
        minVersion: "0.2.40",
        maxVersion: "0.2.50",
        allowedChannels: ["stable"],
        freezeWindows: [
          {
            id: "eoy",
            startAt: "2026-12-01T00:00:00.000Z",
            endAt: "2026-12-10T00:00:00.000Z",
            reason: "Holiday change freeze",
          },
          {
            id: "expired",
            startAt: "2026-11-01T00:00:00.000Z",
            endAt: "2026-11-02T00:00:00.000Z",
          },
        ],
      },
      "2026-12-03T12:00:00.000Z",
    );

    expect(badges.map((b) => b.kind)).toEqual(["pin", "bounds", "channel", "freeze"]);
    expect(badges[0].label).toBe("Pinned to v0.2.45");
    expect(badges[3].detail).toContain("Holiday change freeze");
  });

  it("detects main-thread stalls, respects sleep grace, and bounds the hang ring buffer", () => {
    let clock = 1_000;
    const detected: number[] = [];
    const watchdog = createUiHangWatchdog({
      pollIntervalMs: 1_000,
      stallThresholdMs: 5_000,
      cooldownMs: 10_000,
      maxEvents: 2,
      now: () => clock,
      onHang: (e) => detected.push(e.detectedAtMs),
    });

    watchdog.recordHeartbeat(1_000);
    expect(watchdog.poll(2_000)).toBeNull();
    expect(watchdog.poll(4_000)).toBeNull();

    // 5s stall triggers first hang event.
    const ev1 = watchdog.poll(6_000);
    expect(ev1?.stallDurationMs).toBe(5_000);
    expect(watchdog.getSnapshot().healthy).toBe(false);

    // Same stall is suppressed until heartbeat resumes.
    expect(watchdog.poll(7_000)).toBeNull();

    // Large sleep jump (> 3x pollIntervalMs) does not false-fire.
    expect(watchdog.poll(30_000)).toBeNull();

    // Resume and trigger two more stalls to verify bounded ring buffer of size 2.
    watchdog.recordHeartbeat(31_000);
    expect(watchdog.poll(31_000)).toBeNull();
    expect(watchdog.poll(32_000)).toBeNull();
    expect(watchdog.poll(34_000)).toBeNull();
    const ev2 = watchdog.poll(36_000);
    expect(ev2?.detectedAtMs).toBe(36_000);

    // Advance cleanly past cooldown with periodic heartbeats, then stall 5s.
    for (let t = 37_000; t <= 46_000; t += 1_000) {
      watchdog.recordHeartbeat(t);
      expect(watchdog.poll(t)).toBeNull();
    }
    expect(watchdog.poll(47_000)).toBeNull();
    expect(watchdog.poll(49_000)).toBeNull();
    const ev3 = watchdog.poll(51_000);
    expect(ev3?.detectedAtMs).toBe(51_000);

    expect(detected).toEqual([6_000, 36_000, 51_000]);
    const events = watchdog.getEvents();
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.detectedAtMs)).toEqual([36_000, 51_000]);
    expect(watchdog.getSnapshot().totalDetected).toBe(3);
  });

  it("forwards typed IPC requests to evaluate_release_rollout and plan_remote_update", async () => {
    invokeMock.mockResolvedValueOnce({ eligible: true });
    await invokeEvaluateReleaseRollout({
      installId: "inst-1",
      currentVersion: "0.2.45",
      currentChannel: "stable",
      targetVersion: "0.3.0",
      targetChannel: "stable",
      publishedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(invokeMock).toHaveBeenCalledWith(
      "evaluate_release_rollout",
      expect.objectContaining({ request: expect.objectContaining({ installId: "inst-1" }) }),
    );

    invokeMock.mockResolvedValueOnce({ prepared: { phase: "idle" }, applied: null });
    await invokePlanRemoteUpdate({
      prepare: {
        rollout: {
          installId: "inst-1",
          currentVersion: "0.2.45",
          currentChannel: "stable",
          targetVersion: "0.3.0",
          targetChannel: "stable",
          publishedAt: "2026-12-01T00:00:00.000Z",
        },
        requestedByDevice: "iphone-16",
        payloadBytes: [1, 2, 3],
        signature: {
          sha256Hex: "a".repeat(64),
          ed25519PublicKey: "pk",
          ed25519SignatureBase64: "sig",
        },
      },
      activeTurns: 0,
      applyImmediately: true,
    });
    expect(invokeMock).toHaveBeenCalledWith(
      "plan_remote_update",
      expect.objectContaining({ request: expect.objectContaining({ applyImmediately: true }) }),
    );
  });

  it("coerces non-string version and installId inputs safely without throwing", () => {
    expect(normalizeVersion(" v0.2.47 ")).toBe("0.2.47");
    expect(normalizeVersion(14 as unknown as string)).toBe("14");
    expect(normalizeVersion(null as unknown as string)).toBe("");
    expect(normalizeVersion(undefined as unknown as string)).toBe("");
    expect(() =>
      computeCanaryBucket(42 as unknown as string, 14 as unknown as string),
    ).not.toThrow();
  });
});
