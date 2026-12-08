import { useCallback, useEffect, useState } from "react";
import { Check, KeyRound, Loader2, Plus, RefreshCw, Trash2 } from "@/icons";
import { BrowserImportDialog } from "@/components/browser/BrowserImportDialog";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { api, browser as browserApi, errorMessage, type BrowserProfile, type BrowserRuntimeStatus } from "@/lib/api";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { SettingsCardGroup, SettingsCardRow } from "./SettingsCard";

/**
 * Settings → Browser: built-in browser runtime, profiles & imported logins,
 * website link routing, link actions, and preview / port forwarding shortcuts.
 */
export function BrowserSettingsTab({
  onOpenProjectPreview,
  onOpenPortForwarding,
}: {
  onOpenProjectPreview?: () => void;
  onOpenPortForwarding?: () => void;
}) {
  const prefs = usePrefs();
  const [status, setStatus] = useState<BrowserRuntimeStatus | null>(null);
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [addingProfile, setAddingProfile] = useState(false);
  const [newProfileLabel, setNewProfileLabel] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const loadProfiles = useCallback(async () => {
    try {
      const list = await browserApi.profiles();
      setProfiles(Array.isArray(list) ? list : []);
    } catch {
      setProfiles([]);
    }
  }, []);

  const refresh = async () => {
    setBusy("check");
    setError(null);
    try {
      setStatus(await api.browserRuntimeStatus());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    void refresh();
    void loadProfiles();
  }, [loadProfiles]);

  const handleCreateProfile = async () => {
    const label = newProfileLabel.trim();
    if (!label || profileBusy) return;
    setProfileBusy(true);
    setProfileError(null);
    try {
      await browserApi.createProfile(label);
      setNewProfileLabel("");
      setAddingProfile(false);
      await loadProfiles();
    } catch (cause) {
      setProfileError(errorMessage(cause));
    } finally {
      setProfileBusy(false);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    if (profileBusy || id === "default") return;
    setProfileBusy(true);
    setProfileError(null);
    try {
      await browserApi.deleteProfile(id);
      await loadProfiles();
    } catch (cause) {
      setProfileError(errorMessage(cause));
    } finally {
      setProfileBusy(false);
    }
  };

  const install = async () => {
    setBusy("install");
    setError(null);
    try {
      setStatus(await api.browserInstallBrowser());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const runtimeDescription = !status
    ? "Checking the built-in agent-browser runtime…"
    : !status.binary
      ? "The agent-browser runtime is not bundled with this build. Agents cannot open browser tabs until it is available."
      : !status.browser
        ? `agent-browser ${status.version ?? "?"} is ready, but no Chrome or Chromium was found. Install Chromium for agents to drive.`
        : `agent-browser ${status.version ?? "?"} drives ${status.browser}. Agents open preview and web tabs directly inside TerminalX.`;

  return (
    <div className="flex flex-col gap-6" data-testid="browser-settings-tab">
      <SettingsCardGroup title="Built-in Browser">
        <SettingsCardRow
          label="Built-in browser runtime"
          description={runtimeDescription}
          control={
            status?.binary && !status.browser ? (
              <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void install()}>
                {busy === "install" ? <Loader2 className="animate-spin" /> : null}
                Install Chromium
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void refresh()}>
                {busy === "check" ? <Loader2 className="animate-spin" /> : status?.browser ? <Check /> : <RefreshCw />}
                {status?.browser ? "Ready" : "Re-check"}
              </Button>
            )
          }
        >
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </SettingsCardRow>

        <SettingsCardRow
          wrap
          label="Website links"
          description="Choose whether links clicked in conversations open in TerminalX Browser, your system browser, or ask each time."
          control={
            <Segmented
              aria-label="Browser website links"
              value={prefs.linkBrowser}
              onChange={(value) => setPrefs({ linkBrowser: value, linkBrowserChosen: true })}
              options={[
                { value: "ask", label: "Ask every time" },
                { value: "system", label: "System Browser" },
                { value: "terminalx", label: "TerminalX Browser" },
              ]}
            />
          }
        />

        <SettingsCardRow
          label="Link actions"
          description="Show quick browser actions on web links inside transcripts so you can preview pages without leaving the workbench."
          control={
            <Switch
              aria-label="Browser link actions"
              checked={prefs.linkActions}
              onCheckedChange={(linkActions) => setPrefs({ linkActions })}
            />
          }
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="Profiles & Imported Logins">
        <SettingsCardRow
          label="Import browser logins"
          description="Copy active cookies from Chrome, Arc, Brave, Edge, or Firefox into a TerminalX browser profile so agents can work in sites you are already signed into."
          control={
            <Button
              size="sm"
              variant="outline"
              className="rounded-full"
              data-testid="settings-browser-import-btn"
              onClick={() => setImportOpen(true)}
            >
              <KeyRound className="size-3.5" />
              Import logins…
            </Button>
          }
        />

        <SettingsCardRow
          label="Managed browser profiles"
          description="Each profile keeps its own persistent cookies, logins, and downloads."
          control={
            !addingProfile ? (
              <Button size="sm" variant="outline" className="rounded-full" onClick={() => setAddingProfile(true)}>
                <Plus className="size-3.5" />
                Add profile
              </Button>
            ) : undefined
          }
        >
          <div className="space-y-2 pt-1">
            {addingProfile && (
              <div className="flex items-center gap-2">
                <input
                  autoFocus
                  aria-label="New browser profile name"
                  value={newProfileLabel}
                  onChange={(e) => setNewProfileLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleCreateProfile();
                    } else if (e.key === "Escape") {
                      setAddingProfile(false);
                    }
                  }}
                  placeholder="e.g. Work, Staging"
                  className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-well px-2.5 text-xs outline-none focus:border-accent/60"
                />
                <Button size="xs" disabled={!newProfileLabel.trim() || profileBusy} onClick={() => void handleCreateProfile()}>
                  {profileBusy ? <Loader2 className="size-3 animate-spin" /> : "Create"}
                </Button>
                <Button size="xs" variant="ghost" onClick={() => { setAddingProfile(false); setNewProfileLabel(""); }}>
                  Cancel
                </Button>
              </div>
            )}
            {profiles.length > 0 && (
              <ul className="grid gap-1.5" data-testid="settings-browser-profiles">
                {profiles.map((profile) => (
                  <li
                    key={profile.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-well px-3 py-1.5 text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-foreground">{profile.label}</span>
                      <span className="font-mono text-2xs text-faint">{profile.id}</span>
                    </span>
                    {profile.id !== "default" && (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Delete profile ${profile.label}`}
                        disabled={profileBusy}
                        onClick={() => void handleDeleteProfile(profile.id)}
                      >
                        <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {profileError && <p role="alert" className="text-xs text-destructive">{profileError}</p>}
          </div>
        </SettingsCardRow>
      </SettingsCardGroup>

      <SettingsCardGroup title="Previews & Forwarding">
        <SettingsCardRow
          wrap
          label="Project previews & port forwarding"
          description="Configure per-project preview URLs under Project settings, or manage cloud workspace port forwarding under Account connections."
          control={
            (onOpenProjectPreview || onOpenPortForwarding) ? (
              <div className="flex flex-wrap items-center gap-2">
                {onOpenProjectPreview && (
                  <Button size="sm" variant="outline" className="rounded-full" onClick={onOpenProjectPreview}>
                    Project preview URLs
                  </Button>
                )}
                {onOpenPortForwarding && (
                  <Button size="sm" variant="outline" className="rounded-full" onClick={onOpenPortForwarding}>
                    Port forwarding
                  </Button>
                )}
              </div>
            ) : undefined
          }
        />
      </SettingsCardGroup>
      <BrowserImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => void loadProfiles()}
      />
    </div>
  );
}
