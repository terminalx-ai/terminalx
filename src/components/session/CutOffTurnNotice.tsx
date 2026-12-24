import { Play } from "@/icons";
import { Button } from "@/components/ui/button";

/** Above the composer of a cloud chat whose answer a workspace restart cut off: one press carries on from there. */
export function CutOffTurnNotice({ busy, onContinue }: { busy: boolean; onContinue: () => void }) {
  return (
    <section aria-label="Answer cut off" data-testid="turn-cut-off"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-pill-waiting-border bg-[color-mix(in_oklab,var(--color-warning)_9%,var(--color-chat))] px-4 py-2.5 text-xs">
      <p role="status" className="min-w-0 flex-1 basis-48 text-foreground">A restart cut this answer off.</p>
      <Button type="button" size="sm" variant="outline" disabled={busy} title={'Send "continue" to the agent in this conversation'} onClick={onContinue}>
        <Play aria-hidden /> Continue
      </Button>
    </section>
  );
}
