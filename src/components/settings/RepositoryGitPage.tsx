import { useEffect, useId, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { configuration, layerLabels, type Configuration, type ConfigurationLayer } from "@/lib/configuration";
import { useGithubIdentity } from "@/lib/githubIdentity";
import {
  normalizeRemoveWorkspaceBehavior,
  REMOVE_WORKSPACE_OPTIONS,
  type RemoveWorkspaceBehavior,
} from "@/lib/removeWorkspaceBehavior";
import { updateProject } from "@/lib/sessions";
import { LAYER_ORDER, LAYER_TITLES } from "@/lib/settingSources";
import type { BranchInfo, Project } from "@/types/session";
import type { SettingsFileLayer } from "@/types/settingsSources";
import { RegisteredSetting } from "./settingsRegistry";
import { ValueSource } from "./ValueSource";

const selectClass = "h-8 min-w-[13rem] rounded-md border border-border bg-well px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
const inputClass = "h-8 w-48 rounded-md border border-border bg-well px-2.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";

type PrefixChoice = "default" | "github" | "custom" | "none";

const SAMPLE_BRANCH_SLUG = "fix-flaky-relay-test";

/**
 * Project → Git page (PRO-181, PRO-202; designs 11.09 & 09.32).
 * Base branch for new workspaces, Remote, Branch name prefix (with live preview
 * and layered source), and When removing a workspace (with managed lock support).
 */
export function RepositoryGitPage({ project }: { project: Project }) {
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [remotes, setRemotes] = useState<string[]>([]);
  const [defaultBranchName, setDefaultBranchName] = useState<string | null>(null);
  const [resolved, setResolved] = useState<Configuration | null>(null);
  const [files, setFiles] = useState<SettingsFileLayer[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [prefixLayer, setPrefixLayer] = useState<ConfigurationLayer>("repositoryLocal");
  const [pickedPrefix, setPickedPrefix] = useState<PrefixChoice | null>(null);
  const [customPrefix, setCustomPrefix] = useState("");
  const prefixDirty = useRef(false);
  const prefixGroupId = useId();
  const prefixLayerId = useId();
  const login = useGithubIdentity(project.path)?.login;

  const loadConfig = async (preservePrefixDraft = false) => {
    try {
      const [next, nextFiles] = await Promise.all([
        configuration.resolve(project.path),
        configuration.files(project.path).catch(() => []),
      ]);
      setResolved(next);
      setFiles(nextFiles);
      if (!preservePrefixDraft || !prefixDirty.current || next.values.branchPrefix?.locked) {
        prefixDirty.current = false;
        setCustomPrefix(String(next.values.branchPrefix?.value ?? ""));
      }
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
    void loadConfig();
    Promise.all([
      api.listBranches(project.path).catch(() => []),
      api.listRemotes(project.path).catch(() => []),
      api.workStatus(project.path).catch(() => null),
    ]).then(([nextBranches, nextRemotes, status]) => {
      if (!live) return;
      setBranches(nextBranches);
      setRemotes(nextRemotes);
      setDefaultBranchName(status?.defaultBranch ?? null);
    });
    void listen("settings_file_changed", () => {
      if (live) void loadConfig(true);
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      live = false;
      stop?.();
    };
  }, [project.path]);

  const updateRepoSettings = async (patch: { defaultBaseBranch?: string | null; remote?: string | null }) => {
    setSaving(true);
    setError(null);
    try {
      await updateProject(project.path, {
        repositorySettings: {
          ...project.repositorySettings,
          filesToCopy: project.repositorySettings?.filesToCopy ?? [],
          ...patch,
        },
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const prefixEntry = resolved?.values.branchPrefix;
  const currentPrefix = String(prefixEntry?.value ?? "");
  const defaultPrefix = String(prefixEntry?.layers?.find((entry) => entry.layer === "defaults")?.value ?? "raccoon/");
  const derivedPrefixChoice: PrefixChoice =
    currentPrefix === defaultPrefix
      ? "default"
      : currentPrefix === ""
        ? "none"
        : login && currentPrefix === `${login}/`
          ? "github"
          : "custom";
  const prefixChoice = pickedPrefix ?? derivedPrefixChoice;
  const prefixLocked = loading || saving || !prefixEntry || prefixEntry.locked;

  const savePrefix = async (next: string | null, layer: ConfigurationLayer = prefixLayer) => {
    setSaving(true);
    setError(null);
    try {
      await configuration.write(project.path, layer, "branchPrefix", next);
      await loadConfig();
      setNotice(next === null ? `Removed the ${LAYER_TITLES[layer]} branch prefix.` : `Saved branch prefix to ${layerLabels[layer]}.`);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const lowerPrefixExists = prefixEntry?.layers?.some(
    (entry) => entry.layer !== "defaults" && LAYER_ORDER.indexOf(entry.layer) > LAYER_ORDER.indexOf(prefixLayer),
  );

  const choosePrefix = (option: PrefixChoice) => {
    setPickedPrefix(option === "custom" ? "custom" : null);
    if (option === "custom") {
      if (derivedPrefixChoice !== "custom") {
        prefixDirty.current = true;
        setCustomPrefix("");
      }
      return;
    }
    if (option === "default") {
      const layerHasValue = prefixEntry?.layers?.some((entry) => entry.layer === prefixLayer);
      if (lowerPrefixExists) void savePrefix(defaultPrefix);
      else if (layerHasValue) void savePrefix(null);
      return;
    }
    const next = option === "github" ? `${login}/` : "";
    if (next !== currentPrefix || prefixEntry?.source !== prefixLayer) {
      void savePrefix(next);
    }
  };

  const saveCustomPrefix = () => {
    const next = customPrefix.trim();
    if (!next || prefixLocked || (next === currentPrefix && prefixEntry?.source === prefixLayer)) return;
    void savePrefix(next);
  };

  const removeEntry = resolved?.values.removeWorkspaceBehavior;
  const removeValue: RemoveWorkspaceBehavior = normalizeRemoveWorkspaceBehavior(removeEntry?.value);
  const removeLocked = loading || saving || !!removeEntry?.locked;

  const saveRemoveBehavior = async (next: RemoveWorkspaceBehavior | null, layer: ConfigurationLayer = "repositoryLocal") => {
    setSaving(true);
    setError(null);
    try {
      await configuration.write(project.path, layer, "removeWorkspaceBehavior", next);
      await loadConfig(true);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const previewPrefix = prefixChoice === "custom" ? customPrefix.trim() : currentPrefix;

  const selectedRemote = project.repositorySettings?.remote?.trim() ?? "";
  const effectiveRemote = selectedRemote || remotes[0] || "origin";
  const selectedBase = project.repositorySettings?.defaultBaseBranch?.trim() ?? "";
  const autoBaseLabel = defaultBranchName ? `${effectiveRemote}/${defaultBranchName} (default)` : `${effectiveRemote}/main (default)`;
  const branchOptions = Array.from(
    new Set([
      ...(selectedBase ? [selectedBase] : []),
      ...branches.map((branch) => branch.name),
    ]),
  );
  const remoteOptions = Array.from(
    new Set([
      ...(selectedRemote ? [selectedRemote] : []),
      ...remotes,
    ]),
  );

  return (
    <div className="flex flex-col gap-6" data-testid="repository-git-page">
      <section aria-label="Branches and remote">
        <h3 className="mb-2 text-xs font-medium text-foreground">Branches &amp; Remote</h3>
        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40 [&>[data-setting-id]>.border-hairline-strong]:border-b-0 [&>[data-setting-id]>.border-hairline-strong]:px-4 [&>[data-setting-id]>.border-hairline-strong]:py-3.5">
          <RegisteredSetting
            setting="repositories.defaultBaseBranch"
            instance={project.path}
            control={
              <select
                aria-label="Base branch for new workspaces"
                className={selectClass}
                value={selectedBase}
                disabled={saving}
                onChange={(event) => void updateRepoSettings({ defaultBaseBranch: event.target.value || null })}
              >
                <option value="">{autoBaseLabel}</option>
                {branchOptions.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            }
          />

          <RegisteredSetting
            setting="repositories.remote"
            instance={project.path}
            control={
              <select
                aria-label="Remote"
                className={selectClass}
                value={selectedRemote}
                disabled={saving}
                onChange={(event) => void updateRepoSettings({ remote: event.target.value || null })}
              >
                <option value="">origin (default)</option>
                {remoteOptions.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            }
          />

          <RegisteredSetting setting="repositories.branchPrefix" instance={project.path}>
            <section className="flex flex-col gap-2.5 px-4 py-3.5" aria-labelledby={prefixGroupId}>
              <div className="flex flex-wrap items-center gap-2">
                <span id={prefixGroupId} className="text-sm font-medium text-foreground">Branch name prefix</span>
                {prefixEntry && (
                  <ValueSource
                    value={prefixEntry}
                    label="Branch name prefix"
                    repository
                    files={files}
                    onReset={(layer) => savePrefix(null, layer)}
                  />
                )}
              </div>
          <p className="-mt-1 text-xs text-muted-foreground">Put in front of every new workspace branch in this repository.</p>
          <div role="radiogroup" aria-labelledby={prefixGroupId} className="flex flex-col gap-1.5">
            {([
              ["default", "TerminalX default", defaultPrefix],
              ["github", "GitHub username", login ? `${login}/` : null],
              ["custom", "Custom", null],
              ["none", "None", null],
            ] as const).map(([option, title, shown]) => (
              <div key={option} className="flex flex-col gap-1.5">
                <label className={cn("flex w-fit items-center gap-2.5 text-xs", (prefixLocked || (option === "github" && !login)) && "opacity-60")}>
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
                  {shown && <span className="font-mono text-xs text-faint">{shown}</span>}
                  {option === "github" && !login && <span className="text-xs text-faint">not signed in</span>}
                </label>
                {option === "custom" && prefixChoice === "custom" && (
                  <div className="ml-6">
                    <input
                      aria-label="Custom branch prefix"
                      className={inputClass}
                      value={customPrefix}
                      disabled={prefixLocked}
                      placeholder="tx/"
                      onChange={(event) => {
                        prefixDirty.current = true;
                        setCustomPrefix(event.target.value);
                      }}
                      onBlur={saveCustomPrefix}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          saveCustomPrefix();
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
          <p className="font-mono text-xs text-faint" aria-live="polite" data-testid="next-branch-preview">
            Next branch: {previewPrefix}{SAMPLE_BRANCH_SLUG}
          </p>
          {prefixEntry?.locked ? (
            <p className="text-xs text-muted-foreground">Locked by managed configuration.</p>
          ) : (
            <div className="flex items-center gap-2 pt-0.5">
              <label htmlFor={prefixLayerId} className="text-xs text-muted-foreground">Save to</label>
              <select
                id={prefixLayerId}
                className="h-7 rounded-md border border-border bg-well px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                value={prefixLayer}
                disabled={prefixLocked}
                onChange={(event) => setPrefixLayer(event.target.value as ConfigurationLayer)}
              >
                <option value="repositoryLocal">This repository (local)</option>
                <option value="repositoryShared">Repository shared (committed)</option>
                <option value="user">User settings</option>
              </select>
            </div>
          )}
            </section>
          </RegisteredSetting>
        </div>
      </section>

      <section aria-label="Workspace removal">
        <h3 className="mb-2 text-xs font-medium text-foreground">Workspace Removal</h3>
        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40 [&>[data-setting-id]>.border-hairline-strong]:border-b-0 [&>[data-setting-id]>.border-hairline-strong]:px-4 [&>[data-setting-id]>.border-hairline-strong]:py-3.5">
          <RegisteredSetting
            setting="repositories.removeWorkspaceBehavior"
            instance={project.path}
            titleAccessory={
              removeEntry ? (
                <ValueSource
                  value={removeEntry}
                  label="When removing a workspace"
                  repository
                  files={files}
                  onReset={(layer) => saveRemoveBehavior(null, layer)}
                />
              ) : undefined
            }
            control={
              <select
                aria-label="When removing a workspace"
                className={selectClass}
                value={removeValue}
                disabled={removeLocked}
                onChange={(event) => void saveRemoveBehavior(event.target.value as RemoveWorkspaceBehavior)}
              >
                {REMOVE_WORKSPACE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            }
          />
          {removeEntry?.locked && <p className="px-4 py-2.5 text-xs text-muted-foreground">Locked by managed configuration.</p>}
        </div>
      </section>
      {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
