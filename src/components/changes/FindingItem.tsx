import { Button } from "@/components/ui/button";
import { StateWord, type Tone } from "@/components/ui/page";
import { cn } from "@/lib/cn";
import type { FindingCategory, FindingSeverity, InlineReviewCommentResult, ReviewFinding } from "@/lib/semanticReview";
import { InlinePrCommentComposer, PostedPrCommentBadge, type InlinePrCommentComposerProps } from "./InlinePrComment";

export const SEVERITY: Record<FindingSeverity, { label: string; tone: Tone }> = {
  critical: { label: "Critical", tone: "failed" },
  warning: { label: "Warning", tone: "attention" },
  info: { label: "Info", tone: "neutral" },
};

const CATEGORY_LABEL: Record<FindingCategory, string> = {
  security: "Security",
  correctness: "Correctness",
  concurrency: "Concurrency",
  resourceLeak: "Resource leak",
  performance: "Performance",
  errorHandling: "Error handling",
};

export function formatFindingLineSpan(finding: Pick<ReviewFinding, "startLine" | "endLine">): string {
  return finding.endLine > finding.startLine
    ? `L${finding.startLine}-L${finding.endLine}`
    : `L${finding.startLine}`;
}

/** Who found it: an agent and its model, or the checks that run on this computer. */
export function formatHarnessLabel(finding: Pick<ReviewFinding, "harnessUsed" | "modelUsed">): string {
  const model = finding.modelUsed?.trim();
  const harness = finding.harnessUsed.trim();
  if (harness === "static-analyzer") return "Built-in checks";
  return model && model !== harness ? `${harness} · ${model}` : harness || "Agent";
}

/**
 * One finding, the same in the findings panel and under its lines in the guided review: how bad it is, what it is, and
 * the one thing to do about it. What was put in the message to the agent says so in place of the button that did it. A pull request
 * comment is offered only where there is a pull request, a fix only where there is an agent to ask.
 */
export function FindingItem({ finding, idPrefix, sent, sending, onFix, onReset, onInspect, comment, posted, prNumber, className }: {
  finding: ReviewFinding;
  /** Told apart in tests and by screen readers: "inline" in the guide, "bug-catcher" in the panel. */
  idPrefix: "inline" | "bug-catcher";
  sent: boolean;
  sending: boolean;
  onFix?: () => void;
  onReset: () => void;
  onInspect?: () => void;
  comment: { open: boolean; posting: boolean; onToggle: () => void; composer: Omit<InlinePrCommentComposerProps, "anchorKey" | "testIdPrefix"> } | null;
  posted?: InlineReviewCommentResult;
  prNumber?: number | null;
  className?: string;
}) {
  const severity = SEVERITY[finding.severity];
  const place = `${finding.filePath}:${formatFindingLineSpan(finding)}`;
  const sure = `${Math.round(Math.min(1, Math.max(0, finding.confidence)) * 100)}% sure`;
  return (
    <article data-testid={`${idPrefix}-finding-${finding.id}`} data-severity={finding.severity} className={cn("min-w-0", className)}>
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <StateWord tone={severity.tone} className="shrink-0">{severity.label}</StateWord>
        <span className="flex min-w-0 gap-1.5 text-support text-faint" title={sure}>
          {idPrefix === "inline" && <><span className="shrink-0 tabular-nums">{formatFindingLineSpan(finding)}</span><span aria-hidden>·</span></>}
          <span className="shrink-0">{CATEGORY_LABEL[finding.category]}</span>
          <span aria-hidden>·</span>
          <span data-testid={`${idPrefix}-harness-${finding.id}`} className="truncate">{formatHarnessLabel(finding)}</span>
        </span>
      </div>
      <h3 className="mt-1 text-body font-medium break-words text-foreground">{finding.title}</h3>
      {onInspect ? (
        <button type="button" data-testid={`${idPrefix}-inspect-${finding.id}`} title={`Show ${place} in the diff`} onClick={onInspect}
          className="block max-w-full truncate rounded font-mono text-dense text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">{place}</button>
      ) : idPrefix !== "inline" && <p className="truncate font-mono text-dense text-muted-foreground" title={place}>{place}</p>}
      <p className="mt-1.5 text-dense leading-relaxed break-words text-secondary-foreground">{finding.explanation}</p>
      {finding.suggestedFix && <p className="mt-1.5 border-s border-hairline-strong ps-3 text-support leading-relaxed break-words text-muted-foreground"><span className="sr-only">Suggested fix: </span>{finding.suggestedFix}</p>}
      <div className="mt-2 flex min-h-6.5 flex-wrap items-center gap-1">
        {sent ? (
          <span role="status" data-testid={`${idPrefix}-dispatched-${finding.id}`} className="tx-unfold flex items-center gap-1 pe-1">
            <StateWord tone="done">In your message</StateWord>
            <Button size="xs" variant="ghost" onClick={onReset} title="Ask again about this finding">Ask again</Button>
          </span>
        ) : onFix && (
          <Button size="xs" variant="secondary" busy={sending} data-testid={`${idPrefix}-autofix-${finding.id}`} onClick={onFix}>Ask agent to fix</Button>
        )}
        {comment && !posted && <Button size="xs" variant="ghost" aria-expanded={comment.open} disabled={comment.posting} data-testid={`${idPrefix}-comment-pr-${finding.id}`} onClick={comment.onToggle}>Comment on PR</Button>}
      </div>
      {posted && <PostedPrCommentBadge result={posted} prNumber={prNumber} testId={`${idPrefix}-pr-posted-${finding.id}`} />}
      {comment?.open && <InlinePrCommentComposer {...comment.composer} anchorKey={finding.id} testIdPrefix={`${idPrefix}-pr`} />}
    </article>
  );
}
