import { useState, type ReactNode } from "react";
import { CircleAlert, ExternalLink } from "@/icons";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Fold, FoldBody } from "@/components/ui/Fold";
import { Notice, Row, Rows, Section, StateWord } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { openMachineSession } from "@/lib/machineDashboard";
import { selectSession, useSessionStore } from "@/lib/sessions";
import { ago, formatDuration } from "@/lib/time";
import { parseMachineKey } from "@/types/target";
import type { AutomationRun, PullRequestEvent } from "@/types/automations";
import { endedBadly, heldByPause, waitsInQueue } from "@/lib/automationOutcome";
import { isLive, RUN_LABEL, runTone } from "./automationState";

export type RunFilter = "all" | "active" | "failed" | "completed";

/** How many earlier runs stand on the page before one asks for the rest, and from how many on they can be narrowed. */
const SHOWN = 8;
const WORTH_FILTERING = 6;

const PR_EVENT: Record<PullRequestEvent, string> = {
  opened: "Opened",
  pushed: "Pushed",
  updated: "Updated",
  closed: "Closed",
  reviewRequested: "Review requested",
  checkFailed: "Check failed",
};
const STARTED_BY: Partial<Record<AutomationRun["trigger"], string>> = {
  scheduled: "On schedule",
  manual: "Run by hand",
  linearIssue: "Linear issue",
  jiraIssue: "Jira issue",
  pullRequest: "Pull request",
};
const startedBy = (run: AutomationRun) => STARTED_BY[run.trigger] ?? run.trigger.charAt(0).toUpperCase() + run.trigger.slice(1);

/** A run's session, here or on the machine the run is on. */
function openRunSession(sessionId: string) {
  if (parseMachineKey(sessionId)) openMachineSession(sessionId);
  else selectSession(sessionId);
}

/** What the run's session says of it: whether it waits for a person, and whether it was put away. */
function useRunSession(run: AutomationRun) {
  const session = useSessionStore().sessions.find((entry) => entry.id === run.sessionId);
  const waiting = isLive(run.status) && session?.tabs?.find((tab) => tab.id === run.tabId)?.status === "waiting";
  return { title: session?.title ?? null, archived: !!session?.archived, waiting };
}

function timing(run: AutomationRun, nowMs: number): { when: string; took: string | null } {
  const start = run.startedAt ? Date.parse(run.startedAt) : NaN;
  const end = run.endedAt ? Date.parse(run.endedAt) : nowMs;
  const at = Date.parse(run.startedAt ?? run.endedAt ?? "");
  return { when: Number.isFinite(at) ? ago(at, nowMs) : "", took: Number.isFinite(start) ? formatDuration(Math.max(0, end - start)) : null };
}

function repeatSummary(run: AutomationRun, nowMs: number): string | null {
  if (!(run.repeatCount > 1)) return null;
  const repeated = Date.parse(run.lastRepeatAt ?? run.endedAt ?? "");
  return `${run.repeatCount} times in a row${Number.isFinite(repeated) ? `, last ${ago(repeated, nowMs)}` : ""}`;
}

function RunState({ run, waiting }: { run: AutomationRun; waiting: boolean }) {
  return <StateWord tone={waiting ? "attention" : runTone(run.status)} live={!waiting && isLive(run.status)}>{waiting ? "Waiting for you" : RUN_LABEL[run.status]}</StateWord>;
}

function WebLink({ url, children, title }: { url: string; children: ReactNode; title?: string }) {
  return (
    <button type="button" title={title} onClick={() => void openExternalWebUrl(url)} className="inline-flex min-w-0 max-w-full items-center gap-1 rounded text-start text-link underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">
      <span className="min-w-0 truncate">{children}</span><ExternalLink aria-hidden className="size-3 shrink-0" />
    </button>
  );
}

/** What a run was about: its ticket or pull request, as a link, or what started it. */
function subjectOf(run: AutomationRun): { url: string | null; text: string } {
  if (run.issue) return { url: run.issue.url, text: `${run.issue.identifier} ${run.issue.title}` };
  if (run.pullRequest) return { url: run.pullRequest.url, text: `#${run.pullRequest.number} ${PR_EVENT[run.pullRequest.event]} · ${run.pullRequest.title}` };
  return { url: null, text: startedBy(run) };
}

