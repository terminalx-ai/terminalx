import { useCallback, useEffect, useState } from "react";
import { Check, Plus, Trash2 } from "@/icons";
import { BrowserImportDialog } from "@/components/browser/BrowserImportDialog";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { api, browser as browserApi, errorMessage, type BrowserProfile, type BrowserRuntimeStatus } from "@/lib/api";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { SettingsCardGroup, SettingsCardRow, SettingsLinkRow } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";

/** Settings → Browser and links: where links open first, then the browser agents use and what it is signed in to. */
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
    ? "Looking for a browser…"
    : !status.binary
      ? "This build of TerminalX came without its browser. Install TerminalX again to let agents open pages."
      : !status.browser
        ? "No Chrome or Chromium was found. Install Chromium so agents can open pages."
        : `Agents open pages with ${status.browser}.`;

  return (
    <div className="flex flex-col gap-6" data-testid="browser-settings-tab">
      <SettingsCardGroup title="Links">
        <RegisteredSetting setting="general.websiteLinks"
          control={<Segmented
            aria-label="Open website links in"
            value={prefs.linkBrowser}
            onChange={(value) => setPrefs({ linkBrowser: value, linkBrowserChosen: true })}
            options={[
              { value: "ask", label: "Ask" },
              { value: "system", label: "Your browser" },
              { value: "terminalx", label: "TerminalX" },
            ]}
          />}
        />
        <RegisteredSetting setting="general.linkActions"
          control={<Switch aria-label="Offer both browsers on every link" checked={prefs.linkActions} onCheckedChange={(linkActions) => setPrefs({ linkActions })} />}
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="TerminalX’s own browser">
        <RegisteredSetting setting="browser.logins">
          <SettingsCardRow
            wrap
            label="Bring your logins"
            description="Copies cookies from Chrome, Arc, Brave, Edge or Firefox, so agents can work in sites you are signed in to."
            control={<Button size="sm" variant="outline" data-testid="settings-browser-import-btn" onClick={() => setImportOpen(true)}>Bring logins…</Button>}
          />
        </RegisteredSetting>
        <RegisteredSetting setting="browser.profiles">
          <SettingsCardRow
            wrap
            label="Browser profiles"
            description="Each keeps its own logins, cookies and downloads."
            control={!addingProfile ? <Button size="sm" variant="outline" onClick={() => setAddingProfile(true)}><Plus />Add profile</Button> : undefined}
          >
            {(addingProfile || profiles.length > 0 || profileError) && <div className="space-y-2">
            {addingProfile && (
              <div className="flex flex-wrap items-center gap-2">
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
                      e.preventDefault();
                      e.stopPropagation();
                      setAddingProfile(false);
                      setNewProfileLabel("");
                    }
                  }}
                  placeholder="e.g. Work, Staging"
                  className="tx-field h-8 min-w-40 flex-1 rounded-[10px] px-3 text-body outline-none"
                />
                <Button size="xs" disabled={!newProfileLabel.trim() || profileBusy} onClick={() => void handleCreateProfile()}>
                  Create
                </Button>
                <Button size="xs" variant="ghost" onClick={() => { setAddingProfile(false); setNewProfileLabel(""); }}>
                  Cancel
                </Button>
              </div>
            )}
            {profiles.length > 0 && (
              <ul className="divide-y divide-hairline border-t border-hairline" data-testid="settings-browser-profiles">
                {profiles.map((profile) => (
                  <li
                    key={profile.id}
                    className="flex min-w-0 items-center justify-between gap-2 py-1 text-body"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-foreground">{profile.label}</span>
                    </span>
                    {profile.id !== "default" && (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Delete profile ${profile.label}`}
                        disabled={profileBusy}
                        className="shrink-0 rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                        onClick={() => void handleDeleteProfile(profile.id)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {profileError && <p role="alert" className="text-body text-destructive">{profileError}</p>}
            </div>}
          </SettingsCardRow>
        </RegisteredSetting>
        <RegisteredSetting setting="general.browser"
          description={runtimeDescription}
          control={status?.browser && status.binary
            ? <span className="inline-flex items-center gap-1.5 text-support text-muted-foreground"><Check aria-hidden className="size-3.5" />Ready</span>
            : status?.binary && !status.browser
              ? <Button size="sm" variant="outline" busy={busy === "install"} disabled={busy === "check"} onClick={() => void install()}>Install Chromium</Button>
              : <Button size="sm" variant="outline" busy={busy === "check"} onClick={() => void refresh()}>Check again</Button>}
        />
        {error && <p role="alert" className="px-4 py-2.5 text-body text-destructive">{error}</p>}
      </SettingsCardGroup>

      {(onOpenProjectPreview || onOpenPortForwarding) && <SettingsCardGroup title="Pages your projects serve">
        {onOpenProjectPreview && <SettingsLinkRow label="Preview addresses" description="Set for each project." action="Open project settings" onOpen={onOpenProjectPreview} />}
        {onOpenPortForwarding && <SettingsLinkRow label="Ports of cloud VMs" description="Which port they get on this computer." action="Open connections" onOpen={onOpenPortForwarding} />}
      </SettingsCardGroup>}
      <BrowserImportDialog open={importOpen} onOpenChange={setImportOpen} onImported={() => void loadProfiles()} />
    </div>
  );
}
