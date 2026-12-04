/**
 * Live-connected Swarm Board wrapper bridging `useLiveSwarmBoard` directly into
 * `SwarmBoardView` (PRO-616 / PRO-624).
 */

import { Button } from "@/components/ui/button";
import {
  SwarmBoardView,
  type AddWorkerDraft,
  type SwarmBoardTab,
  type SwarmMessageDraft,
} from "@/components/orchestration/SwarmBoardView";
import { cn } from "@/lib/cn";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { useLiveSwarmBoard } from "@/lib/swarmClient";

export interface LiveSwarmBoardProps {
  swarmId: string | null;
  currentHandle?: string;
  initialTab?: SwarmBoardTab;
  onSelectWorker?: (worker: SwarmWorker) => void;
  className?: string;
}

export function LiveSwarmBoard({
  swarmId,
  currentHandle = "coordinator",
  initialTab,
  onSelectWorker,
  className,
}: LiveSwarmBoardProps) {
  const {
    state,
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
  } = useLiveSwarmBoard(swarmId, currentHandle);

  if (!swarmId) {
    return (
      <div
        data-testid="live-swarm-empty"
        className={cn(
          "flex h-full items-center justify-center rounded-xl border border-dashed border-hairline p-6 text-xs text-muted-foreground",
          className,
        )}
      >
        Start a swarm with <code className="mx-1 font-mono text-foreground">/swarm &lt;goal&gt;</code>{" "}
        to open the live board.
      </div>
    );
  }

  if (loading && !state) {
    return (
      <div
        data-testid="live-swarm-loading"
        className={cn(
          "flex h-full items-center justify-center rounded-xl border border-hairline bg-background p-6 text-xs text-muted-foreground",
          className,
        )}
      >
        Connecting to live swarm board…
      </div>
    );
  }

  if (error && !state) {
    return (
      <div
        data-testid="live-swarm-error"
        className={cn(
          "flex h-full flex-col items-center justify-center gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-6 text-center text-xs text-destructive",
          className,
        )}
      >
        <p>{error}</p>
        <Button size="xs" variant="outline" onClick={() => void refresh()}>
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

  return (
    <SwarmBoardView
      state={state}
      overview={overview}
      hostStats={hostStats}
      initialTab={initialTab}
      currentHandle={currentHandle}
      onSendMessage={handleSendMessage}
      onMarkRead={markRead}
      onSelectWorker={onSelectWorker}
      onAddWorker={handleAddWorker}
      onSwitchWorkerModel={switchWorkerModel}
      onKillWorker={killWorker}
      className={className}
    />
  );
}