function RunSubject({ run }: { run: AutomationRun }) {
  const { url, text } = subjectOf(run);
  return url ? <WebLink url={url} title={text}>{text}</WebLink> : <>{text}</>;
}

/** The newest run, in full: this is the question a person opens an automation with. */
export function LastRun({ run, nowMs, onRunAgain, busy = false }: { run: AutomationRun; nowMs: number; onRunAgain?: () => void; busy?: boolean }) {
  const { title, archived, waiting } = useRunSession(run);
  const { when, took } = timing(run, nowMs);
  const repeated = repeatSummary(run, nowMs);
  return (
    <Section title="Last run" data-testid="automation-last-run">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-60">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted-foreground">
            <RunState run={run} waiting={waiting} />
            {repeated ? <span className="tabular-nums">{repeated}</span> : when && <span className="tabular-nums">{when}</span>}
            {took && <span className="tabular-nums">{isLive(run.status) ? `for ${took}` : `took ${took}`}</span>}
          </p>
          <p className="mt-1 flex min-w-0 text-support text-muted-foreground"><RunSubject run={run} /></p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {run.reported?.prUrl && <Button variant="secondary" size="sm" onClick={() => void openExternalWebUrl(run.reported!.prUrl!)}>Open pull request <ExternalLink aria-hidden /></Button>}
          {run.sessionId && <Button variant="secondary" size="sm" onClick={() => openRunSession(run.sessionId!)}>Open session</Button>}
          {endedBadly(run) && onRunAgain && <Button variant="secondary" size="sm" busy={busy} onClick={onRunAgain}>Run again</Button>}
        </div>
      </div>
      <div className="mt-4"><RunDetails run={run} sessionTitle={title} archived={archived} clamp /></div>
    </Section>
  );
}

/** Every run before the last one. Each opens in place. */
export function EarlierRuns({ runs, nowMs, expandedRun, onExpandedRunChange, filter, onFilter, stoppingRunId = null, onStop }: {
  runs: AutomationRun[];
  nowMs: number;
  expandedRun: string | null;
  onExpandedRunChange: (id: string | null) => void;
  filter: RunFilter;
  onFilter: (filter: RunFilter) => void;
  stoppingRunId?: string | null;
  /** Ends a run that still goes on; absent where the runs belong to another computer. */
  onStop?: (run: AutomationRun) => void;
}) {
  const [all, setAll] = useState(false);
  if (runs.length === 0) return null;
  const found = runs.filter((run) => filter === "all" || (filter === "active" ? isLive(run.status) : filter === "failed" ? endedBadly(run) : run.status === "completed"));
  const shown = all || found.length <= SHOWN + 1 ? found : found.slice(0, SHOWN);
  return (
    <Section
      title="Earlier runs"
      count={runs.length}
      actions={runs.length >= WORTH_FILTERING && (
        <Segmented<RunFilter>
          aria-label="Filter runs by status"
          value={filter}
          onChange={onFilter}
          options={[{ value: "all", label: "All" }, { value: "active", label: "In progress" }, { value: "failed", label: "Failed" }, { value: "completed", label: "Completed" }]}
        />
      )}
    >
      {found.length === 0 ? (
        <div role="status" className="flex flex-wrap items-center gap-2 py-3 text-body text-muted-foreground">
          None of the earlier runs is like that. <Button variant="ghost" size="sm" onClick={() => onFilter("all")}>Show all runs</Button>
        </div>
      ) : (
        <Rows label="Earlier runs">
          {shown.map((run) => (
            <EarlierRun key={run.runId} run={run} nowMs={nowMs} open={expandedRun === run.runId} onToggle={() => onExpandedRunChange(expandedRun === run.runId ? null : run.runId)} stopping={stoppingRunId === run.runId} onStop={onStop && isLive(run.status) && run.sessionId ? () => onStop(run) : undefined} />
          ))}
        </Rows>
      )}
      {shown.length < found.length && <Button variant="ghost" size="sm" className="mt-1" onClick={() => setAll(true)}>Show {found.length - shown.length} more</Button>}
    </Section>
  );
}

