import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import { useState, type ReactNode } from "react";
import { EllipsisVertical } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { NeedsYou, Row, Rows, Section, StateWord, type NeedsYouItem } from "@/components/ui/page";
import { useMinute } from "@/lib/statusTime";
import type { SessionSummary } from "@/lib/api";
import { archiveWithUndo } from "@/lib/archiveNotices";
import { cn } from "@/lib/cn";
import { DONE_PAGE, type DashboardState } from "@/lib/dashboard";
import { answerOnce, useAnswered, type AnswerTo } from "@/lib/deskAnswer";
import { remoteAnswerBlocked, useRemoteAnswer, useRemoteAsk, type RemoteSession } from "@/lib/remoteWaits";
import { busyWith, LATE_WORDS, UNKNOWN_WORDS } from "@/lib/requestAnswers";
import { archiveSession } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { PairedMachine } from "@/types/machines";
import type { SessionEntry } from "@/types/session";
import { AskAnswers, askChoices, askClamp, askOpens, askSubject, askTitle, useOpenWait, type OpenAsk } from "./askInPlace";
import { branchFact, placeFact, sessionLine, stateFact, waitFact, waitingTabLabel, type OverviewSession } from "./sessionFacts";
import { TicketPlaceIcon } from "./TicketCard";
import { ticketEnd, ticketOver, ticketRepository, ticketTitle, type TicketView } from "./overviewTickets";

/**
 * The Overview as a list, in the order a person deals with it: what waits for them with the question itself, what is
 * being worked on, what is ready to look at, and the rest folded away. The board shows the same sessions side by side.
 */

export type OverviewEntry = { id: string; at: string } & ({ ticket: TicketView<OverviewSession>; session?: undefined } | { session: OverviewSession; ticket?: undefined });

export interface EntryContext {
  projectName: (session: OverviewSession) => string;
  machineOf: (session: OverviewSession) => PairedMachine | null;
  summaryOf: (id: string) => SessionSummary | undefined;
  ticketPlace: (view: TicketView<OverviewSession>) => string;
  ticketMachine: (view: TicketView<OverviewSession>) => PairedMachine | null;
  onOpen: (entry: OverviewEntry) => void;
  onDismiss: (view: TicketView<OverviewSession>) => void;
}

const isLocal = (session: OverviewSession): session is SessionEntry => !("kind" in session) || (session.kind !== "cloud" && session.kind !== "machine");
/** Its waiting tab's log is on this computer, so its question can be read and answered here. */
const localWaiting = (entry: OverviewEntry) => (entry.session && isLocal(entry.session) && entry.session.tabs.some((tab) => tabNeedsPerson(tab)) ? entry.session : null);
/** A remote (paired machine / SSH host or cloud VM) session with a waiting tab. */
const remoteWaiting = (entry: OverviewEntry): RemoteSession | null => (entry.session && !isLocal(entry.session) && entry.session.tabs.some((tab) => tabNeedsPerson(tab)) ? entry.session as RemoteSession : null);

function useOverviewWait(entry: OverviewEntry): { ask: OpenAsk | null; terminal: string | null; remote: RemoteSession | null } {
  const local = localWaiting(entry);
  const remote = remoteWaiting(entry);
  const here = useOpenWait(local);
  const there = useRemoteAsk(remote);
  if (here.ask) return { ask: here.ask, terminal: null, remote: null };
  if (there && remote) return { ask: there, terminal: null, remote };
  return { ask: null, terminal: here.terminal, remote };
}

