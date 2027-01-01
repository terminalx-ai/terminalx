import { useMinute } from "@/lib/statusTime";
import { useMemo, useState } from "react";
import { X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Facts, NeedsYou, Notice, Page, PageHeader, Row, Rows, Section, StateWord, type Tone } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { WithTooltip } from "@/components/ui/tooltip";
import {
  addWorkstreamManager,
  archiveFinishedWorkstreamThreads,
  formatAgentHours,
  formatDurationHours,
  formatRelativeTime,
  openPortfolioThread,
  removeWorkstreamManager,
  updateWorkstreamState,
  type UnifiedPortfolioSession,
  type WorkstreamMilestoneStatus,
  type WorkstreamRowViewModel,
  type WorkstreamState,
} from "./portfolioData";
import { progressWords, WorkstreamStateWord } from "./PortfolioOverview";

type MilestoneFilter = "all" | WorkstreamMilestoneStatus;
const MILESTONE: Record<WorkstreamMilestoneStatus, { label: string; tone: Tone }> = {
  in_progress: { label: "In progress", tone: "working" },
  blocked: { label: "Blocked", tone: "failed" },
  not_started: { label: "Not started", tone: "neutral" },
  done: { label: "Done", tone: "done" },
};
/** What is stuck and what is at hand come before what is over. */
const ORDER: WorkstreamMilestoneStatus[] = ["blocked", "in_progress", "not_started", "done"];

const STATES: { value: WorkstreamState; label: string }[] = [{ value: "active", label: "Active" }, { value: "paused", label: "Paused" }, { value: "queued", label: "Queued" }, { value: "completed", label: "Done" }];
const SESSION: Record<UnifiedPortfolioSession["status"], { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "working" },
  needs_attention: { label: "Needs you", tone: "attention" },
  idle: { label: "Idle", tone: "neutral" },
  done: { label: "Done", tone: "done" },
};
/** How many sessions stand on the page before one asks for the rest, and from how many milestones on they can be narrowed. */
const SHOWN = 6;
const WORTH_FILTERING = 5;

