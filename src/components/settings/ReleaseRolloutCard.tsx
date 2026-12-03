/**
 * Release Rollout, Org Policy & 2-Phase Remote Update Card (PRO-618).
 *
 * Displays:
 * - Current release channel (`Stable` / `Beta`) with explicit downgrade guard & reset warning
 * - Deterministic 5% SHA-256 canary cohort & 24h post-publish cooldown status
 * - Organization update policy badges (pinned version, version bounds, channel lock, freeze window)
 * - 2-phase mobile-triggered remote desktop update status (`Idle` / `Prepared` / `Draining` / `ReadyToApply` / `Rejected`)
 * - Compact UI hang watchdog health indicator
 */
import { useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Clock,
  Lock,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  TriangleAlert,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Segmented } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import {
  buildOrgPolicyBadges,
  evaluateCanaryEligibility,
  evaluateChannelDowngrade,
  formatRemainingDuration,
  normalizeVersion,
  type OrgPolicyBadgeTone,
  type OrgUpdatePolicy,
  type ReleaseChannel,
  type RemoteUpdatePhase,
  type UiHangWatchdogSnapshot,
} from "@/lib/releaseSafety";

export interface ReleaseRolloutCardProps {
  installId: string;
  currentVersion: string;
  currentChannel: ReleaseChannel;
  /** Latest available version on the selected/target channel (defaults to `currentVersion`). */
  targetVersion?: string;
  /** Target channel when evaluating a pending release (defaults to `currentChannel`). */
  targetChannel?: ReleaseChannel;
  /** Optional stable target version used to evaluate `Beta -> Stable` channel switches. */
  stableVersion?: string;
  /** ISO-8601 timestamp when `targetVersion` was published. */
  publishedAt?: string;
  /** Optional clock override for deterministic rendering and tests. */
  now?: string | Date;
  orgPolicy?: OrgUpdatePolicy | null;
  remoteUpdate?: RemoteUpdatePhase | null;
  watchdog?: UiHangWatchdogSnapshot | null;
  /** Called when the user switches channel (after confirming downgrade opt-in if needed). */
  onChannelChange?: (nextChannel: ReleaseChannel, options: { allowDowngradeWithReset: boolean }) => void;
  /** Called when the user clicks to apply a prepared/ready remote update. */
  onApplyRemoteUpdate?: (token: string) => void;
  /** Called when the user clicks to manually check/refresh rollout status. */
  onCheckRollout?: () => void;
  className?: string;
}

const BADGE_TONE_CLASSES: Record<OrgPolicyBadgeTone, string> = {
  neutral: "border-hairline bg-well text-muted-foreground",
  accent: "border-accent/30 bg-accent/10 text-accent",
  warning: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  danger: "border-destructive/30 bg-destructive/10 text-destructive",
};

