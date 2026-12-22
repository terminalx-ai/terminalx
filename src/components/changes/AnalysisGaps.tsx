import { TriangleAlert } from "@/icons";
import { cn } from "@/lib/cn";

/** A changed file the review analysis did not see, and why. */
export interface AnalysisGap {
  path: string;
  reason: "unread" | "too-large";
}

const REASON: Record<AnalysisGap["reason"], string> = { unread: "did not load", "too-large": "too large" };
const NAMED = 5;

/** Says which files an analysis left out, so it never looks complete when it is not. Nothing when it saw them all. */
export function AnalysisGapsNotice({ gaps, className }: { gaps: readonly AnalysisGap[]; className?: string }) {
  if (!gaps.length) return null;
  const more = gaps.length - NAMED;
  return (
    <div role="note" data-testid="analysis-gaps" className={cn("flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-foreground", className)}>
      <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <div className="min-w-0">
        <p className="font-medium">{gaps.length === 1 ? "1 file is" : `${gaps.length} files are`} not in this analysis</p>
        <ul className="mt-0.5 text-muted-foreground" title={gaps.map((gap) => gap.path).join("\n")}>
          {gaps.slice(0, NAMED).map((gap) => (
            <li key={gap.path}><span className="break-all font-mono">{gap.path}</span> <span className="whitespace-nowrap">({REASON[gap.reason]})</span></li>
          ))}
          {more > 0 && <li>and {more} more</li>}
        </ul>
      </div>
    </div>
  );
}
