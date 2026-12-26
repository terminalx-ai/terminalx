import { useEffect, useMemo, useState } from "react";
import { parseContinuationPrompt } from "@terminalx/portable/continuation";
import { agentName } from "@/components/AgentMark";
import { TriangleAlert } from "@/icons";
import { Button } from "@/components/ui/button";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { loadOlderTabEvents, loadTab, useTabLog, type StreamBlock } from "@/lib/agentEvents";
import { useConversationView } from "@/lib/conversationView";
import type { TabEntry } from "@/types/session";
import { sanitizeRemoteTurn } from "./remoteTurn";
import { ProviderSwitchMarker, TurnBlock } from "./TurnBlock";

const NO_STREAM: StreamBlock[] = [];
/** How far back a chain of switches is followed. */
const MAX_SWITCHES = 12;
/** Newest turns of a handed-off predecessor tab rendered initially so clicking a session stays fast. */
export const EARLIER_INITIAL_TURNS = 6;
/** Additional earlier turns revealed or fetched per "Load earlier messages" click. */
export const EARLIER_REVEAL_STEP = 15;

type SourceTab = Pick<TabEntry, "id" | "harness">;

/**
 * The tab of this session a conversation was handed over from, when its first message is a handoff.
 * A handoff from another session, or to a tab already shown, is not followed. A tab closed since is no longer among
 * the session's, but the handoff names it and its agent, which is all it takes to read it.
 */
export function handoffSource(firstPrompt: string | undefined, sessionId: string, tabs: readonly TabEntry[], shown: ReadonlySet<string>): SourceTab | null {
  const parsed = firstPrompt ? parseContinuationPrompt(firstPrompt) : null;
  if (!parsed?.tabId || shown.has(parsed.tabId) || (parsed.sessionId !== null && parsed.sessionId !== sessionId)) return null;
  const open = tabs.find((tab) => tab.id === parsed.tabId);
  if (open) return open;
  return parsed.sessionId && parsed.originalProvider ? { id: parsed.tabId, harness: parsed.originalProvider } : null;
}

interface Props {
  /** The session the tabs belong to, as the handoff names it. */
  sessionId: string;
  /** Where the tabs' saved events are read from. */
  logSessionId: string;
  tabs: readonly TabEntry[];
  currentTabId: string;
  /** The current conversation's first message: a handoff names the tab it continues. */
  firstPrompt: string | undefined;
  cwd?: string;
  webLinksOnly?: boolean;
  /** The session runs elsewhere: its files and pictures are not this computer's. */
  remote?: boolean;
  /** Where a remote session's files are opened from, as its chat has them. */
  fileSourceKey?: string;
  fileRoot?: string;
  gitSourceKey?: string;
  /** Reads a tab's conversation where the session runs, and returns the cleanup. Absent, it is this computer's. */
  read?: (tabId: string) => (() => void) | void;
  /**
   * A switch that waits for the reader's next message: nothing is in this tab yet, so the line saying the
   * agent changed is drawn here, after what was said before.
   */
  waitingFor?: { agent: string; model?: string | null };
}

/**
 * After the agent is switched, the conversation goes on in a new tab of the session. What was said before
 * is drawn above it, oldest first, as the chat drew it then, read-only: each earlier switch reads as one
 * line, as it did, so the session reads as one conversation across agents. Only the chain of handoffs that
 * led here is followed, never another conversation that happens to share the session.
 */
export function EarlierConversation({ sessionId, logSessionId, tabs, currentTabId, firstPrompt, waitingFor, ...rest }: Props) {
  const source = handoffSource(firstPrompt, sessionId, tabs, new Set([currentTabId]));
  const handoff = waitingFor && firstPrompt ? parseContinuationPrompt(firstPrompt) : null;
  // A new session forked from another chat has nothing of it here to draw, only the line naming it.
  if (!source && !handoff) return null;
  return (
    <section data-testid="earlier-conversation" aria-label="Earlier in this conversation" className="flex flex-col">
      {source && <EarlierTab tab={source} shown={[currentTabId, source.id]} sessionId={sessionId} logSessionId={logSessionId} tabs={tabs} {...rest} />}
      {waitingFor && handoff && (
        <div data-testid="switch-waiting" className="my-3">
          <ProviderSwitchMarker
            from={handoff.originalProvider}
            conversation={handoff.conversation}
            source={{ sessionId: handoff.sessionId, tabId: handoff.tabId }}
            to={waitingFor.agent}
            model={waitingFor.model}
          />
        </div>
      )}
    </section>
  );
}

