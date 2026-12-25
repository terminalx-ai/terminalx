import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronRight, ExternalLink, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { RegisteredSetting } from "./settingsRegistry";
import { RestartWhenIdleRow } from "./GeneralBehaviorSettings";
import { ReleaseRolloutCard } from "./ReleaseRolloutCard";
import { SettingsCardGroup } from "./SettingsCard";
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
import { openQuickSetup } from "@/lib/quickSetup";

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
  foldRollout = false,
  afterUpdates,
  advancedExtra,
}: {
  version: string;
  orgPolicy?: OrgUpdatePolicy | null;
  stableVersion?: string;
  remoteUpdatePlan?: RemoteUpdatePlanRequest | null;
  foldRollout?: boolean;
  afterUpdates?: ReactNode;
  advancedExtra?: ReactNode;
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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const hasUrgentRolloutState = Boolean(
    pendingDowngradeChannel || (remoteUpdatePhase && remoteUpdatePhase.phase !== "idle"),
  );
  useEffect(() => {
    if (hasUrgentRolloutState) setAdvancedOpen(true);
  }, [hasUrgentRolloutState]);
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

  const rolloutCard = (
    <ReleaseRolloutCard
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
  );

  return (
    <>
      <SettingsCardGroup title="Updates">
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
          <div className="flex flex-col gap-2.5 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">Check for updates</div>
                <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {state.kind === "none" && !showFailedInstall
                    ? "You have the latest version."
                    : state.kind === "noFeed"
                      ? `Couldn't check: there is no update information for this computer's system yet. You have ${version || "this version"}.`
                    : state.kind === "error" && !showFailedInstall && !showFailedDownload
                      ? <span className="text-destructive">{state.message}</span>
                      : state.kind === "available" && !showFailedInstall
                        ? <span className="text-foreground">Version {state.update.version} is available.</span>
                        : state.kind === "choosing"
                          ? <span className="text-foreground">Version {state.update.version} would stop work in progress: choose when to update in the card below.</span>
                          : installing
                            ? <span className="tabular-nums">Installing… {state.pct}%</span>
                            : "Manually check for new TerminalX releases."}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {state.kind === "available" && !showFailedInstall && (
                  <Button size="sm" className="rounded-full" onClick={() => void installUpdate()}>
                    Install and relaunch
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-full"
                  aria-busy={checking || undefined}
                  disabled={installing}
                  onClick={() => void checkForUpdate()}
                >
                  {checking ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
                  {checking ? "Checking…" : "Check for updates"}
                </Button>
              </div>
            </div>

            {showFailedInstall && (
              <div
                data-testid="about-failed-install"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-pill-error-border bg-pill-error-bg px-3.5 py-3 text-xs"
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
                  <Button size="sm" variant="outline" className="rounded-full border-border-control bg-background/80 hover:bg-surface-hover" onClick={() => void openManualDownload()}>
                    Download from terminalx.ai <ExternalLink className="size-3" />
                  </Button>
                  <Button size="sm" className="rounded-full" onClick={() => void retryUpdateInstall()}>
                    Install and relaunch
                  </Button>
                </div>
              </div>
            )}

            {showFailedDownload && lastFailure && (
              <div
                data-testid="about-failed-download"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-pill-error-border bg-pill-error-bg px-3.5 py-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-pill-error-fg">Update download failed</div>
                  <div className="mt-0.5 text-muted-foreground">{lastFailure.summary}.</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="outline" className="rounded-full border-border-control bg-background/80 hover:bg-surface-hover" onClick={() => void openManualDownload()}>
                    Download from terminalx.ai <ExternalLink className="size-3" />
                  </Button>
                  <Button size="sm" className="rounded-full" onClick={() => void retryUpdateInstall()}>
                    Try again
                  </Button>
                </div>
              </div>
            )}
          </div>
        </RegisteredSetting>
      </SettingsCardGroup>

      {afterUpdates}

      {foldRollout ? (
        <details
          data-testid="about-advanced-settings"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          className="group"
        >
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
            <span>Advanced Settings</span>
            <ChevronRight aria-hidden className="size-3.5 transition-transform group-open:rotate-90" />
          </summary>
          <div className="mt-4 flex flex-col gap-6">
            <div>
              <h3 className="mb-2 text-xs font-medium text-foreground">Release Rollout &amp; Safety</h3>
              {rolloutCard}
            </div>
            {advancedExtra}
          </div>
        </details>
      ) : (
        <div className="mt-4">{rolloutCard}</div>
      )}
    </>
  );
}

export function AboutHelpSection({ onOpenDiagnostics }: { onOpenDiagnostics?: () => void }) {
  return (
    <RegisteredSetting setting="about.help">
      <div className="flex flex-col gap-3 px-4 py-3.5" data-testid="about-help-group">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">Help &amp; diagnostics</div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">Read docs, send feedback, or inspect local app diagnostics.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="rounded-full"
            onClick={() => void openExternalWebUrl(repoFile("README.md"))}
          >
            Documentation <ExternalLink className="size-3" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="rounded-full"
            onClick={openSendFeedback}
          >
            Send feedback
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="rounded-full"
            data-testid="about-open-quick-setup"
            onClick={openQuickSetup}
          >
            Quick setup
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="rounded-full"
            onClick={() => onOpenDiagnostics?.()}
          >
            Diagnostics
          </Button>
        </div>
      </div>
    </RegisteredSetting>
  );
}
