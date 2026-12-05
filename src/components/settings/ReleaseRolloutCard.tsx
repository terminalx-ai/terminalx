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
  /** Whether to render the inline Stable/Beta channel selector inside this card (default true). */
  showChannelSwitch?: boolean;
  /** Optional externally-managed downgrade channel awaiting confirmation (when channel switch lives outside the card). */
  pendingDowngradeChannel?: ReleaseChannel | null;
  /** Called when the user cancels an externally-managed downgrade confirmation. */
  onCancelDowngrade?: () => void;
  className?: string;
}

const BADGE_TONE_CLASSES: Record<OrgPolicyBadgeTone, string> = {
  neutral: "border-pill-neutral-border bg-pill-neutral-bg text-pill-neutral-fg",
  accent: "border-pill-working-border bg-pill-working-bg text-pill-working-fg",
  warning: "border-pill-waiting-border bg-pill-waiting-bg text-pill-waiting-fg",
  danger: "border-pill-error-border bg-pill-error-bg text-pill-error-fg",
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
  showChannelSwitch = true,
  pendingDowngradeChannel: externalPendingDowngradeChannel,
  onCancelDowngrade,
  className,
}: ReleaseRolloutCardProps) {
  const [internalPendingDowngradeChannel, setInternalPendingDowngradeChannel] =
    useState<ReleaseChannel | null>(null);
  const pendingDowngradeChannel =
    externalPendingDowngradeChannel !== undefined
      ? externalPendingDowngradeChannel
      : internalPendingDowngradeChannel;
  const clearPendingDowngrade = () => {
    setInternalPendingDowngradeChannel(null);
    onCancelDowngrade?.();
  };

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
      setInternalPendingDowngradeChannel(nextChannel);
      return;
    }
    clearPendingDowngrade();
    onChannelChange?.(nextChannel, { allowDowngradeWithReset: false });
  };

  const confirmDowngrade = () => {
    if (!pendingDowngradeChannel) return;
    const chosen = pendingDowngradeChannel;
    clearPendingDowngrade();
    onChannelChange?.(chosen, { allowDowngradeWithReset: true });
  };

  const normalizedCurrent = normalizeVersion(currentVersion);
  const normalizedTarget = normalizeVersion(effectiveTargetVersion);

  return (
    <section
      aria-label="Release rollout and update safety"
      data-testid="release-rollout-card"
      className={cn(
        "flex flex-col gap-3.5 rounded-xl border border-hairline bg-veil-card/40 p-4 text-xs text-foreground",
        className,
      )}
    >
      {/* Header: Current Version, Channel Selector & Refresh */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium tracking-[-0.01em] text-foreground">
              Release Rollout &amp; Safety
            </h3>
            <span
              data-testid="release-current-version"
              className={cn(
                "tx-status-pill text-2xs tabular-nums",
                currentChannel === "beta" ? "tx-pill-working" : "tx-pill-neutral",
              )}
            >
              v{normalizedCurrent} · {currentChannel === "beta" ? "Beta" : "Stable"}
            </span>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Deterministic 5% canary gating, org update policies, and 2-phase remote desktop updates.
          </p>
        </div>

        {(showChannelSwitch || onCheckRollout) && (
          <div className="flex flex-wrap items-center gap-2">
            {showChannelSwitch && (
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
            )}
            {onCheckRollout && (
              <Button
                size="sm"
                variant={showChannelSwitch ? "outline" : "ghost"}
                className={
                  showChannelSwitch
                    ? "rounded-full border-border-control bg-background/75 hover:bg-surface-hover"
                    : "h-7 rounded-full px-2.5 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                }
                onClick={onCheckRollout}
              >
                <RefreshCw className="size-3.5" />
                Check rollout
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Downgrade Guard Confirmation Banner */}
      {pendingDowngradeCheck?.isDowngrade && pendingDowngradeCheck.resetWarning && (
        <div
          role="alert"
          data-testid="downgrade-warning-banner"
          className="flex flex-col gap-2.5 rounded-control border border-pill-error-border bg-pill-error-bg p-3 text-xs"
        >
          <div className="flex items-start gap-2.5">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-pill-error-fg" />
            <div className="min-w-0">
              <div className="font-medium text-pill-error-fg">
                Downgrade blocked until confirmed
              </div>
              <p className="mt-0.5 leading-relaxed text-foreground">
                {pendingDowngradeCheck.resetWarning}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              className="rounded-full border-border-control bg-background/80 hover:bg-surface-hover"
              onClick={clearPendingDowngrade}
            >
              Keep {currentChannel === "beta" ? "Beta" : "Stable"}
            </Button>
            <Button size="sm" variant="destructive" className="rounded-full" onClick={confirmDowngrade}>
              Switch anyway (acknowledge reset risk)
            </Button>
          </div>
        </div>
      )}

      {/* Org Update Policy Badges & Freeze Notice */}
      {orgBadges.length > 0 && (
        <div
          data-testid="org-policy-section"
          className="flex flex-col gap-2 rounded-control border border-border-subtle bg-background/75 px-3 py-2.5"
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
              className="flex items-start gap-2 text-xs leading-relaxed text-pill-error-fg"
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
          className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle bg-background/75 px-3 py-2.5"
        >
          <div className="flex min-w-0 items-start gap-2.5">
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
                <Chip data-testid="canary-bucket-chip" className="tabular-nums">
                  Bucket {canary.bucket} / {canary.thresholdBps} bps
                </Chip>
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{canary.reason}</p>
            </div>
          </div>
        </div>
      )}

      {/* 2-Phase Mobile-Triggered Remote Update Status */}
      {remoteUpdate && (
        <div
          role="status"
          data-testid="remote-update-status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-control border border-border-subtle bg-background/75 px-3 py-2.5"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <Smartphone className="mt-0.5 size-4 shrink-0 text-accent" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <span>Mobile-triggered remote update</span>
                <RemotePhaseChip phase={remoteUpdate} />
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {describeRemoteUpdatePhase(remoteUpdate)}
              </p>
            </div>
          </div>

          {onApplyRemoteUpdate &&
            (remoteUpdate.phase === "prepared" || remoteUpdate.phase === "readyToApply") && (
              <Button
                size="sm"
                className="rounded-full"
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
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5 text-xs text-muted-foreground"
        >
          <div className="flex items-center gap-2">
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
          <span className="tabular-nums">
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
      return <span className="tx-status-pill tx-pill-neutral text-2xs">Idle</span>;
    case "prepared":
      return (
        <span className="tx-status-pill tx-pill-working text-2xs">
          Phase 1 Verified (Ed25519 + SHA-256)
        </span>
      );
    case "draining":
      return (
        <span className="tx-status-pill tx-pill-waiting text-2xs">
          Draining {phase.activeTurns} active turn{phase.activeTurns === 1 ? "" : "s"}
        </span>
      );
    case "readyToApply":
      return (
        <span className="tx-status-pill tx-pill-success text-2xs">
          Phase 2 Ready to Apply
        </span>
      );
    case "rejected":
      return (
        <span className="tx-status-pill tx-pill-error text-2xs">
          Rejected
        </span>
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
