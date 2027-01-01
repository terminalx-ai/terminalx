import { useEffect, useState } from "react";
import { ChevronRight } from "@/icons";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import type { DeskThing } from "@/lib/desk";
import { openThing, sessionOf } from "@/lib/deskOpen";
import { useDeskThings } from "@/lib/deskState";
import { useSessionStore } from "@/lib/sessions";

/**
 * Above the session list, only while something waits: how many things need the reader. Pressing it opens the first, and
 * from one that waits, the next, so a morning's questions are answered in a few presses wherever they come from. It is
 * the queue of Home, counted and ordered there, so on Home itself it is not shown: the same number twice says nothing.
 */
export function NeedsYouLine() {
  const { view, selectedSessionId } = useSessionStore();
  // Kept here, so that a look at Home in between does not begin the round again.
  const [last, setLast] = useState<Opened | null>(null);
  // Where the round started counts only until another session is selected: who comes back to it by hand starts there.
  useEffect(() => { if (last && last.from !== undefined && last.from !== selectedSessionId) setLast({ id: last.id }); }, [last, selectedSessionId]);
  return !selectedSessionId && (view === "home" || view === "welcome") ? null : <Line selected={selectedSessionId} last={last} onOpen={setLast} />;
}

/** What this line opened last, and the session that was selected then, while it still is. */
interface Opened { id: string; from?: string | null }

/**
 * Where the reader is in the queue. What the line opened last counts first: a bot's item and a ticket open no session,
 * and a run shares one with its chat, so the selected session alone would lead back to the same thing for ever. It no
 * longer counts once another session that waits was chosen by hand.
 */
function place(things: readonly DeskThing[], selected: string | null, last: Opened | null): number {
  const chosen = selected ? things.findIndex((thing) => sessionOf(thing) === selected) : -1;
  const at = last ? things.findIndex((thing) => thing.id === last.id) : -1;
  if (at < 0 || !last) return chosen;
  return chosen < 0 || last.from === selected || sessionOf(things[at]!) === selected ? at : chosen;
}

function Line({ selected, last, onOpen }: { selected: string | null; last: Opened | null; onOpen: (opened: Opened) => void }) {
  const things = useDeskThings();
  if (!things.length) return null;
  const at = place(things, selected, last);
  // The one that is open is already being looked at: with nothing else waiting there is nowhere to go.
  if (things.length === 1 && selected && sessionOf(things[0]!) === selected) return null;
  const next = things[(at + 1) % things.length]!;
  const label = things.length === 1 ? "1 thing needs you" : `${things.length} things need you`;
  return (
    <button
      type="button"
      data-testid="needs-you-line"
      onClick={() => { onOpen({ id: next.id, from: selected }); openThing(next); }}
      className="tx-pressable mb-2 flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-body font-medium text-foreground outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <StatusPinwheel state="needs-you" decorative />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-support font-normal text-muted-foreground">{at >= 0 && things.length > 1 ? "Next" : "Open"}</span>
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
    </button>
  );
}
