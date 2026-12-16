/**
 * Live-connected Swarm Board wrapper bridging `useLiveSwarmBoard` directly into
 * `SwarmBoardView` (PRO-616 / PRO-624).
 */

import { CircleAlert, RotateCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import {
  SwarmBoardView,
  type AddWorkerDraft,
  type SwarmBoardTab,
  type SwarmMessageDraft,
} from "@/components/orchestration/SwarmBoardView";
import { SwarmMascotAvatar } from "@/components/orchestration/SwarmHiveGraph";
import { cn } from "@/lib/cn";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { useSessionSelector } from "@/lib/sessions";
import { useLiveSwarmBoard } from "@/lib/swarmClient";
import { useResolvedSwarmId } from "@/lib/swarmCommand";
import { isLocalKey } from "@/types/target";
import {
  resolveEffectiveSwarmConfig,
  useCachedOrchestratorSettings,
  useSwarmStickyConfig,
} from "@/lib/swarmConfig";

export interface LiveSwarmBoardProps {
  swarmId: string | null;
  /** Optional session ID used to resolve the session's active/most-recent persisted swarm when `swarmId` is null. */
  sessionId?: string;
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
 * (`waiting`). A worker names its own tab; a worker that names only its session counts every tab in it, and the
 * lead's session counts as the coordinator's.
 */
export function swarmAwaitsPerson(
  sessions: readonly { id: string; tabs: readonly { id: string; status: string }[] }[],
  workers: readonly Pick<SwarmWorker, "sessionId" | "tabId">[],
  leadSessionId?: string,
): boolean {
  const waiting = (sessionId: string | undefined, tabId?: string) => {
    const session = sessionId ? sessions.find((item) => item.id === sessionId) : undefined;
    return !!session?.tabs.some((tab) => tab.status === "waiting" && (!tabId || tab.id === tabId));
  };
  return waiting(leadSessionId) || workers.some((worker) => waiting(worker.sessionId, worker.tabId));
}

export function LiveSwarmBoard({
  swarmId,
  sessionId,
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
  const { swarmId: effectiveSwarmId, resolving } = useResolvedSwarmId(swarmId, sessionId);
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
  } = useLiveSwarmBoard(effectiveSwarmId, currentHandle);
  const workers = state?.workers;
  const session = useSessionSelector((store) =>
    sessionId ? store.sessions.find((item) => item.id === sessionId) : undefined,
  );
  const questionPending = useSessionSelector((store) =>
    swarmAwaitsPerson(store.sessions, workers ?? [], sessionId),
  );
  const orchestratorSettings = useCachedOrchestratorSettings(!!state);
  const stickySwarm = useSwarmStickyConfig(sessionId);
  const effectiveSwarm = resolveEffectiveSwarmConfig({
    global: orchestratorSettings,
    projectPath: session?.projectPath ?? snapshot?.rootDir ?? null,
    session: stickySwarm,
  });

  if (!effectiveSwarmId && !resolving) {
    const isRemoteSession = Boolean(sessionId && !isLocalKey(sessionId));
    return (
      <div
        data-testid="live-swarm-empty"
        className={cn(
          "flex h-full items-center justify-center rounded-xl border border-dashed border-hairline bg-card/60 p-8 text-center",
          className,
        )}
      >
        <div className="flex max-w-sm flex-col items-center gap-2.5">
          <SwarmMascotAvatar isCoordinator size={36} />
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              {isRemoteSession ? "Swarm runs from Local PC sessions" : "No live swarm running"}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {isRemoteSession ? (
                <>
                  Multi-agent Swarms coordinate from your local desktop runtime. Start a swarm in a Local PC session and target a Cloud VM with{" "}
                  <code className="mx-0.5 whitespace-nowrap rounded-md border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-foreground">
                    --target cloud-vm:&lt;name&gt;
                  </code>
                  .
                </>
              ) : (
                <>
                  Start a swarm with{" "}
                  <code className="mx-0.5 rounded-md border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-foreground">
                    /swarm &lt;goal&gt;
                  </code>{" "}
                  to open the live board.
                </>
              )}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if ((resolving || loading) && !state) {
    return (
      <div
        data-testid="live-swarm-loading"
        className={cn(
          "flex h-full items-center justify-center rounded-xl border border-hairline bg-card p-8 text-xs text-muted-foreground shadow-card",
          className,
        )}
      >
        <div className="flex items-center gap-2.5 rounded-lg border border-hairline bg-well/60 px-3.5 py-2">
          <StatusPinwheel state="working" decorative />
          <span>Connecting to live swarm board…</span>
        </div>
      </div>
    );
  }

  if (error && !state) {
    return (
      <div
        data-testid="live-swarm-error"
        className={cn(
          "flex h-full flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-card p-8 text-center shadow-card",
          className,
        )}
      >
        <span className="flex size-9 items-center justify-center rounded-lg border border-destructive/30 bg-destructive/10 text-destructive">
          <CircleAlert aria-hidden className="size-4" />
        </span>
        <div className="max-w-sm space-y-1">
          <p className="text-xs font-semibold text-foreground">Unable to connect to swarm board</p>
          <p className="text-xs text-destructive">{error}</p>
        </div>
        <Button size="xs" variant="outline" onClick={() => void refresh()}>
          <RotateCw aria-hidden />
          Retry
        </Button>
      </div>
    );
  }

  if (!state) {
    return null;
  }

  const handleSendMessage = (draft: SwarmMessageDraft) => {
    void sendMessage(draft.text, {
      author: currentHandle,
      threadId: draft.threadId,
      replyToSeq: draft.replyToSeq,
    });
  };

  const handleAddWorker = async (draft: AddWorkerDraft) => {
    await addWorker({
      name: draft.name,
      brief: draft.brief,
      model: draft.model,
      workspaceMode: draft.workspaceMode,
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
      isLive
      onSendMessage={handleSendMessage}
      onMarkRead={markRead}
      onSelectWorker={onSelectWorker}
      onOpenWorkerTab={onOpenWorkerTab}
      onAddWorker={handleAddWorker}
      onSwitchWorkerModel={switchWorkerModel}
      onKillWorker={killWorker}
      onApproveGate={handleApproveGate}
      onRejectGate={handleRejectGate}
      onStartNode={handleStartNode}
      hideExpandToggle={hideExpandToggle}
      inlineWorkerInspector={inlineWorkerInspector}
      questionPending={questionPending}
      defaultWorkspaceMode={effectiveSwarm.workspaceMode}
      defaultWorkerModel={effectiveSwarm.workerModel}
      className={className}
    />
  );
}
