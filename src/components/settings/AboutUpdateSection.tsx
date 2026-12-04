import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ExternalLink, Loader2, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { RegisteredSetting } from "./settingsRegistry";
import { RestartWhenIdleRow } from "./GeneralBehaviorSettings";
import { ReleaseRolloutCard } from "./ReleaseRolloutCard";
import { usePrefs } from "@/lib/prefs";
import {
  checkForUpdate,
  evaluateDesktopRollout,
  getOrCreateInstallId,
  installUpdate,
  planDesktopRemoteUpdate,
  retryUpdateInstall,
  switchUpdateChannel,
  useUpdate,
} from "@/lib/updates";
import {
  createUiHangWatchdog,
  evaluateChannelDowngrade,
  type OrgUpdatePolicy,
  type ReleaseChannel,
  type RemoteUpdatePlanRequest,
  type UiHangWatchdog,
} from "@/lib/releaseSafety";
import { openManualDownload } from "@/lib/updateErrors";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { repoFile } from "@/lib/repo";
import { openSendFeedback } from "@/lib/localDiagnostics";

function useUiHangWatchdog() {
  const watchdogRef = useRef<UiHangWatchdog | null>(null);
  if (!watchdogRef.current) {
    watchdogRef.current = createUiHangWatchdog();
  }
  const watchdog = watchdogRef.current;

  useEffect(() => {
    watchdog.start();
    return () => {
      watchdog.stop();
    };
  }, [watchdog]);

  const subscribe = useCallback(
    (listener: () => void) => watchdog.subscribe(listener),
    [watchdog],
  );

  return useSyncExternalStore(
    subscribe,
    watchdog.getSnapshot,
    watchdog.getSnapshot,
  );
}

/**
 * Updates and Help rows for Settings → About (PRO-304 / PRO-618).
 *
 * Shows a "Checking…" state on the check control, surfaces failed installs with
 * "Last install didn't finish · still on <version>" alongside "Download from
 * terminalx.ai" and "Install and relaunch", exposes "Restart to update when idle",
 * mounts the PRO-618 ReleaseRolloutCard (canary gating, downgrade guard, 2-phase
 * remote update status, UI hang watchdog), and groups Documentation, Send feedback,
 * and Diagnostics under Help.
 */
