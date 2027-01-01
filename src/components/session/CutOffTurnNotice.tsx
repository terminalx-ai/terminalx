import { useEffect, useState } from "react";
import { Play } from "@/icons";
import { GOES_ON_SOON } from "@terminalx/portable/recovery";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { formatAutoResumeCountdown, isAutoResumePending, type AutoResumeControls } from "@/lib/sessionAutoResume";

/**
 * Above the composer, or over the terminal, of a chat whose answer a restart cut off. One press carries on from there. On this computer the
 * session carries on by itself (`automatic`): then the notice says when, and how to stop it, or that it gave up.
 */
export function CutOffTurnNotice({ busy, onContinue, automatic = null }: { busy: boolean; onContinue: () => void; automatic?: AutoResumeControls | null }) {
  const pending = isAutoResumePending(automatic?.entry);
  // Amber is for what needs the person, and until it has given up it does not.
  const goesOn = pending || automatic?.entry.status === "dispatching";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!pending) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pending, automatic?.entry.resumeAtMs]);
  const left = pending && automatic ? formatAutoResumeCountdown(automatic.entry.resumeAtMs, now) : null;
  const then = left ? (left === "now" ? " It goes on by itself now." : ` It goes on by itself in ${left}.`)
    : automatic?.entry.status === "exhausted" ? ` It went on by itself ${automatic.entry.attemptsUsed} times and was cut off again, so it waits for you.` : "";
  // Not a restart: the person quit with "Stop All", and nothing they stopped goes on unasked.
  const stopped = automatic?.entry.cancelReason === "all_stopped";
  return (
    <section aria-label="Answer cut off" data-testid="turn-cut-off"
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel px-4 py-2.5 text-body", goesOn ? "tx-quiet" : "bg-pill-waiting-bg")}>
      <p className="min-w-0 flex-1 basis-48 text-foreground"><span role="status">{stopped ? "You stopped all agents. Send a message to go on."
        : automatic?.entry.cutOff?.cause === "disconnected" ? "The connection was lost during this answer." : "A restart cut this answer off."}</span>{then}</p>
      {/* One item of the line, so a narrow chat moves both under the words and never one of them. */}
      <div className="flex shrink-0 items-center gap-2" data-testid="turn-cut-off-actions">
        {pending && automatic?.onCancel && (
          <Button type="button" size="sm" variant="ghost" disabled={busy || automatic.busy} onClick={() => void automatic.onCancel?.()}>
            Don’t continue
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" disabled={busy} title={'Send "continue" to the agent in this conversation'} onClick={onContinue}>
          <Play aria-hidden /> {pending ? "Continue now" : "Continue"}
        </Button>
      </div>
    </section>
  );
}

/**
 * The same place for a chat on a cloud workspace or another computer. Its timer runs there and cannot be stopped from
 * here, and a message sent as it goes on would be a second one: so this offers only to stop the session.
 * It lies on the quiet ground: amber is for what needs the person, and this does not.
 */
export function GoesOnSoonNotice({ busy, onStop }: { busy: boolean; onStop: () => void }) {
  return (
    <section aria-label="Answer cut off" data-testid="turn-goes-on-soon"
      className="tx-quiet flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel px-4 py-2.5 text-body">
      <p className="min-w-0 flex-1 basis-48 text-foreground" role="status">{GOES_ON_SOON.message}</p>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onStop}>Stop session</Button>
    </section>
  );
}
