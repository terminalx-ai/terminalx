import type { AccountStatus, CloudWorkspaceListItem, CloudWorkspaceStartProgress } from "@/lib/api";
import { computeStageTimers, formatHms, taskPhaseStarts } from "@terminalx/portable/launchTimer";
import { cloudAgentLabel } from "@/lib/cloudAgentLabel";
import { PHASES, phaseOf } from "@/lib/cloudCreate";

export const CLOUD_START_PROGRESS = "cloud.workspaces.start-progress.v1";

export function cloudStartProgressReady(status: AccountStatus, orgId: string): boolean {
  const features = status.phase2Readiness?.[orgId];
  return status.state === "signed-in" && Array.isArray(features) && features.includes(CLOUD_START_PROGRESS);
}

function isActiveResumeOperation(item: CloudWorkspaceListItem | null): boolean {
  const operation = item?.latestOperation;
  return (
    operation?.workspaceId === item?.workspace.id &&
    operation?.action === "resume" &&
    operation.transportAction !== "restart" &&
    (operation.state === "queued" || operation.state === "running" || operation.state === "cancel-requested")
  );
}

export function cloudStartOperation(item: CloudWorkspaceListItem | null) {
  const operation = item?.latestOperation;
  if (!operation || operation.workspaceId !== item?.workspace.id) return null;
  if (operation.type === "create" && !operation.action && !operation.transportAction) return operation;
  if (isActiveResumeOperation(item)) return operation;
  return null;
}

export function cloudStartPhase(item: CloudWorkspaceListItem) {
  const { workspace } = item;
  const operation = cloudStartOperation(item);
  // The launch view calls cancel-requested "canceled" while compute is still being cleaned up.
  if (operation?.state === "cancel-requested") return "canceling";
  if (operation?.state === "canceled") return "canceled";
  if (isActiveResumeOperation(item)) return "resuming" as const;
  if (workspace.state !== "provisioning" && workspace.state !== "ready") return null;
  if (!workspace.launch && !(workspace.state === "provisioning" && operation)) return null;
  const phase = workspace.launch?.phase ?? phaseOf(item);
  return PHASES.slice(0, -1).find((step) => step.id === phase)?.id ?? null;
}

export function cloudStartTotalDuration(
  item: CloudWorkspaceListItem,
  phase: NonNullable<ReturnType<typeof cloudStartPhase>>,
  progress: CloudWorkspaceStartProgress | undefined,
  now: number,
  fallbackStartedAt?: number | null,
): string | null {
  if (phase === "canceled") return null;
  const { workspace } = item;
  const timings = item.latestOperation?.action || item.latestOperation?.transportAction ? null : workspace.launch?.timings;
  let earliestProgressStart: number | null = null;
  if (progress?.steps.length) {
    for (const step of progress.steps) {
      if (typeof step.startedAt === "number" && Number.isFinite(step.startedAt)) {
        if (earliestProgressStart === null || step.startedAt < earliestProgressStart) earliestProgressStart = step.startedAt;
      }
    }
  }
  const startedAt =
    earliestProgressStart
    ?? (typeof timings?.requestedAt === "number" ? timings.requestedAt : null)
    ?? (typeof item.latestOperation?.createdAt === "number" ? item.latestOperation.createdAt : null)
    ?? (typeof fallbackStartedAt === "number" ? fallbackStartedAt : null);
  if (startedAt === null) return null;
  return formatHms(Math.max(0, now - startedAt));
}