export function AboutUpdatesSection({
  version,
  orgPolicy = null,
  stableVersion,
  remoteUpdatePlan,
}: {
  version: string;
  orgPolicy?: OrgUpdatePolicy | null;
  stableVersion?: string;
  remoteUpdatePlan?: RemoteUpdatePlanRequest | null;
}) {
  const prefs = usePrefs();
  const {
    state,
    lastFailure,
    lastInstallFailure,
    retryableVersion,
    remoteUpdatePhase,
  } = useUpdate();
  const watchdog = useUiHangWatchdog();
  const installId = useMemo(() => getOrCreateInstallId(), []);
  const checking = state.kind === "checking";
  const installing = state.kind === "installing";
  const availableVersion = state.kind === "available"
    ? state.update.version
    : (lastInstallFailure?.targetVersion ?? retryableVersion);
  const availablePublishedAt = state.kind === "available"
    ? ((state.update as { publishedAt?: string; date?: string }).publishedAt
      ?? (state.update as { date?: string }).date)
    : undefined;
  const showFailedInstall = Boolean(lastInstallFailure && !installing && state.kind !== "choosing");
  const showFailedDownload = Boolean(state.kind === "error" && lastFailure?.stage === "download" && !showFailedInstall);
  const effectiveCurrentVersion = version || "0.0.0";
  const [pendingDowngradeChannel, setPendingDowngradeChannel] = useState<ReleaseChannel | null>(null);
  const allowedChannels = orgPolicy?.allowedChannels ?? [];
  const isChannelRestricted = useCallback(
    (ch: ReleaseChannel) => allowedChannels.length > 0 && !allowedChannels.includes(ch),
    [allowedChannels],
  );

  const handleChannelChange = useCallback(
    (nextChannel: ReleaseChannel, options?: { allowDowngradeWithReset?: boolean }) => {
      if (nextChannel === prefs.updateChannel || isChannelRestricted(nextChannel)) return;
      const candidateTarget =
        nextChannel === "stable"
          ? (stableVersion ?? availableVersion ?? effectiveCurrentVersion)
          : (availableVersion ?? effectiveCurrentVersion);
      if (!options?.allowDowngradeWithReset) {
        const guard = evaluateChannelDowngrade({
          currentVersion: effectiveCurrentVersion,
          fromChannel: prefs.updateChannel,
          targetVersion: candidateTarget,
          toChannel: nextChannel,
          allowDowngradeWithReset: false,
        });
        if (guard.isDowngrade && guard.blocked) {
          setPendingDowngradeChannel(nextChannel);
          return;
        }
      }
      setPendingDowngradeChannel(null);
      switchUpdateChannel(nextChannel, {
        currentVersion: version || undefined,
        targetVersion: nextChannel === "stable" ? (stableVersion ?? availableVersion ?? undefined) : (availableVersion ?? undefined),
        allowDowngradeWithReset: options?.allowDowngradeWithReset ?? false,
      });
    },
    [prefs.updateChannel, isChannelRestricted, version, effectiveCurrentVersion, stableVersion, availableVersion],
  );

  const handleCheckRollout = useCallback(() => {
    void evaluateDesktopRollout({
      installId,
      currentVersion: effectiveCurrentVersion,
      targetVersion: availableVersion ?? effectiveCurrentVersion,
      currentChannel: prefs.updateChannel,
      targetChannel: prefs.updateChannel,
      publishedAt: availablePublishedAt,
      manualCheck: true,
      orgPolicy,
    });
    void checkForUpdate();
  }, [installId, effectiveCurrentVersion, availableVersion, prefs.updateChannel, availablePublishedAt, orgPolicy]);

  const handleApplyRemoteUpdate = useCallback(
    (_token: string) => {
      if (remoteUpdatePlan) {
        void planDesktopRemoteUpdate({
          ...remoteUpdatePlan,
          applyImmediately: true,
        });
        return;
      }
      if (remoteUpdatePhase && remoteUpdatePhase.phase === "prepared") {
        void planDesktopRemoteUpdate({
          prepare: {
            rollout: {
              installId,
              currentVersion: effectiveCurrentVersion,
              currentChannel: prefs.updateChannel,
              targetVersion: remoteUpdatePhase.targetVersion,
              targetChannel: remoteUpdatePhase.targetChannel,
              publishedAt: remoteUpdatePhase.preparedAt,
              manualCheck: true,
              orgPolicy,
            },
            requestedByDevice: remoteUpdatePhase.requestedByDevice,
            payloadBytes: [],
            signature: {
              sha256Hex: remoteUpdatePhase.sha256Hex,
              ed25519PublicKey: "",
              ed25519SignatureBase64: "",
            },
          },
          applyImmediately: true,
        });
        return;
      }
      void installUpdate();
    },
    [remoteUpdatePlan, remoteUpdatePhase, installId, effectiveCurrentVersion, prefs.updateChannel, orgPolicy],
  );

  return (
    <>
      <RegisteredSetting
        setting="about.updates"
        control={
          <Segmented
            aria-label="Update channel"
            value={prefs.updateChannel}
            onChange={(v) => handleChannelChange(v, { allowDowngradeWithReset: false })}
            options={[
              { value: "stable", label: "Stable", disabled: isChannelRestricted("stable") },
              { value: "beta", label: "Beta", disabled: isChannelRestricted("beta") },
            ]}
          />
        }
      />
      <RestartWhenIdleRow setting="about.restartWhenIdle" />
      <RegisteredSetting setting="about.checkUpdates">
        <div className="flex flex-col gap-2.5 border-b border-hairline-strong py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              variant="outline"
              aria-busy={checking || undefined}
              disabled={installing}
              onClick={() => void checkForUpdate()}
            >
              {checking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {checking ? "Checking…" : "Check for updates"}
            </Button>
            {state.kind === "none" && !showFailedInstall && (
              <span className="text-xs text-muted-foreground">You have the latest version.</span>
            )}
            {state.kind === "error" && !showFailedInstall && !showFailedDownload && (
              <span className="text-xs text-destructive">{state.message}</span>
            )}
            {state.kind === "available" && !showFailedInstall && (
              <>
                <span className="text-xs text-foreground">Version {state.update.version} is available.</span>
                <Button size="sm" onClick={() => void installUpdate()}>
                  Install and relaunch
                </Button>
              </>
            )}
            {state.kind === "choosing" && (
              <span className="text-xs text-foreground">
                Version {state.update.version} would stop work in progress: choose when to update in the card below.
              </span>
            )}
            {installing && <span className="text-xs tabular-nums text-muted-foreground">Installing… {state.pct}%</span>}
          </div>

          {showFailedInstall && (
            <div
              data-testid="about-failed-install"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-panel border border-pill-error-border bg-pill-error-bg px-3.5 py-3 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-foreground">
                  {availableVersion ? `Version ${availableVersion} is available.` : "Update available."}
                </div>
                <div className="mt-0.5 text-pill-error-fg">
                  Last install didn&apos;t finish · still on {version || "current version"}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" className="border-border-control bg-background/80 hover:bg-surface-hover" onClick={() => void openManualDownload()}>
                  Download from terminalx.ai <ExternalLink className="size-3" />
                </Button>
                <Button size="sm" onClick={() => void retryUpdateInstall()}>
                  Install and relaunch
                </Button>
              </div>
            </div>
          )}

          {showFailedDownload && lastFailure && (
            <div
              data-testid="about-failed-download"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-panel border border-pill-error-border bg-pill-error-bg px-3.5 py-3 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-pill-error-fg">Update download failed</div>
                <div className="mt-0.5 text-muted-foreground">{lastFailure.summary}.</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" className="border-border-control bg-background/80 hover:bg-surface-hover" onClick={() => void openManualDownload()}>
                  Download from terminalx.ai <ExternalLink className="size-3" />
                </Button>
                <Button size="sm" onClick={() => void retryUpdateInstall()}>
                  Try again
                </Button>
              </div>
            </div>
          )}
        </div>
      </RegisteredSetting>
      <ReleaseRolloutCard
        className="mt-3"
        showChannelSwitch={false}
        pendingDowngradeChannel={pendingDowngradeChannel}
        onCancelDowngrade={() => setPendingDowngradeChannel(null)}
        installId={installId}
        currentVersion={effectiveCurrentVersion}
        currentChannel={prefs.updateChannel}
        targetVersion={availableVersion ?? effectiveCurrentVersion}
        stableVersion={stableVersion}
        publishedAt={availablePublishedAt}
        orgPolicy={orgPolicy}
        remoteUpdate={remoteUpdatePhase ?? { phase: "idle" }}
        watchdog={watchdog}
        onChannelChange={(nextChannel, opts) => handleChannelChange(nextChannel, opts)}
        onCheckRollout={handleCheckRollout}
        onApplyRemoteUpdate={handleApplyRemoteUpdate}
      />
    </>
  );
}

export function AboutHelpSection({ onOpenDiagnostics }: { onOpenDiagnostics?: () => void }) {
  return (
    <RegisteredSetting setting="about.help">
      <div className="tx-card-calm flex flex-col gap-2.5 px-3.5 py-3" data-testid="about-help-group">
        <div className="text-2xs font-medium uppercase tracking-[0.07em] text-faint">Help</div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="border-border-control bg-background/75 hover:bg-surface-hover"
            onClick={() => void openExternalWebUrl(repoFile("README.md"))}
          >
            Documentation <ExternalLink className="size-3" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="border-border-control bg-background/75 hover:bg-surface-hover"
            onClick={openSendFeedback}
          >
            Send feedback
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="border-border-control bg-background/75 hover:bg-surface-hover"
            onClick={() => onOpenDiagnostics?.()}
          >
            Diagnostics
          </Button>
        </div>
      </div>
    </RegisteredSetting>
  );
}
