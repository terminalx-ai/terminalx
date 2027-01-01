import { createContext, type ReactNode } from "react";
import { ChevronRight, Moon } from "@/icons";
import { FoldBody } from "@/components/ui/Fold";
import { cn } from "@/lib/cn";
import type { SessionEntry } from "@/types/session";
import { useFold } from "./useFold";

/** Rows drawn in the Set aside fold offer "Bring back" where the others offer Archive. */
export const InSetAside = createContext(false);

/** The line at the end of the list: how many chats are set aside, and, unfolded, which. Absent when there are none. */
export function SetAsideList({ sessions, children }: { sessions: readonly SessionEntry[]; children: (session: SessionEntry) => ReactNode }) {
  const [open, toggle] = useFold("list:set-aside", false);
  if (!sessions.length) return null;
  return (
    <section aria-label="Set aside" className="mt-2 border-t border-hairline pt-1.5" data-testid="set-aside">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Set aside, ${sessions.length}`}
        onClick={toggle}
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-body text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <Moon aria-hidden className="size-4 shrink-0 text-faint" />
        <span className="min-w-0 flex-1 truncate text-left">Set aside</span>
        <span data-testid="set-aside-count" className="shrink-0 text-support tabular-nums text-faint">{sessions.length}</span>
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />
      </button>
      <FoldBody open={open} testId="set-aside-rows" lazy>
        <InSetAside.Provider value={true}>
          <ul className="flex flex-col">{sessions.map(children)}</ul>
        </InSetAside.Provider>
      </FoldBody>
    </section>
  );
}
