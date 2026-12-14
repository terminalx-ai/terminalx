import { useState } from "react";
import { ChevronDown, CircleAlert } from "@/icons";
import type { Bot } from "@/types/bots";
import type { NeedsYou } from "@/types/botItems";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { olderRuntime, refreshNeedsYou, useNeedsYou } from "@/lib/botItems";
import { cn } from "@/lib/cn";
import { useLocalRuntime } from "@/lib/localRuntime";
import { NeedsYouRow, UndeliveredNotes } from "./NeedsYou";

/** The Needs you card's note on the Bots page: how long the oldest has waited. */
export function needsYouNote(needs: NeedsYou | null, now = Date.now()): string {
  const times = (needs?.entries ?? []).map((entry) => Date.parse(entry.at)).filter((at) => !Number.isNaN(at));
  if (times.length === 0) return "Nothing waiting";
  const minutes = Math.max(0, Math.round((now - Math.min(...times)) / 60_000));
  if (minutes < 1) return "oldest waiting under a minute";
  if (minutes < 60) return `oldest waiting ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `oldest waiting ${hours} hour${hours === 1 ? "" : "s"}`;
}

/**
 * What needs you could not be read. An older runtime, one that does not know the work lists, is offered a restart: the
 * app's own runtime knows them.
 */
function NeedsYouError({ error }: { error: string }) {
  const { state } = useLocalRuntime();
  // Restart runtime's own failure, shown in place of the offer for the read error it was made for (PRO-489).
  const [restartFailure, setRestartFailure] = useState<{ for: string; message: string } | null>(null);
  if (restartFailure?.for === error) {
    return (
      <p role="alert" className="mb-2 rounded-md bg-destructive/10 px-3 py-2 text-xs break-words text-destructive">
        {restartFailure.message}
      </p>
    );
  }
  if (olderRuntime(error) && state?.state === "connected") {
    const offer = `runtime_restart_required:${state.epoch}: The TerminalX runtime running is older than this app and keeps no work lists, so what needs you cannot be read. Restart runtime starts the app's own.`;
    return <MachineHostError error={offer} className="mb-2 rounded-md bg-destructive/10 px-3 py-2" onRestarted={refreshNeedsYou} onFailed={(message) => setRestartFailure({ for: error, message })} />;
  }
  return (
    <p role="alert" className="mb-2 rounded-md bg-destructive/10 px-3 py-2 text-xs break-words text-destructive" data-testid="bots-needs-you-error">
      Couldn't read what needs you: {error}
    </p>
  );
}

/**
 * The Bots page's Needs you queue (V2.1 Inbox-Zero bar, SuperDesign 45.04): hidden completely when nothing needs
 * attention and there are no errors or undelivered notes. In `slim` mode, shows the top pending question with
 * 1-click recommended answer + `Open chat →` and an expandable overflow toggle when more than one question waits.
 */
export function NeedsYouQueue({
  bots,
  needs,
  error = null,
  slim = false,
}: {
  bots: Bot[];
  needs: NeedsYou | null;
  error?: string | null;
  slim?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const storeNeeds = useNeedsYou();
  const entries = (needs?.entries ?? []).filter((entry) => bots.some((bot) => bot.id === entry.botId));
  // A bot whose list cannot be read: its questions are not known, and it says so.
  const unread = (needs?.counts ?? [])
    .filter((count) => count.error)
    .map((count) => ({ bot: bots.find((bot) => bot.id === count.botId), error: count.error! }))
    .filter((value) => value.bot);
  const undelivered = (needs?.undelivered ?? storeNeeds?.undelivered ?? []).filter((entry) => bots.some((bot) => bot.id === entry.botId));

  // Inbox-zero: render nothing when 0 questions, 0 errors, 0 unread, and 0 undelivered notes.
  if (entries.length === 0 && !error && unread.length === 0 && undelivered.length === 0) {
    return null;
  }

  const visibleEntries = slim && !expanded ? entries.slice(0, 1) : entries;
  const hiddenCount = entries.length - visibleEntries.length;

  return (
    <section aria-labelledby="bots-needs-you" data-testid="bots-needs-you">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <h2 id="bots-needs-you" className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-[.08em] text-warning">
          <CircleAlert className="size-3.5 shrink-0" />
          Needs you
          {entries.length > 0 && (
            <span className="rounded-full bg-warning/15 px-1.5 py-px font-mono text-2xs font-semibold tabular-nums text-warning">
              {entries.length}
            </span>
          )}
        </h2>
        <div className="flex items-center gap-3">
          {entries.length > 0 && <p className="text-xs text-faint">Answer here, or open to read first.</p>}
          {slim && entries.length > 1 && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-warning outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
              data-testid="bots-needs-you-expand"
            >
              {expanded ? "Show less" : `+${hiddenCount} more`}
              <ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} />
            </button>
          )}
        </div>
      </div>
      {error && <NeedsYouError error={error} />}
      {unread.map(({ bot, error }) => (
        <p key={bot!.id} role="alert" className="mb-2 rounded-md bg-destructive/10 px-3 py-2 text-xs break-words text-destructive" data-testid="bots-needs-you-unread">
          Couldn't read {bot!.name}'s work list, so its questions are not shown: {error}
        </p>
      ))}
      <div className="mb-2 empty:hidden"><UndeliveredNotes bots={bots} botId={null} /></div>
      {!error && visibleEntries.length > 0 && (
        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-warning/35 bg-card">
          {visibleEntries.map((entry) => {
            const bot = bots.find((value) => value.id === entry.botId)!;
            return (
              <NeedsYouRow
                key={entry.kind === "item" ? `${entry.botId}#${entry.item.number}` : entry.requestId}
                bot={bot}
                entry={entry}
                openLabel={slim ? "Open chat →" : "Open"}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
