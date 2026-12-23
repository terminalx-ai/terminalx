import { usePipelineLaunch, pipelineSettings } from "@/lib/pipelineLaunch";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Circle, GitBranch, Plus, RotateCcw, X } from "@/icons";
import { computeStageTimers, formatHms, taskPhaseStarts } from "@terminalx/portable/launchTimer";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { DialogScrollArea } from "@/components/ui/dialog";
import { OnyxSelect } from "@/components/ui/select";
import {
  api,
  type CloudProviderSummary,
  type CloudSelectedRepository,
  type CloudWorkspaceListItem,
  type CloudWorkspaceProviderId,
  type CloudWorkspaceQuote,
  type CloudWorkspaceSnapshot,
} from "@/lib/api";
import {
  CreateRefused,
  PHASES,
  createErrorMessage,
  createWorkspace,
  creationPausedText,
  failureMessage,
  isClientError,
  launchLatencyText,
  loadPending,
  phaseOf,
  quoteCreate,
  runtimeNotPickedUp,
  RUNTIME_NOT_PICKED_UP,
  savePending,
  settled,
  validateForm,
  type CreateForm,
  type CreateStep,
  type PendingCreate,
  type PhaseId,
} from "@/lib/cloudCreate";
import { cloudOrgArg, rememberCreatedWorkspace } from "@/lib/cloudCatalog";
import { creatableProviders, noProviderRefusal, pausedProviders } from "@/lib/hiddenProviders";
import { cloudProviderLabel } from "@/lib/cloudProviders";
import { AllowNewMachines } from "./AllowNewMachines";
import { errorCode } from "@/lib/cloudTerminals";
import { getAccount, useAccount } from "@/lib/account";
import { managesOrganization } from "@/lib/multiOrg";
import { AgentLoginsLink } from "./AgentLoginsLink";
import { COMPUTE_QUOTA_EXCEEDED_CODE, ComputeQuotaBanner } from "./ComputeQuotaBanner";
import { quoteText } from "@/components/session/CloudNewSession";
import { IdleSuspendSelect } from "@/components/cloud/IdleSuspendSelect";
import { idleSuspendChoices, initialIdleSuspend } from "@/lib/idleSuspend";
import { SessionAgentControls } from "@/components/session/SessionAgentControls";
import { useSessionStore } from "@/lib/sessions";
import { cloudInstalledHarnesses } from "@/lib/cloudHarnesses";
import { launchDefaults, useSessionAgent } from "@/lib/useSessionAgent";
import { usePromptTextProps } from "@/lib/autocorrect";

/** The form's own fields; the agent's settings are the shared pickers'. */
type FormFields = Omit<CreateForm, "agent" | "model" | "effort" | "mode">;

const POLL_MS = 500;
const inputBaseClass = "min-w-0 rounded-md border border-hairline bg-transparent px-2 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/40";
const inputClass = `${inputBaseClass} text-sm`;

const STEP_TEXT: Record<CreateStep, string> = {
  checking: "Checking repositories and branches…",
  quoting: "Checking your organization's limits…",
  creating: "Creating the workspace…",
};

/**
 * Create a cloud workspace from repositories and a first prompt (PRO-21):
 * the organization's selected repositories (PRO-14) with their base
 * branches, the agent, model, effort and permission mode, and who can see
 * it. The prompt goes into the workspace's launch intent, which its runtime
 * sends to the agent once it is running; this page never sends it itself.
 */
