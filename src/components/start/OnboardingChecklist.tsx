import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  FolderGit2,
  FolderOpen,
  KeyRound,
  Monitor,
  RefreshCw,
  Server,
  Sparkles,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { BrowserImportDialog } from "@/components/browser/BrowserImportDialog";
import { Button } from "@/components/ui/button";
import { api, errorMessage, type ComputerPermissionId, type ComputerPermissionStatus } from "@/lib/api";
import { checkAgentReadiness, type AgentReadiness } from "@/lib/agentReadiness";
import { startAgentSetup } from "@/lib/agentSetupFlow";
import { cn } from "@/lib/cn";
import {
  openLocalProject,
  openProjectStart,
  openRecentProject,
  projectStart,
  type FoundProject,
} from "@/lib/projectStart";
import { openQuickSetup } from "@/lib/quickSetup";
import { refreshHarnesses, useSessionStore } from "@/lib/sessions";
import { discoverSshConfigHosts, type SafeSshHostEntry } from "@/lib/sshConfigDiscovery";

export interface OnboardingChecklistProps {
  /** Called after the user picks or opens a project so a host screen (e.g. IntroScreen or Dialog) can close. */
  onProjectChosen?: () => void;
  /** Optional shortcut to Settings › Agents. */
  onOpenAgentsSettings?: () => void;
  /** Optional handler to launch the full 3-step 60-Second Quick Setup flow. */
  onLaunchQuickSetup?: () => void;
}

/**
 * Interactive local-first setup checklist shared by the Intro screen's final
 * step and the Start screen's Quick Setup sheet:
 *   1. Coding agents (live CLI detection & login readiness)
 *   2. First project (open folder, clone from GitHub, or attach detected repos)
 *   3. Built-in browser logins (one-click Chrome/Arc/Brave/Edge/Firefox import)
 *   4. Desktop control permissions (macOS Accessibility & Screen Recording)
 */
