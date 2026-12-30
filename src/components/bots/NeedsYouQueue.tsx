import { useState } from "react";
import type { Bot } from "@/types/bots";
import type { NeedsYou } from "@/types/botItems";
import { RotateCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/page";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { olderRuntime, refreshNeedsYou, useNeedsYou } from "@/lib/botItems";
import { useLocalRuntime } from "@/lib/localRuntime";
import { NeedsYouRow, SuggestionNote, UndeliveredNotes } from "./NeedsYou";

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
      <p role="alert" className="tx-notice rounded-xl px-4 py-3 text-xs break-words text-destructive" data-tone="failed">
        {restartFailure.message}
      </p>
    );
  }
  if (olderRuntime(error) && state?.state === "connected") {
    const offer = `runtime_restart_required:${state.epoch}: The TerminalX runtime running is older than this app and keeps no work lists, so what needs you cannot be read. Restart runtime starts the app's own.`;
    return <MachineHostError error={offer} className="tx-notice rounded-xl px-4 py-3" onRestarted={refreshNeedsYou} onFailed={(message) => setRestartFailure({ for: error, message })} />;
  }
  return (
    <div data-testid="bots-needs-you-error">
      <Notice tone="failed" action={<Button variant="outline" size="sm" onClick={refreshNeedsYou}><RotateCw /> Try again</Button>}>
        <span className="break-words text-destructive">Couldn't read what needs you: {error}</span>
      </Notice>
    </div>
  );
}

/** How many questions show before the rest wait behind "Show n more". */
const LIMIT = 3;

/**
 * What waits for the person, across every bot: the first thing on the Bots page, answered on its own line. It is not
 * there when nothing waits and nothing went wrong. It is drawn as the shared `NeedsYou` is; its rows are its own,
 * because a one-press answer is offered only for a question and an answer the row shows whole.
 */
export function NeedsYouQueue({
  bots,
  needs,
  error = null,
}: {
  bots: Bot[];
  needs: NeedsYou | null;
  error?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [allSuggestions, setAllSuggestions] = useState(false);
  const storeNeeds = useNeedsYou();
  const entries = (needs?.entries ?? []).filter((entry) => bots.some((bot) => bot.id === entry.botId));
  // A bot whose list cannot be read: its questions are not known, and it says so.
  const unread = (needs?.counts ?? [])
    .filter((count) => count.error)
    .map((count) => ({ bot: bots.find((bot) => bot.id === count.botId), error: count.error! }))
    .filter((value) => value.bot);
  const undelivered = (needs?.undelivered ?? storeNeeds?.undelivered ?? []).filter((entry) => bots.some((bot) => bot.id === entry.botId));

  const suggestions = (needs?.suggestions ?? []).filter((entry) => bots.some((bot) => bot.id === entry.botId));

  if (entries.length === 0 && suggestions.length === 0 && !error && unread.length === 0 && undelivered.length === 0) {
    return null;
  }

  // One more than the limit is simply shown: "Show 1 more" would take the room of the row it hides.
  const visibleEntries = expanded || entries.length <= LIMIT + 1 ? entries : entries.slice(0, LIMIT);
  const hiddenCount = entries.length - visibleEntries.length;

  return (
    <section aria-labelledby="bots-needs-you" className="flex min-w-0 flex-col gap-2" data-testid="bots-needs-you">
      {error && <NeedsYouError error={error} />}
      {unread.map(({ bot, error }) => (
        <Notice key={bot!.id} tone="failed"><span data-testid="bots-needs-you-unread">Couldn't read {bot!.name}'s work list, so its questions are not shown: {error}</span></Notice>
      ))}
      <UndeliveredNotes bots={bots} botId={null} />
      {!error && visibleEntries.length > 0 ? (
        <div className="tx-needs-you min-w-0 rounded-xl">
          <h2 id="bots-needs-you" className="flex items-center gap-2 px-4 pt-3 pb-1 text-xs font-medium text-warning">
            <span aria-hidden className="size-1.5 rounded-full bg-warning" />Needs you
            {entries.length > 1 && <span className="tabular-nums">{entries.length}</span>}
          </h2>
          <div className="px-1 pb-1">
            {visibleEntries.map((entry) => {
              const bot = bots.find((value) => value.id === entry.botId)!;
              return <NeedsYouRow key={entry.kind === "item" ? `${entry.botId}#${entry.item.number}` : entry.requestId} bot={bot} entry={entry} />;
            })}
          </div>
          {hiddenCount > 0 && (
            <Button variant="ghost" size="sm" className="mx-1.5 mb-1.5" aria-expanded={false} onClick={() => setExpanded(true)} data-testid="bots-needs-you-expand">Show {hiddenCount} more</Button>
          )}
        </div>
      ) : <h2 id="bots-needs-you" className="sr-only">Needs you</h2>}
      {!error && suggestions.length > 0 && (
        <section aria-labelledby="bots-suggestions" className="min-w-0 rounded-xl border border-hairline" data-testid="bots-suggestions">
          <h2 id="bots-suggestions" className="flex items-center gap-2 px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">Suggestions <span className="tabular-nums">{suggestions.length}</span></h2>
          <div className="px-1 pb-1">
            {(allSuggestions || suggestions.length <= LIMIT + 1 ? suggestions : suggestions.slice(0, LIMIT)).map((suggestion) => (
              <SuggestionNote key={`${suggestion.botId}#${suggestion.number}`} bot={bots.find((bot) => bot.id === suggestion.botId)!} suggestion={suggestion} />
            ))}
          </div>
          {suggestions.length > LIMIT + 1 && (
            <Button variant="ghost" size="sm" className="mx-1.5 mb-1.5" aria-expanded={allSuggestions} onClick={() => setAllSuggestions(!allSuggestions)}>{allSuggestions ? "Show fewer" : `Show ${suggestions.length - LIMIT} more`}</Button>
          )}
        </section>
      )}
    </section>
  );
}