export function cloudStartSteps(
  item: CloudWorkspaceListItem,
  phase: NonNullable<ReturnType<typeof cloudStartPhase>>,
  provider: string,
  progress?: CloudWorkspaceStartProgress,
  now?: number,
  observed?: Readonly<Record<number, number>>,
) {
  const { workspace } = item;
  const launch = workspace.launch;
  const timings = item.latestOperation?.action || item.latestOperation?.transportAction ? null : launch?.timings;
  const current = PHASES.findIndex((step) => step.id === phase);
  const repository = workspace.repositories?.find((repo) => repo.primary) ?? workspace.repositories?.[0];
  const repositoryDetail = [repository?.fullName, launch?.workBranch, repository?.ref ? `from ${repository.ref}` : null].filter(Boolean).join(" · ");
  const agentDetail = launch?.agent ? [cloudAgentLabel(launch.agent), launch.model, launch.effort].filter(Boolean).join(" · ") : null;
  const steps = [
    { label: "Allocate the cloud machine", detail: provider, at: timings?.requestedAt },
    { label: "Start the machine", detail: null, at: timings?.bootingAt },
    { label: "Connect the runtime through Relay", detail: workspace.runtime?.protocol ? `Runtime protocol ${workspace.runtime.protocol}` : null, at: timings?.authenticatingAt },
    { label: "Sync the repositories", detail: repositoryDetail, at: timings?.syncingAt },
    { label: launch?.hasPrompt ? "Start the agent and send your first message" : "Start the agent", detail: agentDetail, at: timings?.startingAgentAt },
  ];
  if (progress) {
    const recorded = new Map(progress.steps.map((step) => [step.key, step]));
    const checklist = [
      ["preflight", "Check workspace requirements", null],
      ["machine-allocation", steps[0].label, steps[0].detail],
      ["runtime-installation", "Install the workspace runtime", null],
      ["relay-connection", steps[2].label, steps[2].detail],
      ["repository-clone", steps[3].label, steps[3].detail],
    ] as const;
    const agentStart = timings?.startingAgentAt ?? observed?.[4] ?? null;
    const agentDuration = current === 4 && typeof now === "number" && typeof agentStart === "number"
      ? formatHms(Math.max(0, now - agentStart))
      : null;
    return [
      ...checklist.flatMap(([key, label, detail]) => {
        const step = recorded.get(key);
        if (key === "repository-clone" && workspace.repositories?.length === 0 && step?.startedAt == null) return [];
        const done = step?.finishedAt != null;
        const elapsed = step?.durationMs;
        let duration: string | null = null;
        if (done && elapsed != null && Number.isSafeInteger(elapsed) && elapsed >= 0) {
          duration = formatHms(elapsed);
        } else if (done && typeof step?.startedAt === "number" && typeof step?.finishedAt === "number" && step.finishedAt >= step.startedAt) {
          duration = formatHms(step.finishedAt - step.startedAt);
        } else if (!done && typeof step?.startedAt === "number" && typeof now === "number") {
          duration = formatHms(Math.max(0, now - step.startedAt));
        }
        return [{ label, detail, duration, state: done ? "done" : step?.startedAt != null ? "current" : "waiting" }];
      }),
      ...(launch ? [{ label: steps[4].label, detail: agentDetail, duration: agentDuration, state: current === 4 ? "current" : "waiting" }] : []),
    ];
  }
  if (phase === "resuming") {
    const stage = item.latestOperation?.stage;
    const wakeDone = stage === "connecting-relay" || stage === "ready";
    const relayDone = stage === "ready";
    const resumeCurrent = relayDone ? 2 : wakeDone ? 1 : 0;
    const resumeTimers = typeof now === "number"
      ? computeStageTimers({
        stageStarts: [
          item.latestOperation?.createdAt ?? observed?.[0] ?? null,
          observed?.[1] ?? null,
          observed?.[2] ?? null,
        ],
        current: resumeCurrent,
        status: "running",
        now,
      })
      : null;
    return [
      { label: "Wake the cloud machine", detail: provider, duration: resumeTimers?.stages[0] != null ? formatHms(resumeTimers.stages[0]) : null, state: wakeDone ? "done" : "current" },
      {
        label: "Connect the runtime through Relay",
        detail: workspace.runtime?.protocol ? `Runtime protocol ${workspace.runtime.protocol}` : null,
        duration: resumeTimers?.stages[1] != null ? formatHms(resumeTimers.stages[1]) : null,
        state: relayDone ? "done" : wakeDone ? "current" : "waiting",
      },
      { label: "Restore workspace session", detail: null, duration: resumeTimers?.stages[2] != null ? formatHms(resumeTimers.stages[2]) : null, state: relayDone ? "current" : "waiting" },
    ];
  }
  const stageTimers = typeof now === "number"
    ? computeStageTimers({
      stageStarts: taskPhaseStarts(timings, item.latestOperation, observed).slice(0, 5),
      current: Math.max(0, current),
      status: "running",
      now,
      includeTerminalDuration: true,
    })
    : null;
  return steps.flatMap(({ label, detail, at }, index) => {
    // An explicit empty repo list plus no sync report lets us omit that row.
    if (index === 3 && workspace.repositories?.length === 0 && at == null && current !== index) return [];
    if (index === 4 && !launch) return [];
    const ms = stageTimers?.stages[index] ?? null;
    return [{
      label,
      detail,
      duration: ms !== null ? formatHms(ms) : null,
      state: index < current ? "done" : index === current ? "current" : "waiting",
    }];
  });
}

const START_MILESTONES = new Map([
  ["credentials-installing", "Installing workspace credentials"],
  ["credentials-ready", "Workspace credentials ready"],
  ["repository-cloning", "Cloning repositories"],
  ["repository-ready", "Repositories ready"],
  ["repository-clone-failed", "Repository clone failed"],
]);

const START_STAGES = new Map([
  ["queued", "Start queued"],
  ["preflight", "Checking workspace requirements"],
  ["creating-machine", "Allocating the cloud machine"],
  ["bootstrapping", "Installing the workspace runtime"],
  ["connecting-relay", "Connecting through Relay"],
  ["ready", "Workspace ready"],
  ["cleanup", "Releasing workspace resources"],
]);

export function cloudStartEventLabel({ milestone, state, stage }: CloudWorkspaceStartProgress["events"][number]) {
  if (milestone) return START_MILESTONES.get(milestone) ?? null;
  if (state === "failed") return "Workspace start failed";
  if (state === "cancel-requested") return "Canceling workspace start";
  if (state === "canceled") return "Workspace start canceled";
  return START_STAGES.get(stage) ?? null;
}