function EarlierRun({ run, nowMs, open, onToggle, stopping, onStop }: { run: AutomationRun; nowMs: number; open: boolean; onToggle: () => void; stopping: boolean; onStop?: () => void }) {
  const { title, archived, waiting } = useRunSession(run);
  const { when, took } = timing(run, nowMs);
  const facts = [
    repeatSummary(run, nowMs),
    run.reported?.prUrl && "Pull request opened",
    run.changedFiles != null && run.changedFiles > 0 && `${run.changedFiles} ${run.changedFiles === 1 ? "file" : "files"} changed`,
    run.status !== "skippedPrecheck" && run.error,
  ].filter(Boolean).join(" · ");
  return (
    <Row
      data-testid={`automation-run-${run.runId}`}
      expanded={open}
      onOpen={onToggle}
      openLabel={`Run ${run.runNumber}: ${subjectOf(run).text}`}
      title={subjectOf(run).text}
      note={facts || undefined}
      state={<RunState run={run} waiting={waiting} />}
      meta={<span title={took ? `Took ${took}` : undefined}>{when}</span>}
      actions={onStop && <Button variant="secondary" size="xs" busy={stopping} aria-label={`Stop run ${run.runNumber}`} onClick={onStop}>Stop</Button>}
      keepActions={!!onStop}
    >
      <FoldBody open={open} lazy className="pb-1">
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {run.sessionId && <Button variant="secondary" size="xs" onClick={() => openRunSession(run.sessionId!)}>Open session</Button>}
          {run.reported?.prUrl && <Button variant="secondary" size="xs" onClick={() => void openExternalWebUrl(run.reported!.prUrl!)}>Open pull request <ExternalLink aria-hidden /></Button>}
          {(run.issue ?? run.pullRequest) && <span className="min-w-0 text-body"><RunSubject run={run} /></span>}
        </div>
        <RunDetails run={run} sessionTitle={title} archived={archived} took={took} />
      </FoldBody>
    </Row>
  );
}

/** A long answer shows its start; the rest is one press away. */
function RunAnswer({ text, clamp }: { text: string; clamp: boolean }) {
  const long = clamp && (text.length > 900 || text.split("\n").length > 14);
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className={long && !open ? "max-h-60 overflow-hidden mask-b-from-70%" : undefined}><Markdown text={text} webLinksOnly remoteImages={false} /></div>
      {long && <Button variant="ghost" size="sm" className="-ms-2.5 mt-1" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all of it"}</Button>}
    </div>
  );
}

