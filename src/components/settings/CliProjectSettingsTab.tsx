import { useEffect, useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Check, ChevronRight, Copy, Folder, Pencil, Plus, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { errorMessage, skills } from "@/lib/api";
import { shortPath } from "@/lib/paths";
import type { DiscoveredSkill } from "@/types/skills";

const CLI_PROJECT_STORAGE_KEY = "terminalx.cliProject.v1";
const CUSTOMIZATION_TOKEN_BUDGET = 20_000;

export interface CliProjectState {
  name: string;
  folders: string[];
  deleted: boolean;
  disabledPlugins: string[];
}

const DEFAULT_CLI_PROJECT_STATE: CliProjectState = {
  name: "CLI Project",
  folders: [],
  deleted: false,
  disabledPlugins: [],
};

export function readCliProjectState(): CliProjectState {
  try {
    const raw = localStorage.getItem(CLI_PROJECT_STORAGE_KEY);
    if (!raw) return DEFAULT_CLI_PROJECT_STATE;
    const parsed = JSON.parse(raw) as Partial<CliProjectState>;
    return {
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "CLI Project",
      folders: Array.isArray(parsed.folders) ? parsed.folders.filter((f): f is string => typeof f === "string" && f.length > 0) : [],
      deleted: parsed.deleted === true,
      disabledPlugins: Array.isArray(parsed.disabledPlugins) ? parsed.disabledPlugins.filter((id): id is string => typeof id === "string") : [],
    };
  } catch {
    return DEFAULT_CLI_PROJECT_STATE;
  }
}

export function writeCliProjectState(next: CliProjectState): void {
  try {
    localStorage.setItem(CLI_PROJECT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
}

function estimateSkillTokens(skill: DiscoveredSkill): number {
  const chars = (skill.name?.length ?? 0) + (skill.description?.length ?? 0) * 3 + (skill.skillFilePath?.length ?? 0);
  return Math.max(40, Math.round(chars / 4));
}

interface CliPluginItem {
  id: string;
  name: string;
  scope: string;
  description: string;
}

const BUILTIN_PLUGINS: readonly CliPluginItem[] = [
  {
    id: "swarm",
    name: "Swarm",
    scope: "Global",
    description: "Unlock the power of agent swarms.",
  },
];

/**
 * Settings → Projects → CLI Project: manages folders, customization token
 * budget breakdown, Skills & Plugins toggles, and Danger Zone deletion.
 */
export function CliProjectSettingsTab({
  state,
  onChange,
  onDelete,
}: {
  state: CliProjectState;
  onChange: (next: CliProjectState) => void;
  onDelete: () => void;
}) {
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(state.name);
  const [discovered, setDiscovered] = useState<DiscoveredSkill[]>([]);
  const [showBreakdown, setShowBreakdown] = useState(true);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  useEffect(() => {
    setDraftName(state.name);
  }, [state.name]);

  useEffect(() => {
    let live = true;
    const primaryFolder = state.folders[0] ?? null;
    Promise.resolve()
      .then(() => skills.list(primaryFolder, false))
      .then((list) => {
        if (live && Array.isArray(list)) setDiscovered(list);
      })
      .catch(() => {
        if (live) setDiscovered([]);
      });
    return () => {
      live = false;
    };
  }, [state.folders]);

  const installedSkills = useMemo(() => {
    const seen = new Set<string>();
    return discovered.filter((item) => {
      if (item.source === "plugin") return false;
      const key = `${item.name}:${item.skillFilePath}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [discovered]);

  const plugins = useMemo<CliPluginItem[]>(() => {
    const extra: CliPluginItem[] = discovered
      .filter((item) => item.source === "plugin")
      .map((item) => ({
        id: item.skillFilePath || item.name,
        name: item.name,
        scope: "Global",
        description: item.description || "Installed plugin.",
      }));
    const existingIds = new Set(BUILTIN_PLUGINS.map((p) => p.id));
    return [...BUILTIN_PLUGINS, ...extra.filter((item) => !existingIds.has(item.id))];
  }, [discovered]);

  const skillBreakdown = useMemo(() => {
    const byName = new Map<string, number>();
    for (const skill of installedSkills) {
      if (!byName.has(skill.name)) {
        byName.set(skill.name, estimateSkillTokens(skill));
      }
    }
    return [...byName.entries()]
      .map(([name, tokens]) => ({ name, tokens }))
      .sort((a, b) => b.tokens - a.tokens);
  }, [installedSkills]);

  const totalSkillTokens = useMemo(
    () => skillBreakdown.reduce((sum, item) => sum + item.tokens, 0),
    [skillBreakdown],
  );

  const percent = (totalSkillTokens / CUSTOMIZATION_TOKEN_BUDGET) * 100;
  const percentText = `${percent.toFixed(1)}%`;

  const commitName = () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== state.name) {
      onChange({ ...state, name: trimmed });
    } else {
      setDraftName(state.name);
    }
    setEditingName(false);
  };

  const handleAddFolder = async () => {
    setFolderError(null);
    try {
      const picked = await open({
        title: `Add folder to ${state.name}`,
        directory: true,
        multiple: false,
      });
      if (typeof picked === "string" && picked.trim()) {
        const normalized = picked.trim();
        if (!state.folders.includes(normalized)) {
          onChange({ ...state, folders: [...state.folders, normalized] });
        }
      }
    } catch (failure) {
      setFolderError(errorMessage(failure));
    }
  };

  const handleRemoveFolder = (folder: string) => {
    onChange({ ...state, folders: state.folders.filter((item) => item !== folder) });
  };

  const togglePlugin = (id: string, enabled: boolean) => {
    const nextDisabled = enabled
      ? state.disabledPlugins.filter((item) => item !== id)
      : [...new Set([...state.disabledPlugins, id])];
    onChange({ ...state, disabledPlugins: nextDisabled });
  };

  const copyPlugin = (plugin: CliPluginItem) => {
    void navigator.clipboard?.writeText(plugin.name).catch(() => {});
    setCopiedId(plugin.id);
    window.setTimeout(() => {
      setCopiedId((current) => (current === plugin.id ? null : current));
    }, 1500);
  };

  return (
    <div className="flex flex-col gap-6" data-testid="cli-project-settings-tab">
      {/* Editable project header */}
      <div className="pr-8">
        <div className="flex items-center gap-2">
          {editingName ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                commitName();
              }}
              className="flex items-center gap-1.5"
            >
              <input
                autoFocus
                aria-label="Project name"
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                onBlur={commitName}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    setDraftName(state.name);
                    setEditingName(false);
                  }
                }}
                className="h-8 rounded-md border border-ring/50 bg-well px-2 text-lg font-semibold tracking-tight text-foreground outline-none"
              />
            </form>
          ) : (
            <>
              <h2
                id="settings-section-title"
                tabIndex={-1}
                className="break-words text-xl font-semibold leading-7 tracking-tight outline-none"
              >
                {state.name}
              </h2>
              <button
                type="button"
                aria-label="Rename CLI Project"
                onClick={() => setEditingName(true)}
                className="inline-flex size-6 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Pencil aria-hidden className="size-3.5" />
              </button>
            </>
          )}
        </div>
        <p id="settings-section-subtitle" className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Manage project folders and settings.
        </p>
      </div>

      {/* Folders */}
      <section aria-label="Folders">
        <h3 className="mb-2 text-xs font-medium text-foreground">Folders</h3>
        <div className="overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
          {state.folders.length === 0 ? (
            <p className="px-4 py-5 text-center text-xs text-muted-foreground">
              No folders added yet.
            </p>
          ) : (
            <ul className="divide-y divide-hairline" aria-label="CLI Project folders">
              {state.folders.map((folder) => (
                <li key={folder} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <span className="flex min-w-0 items-center gap-2">
                    <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate font-mono text-foreground" title={folder}>
                      {shortPath(folder)}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${folder}`}
                    onClick={() => handleRemoveFolder(folder)}
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            data-testid="cli-project-add-folder"
            onClick={() => void handleAddFolder()}
            className="flex w-full items-center justify-center gap-1.5 border-t border-hairline bg-well/60 px-4 py-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <Plus aria-hidden className="size-3.5" />
            <span>Add Folder</span>
          </button>
        </div>
        {folderError && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {folderError}
          </p>
        )}
      </section>

      {/* Customizations token budget breakdown */}
      <section aria-label="Customizations">
        <h3 className="mb-2 text-xs font-medium text-foreground">Customizations</h3>
        <div className="rounded-xl border border-hairline bg-veil-card/40 p-4">
          <p className="text-xs leading-relaxed text-muted-foreground">
            The breakdown below shows token usage from customizations like rules, skills, and MCP. If a budget is exceeded, large rules are demoted to path pointers and large customizations are excluded automatically.
          </p>

          <div className="mt-4 flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">Customizations</span>
            <span className="tabular-nums text-muted-foreground" data-testid="cli-project-token-summary">
              {totalSkillTokens.toLocaleString()} / {CUSTOMIZATION_TOKEN_BUDGET.toLocaleString()} tokens ({percentText})
            </span>
          </div>

          <div
            role="progressbar"
            aria-label="Customization token usage"
            aria-valuenow={totalSkillTokens}
            aria-valuemin={0}
            aria-valuemax={CUSTOMIZATION_TOKEN_BUDGET}
            className="mt-2 h-2 w-full overflow-hidden rounded-full bg-well"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width]"
              style={{ width: `${totalSkillTokens > 0 ? Math.max(2, Math.min(100, percent)) : 0}%` }}
            />
          </div>

          <div className="mt-3 flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-2">
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-accent" />
              <span className="font-medium text-foreground">Skills</span>
              <span className="tabular-nums text-muted-foreground">
                ({totalSkillTokens.toLocaleString()} tokens) {percentText}
              </span>
            </span>
            <button
              type="button"
              onClick={() => setShowBreakdown((open) => !open)}
              className="text-xs font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {showBreakdown ? "Hide breakdown" : "Show breakdown"}
            </button>
          </div>

          {showBreakdown && skillBreakdown.length > 0 && (
            <ul className="mt-2.5 flex flex-col gap-1.5 pl-4 text-xs" data-testid="cli-project-token-breakdown">
              {skillBreakdown.map((item) => (
                <li key={item.name} className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                    <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent/80" />
                    <span className="truncate">{item.name}</span>
                  </span>
                  <span className="shrink-0 tabular-nums text-faint">{item.tokens}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Collapsible Skills accordion */}
      <section aria-label="Skills">
        <button
          type="button"
          aria-expanded={skillsOpen}
          onClick={() => setSkillsOpen((open) => !open)}
          className="flex items-center gap-2 text-xs font-medium text-foreground outline-none hover:text-foreground/90 focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <span>Skills</span>
          <span className="rounded-full bg-well px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground">
            {installedSkills.length}
          </span>
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 text-faint transition-transform", skillsOpen && "rotate-90")}
          />
        </button>
        {skillsOpen && (
          <div className="mt-2.5 divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
            {installedSkills.length === 0 ? (
              <p className="px-4 py-4 text-xs text-muted-foreground">No skills installed yet.</p>
            ) : (
              installedSkills.map((skill) => (
                <div key={`${skill.name}:${skill.skillFilePath}`} className="flex items-start justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">{skill.name}</span>
                      <span className="rounded bg-well px-1.5 py-0.5 text-2xs text-muted-foreground">
                        {skill.source === "repo" ? "Project" : "Global"}
                      </span>
                    </div>
                    {skill.description && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{skill.description}</p>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* Collapsible Plugins accordion */}
      <section aria-label="Plugins">
        <button
          type="button"
          aria-expanded={pluginsOpen}
          onClick={() => setPluginsOpen((open) => !open)}
          className="flex items-center gap-2 text-xs font-medium text-foreground outline-none hover:text-foreground/90 focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <span>Plugins</span>
          <span className="rounded-full bg-well px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground">
            {plugins.length}
          </span>
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 text-faint transition-transform", pluginsOpen && "rotate-90")}
          />
        </button>
        {pluginsOpen && (
          <div className="mt-2.5 divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
            {plugins.map((plugin) => {
              const enabled = !state.disabledPlugins.includes(plugin.id);
              return (
                <div key={plugin.id} className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{plugin.name}</span>
                      <span className="rounded border border-accent/25 bg-accent/10 px-1.5 py-0.5 text-2xs font-medium text-accent">
                        {plugin.scope}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">{plugin.description}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <button
                      type="button"
                      aria-label={`Copy ${plugin.name}`}
                      onClick={() => copyPlugin(plugin)}
                      className="inline-flex size-7 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {copiedId === plugin.id ? <Check aria-hidden className="size-3.5 text-accent" /> : <Copy aria-hidden className="size-3.5" />}
                    </button>
                    <Switch
                      aria-label={`Enable ${plugin.name} plugin`}
                      checked={enabled}
                      onCheckedChange={(checked) => togglePlugin(plugin.id, checked)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Danger Zone */}
      <section aria-label="Danger Zone">
        <h3 className="mb-2 text-xs font-medium text-foreground">Danger Zone</h3>
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-hairline bg-veil-card/40 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Delete project</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Permanently delete <span className="font-medium text-foreground">{state.name}</span>.
            </p>
          </div>
          {confirmDelete ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                data-testid="cli-project-confirm-delete"
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete();
                }}
              >
                <Trash2 aria-hidden className="size-3.5" />
                Confirm Delete
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="cli-project-delete-btn"
              onClick={() => setConfirmDelete(true)}
            >
              Delete Project
            </Button>
          )}
        </div>
      </section>
    </div>
  );
}
