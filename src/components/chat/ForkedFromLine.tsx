import { useCallback } from "react";
import { ExternalLink, GitFork } from "@/icons";
import { selectSession, setActiveTab, useSessionSelector } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";

/**
 * Opens the chat a conversation was forked or continued from: its session, at the tab it came from.
 * A fork records only the tab, so the session is found by it. Undefined when that chat is gone.
 */
export function useParentChat({ sessionId, tabId }: { sessionId?: string | null; tabId?: string | null }): (() => void) | undefined {
  // Return a primitive key from a narrow selector so non-forked tabs and unrelated
  // session mutations never re-render the owning TabView.
  const selectParentKey = useCallback((store: { sessions: SessionEntry[] }): string | undefined => {
    if (!sessionId && !tabId) return undefined;
    const parent = store.sessions.find((session) => (sessionId ? session.id === sessionId : !!tabId && session.tabs.some((tab) => tab.id === tabId)));
    if (!parent) return undefined;
    const tab = tabId && parent.tabs.some((entry) => entry.id === tabId) ? tabId : "";
    return `${parent.id}\0${tab}`;
  }, [sessionId, tabId]);
  const target = useSessionSelector(selectParentKey);
  const split = target ? target.indexOf("\0") : -1;
  const parentId = split >= 0 ? target!.slice(0, split) : undefined;
  const tab = split >= 0 ? target!.slice(split + 1) || null : null;
  const open = useCallback(() => {
    if (!parentId) return;
    selectSession(parentId);
    if (tab) void setActiveTab(parentId, tab).catch(() => {});
  }, [parentId, tab]);
  return parentId ? open : undefined;
}

/** "Forked from <chat>": the chat a conversation came from, as a link that opens it while it exists. */
export function ForkedFromLine({ title, detail, onOpen }: { title: string; detail?: string; onOpen?: () => void }) {
  return (
    <span data-testid="forked-from" className="inline-flex min-w-0 items-center gap-1.5">
      <GitFork data-icon="fork" className="size-3.5 shrink-0" aria-hidden />
      {/* The gap draws the space; the text keeps it for copying and screen readers. */}
      <span className="shrink-0">Forked from{" "}</span>
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${title}`}
          title={`Open ${title}`}
          className="inline-flex min-w-0 items-center gap-1 rounded-sm font-medium text-foreground/90 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <span className="min-w-0 truncate">{title}</span>
          <ExternalLink data-icon="open" className="size-3 shrink-0" aria-hidden />
        </button>
      ) : (
        <span className="min-w-0 truncate font-medium text-foreground/90">{title}</span>
      )}
      {detail && <span className="shrink-0 text-faint">{" "}{detail}</span>}
    </span>
  );
}