/** "api · fix-login · Cloud · Tab", with only what there is. */
function Where({ entry, context, lead, showNeedWhere = false }: { entry: OverviewEntry; context: EntryContext; lead?: ReactNode; showNeedWhere?: boolean }) {
  const { session, ticket } = entry;
  const place = session ? placeFact(session, context.machineOf(session)) : { icon: <TicketPlaceIcon place={ticket.ticket.place} machine={context.ticketMachine(ticket)} className="size-3 shrink-0" />, label: context.ticketPlace(ticket), title: context.ticketPlace(ticket) };
  const branch = session ? branchFact(session) : null;
  const project = session ? context.projectName(session) : ticketRepository(ticket.ticket)?.split("/").at(-1);
  const tab = showNeedWhere && session ? waitingTabLabel(session) : null;
  const autopilot = showNeedWhere && session && !session.tabs.some((candidate) => tabNeedsPerson(candidate)) && session.pipeline?.group === "needs" ? "Autopilot" : null;
  const parts = [
    lead,
    project,
    branch && <span className="font-mono">{branch}</span>,
    place && <span title={place.title} className="inline-flex items-center gap-1 align-bottom">{place.icon}{place.label}</span>,
    tab && <span title={`Waiting in tab ${tab}`}>{tab}</span>,
    autopilot,
  ].filter(Boolean);
  return <>{parts.map((part, index) => <span key={index}>{index > 0 && <span aria-hidden className="text-faint"> · </span>}{part}</span>)}</>;
}

function Lead({ entry }: { entry: OverviewEntry }) {
  const harness = entry.session?.tabs[0]?.harness ?? entry.ticket?.session?.tabs[0]?.harness;
  return harness ? <AgentMark id={harness} decorative className="size-4" /> : null;
}

const nameOf = ({ session, ticket }: OverviewEntry) => session?.title ?? ticketTitle(ticket!.ticket);

function RemoteAskAnswers({ remote, open, onOpen }: { remote: RemoteSession; open: OpenAsk; onOpen: () => void }) {
  const { ask } = open;
  const choices = askChoices(ask);
  const blocked = remoteAnswerBlocked(remote);
  const to: AnswerTo = { at: "remote", session: remote, tabId: open.tabId, requestId: ask.requestId, seq: ask.seq };
  const here = useAnswered(to);
  const onItsWay = useRemoteAnswer(remote, ask.requestId);
  if (!choices || blocked) return <Button size="sm" variant="secondary" title={blocked ?? undefined} onClick={onOpen}>{askOpens(ask)}</Button>;
  const failed = onItsWay?.state === "failed" ? onItsWay.why : here?.state === "failed" ? here.why : null;
  const late = onItsWay?.state === "late" || (here?.state === "late" && !failed);
  const unknown = !late && (onItsWay?.state === "unknown" || here?.state === "unknown");
  const busy = busyWith(here) ?? (onItsWay?.state === "sent" ? "sent" : null);
  const closed = late || unknown;
  return (
    <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1" role="group" aria-label={ask.kind === "questions" ? "Answers" : "Permission"} title={failed ?? undefined}>
      {failed && <span role="alert" className="text-body text-destructive">Not sent. Try again, or open the session.</span>}
      {late && <span role="alert" className="text-body text-warning">{LATE_WORDS}</span>}
      {unknown && <span role="alert" className="text-body text-warning">{UNKNOWN_WORDS}</span>}
      {closed ? <Button size="sm" variant="secondary" onClick={onOpen}>Open</Button> : choices.map((choice, index) => (
        <Button key={choice.id} size="sm" variant={ask.kind === "questions" || index > 0 ? "secondary" : "ghost"} busy={busy === choice.id}
          disabled={busy !== null && busy !== choice.id} onClick={() => { if (busy === null) void answerOnce(to, choice, !!failed); }}>{choice.label}</Button>
      ))}
    </span>
  );
}

function NeedsTitle({ entry, context }: { entry: OverviewEntry; context: EntryContext }) {
  const { ask, terminal } = useOverviewWait(entry);
  const said = ask ? askTitle(ask.ask)
    : terminal ? terminal
    : entry.session ? sessionLine(entry.session, context.summaryOf(entry.id))
    : entry.ticket.ticket.note ?? entry.ticket.headline.label;
  // What the person came to read: whole where it is answered on the row, else as far as three lines go.
  return <span className={cn("block whitespace-normal [overflow-wrap:anywhere]", ask ? askClamp(ask.ask, "line-clamp-3") : "line-clamp-3")}>{said ?? (entry.session ? waitFact(entry.session) : "Waiting for you")}</span>;
}