export function CloudCreateWorkspace({
  organizationId,
  onOpen,
  onChanged,
  onProgress,
}: {
  organizationId: string;
  /** Open a session in a workspace whose agent is running. */
  onOpen: (item: CloudWorkspaceListItem) => void;
  /** A workspace was created, canceled or retried: the list is stale. */
  onChanged?: () => void;
  /** Each newer snapshot of the workspace being created, so the list shows what this form shows. */
  onProgress?: (snapshot: CloudWorkspaceSnapshot) => void;
}) {
  const [providers, setProviders] = useState<CloudProviderSummary[] | null>(null);
  const [selected, setSelected] = useState<CloudSelectedRepository[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<FormFields>({
    name: "",
    provider: null,
    repositories: [],
    prompt: "",
    accessMode: "private",
  });
  const { harnesses: localHarnesses } = useSessionStore();
  const harnesses = useMemo(() => cloudInstalledHarnesses(localHarnesses, null), [localHarnesses]);
  const [launch, setLaunch] = useState(launchDefaults);
  // No workspace runs yet to ask: the cloud's installed agents and aliases, never a version pinned on this computer.
  const agent = useSessionAgent(harnesses, false, null, { value: launch, onChange: setLaunch });
  const pipelineLaunch = usePipelineLaunch(null, pipelineSettings(null), "This session starts on the base checkout. Start a worktree session from the cloud project to automate conflicts.", "Cloud workspaces require a person to merge.");
  const agentId = agent.harness?.id ?? "";
  // "Stop when idle" (PRO-410): the chosen provider's windows under the
  // organization's cap. Unreadable, the form has no picker and quotes with
  // the provider's default, as before.
  const [idleSetup, setIdleSetup] = useState<{ provider: CloudWorkspaceProviderId; choices: number[]; defaultMinutes: number; cap: number | null } | null>(null);
  useEffect(() => {
    const provider = form.provider;
    if (!provider) return;
    let live = true;
    api
      .cloudWorkspaceSetup(provider, cloudOrgArg(organizationId))
      .then((setup) => {
        if (live) setIdleSetup({ provider, choices: idleSuspendChoices(setup.allowedIdleSuspendMinutes), defaultMinutes: setup.defaults.idleSuspendMinutes, cap: setup.maxIdleSuspendMinutes ?? null });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [form.provider, organizationId]);
  const idleOptions = idleSetup && idleSetup.provider === form.provider && idleSetup.choices.length > 0 ? idleSetup : null;
  const idleMinutes = idleOptions ? initialIdleSuspend(idleOptions.choices, idleOptions.defaultMinutes, form.idleSuspendMinutes ?? null) : null;
  // What is checked, priced and created: the settings as the pickers show them, never a model or effort they dropped.
  const request = useMemo<CreateForm>(
    () => ({ ...form, idleSuspendMinutes: idleMinutes, agent: agentId, model: agent.modelId, effort: agent.effort ?? "", mode: agent.mode }),
    [form, idleMinutes, agentId, agent.modelId, agent.effort, agent.mode],
  );
  const [step, setStep] = useState<CreateStep | null>(null);
  const [error, setError] = useState<{ code: string; message: string; retry: boolean } | null>(null);
  const [pending, setPending] = useState<PendingCreate | null>(() => loadPending(organizationId));
  const textProps = usePromptTextProps();
  // The price of this form, shown before anything is created; a change to the form asks for it again.
  const [quoted, setQuoted] = useState<{ pending: PendingCreate; quote: CloudWorkspaceQuote } | null>(null);
  const [tracked, setTrackedState] = useState<CloudWorkspaceSnapshot | null>(null);
  const progress = useRef(onProgress);
  progress.current = onProgress;
  const setTracked = useCallback((snapshot: CloudWorkspaceSnapshot | null) => {
    setTrackedState(snapshot);
    if (snapshot) progress.current?.(snapshot);
  }, []);

  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const loadRepositories = useCallback(() => {
    setRepositoriesError(null);
    api
      .cloudWorkspaceRepositories(cloudOrgArg(organizationId))
      .then((result) => setSelected(result.repositories.filter((repository) => repository.cloneUrl)))
      .catch((e: unknown) => setRepositoriesError(errorCode(e)));
  }, [organizationId]);

  const showProviders = useCallback((list: CloudProviderSummary[]) => {
    setProviders(list);
    const usable = creatableProviders(list);
    setForm((current) => (current.provider || !usable[0] ? current : { ...current, provider: usable[0].id }));
  }, []);

  const loadProviders = useCallback(() => {
    setLoadError(null);
    api
      .cloudProviders()
      .then((result) => showProviders(result.providers))
      .catch((e: unknown) => setLoadError(errorCode(e)));
  }, [showProviders]);

  useEffect(() => {
    loadRepositories();
    loadProviders();
  }, [loadRepositories, loadProviders]);

  const keep = useCallback(
    (next: PendingCreate | null) => {
      setPending(next);
      savePending(organizationId, next);
    },
    [organizationId],
  );

  const update = <K extends keyof FormFields>(key: K, value: FormFields[K]) => setForm((current) => ({ ...current, [key]: value }));
  // The price shown was for the form as it was: any change asks for it again.
  useEffect(() => setQuoted(null), [request]);
  const errors = useMemo(() => validateForm(request), [request]);
  const busy = step !== null;

  const fail = (e: unknown) => {
    if (e instanceof CreateRefused) setError({ code: e.code, message: createErrorMessage(e.code, e.detail, managesOrganization(getAccount().status, organizationId)), retry: false });
    else {
      const code = errorCode(e);
      setError({ code, message: createErrorMessage(code), retry: isClientError(e) && e.retryWithSameIdempotencyKey });
    }
  };

  /** The first press: check and quote, and show the price. Nothing is created. */
  const showPrice = async () => {
    setError(null);
    try {
      setQuoted(await quoteCreate(api, request, { onStep: setStep, orgId: cloudOrgArg(organizationId) }));
    } catch (e) {
      fail(e);
    } finally {
      setStep(null);
    }
  };

  const submit = async (retry: boolean) => {
    setError(null);
    const confirmed = retry ? pending : quoted?.pending ?? null;
    setQuoted(null);
    try {
      const snapshot = await createWorkspace(api, request, {
        pending: confirmed,
        onStep: setStep,
        onPending: keep,
        onCreated: (created, request) => rememberCreatedWorkspace(created, request.repositories),
        orgId: cloudOrgArg(organizationId),
      });
      setTracked(snapshot);
      onChanged?.();
    } catch (e) {
      fail(e);
    } finally {
      setStep(null);
    }
  };

  if (tracked) {
    return (
      <CreationProgress
        snapshot={tracked}
        onUpdate={setTracked}
        onOpen={onOpen}
        onChanged={onChanged}
        onDone={() => setTracked(null)}
      />
    );
  }

  const usable = providers ? creatableProviders(providers) : [];
  const available = (selected ?? []).filter((repository) => !form.repositories.some((chosen) => chosen.cloneUrl === repository.cloneUrl));
  const addRepository = (cloneUrl: string) => {
    const repository = selected?.find((item) => item.cloneUrl === cloneUrl);
    if (!repository?.cloneUrl) return;
    setForm((current) => ({
      ...current,
      name: current.name || (current.repositories.length === 0 ? repository.fullName.split("/").pop() ?? "" : current.name),
      repositories: [...current.repositories, { cloneUrl: repository.cloneUrl!, fullName: repository.fullName, ref: "" }],
    }));
  };

  return (
    <form
      className="flex min-h-0 flex-auto flex-col"
      data-testid="cloud-create-form"
      onSubmit={(event) => {
        event.preventDefault();
        // Return asks for the price; only the button under it creates (and spends).
        if (!quoted && !busy && Object.keys(errors).length === 0 && !pending) void showPrice();
      }}
    >
      <DialogScrollArea aria-label="Workspace settings" className="flex flex-auto flex-col gap-3 py-0.5">
        {loadError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-well px-3 py-2 text-xs text-muted-foreground"
          >
            <span>Cloud workspaces are unavailable ({loadError}).</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                loadProviders();
                if (repositoriesError) loadRepositories();
              }}
            >
              Try again
            </Button>
          </div>
        )}
        {providers && usable.length === 0 && (
          <NoProvider providers={providers} organizationId={organizationId} onAllowed={showProviders} />
        )}

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">Name</span>
          <input aria-label="Workspace name" className={inputClass} value={form.name} maxLength={80} onChange={(event) => update("name", event.target.value)} />
          {form.name && errors.name && <span className="text-destructive">{errors.name}</span>}
        </label>

        {usable.length > 1 && (
          <div className="flex flex-col gap-1 text-xs">
            <span className="font-medium">Compute</span>
            <OnyxSelect
              aria-label="Compute provider"
              className="h-8 rounded-md bg-transparent px-2 text-xs"
              value={form.provider ?? ""}
              onValueChange={(next) => update("provider", next as CloudWorkspaceProviderId)}
              options={usable.map((provider) => ({
                value: provider.id,
                label: cloudProviderLabel(provider),
              }))}
            />
          </div>
        )}

        <fieldset className="flex flex-col gap-2 text-xs">
          <legend className="mb-1 font-medium">Repositories</legend>
          {repositoriesError && (
            <p className="flex items-center gap-2 text-destructive" role="alert">
              The organization's repositories could not be loaded ({repositoriesError}).
              <Button type="button" size="sm" variant="outline" onClick={loadRepositories}>
                Try again
              </Button>
            </p>
          )}
          {selected?.length === 0 && (
            <p className="text-muted-foreground">No repositories are selected for cloud workspaces. An admin chooses them on the organization's page in Settings → Organizations, under GitHub.</p>
          )}
          {form.repositories.map((repository, index) => (
            <div key={repository.cloneUrl} className="flex flex-wrap items-center gap-2" data-testid="cloud-create-repository">
              <span className="w-16 shrink-0 text-muted-foreground">{index === 0 ? "Primary" : "Also"}</span>
              <span className="min-w-0 flex-1 truncate">{repository.fullName}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                <GitBranch className="size-3.5 text-muted-foreground" />
                <input
                  aria-label={`Base branch of ${repository.fullName}`}
                  className={`${inputBaseClass} w-36 sm:w-40 font-mono text-xs`}
                  placeholder={selected?.find((item) => item.cloneUrl === repository.cloneUrl)?.defaultBranch ?? "default branch"}
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  autoComplete="off"
                  value={repository.ref}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      repositories: current.repositories.map((item, at) => (at === index ? { ...item, ref: event.target.value } : item)),
                    }))
                  }
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6"
                  aria-label={`Remove ${repository.fullName}`}
                  onClick={() => setForm((current) => ({ ...current, repositories: current.repositories.filter((_, at) => at !== index) }))}
                >
                  <X className="size-3" />
                </Button>
              </div>
              {errors[`ref:${index}`] && <span className="basis-full text-destructive">{errors[`ref:${index}`]}</span>}
            </div>
          ))}
          {available.length > 0 && form.repositories.length < 5 && (
            <div className="flex items-center gap-2">
              <Plus className="size-3.5 shrink-0 text-muted-foreground" />
              <OnyxSelect
                aria-label={form.repositories.length === 0 ? "Repository" : "Additional repository"}
                className="h-8 flex-1 rounded-md bg-transparent px-2 text-xs"
                value=""
                placeholder={form.repositories.length === 0 ? "Choose a repository…" : "Add another repository…"}
                onValueChange={(next) => addRepository(next)}
                options={available.map((repository) => ({
                  value: repository.cloneUrl!,
                  label: `${repository.fullName}${repository.state !== "accessible" ? ` (${repository.state})` : ""}`,
                  disabled: repository.state !== "accessible",
                }))}
              />
            </div>
          )}
          {errors.repositories && <span className="text-destructive">{errors.repositories}</span>}
          <p className="text-muted-foreground">Each repository gets a new branch of its own for this workspace, made from its base branch.</p>
        </fieldset>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium">First task</span>
          <textarea
            aria-label="Initial prompt"
            {...textProps}
            className={`${inputClass} min-h-24 resize-y`}
            placeholder="What should the agent work on? Sent once, when the agent is ready."
            value={form.prompt}
            onChange={(event) => update("prompt", event.target.value)}
          />
          {errors.prompt && <span className="text-destructive">{errors.prompt}</span>}
        </label>

        <fieldset className="flex flex-col gap-1 text-xs">
          <legend className="mb-1 font-medium">Agent</legend>
          <div className="flex flex-wrap items-center gap-1.5" data-testid="cloud-create-launch">
            <SessionAgentControls selection={agent} pipeline={pipelineLaunch} />
          </div>
        </fieldset>

        <div className="flex items-center gap-3 text-xs">
          <span className="font-medium">Visible to</span>
          <Segmented
            aria-label="Visibility"
            value={form.accessMode}
            onChange={(value) => update("accessMode", value)}
            options={[
              { value: "private", label: "Only me" },
              { value: "organization", label: "Organization" },
            ]}
          />
        </div>

        {idleOptions && idleMinutes !== null && (
          <IdleSuspendSelect choices={idleOptions.choices} value={idleMinutes} cap={idleOptions.cap} disabled={busy} onChange={(minutes) => update("idleSuspendMinutes", minutes)} testId="cloud-create-idle" />
        )}

        {error && error.code === COMPUTE_QUOTA_EXCEEDED_CODE ? (
          <ComputeQuotaBanner organizationId={organizationId} message={error.message} />
        ) : error ? (
          <div className="flex items-center gap-2 text-xs" role="alert" data-testid="cloud-create-error">
            <span className="text-destructive">{error.message}</span>
            <AgentLoginsLink message={error.message} organizationId={organizationId} />
            {error.retry && pending && (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void submit(true)}>
                <RotateCcw className="size-3" /> Retry
              </Button>
            )}
          </div>
        ) : null}
        {!error && pending && !busy && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>A create of “{pending.request.name}” was not confirmed.</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void submit(true)}>
              <RotateCcw className="size-3" /> Retry it
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => keep(null)}>
              Discard
            </Button>
          </div>
        )}
      </DialogScrollArea>
      <div className="mt-3 shrink-0 border-t border-hairline pt-3 pb-0.5" data-testid="cloud-create-footer">
        {quoted ? (
          <QuotedCreate quote={quoted.quote} providerLabel={form.provider ? cloudProviderLabel(providers?.find((item) => item.id === form.provider) ?? form.provider) : ""} busy={busy} onConfirm={() => void submit(false)} onBack={() => setQuoted(null)} />
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={busy || Object.keys(errors).length > 0 || Boolean(pending)}>
              {busy && <ProcessingMark tone="current" decorative className="size-3.5" />} Show price
            </Button>
            {step ? (
              <span className="text-xs text-muted-foreground">{STEP_TEXT[step]}</span>
            ) : !busy && !pending && Object.keys(errors).length > 0 && (!form.name.trim() || !form.prompt.trim()) ? (
              <span className="text-xs text-muted-foreground" data-testid="cloud-create-missing-hint">
                Fill in the required fields above to see the price.
              </span>
            ) : null}
          </div>
        )}
      </div>
    </form>
  );
}

