import { useState } from "react";
import { ArrowDown, ArrowUp, Filter, Layers, Plus } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { Blank, Notice, Row, Rows, Section, StateWord, type Tone } from "@/components/ui/page";
import {
  createWorkstreamSection,
  formatAgentHours,
  formatDurationHours,
  formatResetsIn,
  openPortfolioThread,
  reorderWorkstreamSection,
  type HostFilterOption,
  type QuotaPaceSnapshot,
  type WorkstreamRowViewModel,
} from "./portfolioData";
import { providerOf, tightest } from "./quotaWords";

const STATE: Record<WorkstreamRowViewModel["effectiveState"], { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "working" },
  paused: { label: "Paused", tone: "neutral" },
  idle: { label: "Idle", tone: "neutral" },
  completed: { label: "Done", tone: "done" },
  queued: { label: "Queued", tone: "neutral" },
};

/** One word for a workstream: what waits for a person comes before what runs. */
export function WorkstreamStateWord({ row, testId }: { row: WorkstreamRowViewModel; testId?: string }) {
  if (row.needsAttentionCount > 0) return <span data-testid={testId}><StateWord tone="attention">{row.needsAttentionCount} {row.needsAttentionCount === 1 ? "needs" : "need"} you</StateWord></span>;
  const { label, tone } = STATE[row.effectiveState];
  return <StateWord tone={tone} live={tone === "working"}>{row.runningCount > 0 ? `${row.runningCount} running` : label}</StateWord>;
}

/** How far it is, in a few words: milestones when there are some, and otherwise what its manager wrote. */
export function progressWords(row: WorkstreamRowViewModel): string | null {
  if (row.totalMilestones === 0) return row.cadenceNote;
  return [
    `${row.doneMilestones} of ${row.totalMilestones} milestones`,
    row.estHoursLeft != null && `${formatDurationHours(row.estHoursLeft)} left${row.unsizedMilestones > 0 ? ` and ${row.unsizedMilestones} not sized` : ""}`,
  ].filter(Boolean).join(", ");
}

