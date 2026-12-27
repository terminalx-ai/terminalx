import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  Layers,
  RefreshCw,
  Server,
  Sparkles,
  Zap,
} from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import {
  ModelSelectionDialog,
  type ModelSelectionValue,
} from "@/components/models/ModelSelectionDialog";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { checkAgentReadiness, type AgentReadiness } from "@/lib/agentReadiness";
import {
  cancelAgentSetup,
  setupActive,
  startAgentSetup,
  useAgentSetupFlows,
} from "@/lib/agentSetupFlow";
import { antigravity, errorMessage, type AntigravitySignInStatus } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { refreshPairedMachines } from "@/lib/machineConnections";
import { refreshModels } from "@/lib/models";
import {
  DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  getSidekickSettings,
  setSidekickSettings,
  type DualModelLoadoutSettings,
} from "@/lib/modelLoadouts";
import { setPrefs, usePrefs } from "@/lib/prefs";
import {
  openLocalProject,
  openRecentProject,
  projectStart,
  type FoundProject,
} from "@/lib/projectStart";
import { completeQuickSetup, dismissQuickSetup } from "@/lib/quickSetup";
import { openNewSessionWithPrompt, refreshHarnesses, useSessionStore } from "@/lib/sessions";
import {
  discoverSshConfigHosts,
  type SafeSshHostEntry,
} from "@/lib/sshConfigDiscovery";
import { deployMessage, sshConnectAndPair } from "@/lib/sshFleet";
import type { HarnessInfo } from "@/types/session";

export type QuickSetupStep = 0 | 1 | 2;

export const STARTER_SWARM_PROMPT =
  "/swarm Inspect this repository, map the key modules and tests, and suggest high-impact improvements.";

const STEPS = [
  { id: 0 as QuickSetupStep, label: "Agents", title: "Detected coding agents" },
  { id: 1 as QuickSetupStep, label: "Fleet", title: "Optional SSH fleet discovery" },
  { id: 2 as QuickSetupStep, label: "Defaults", title: "Smart starter defaults" },
] as const;

type SshPairState =
  | { phase: "idle" }
  | { phase: "pairing" }
  | { phase: "paired"; machineName: string }
  | { phase: "error"; message: string };

export interface QuickSetupFlowProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialStep?: QuickSetupStep;
  onOpenSettings?: (tab?: "agents" | "machines" | "shortcuts") => void;
  onCompleted?: () => void;
}

function defaultSidekickPresetForAgent(agent: string | null): string {
  return agent === "codex" ? "codex-fast" : "frontier-fast";
}

function readinessLabel(harness: HarnessInfo, readiness?: AgentReadiness): string {
  if (!harness.available) return "Not installed";
  const state = readiness?.state;
  if (state === "ready") return "Ready";
  if (state === "signed_out") return "Sign in needed";
  if (state === "missing") return "Not installed";
  return "Detected";
}

/**
 * 60-Second Guided First-Run Quick Setup:
 *  - Step 1: Detected Agents (auto-probes CLIs & auth readiness, 1-click inline browser sign-in or install hint)
 *  - Step 2: Optional Fleet Discovery (safe read-only `~/.ssh/config` parser, 1-click pairing, skippable)
 *  - Step 3: Smart Starter Defaults (primary model picker, Lead+Sidekick loadout toggle, 1-click project or Swarm launch)
 *
 * 100% local-first, zero telemetry, works completely signed out, and skippable at any time.
 */
