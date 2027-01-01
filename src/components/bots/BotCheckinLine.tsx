/**
 * Quiet check-in line under a bot's message in chat: shows when the bot will
 * check again and how many times remain, with Check now and Cancel actions.
 * Never renders a heavy bordered card or the bot's internal prompt text.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { cancelBotCheckin, formatCheckinLine, runCheckinNow, useSessionCheckins } from "@/lib/botCheckins";
import type { BotCheckin } from "@/types/botCheckins";

/** Single quiet check-in row with Check now and Cancel actions. */
export function BotCheckinLine({
  checkin,
  onRunNow,
  onCancel,
  nowMs,
}: {
  checkin: BotCheckin;
  onRunNow: (checkinId: string) => Promise<unknown> | void;
  onCancel: (checkinId: string) => Promise<unknown> | void;
  nowMs?: number;
}) {
  const [busy, setBusy] = useState<"run" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = (which: "run" | "cancel", work: () => Promise<unknown> | void) => {
    if (busy) return;
    setBusy(which);
    setError(null);
    Promise.resolve()
      .then(() => work())
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(null));
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-1 py-1 text-support text-muted-foreground"
      role="status"
      data-testid="bot-checkin-line"
      data-checkin-id={checkin.id}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 truncate tabular-nums">{formatCheckinLine(checkin, nowMs)}</span>
        <span className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            busy={busy === "run"}
            disabled={!!busy}
            onClick={() => act("run", () => onRunNow(checkin.id))}
            data-testid="bot-checkin-run-now"
          >
            Check now
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            busy={busy === "cancel"}
            disabled={!!busy}
            onClick={() => act("cancel", () => onCancel(checkin.id))}
            data-testid="bot-checkin-cancel"
          >
            Cancel
          </Button>
        </span>
      </div>
      {error && (
        <p role="alert" className="text-body text-destructive" data-testid="bot-checkin-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** Live footer line rendered below the last message of a bot's chat when a check-in is pending. */
export function BotChatCheckinFooter({ botId, sessionId }: { botId: string; sessionId: string }) {
  const checkins = useSessionCheckins(botId, sessionId);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (checkins.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [checkins.length]);

  if (checkins.length === 0) return null;

  return (
    <div className="mb-3 flex min-w-0 flex-col gap-0.5" data-testid="bot-chat-checkin-footer">
      {checkins.map((checkin) => (
        <BotCheckinLine
          key={checkin.id}
          checkin={checkin}
          nowMs={now}
          onRunNow={(id) => runCheckinNow(botId, id)}
          onCancel={(id) => cancelBotCheckin(botId, id)}
        />
      ))}
    </div>
  );
}
