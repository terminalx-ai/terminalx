import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AgentMark } from "@/components/AgentMark";
import { BotAvatar } from "@/components/bots/BotAvatar";
import { askChoices, askClamp, askOpens, askSubject, askTitle, useOpenWait, type AskChoice, type RowAsk } from "@/components/dashboard/askInPlace";
import { ticketRepository, ticketTitle } from "@/components/dashboard/overviewTickets";
import { branchFact, placeFact, sessionLine, waitFact, waitingTabLabel, type OverviewSession } from "@/components/dashboard/sessionFacts";
import { TicketPlaceIcon } from "@/components/dashboard/TicketCard";
import { Button } from "@/components/ui/button";
import type { SessionSummary } from "@/lib/api";
import { DrawnTick } from "@/components/ui/CopySwap";
import { entryAsks, questionKey } from "@/lib/botItems";
import { isCloudDashboardSession } from "@/lib/cloudDashboard";
import { cn } from "@/lib/cn";
import type { DeskThing } from "@/lib/desk";
import { answerOnce, useAnswered, type AnswerTo } from "@/lib/deskAnswer";
import { openThing, openToSaySomethingElse } from "@/lib/deskOpen";
import { isMachineDashboardSession } from "@/lib/machineDashboard";
import { capAt, dollarsText, estimateText } from "@/lib/orchestration";
import { remoteAnswerBlocked, useRemoteAnswer, useRemoteAsk, type RemoteSession } from "@/lib/remoteWaits";
import { LATE_WORDS, UNKNOWN_WORDS } from "@/lib/requestAnswers";
import { dismissTicket } from "@/lib/tickets";
import type { PairedMachine } from "@/types/machines";
import type { SessionEntry } from "@/types/session";
import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import type { TicketPlace } from "@terminalx/portable/tickets";

/** What the rows of the desk have to be told from outside. */
export interface DeskContext {
  /** The bot whose chat it is; null for any other session. */
  botName: (session: OverviewSession) => string | null;
  projectName: (session: OverviewSession) => string;
  machineOf: (id: string) => PairedMachine | null;
  placeName: (place: TicketPlace) => string;
  summaryOf: (id: string) => SessionSummary | undefined;
  now: number;
}

const isLocal = (session: OverviewSession): session is SessionEntry => !isCloudDashboardSession(session) && !isMachineDashboardSession(session);