export function QuickSetupFlow({
  open,
  onOpenChange,
  initialStep = 0,
  onOpenSettings,
  onCompleted,
}: QuickSetupFlowProps) {
  const store = useSessionStore();
  const prefs = usePrefs();
  const setupFlows = useAgentSetupFlows();

  const [step, setStep] = useState<QuickSetupStep>(initialStep);
  const [readiness, setReadiness] = useState<Record<string, AgentReadiness>>({});
  const [checkingAgents, setCheckingAgents] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [agyFlow, setAgyFlow] = useState<AntigravitySignInStatus | null>(null);
  const [agyCode, setAgyCode] = useState("");
  const [agyBusy, setAgyBusy] = useState(false);
  const [agyError, setAgyError] = useState<string | null>(null);
  const openedAgyUrlRef = useRef<string | null>(null);

  const [sshHosts, setSshHosts] = useState<SafeSshHostEntry[]>([]);
  const [loadingSsh, setLoadingSsh] = useState(false);
  const [pairStates, setPairStates] = useState<Record<string, SshPairState>>({});

  const [sidekickSettings, setSidekickState] = useState<DualModelLoadoutSettings>({
    ...DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  });
  const [savingSidekick, setSavingSidekick] = useState(false);
  const [sidekickError, setSidekickError] = useState<string | null>(null);

  const [foundProjects, setFoundProjects] = useState<FoundProject[]>([]);
  const [openingProjectPath, setOpeningProjectPath] = useState<string | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const harnesses = useMemo(
    () => (Array.isArray(store.harnesses) ? store.harnesses : []),
    [store.harnesses],
  );

  const orderedHarnesses = useMemo(() => {
    const score = (h: HarnessInfo) => {
      const r = readiness[h.id]?.state;
      if (r === "ready") return 0;
      if (h.available) return 1;
      if (h.installable) return 2;
      return 3;
    };
    return [...harnesses].sort((a, b) => score(a) - score(b));
  }, [harnesses, readiness]);

  const harnessIdsKey = harnesses.map((h) => `${h.id}:${h.available ? 1 : 0}`).join(",");

  useEffect(() => {
    if (open) {
      setStep(initialStep);
      setLaunchError(null);
    }
  }, [open, initialStep]);

  const probeAgents = useCallback(async (targets: readonly HarnessInfo[]) => {
    const available = targets.filter((h) => h.available);
    if (available.length === 0) {
      setReadiness({});
      return;
    }
    setCheckingAgents(true);
    try {
      const entries = await Promise.all(
        available.map(async (h) => {
          try {
            return [h.id, await checkAgentReadiness(h.id)] as const;
          } catch {
            return [
              h.id,
              { state: "unknown", checkedAt: null, version: null } as AgentReadiness,
            ] as const;
          }
        }),
      );
      setReadiness(Object.fromEntries(entries));
    } finally {
      setCheckingAgents(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void probeAgents(harnesses);
  }, [open, harnessIdsKey, probeAgents]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshSshHosts = useCallback(async () => {
    setLoadingSsh(true);
    try {
      const discovered = await discoverSshConfigHosts();
      setSshHosts(discovered);
    } finally {
      setLoadingSsh(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshSshHosts();
  }, [open, refreshSshHosts]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    getSidekickSettings()
      .then((loaded) => {
        if (active && loaded && typeof loaded === "object") {
          setSidekickState(loaded);
        }
      })
      .catch(() => {
        /* Outside Tauri or runtime unavailable; keep local default. */
      });

    projectStart
      .found()
      .then((list) => {
        if (active) setFoundProjects(Array.isArray(list) ? list.slice(0, 3) : []);
      })
      .catch(() => {
        if (active) setFoundProjects([]);
      });

    return () => {
      active = false;
    };
  }, [open]);

  const readyCount = useMemo(
    () => harnesses.filter((h) => h.available && readiness[h.id]?.state === "ready").length,
    [harnesses, readiness],
  );
  const detectedCount = useMemo(
    () => harnesses.filter((h) => h.available).length,
    [harnesses],
  );

  const selectedAgent = useMemo(() => {
    if (prefs.lastAgentChosen && prefs.lastAgent) return prefs.lastAgent;
    const ready = harnesses.find((h) => h.available && readiness[h.id]?.state === "ready");
    if (ready) return ready.id;
    const available = harnesses.find((h) => h.available);
    return available?.id ?? prefs.lastAgent ?? "claude";
  }, [prefs.lastAgent, prefs.lastAgentChosen, harnesses, readiness]);

  const modelValue: ModelSelectionValue = useMemo(
    () => ({
      agent: selectedAgent,
      model: selectedAgent ? (prefs.lastModel[selectedAgent] ?? null) : null,
      effort: selectedAgent ? (prefs.lastEffort[selectedAgent] ?? null) : null,
    }),
    [selectedAgent, prefs.lastModel, prefs.lastEffort],
  );

  const handleModelChange = useCallback(
    (next: ModelSelectionValue) => {
      const agent = next.agent ?? selectedAgent;
      if (!agent) return;
      const nextModels = { ...prefs.lastModel };
      if (next.model) nextModels[agent] = next.model;
      else delete nextModels[agent];

      const nextEfforts = { ...prefs.lastEffort };
      if (next.effort) nextEfforts[agent] = next.effort;
      else delete nextEfforts[agent];

      setPrefs({
        lastAgent: agent,
        lastAgentChosen: true,
        lastModel: nextModels,
        lastEffort: nextEfforts,
      });
    },
    [prefs.lastEffort, prefs.lastModel, selectedAgent],
  );

  const handleToggleSidekick = useCallback(
    async (enabled: boolean) => {
      setSidekickError(null);
      setSavingSidekick(true);
      const next: DualModelLoadoutSettings = {
        ...sidekickSettings,
        enabled,
        activeProfileId:
          sidekickSettings.activeProfileId ?? defaultSidekickPresetForAgent(selectedAgent),
      };
      setSidekickState(next);
      try {
        const saved = await setSidekickSettings(next);
        if (saved && typeof saved === "object") {
          setSidekickState(saved);
        }
      } catch (cause) {
        setSidekickError(errorMessage(cause));
      } finally {
        setSavingSidekick(false);
      }
    },
    [sidekickSettings, selectedAgent],
  );

  const handleRecheckAgents = useCallback(async () => {
    setCheckingAgents(true);
    try {
      await refreshHarnesses().catch(() => undefined);
      await probeAgents(harnesses);
    } finally {
      setCheckingAgents(false);
    }
  }, [harnesses, probeAgents]);

  // Poll Antigravity sign-in status while starting / waiting / verifying, auto-opening
  // the browser once the asynchronous authorization URL arrives.
  useEffect(() => {
    if (!open || !agyFlow || !["starting", "waiting", "verifying"].includes(agyFlow.phase)) {
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await antigravity.signInStatus();
        if (cancelled) return;
        setAgyFlow(next);
        if (next.authorizationUrl && openedAgyUrlRef.current !== next.authorizationUrl) {
          openedAgyUrlRef.current = next.authorizationUrl;
          void openExternalWebUrl(next.authorizationUrl).catch(() => {});
        }
        if (next.phase === "signed_in") {
          setAgyCode("");
          setAgyError(null);
          void refreshModels();
          await probeAgents(harnesses);
        } else if (next.phase === "failed" && next.error) {
          setAgyError(next.error);
        }
      } catch {
        /* ignore transient poll error */
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, agyFlow?.phase, harnesses, probeAgents]);

  const handleAntigravitySignIn = useCallback(async () => {
    setAgyBusy(true);
    setAgyError(null);
    setAgyCode("");
    openedAgyUrlRef.current = null;
    try {
      const status = await antigravity.signInStart("local");
      setAgyFlow(status);
      if (status?.authorizationUrl) {
        openedAgyUrlRef.current = status.authorizationUrl;
        void openExternalWebUrl(status.authorizationUrl).catch(() => {});
      }
      if (status?.phase === "signed_in") {
        void refreshModels();
        await probeAgents(harnesses);
      } else if (status?.phase === "failed" && status.error) {
        setAgyError(status.error);
      }
    } catch (cause) {
      setAgyError(errorMessage(cause));
    } finally {
      setAgyBusy(false);
    }
  }, [harnesses, probeAgents]);

  const handleAntigravitySubmitCode = useCallback(async () => {
    const flowId = agyFlow?.flowId;
    const trimmed = agyCode.trim();
    if (!flowId || !trimmed) return;
    setAgyBusy(true);
    setAgyError(null);
    try {
      const next = await antigravity.signInComplete(flowId, trimmed);
      setAgyFlow(next);
      setAgyCode("");
      if (next.phase === "signed_in") {
        void refreshModels();
        await probeAgents(harnesses);
      } else if (next.phase === "failed" && next.error) {
        setAgyError(next.error);
      }
    } catch (cause) {
      setAgyError(errorMessage(cause));
    } finally {
      setAgyBusy(false);
    }
  }, [agyCode, agyFlow?.flowId, harnesses, probeAgents]);

  const handleAntigravityCancel = useCallback(async () => {
    setAgyBusy(true);
    try {
      const next = await antigravity.signInCancel();
      setAgyFlow(next);
      setAgyCode("");
      setAgyError(null);
      openedAgyUrlRef.current = null;
    } catch (cause) {
      setAgyError(errorMessage(cause));
    } finally {
      setAgyBusy(false);
    }
  }, []);

  const handleCopyInstallHint = useCallback((id: string, hint: string) => {
    void copyText(hint)
      .then(() => {
        setCopiedId(id);
        setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
      })
      .catch(() => {});
  }, []);

  const handlePairSshHost = useCallback(async (host: SafeSshHostEntry) => {
    setPairStates((prev) => ({ ...prev, [host.alias]: { phase: "pairing" } }));
    try {
      const result = await sshConnectAndPair({
        target: host.alias,
        sshPort: host.port,
        identityFile: null,
        configPath: null,
        version: "latest",
        launcherId: "desktop-quick-setup",
        localPort: null,
        ownershipMode: "auto",
        delivery: {
          strategy: "downloadWithUploadFallback",
          downloadUrlTemplate: "",
        },
        trustHostKey: null,
      });
      if (result.machine) {
        void refreshPairedMachines().catch(() => {});
        setPairStates((prev) => ({
          ...prev,
          [host.alias]: {
            phase: "paired",
            machineName: result.machine!.name,
          },
        }));
      } else if (result.fallbackToManualPair) {
        setPairStates((prev) => ({
          ...prev,
          [host.alias]: {
            phase: "error",
            message:
              result.fallbackReason?.trim() ||
              "Automatic pairing requires manual pairing on this host. Complete pairing in Settings → Machines.",
          },
        }));
      } else {
        setPairStates((prev) => ({
          ...prev,
          [host.alias]: {
            phase: "error",
            message:
              deployMessage(result.deploy?.message?.trim() ?? "") ||
              "Remote runtime health check failed on this host. Verify SSH access and try again.",
          },
        }));
      }
    } catch (cause) {
      setPairStates((prev) => ({
        ...prev,
        [host.alias]: { phase: "error", message: errorMessage(cause) },
      }));
    }
  }, []);

  const finishAndClose = useCallback(() => {
    completeQuickSetup();
    onOpenChange(false);
    onCompleted?.();
  }, [onCompleted, onOpenChange]);

  const skipAndClose = useCallback(() => {
    dismissQuickSetup();
    onOpenChange(false);
  }, [onOpenChange]);

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        dismissQuickSetup();
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  const handleOpenFolder = useCallback(async () => {
    setLaunchError(null);
    try {
      const project = await openLocalProject();
      if (project) {
        finishAndClose();
      }
    } catch (cause) {
      setLaunchError(errorMessage(cause));
    }
  }, [finishAndClose]);

  const handleAttachFoundProject = useCallback(
    async (path: string) => {
      setLaunchError(null);
      setOpeningProjectPath(path);
      try {
        await openRecentProject(path);
        finishAndClose();
      } catch (cause) {
        setLaunchError(errorMessage(cause));
      } finally {
        setOpeningProjectPath(null);
      }
    },
    [finishAndClose],
  );

  const handleLaunchSwarmTask = useCallback(() => {
    setLaunchError(null);
    const activeProjects = Array.isArray(store.projects)
      ? store.projects.filter((project) => !project.archived)
      : [];
    const targetProjectPath =
      activeProjects[0]?.path ?? foundProjects[0]?.path ?? undefined;
    completeQuickSetup();
    onOpenChange(false);
    onCompleted?.();
    openNewSessionWithPrompt(
      STARTER_SWARM_PROMPT,
      targetProjectPath ? { projectPath: targetProjectPath } : { chat: true },
    );
  }, [foundProjects, onCompleted, onOpenChange, store.projects]);

  const activeProjects = useMemo(
    () => (Array.isArray(store.projects) ? store.projects.filter((p) => !p.archived) : []),
    [store.projects],
  );

  const suggestedRepos = useMemo(() => {
    const known = new Set(activeProjects.map((p) => p.path));
    return foundProjects.filter((p) => !known.has(p.path)).slice(0, 3);
  }, [activeProjects, foundProjects]);

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        width="max-w-[38rem]"
        data-testid="quick-setup-dialog"
        className="gap-4 rounded-2xl p-6"
      >
        <DialogHeader className="space-y-1.5 pr-6">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="text-base font-semibold">60-Second Quick Setup</DialogTitle>
            <span className="rounded-full border border-hairline bg-well px-2 py-0.5 text-2xs text-muted-foreground">
              Local-first · No account needed
            </span>
          </div>
          <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
            {STEPS[step].title} — skip any step or reopen anytime from Settings → General.
          </DialogDescription>
        </DialogHeader>

        {/* Stepper pills */}
        <nav aria-label="Quick setup steps" className="grid grid-cols-3 gap-1.5">
          {STEPS.map((item) => {
            const active = item.id === step;
            const passed = item.id < step;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`quick-setup-tab-${item.id}`}
                aria-current={active ? "step" : undefined}
                onClick={() => setStep(item.id)}
                className={cn(
                  "flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                  active
                    ? "border-accent/60 bg-accent/10 font-medium text-foreground"
                    : "border-hairline bg-well text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full text-2xs font-medium",
                    passed
                      ? "bg-add/15 text-add"
                      : active
                        ? "bg-accent text-accent-foreground"
                        : "bg-muted text-muted-foreground",
                  )}
                >
                  {passed ? <Check className="size-2.5" /> : item.id + 1}
                </span>
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Step 1: Detected Agents */}
        {step === 0 && (
          <section
            aria-label="Detected coding agents"
            data-testid="quick-setup-step-agents"
            className="space-y-3"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {detectedCount === 0
                  ? "No coding agent CLIs detected yet."
                  : `${detectedCount} detected · ${readyCount} ready to run`}
              </span>
              <div className="flex items-center gap-1.5">
                {onOpenSettings && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="rounded-full text-xs"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenSettings("agents");
                    }}
                  >
                    All agent settings
                  </Button>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="rounded-full text-xs"
                  disabled={checkingAgents}
                  aria-label="Re-check coding agents"
                  onClick={() => void handleRecheckAgents()}
                >
                  {checkingAgents ? (
                    <ProcessingMark tone="current" decorative className="size-3" />
                  ) : (
                    <RefreshCw className="size-3" />
                  )}
                  Re-check
                </Button>
              </div>
            </div>

            {orderedHarnesses.length === 0 ? (
              <div className="rounded-xl border border-hairline bg-well px-4 py-4 text-xs text-muted-foreground">
                Install Claude Code, Codex, Antigravity, Gemini CLI, or OpenCode, then click Re-check.
              </div>
            ) : (
              <ul className="grid max-h-72 gap-2 overflow-y-auto pr-0.5 scrollbar-thin">
                {orderedHarnesses.map((harness) => {
                  const info = readiness[harness.id];
                  const flow = setupFlows[harness.id];
                  const isRunning = setupActive(flow) && flow.phase !== "failed";
                  const isReady = harness.available && info?.state === "ready";
                  const isAntigravity = harness.id === "antigravity";
                  const statusText = checkingAgents && harness.available && !info
                    ? "Checking…"
                    : isRunning
                      ? flow.step === "install"
                        ? "Installing…"
                        : "Signing in…"
                      : readinessLabel(harness, info);

                  return (
                    <li
                      key={harness.id}
                      data-testid={`quick-setup-agent-${harness.id}`}
                      className={cn(
                        "rounded-xl border bg-raised px-3.5 py-2.5",
                        isReady ? "border-add/35" : "border-border",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden
                            className="grid size-7 shrink-0 place-items-center rounded-lg bg-well"
                          >
                            <AgentMark id={harness.id} className="size-4" decorative />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                              <span className="truncate">{harness.name}</span>
                              {info?.version && (
                                <span className="font-mono text-2xs font-normal text-faint">
                                  {info.version}
                                </span>
                              )}
                            </div>
                            <p
                              className={cn(
                                "text-2xs",
                                isReady
                                  ? "text-add"
                                  : info?.state === "signed_out"
                                    ? "text-warning"
                                    : "text-muted-foreground",
                              )}
                            >
                              {statusText}
                            </p>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {isReady ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-add/15 px-2 py-0.5 text-2xs font-medium text-add">
                              <Check className="size-3" />
                              Ready
                            </span>
                          ) : isRunning ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="rounded-full text-xs"
                              onClick={() => cancelAgentSetup(harness.id)}
                            >
                              Cancel
                            </Button>
                          ) : isAntigravity && harness.available ? (
                            agyFlow && ["starting", "waiting", "verifying"].includes(agyFlow.phase) ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                className="rounded-full text-xs"
                                disabled={agyBusy}
                                onClick={() => void handleAntigravityCancel()}
                              >
                                Cancel
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="rounded-full text-xs"
                                disabled={agyBusy}
                                onClick={() => void handleAntigravitySignIn()}
                              >
                                {agyBusy ? "Starting…" : "Sign in"}
                              </Button>
                            )
                          ) : harness.installable ? (
                            <Button
                              type="button"
                              size="xs"
                              variant={harness.available ? "outline" : "secondary"}
                              className="rounded-full text-xs"
                              onClick={() =>
                                void startAgentSetup(
                                  harness.id,
                                  harness.available ? "login" : "install",
                                  { chain: !harness.available },
                                )
                              }
                            >
                              {harness.available ? "Sign in" : "Install & sign in"}
                            </Button>
                          ) : harness.installUrl ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="rounded-full text-xs"
                              onClick={() => void openExternalWebUrl(harness.installUrl)}
                            >
                              Guide
                              <ExternalLink className="size-3" />
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {isAntigravity &&
                        agyFlow &&
                        ["starting", "waiting", "verifying"].includes(agyFlow.phase) && (
                          <div
                            className="mt-2 space-y-2 rounded-lg border border-hairline bg-well p-2.5"
                            data-testid="quick-setup-agy-exchange"
                          >
                            <p className="text-2xs text-muted-foreground" role="status">
                              {agyFlow.phase === "starting"
                                ? "Starting Antigravity sign-in…"
                                : agyFlow.phase === "verifying"
                                  ? "Verifying code…"
                                  : "Sign in on antigravity.google, then paste the temporary verification code below."}
                            </p>
                            {agyFlow.authorizationUrl && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  className="rounded-full text-2xs"
                                  onClick={() => void openExternalWebUrl(agyFlow.authorizationUrl!)}
                                >
                                  Open sign-in page
                                  <ExternalLink className="size-3" />
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  className="rounded-full text-2xs"
                                  onClick={() =>
                                    handleCopyInstallHint("antigravity-auth-url", agyFlow.authorizationUrl!)
                                  }
                                >
                                  {copiedId === "antigravity-auth-url" ? (
                                    <>
                                      <Check className="size-3 text-add" />
                                      Copied
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="size-3" />
                                      Copy link
                                    </>
                                  )}
                                </Button>
                              </div>
                            )}
                            {agyFlow.phase === "waiting" && agyFlow.flowId && (
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={agyCode}
                                  onChange={(e) => setAgyCode(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && agyCode.trim() && !agyBusy) {
                                      void handleAntigravitySubmitCode();
                                    }
                                  }}
                                  placeholder="Paste verification code or callback URL…"
                                  data-testid="quick-setup-agy-code"
                                  className="h-7 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                                />
                                <Button
                                  type="button"
                                  size="xs"
                                  className="rounded-full text-2xs"
                                  disabled={agyBusy || !agyCode.trim()}
                                  data-testid="quick-setup-agy-submit"
                                  onClick={() => void handleAntigravitySubmitCode()}
                                >
                                  Complete sign-in
                                </Button>
                              </div>
                            )}
                          </div>
                        )}
                      {isAntigravity && agyError && (
                        <p className="mt-1.5 text-2xs text-destructive" role="alert">
                          {agyError}
                        </p>
                      )}

                      {!isReady && !harness.available && harness.installHint && (
                        <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-hairline bg-well px-2.5 py-1.5">
                          <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground">
                            {harness.installHint}
                          </code>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="h-5 rounded px-1.5 text-2xs"
                            aria-label={`Copy install command for ${harness.name}`}
                            onClick={() => handleCopyInstallHint(harness.id, harness.installHint)}
                          >
                            {copiedId === harness.id ? (
                              <Check className="size-3 text-add" />
                            ) : (
                              <Copy className="size-3" />
                            )}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {/* Step 2: Optional SSH Fleet Discovery */}
        {step === 1 && (
          <section
            aria-label="Optional SSH fleet discovery"
            data-testid="quick-setup-step-fleet"
            className="space-y-3"
          >
            <div className="flex items-start justify-between gap-2 text-xs text-muted-foreground">
              <p className="leading-relaxed">
                Read-only scan of <code className="font-mono text-foreground/80">~/.ssh/config</code>{" "}
                for remote dev boxes. Only alias, hostname, user, and port are read — wildcards,{" "}
                <code className="font-mono">Match</code> blocks, and keys are ignored.
              </p>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="shrink-0 rounded-full text-xs"
                disabled={loadingSsh}
                aria-label="Refresh SSH hosts"
                onClick={() => void refreshSshHosts()}
              >
                {loadingSsh ? (
                  <ProcessingMark tone="current" decorative className="size-3" />
                ) : (
                  <RefreshCw className="size-3" />
                )}
                Refresh
              </Button>
            </div>

            {loadingSsh && sshHosts.length === 0 ? (
              <div className="flex items-center gap-2 rounded-xl border border-hairline bg-well px-4 py-4 text-xs text-muted-foreground">
                <ProcessingMark decorative className="size-3.5" />
                Scanning ~/.ssh/config…
              </div>
            ) : sshHosts.length === 0 ? (
              <div
                data-testid="quick-setup-ssh-empty"
                className="rounded-xl border border-hairline bg-well px-4 py-4 text-xs text-muted-foreground"
              >
                <p className="font-medium text-foreground">No SSH hosts discovered</p>
                <p className="mt-1 leading-relaxed">
                  That’s completely fine — local coding works right away. You can pair remote
                  machines anytime in Settings → Machines.
                </p>
              </div>
            ) : (
              <ul
                data-testid="quick-setup-ssh-list"
                className="grid max-h-64 gap-2 overflow-y-auto pr-0.5 scrollbar-thin"
              >
                {sshHosts.map((host) => {
                  const pairState = pairStates[host.alias] ?? { phase: "idle" };
                  const endpoint = host.user ? `${host.user}@${host.hostName}` : host.hostName;
                  return (
                    <li
                      key={host.alias}
                      data-testid={`quick-setup-ssh-host-${host.alias}`}
                      className="rounded-xl border border-border bg-raised px-3.5 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden
                            className="grid size-7 shrink-0 place-items-center rounded-lg bg-well text-muted-foreground"
                          >
                            <Server className="size-3.5" />
                          </span>
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-foreground">
                              {host.alias}
                            </div>
                            <div className="truncate font-mono text-2xs text-muted-foreground">
                              {endpoint} · port {host.port}
                            </div>
                          </div>
                        </div>

                        <div className="shrink-0">
                          {pairState.phase === "paired" ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-add/15 px-2 py-0.5 text-2xs font-medium text-add">
                              <Check className="size-3" />
                              Paired
                            </span>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className="rounded-full text-xs"
                              data-testid={`quick-setup-pair-${host.alias}`}
                              disabled={pairState.phase === "pairing"}
                              onClick={() => void handlePairSshHost(host)}
                            >
                              {pairState.phase === "pairing" ? (
                                <>
                                  <ProcessingMark tone="current" decorative className="size-3" />
                                  Pairing…
                                </>
                              ) : pairState.phase === "error" ? (
                                "Retry"
                              ) : (
                                "Pair"
                              )}
                            </Button>
                          )}
                        </div>
                      </div>
                      {pairState.phase === "error" && (
                        <p className="mt-1.5 text-2xs text-destructive" role="alert">
                          {pairState.message}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {/* Step 3: Smart Starter Defaults */}
        {step === 2 && (
          <section
            aria-label="Smart starter defaults"
            data-testid="quick-setup-step-defaults"
            className="space-y-3"
          >
            {/* Primary model selection */}
            <div className="rounded-xl border border-border bg-raised px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Sparkles className="size-3.5 text-accent" />
                    Primary model
                  </div>
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    Default agent and model for new chats and starter tasks.
                  </p>
                </div>
                <ModelSelectionDialog
                  label="Primary model"
                  value={modelValue}
                  onChange={handleModelChange}
                  allowInherit={false}
                  compact
                  title="Choose your primary model"
                  description="Pick the default agent, model, and effort level for new sessions."
                  testId="quick-setup-model-picker"
                />
              </div>
            </div>

            {/* Lead + Sidekick cost-saving loadout */}
            <div className="rounded-xl border border-border bg-raised px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Layers className="size-3.5 text-muted-foreground" />
                    Lead + Sidekick cost-saving loadout
                  </div>
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    Offload repo search, log parsing, test loops, and diff summaries to a fast
                    Sidekick model while keeping edits on your Lead model.
                  </p>
                </div>
                <Switch
                  data-testid="quick-setup-sidekick-toggle"
                  aria-label="Enable Lead + Sidekick cost-saving loadout"
                  checked={sidekickSettings.enabled}
                  disabled={savingSidekick}
                  onCheckedChange={(checked) => void handleToggleSidekick(checked)}
                />
              </div>
              {sidekickError && (
                <p className="mt-1.5 text-2xs text-destructive" role="alert">
                  {sidekickError}
                </p>
              )}
            </div>

            {/* 1-click starter project or Swarm task */}
            <div className="rounded-xl border border-border bg-raised px-4 py-3 space-y-2.5">
              <div className="space-y-0.5">
                <div className="text-xs font-medium text-foreground">Start right away</div>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  Open a project folder, pick a detected repo, or launch a starter Swarm task.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="rounded-full text-xs"
                  data-testid="quick-setup-open-project"
                  onClick={() => void handleOpenFolder()}
                >
                  <FolderOpen className="size-3.5" />
                  Open project folder
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  className="rounded-full text-xs"
                  data-testid="quick-setup-launch-swarm"
                  onClick={handleLaunchSwarmTask}
                >
                  <Zap className="size-3.5" />
                  Launch starter Swarm task
                </Button>
              </div>

              {suggestedRepos.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="quick-setup-found-repos">
                  {suggestedRepos.map((repo) => (
                    <button
                      key={repo.path}
                      type="button"
                      disabled={openingProjectPath !== null}
                      onClick={() => void handleAttachFoundProject(repo.path)}
                      className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-hairline bg-well px-2.5 text-xs text-foreground outline-none transition-colors hover:border-hairline-strong hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                    >
                      {openingProjectPath === repo.path ? (
                        <ProcessingMark decorative className="size-3 shrink-0 text-muted-foreground" />
                      ) : (
                        <FolderGit2 aria-hidden className="size-3 shrink-0 text-faint" />
                      )}
                      <span className="max-w-40 truncate">{repo.name}</span>
                    </button>
                  ))}
                </div>
              )}

              {launchError && (
                <p className="text-2xs text-destructive" role="alert">
                  {launchError}
                </p>
              )}
            </div>
          </section>
        )}

        <DialogFooter className="flex flex-row items-center justify-between gap-2 border-t border-hairline pt-3 sm:justify-between">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="rounded-full text-xs text-muted-foreground"
            data-testid="quick-setup-skip"
            onClick={skipAndClose}
          >
            Skip for now
          </Button>
          <div className="flex items-center gap-2">
            {step > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="rounded-full text-xs"
                data-testid="quick-setup-back"
                onClick={() => setStep((prev) => (prev > 0 ? ((prev - 1) as QuickSetupStep) : prev))}
              >
                <ArrowLeft className="size-3.5" />
                Back
              </Button>
            )}
            {step < 2 ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="rounded-full text-xs"
                data-testid="quick-setup-next"
                onClick={() => setStep((prev) => (prev < 2 ? ((prev + 1) as QuickSetupStep) : prev))}
              >
                {step === 1 && sshHosts.length === 0 ? "Skip fleet" : "Next"}
                <ArrowRight className="size-3.5" />
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="rounded-full text-xs"
                data-testid="quick-setup-finish"
                onClick={finishAndClose}
              >
                <Check className="size-3.5" />
                Finish setup
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
