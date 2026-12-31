import { useEffect, useId, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Switch } from "@/components/ui/controls";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { configuration, type Configuration, type ConfigurationLayer } from "@/lib/configuration";
import { useGithubIdentity } from "@/lib/githubIdentity";
import { setPrefs, usePrefs } from "@/lib/prefs";
import type { OpenPrTarget } from "@/lib/prUrl";
import {
  normalizeRemoveWorkspaceBehavior,
  REMOVE_WORKSPACE_OPTIONS,
  type RemoveWorkspaceBehavior,
} from "@/lib/removeWorkspaceBehavior";
import type { SettingsFileLayer } from "@/types/settingsSources";
import { RegisteredSetting } from "./settingsRegistry";
import { SettingsCardGroup } from "./SettingsCard";
import { ValueSource } from "./ValueSource";

const selectClass = "h-8 rounded-md border border-border bg-well px-2.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
const inputClass = "h-8 w-48 rounded-md border border-border bg-well px-2.5 font-mono text-code outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
type PrefixChoice = "default" | "github" | "custom" | "none";

/**
 * PRO-202 / PRO-253 / PRO-255, designs 09.22 & 09.23: global Settings → Git page.
 */
export function GitSettingsTab() {
  const [resolved, setResolved] = useState<Configuration | null>(null);
  const [files, setFiles] = useState<SettingsFileLayer[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickedPrefix, setPickedPrefix] = useState<PrefixChoice | null>(null);
  const [customPrefix, setCustomPrefix] = useState("");
  const prefixGroupId = useId();
  const login = useGithubIdentity(null)?.login;

  const load = async () => {
    try {
      const [next, nextFiles] = await Promise.all([
        configuration.resolve(null),
        configuration.files(null).catch(() => []),
      ]);
      setResolved(next);
      setFiles(nextFiles);
      setCustomPrefix(String(next.values.branchPrefix?.value ?? ""));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    void load();
    void listen("settings_file_changed", () => {
      if (live) void load();
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      live = false;
      stop?.();
    };
  }, []);

  const prefs = usePrefs();
  const entry = resolved?.values.removeWorkspaceBehavior;
  const value: RemoveWorkspaceBehavior = normalizeRemoveWorkspaceBehavior(entry?.value);
  const locked = loading || saving || !!entry?.locked;

  const prefixEntry = resolved?.values.branchPrefix;
  const currentPrefix = String(prefixEntry?.value ?? "raccoon/");
  const defaultPrefix = "raccoon/";
  const derivedPrefixChoice: PrefixChoice =
    currentPrefix === defaultPrefix
      ? "default"
      : currentPrefix === ""
        ? "none"
        : login && currentPrefix === `${login}/`
          ? "github"
          : "custom";
  const prefixChoice = pickedPrefix ?? derivedPrefixChoice;
  const prefixLocked = loading || saving || !!prefixEntry?.locked;

  const save = async (next: RemoveWorkspaceBehavior | null, layer: ConfigurationLayer = "user") => {
    setSaving(true);
    setError(null);
    try {
      await configuration.write(null, layer, "removeWorkspaceBehavior", next);
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const savePrefix = async (next: string | null, layer: ConfigurationLayer = "user") => {
    setSaving(true);
    setError(null);
    try {
      await configuration.write(null, layer, "branchPrefix", next);
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const choosePrefix = (option: PrefixChoice) => {
    setPickedPrefix(option === "custom" ? "custom" : null);
    if (option === "custom") {
      if (derivedPrefixChoice !== "custom") setCustomPrefix("");
      return;
    }
    if (option === "default") {
      void savePrefix(null);
      return;
    }
    const next = option === "github" && login ? `${login}/` : "";
    void savePrefix(next);
  };

  return (
    <div className="flex flex-col gap-6" data-testid="git-settings">
      <SettingsCardGroup title="Workspace removal">
        <RegisteredSetting
          setting="git.removeWorkspaceBehavior"
          titleAccessory={entry ? <ValueSource value={entry} label="When removing a workspace" repository={false} files={files} onReset={(layer) => save(null, layer)} /> : undefined}
          control={
            <select
              aria-label="When removing a workspace"
              className={selectClass}
              value={value}
              disabled={locked}
              onChange={(event) => void save(event.target.value as RemoveWorkspaceBehavior)}
            >
              {REMOVE_WORKSPACE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          }
        />
        {entry?.locked && <p className="px-4 py-2.5 text-support text-muted-foreground">Locked by managed configuration.</p>}
      </SettingsCardGroup>

      <SettingsCardGroup title="Pull requests and branches">
        <RegisteredSetting
          setting="git.openPrIn"
          control={
            <select
              aria-label="Open pull requests in"
              className={selectClass}
              value={prefs.openPrIn}
              onChange={(event) => setPrefs({ openPrIn: event.target.value as OpenPrTarget })}
            >
              <option value="github">GitHub</option>
              <option value="linear">Linear</option>
              <option value="graphite">Graphite · Needs the gt CLI</option>
            </select>
          }
        />

        <RegisteredSetting
          setting="git.treatOptionalChecksAsBlocking"
          control={
            <Switch
              aria-label="Wait for optional checks"
              checked={prefs.treatOptionalChecksAsBlocking}
              onCheckedChange={(on) => setPrefs({ treatOptionalChecksAsBlocking: on })}
            />
          }
        />

        <RegisteredSetting
          setting="git.showAutomergeButton"
          control={
            <Switch
              aria-label="Offer automerge"
              checked={prefs.showAutomergeButton}
              onCheckedChange={(on) => setPrefs({ showAutomergeButton: on })}
            />
          }
        />

        <RegisteredSetting
          setting="git.allowSessionsToMergePrs"
          control={
            <Switch
              aria-label="Let agents merge pull requests"
              checked={prefs.allowSessionsToMergePrs}
              onCheckedChange={(on) => setPrefs({ allowSessionsToMergePrs: on })}
            />
          }
        />

        <RegisteredSetting
          setting="git.useStackedPrs"
          control={
            <Switch
              aria-label="Let agents stack pull requests"
              checked={prefs.useStackedPrs}
              onCheckedChange={(on) => setPrefs({ useStackedPrs: on })}
            />
          }
        />

        <RegisteredSetting
          setting="git.nameBranchesFromFirstMessage"
          control={
            <Switch
              aria-label="Name branches from the first message"
              checked={prefs.nameBranchesFromFirstMessage}
              onCheckedChange={(on) => setPrefs({ nameBranchesFromFirstMessage: on })}
            />
          }
        />

        <RegisteredSetting
          setting="git.renameSessionWithBranch"
          control={
            <Switch
              aria-label="Rename the session when its branch is named"
              checked={prefs.renameSessionWithBranch}
              disabled={!prefs.nameBranchesFromFirstMessage}
              onCheckedChange={(on) => setPrefs({ renameSessionWithBranch: on })}
            />
          }
        />

        <RegisteredSetting setting="git.branchPrefix">
          <section className="flex flex-col gap-2 px-4 py-3.5" aria-labelledby={prefixGroupId}>
            <div className="flex flex-wrap items-center gap-2">
              <span id={prefixGroupId} className="text-body font-medium text-foreground">Branch name prefix</span>
            {prefixEntry && (
              <ValueSource value={prefixEntry} label="Branch name prefix" repository={false} files={files} onReset={(layer) => savePrefix(null, layer)} />
            )}
          </div>
          <p className="-mt-1 text-support text-muted-foreground">Default prefix placed in front of new workspace branches unless a repository overrides it.</p>
          <div role="radiogroup" aria-labelledby={prefixGroupId} className="flex flex-col gap-1.5">
            {([
              ["default", "TerminalX default", defaultPrefix],
              ["github", "GitHub username", login ? `${login}/` : null],
              ["custom", "Custom", null],
              ["none", "None", null],
            ] as const).map(([option, title, shown]) => (
              <div key={option} className="flex flex-col gap-1.5">
                <label className={cn("flex w-fit items-center gap-2.5 text-body", (prefixLocked || (option === "github" && !login)) && "opacity-60")}>
                  <input
                    type="radio"
                    name={prefixGroupId}
                    value={option}
                    checked={prefixChoice === option}
                    disabled={prefixLocked || (option === "github" && !login)}
                    className="size-3.5 accent-accent"
                    onChange={() => choosePrefix(option)}
                  />
                  <span>{title}</span>
                  {shown && <span className="font-mono text-code text-faint">{shown}</span>}
                  {option === "github" && !login && <span className="text-support text-faint">not signed in</span>}
                </label>
                {option === "custom" && prefixChoice === "custom" && (
                  <div className="ml-6">
                    <input
                      aria-label="Custom branch prefix"
                      className={inputClass}
                      value={customPrefix}
                      disabled={prefixLocked}
                      placeholder="tx/"
                      onChange={(event) => setCustomPrefix(event.target.value)}
                      onBlur={() => {
                        const next = customPrefix.trim();
                        if (next && next !== currentPrefix) void savePrefix(next);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          const next = customPrefix.trim();
                          if (next && next !== currentPrefix) void savePrefix(next);
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      </RegisteredSetting>

        <RegisteredSetting setting="git.createPrInstructions">
          <section className="flex flex-col gap-2 px-4 py-3.5">
            <label htmlFor="git-create-pr-instructions" className="text-body font-medium text-foreground">Create PR instructions</label>
            <p className="-mt-1 text-support leading-relaxed text-muted-foreground">Extra instructions appended when the agent writes a pull request title and description.</p>
            <textarea
              id="git-create-pr-instructions"
              aria-label="Create PR instructions"
              rows={3}
              value={prefs.createPrInstructions}
              onChange={(event) => setPrefs({ createPrInstructions: event.target.value })}
              placeholder="e.g. Link the Linear issue and list exact test commands run."
              className="min-h-20 rounded-md border border-border bg-well px-2.5 py-2 text-body text-foreground outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40"
            />
          </section>
        </RegisteredSetting>
      </SettingsCardGroup>
      {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
    </div>
  );
}