function NeedsDetail({ entry, onOpen }: { entry: OverviewEntry; onOpen: () => void }) {
  const { ask, remote } = useOverviewWait(entry);
  // A question's answers go under it, where there is room for their words; a yes or no stays at the end of the row.
  if (ask?.ask.kind === "questions" && askChoices(ask.ask)) {
    return <div className="ms-7">{remote ? <RemoteAskAnswers remote={remote} open={ask} onOpen={onOpen} /> : <AskAnswers open={ask} onOpen={onOpen} />}</div>;
  }
  const subject = ask && askSubject(ask.ask);
  return subject ? <code className={cn("ms-7 whitespace-pre-wrap font-mono text-code text-muted-foreground [overflow-wrap:anywhere]", askClamp(ask.ask, "line-clamp-4"))} title={subject}>{subject}</code> : null;
}

function NeedsActions({ entry, context }: { entry: OverviewEntry; context: EntryContext }) {
  const { ask, remote } = useOverviewWait(entry);
  const open = () => context.onOpen(entry);
  if (ask) {
    if (ask.ask.kind === "questions" && askChoices(ask.ask)) return null;
    return remote ? <RemoteAskAnswers remote={remote} open={ask} onOpen={open} /> : <AskAnswers open={ask} onOpen={open} />;
  }
  return <>
    {entry.ticket?.ticket.unfinished && <Button size="sm" variant="ghost" aria-label={`Dismiss ${nameOf(entry)}`} title="It leaves Needs you. Nothing changes on GitHub or on the machine." onClick={() => context.onDismiss(entry.ticket)}>Dismiss</Button>}
    <Button size="sm" variant="secondary" aria-label={`Open ${nameOf(entry)}`} onClick={open}>Open</Button>
  </>;
}

function EntryRow({ entry, context, quiet }: { entry: OverviewEntry; context: EntryContext; quiet?: boolean }) {
  useMinute();
  const { session, ticket } = entry;
  const state = session ? stateFact(session) : ticketState(ticket);
  const line = session ? sessionLine(session, context.summaryOf(entry.id)) : ticket.ticket.note;
  return (
    <Row
      data-row={entry.id}
      data-testid={ticket ? "ticket-row" : undefined}
      lead={<Lead entry={entry} />}
      title={nameOf(entry)}
      note={<Where entry={entry} context={context} lead={!quiet && line?.replace(/\.$/, "")} />}
      state={state && <StateWord tone={state.tone} live={state.live}>{state.label}</StateWord>}
      meta={<time dateTime={entry.at} title={new Date(entry.at).toLocaleString()}>{relativeTime(entry.at)}</time>}
      onOpen={() => context.onOpen(entry)}
      actions={session && isLocal(session) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={`More for ${session.title}`}><EllipsisVertical /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => context.onOpen(entry)}>Open</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void (session.archived ? archiveSession(session.id, false) : archiveWithUndo(session.id)).catch(() => {})}>{session.archived ? "Unarchive" : "Archive"}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    />
  );
}

function ticketState(view: TicketView<OverviewSession>) {
  const { tone, label } = view.headline;
  return {
    tone: ({ add: "done", warning: "attention", info: "working", merged: "done", faint: "neutral", failed: "failed" } as const)[tone],
    label: `${ticketOver(view.ticket) ? ticketEnd(view.ticket) : label}${view.ticket.pr ? ` · PR #${view.ticket.pr.number}` : ""}`,
    live: tone === "info",
  };
}

