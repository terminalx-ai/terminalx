import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import { sessionStatus, type SessionStatusInput } from "@terminalx/portable/sessionStatus";
import type { PipelineHeadline, PipelineStagePart, PipelineSummary, PipelineTone, StageMark } from "@terminalx/portable/pipelineSummary";
import type { ReactNode } from "react";
import { Check, CircleDashed, CircleDot, CircleX, GitMerge, GitPullRequest, GitPullRequestClosed } from "@/icons";
import { WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";

/**
 * The parts of a card and a table row that an Autopilot run fills in: where
 * it stands, its pull request, how far along its five stages it is, and the
 * one sentence that says why. They stand where an ordinary chat has its last
 * prompt and reply, which say little about a run that writes its own prompts.
 */

const DOT: Partial<Record<PipelineTone, string>> = { add: "bg-add", warning: "bg-warning", faint: "bg-faint", failed: "bg-destructive" };
const TEXT: Record<PipelineTone, string> = {
  add: "text-add", warning: "text-warning", info: "text-foreground", merged: "text-foreground", faint: "text-muted-foreground", failed: "text-foreground",
};

/** A run's state in two or three words, led by its colour. */
export function PipelineChip({ headline, suffix, title, className }: { headline: PipelineHeadline; suffix?: ReactNode; title?: string | null; className?: string }) {
  const { label, tone } = headline;
  return (
    <span data-testid="pipeline-chip" data-tone={tone} title={title ?? undefined} className={cn("flex min-w-0 items-center gap-1.5 text-body font-medium", TEXT[tone], className)}>
      {tone === "info" ? <WorkingIndicator decorative className="text-info" />
        : tone === "merged" ? <GitMerge aria-hidden className="size-3.5 shrink-0 text-merged" />
        : <span aria-hidden className={cn("mx-1 size-1.5 shrink-0 rounded-full", DOT[tone])} />}
      <span className="truncate">{label}{suffix}</span>
    </span>
  );
}

/** The table's Status as text, for sorting: 'Ready to merge · PR #433'. */
export function pipelineStatusText({ headline, pr }: Pick<PipelineSummary, "headline" | "pr">): string {
  return pr ? `${headline.label} · PR #${pr.number}` : headline.label;
}

/** A tab that waits without saying for what, as one at a question in its terminal does. */
const UNNAMED = "Needs you";
const ASKING = new Set(["needs_permission", "needs_answer", "review_plan", "setup_failed"]);

/** What a waiting agent asks for, in the words its status has for it; null while no tab waits. */
export function askingFor(session: SessionStatusInput & { rowStatus?: SessionStatusInput | null }): string | null {
  if (!session.tabs.some((tab) => tabNeedsPerson(tab))) return null;
  // The tabs alone: what the branch's pull request is at is the pipeline's to say.
  const status = sessionStatus({ tabs: session.rowStatus?.tabs ?? session.tabs });
  return ASKING.has(status.id) ? status.detail : UNNAMED;
}

const PR_ICON = { open: GitPullRequest, merged: GitMerge, closed: GitPullRequestClosed };
const PR_COLOR = { open: "text-add", merged: "text-merged", closed: "text-faint" };

const PART: Record<StageMark, string> = {
  done: "bg-muted-foreground/55",
  current: "bg-info",
  attention: "bg-warning",
  ready: "bg-add",
  failed: "bg-destructive",
  stopped: "bg-faint",
  pending: "bg-veil-strong",
};

/** How far a run has come: one part per stage, the one it is at in its state's colour. */
function StageBar({ stages }: { stages: readonly PipelineStagePart[] }) {
  const at = stages.findIndex(({ mark }) => mark !== "done");
  const label = at < 0 ? "All five stages done" : `Stage ${at + 1} of ${stages.length}: ${stages[at].label}`;
  return (
    <div className="py-0.5">
      <div className="flex gap-1" role="img" aria-label={label} title={stages[at]?.label ?? label}>
        {stages.map((stage) => <span key={stage.label} data-stage-mark={stage.mark} className={cn("h-[3px] flex-1 rounded-full", PART[stage.mark])} />)}
      </div>
    </div>
  );
}

/**
 * The middle of an Autopilot card. `asking` is what one of the session's
 * agents waits on the reader for: that comes before what the run says, unless
 * the agent names nothing and the run has stopped for the reader too. Then
 * the run's sentence is the one that says what to do (a message held at a
 * question in the terminal).
 */
export function PipelineLines({ pipeline, asking }: { pipeline: PipelineSummary; asking?: { label: string; text?: string | null } | null }) {
  const { pr } = pipeline;
  const headline: PipelineHeadline = asking ? { label: asking.label, tone: "warning" } : pipeline.headline;
  const stages = asking ? pipeline.stages.map((stage) => (stage.mark === "done" || stage.mark === "pending" ? stage : { ...stage, mark: "attention" as const })) : pipeline.stages;
  const text = asking ? (asking.label === UNNAMED && pipeline.group === "needs" && pipeline.note) || asking.text : pipeline.note;
  const PrIcon = pr && PR_ICON[pr.state];
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <PipelineChip headline={headline} className="flex-1" />
        {pr && PrIcon && (
          <button
            type="button"
            aria-label={`Open pull request #${pr.number}`}
            onClick={(event) => {
              event.stopPropagation();
              void openExternalWebUrl(pr.url);
            }}
            className="relative z-10 ml-auto flex shrink-0 items-center gap-1 rounded-sm text-support tabular-nums text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <PrIcon aria-hidden className={cn("size-3", PR_COLOR[pr.state])} />#{pr.number}
          </button>
        )}
      </div>
      <StageBar stages={stages} />
      {text && <p data-testid="pipeline-note" className="line-clamp-2 text-support leading-snug text-muted-foreground" title={text}>{text}</p>}
    </>
  );
}

/** "4 of 4 passed", at the end of the card's last line. */
export function PipelineChecks({ checks }: { checks: PipelineSummary["checks"] }) {
  if (!checks) return null;
  const { passed, total, failed } = checks;
  const Icon = failed ? CircleX : passed === total ? Check : CircleDashed;
  return (
    <span data-testid="pipeline-checks" className="ml-auto flex shrink-0 items-center gap-1 tabular-nums text-muted-foreground">
      <Icon aria-hidden className={cn("size-3", failed ? "text-destructive" : passed === total ? "text-add" : "text-info")} />
      {passed} of {total} passed
    </span>
  );
}

/** The issue a session works on, opened in the browser. */
export function IssuePill({ issue }: { issue: { identifier: string; title: string; url: string } }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void openExternalWebUrl(issue.url);
      }}
      title={issue.title}
      className="relative z-10 flex shrink-0 items-center gap-1 rounded-sm text-support text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <CircleDot className="size-2.5" />
      <span className="font-mono">{issue.identifier}</span>
    </button>
  );
}