export function ReleaseRolloutCard({
  installId,
  currentVersion,
  currentChannel,
  targetVersion,
  targetChannel,
  stableVersion,
  publishedAt,
  now,
  orgPolicy,
  remoteUpdate,
  watchdog,
  onChannelChange,
  onApplyRemoteUpdate,
  onCheckRollout,
  className,
}: ReleaseRolloutCardProps) {
  const [pendingDowngradeChannel, setPendingDowngradeChannel] = useState<ReleaseChannel | null>(
    null,
  );

  const effectiveTargetVersion = targetVersion ?? currentVersion;
  const effectiveTargetChannel = targetChannel ?? currentChannel;
  const effectiveNow = now ?? new Date();

  const orgBadges = useMemo(
    () => buildOrgPolicyBadges(orgPolicy, effectiveNow),
    [orgPolicy, effectiveNow],
  );
  const activeFreezeBadge = orgBadges.find((b) => b.kind === "freeze") ?? null;

  const allowedChannels = orgPolicy?.allowedChannels ?? [];
  const isChannelRestricted = (ch: ReleaseChannel) =>
    allowedChannels.length > 0 && !allowedChannels.includes(ch);

  const canary = useMemo(() => {
    if (!publishedAt) return null;
    return evaluateCanaryEligibility({
      installId,
      targetVersion: effectiveTargetVersion,
      targetChannel: effectiveTargetChannel,
      publishedAt,
      now: effectiveNow,
      canaryThresholdBps: orgPolicy?.canaryPercentageBps ?? undefined,
      cooldownHours: orgPolicy?.postPublishCooldownHours ?? undefined,
    });
  }, [
    installId,
    effectiveTargetVersion,
    effectiveTargetChannel,
    publishedAt,
    effectiveNow,
    orgPolicy?.canaryPercentageBps,
    orgPolicy?.postPublishCooldownHours,
  ]);

  const pendingDowngradeCheck = useMemo(() => {
    if (!pendingDowngradeChannel) return null;
    const candidateTarget =
      pendingDowngradeChannel === "stable"
        ? (stableVersion ?? targetVersion ?? currentVersion)
        : (targetVersion ?? currentVersion);
    return evaluateChannelDowngrade({
      currentVersion,
      fromChannel: currentChannel,
      targetVersion: candidateTarget,
      toChannel: pendingDowngradeChannel,
      allowDowngradeWithReset: false,
    });
  }, [pendingDowngradeChannel, stableVersion, targetVersion, currentVersion, currentChannel]);

  const handleChannelSelect = (nextChannel: ReleaseChannel) => {
    if (nextChannel === currentChannel || isChannelRestricted(nextChannel)) return;
    const candidateTarget =
      nextChannel === "stable"
        ? (stableVersion ?? targetVersion ?? currentVersion)
        : (targetVersion ?? currentVersion);
    const guard = evaluateChannelDowngrade({
      currentVersion,
      fromChannel: currentChannel,
      targetVersion: candidateTarget,
      toChannel: nextChannel,
      allowDowngradeWithReset: false,
    });
    if (guard.isDowngrade && guard.blocked) {
      setPendingDowngradeChannel(nextChannel);
      return;
    }
    setPendingDowngradeChannel(null);
    onChannelChange?.(nextChannel, { allowDowngradeWithReset: false });
  };

  const confirmDowngrade = () => {
    if (!pendingDowngradeChannel) return;
    const chosen = pendingDowngradeChannel;
    setPendingDowngradeChannel(null);
    onChannelChange?.(chosen, { allowDowngradeWithReset: true });
  };

  const normalizedCurrent = normalizeVersion(currentVersion);
  const normalizedTarget = normalizeVersion(effectiveTargetVersion);

  return (
    <section
      aria-label="Release rollout and update safety"
      data-testid="release-rollout-card"
      className={cn(
        "flex flex-col gap-3 rounded-lg border border-hairline bg-well p-3.5 text-xs text-foreground",
        className,
      )}
    >
      {/* Header: Current Version, Channel Selector & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">Release Rollout &amp; Safety</h3>
            <Chip data-testid="release-current-version">
              v{normalizedCurrent} · {currentChannel === "beta" ? "Beta" : "Stable"}
            </Chip>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Deterministic 5% canary gating, org update policies, and 2-phase remote desktop updates.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Segmented<ReleaseChannel>
            aria-label="Release channel"
            value={currentChannel}
            onChange={handleChannelSelect}
            options={[
              {
                value: "stable",
                label: "Stable",
                disabled: isChannelRestricted("stable"),
              },
              {
                value: "beta",
                label: "Beta",
                disabled: isChannelRestricted("beta"),
              },
            ]}
          />
          {onCheckRollout && (
            <Button size="sm" variant="outline" onClick={onCheckRollout}>
              <RefreshCw className="size-3.5" />
              Check rollout
            </Button>
          )}
        </div>
      </div>

      {/* Downgrade Guard Confirmation Banner */}
      {pendingDowngradeCheck?.isDowngrade && pendingDowngradeCheck.resetWarning && (
        <div
          role="alert"
          data-testid="downgrade-warning-banner"
          className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs"
        >
          <div className="flex items-start gap-2">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="min-w-0">
              <div className="font-medium text-destructive">
                Downgrade blocked until confirmed
              </div>
              <p className="mt-0.5 text-foreground">{pendingDowngradeCheck.resetWarning}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setPendingDowngradeChannel(null)}
            >
              Keep {currentChannel === "beta" ? "Beta" : "Stable"}
            </Button>
            <Button size="sm" variant="destructive" onClick={confirmDowngrade}>
              Switch anyway (acknowledge reset risk)
            </Button>
          </div>
        </div>
      )}

      {/* Org Update Policy Badges & Freeze Notice */}
      {orgBadges.length > 0 && (
        <div
          data-testid="org-policy-section"
          className="flex flex-col gap-2 rounded-md border border-hairline bg-background/60 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <Lock className="size-3.5 text-muted-foreground" />
            <span className="font-medium text-foreground">Organization policy</span>
            {orgBadges.map((badge) => (
              <Chip
                key={badge.id}
                data-testid={`org-badge-${badge.kind}`}
                title={badge.detail}
                className={BADGE_TONE_CLASSES[badge.tone]}
              >
                {badge.label}
              </Chip>
            ))}
          </div>
          {activeFreezeBadge && (
            <div
              role="alert"
              data-testid="org-freeze-notice"
              className="flex items-start gap-2 text-xs text-destructive"
            >
              <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{activeFreezeBadge.detail}</span>
            </div>
          )}
        </div>
      )}

      {/* Deterministic Canary Rollout Status */}
      {canary && (
        <div
          role="status"
          data-testid="canary-status-row"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-background/60 p-2.5"
        >
          <div className="flex min-w-0 items-start gap-2">
            {canary.eligible ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-add" />
            ) : (
              <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <span>
                  Target v{normalizedTarget} ·{" "}
                  {canary.stage === "canary"
                    ? `${canary.canaryPercent.toFixed(0)}% Canary Cohort`
                    : canary.stage === "cooldown"
                      ? `24h Cooldown (${formatRemainingDuration(canary.cooldownRemainingMs)} left)`
                      : canary.stage === "bypassed"
                        ? "Immediate Channel"
                        : "General Availability"}
                </span>
                <Chip data-testid="canary-bucket-chip">
                  Bucket {canary.bucket} / {canary.thresholdBps} bps
                </Chip>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">{canary.reason}</p>
            </div>
          </div>
        </div>
      )}

      {/* 2-Phase Mobile-Triggered Remote Update Status */}
      {remoteUpdate && (
        <div
          role="status"
          data-testid="remote-update-status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-background/60 p-2.5"
        >
          <div className="flex min-w-0 items-start gap-2">
            <Smartphone className="mt-0.5 size-4 shrink-0 text-accent" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <span>Mobile-triggered remote update</span>
                <RemotePhaseChip phase={remoteUpdate} />
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {describeRemoteUpdatePhase(remoteUpdate)}
              </p>
            </div>
          </div>

          {onApplyRemoteUpdate &&
            (remoteUpdate.phase === "prepared" || remoteUpdate.phase === "readyToApply") && (
              <Button
                size="sm"
                onClick={() => onApplyRemoteUpdate(remoteUpdate.token)}
              >
                {remoteUpdate.phase === "readyToApply" ? "Apply & restart" : "Prepare apply"}
              </Button>
            )}
        </div>
      )}

      {/* UI Hang Watchdog Telemetry Footer */}
      {watchdog && (
        <div
          data-testid="watchdog-status-row"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2 text-xs text-muted-foreground"
        >
          <div className="flex items-center gap-1.5">
            <Activity
              className={cn(
                "size-3.5",
                watchdog.healthy ? "text-add" : "text-destructive",
              )}
            />
            <span>
              UI hang watchdog:{" "}
              <strong className="font-medium text-foreground">
                {watchdog.healthy ? "Healthy" : "Stall detected"}
              </strong>
            </span>
          </div>
          <span>
            {watchdog.totalDetected === 0
              ? "0 stalls recorded"
              : `${watchdog.totalDetected} stall${watchdog.totalDetected === 1 ? "" : "s"} recorded (ring buffer: ${watchdog.recentEvents.length})`}
          </span>
        </div>
      )}
    </section>
  );
}

