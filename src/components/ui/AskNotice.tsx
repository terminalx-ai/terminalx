import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import { MessageCircleQuestion } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { askChoices, askClamp, askOpens, askSubject, askTitle, openAskKey, sendAnswer, useOpenWait, type AskChoice } from "@/components/dashboard/askInPlace";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { showError } from "@/lib/errorToasts";
import { dismissNotice, holdNotice, openNotice, releaseNotice, type Notice } from "@/lib/notify";
import { answeredTo, busyWith, clearSupersededAnswer, LATE_WORDS, UNKNOWN_WORDS, useAnsweredTo } from "@/lib/requestAnswers";
import type { SessionEntry } from "@/types/session";

/**
 * How long a request must have stood still under the pointer before it takes an answer. A notice comes by itself, and a
 * press that was meant for what was there a moment ago must not allow anything.
 */
export const ANSWER_AFTER_MS = 600;

const LATE = "That answer came too late";

/** How often the card looks whether it is still where it was. */
const LOOK_EVERY_MS = 100;

/**
 * Where the card is, or null while any of it is out of sight: behind the front card of the deck, or cut off by the
 * deck's own scrolling or the window. What cannot be read whole cannot be answered. A window without the focus is not
 * being read either: the click that brings it to the front presses what lies under it.
 */
function inFullView(card: HTMLElement): string | null {
  if (!document.hasFocus()) return null;
  const deck = card.closest<HTMLElement>("[data-notice-stack]");
  if (deck?.dataset.noticeStackState === "collapsed" && card.dataset.noticeDepth !== "0") return null;
  const at = card.getBoundingClientRect();
  const edge = deck?.getBoundingClientRect();
  const top = Math.max(0, edge?.top ?? 0);
  const bottom = Math.min(window.innerHeight, edge?.bottom ?? window.innerHeight);
  if (at.top < top - 1 || at.bottom > bottom + 1) return null;
  return [at.left, at.top, at.width, at.height].map(Math.round).join(" ");
}

/**
 * Whether a request may be answered now: shown whole, in one place, for `ANSWER_AFTER_MS`. Its place is looked at again
 * at the very press, so that a card which moved or came to the front a moment ago does not take it.
 */
