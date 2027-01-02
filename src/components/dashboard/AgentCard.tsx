import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import { useEffect, useRef, type ReactNode } from "react";
import { Archive, EllipsisVertical, PanelsTopLeft, Square } from "@/icons";
import { AgentMark, agentName as agentDisplayName } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { StateWord } from "@/components/ui/page";
import { useMinute } from "@/lib/statusTime";
import { agent, errorMessage, type SessionSummary } from "@/lib/api";
import { archiveWithUndo } from "@/lib/archiveNotices";
import type { CloudDashboardSession } from "@/lib/cloudDashboard";
import { cn } from "@/lib/cn";
import type { DashboardState } from "@/lib/dashboard";
import type { MachineDashboardSession } from "@/lib/machineDashboard";
import { sessionProjectName } from "@/lib/quickChats";
import { archiveSession, selectSession } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { PairedMachine } from "@/types/machines";
import type { Project, SessionEntry } from "@/types/session";
import type { PipelineSummary } from "@terminalx/portable/pipelineSummary";
import { AskAnswers, askClamp, askSubject, askTitle, useOpenWait, type OpenAsk } from "./askInPlace";
import { askingFor, IssuePill, PipelineChecks, PipelineLines } from "./AutopilotCard";
import { branchFact, placeFact, remoteWait, sessionLine, stateFact, waitFact, type OverviewSession } from "./sessionFacts";

/**
 * One session as a card on the board. It says what a person needs to leave it alone or to go to it: its title, the one
 * line on what it is doing or asking, and under that where the work is. A branch, a pull request and a state are there
 * only when there is one. A session that asks something is answered on the card.
 */

interface CardFrame {
  focused: boolean;
  tabbable?: boolean;
  focusSignal?: number;
  onFocus: () => void;
}

/** The keyboard cursor lives in the Overview; the card follows it into view and takes DOM focus on keyboard moves. */
export function useCardFocus(focused: boolean, focusSignal: number) {
  const card = useRef<HTMLElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focused) return;
    card.current?.scrollIntoView({ block: "nearest" });
    if (focusSignal > 0) title.current?.focus({ preventScroll: true });
  }, [focused, focusSignal]);
  return { card, title };
}

/** The card's material: a hairline that lights under the pointer. The title is the real button and covers the card. */
export const cardClass = "tx-work-card group relative flex shrink-0 cursor-default flex-col gap-1.5 rounded-xl p-3 text-start";
export const cardTitleClass = "line-clamp-2 min-w-0 flex-1 text-start text-body font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-xl";

export function AgentCard({ session, summary, column, project, agentName, answers = false, ...frame }: CardFrame & {
  session: SessionEntry & { pipeline?: PipelineSummary | null };
  summary?: SessionSummary;
  column: DashboardState;
  project?: Project;
  agentName: string;
  /** Read the open request and offer its answers. Off for the cards far down a long column, whose logs nobody is looking at. */
  answers?: boolean;
}) {
  const open = () => selectSession(session.id);
  const { ask, terminal } = useOpenWait(answers && column === "needs" ? session : null);
  const stoppable = session.tabs.filter((tab) => tab.status === "in_progress" || tab.status === "waiting");
  const stop = () => {
    for (const tab of stoppable) void agent.stop(session.id, tab.id).catch((cause) => console.error("stop failed", errorMessage(cause)));
  };
  return (
    <SessionCard {...frame} session={session} column={column} project={sessionProjectName(session, project)} line={terminal ?? sessionLine(session, summary)} agentName={agentName} ask={ask} onOpen={open} menu={<>
      {stoppable.length > 0 && <DropdownMenuItem onSelect={stop}><Square /> Stop</DropdownMenuItem>}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => void (session.archived ? archiveSession(session.id, false) : archiveWithUndo(session.id)).catch(() => {})}>
        <Archive /> {session.archived ? "Unarchive" : "Archive"}
      </DropdownMenuItem>
    </>} />
  );
}

/** A session in a cloud workspace. Its conversation is not on this computer, so the card says what it waits on. Opening it only looks: nothing wakes the workspace. */
export function CloudAgentCard({ session, column, agentName, onOpen, ...frame }: CardFrame & { session: CloudDashboardSession; column: DashboardState; agentName: string; onOpen: () => void }) {
  return <SessionCard {...frame} testId="cloud-agent-card" sessionKey={session.key} where={`in ${session.orgName} cloud`} session={session} column={column} project={session.projectName} line={sessionLine(session)} agentName={agentName} onOpen={onOpen} />;
}

/** A session on a paired machine (PRO-346), opened in that machine's view. */
export function MachineAgentCard({ session, machine, column, agentName, onOpen, ...frame }: CardFrame & { session: MachineDashboardSession; machine: PairedMachine | null; column: DashboardState; agentName: string; onOpen: () => void }) {
  return <SessionCard {...frame} testId="machine-agent-card" sessionKey={session.key} where={`on ${session.machineName}`} session={session} machine={machine} column={column} project={session.projectName} line={sessionLine(session)} agentName={agentName} onOpen={onOpen} />;
}