/** The price of the workspace the form describes, and the one button that creates it. */
function QuotedCreate({ quote, providerLabel, busy, onConfirm, onBack }: { quote: CloudWorkspaceQuote; providerLabel: string; busy: boolean; onConfirm: () => void; onBack: () => void }) {
  const text = quoteText(quote, providerLabel);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-hairline bg-well p-3 text-xs" role="group" aria-label="Price of the new workspace" data-testid="cloud-create-quote">
      <p className="text-muted-foreground">{text.machine}</p>
      <p className="text-foreground" data-testid="cloud-create-quote-price">{text.price}</p>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="accent" disabled={busy} onClick={onConfirm}>
          {busy && <ProcessingMark tone="current" decorative className="size-3.5" />} Create workspace
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onBack}>
          Back
        </Button>
      </div>
    </div>
  );
}

/**
 * The startup phases of one new workspace, polled from its operation until
 * the agent runs, the create fails, or it is canceled. Cancel is offered
 * while the provider can still stop; a failed create that left its machine
 * behind is retried with a resume, which reuses that machine and delivers
 * the same launch intent once.
 */
export function CreationProgress({
  snapshot,
  onUpdate,
  onOpen,
  onChanged,
  onDone,
}: {
  snapshot: CloudWorkspaceSnapshot;
  onUpdate: (snapshot: CloudWorkspaceSnapshot) => void;
  onOpen: (item: CloudWorkspaceListItem) => void;
  onChanged?: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const phase = phaseOf(snapshot);
  const operationId = snapshot.operation.id;
  const orgId = snapshot.workspace.orgId;
  const latest = useRef(onUpdate);
  latest.current = onUpdate;
  const observedRef = useRef<{ operationId: string; startedAt: number; stages: Record<number, number>; finishedAt: number | null }>({
    operationId,
    startedAt: Date.now(),
    stages: { 0: Date.now() },
    finishedAt: null,
  });
  if (observedRef.current.operationId !== operationId) {
    const start = Date.now();
    observedRef.current = { operationId, startedAt: start, stages: { 0: start }, finishedAt: null };
  }

  useEffect(() => {
    if (settled(phase)) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      api
        .cloudWorkspaceOperation(operationId, cloudOrgArg(orgId))
        .then((next) => {
          if (!stopped) latest.current(next);
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [operationId, orgId, phase]);

  const act = async (action: () => Promise<CloudWorkspaceSnapshot>) => {
    setBusy(true);
    setError(null);
    try {
      onUpdate(await action());
      onChanged?.();
    } catch (e) {
      setError(createErrorMessage(errorCode(e)));
    } finally {
      setBusy(false);
    }
  };

  const reached = PHASES.findIndex((item) => item.id === phase);
  const failedAt = phase === "failed" || phase === "canceled" ? lastReached(snapshot) : -1;
  const currentStage = reached >= 0 ? reached : failedAt >= 0 ? failedAt : 0;
  if (observedRef.current.stages[currentStage] === undefined) {
    observedRef.current.stages[currentStage] = Date.now();
  }
  if (settled(phase) && observedRef.current.finishedAt === null) {
    observedRef.current.finishedAt = Date.now();
  }
  const timerStatus: "running" | "failed" | "finished" = phase === "running" ? "finished" : phase === "failed" || phase === "canceled" ? "failed" : "running";
  const stageTimers = computeStageTimers({
    stageStarts: taskPhaseStarts(snapshot.workspace.launch?.timings, snapshot.operation, observedRef.current.stages),
    current: currentStage,
    status: timerStatus,
    now,
    startedAt: snapshot.workspace.launch?.timings?.requestedAt ?? snapshot.operation.createdAt ?? observedRef.current.startedAt,
    finishedAt: snapshot.workspace.launch?.timings?.runningAt ?? snapshot.workspace.launch?.timings?.failedAt ?? snapshot.operation.updatedAt ?? observedRef.current.finishedAt,
  });
  const totalTimer = stageTimers.totalMs !== null ? formatHms(stageTimers.totalMs) : null;
  const latency = launchLatencyText(snapshot);
  const launch = snapshot.workspace.launch;
  const retryable = phase === "failed" && snapshot.workspace.state === "attention-required";
  const notPickedUp = runtimeNotPickedUp(snapshot, now) !== null;
  // A Ready workspace can always be opened, even while its agent is still
  // starting or its runtime never picks up the first task.
  const openable = phase === "running" || (snapshot.workspace.state === "ready" && !settled(phase));

  return (
    <div className="flex flex-col gap-3" data-testid="cloud-create-progress" data-phase={phase}>
      <div className="flex items-center justify-between gap-2 text-sm">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{snapshot.workspace.name}</span>
          {launch && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs text-muted-foreground" title="This workspace's own branch">
              <GitBranch className="size-3" /> {launch.workBranch}
            </span>
          )}
        </div>
        {totalTimer && (
          <span
            data-testid="cloud-create-total-timer"
            aria-label={`Total elapsed time ${totalTimer}`}
            className="shrink-0 text-xs text-muted-foreground tabular-nums"
          >
            {totalTimer}
          </span>
        )}
      </div>
      <ol className="flex flex-col gap-1.5 text-xs">
        {PHASES.map((item, index) => {
          const done = reached > index || (failedAt >= 0 && failedAt > index);
          const current = reached === index && phase !== "running";
          const stopped = failedAt === index;
          const stageMs = stageTimers.stages[index];
          const stageDuration = stageMs !== null ? formatHms(stageMs) : null;
          return (
            <li key={item.id} className="flex items-center gap-2" data-state={done ? "done" : current ? "current" : stopped ? "stopped" : "waiting"}>
              {done || (phase === "running" && item.id === "running") ? (
                <Check className="size-3.5 text-add" />
              ) : current ? (
                <ProcessingMark tone="current" decorative className="size-3.5" />
              ) : stopped ? (
                <X className="size-3.5 text-destructive" />
              ) : (
                <Circle className="size-3.5 text-muted-foreground/50" />
              )}
              <span className={done || current || phase === "running" ? "min-w-0 flex-1" : "min-w-0 flex-1 text-muted-foreground"}>{item.label}</span>
              {stageDuration && (
                <span data-testid={`cloud-create-stage-duration-${item.id}`} className="shrink-0 text-muted-foreground tabular-nums">
                  {stageDuration}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {phase === "running" && (
        <p className="text-xs text-muted-foreground">
          {launch?.hasPrompt ? "The agent is working on the first task." : "The agent is ready."}
          {latency !== null && ` ${latency}`}
        </p>
      )}
      {notPickedUp && (
        <p className="text-xs text-warning" role="status" data-testid="cloud-create-not-picked-up">
          {RUNTIME_NOT_PICKED_UP}
        </p>
      )}
      {phase === "failed" && (
        <p className="text-xs text-destructive">
          {failureMessage(snapshot)} <AgentLoginsLink message={failureMessage(snapshot)} organizationId={snapshot.workspace.orgId} className="ml-1 align-baseline text-foreground" />
        </p>
      )}
      {phase === "canceled" && <p className="text-xs text-muted-foreground">Canceled. Its compute is released and the first prompt was not sent.</p>}
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="flex items-center gap-2">
        {openable && (
          <Button size="sm" variant={phase === "running" ? "default" : "outline"} onClick={() => onOpen({ workspace: snapshot.workspace, latestOperation: snapshot.operation })}>
            Open session
          </Button>
        )}
        {!settled(phase) && snapshot.operation.cancelable && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => api.cloudWorkspaceOperationCancel(operationId, cloudOrgArg(snapshot.workspace.orgId)))}>
            Cancel
          </Button>
        )}
        {retryable && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => api.cloudWorkspaceResume(snapshot.workspace.id, cloudOrgArg(snapshot.workspace.orgId)))}>
            <RotateCcw className="size-3" /> Retry
          </Button>
        )}
        {settled(phase) && (
          <Button size="sm" variant="ghost" onClick={onDone}>
            Create another
          </Button>
        )}
      </div>
    </div>
  );
}

/** For a stopped launch: the last phase it had reached, from its timings. */
function lastReached(snapshot: CloudWorkspaceSnapshot): number {
  const timings = snapshot.workspace.launch?.timings;
  const order: [PhaseId, number | null | undefined][] = [
    ["starting-agent", timings?.startingAgentAt],
    ["syncing-repository", timings?.syncingAt],
    ["authenticating-runtime", timings?.authenticatingAt],
    ["booting", timings?.bootingAt],
  ];
  const found = order.find(([, at]) => typeof at === "number");
  if (found) return PHASES.findIndex((item) => item.id === found[0]);
  const stage = snapshot.operation.stage;
  if (stage === "bootstrapping") return 1;
  if (stage === "connecting-relay") return 2;
  return 0;
}

/**
 * Why there is no provider to choose, in the words the create would refuse
 * with (PRO-372): paused new machines come with the button that allows them,
 * for whoever may manage the provider.
 */
function NoProvider({ providers, organizationId, onAllowed }: { providers: CloudProviderSummary[]; organizationId: string; onAllowed: (providers: CloudProviderSummary[]) => void }) {
  const { status } = useAccount();
  const refusal = noProviderRefusal(providers);
  const paused = pausedProviders(providers);
  const canAllow = paused.some((provider) => provider.canManage) && Boolean(status.context?.revision);
  // The provider's own `canManage` answers who may allow it; the role is the fallback for the rest.
  const manages = canAllow || managesOrganization(status, organizationId);
  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="cloud-create-no-provider">
      <p className="text-muted-foreground">{canAllow ? creationPausedText(refusal.detail) : createErrorMessage(refusal.code, refusal.detail, manages)}</p>
      <AllowNewMachines providers={paused} onAllowed={onAllowed} />
    </div>
  );
}
