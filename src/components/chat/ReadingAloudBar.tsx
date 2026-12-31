import { useEffect, useState } from "react";
import { Square, Unmute } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { formatSpeechTime, stopReading, useReadAloudState } from "@/lib/readAloud";

/**
 * Compact "Reading aloud 0:21 / 1:04 Stop" bar shown above the composer while
 * Web Speech is loading or speaking a message in this chat (PRO-232, screen 03.10).
 */
export function ReadingAloudBar({ sessionId, tabId }: { sessionId: string; tabId?: string }) {
  const state = useReadAloudState();
  const [now, setNow] = useState(() => Date.now());

  const belongsHere = (() => {
    if (!state) return false;
    try {
      const parsed = JSON.parse(state.key) as unknown;
      if (Array.isArray(parsed) && parsed[0] === sessionId) {
        return tabId == null || parsed[1] == null || parsed[1] === tabId;
      }
    } catch {
      return false;
    }
    return false;
  })();

  useEffect(() => {
    if (!belongsHere || state?.status !== "playing") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [belongsHere, state?.status, state?.startedAt]);

  if (!belongsHere || !state) return null;

  const elapsed = state.status === "playing" && state.startedAt != null ? Math.max(0, Math.floor((now - state.startedAt) / 1000)) : 0;

  return (
    <div className="mx-auto mb-2 w-full max-w-[var(--conversation-max-width,780px)] px-6 @max-[520px]:px-3.5">
      <div
        role="status"
        data-testid="reading-aloud-bar"
        className="flex items-center gap-2 rounded-panel border border-border-control bg-popover px-3.5 py-2 text-body text-foreground shadow-elevated"
      >
        {state.status === "loading" ? (
          <ProcessingMark decorative className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <Unmute className="size-3.5 shrink-0 text-info" aria-hidden />
        )}
        <span className="font-medium">
          {state.status === "loading" ? "Starting speech…" : "Reading aloud"}
        </span>
        {state.status === "playing" && (
          <span className="tabular-nums text-muted-foreground" data-testid="reading-aloud-time">
            {formatSpeechTime(elapsed)} / {formatSpeechTime(state.estimatedSeconds)}
          </span>
        )}
        <Button
          size="xs"
          variant="ghost"
          className="ml-auto shrink-0 gap-1 text-muted-foreground hover:text-foreground"
          onClick={stopReading}
        >
          <Square className="size-3" /> Stop
        </Button>
      </div>
    </div>
  );
}