/** "4 min", "2 h", "3 days": how long it has waited. */
export function waitText(since: number | null, now: number): string | null {
  if (since === null) return null;
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

/** A bot's question in the shape of an agent's, so that one rule decides what a row may answer. */
function botAsk(thing: DeskThing): RowAsk | null {
  if (thing.source !== "bot") return null;
  const { entry } = thing;
  if (entry.kind === "item") {
    const { question } = entry.item;
    // What an answer sets off, a run or a merge, has more to it than its words: that is read where all of it is.
    if (!question || question.purpose) return null;
    return { requestId: questionKey(question), toolUseId: "", seq: 0, kind: "questions", questions: [{ question: question.text, header: "", multiSelect: false, freeText: true, options: question.answers.map((label) => ({ label })) }] } as RowAsk;
  }
  return null;
}

interface Wait {
  ask: RowAsk | null;
  /** What is asked, where it is not a request the row can read. */
  said: string | null;
  to: AnswerTo | null;
  /** Why no answer is taken here though the request can be read. */
  blocked: string | null;
  remote: RemoteSession | null;
}

/**
 * What the thing asks, read from where it is kept, and where an answer goes. Only a row that is on screen reads, and one
 * that is a single line does not read a chat elsewhere: following one brings all of it over, for words nobody asked to see.
 */
function useWait(thing: DeskThing, gone: boolean, folded: boolean): Wait {
  const session = thing.source === "chat" && !gone ? thing.session : null;
  const local = session && isLocal(session) ? session : null;
  const remote = session && !isLocal(session) ? session as RemoteSession : null;
  const here = useOpenWait(local);
  const there = useRemoteAsk(folded ? null : remote);
  const bot = useMemo(() => botAsk(thing), [thing]);
  if (thing.source === "bot") {
    const { entry } = thing;
    return { ask: bot, said: entryAsks(entry, thing.bot.name), to: bot && entry.kind === "item" ? { at: "bot", botId: thing.bot.id, number: entry.item.number, requestId: bot.requestId } : null, blocked: null, remote: null };
  }
  if (here.ask) return { ask: here.ask.ask, said: null, to: { at: "here", sessionId: here.ask.sessionId, tabId: here.ask.tabId, requestId: here.ask.ask.requestId, seq: here.ask.ask.seq }, blocked: null, remote: null };
  if (there && remote) return { ask: there.ask, said: null, to: { at: "remote", session: remote, tabId: there.tabId, requestId: there.ask.requestId, seq: there.ask.seq }, blocked: remoteAnswerBlocked(remote), remote };
  return { ask: null, said: here.terminal, to: null, blocked: null, remote: null };
}

/** What a run's plan comes to, for whoever is asked to approve it. */
function planLine(thing: Extract<DeskThing, { source: "run" }>): string {
  const { run } = thing;
  const dollars = capAt(run.budget.dollars);
  return [
    `${run.pieces.length} ${run.pieces.length === 1 ? "piece" : "pieces"}`,
    run.limits && `${run.limits.workers} ${run.limits.workers === 1 ? "agent" : "agents"} at once`,
    estimateText(run.estimate) && `about ${estimateText(run.estimate)}`,
    dollars !== null && `at most ${dollarsText(dollars)}`,
  ].filter(Boolean).join(", ");
}

/** The general words for a thing whose own cannot be read, and never empty ones. */
function generalWords(thing: DeskThing, context: DeskContext): string {
  if (thing.source === "chat") return sessionLine(thing.session, context.summaryOf(thing.session.id)) ?? waitFact(thing.session);
  if (thing.source === "ticket") return thing.view.ticket.note ?? thing.view.headline.label;
  if (thing.source === "run") return thing.run.state === "awaitingApproval" ? `Approve the plan: ${thing.run.goal}` : thing.need.text;
  return `${thing.bot.name} asks a question`;
}

function nameOf(thing: DeskThing): string {
  if (thing.source === "chat") return thing.session.title;
  if (thing.source === "ticket") return ticketTitle(thing.view.ticket);
  if (thing.source === "run") return thing.lead.title;
  return thing.entry.kind === "item" ? thing.entry.item.title : thing.entry.sessionTitle || "A chat";
}

/** "storefront · fix-cart · build-01 · Tab": with only what there is. */
export function Whereabouts({ session, context }: { session: OverviewSession; context: DeskContext }) {
  const place = placeFact(session, isMachineDashboardSession(session) ? context.machineOf(session.machineId) : null);
  const branch = branchFact(session);
  const tab = waitingTabLabel(session);
  const autopilot = !session.tabs.some((candidate) => tabNeedsPerson(candidate)) && session.pipeline?.group === "needs" ? "Autopilot" : null;
  return <Parts parts={[
    context.projectName(session),
    branch && <span className="font-mono">{branch}</span>,
    place && <span title={place.title} className="inline-flex items-center gap-1 align-bottom">{place.icon}{place.label}</span>,
    tab && <span title={`Waiting in tab ${tab}`}>{tab}</span>,
    autopilot,
  ]} />;
}

function Parts({ parts }: { parts: ReactNode[] }) {
  return <>{parts.filter(Boolean).map((part, index) => <span key={index}><span aria-hidden className="text-faint"> · </span>{part}</span>)}</>;
}

function Where({ thing, context }: { thing: DeskThing; context: DeskContext }) {
  if (thing.source === "chat") return <Whereabouts session={thing.session} context={context} />;
  if (thing.source === "run") return <Parts parts={[context.projectName(thing.lead), "Run"]} />;
  if (thing.source === "bot") return <Parts parts={[thing.bot.name, thing.entry.kind === "item" && `#${thing.entry.item.number}`]} />;
  const { ticket } = thing.view;
  return <Parts parts={[ticketRepository(ticket)?.split("/").at(-1), <span className="inline-flex items-center gap-1 align-bottom"><TicketPlaceIcon place={ticket.place} machine={ticket.place.kind === "machine" ? context.machineOf(ticket.place.id) : null} className="size-3 shrink-0" />{context.placeName(ticket.place)}</span>]} />;
}

function Lead({ thing }: { thing: DeskThing }) {
  if (thing.source === "bot") return <BotAvatar botId={thing.bot.id} roleTemplateId={thing.bot.roleTemplateId} size="xs" className="[&>*]:size-4!" />;
  const harness = thing.source === "chat" ? (thing.session.tabs.find((tab) => tabNeedsPerson(tab)) ?? thing.session.tabs[0])?.harness
    : thing.source === "run" ? thing.lead.tabs[0]?.harness : thing.view.session?.tabs[0]?.harness;
  return harness ? <AgentMark id={harness} decorative className="size-4" /> : null;
}

/** What the button that opens it is for. */
function opensFor(thing: DeskThing, ask: RowAsk | null): string {
  if (thing.source === "run") return thing.run.state === "awaitingApproval" ? "Read the plan" : "Open the run";
  if (thing.source === "bot") return thing.kind === "plan" ? "Read the plan" : thing.entry.kind === "permission" ? "Review" : "Answer";
  if (thing.kind === "plan") return "Read the plan";
  return askOpens(ask);
}

/**
 * One thing that waits: whose it is, what it asks in its own words, and the answers it can take here. `goneAt`: it is
 * settled, and stands here without its buttons until nothing can be pressed by mistake.
 */
export function DeskRow({ thing, goneAt, closing = false, folded = false, unfolded = false, context, still, moved, onUnfold, onSettled }: {
  thing: DeskThing;
  goneAt: number | null;
  /** It is settled and closes its height now. */
  closing?: boolean;
  /** One line that only says what waits: an answer is given where all of it is on the page, so a press unfolds it first. */
  folded?: boolean;
  /** It was such a line, and somebody pressed it. */
  unfolded?: boolean;
  context: DeskContext;
  /** Whether the list has stood still long enough for a press to be meant for what is under it. */
  still: () => boolean;
  moved: () => void;
  onUnfold?: () => void;
  /** It takes no more answers, and the keyboard was in it. */
  onSettled: () => void;
}) {
  const gone = goneAt !== null;
  const row = useRef<HTMLLIElement>(null);
  const wait = useWait(thing, gone, folded);
  // What the row last said stands while it leaves: an empty row in its place would say nothing about what was settled.
  const last = useRef(wait);
  if (!gone) last.current = wait;
  const { ask, said, to, blocked, remote } = gone ? last.current : wait;
  const requestId = ask?.requestId ?? null;
  const here = useAnswered(to);
  const onItsWay = useRemoteAnswer(remote, requestId);
  // An answer that left here may still be refused by the VM, and one given in the session's own view shows here too.
  const failed = onItsWay?.state === "failed" ? onItsWay.why : here?.state === "failed" ? here.why : null;
  const late = onItsWay?.state === "late" || (here?.state === "late" && !failed);
  const unknown = !late && (onItsWay?.state === "unknown" || here?.state === "unknown");
  const sending = here?.state === "sending" ? here.choice : null;
  const sent = !failed && !late && !unknown && !sending && (here?.state === "sent" || onItsWay?.state === "sent");
  const choices = useMemo(() => (ask && to ? askChoices(ask) : null), [ask, to]);
  const offered = choices && !blocked && !gone && !sent && !late && !unknown ? choices : null;
  const [nudge, setNudge] = useState(false);

  // Another request of the same chat is another thing under the same pointer.
  useLayoutEffect(moved, [requestId, moved]);
  useEffect(() => setNudge(false), [requestId]);
  // It keeps the height it had, so that the rows below stay where they are while it says that it was answered.
  const height = useRef<number>(0);
  useLayoutEffect(() => { if (!gone && !sent && !late && row.current) height.current = row.current.offsetHeight; });

  // Settled elsewhere while the keyboard was here: its buttons go, and the focus must not go with them.
  const settle = useRef(onSettled);
  settle.current = onSettled;
  useLayoutEffect(() => { if (gone && row.current?.contains(document.activeElement)) settle.current(); }, [gone]);

  /** Whether the press now under way began while the row stood still. Null: a press with no beginning, by assistive technology or the keyboard. */
  const began = useRef<boolean | null>(null);
  const send = (choice: AskChoice, byKey: boolean) => {
    const started = began.current;
    began.current = null;
    if (!to || sending) return;
    if (started === false) { setNudge(true); return; }
    setNudge(false);
    void answerOnce(to, choice, !!failed).then((arrived) => { if (arrived && byKey) onSettled(); });
  };
  const notHeld = (event: KeyboardEvent) => { if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault(); };

  const title = ask ? askTitle(ask) : said ?? generalWords(thing, context);
  const subject = ask && askSubject(ask);
  const clamp = (lines: string) => (ask && offered ? askClamp(ask, lines) : lines);
  const name = nameOf(thing);
  const bot = thing.source === "chat" ? context.botName(thing.session) : null;
  /** The name where the whereabouts, which name a bot too, do not stand beside it. The bot goes first: a long title is cut at its end. */
  const named = bot ? `${bot} · ${name}` : name;
  const waited = waitText(thing.since, context.now);
  const recommended = thing.source === "bot" && thing.entry.kind === "item" ? thing.entry.item.question?.recommended : undefined;
  const settled = gone || sent || late;
  const outcome = late ? LATE_WORDS : here?.state === "sent" ? `Sent: ${here.label}` : sent ? "An answer is on its way" : gone ? "No longer waiting" : null;
  const allows = ask?.kind === "permission" && !!subject;
  const free = ask?.kind === "questions" && (thing.source === "bot" || !!ask.questions?.[0]?.freeText);
  const plan = thing.source === "run" && thing.run.state === "awaitingApproval" ? planLine(thing) : null;

  // Its place is kept by the row around it, which closes over it in the end.
  const frame = cn("tx-row group/row relative grid min-w-0 border-t border-hairline transition-[grid-template-rows,opacity] duration-[180ms] ease-(--ease-out-strong) first:border-t-0 motion-reduce:transition-none", closing ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]");

  if (folded && !gone && !settled) {
    return (
      <li ref={row} data-desk-row={thing.id} data-state="waits" data-folded="" className={frame}>
        <button type="button" data-desk-open aria-expanded={false} aria-label={`${named}: ${title}`} onClick={onUnfold}
          className="tx-pressable -mx-2 flex h-9 min-w-0 items-center gap-3 rounded-lg px-2 text-start text-body text-muted-foreground outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45">
          <span aria-hidden className="flex h-4 w-4 shrink-0 items-center justify-center"><Lead thing={thing} /></span>
          <span className="max-w-[40%] shrink-0 truncate font-medium text-foreground">{named}</span>
          <span className="min-w-0 flex-1 truncate">{subject ?? title}</span>
          {waited && <span className="shrink-0 text-faint tabular-nums">{waited}</span>}
        </button>
      </li>
    );
  }

  return (
    <li ref={row} data-desk-row={thing.id} data-state={settled ? "settled" : "waits"} className={frame}>
      <div className={cn("min-h-0 min-w-0", closing && "overflow-hidden")}>
      <div style={settled && height.current ? { minHeight: height.current } : undefined} className={cn("flex min-w-0 gap-3 py-3.5", unfolded && "tx-unfold")}>
        <span aria-hidden className="mt-px flex h-4 w-4 shrink-0 items-center justify-center"><Lead thing={thing} /></span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 items-baseline gap-3 text-support text-muted-foreground">
            <span className="min-w-0 flex-1 truncate" title={name}>{name}<Where thing={thing} context={context} /></span>
            {waited && !settled && <time dateTime={new Date(thing.since!).toISOString()} title={`Waiting since ${new Date(thing.since!).toLocaleString()}`} className="shrink-0 text-faint tabular-nums">{waited}</time>}
          </div>
          {/* What is allowed is louder than the words that ask for it: it is what has to be read. */}
          <button type="button" data-desk-open aria-label={`${named}: ${title}`} disabled={gone} onClick={() => openThing(thing)}
            className={cn("w-fit max-w-full rounded-md text-start outline-none [overflow-wrap:anywhere] hover:underline focus-visible:ring-2 focus-visible:ring-ring/45 disabled:no-underline", allows ? "text-body" : "text-body font-medium", settled || allows ? "text-muted-foreground" : "text-foreground", ask?.kind === "questions" && "whitespace-pre-wrap", clamp("line-clamp-3"))}>
            {title}
          </button>
          {subject && <code className={cn("whitespace-pre-wrap font-mono text-code [overflow-wrap:anywhere]", settled ? "text-muted-foreground" : "text-foreground", clamp("line-clamp-4"))}>{subject}</code>}
          {plan && <p className="text-support text-muted-foreground">{plan}</p>}
          {thing.source === "run" && thing.more > 0 && <p className="text-support text-muted-foreground">And {thing.more} more {thing.more === 1 ? "piece" : "pieces"} of this run</p>}
          <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-1.5">
            {settled ? <p role="status" className="flex items-center gap-1.5 text-support text-muted-foreground">{here?.state === "sent" && !late && <span className="text-success"><DrawnTick /></span>}{outcome}</p> : <>
              {offered && (
                <div role="group" aria-label={`${ask?.kind === "questions" ? "Answers" : "Permission"} for ${named}`} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
                  onPointerDownCapture={() => { began.current = still(); }} onKeyDown={(event) => { notHeld(event); began.current = null; }}>
                  {offered.map((choice, index) => (
                    // Keyed by the request too: the button of the next request is a new one, which the press on this one never reaches.
                    <Button key={`${requestId} ${choice.id}`} size="sm" variant={ask?.kind === "questions" || choice.id === "allow" ? "secondary" : "ghost"} busy={sending === choice.id}
                      disabled={sending !== null && sending !== choice.id} onClick={(event) => send(choice, event.detail === 0)} className="h-auto min-h-7 max-w-full whitespace-normal py-1 text-start">
                      {choice.label}{recommended === index && <span className="font-normal text-muted-foreground">recommended</span>}
                    </Button>
                  ))}
                </div>
              )}
              {thing.source === "ticket" && thing.view.ticket.unfinished && <Button size="sm" variant="ghost" title="It leaves Needs you. Nothing changes on GitHub or on the machine." onClick={() => dismissTicket(thing.view.ticket.id)}>Dismiss</Button>}
              {offered && free ? <Button size="sm" variant="ghost" onClick={() => openToSaySomethingElse(thing)}>Say something else</Button>
                // The words above open it as well: beside Allow and Deny it only comes when somebody is at the row. Its place is kept.
                : <Button size="sm" variant={offered ? "ghost" : "secondary"} title={blocked ?? undefined} onClick={() => openThing(thing)}
                  className={offered ? "opacity-0 transition-opacity duration-[90ms] group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100" : undefined}>{offered ? "Open" : opensFor(thing, ask)}</Button>}
              {unknown && <p role="status" className="w-full text-support text-muted-foreground">{UNKNOWN_WORDS}</p>}
              {failed && <p role="alert" className="w-full text-body text-destructive [overflow-wrap:anywhere]">Not sent: {failed.replace(/\.$/, "")}. Try again, or open it.</p>}
              {nudge && <p role="status" className="text-support text-muted-foreground">It moved as you pressed. Press again.</p>}
            </>}
          </div>
        </div>
      </div>
      </div>
    </li>
  );
}