export function PortfolioOverview({ rows, hostOptions, hostFilter, onHostFilterChange, quotaSnapshot, onSelectWorkstream, onOpenQuotaPace, onRefresh }: {
  rows: WorkstreamRowViewModel[];
  hostOptions: HostFilterOption[];
  hostFilter: string;
  onHostFilterChange: (hostId: string) => void;
  quotaSnapshot: QuotaPaceSnapshot | null;
  onSelectWorkstream: (sectionId: string) => void;
  onOpenQuotaPace: () => void;
  onRefresh: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tight = quotaSnapshot && tightest(quotaSnapshot.windows);
  const host = hostOptions.find((option) => option.id === hostFilter);

  const act = async (id: string, failure: string, work: () => Promise<void>) => {
    setBusy(id);
    setError(null);
    try {
      await work();
      onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : failure);
    } finally {
      setBusy(null);
    }
  };
  const create = () => act("create", "The workstream was not created.", async () => {
    await createWorkstreamSection(name.trim());
    setName("");
    setCreating(false);
  });

  const form = creating && (
    <form
      className="tx-unfold mb-3 flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim()) void create();
      }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setCreating(false); } }}
    >
      <input autoFocus aria-label="New workstream name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Release readiness" className="tx-field h-8 min-w-40 flex-1 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint" />
      <Button type="submit" variant="secondary" busy={busy === "create"} disabled={!name.trim()}>Create</Button>
      <Button variant="ghost" onClick={() => { setCreating(false); setName(""); }}>Cancel</Button>
    </form>
  );

  return (
    <div className="flex flex-col gap-6" data-testid="portfolio-overview">
      {error && <Notice tone="failed" onDismiss={() => setError(null)}><span className="text-foreground">{error}</span></Notice>}
      {tight && (
        <Notice
          tone={tight.status === "exhausted" ? "failed" : "attention"}
          title={tight.status === "exhausted" ? `${providerOf(tight)} is used up` : tight.emptyBeforeReset && tight.emptyInHours != null ? `${providerOf(tight)} runs out in ${formatResetsIn(tight.emptyInHours)}` : tight.status === "over" ? `${providerOf(tight)} is into its reserve` : `${providerOf(tight)} is used a little too fast`}
          action={<Button variant="secondary" size="sm" data-testid="overview-quota-pill" onClick={onOpenQuotaPace}>See limits</Button>}
        >
          {tight.hoursToReset != null && `It resets in ${formatResetsIn(tight.hoursToReset)}.`}
        </Notice>
      )}

      {rows.length === 0 && hostFilter === "all" ? (
        <>
          {form}
          {!creating && (
            <Blank data-testid="portfolio-empty-state" icon={Layers} title="No workstreams yet" action={<Button variant="accent" onClick={() => setCreating(true)}>New workstream</Button>}>
              A workstream holds the sessions of one larger piece of work. Here you see how far each one is, which needs you, and whether your limits last.
            </Blank>
          )}
        </>
      ) : (
        <Section
          title="In order of priority"
          actions={<>
            {(hostOptions.length > 2 || hostFilter !== "all") && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" data-testid="portfolio-host-filter"><Filter aria-hidden /> {host && hostFilter !== "all" ? host.label : "Anywhere"}</Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel>Sessions that run on</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={hostFilter} onValueChange={onHostFilterChange}>
                    {hostOptions.map((option) => <DropdownMenuRadioItem key={option.id} value={option.id}>{option.label}</DropdownMenuRadioItem>)}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {!creating && <Button variant="ghost" size="sm" onClick={() => setCreating(true)}><Plus aria-hidden /> New workstream</Button>}
          </>}
        >
          {form}
          <Rows label="Workstreams">
            {rows.map((row, index) => {
              const facts = [
                progressWords(row),
                row.shippedThisWeek > 0 && `${row.shippedThisWeek} finished this week`,
                row.agentHoursTotal > 0 && `${formatAgentHours(row.agentHoursTotal)} of agent time`,
                row.providerMix.length > 0 && row.providerMix.map((share) => share.label).join(", "),
              ].filter(Boolean).join(" · ");
              return (
                <Row
                  key={row.id}
                  data-testid={`workstream-row-${row.id}`}
                  lead={(
                    <span className="flex w-7 items-center gap-0.5 text-body tabular-nums text-faint">
                      {row.rank}
                      {row.priorityDelta === "up" && <ArrowUp className="size-3" aria-label="Moved up" />}
                      {row.priorityDelta === "down" && <ArrowDown className="size-3" aria-label="Moved down" />}
                    </span>
                  )}
                  title={row.name}
                  note={row.goal || "No goal written yet"}
                  onOpen={() => onSelectWorkstream(row.id)}
                  muted={row.effectiveState === "completed"}
                  state={<WorkstreamStateWord row={row} testId={`workstream-attention-${row.id}`} />}
                  actions={<>
                    <Button variant="ghost" size="icon-xs" disabled={index === 0 || busy === row.id} aria-label={`Move ${row.name} up`} onClick={() => void act(row.id, "The order was not changed.", () => reorderWorkstreamSection(row.id, -1))}><ArrowUp /></Button>
                    <Button variant="ghost" size="icon-xs" disabled={index === rows.length - 1 || busy === row.id} aria-label={`Move ${row.name} down`} onClick={() => void act(row.id, "The order was not changed.", () => reorderWorkstreamSection(row.id, 1))}><ArrowDown /></Button>
                  </>}
                >
                  {(facts || row.managers.length > 0) && (
                    <div className="pointer-events-none -mt-1.5 ps-10 text-support text-faint">
                      {facts}
                      {row.managers.map((manager) => <span key={manager.sessionId}>{facts && " · "}led by <button type="button" onClick={() => openPortfolioThread(manager.sessionId)} className="pointer-events-auto rounded text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">{manager.title}</button></span>)}
                    </div>
                  )}
                </Row>
              );
            })}
          </Rows>
          {rows.length === 0 && <p role="status" className="py-4 text-body text-muted-foreground">No workstream has sessions there. <button type="button" onClick={() => onHostFilterChange("all")} className="text-link underline-offset-4 hover:underline">Show all</button></p>}
        </Section>
      )}
    </div>
  );
}