function RemotePhaseChip({ phase }: { phase: RemoteUpdatePhase }) {
  switch (phase.phase) {
    case "idle":
      return <Chip>Idle</Chip>;
    case "prepared":
      return (
        <Chip className="border-accent/30 bg-accent/10 text-accent">
          Phase 1 Verified (Ed25519 + SHA-256)
        </Chip>
      );
    case "draining":
      return (
        <Chip className="border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400">
          Draining {phase.activeTurns} active turn{phase.activeTurns === 1 ? "" : "s"}
        </Chip>
      );
    case "readyToApply":
      return (
        <Chip className="border-add/30 bg-add/10 text-add">
          Phase 2 Ready to Apply
        </Chip>
      );
    case "rejected":
      return (
        <Chip className="border-destructive/30 bg-destructive/10 text-destructive">
          Rejected
        </Chip>
      );
  }
}

function describeRemoteUpdatePhase(phase: RemoteUpdatePhase): string {
  switch (phase.phase) {
    case "idle":
      return "No remote desktop update requested from paired mobile devices.";
    case "prepared":
      return `v${normalizeVersion(phase.targetVersion)} verified for ${phase.requestedByDevice} (SHA-256 ${phase.sha256Hex.slice(0, 12)}…).`;
    case "draining":
      return `Waiting for ${phase.activeTurns} running agent turn${phase.activeTurns === 1 ? "" : "s"} to finish before restarting to v${normalizeVersion(phase.targetVersion)}.`;
    case "readyToApply":
      return `Restart state persisted for v${normalizeVersion(phase.targetVersion)}; ready to apply cleanly.`;
    case "rejected":
      return phase.reason;
  }
}
