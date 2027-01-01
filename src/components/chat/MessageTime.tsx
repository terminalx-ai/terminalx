import { messageTime } from "@terminalx/portable/transcript";
import { useToday } from "@/lib/statusTime";
import { cn } from "@/lib/cn";
import { dividerLabel } from "@/lib/turnDivider";

/** The time today, with the day before that: one rule for a message, a turn's footer and a failure's card. */
export function shownTime(time: { iso: string; short: string }): string {
  const at = new Date(time.iso);
  const now = new Date();
  const today = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
  return today ? time.short : dividerLabel(at, now);
}

/**
 * Native disclosure works with mouse, keyboard and touch, without hover.
 * `inline` sits in a row (a turn's footer) rather than on a line of its own.
 */
export function MessageTime({ ts, inline }: { ts?: string; inline?: boolean }) {
  useToday();
  const time = messageTime(ts);
  if (!time) return null;
  return (
    <details className={cn("max-w-full whitespace-normal text-body font-normal", inline ? "shrink-0 text-faint [&>summary]:whitespace-nowrap" : "mt-1 text-muted-foreground")}>
      <summary aria-label={`Message time: ${time.full}`} title={time.full} className="-mx-1 w-fit max-w-full cursor-pointer list-none rounded px-1 py-1 hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
        <time dateTime={time.iso}>{shownTime(time)}</time>
      </summary>
      <div className="pb-1 break-words">{time.full}</div>
    </details>
  );
}

/**
 * A message's time that takes no room: under the bubble's right edge, shown
 * while the message is hovered or the time has keyboard focus. Its parent is
 * `relative` and carries `group/msg`.
 */
export function HoverTime({ ts }: { ts?: string }) {
  useToday();
  const time = messageTime(ts);
  if (!time) return null;
  return (
    <time
      dateTime={time.iso}
      title={time.full}
      aria-label={`Message time: ${time.full}`}
      tabIndex={0}
      className="absolute right-1 top-full mt-0.5 rounded px-1 text-support leading-4 text-faint opacity-0 transition-opacity outline-none group-hover/msg:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent"
    >
      {shownTime(time)}
    </time>
  );
}