/** The rows of one part, a page at a time. */
function EntryRows({ label, entries, context, quiet }: { label: string; entries: OverviewEntry[]; context: EntryContext; quiet?: boolean }) {
  const [limit, setLimit] = useState(DONE_PAGE);
  const left = entries.length - limit;
  return <>
    <Rows label={label}>{entries.slice(0, limit).map((entry) => <EntryRow key={entry.id} entry={entry} context={context} quiet={quiet} />)}</Rows>
    {left > 0 && <Button variant="ghost" size="sm" onClick={() => setLimit(limit + DONE_PAGE)}>Show {Math.min(DONE_PAGE, left)} more</Button>}
  </>;
}

export function OverviewList({ groups, context, narrowed }: {
  groups: { needs: OverviewEntry[]; working: OverviewEntry[]; review: OverviewEntry[]; rest: OverviewEntry[]; archived: OverviewEntry[] };
  context: EntryContext;
  /** Something is being looked for: what is found is not folded away. */
  narrowed: boolean;
}) {
  const { needs, working, review, rest, archived } = groups;
  const items = needs.map((entry): NeedsYouItem => ({
    id: entry.id,
    title: <NeedsTitle entry={entry} context={context} />,
    note: <Where entry={entry} context={context} lead={<span className="text-foreground">{nameOf(entry)}</span>} showNeedWhere />,
    lead: <Lead entry={entry} />,
    detail: <NeedsDetail entry={entry} onOpen={() => context.onOpen(entry)} />,
    openLabel: `Open ${nameOf(entry)}`,
    onOpen: () => context.onOpen(entry),
    actions: <NeedsActions entry={entry} context={context} />,
  }));
  // With nothing above it, the rest is what there is to see.
  const fold = !narrowed && needs.length + working.length + review.length > 0;
  return (
    <div className="flex flex-col gap-8">
      <NeedsYou items={items} limit={5} />
      {working.length > 0 && <Section title="Working" count={working.length}><EntryRows label="Working" entries={working} context={context} /></Section>}
      {review.length > 0 && <Section title="Ready to review" count={review.length}><EntryRows label="Ready to review" entries={review} context={context} /></Section>}
      {rest.length > 0 && <Section key={String(fold)} title="Earlier" count={rest.length} fold={fold || undefined}><EntryRows label="Earlier" entries={rest} context={context} quiet /></Section>}
      {archived.length > 0 && <Section title="Archived" count={archived.length}><EntryRows label="Archived" entries={archived} context={context} quiet /></Section>}
    </div>
  );
}

const DOT: Record<DashboardState, string> = { needs: "bg-warning", working: "bg-info", done: "bg-add", "not-started": "bg-faint", archived: "bg-faint" };

/** A column of the board. With nothing in it, it keeps only its name, and leaves its room to the others. */
export function BoardColumn({ id, label, count, children }: { id: DashboardState; label: string; count: number; children: ReactNode }) {
  return (
    <section aria-label={label} data-empty={count === 0 || undefined} className={cn("flex min-w-0 flex-col @min-[860px]/page:min-h-0", count > 0 ? "@min-[860px]/page:min-w-52 @min-[860px]/page:flex-1" : "@max-[860px]/page:hidden @min-[860px]/page:shrink-0")}>
      <header className="flex h-7 shrink-0 items-center gap-1.5 px-1">
        <span aria-hidden className={cn("size-1.5 rounded-full", DOT[id])} />
        <span className={cn("whitespace-nowrap text-body font-medium", count ? "text-foreground" : "text-faint")}>{label}</span>
        {count > 0 && <span className="text-support tabular-nums text-faint">{count}</span>}
      </header>
      {count > 0 && <div className="-mx-1 flex flex-col gap-2 px-1 pb-1 scrollbar-thin @min-[860px]/page:min-h-0 @min-[860px]/page:flex-1 @min-[860px]/page:overflow-y-auto">{children}</div>}
    </section>
  );
}
