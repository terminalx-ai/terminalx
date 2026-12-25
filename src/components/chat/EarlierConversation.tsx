import { useEffect, useMemo } from "react";
import { parseContinuationPrompt } from "@terminalx/portable/continuation";
import { agentName } from "@/components/AgentMark";
import { loadFullTab, useTabLog, type StreamBlock } from "@/lib/agentEvents";
import { buildTranscript } from "@/lib/transcript";
import type { TabEntry } from "@/types/session";
import { sanitizeRemoteTurn } from "./remoteTurn";
import { ProviderSwitchMarker, TurnBlock } from "./TurnBlock";

const NO_STREAM: StreamBlock[] = [];
/** How far back a chain of switches is followed. */
const MAX_SWITCHES = 12;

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
  useEffect(() => {
    // A tab never opened has not been read yet; load its full history so earlier turns and multi-hop handoffs stay intact.
    if (read) return read(tab.id) ?? undefined;
    void loadFullTab(logSessionId, tab.id).catch(() => {});
  }, [logSessionId, read, tab.id]);
  const transcript = useMemo(() => buildTranscript(log.events, false), [log.events]);
  const turns = useMemo(() => (remote ? transcript.turns.map(sanitizeRemoteTurn) : transcript.turns), [remote, transcript.turns]);
  const agent = useMemo(() => ({ id: tab.harness, name: agentName(tab.harness) }), [tab.harness]);
  const before = !log.hasMoreOlder && shown.length <= MAX_SWITCHES ? handoffSource(transcript.turns[0]?.prompt?.text, sessionId, tabs, new Set(shown)) : null;
  return (
    <>
      {before && <EarlierTab tab={before} shown={[...shown, before.id]} sessionId={sessionId} logSessionId={logSessionId} tabs={tabs} {...rest} />}
      {turns.map((turn) => (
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
