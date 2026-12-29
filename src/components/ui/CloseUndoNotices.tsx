import { useState } from "react";
import { Undo2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { errorMessage } from "@/lib/api";
import { dismissCloseUndo, holdCloseUndo, useCloseUndos, type CloseUndo } from "@/lib/closeUndo";
import { conversationTitle, useSessionStore } from "@/lib/sessions";
import { reopenClosedAgentTab } from "@/lib/tabActions";
import { tabLabel } from "@/lib/tabFront";
import { useTabState } from "@/lib/tabLayouts";

function UndoCard({ offer }: { offer: CloseUndo }) {
  const store = useSessionStore();
  const saved = useTabState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only what the backend kept can come back; a tab with nothing in it was not.
  const tabs = offer.tabs.filter((tab) => saved.closed.some((closed) => closed.sessionId === offer.sessionId && closed.tab.id === tab.id));
  const session = store.sessions.find((candidate) => candidate.id === offer.sessionId);
  // While its Undo runs, and once it failed, the notice stays: a tab on its way back is no longer listed as closed,
  // and one the backend no longer has is not either, but what went wrong must still be there to read.
  if ((!tabs.length && !busy && !error) || !session || session.archived) return null;
  const named = tabs.length ? tabs : offer.tabs;
  const agentName = (harness: string) => store.harnesses.find((candidate) => candidate.id === harness)?.name ?? harness;
  const one = named.length === 1;
  const undo = () => {
    // Not withdrawn by its timer while it runs: a failure must stay to be read.
    holdCloseUndo(offer.id);
    setBusy(true);
    setError(null);
    // In the order they stood, each on its own conversation; each one back withdraws itself from this offer.
    void tabs
      .reduce<Promise<void>>((done, tab) => done.then(() => reopenClosedAgentTab(offer.sessionId, tab.id)), Promise.resolve())
      .then(() => dismissCloseUndo(offer.id))
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <CornerNotice
      data-testid="close-undo"
      lead={<AgentMark id={named[0].harness} className="mt-0.5 size-4 shrink-0" />}
      title={one ? `Closed “${tabLabel(named[0], agentName)}”` : `Closed ${named.length} tabs`}
      error={error}
      busy={busy}
      onDismiss={() => dismissCloseUndo(offer.id)}
      actions={(tabs.length || busy) && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={undo}>
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Undo2 aria-hidden />} Undo
        </Button>
      )}
    >
      {one
        ? `The last tab running in ${conversationTitle(session)}: closing it stopped its agent. Undo reopens it on the same conversation.`
        : `The last tabs running in ${conversationTitle(session)}: closing them stopped their agents. Undo reopens them on the same conversations.`}
    </CornerNotice>
  );
}

/**
 * Undo for closing a session's last running tab (#721), bottom right: it
 * says the agent stopped, and Undo reopens the tab on the same conversation.
 * Mounted once by each window's shell.
 */
export function CloseUndoNotices() {
  const offers = useCloseUndos();
  if (!offers.length) return null;
  return (
    <>
      {offers.map((offer) => (
        <UndoCard key={offer.id} offer={offer} />
      ))}
    </>
  );
}