function useStoodStill(card: RefObject<HTMLElement | null>, requestId: string | null): { settled: boolean; ready: () => boolean } {
  const [settledFor, setSettledFor] = useState<string | null>(null);
  const seen = useRef<{ requestId: string; place: string | null; since: number } | null>(null);
  const look = useCallback(() => {
    const frame = card.current?.closest<HTMLElement>("[data-ask-notice]");
    if (!requestId || !frame) return false;
    const place = inFullView(frame);
    const before = seen.current;
    if (place === null || before?.requestId !== requestId || before.place !== place) seen.current = { requestId, place, since: Date.now() };
    return place !== null && Date.now() - seen.current!.since >= ANSWER_AFTER_MS;
  }, [card, requestId]);
  useEffect(() => {
    if (!requestId) return;
    const check = () => setSettledFor(look() ? requestId : null);
    check();
    const timer = window.setInterval(check, LOOK_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [look, requestId]);
  return { settled: requestId !== null && settledFor === requestId, ready: look };
}

/**
 * An agent in another chat needs an answer: what it asks, and the answers, without leaving this page. What Overview
 * cannot show whole on a row is not answered here either, it opens the chat. It stays until it is answered, here or
 * elsewhere, or closed. It never takes the focus.
 */
export function AskNotice({ notice, session, onScreen }: { notice: Notice; session: SessionEntry | undefined; onScreen: boolean }) {
  const tab = session?.tabs.find((candidate) => candidate.id === notice.tabId);
  const { ask: open, terminal } = useOpenWait(session && tab ? { id: session.id, cwd: session.cwd, tabs: [tab] } : null);
  const requestId = open?.ask.requestId ?? null;
  const openSeq = open?.ask.seq;
  const requestToken = requestId !== null ? `${requestId}:${openSeq ?? ""}` : null;
  const [sending, setSending] = useState<{ token: string; choice: string; sent?: true } | null>(null);
  const [failed, setFailed] = useState<{ token: string; why: string } | null>(null);
  const [lateFor, setLateFor] = useState<string | null>(null);
  const place = useRef<HTMLSpanElement>(null);
  const { settled, ready } = useStoodStill(place, requestToken);
  /** Whether the press now under way began while this request could be answered. Null: a press with no beginning, by assistive technology. */
  const began = useRef<boolean | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const waiting = !!open || !!terminal;
  // Once a request was shown, this notice has nothing else to say: it does not go back to "needs attention".
  const shown = useRef<string | null>(null);
  if (waiting) shown.current = notice.id;
  // Clear any older answer recorded before a restarted provider reused this request id at a newer seq.
  const openKey = open ? openAskKey(open) : null;
  useEffect(() => {
    if (openKey !== null && openSeq !== undefined) clearSupersededAnswer(openKey, openSeq);
  }, [openKey, openSeq]);
  // An answer given in another place, on Home or in Overview, is under way here as well.
  const answered = useAnsweredTo(openKey, openSeq);
  const busy = sending?.choice ?? busyWith(answered);
  const underWay = busy !== null;
  const late = lateFor !== null;
  const closed = answered?.state === "unknown" ? UNKNOWN_WORDS : answered?.state === "late" || (lateFor !== null && lateFor === requestToken) ? LATE_WORDS : null;
  useEffect(() => {
    // The reader went to the chat by another way: the question is in front of them there.
    if (onScreen) { dismissNotice(notice.id); return; }
    if (waiting) holdNotice(notice.id);
    else if (late) releaseNotice(notice.id);
    else if (notice.stays && !underWay) {
      // Answered in the chat, on the phone or in another window. Still waiting without a request: its log is being read.
      if (tab && tabNeedsPerson(tab)) releaseNotice(notice.id);
      else dismissNotice(notice.id);
    }
  }, [onScreen, waiting, late, underWay, notice.id, notice.stays, tab?.status]);

  const send = (choice: AskChoice) => {
    const started = began.current;
    began.current = null;
    if (!open || closed || underWay || started === false || !ready()) return;
    const token = `${open.ask.requestId}:${open.ask.seq ?? ""}`;
    setSending({ token, choice: choice.id });
    setFailed(null);
    setLateFor(null);
    sendAnswer(open, choice).then(
      (outcome) => {
        if (!mounted.current) {
          // A dialog took the notices away meanwhile. What became of the answer is said over it.
          if (outcome === "already_answered") showError("The request was already closed, so your answer was not used", undefined, { title: LATE, key: `ask-late:${notice.tabId}`, tone: "warning", copy: false });
          return;
        }
        setLateFor(outcome === "already_answered" ? token : null);
        // Sent, its buttons stay busy until the log says that the request is closed.
        setSending(outcome === "sent" ? { token, choice: choice.id, sent: true } : null);
      },
      (cause: unknown) => {
        if (!mounted.current) { showError(answeredTo(openAskKey(open), open.ask.seq)?.state === "unknown" ? UNKNOWN_WORDS : "Your answer was not sent", cause, { key: `ask-failed:${notice.tabId}` }); return; }
        setFailed({ token, why: errorMessage(cause) });
        setSending(null);
      },
    );
  };
  useEffect(() => {
    // The request that was answered is gone from the log: the next one, if there is one, starts clean. While the answer
    // is still on its way it may yet come back as too late, so that is waited for.
    if (sending?.sent && sending.token !== requestToken) setSending(null);
  }, [sending, requestToken]);

  const harness = tab?.harness ?? notice.harness;
  const chat = session?.title?.trim();
  const from = open?.ask.agentType?.trim() || open?.ask.agentId?.trim();
  const mark = harness ? <AgentMark id={harness} className="me-1.5 inline-block size-3.5 align-[-2px]" /> : null;
  const card = { icon: MessageCircleQuestion, tone: "attention" as const, onDismiss: () => dismissNotice(notice.id) };

  if (!waiting && late) {
    return <CornerNotice {...card} data-ask-notice="late" title={LATE} actions={<Button size="sm" variant="ghost" onClick={() => openNotice(notice)}>Open chat</Button>}>
      {chat ? `${chat}: the` : "The"} request was already closed, so your answer was not used.
    </CornerNotice>;
  }
  // Answered, and on its way out.
  if (onScreen || (!waiting && (notice.stays || shown.current === notice.id))) return null;
  if (!waiting) {
    return <CornerNotice {...card} onOpen={() => openNotice(notice)} title={<span className="flex min-w-0 items-center">{mark}<span className="truncate">{notice.title}</span></span>}>
      <span className="block truncate">{notice.body}</span>
    </CornerNotice>;
  }

  const choices = open && !closed ? askChoices(open.ask) : null;
  const subject = open && askSubject(open.ask);
  const clamp = (lines: string) => (open && choices ? askClamp(open.ask, lines) : lines);
  const error = closed ?? (late ? LATE_WORDS : undefined) ?? (failed && failed.token === requestToken ? `Not sent. Try again, or open the chat. ${failed.why}` : undefined);
  return (
    <CornerNotice {...card} data-ask-notice={choices ? "answer" : "open"} error={error}
      title={<span className={cn("block [overflow-wrap:anywhere]", clamp("line-clamp-3"))}>{mark}{open ? askTitle(open.ask) : terminal}</span>}
      actions={
        // A key that is held down answers nothing: it was pressed for something else.
        <div role="group" aria-label={open?.ask.kind === "questions" ? "Answers" : "Permission"} className="flex min-w-0 flex-wrap items-center gap-1.5"
          onPointerDownCapture={() => { began.current = ready(); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            if (event.repeat) event.preventDefault();
            else began.current = ready();
          }}>
          {choices?.map((choice, index) => (
            <Button key={`${requestId} ${choice.id}`} size="sm" variant={open?.ask.kind === "questions" || index > 0 ? "secondary" : "ghost"}
              busy={busy === choice.id} disabled={underWay && busy !== choice.id}
              // Not `disabled`: that would take the focus from whoever answers with the keyboard, each time a card comes.
              aria-disabled={!settled || undefined} onClick={() => send(choice)}>{choice.label}</Button>
          ))}
          <Button size="sm" variant={choices ? "ghost" : "secondary"} onClick={() => openNotice(notice)}>{choices ? "Open chat" : askOpens(open?.ask ?? null)}</Button>
        </div>
      }>
      <span ref={place} className="block truncate" title={chat}>{[chat, from && `from ${from}`].filter(Boolean).join(" · ")}</span>
      {subject && <code className={cn("mt-1 block whitespace-pre-wrap font-mono text-foreground [overflow-wrap:anywhere]", clamp("line-clamp-4"))}>{subject}</code>}
    </CornerNotice>
  );
}
