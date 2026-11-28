import { ExternalLink, Loader2, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { RegisteredSetting } from "./settingsRegistry";
import { RestartWhenIdleRow } from "./GeneralBehaviorSettings";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { checkForUpdate, installUpdate, retryUpdateInstall, useUpdate } from "@/lib/updates";
import { openManualDownload } from "@/lib/updateErrors";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { REPO_URL, repoFile } from "@/lib/repo";
import { openStartupDiagnostics } from "@/lib/startupDiagnostics";

/**
 * Updates and Help rows for Settings → About (PRO-304).
 *
 * Shows a "Checking…" state on the check control, surfaces failed installs with
 * "Last install didn't finish · still on <version>" alongside "Download from
 * terminalx.ai" and "Install and relaunch", exposes "Restart to update when idle",
 * and groups Documentation, Send feedback, and Diagnostics under Help.
 */
export function AboutUpdatesSection({ version }: { version: string }) {
  const prefs = usePrefs();
  const { state, lastFailure, lastInstallFailure, retryableVersion } = useUpdate();
  const checking = state.kind === "checking";
  const installing = state.kind === "installing";
  const availableVersion = state.kind === "available"
    ? state.update.version
    : (lastInstallFailure?.targetVersion ?? retryableVersion);
  const showFailedInstall = Boolean(lastInstallFailure && !installing && state.kind !== "choosing");
  const showFailedDownload = Boolean(state.kind === "error" && lastFailure?.stage === "download" && !showFailedInstall);

  return (
    <>
      <RegisteredSetting
        setting="about.updates"
        control={
          <Segmented
            aria-label="Update channel"
            value={prefs.updateChannel}
            onChange={(v) => setPrefs({ updateChannel: v })}
            options={[
              { value: "stable", label: "Stable" },
              { value: "beta", label: "Beta" },
            ]}
          />
        }
      />
      <RestartWhenIdleRow setting="about.restartWhenIdle" />
      <RegisteredSetting setting="about.checkUpdates">
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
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
            {installing && <span className="text-xs text-muted-foreground">Installing… {state.pct}%</span>}
          </div>

          {showFailedInstall && (
            <div
              data-testid="about-failed-install"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-well px-3 py-2.5 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-foreground">
                  {availableVersion ? `Version ${availableVersion} is available.` : "Update available."}
                </div>
                <div className="mt-0.5 text-destructive">
                  Last install didn&apos;t finish · still on {version || "current version"}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void openManualDownload()}>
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
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-well px-3 py-2.5 text-xs"
            >
              <div className="min-w-0">
                <div className="font-medium text-destructive">Update download failed</div>
                <div className="mt-0.5 text-muted-foreground">{lastFailure.summary}.</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" onClick={() => void openManualDownload()}>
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
    </>
  );
}

export function AboutHelpSection() {
  return (
    <RegisteredSetting setting="about.help">
      <div className="flex flex-col gap-2" data-testid="about-help-group">
        <div className="text-xs font-medium uppercase tracking-wide text-faint">Help</div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void openExternalWebUrl(repoFile("README.md"))}
          >
            Documentation <ExternalLink className="size-3" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void openExternalWebUrl(`${REPO_URL}/issues/new`)}
          >
            Send feedback <ExternalLink className="size-3" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={openStartupDiagnostics}
          >
            Diagnostics
          </Button>
        </div>
      </div>
    </RegisteredSetting>
  );
}
