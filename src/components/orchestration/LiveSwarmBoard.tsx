/**
 * Minimal live-connected wrapper bridging `useLiveSwarmBoard` directly into
 * `SwarmBoardView` (PRO-616).
 *
 * Intentionally unmounted from main app chrome so UI styling & placement can
 * be finished independently without merge conflicts.
 */

import { Button } from "@/components/ui/button";
import { SwarmBoardView, type SwarmMessageDraft } from "@/components/orchestration/SwarmBoardView";
import { cn } from "@/lib/cn";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { useLiveSwarmBoard } from "@/lib/swarmClient";

export interface LiveSwarmBoardProps {
  swarmId: string | null;
  currentHandle?: string;
  onSelectWorker?: (worker: SwarmWorker) => void;
  className?: string;
}

export function LiveSwarmBoard({
  swarmId,
  currentHandle = "coordinator",
  onSelectWorker,
  className,
}: LiveSwarmBoardProps) {
  const { state, loading, error, sendMessage, markRead, refresh } = useLiveSwarmBoard(
    swarmId,
    currentHandle,
  );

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

  return (
    <SwarmBoardView
      state={state}
      currentHandle={currentHandle}
      onSendMessage={handleSendMessage}
      onMarkRead={markRead}
      onSelectWorker={onSelectWorker}
      className={className}
    />
  );
}