function EarlierTab({ tab, shown, sessionId, logSessionId, tabs, ...rest }: { tab: SourceTab; shown: string[] } & Omit<Props, "currentTabId" | "firstPrompt" | "waitingFor">) {
  const { cwd, webLinksOnly, remote = false, fileSourceKey, fileRoot, gitSourceKey, read } = rest;
  const log = useTabLog(logSessionId, tab.id);
  const [visibleCount, setVisibleCount] = useState(EARLIER_INITIAL_TURNS);
  useEffect(() => {
    setVisibleCount(EARLIER_INITIAL_TURNS);
  }, [logSessionId, tab.id]);
  useEffect(() => {
    // Load only the newest tail page on mount so switching back to a handed-off
    // session never drains hundreds of older pages before the reader scrolls up.
    if (read) return read(tab.id) ?? undefined;
    void loadTab(logSessionId, tab.id).catch(() => {});
  }, [logSessionId, read, tab.id]);
  const view = useConversationView(log, undefined);
  const transcript = view.transcript(false);
  const turns = useMemo(() => (remote ? transcript.turns.map(sanitizeRemoteTurn) : transcript.turns), [remote, transcript.turns]);
  const hiddenCount = Math.max(0, turns.length - visibleCount);
  const visibleTurns = useMemo(
    () => (hiddenCount > 0 ? turns.slice(hiddenCount) : turns),
    [turns, hiddenCount],
  );
  const agent = useMemo(() => ({ id: tab.harness, name: agentName(tab.harness) }), [tab.harness]);
  const canLoadMoreFromDisk = !remote && Boolean(log.hasMoreOlder);
  const hasEarlier = hiddenCount > 0 || canLoadMoreFromDisk;
  // Only walk back to an even earlier hop once the start of this predecessor tab is in view.
  const before = !hasEarlier && shown.length <= MAX_SWITCHES ? handoffSource(transcript.turns[0]?.prompt?.text, sessionId, tabs, new Set(shown)) : null;

  const handleLoadEarlier = () => {
    if (hiddenCount > 0) {
      setVisibleCount((count) => count + EARLIER_REVEAL_STEP);
      return;
    }
    if (canLoadMoreFromDisk) {
      setVisibleCount((count) => count + EARLIER_REVEAL_STEP);
      void loadOlderTabEvents(logSessionId, tab.id);
    }
  };

  const handleRetryOlder = () => {
    if (!canLoadMoreFromDisk) return;
    setVisibleCount((count) => Math.max(count, turns.length) + EARLIER_REVEAL_STEP);
    void loadOlderTabEvents(logSessionId, tab.id);
  };

  return (
    <>
      {before && <EarlierTab tab={before} shown={[...shown, before.id]} sessionId={sessionId} logSessionId={logSessionId} tabs={tabs} {...rest} />}
      {!remote && hiddenCount === 0 && log.loadingOlder ? (
        <div role="status" data-testid="earlier-load-more-loading" className="mb-4 flex items-center justify-center gap-1.5 text-xs text-faint">
          <ProcessingMark tone="current" decorative className="size-3" />
          Loading earlier messages…
        </div>
      ) : !remote && hiddenCount === 0 && log.olderLoadError ? (
        <div role="alert" data-testid="earlier-load-more-error" className="mb-4 flex items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-foreground">
          <span className="flex min-w-0 items-center gap-1.5">
            <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
            <span className="truncate">Couldn't load earlier messages. Try again.</span>
          </span>
          <Button variant="secondary" size="xs" className="shrink-0" onClick={handleRetryOlder}>Retry</Button>
        </div>
      ) : hasEarlier ? (
        <div className="mb-4 flex justify-center" data-testid="earlier-load-more">
          <Button variant="ghost" size="xs" className="text-muted-foreground hover:text-foreground" onClick={handleLoadEarlier}>
            Load earlier messages
          </Button>
        </div>
      ) : null}
      {visibleTurns.map((turn) => (
        <TurnBlock
          key={`${tab.id}:${turn.key}`}
          turn={turn}
          sessionId={logSessionId}
          linkSessionId={sessionId}
          tabId={tab.id}
          cwd={cwd}
          fileSourceKey={fileSourceKey}
          fileRoot={fileRoot}
          gitSourceKey={gitSourceKey}
          stream={NO_STREAM}
          working={false}
          agent={agent}
          webLinksOnly={webLinksOnly}
        />
      ))}
    </>
  );
}