function SessionCard({ session, column, project, line, agentName, ask = null, machine = null, where, testId, sessionKey, menu, onOpen, focused, tabbable = focused, focusSignal = 0, onFocus }: CardFrame & {
  session: OverviewSession;
  column: DashboardState;
  project: string;
  line: string | null;
  agentName: string;
  ask?: OpenAsk | null;
  machine?: PairedMachine | null;
  where?: string;
  testId?: string;
  sessionKey?: string;
  menu?: ReactNode;
  onOpen: () => void;
}) {
  useMinute();
  const { card, title } = useCardFocus(focused, focusSignal);
  const harnesses = [...new Set(session.tabs.map((tab) => tab.harness))];
  const { pipeline: rawPipeline } = session;
  const works = !session.tabs.some((tab) => tabNeedsPerson(tab)) && session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
  const pipeline = works && rawPipeline?.group === "needs" ? null : rawPipeline;
  const issue = ((session as Pick<SessionEntry, "issue">).issue ?? pipeline?.issue) || null;
  const asking = pipeline ? askingFor(session as SessionEntry) : null;
  // Under Needs you the line above has said it already.
  const state = pipeline || column === "needs" ? null : stateFact(session);
  // A pull request names the work better than its branch, and there is room for one of them.
  const branch = state && / PR #\d/.test(state.label) ? null : branchFact(session);
  const place = placeFact(session, machine);
  const asleep = "stopped" in session && session.stopped && pipeline?.readAt ? ` Last read ${new Date(pipeline.readAt).toLocaleString()}.` : "";
  const press = () => { onFocus(); onOpen(); };
  const subject = ask && askSubject(ask.ask);
  return (
    <DropdownMenu>
      <article
        ref={card}
        data-testid={testId}
        data-session={sessionKey}
        onClick={(event) => { if (!(event.target instanceof Element && event.target.closest("button, a"))) press(); }}
        data-focused={focused}
        className={cardClass}
      >
        <div className="flex min-w-0 items-start gap-2">
          <span className="flex h-5 shrink-0 items-center -space-x-1 text-muted-foreground">
            {harnesses.map((harness) => <AgentMark key={harness} id={harness} className="size-4 rounded-full bg-background" decorative />)}
          </span>
          <button ref={title} type="button" tabIndex={tabbable ? 0 : -1} onClick={press} onFocus={onFocus} className={cardTitleClass}
            aria-label={[session.title, harnesses.map(agentDisplayName).join(", "), where].filter(Boolean).join(", ")}>
            {session.title}
          </button>
          <span className="shrink-0 pt-0.5 text-support tabular-nums text-faint group-hover:opacity-0 group-has-[[data-state=open]]:opacity-0">{relativeTime(session.modified)}</span>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Session menu" onClick={(event) => event.stopPropagation()}
              className="absolute right-2 top-2 z-10 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"><EllipsisVertical /></Button>
          </DropdownMenuTrigger>
        </div>

        {pipeline
          ? <PipelineLines pipeline={pipeline} asking={asking ? { label: asking, text: ask ? askTitle(ask.ask) : column === "needs" && testId ? remoteWait(session as CloudDashboardSession) : line } : null} />
          : ask ? <p className={cn("text-body text-foreground [overflow-wrap:anywhere]", askClamp(ask.ask, "line-clamp-3"))}>{askTitle(ask.ask)}</p>
          : (line ?? (column === "needs" ? waitFact(session) : null)) && <p className={cn("text-body", column === "needs" ? "line-clamp-3 text-foreground" : "line-clamp-2 text-muted-foreground")} title={line ? `${agentName}: ${line}` : undefined}>{line ?? waitFact(session)}</p>}
        {ask && <>
          {subject && <code className={cn("whitespace-pre-wrap font-mono text-code text-muted-foreground [overflow-wrap:anywhere]", askClamp(ask.ask, "line-clamp-4"))} title={subject}>{subject}</code>}
          <div className="relative z-10 pt-0.5"><AskAnswers open={ask} onOpen={press} /></div>
        </>}

        <div className="flex min-w-0 items-center gap-1.5 text-support text-faint">
          <span className="min-w-8 truncate">{project}</span>
          {place && <span className="flex min-w-0 shrink items-center gap-1" title={place.title + asleep}>{place.icon}<span className="truncate">{place.label}</span></span>}
          {branch && <span className="min-w-0 shrink-[4] truncate font-mono" title={branch}>{branch}</span>}
          {issue && <IssuePill issue={issue} />}
          {state && <StateWord tone={state.tone} live={state.live} className="ms-auto shrink-0">{state.label}</StateWord>}
          {pipeline && <PipelineChecks checks={pipeline.checks} />}
        </div>
      </article>

      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onOpen}><PanelsTopLeft /> Open</DropdownMenuItem>
        {menu}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A card whose line has not been read off disk yet. */
export function AgentCardSkeleton() {
  return (
    <div aria-hidden className="tx-work-card flex shrink-0 flex-col gap-2 rounded-xl p-3">
      <div className="h-3 w-2/3 rounded-sm bg-veil-raised" />
      <div className="h-3 w-5/6 rounded-sm bg-veil-raised" />
      <div className="h-3 w-1/3 rounded-sm bg-veil-raised" />
    </div>
  );
}
