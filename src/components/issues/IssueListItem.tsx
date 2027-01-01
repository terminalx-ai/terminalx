import { CircleDot, Link2 } from "@/icons";
import { useMinute } from "@/lib/statusTime";
import { cn } from "@/lib/cn";
import { relativeTime } from "@/lib/time";
import type { Issue } from "@/lib/api";
import { StateWord } from "@/components/ui/page";
import { pipelineHeadline, pipelineStateWordTone } from "@/lib/issuePipeline";
import { AvatarStack } from "@/components/issues/People";
import { IssueWorkChip } from "@/components/issues/IssueWork";
import type { IssueWorker } from "@/lib/issueWork";
import { parseCloudWorkspaceKey } from "@/types/target";
import type { IssuePipeline } from "@/types/issuePipeline";

/** Match identity, not place: another session on this Mac still needs its chip. */
function isPipelineAuthor(worker: IssueWorker, pipeline: IssuePipeline): boolean {
  const author = pipeline.author.sessionId;
  if (!worker.you) return false;
  if (!pipeline.cloud) return worker.place === "this" && worker.sessionId === author;
  if (worker.place !== "cloud" || !worker.cloud) return false;
  const target = parseCloudWorkspaceKey(author);
  if (!target?.sessionId) return false;
  // Older publishers omit the organization; the opaque server claim key is
  // for deduplication and is not a session identity.
  return worker.claimSessionId === author || worker.claimSessionId === `cloud:${target.workspaceId}:${target.sessionId}`;
}

/** The compact issue rendering shared by the Issues view and trigger preview. */
export function IssueListItem({
  issue,
  selected = false,
  linked = false,
  outOfFilter = null,
  pipeline = null,
  work = [],
  now,
  onSelect,
}: {
  issue: Issue;
  selected?: boolean;
  linked?: boolean;
  /** Why the issue, changed since the list was read, no longer matches its filter. It stays, dimmed, until the next refresh. */
  outOfFilter?: string | null;
  /** The issue's pipeline, when a session was started from it. */
  pipeline?: IssuePipeline | null;
  /** Who is working on it, on this Mac and elsewhere, the most telling first (#441). */
  work?: IssueWorker[];
  now?: number;
  onSelect?: () => void;
}) {
  useMinute();
  const assignees = issue.assignees ?? (issue.assignee ? [issue.assignee] : []);
  // The pipeline already describes its author, wherever that session runs.
  const workers = pipeline ? work.filter((worker) => !isPipelineAuthor(worker, pipeline)) : work;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected || undefined}
      data-issue-row={`${issue.provider}:${issue.id}`}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
        selected ? "bg-(--control-hover)" : onSelect ? "hover:bg-(--control)" : "cursor-default",
        outOfFilter && "opacity-60",
      )}
    >
      {/* A row that claims no state, for an issue its tracker no longer lists, gets no open-issue green. */}
      <CircleDot
        className={cn(
          "mt-[3px] size-3.5 shrink-0",
          !issue.state ? "text-faint" : issue.stateType === "started" ? "text-warning" : issue.stateType === "completed" ? "text-merged" : issue.stateType === "canceled" ? "text-faint" : "text-add",
        )}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-code text-faint">{issue.identifier}</span>
          <span className={cn("min-w-0 flex-1 truncate text-body", outOfFilter ? "text-muted-foreground" : "text-foreground")}>{issue.title}</span>
          <AvatarStack people={assignees} avatarClassName="size-4" className="self-center" />
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-support text-faint">
          {issue.state && <span>{issue.state}</span>}
          {issue.labels.slice(0, 4).map((label) => (
            <span key={label.name} className="flex items-center gap-1">
              <span className="size-2 rounded-full" style={{ background: label.color ? `#${label.color}` : "var(--ink-faint)" }} />
              {label.name}
            </span>
          ))}
          {outOfFilter && <span className="text-warning" title="It leaves the list on the next refresh.">{outOfFilter}</span>}
          {issue.updatedAt && <span>{issue.state ? "· " : ""}{relativeTime(issue.updatedAt)}</span>}
          {pipeline && (() => {
            const headline = pipelineHeadline(pipeline);
            return (
              <StateWord tone={pipelineStateWordTone(headline.tone)} live={headline.tone === "info"}>
                {headline.label}
              </StateWord>
            );
          })()}
          {workers.length > 0 ? <IssueWorkChip workers={workers} now={now} /> : !pipeline && linked && <span className="flex items-center gap-1 text-info"><Link2 className="size-3" /> Session</span>}
        </div>
      </div>
    </button>
  );
}
