/**
 * Live-connected Swarm Board wrapper bridging `useLiveSwarmBoard` directly into
 * `SwarmBoardView` (PRO-616 / PRO-624).
 */

import { tabNeedsPerson, type WaitingTab } from "@terminalx/portable/goesOn";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Blank } from "@/components/ui/page";
import { SurfaceState } from "@/components/ui/SurfaceState";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import {
  SwarmBoardView,
  type AddWorkerDraft,
  type SwarmBoardTab,
  type SwarmMessageDraft,
  type SwarmRunHistoryItem,
} from "@/components/orchestration/SwarmBoardView";
import { cn } from "@/lib/cn";
import type { WorkspaceTarget } from "@/lib/api";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { normalizeHandle } from "@/lib/swarmBoard";
import { findCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { useCloudDashboard } from "@/lib/cloudDashboard";
import { useAllMachineSessions } from "@/lib/machineCatalog";
import { useMachineConnections } from "@/lib/machineConnections";
import { useSessionSelector } from "@/lib/sessions";
import {
  listSwarms,
  resolveRemoteSwarmClient,
  useLiveSwarmBoard,
  type SwarmRemoteOptions,
  type SwarmRpcClient,
  type SwarmSnapshot,
  type SwarmSummary,
} from "@/lib/swarmClient";
import { useResolvedSwarmId } from "@/lib/swarmCommand";
import { isLocalKey } from "@/types/target";
import {
  resolveEffectiveSwarmConfig,
  useCachedOrchestratorSettings,
  useSyncedSwarmStickyConfig,
} from "@/lib/swarmConfig";
import { parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";

export interface LiveSwarmBoardProps {
  swarmId: string | null;
  /** Optional session ID used to resolve the session's active/most-recent persisted swarm when `swarmId` is null. */
  sessionId?: string;
  /** Optional remote workspace target (Cloud VM / SSH machine) for routing `swarm/1` RPC calls. */
  remoteTarget?: WorkspaceTarget | null;
  /** Optional pre-connected `WorkspaceRpcClient` for remote swarm sessions. */
  rpcClient?: SwarmRpcClient | null;
  currentHandle?: string;
  initialTab?: SwarmBoardTab;
  onSelectWorker?: (worker: SwarmWorker) => void;
  /** Open a worker's own agent tab from its Members row, kept in the session's tab strip. */
  onOpenWorkerTab?: (worker: SwarmWorker) => void;
  /** Hide SwarmBoardView's own expand button when hosted inside RightPanel (which has its own maximize button). */
  hideExpandToggle?: boolean;
  /** Whether clicking a worker also opens SwarmBoardView's inline inspector drawer (default true). */
  inlineWorkerInspector?: boolean;
  /** Optional Task DAG gate handlers (default to posting board decision messages when omitted). */
  onApproveGate?: (nodeId: string, reason?: string) => void;
  onRejectGate?: (nodeId: string, reason?: string) => void;
  onStartNode?: (nodeId: string) => void;
  className?: string;
}

/**
 * Whether one of the swarm's agent tabs waits on the person right now: a question or an approval it asked
 * (`waiting`, and not about to go on by itself). A worker names its own tab; a worker that names only its session counts every tab in it, and the
 * lead's session counts as the coordinator's.
 */
export function swarmAwaitsPerson(
  sessions: readonly { id: string; tabs: readonly (WaitingTab & { id: string })[] }[],
  workers: readonly Pick<SwarmWorker, "sessionId" | "tabId">[],
  leadSessionId?: string,
): boolean {
  const waiting = (sessionId: string | undefined, tabId?: string) => {
    const session = sessionId ? sessions.find((item) => item.id === sessionId) : undefined;
    return !!session?.tabs.some((tab) => tabNeedsPerson(tab) && (!tabId || tab.id === tabId));
  };
  return waiting(leadSessionId) || workers.some((worker) => waiting(worker.sessionId, worker.tabId));
}

/** The sessions other devices are known to have now. What was only saved of one says nothing about a wait. */
function useRemoteSessions(): Parameters<typeof swarmAwaitsPerson>[0] {
  const machines = useAllMachineSessions();
  const cloud = useCloudDashboard();
  return useMemo(() => [
    ...machines.filter((row) => row.source === "live").map((row) => ({ id: row.sessionId, tabs: row.tabs.map((tab) => ({ id: tab.tabId, status: tab.status, goesOnAt: tab.goesOnAt })) })),
    ...cloud.filter((row) => row.connected).map((row) => ({ id: row.sessionId, tabs: row.tabs.map((tab) => ({ id: tab.tabId, status: tab.status, goesOnAt: tab.goesOnAt, turnFailed: tab.turnFailed })) })),
  ], [machines, cloud]);
}

/**
 * Build the ordered multi-run task chain (Task 1 -> Task 2 -> ... -> Task N)
 * containing `anchorSwarmId` by walking `supersededBy` links in `summaries`.
 * Returns `[]` when fewer than 2 runs belong to the chain.
 */
export function buildSwarmRunChain(
  summaries: readonly SwarmSummary[],
  anchorSwarmId: string | null,
  currentSnapshot?: SwarmSnapshot | null,
): SwarmRunHistoryItem[] {
  if (!anchorSwarmId || summaries.length === 0) return [];

  const byId = new Map<string, SwarmSummary>();
  for (const summary of summaries) {
    byId.set(summary.swarmId, summary);
  }

  if (currentSnapshot) {
    const existing = byId.get(currentSnapshot.swarmId);
    if (existing) {
      if (currentSnapshot.supersededBy !== undefined) {
        byId.set(currentSnapshot.swarmId, {
          ...existing,
          supersededBy: currentSnapshot.supersededBy,
        });
      }
    } else {
      byId.set(currentSnapshot.swarmId, {
        swarmId: currentSnapshot.swarmId,
        title: currentSnapshot.title,
        goal: currentSnapshot.goal,
        rootDir: currentSnapshot.rootDir,
        workerCount: currentSnapshot.workers.length,
        activeWorkerCount: currentSnapshot.workers.filter(
          (w) => w.state === "working" || w.state === "waiting" || w.state === "blocked",
        ).length,
        messageCount: currentSnapshot.messages.length,
        latestSeq: currentSnapshot.messages.reduce((max, m) => Math.max(max, m.seq), 0),
        supersededBy: currentSnapshot.supersededBy,
        createdAt: currentSnapshot.createdAt,
        updatedAt: currentSnapshot.updatedAt,
      });
    }
  }

  if (!byId.has(anchorSwarmId)) return [];

  const predecessors = new Map<string, SwarmSummary[]>();
  for (const summary of byId.values()) {
    const nextId = summary.supersededBy?.trim();
    if (!nextId) continue;
    const list = predecessors.get(nextId) ?? [];
    list.push(summary);
    predecessors.set(nextId, list);
  }

  // Walk backward to Task 1 (earliest ancestor in this chain).
  let rootId = anchorSwarmId;
  const backVisited = new Set<string>([rootId]);
  while (true) {
    const preds = predecessors.get(rootId);
    if (!preds || preds.length === 0) break;
    const sorted = [...preds].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const prev = sorted.find((p) => !backVisited.has(p.swarmId));
    if (!prev) break;
    backVisited.add(prev.swarmId);
    rootId = prev.swarmId;
  }

  // Walk forward from Task 1 through supersededBy -> Task N.
  const ordered: SwarmSummary[] = [];
  const fwdVisited = new Set<string>();
  let curId: string | undefined = rootId;
  while (curId && !fwdVisited.has(curId)) {
    const summary = byId.get(curId);
    if (!summary) break;
    fwdVisited.add(curId);
    ordered.push(summary);
    curId = summary.supersededBy?.trim() || undefined;
  }

  if (ordered.length < 2) return [];

  return ordered.map((item, idx) => {
    const isSuperseded = Boolean(item.supersededBy?.trim()) || idx < ordered.length - 1;
    return {
      swarmId: item.swarmId,
      runNumber: idx + 1,
      title: item.title,
      goal: item.goal,
      isSuperseded,
      isLive: !isSuperseded && item.activeWorkerCount > 0,
      supersededBy: item.supersededBy,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  });
}

export function LiveSwarmBoard({
  swarmId,
  sessionId,
  remoteTarget,
  rpcClient,
  currentHandle = "coordinator",
  initialTab,
  onSelectWorker,
  onOpenWorkerTab,
  hideExpandToggle = false,
  inlineWorkerInspector = true,
  onApproveGate,
  onRejectGate,
  onStartNode,
  className,
}: LiveSwarmBoardProps) {
  const parsedCloudSession = sessionId ? parseCloudWorkspaceKey(sessionId) : null;
  const parsedMachineSession = sessionId ? parseMachineKey(sessionId) : null;
  const resolvedRemoteTarget = useMemo<WorkspaceTarget | null>(() => {
    if (remoteTarget !== undefined) return remoteTarget;
    if (parsedCloudSession) {
      return {
        kind: "cloud",
        organizationId: parsedCloudSession.orgId,
        workspaceId: parsedCloudSession.workspaceId,
      };
    }
    if (parsedMachineSession) {
      return {
        kind: "machine",
        machineId: parsedMachineSession.machineId,
        ...(parsedMachineSession.projectId ? { projectId: parsedMachineSession.projectId } : {}),
      };
    }
    return null;
  }, [
    remoteTarget,
    parsedCloudSession?.orgId,
    parsedCloudSession?.workspaceId,
    parsedMachineSession?.machineId,
    parsedMachineSession?.projectId,
  ]);
  const remoteTargetKey = resolvedRemoteTarget
    ? resolvedRemoteTarget.kind === "local"
      ? "local"
      : resolvedRemoteTarget.kind === "machine"
        ? `machine:${resolvedRemoteTarget.machineId}:${resolvedRemoteTarget.projectId ?? ""}`
        : `cloud:${resolvedRemoteTarget.organizationId}:${resolvedRemoteTarget.workspaceId}`
    : "";
  const remoteOptions = useMemo<SwarmRemoteOptions | undefined>(() => {
    const hasRemoteTarget = Boolean(resolvedRemoteTarget && resolvedRemoteTarget.kind !== "local");
    if (!rpcClient && !hasRemoteTarget) return undefined;
    return {
      ...(hasRemoteTarget ? { target: resolvedRemoteTarget } : {}),
      ...(rpcClient ? { client: rpcClient } : {}),
    };
  }, [remoteTargetKey, rpcClient, resolvedRemoteTarget]);

  const isRemoteSession = Boolean(
    (sessionId && !isLocalKey(sessionId)) ||
      (resolvedRemoteTarget && resolvedRemoteTarget.kind !== "local"),
  );
  const explicitRpcSupported = rpcClient ? rpcClient.hasCapability("swarm/1") : null;
  const [probedRemoteSwarm, setProbedRemoteSwarm] = useState(false);
  const [probingRemoteSwarm, setProbingRemoteSwarm] = useState(false);

  useEffect(() => {
    if (!isRemoteSession || explicitRpcSupported !== null || !remoteOptions) {
      setProbedRemoteSwarm(false);
      setProbingRemoteSwarm(false);
      return undefined;
    }
    let active = true;
    setProbingRemoteSwarm(true);
    void resolveRemoteSwarmClient(remoteOptions)
      .then((remoteCtx) => {
        if (active) setProbedRemoteSwarm(Boolean(remoteCtx?.client.hasCapability("swarm/1")));
      })
      .catch(() => {
        if (active) setProbedRemoteSwarm(false);
      })
      .finally(() => {
        if (active) setProbingRemoteSwarm(false);
      });
    return () => {
      active = false;
    };
  }, [isRemoteSession, explicitRpcSupported, remoteOptions]);

  const remoteSwarmSupported = explicitRpcSupported ?? probedRemoteSwarm;
  const resolvedRemoteArg = !isRemoteSession || remoteSwarmSupported ? remoteOptions : undefined;

  const { machines } = useMachineConnections();
  const cloudCatalog = useCloudCatalog();
  const ledElsewhere = useMemo(() => {
    if (!resolvedRemoteTarget || resolvedRemoteTarget.kind === "local") return null;
    if (resolvedRemoteTarget.kind === "cloud") {
      const { organizationId, workspaceId } = resolvedRemoteTarget;
      return { name: findCloudWorkspace(cloudCatalog, organizationId, workspaceId)?.workspace.name?.trim() || "its cloud VM", hasWindow: false };
    }
    const { machineId } = resolvedRemoteTarget;
    const machine = machines.find((each) => each.machineId === machineId);
    // Until it was connected nobody knows whether it has the app: then it answers for itself.
    return { name: machine?.name.trim() || "its machine", hasWindow: machine?.hasWindow !== false };
  }, [resolvedRemoteTarget, machines, cloudCatalog]);

  const { swarmId: effectiveSwarmId, resolving } = useResolvedSwarmId(
    swarmId,
    sessionId,
    resolvedRemoteArg,
  );
  const [inspectedRunId, setInspectedRunId] = useState<string | null>(null);
  const [swarmSummaries, setSwarmSummaries] = useState<SwarmSummary[]>([]);

  useEffect(() => {
    setInspectedRunId(null);
  }, [effectiveSwarmId]);

  const activeViewSwarmId = inspectedRunId ?? effectiveSwarmId;

  const {
    state,
    snapshot,
    overview,
    hostStats,
    loading,
    error,
    sendMessage,
    addWorker,
    switchWorkerModel,
    killWorker,
    markRead,
    refresh,
    loadEarlier,
    loadingEarlier,
    earlierError,
  } = useLiveSwarmBoard(activeViewSwarmId, currentHandle, remoteOptions);

  const hasSnapshot = Boolean(snapshot);
  const snapshotSwarmId = snapshot?.swarmId ?? null;
  const snapshotSupersededBy = snapshot?.supersededBy ?? null;
  const snapshotWorkerCount = snapshot?.workers.length ?? 0;

  useEffect(() => {
    if (!hasSnapshot) {
      setSwarmSummaries([]);
      return undefined;
    }
    let active = true;

    const refreshList = async () => {
      try {
        const list = await listSwarms(undefined, remoteOptions);
        if (active && Array.isArray(list)) {
          setSwarmSummaries(list);
        }
      } catch {
        // Ignore gracefully when listSwarms is unavailable.
      }
    };

    void refreshList();

    return () => {
      active = false;
    };
  }, [hasSnapshot, effectiveSwarmId, snapshotSwarmId, snapshotSupersededBy, snapshotWorkerCount, remoteOptions]);

  const runHistory = useMemo(
    () => buildSwarmRunChain(swarmSummaries, effectiveSwarmId, snapshot),
    [swarmSummaries, effectiveSwarmId, snapshot],
  );
  const latestRun = runHistory.length > 0 ? runHistory[runHistory.length - 1] : null;
  const currentRun =
    runHistory.find((r) => r.swarmId === (snapshotSwarmId ?? activeViewSwarmId)) ?? null;
  const isInspectingSuperseded = Boolean(
    snapshotSupersededBy?.trim() ||
      currentRun?.isSuperseded ||
      (latestRun && activeViewSwarmId && activeViewSwarmId !== latestRun.swarmId),
  );

  const handleSelectRun = useCallback(
    (targetSwarmId: string) => {
      setInspectedRunId(targetSwarmId === effectiveSwarmId ? null : targetSwarmId);
    },
    [effectiveSwarmId],
  );
  const workers = state?.workers;
  const session = useSessionSelector((store) =>
    sessionId ? store.sessions.find((item) => item.id === sessionId) : undefined,
  );
  const remoteSessions = useRemoteSessions();
  // One string, so that the store's other changes draw nothing again.
  const waitingHere = useSessionSelector((store) =>
    (workers ?? []).filter((worker) => worker.tabId && swarmAwaitsPerson(store.sessions, [worker])).map((worker) => normalizeHandle(worker.name)).join(" "),
  );
  const waitingHandles = useMemo(() => new Set([
    ...waitingHere.split(" ").filter(Boolean),
    ...(workers ?? []).filter((worker) => worker.tabId && worker.state !== "killed" && swarmAwaitsPerson(remoteSessions, [worker])).map((worker) => normalizeHandle(worker.name)),
  ]), [waitingHere, workers, remoteSessions]);
  const questionHere = useSessionSelector((store) =>
    swarmAwaitsPerson(store.sessions, workers ?? [], sessionId),
  );
  const questionPending = questionHere || waitingHandles.size > 0;
  const orchestratorSettings = useCachedOrchestratorSettings(!!state && !remoteOptions);
  const stickyScopeKey =
    parsedCloudSession?.sessionId ?? parsedMachineSession?.sessionId ?? sessionId;
  const stickySwarm = useSyncedSwarmStickyConfig(stickyScopeKey, remoteOptions);
  const effectiveSwarm = resolveEffectiveSwarmConfig({
    global: orchestratorSettings,
    projectPath: remoteOptions ? null : (session?.projectPath ?? snapshot?.rootDir ?? null),
    session: stickySwarm,
  });

  if (!effectiveSwarmId && !resolving && !probingRemoteSwarm) {
    const showLocalOnlyHint = isRemoteSession && !remoteSwarmSupported;
    return (
      <div data-testid="live-swarm-empty" className={cn("flex h-full items-center justify-center", className)}>
        {showLocalOnlyHint ? (
          <Blank title="Teams start on this computer">
            Start one in a session on this computer. Its agents can still work on a cloud machine, with{" "}
            <code className="whitespace-nowrap font-mono text-code text-foreground">--target cloud-vm:&lt;name&gt;</code>.
          </Blank>
        ) : (
          <Blank title="No team at work">
            Write <code className="whitespace-nowrap font-mono text-code text-foreground">/swarm &lt;goal&gt;</code> in the chat, and the main agent splits the goal between agents. What they do shows up here.
          </Blank>
        )}
      </div>
    );
  }

  if ((resolving || loading || probingRemoteSwarm) && !state) {
    return (
      <div data-testid="live-swarm-loading" className={cn("flex h-full items-center justify-center gap-2.5 p-8 text-support text-muted-foreground", className)}>
        <StatusPinwheel state="working" decorative />
        <span>Reading what the team does…</span>
      </div>
    );
  }

  if (error && !state) {
    return (
      <div data-testid="live-swarm-error" className={cn("flex h-full items-center justify-center", className)}>
        <SurfaceState status="error" title="The team could not be read" description={`${error} Its agents are not affected.`} action={{ label: "Try again", onAction: () => void refresh() }} />
      </div>
    );
  }

  if (!state) {
    return null;
  }

  const handleSendMessage = (draft: SwarmMessageDraft) =>
    sendMessage(draft.text, {
      author: currentHandle,
      threadId: draft.threadId,
      replyToSeq: draft.replyToSeq,
    });

  const handleAddWorker = async (draft: AddWorkerDraft) => {
    await addWorker({
      name: draft.name,
      brief: draft.brief,
      ...(draft.agent ? { agent: draft.agent } : {}),
      model: draft.model,
      ...(draft.effort ? { effort: draft.effort } : {}),
      workspaceMode: draft.workspaceMode,
      ...(draft.machineTarget ? { machineTarget: draft.machineTarget } : {}),
      ...(draft.project ? { project: draft.project } : {}),
    });
  };

  const handleApproveGate =
    onApproveGate ??
    ((nodeId: string, reason?: string) => {
      void sendMessage(
        `[approved] Gate \`${nodeId}\` approved${reason?.trim() ? `: ${reason.trim()}` : ""}`,
        { author: currentHandle },
      );
    });

  const handleRejectGate =
    onRejectGate ??
    ((nodeId: string, reason?: string) => {
      void sendMessage(
        `[rejected] Gate \`${nodeId}\` rejected${reason?.trim() ? `: ${reason.trim()}` : ""}`,
        { author: currentHandle },
      );
    });

  const handleStartNode =
    onStartNode ??
    ((nodeId: string) => {
      void sendMessage(`@all Starting task \`${nodeId}\``, { author: currentHandle });
    });

  return (
    <SwarmBoardView
      state={state}
      overview={overview}
      hostStats={hostStats}
      initialTab={initialTab}
      currentHandle={currentHandle}
      tasks={snapshot?.tasks}
      rawPayload={snapshot ?? undefined}
      isLive={!isInspectingSuperseded}
      readOnly={isInspectingSuperseded}
      runHistory={runHistory}
      selectedRunId={activeViewSwarmId ?? state.swarmId}
      onSelectRun={handleSelectRun}
      onSendMessage={isInspectingSuperseded ? undefined : handleSendMessage}
      onMarkRead={isInspectingSuperseded ? undefined : markRead}
      onLoadEarlier={loadEarlier}
      loadingEarlier={loadingEarlier}
      earlierError={earlierError}
      onSelectWorker={onSelectWorker}
      onOpenWorkerTab={onOpenWorkerTab}
      onAddWorker={isInspectingSuperseded ? undefined : handleAddWorker}
      onSwitchWorkerModel={isInspectingSuperseded ? undefined : switchWorkerModel}
      onKillWorker={isInspectingSuperseded ? undefined : killWorker}
      onApproveGate={isInspectingSuperseded ? undefined : handleApproveGate}
      onRejectGate={isInspectingSuperseded ? undefined : handleRejectGate}
      onStartNode={isInspectingSuperseded ? undefined : handleStartNode}
      hideExpandToggle={hideExpandToggle}
      inlineWorkerInspector={inlineWorkerInspector}
      questionPending={questionPending}
      waitingHandles={waitingHandles}
      defaultWorkspaceMode={effectiveSwarm.workspaceMode}
      defaultWorkerAgent={effectiveSwarm.workerAgent}
      defaultWorkerModel={effectiveSwarm.workerModel}
      defaultWorkerEffort={effectiveSwarm.workerEffort}
      ledElsewhere={ledElsewhere}
      defaultMachineTarget={effectiveSwarm.machineTarget}
      className={className}
    />
  );
}