/** One workstream: who waits for me, how far is it, what runs in it, and only then how it is led. */
export function WorkstreamDetailView({ workstream, allSessions, onBack, onRefresh }: { workstream: WorkstreamRowViewModel; allSessions: UnifiedPortfolioSession[]; onBack: () => void; onRefresh: () => void }) {
  useMinute();
  const [filter, setFilter] = useState<MilestoneFilter>("all");
  const [allThreads, setAllThreads] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const milestones = useMemo(() => workstream.milestones
    .filter((milestone) => filter === "all" || milestone.status === filter)
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status)), [workstream.milestones, filter]);
  const count = (status: WorkstreamMilestoneStatus) => workstream.milestones.filter((milestone) => milestone.status === status).length;
  const managerIds = useMemo(() => new Set(workstream.managers.map((manager) => manager.sessionId)), [workstream.managers]);
  const candidates = useMemo(() => {
    const free = (session: UnifiedPortfolioSession) => session.hostKind === "local" && !session.archived && !managerIds.has(session.id);
    const here = workstream.threads.filter(free);
    return here.length > 0 ? here : allSessions.filter(free).slice(0, 20);
  }, [workstream.threads, allSessions, managerIds]);
  // Who leads it stands under "Led by", and is not listed a second time.
  const threads = useMemo(() => workstream.threads.filter((thread) => !thread.archived), [workstream.threads]);
  const waiting = threads.filter((thread) => thread.needsAttention);
  const quiet = threads.filter((thread) => !thread.needsAttention && !managerIds.has(thread.id));
  const finished = threads.filter((thread) => thread.hostKind === "local" && !managerIds.has(thread.id) && thread.status === "done" && !thread.needsAttention).map((thread) => thread.id);

  const act = async (id: string, work: () => Promise<void>) => {
    setBusy(id);
    setError(null);
    try {
      await work();
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const manager = workstream.managers[0];
  const progress = progressWords(workstream);
  const done = workstream.totalMilestones > 0 ? Math.round((workstream.doneMilestones / workstream.totalMilestones) * 100) : 0;
  return (
    <div className="contents" data-testid="portfolio-workstream-detail">
      <Page>
        <PageHeader
          back={{ label: "Portfolio", onBack }}
          title={workstream.name}
          accessory={<WorkstreamStateWord row={workstream} testId="detail-attention-pill" />}
          lead={workstream.goal || "No goal written yet. A manager writes it down, with the milestones that lead there."}
          actions={<>
            <OnyxSelect aria-label="Workstream state" variant="compact" value={workstream.configuredState} disabled={busy === "state"} onValueChange={(next) => void act("state", () => updateWorkstreamState(workstream.id, next as WorkstreamState))} options={STATES} />
            {manager
              ? <Button variant="accent" title={manager.title} onClick={() => openPortfolioThread(manager.sessionId)}>Open its manager</Button>
              : <Button variant="secondary" onClick={() => setChoosing(true)}>Choose a manager</Button>}
          </>}
        />
        {error && <Notice tone="failed" onDismiss={() => setError(null)}><span className="text-foreground">{error}</span></Notice>}

        <NeedsYou items={waiting.map((thread) => ({
          id: thread.id,
          title: thread.title,
          note: `${thread.hostLabel} · ${formatRelativeTime(thread.modified)}`,
          onOpen: () => openPortfolioThread(thread.id),
        }))} />

        <Section
          title="Until it is done"
          note={workstream.reportUpdatedAt ? `Written ${formatRelativeTime(workstream.reportUpdatedAt)}${workstream.reportUpdatedByLabel ? ` by ${workstream.reportUpdatedByLabel}` : ""}` : undefined}
          actions={workstream.milestones.length >= WORTH_FILTERING && (
            <Segmented<MilestoneFilter>
              aria-label="Filter milestones"
              value={filter}
              onChange={setFilter}
              options={[{ value: "all", label: "All" }, ...ORDER.filter((status) => count(status) > 0).map((status) => ({ value: status, label: `${MILESTONE[status].label} ${count(status)}` }))]}
            />
          )}
        >
          <p className="mt-1 max-w-[70ch] text-body text-foreground">{workstream.finishLine || "Nobody has written down what done means here yet."}</p>
          {progress && (
            <div className="mt-3 max-w-md">
              <p className="text-support text-muted-foreground">{progress}</p>
              {workstream.totalMilestones > 0 && <div aria-hidden className="mt-1.5 h-1 overflow-hidden rounded-full bg-(--control)"><div className="h-full rounded-full bg-foreground" style={{ width: `${done}%` }} /></div>}
            </div>
          )}
          {milestones.length > 0 && (
            <Rows label="Milestones" className="mt-3">
              {milestones.map((milestone) => (
                <Row
                  key={milestone.id}
                  data-testid={`milestone-row-${milestone.id}`}
                  title={<span className={milestone.status === "done" ? "font-normal text-muted-foreground" : undefined} title={milestone.title}>{milestone.title}</span>}
                  note={milestone.basis && <span title={milestone.basis}>{milestone.basis}</span>}
                  state={<StateWord tone={MILESTONE[milestone.status].tone}>{MILESTONE[milestone.status].label}</StateWord>}
                  meta={milestone.status === "done" ? formatRelativeTime(milestone.updatedAt) : milestone.estHoursLeft != null ? `${formatDurationHours(milestone.estHoursLeft)} left` : undefined}
                />
              ))}
            </Rows>
          )}
        </Section>

        {(quiet.length > 0 || waiting.length === 0) && (
          <Section
            title={waiting.length > 0 || managerIds.size > 0 ? "Other sessions" : "Sessions"}
            count={quiet.length || undefined}
            data-testid="workstream-threads-strip"
            actions={finished.length > 0 && <Button variant="ghost" size="sm" busy={busy === "archive"} onClick={() => void act("archive", () => archiveFinishedWorkstreamThreads(finished))}>Archive {finished.length} finished</Button>}
          >
            {quiet.length === 0 ? <p className="text-body text-muted-foreground">No other open sessions. Drag one onto the workstream in the sidebar to add it.</p> : (
              <Rows label="Sessions">
                {(allThreads || quiet.length <= SHOWN + 1 ? quiet : quiet.slice(0, SHOWN)).map((thread) => (
                  <Row
                    key={thread.id}
                    title={thread.title}
                    note={thread.hostLabel}
                    onOpen={() => openPortfolioThread(thread.id)}
                    state={<StateWord tone={SESSION[thread.status].tone} live={thread.status === "running"}>{SESSION[thread.status].label}</StateWord>}
                    meta={formatRelativeTime(thread.modified)}
                  />
                ))}
              </Rows>
            )}
            {!allThreads && quiet.length > SHOWN + 1 && <Button variant="ghost" size="sm" className="mt-1" onClick={() => setAllThreads(true)}>Show {quiet.length - SHOWN} more</Button>}
          </Section>
        )}

        <Section title="Led by" actions={!choosing && workstream.managers.length > 0 && <Button variant="ghost" size="sm" onClick={() => setChoosing(true)}>Add a manager</Button>}>
          {choosing && (
            <div className="tx-unfold mb-3 flex flex-wrap items-center gap-2">
              {candidates.length === 0 ? <span className="text-body text-muted-foreground">There is no open session on this computer to choose.</span> : (
                <OnyxSelect aria-label="Choose manager thread" value="" disabled={busy === "manager"} onValueChange={(id) => id && void act("manager", async () => { await addWorkstreamManager(workstream.id, id); setChoosing(false); })}
                  options={[{ value: "", label: "Choose a session" }, ...candidates.map((session) => ({ value: session.id, label: session.title }))]} />
              )}
              <Button variant="ghost" size="sm" onClick={() => setChoosing(false)}>Cancel</Button>
            </div>
          )}
          {workstream.managers.length === 0 ? !choosing && <p className="text-body text-muted-foreground">Nobody yet. A manager is a session that keeps the goal, the milestones and the other sessions in order.</p> : (
            <Rows label="Managers">
              {workstream.managers.map((entry) => (
                <Row
                  key={entry.sessionId}
                  title={entry.title}
                  note={entry.hostLabel}
                  onOpen={() => openPortfolioThread(entry.sessionId)}
                  state={entry.running ? <StateWord tone="working" live>Running</StateWord> : undefined}
                  actions={<WithTooltip label="No longer a manager"><Button variant="ghost" size="icon-xs" disabled={busy === "manager"} aria-label={`Remove ${entry.title} as manager`} onClick={() => void act("manager", () => removeWorkstreamManager(workstream.id, entry.sessionId))}><X /></Button></WithTooltip>}
                />
              ))}
            </Rows>
          )}
          <Facts
            className="mt-4"
            facts={[
              { label: "Priority", value: `${workstream.rank}${workstream.priorityBasis ? `, ${workstream.priorityBasis}` : ""}` },
              workstream.quotaShareTarget != null && { label: "Share of the limits", value: `${Math.round(workstream.quotaShareTarget * (workstream.quotaShareTarget <= 1 ? 100 : 1))}% of a week` },
              workstream.agentHoursTotal > 0 && { label: "Agent time", value: `${formatAgentHours(workstream.agentHoursTotal)} this week, ${formatAgentHours(workstream.agentHoursToday)} today` },
              workstream.shippedThisWeek > 0 && { label: "Finished", value: `${workstream.shippedThisWeek} this week` },
              workstream.providerMix.length > 0 && { label: "Models", value: workstream.providerMix.map((share) => `${share.label} ${share.pct}%`).join(", ") },
            ]}
          />
        </Section>
      </Page>
    </div>
  );
}