export function OnboardingChecklist({
  onProjectChosen,
  onOpenAgentsSettings,
  onLaunchQuickSetup,
}: OnboardingChecklistProps) {
  const store = useSessionStore();
  const [readiness, setReadiness] = useState<Record<string, AgentReadiness>>({});
  const [checkingAgents, setCheckingAgents] = useState(false);

  const [foundProjects, setFoundProjects] = useState<FoundProject[]>([]);
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);

  const [sshHosts, setSshHosts] = useState<SafeSshHostEntry[]>([]);

  const [importOpen, setImportOpen] = useState(false);
  const [importedSummary, setImportedSummary] = useState<string | null>(null);

  const [permissions, setPermissions] = useState<ComputerPermissionStatus | null>(null);
  const [checkingPerms, setCheckingPerms] = useState(false);

  const availableHarnesses = useMemo(
    () => (Array.isArray(store.harnesses) ? store.harnesses.filter((h) => h.available) : []),
    [store.harnesses],
  );
  const availableKey = availableHarnesses.map((h) => h.id).join(",");

  const probeAgents = useCallback(async () => {
    setCheckingAgents(true);
    try {
      const targets = availableHarnesses.slice(0, 4);
      const entries = await Promise.all(
        targets.map(async (h) => {
          try {
            return [h.id, await checkAgentReadiness(h.id)] as const;
          } catch {
            return [h.id, { state: "unknown", checkedAt: null, version: null } as AgentReadiness] as const;
          }
        }),
      );
      setReadiness(Object.fromEntries(entries));
    } finally {
      setCheckingAgents(false);
    }
  }, [availableHarnesses]);

  useEffect(() => {
    if (!availableKey) return;
    let active = true;
    setCheckingAgents(true);
    const targets = availableHarnesses.slice(0, 4);
    Promise.all(
      targets.map(async (h) => {
        try {
          return [h.id, await checkAgentReadiness(h.id)] as const;
        } catch {
          return [h.id, { state: "unknown", checkedAt: null, version: null } as AgentReadiness] as const;
        }
      }),
    )
      .then((entries) => {
        if (active) setReadiness(Object.fromEntries(entries));
      })
      .finally(() => {
        if (active) setCheckingAgents(false);
      });
    return () => {
      active = false;
    };
  }, [availableKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let active = true;
    projectStart
      .found()
      .then((list) => {
        if (active) setFoundProjects(Array.isArray(list) ? list.slice(0, 3) : []);
      })
      .catch(() => {
        if (active) setFoundProjects([]);
      });
    discoverSshConfigHosts()
      .then((hosts) => {
        if (active) setSshHosts(hosts);
      })
      .catch(() => {
        if (active) setSshHosts([]);
      });
    return () => {
      active = false;
    };
  }, []);

  const refreshPermissions = useCallback(async () => {
    setCheckingPerms(true);
    try {
      const status = await api.computerPermissionStatus();
      if (status && typeof status === "object" && "platform" in status) {
        setPermissions(status);
      }
    } catch {
      setPermissions(null);
    } finally {
      setCheckingPerms(false);
    }
  }, []);

  useEffect(() => {
    void refreshPermissions();
  }, [refreshPermissions]);

  const readyAgents = availableHarnesses.filter((h) => readiness[h.id]?.state === "ready");
  const agentsDone = readyAgents.length > 0;
  const projectCount = Array.isArray(store.projects) ? store.projects.filter((p) => !p.archived).length : 0;
  const projectDone = projectCount > 0;
  const showMacPermissions =
    permissions?.platform === "macos" && Array.isArray(permissions.permissions) && permissions.permissions.length > 0;
  const accessibilityState = permissions?.permissions.find((p) => p.id === "accessibility")?.status;
  const screenshotsState = permissions?.permissions.find((p) => p.id === "screenshots")?.status;
  const macPermissionsDone =
    showMacPermissions &&
    accessibilityState === "granted" &&
    screenshotsState === "granted";

  const knownProjectPaths = useMemo(
    () => new Set((Array.isArray(store.projects) ? store.projects : []).map((p) => p.path)),
    [store.projects],
  );
  const suggestedRepos = useMemo(
    () => foundProjects.filter((p) => !knownProjectPaths.has(p.path)).slice(0, 3),
    [foundProjects, knownProjectPaths],
  );

  const totalSteps = showMacPermissions ? 4 : 3;
  const doneSteps =
    (agentsDone ? 1 : 0) +
    (projectDone ? 1 : 0) +
    (importedSummary ? 1 : 0) +
    (macPermissionsDone ? 1 : 0);

  const handleRecheckAgents = async () => {
    setCheckingAgents(true);
    try {
      await refreshHarnesses().catch(() => undefined);
      await probeAgents();
    } finally {
      setCheckingAgents(false);
    }
  };

  const handleOpenFolder = async () => {
    setProjectError(null);
    try {
      const project = await openLocalProject();
      if (project) onProjectChosen?.();
    } catch (cause) {
      setProjectError(errorMessage(cause));
    }
  };

  const handleOpenGithub = () => {
    onProjectChosen?.();
    openProjectStart("github");
  };

  const handleAttachFound = async (path: string) => {
    setProjectError(null);
    setOpeningPath(path);
    try {
      await openRecentProject(path);
      onProjectChosen?.();
    } catch (cause) {
      setProjectError(errorMessage(cause));
    } finally {
      setOpeningPath(null);
    }
  };

  const handleOpenPermission = async (permission: ComputerPermissionId) => {
    try {
      const next = await api.computerOpenPermission(permission);
      if (next && typeof next === "object" && "platform" in next) {
        setPermissions(next);
      }
    } catch {
      /* ignore when outside Tauri */
    }
  };

  const handleOpenQuickSetup = () => {
    if (onLaunchQuickSetup) {
      onLaunchQuickSetup();
    } else {
      openQuickSetup();
    }
  };

  const handleInlineSignIn = (harnessId: string) => {
    if (harnessId === "antigravity") {
      // Antigravity requires an asynchronous browser OAuth + code-exchange flow;
      // route directly into Settings → Agents (or the 60s guided flow) where the
      // full code-exchange UI lives instead of starting an unreachable background login.
      if (onOpenAgentsSettings) {
        onOpenAgentsSettings();
      } else {
        handleOpenQuickSetup();
      }
    } else {
      void startAgentSetup(harnessId, "login", { chain: false }).catch(() => undefined);
    }
  };

  return (
    <div className="space-y-2.5" data-testid="onboarding-checklist">
      <div className="flex min-h-5 items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground/80">Quick setup</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="h-5 rounded-full px-2 text-2xs"
            data-testid="onboarding-open-quick-setup"
            onClick={handleOpenQuickSetup}
          >
            60s guided flow
          </Button>
        </div>
        <span className="tabular-nums">
          {doneSteps} of {totalSteps} ready
        </span>
      </div>

      <ul className="grid gap-2">
        {/* 1. Coding agents */}
        <li
          data-testid="onboarding-step-agents"
          className="rounded-xl border border-border bg-raised px-4 py-3"
        >
          <div className="flex items-start gap-3">
            <StepIcon done={agentsDone} icon={Sparkles} />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">Coding agents</span>
                <div className="flex items-center gap-1.5">
                  {onOpenAgentsSettings && (
                    <Button type="button" size="xs" variant="outline" className="rounded-full text-xs" onClick={onOpenAgentsSettings}>
                      Configure
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="rounded-full"
                    disabled={checkingAgents}
                    aria-label="Re-check coding agents"
                    onClick={() => void handleRecheckAgents()}
                  >
                    {checkingAgents ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw className="size-3" />}
                  </Button>
                </div>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {availableHarnesses.length === 0
                  ? "No coding agent CLI detected yet. Install Claude Code or Codex, then re-check."
                  : agentsDone
                    ? `${readyAgents.map((h) => h.name).join(", ")} ready to run.`
                    : `${availableHarnesses.map((h) => h.name).join(", ")} installed — sign in to start sessions.`}
              </p>
              {availableHarnesses.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {availableHarnesses.slice(0, 4).map((h) => {
                    const state = readiness[h.id]?.state;
                    const canInlineSignIn = state === "signed_out" && (h.installable || h.id === "antigravity");
                    return canInlineSignIn ? (
                      <button
                        key={h.id}
                        type="button"
                        data-testid={`onboarding-signin-${h.id}`}
                        onClick={() => handleInlineSignIn(h.id)}
                        className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2 py-0.5 text-xs text-muted-foreground outline-none transition-colors hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                      >
                        {h.name}
                        <span className="text-warning">· sign in</span>
                      </button>
                    ) : (
                      <span
                        key={h.id}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs",
                          state === "ready"
                            ? "border-add/40 bg-add/10 text-foreground"
                            : "border-hairline bg-well text-muted-foreground",
                        )}
                      >
                        {state === "ready" && <Check aria-hidden className="size-2.5 text-add" />}
                        {h.name}
                        {state === "signed_out" && <span className="text-warning">· sign in</span>}
                      </span>
                    );
                  })}
                </div>
              )}
              {sshHosts.length > 0 && (
                <div className="flex items-center gap-1.5 pt-0.5 text-2xs text-muted-foreground" data-testid="onboarding-ssh-summary">
                  <Server aria-hidden className="size-3 shrink-0" />
                  <span>
                    {sshHosts.length} SSH {sshHosts.length === 1 ? "host" : "hosts"} found in ~/.ssh/config
                  </span>
                </div>
              )}
            </div>
          </div>
        </li>

        {/* 2. Open a project */}
        <li
          data-testid="onboarding-step-project"
          className="rounded-xl border border-border bg-raised px-4 py-3"
        >
          <div className="flex items-start gap-3">
            <StepIcon done={projectDone} icon={FolderOpen} />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">Open a project</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="rounded-full text-xs"
                    data-testid="onboarding-open-folder"
                    onClick={() => void handleOpenFolder()}
                  >
                    Open folder
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="rounded-full text-xs"
                    data-testid="onboarding-clone-github"
                    onClick={handleOpenGithub}
                  >
                    Clone GitHub
                  </Button>
                </div>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {projectDone
                  ? `${projectCount} ${projectCount === 1 ? "project" : "projects"} added. Pick another folder or clone from GitHub anytime.`
                  : "Pick a folder or clone from GitHub. Works without an account."}
              </p>
              {suggestedRepos.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5" data-testid="onboarding-found-repos">
                  {suggestedRepos.map((repo) => (
                    <button
                      key={repo.path}
                      type="button"
                      disabled={openingPath !== null}
                      onClick={() => void handleAttachFound(repo.path)}
                      className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-hairline bg-well px-2.5 text-xs text-foreground outline-none transition-colors hover:border-hairline-strong hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                    >
                      {openingPath === repo.path ? (
                        <ProcessingMark decorative className="size-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <FolderGit2 aria-hidden className="size-3 shrink-0 text-faint" />
                      )}
                      <span className="max-w-[10rem] truncate">{repo.name}</span>
                    </button>
                  ))}
                </div>
              )}
              {projectError && (
                <p role="alert" className="text-xs text-destructive">
                  {projectError}
                </p>
              )}
            </div>
          </div>
        </li>

        {/* 3. Built-in browser logins */}
        <li
          data-testid="onboarding-step-browser"
          className="rounded-xl border border-border bg-raised px-4 py-3"
        >
          <div className="flex items-start gap-3">
            <StepIcon done={Boolean(importedSummary)} icon={KeyRound} />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  Browser logins <span className="font-normal text-muted-foreground">· optional</span>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="rounded-full text-xs"
                  data-testid="onboarding-import-browser"
                  onClick={() => setImportOpen(true)}
                >
                  Import logins…
                </Button>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {importedSummary ??
                  "Copy active sessions from Chrome, Arc, Brave, Edge, or Firefox into TerminalX Browser."}
              </p>
            </div>
          </div>
        </li>

        {/* 4. macOS desktop control permissions */}
        {showMacPermissions && (
          <li
            data-testid="onboarding-step-permissions"
            className="rounded-xl border border-border bg-raised px-4 py-3"
          >
            <div className="flex items-start gap-3">
              <StepIcon done={macPermissionsDone} icon={Monitor} />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    Desktop control <span className="font-normal text-muted-foreground">· optional</span>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="rounded-full"
                    disabled={checkingPerms}
                    aria-label="Re-check desktop permissions"
                    onClick={() => void refreshPermissions()}
                  >
                    {checkingPerms ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw className="size-3" />}
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {macPermissionsDone
                    ? "Accessibility and Screen Recording are granted for computer use."
                    : "Grant Accessibility and Screen Recording so agents can inspect and control desktop apps."}
                </p>
                {!macPermissionsDone && (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {accessibilityState !== "granted" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="rounded-full text-xs"
                        onClick={() => void handleOpenPermission("accessibility")}
                      >
                        Grant Accessibility
                      </Button>
                    )}
                    {screenshotsState !== "granted" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="rounded-full text-xs"
                        onClick={() => void handleOpenPermission("screenshots")}
                      >
                        Grant Screen Recording
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </li>
        )}
      </ul>

      <BrowserImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={(res) =>
          setImportedSummary(
            `Imported ${res.imported} ${res.imported === 1 ? "cookie" : "cookies"} across ${res.domainsImported} ${res.domainsImported === 1 ? "site" : "sites"}.`,
          )
        }
      />
    </div>
  );
}

function StepIcon({ done, icon: Icon }: { done: boolean; icon: typeof Sparkles }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border",
        done
          ? "border-add/40 bg-add/15 text-add"
          : "border-hairline bg-well text-muted-foreground",
      )}
    >
      {done ? <Check className="size-3" /> : <Icon className="size-3" />}
    </span>
  );
}