function RunDetails({ run, sessionTitle, archived, took, clamp = false }: { run: AutomationRun; sessionTitle: string | null; archived: boolean; took?: string | null; clamp?: boolean }) {
  const failed = endedBadly(run);
  const facts = [
    `Run ${run.runNumber}`,
    took && `Took ${took}`,
    run.changedFiles != null && run.changedFiles > 0 && `${run.changedFiles} ${run.changedFiles === 1 ? "file" : "files"} changed`,
    run.usage?.model,
    run.usage?.inputTokens != null && `${run.usage.inputTokens.toLocaleString()} tokens in`,
    run.usage?.outputTokens != null && `${run.usage.outputTokens.toLocaleString()} out`,
    (run.reported?.labels?.length ?? 0) > 0 && `Labels: ${run.reported!.labels!.join(", ")}`,
  ].filter(Boolean).join(" · ");
  return (
    <div className="flex min-w-0 flex-col gap-3 text-body">
      {run.status === "skippedPrecheck" ? (
        <p className="text-muted-foreground">{run.error ?? "Nothing new: the first check printed nothing, so no session started and no model was called."}</p>
      ) : run.error ? (
        failed
          ? <Notice tone="failed" title="What went wrong"><span className="break-words">{run.error}</span></Notice>
          : <p className="break-words text-muted-foreground">{run.error}</p>
      ) : null}
      {run.finalMessage
        ? <RunAnswer text={run.finalMessage} clamp={clamp} />
        : !run.error && run.status !== "skippedPrecheck" && <p className="text-muted-foreground">{isLive(run.status) ? (heldByPause(run) ? "Its message waits in the session's queue, which is paused. Resume the queue there and the run goes on." : waitsInQueue(run) ? "Its message waits in the session until the turn there is over." : "The agent is still working.") : "The agent did not leave an answer."}</p>}
      {run.ticketNote && <p className="text-support text-muted-foreground">{run.ticketNote}</p>}
      {run.tickets && <RunTickets tickets={run.tickets} />}
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-support text-faint">
          <span className="tabular-nums">{facts}</span>
          {run.worktreeName ? <span title={run.worktreeName} className="min-w-0 truncate font-mono">{run.worktreeName}</span> : sessionTitle ? <span className="min-w-0 truncate">{sessionTitle}</span> : null}
          {archived && <span>Archived</span>}
          {run.reported?.comment && <WebLink url={run.reported.comment}>View comment</WebLink>}
      </p>
      {run.precheck && <PrecheckDetails run={run} />}
    </div>
  );
}

/** The tickets a run opened for what it found, and what became of the rest. */
function RunTickets({ tickets }: { tickets: NonNullable<AutomationRun["tickets"]> }) {
  return (
    <div data-testid="run-tickets" className="text-body">
      <p className="text-muted-foreground">{tickets.note}</p>
      {tickets.opened.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1">
          {tickets.opened.map((ticket) => <li key={ticket.url} className="flex min-w-0"><WebLink url={ticket.url}>{ticket.identifier} {ticket.title}</WebLink></li>)}
        </ul>
      )}
      {!!tickets.kept?.length && (
        <div role="note" className="tx-notice mt-2 rounded-xl px-3.5 py-2.5 text-body" data-tone="attention">
          <p className="flex items-start gap-1.5 text-foreground">
            <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span className="min-w-0 break-words">Kept from GitHub, because it may be about security and others can read a ticket. The run's reply says more.</span>
          </p>
          <ul className="mt-1.5 flex flex-col gap-1 ps-5 text-muted-foreground">
            {tickets.kept.map((title) => <li key={title} className="break-words">{title}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

function PrecheckDetails({ run }: { run: AutomationRun }) {
  const precheck = run.precheck!;
  const facts = [
    precheck.exitCode != null ? `exit ${precheck.exitCode}` : precheck.timedOut ? "timed out" : null,
    formatDuration(precheck.durationMs),
    precheck.truncated ? "output cut short" : null,
  ].filter(Boolean).join(" · ");
  const box = "tx-notice max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg px-3 py-2 font-mono text-code scrollbar-thin";
  const openByDefault = run.status === "skippedPrecheck" || (endedBadly(run) && !run.sessionId);
  return (
    // Where the check ended the run, its output is the answer; otherwise it is there to be looked up.
    <Fold key={`${run.runId}:${openByDefault}`} label={`First check · ${facts}`} defaultOpen={openByDefault}>
      <div className="flex flex-col gap-2 p-1">
        {precheck.stdoutTail.trim() ? <pre className={`${box} text-foreground`}>{precheck.stdoutTail}</pre> : <p className="text-support text-faint">It printed nothing.</p>}
        {precheck.stderrTail && <pre className={`${box} text-muted-foreground`}>{precheck.stderrTail}</pre>}
      </div>
    </Fold>
  );
}

/** While the runs are read, and before there is one. */
export function NoRuns({ loading, children }: { loading: boolean; children: ReactNode }) {
  return (
    <Section title="Last run" data-testid="automation-last-run">
      <p role="status" className="flex items-center gap-2 text-body text-muted-foreground">
        {loading ? <><ProcessingMark tone="current" decorative className="size-3.5" /> Reading its runs…</> : children}
      </p>
    </Section>
  );
}

