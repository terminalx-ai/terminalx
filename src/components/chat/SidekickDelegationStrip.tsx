import { useState } from "react";
import { ChevronDown, ChevronUp, GitFork, Lock, X } from "@/icons";
import { cn } from "@/lib/cn";
import { formatCompactTokenCount } from "./LeadSidekickLoadoutCard";

export interface SidekickDelegationFinding {
  /** File path and optional line range, e.g. `src/policy/sessionScope.ts:34-61`. */
  location: string;
  /** Concise distilled note handed back to the Lead model. */
  detail: string;
}

export interface SidekickDelegationStripProps {
  /** Display name of the Sidekick model (e.g. "Claude Haiku 5.5", "Local Ollama"). */
  sidekickLabel: string;
  /** Compact summary line shown in the collapsed strip (e.g. "searched 18 files → 1.1 KB summary"). */
  summary: string;
  /** Estimated Lead context tokens saved on this delegated step. */
  estimatedLeadTokensSaved: number;
  /** Optional raw tokens inspected before distillation. */
  rawTokens?: number;
  /** Optional compact summary tokens handed back to Lead. */
  summaryTokens?: number;
  /** Optional duration in milliseconds (e.g. 1400 -> "1.4s"). */
  durationMs?: number;
  /** Whether the Read-Only Sidekick sandbox lock was enforced (defaults to true). */
  readOnlyEnforced?: boolean;
  /** Structured file:line findings displayed when expanded. */
  findings?: readonly SidekickDelegationFinding[];
  /** Optional plain distilled brief text shown when expanded. */
  distilledText?: string;
  /** Optional sandbox tool list note shown in the expanded footer. */
  sandboxToolsNote?: string;
  /** Initial expanded state (defaults to false to keep the Lead transcript uncluttered). */
  defaultExpanded?: boolean;
  /** Optional callback when the user clicks a file:line location. */
  onOpenLocation?: (location: string) => void;
  /** Optional dismiss handler when rendered as a live delegation strip above the composer. */
  onDismiss?: () => void;
  className?: string;
}

function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs >= 1000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.round(durationMs)}ms`;
}

export function SidekickDelegationStrip({
  sidekickLabel,
  summary,
  estimatedLeadTokensSaved,
  rawTokens,
  summaryTokens,
  durationMs,
  readOnlyEnforced = true,
  findings = [],
  distilledText,
  sandboxToolsNote = "read_file, grep_search, log_slice (writes blocked)",
  defaultExpanded = false,
  onOpenLocation,
  onDismiss,
  className,
}: SidekickDelegationStripProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const savedLabel = `~${formatCompactTokenCount(estimatedLeadTokensSaved)} lead tokens saved`;
  const durationLabel = durationMs != null ? formatDuration(durationMs) : "";
  const reductionPct =
    rawTokens != null && rawTokens > 0 && summaryTokens != null && summaryTokens >= 0
      ? Math.max(0, Math.min(100, ((rawTokens - summaryTokens) / rawTokens) * 100))
      : null;

  return (
    <div
      data-testid="sidekick-delegation-strip"
      data-expanded={expanded ? "true" : "false"}
      className={cn(
        "overflow-hidden rounded-card border border-card-edge bg-composer text-card-foreground transition-colors",
        className,
      )}
    >
      <div className="flex items-stretch">
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="sidekick-delegation-toggle"
          onClick={() => setExpanded((was) => !was)}
          className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors outline-none hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              data-testid="sidekick-delegation-badge"
              className="inline-flex items-center gap-1 rounded-pill border border-thinking/30 bg-thinking/15 px-2 py-0.5 text-3xs font-medium text-thinking"
            >
              <GitFork aria-hidden className="size-3 shrink-0" />
              <span>Sidekick · {sidekickLabel}</span>
            </span>

            <span data-testid="sidekick-delegation-summary" className="text-xs text-secondary-foreground">
              {summary}
            </span>

            <span
              data-testid="sidekick-delegation-savings"
              className="text-xs font-medium text-success tabular-nums"
            >
              · {savedLabel}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {readOnlyEnforced && (
              <span
                data-testid="sidekick-delegation-readonly"
                className="inline-flex items-center gap-1 rounded-md border border-pill-success-border bg-pill-success-bg px-1.5 py-0.5 text-3xs font-medium text-pill-success-fg"
              >
                <Lock aria-hidden className="size-2.5 shrink-0" />
                <span>Read-Only</span>
              </span>
            )}
            {durationLabel && (
              <span
                data-testid="sidekick-delegation-duration"
                className="font-mono text-3xs text-faint tabular-nums"
              >
                {durationLabel}
              </span>
            )}
            {expanded ? (
              <ChevronUp aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </div>
        </button>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss Sidekick summary"
            data-testid="sidekick-delegation-dismiss"
            className="inline-flex shrink-0 items-center justify-center border-l border-hairline px-2 text-muted-foreground transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <X aria-hidden className="size-3" />
          </button>
        )}
      </div>

      {expanded && (
        <div
          data-testid="sidekick-delegation-body"
          className="space-y-2.5 border-t border-hairline bg-shell px-3.5 py-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-3xs text-muted-foreground">
            <span className="font-medium uppercase tracking-wider">
              Distilled brief handed to Lead
            </span>
            {rawTokens != null && summaryTokens != null && (
              <span data-testid="sidekick-delegation-compression" className="font-mono tabular-nums">
                {formatCompactTokenCount(rawTokens)} raw tokens → {formatCompactTokenCount(summaryTokens)} summary
                {reductionPct != null ? ` (${reductionPct.toFixed(1)}% reduced)` : ""}
              </span>
            )}
          </div>

          {findings.length > 0 && (
            <div data-testid="sidekick-delegation-findings" className="space-y-1.5">
              {findings.map((finding, index) => (
                <div
                  key={`${finding.location}-${index}`}
                  data-testid={`sidekick-finding-${index}`}
                  className="flex flex-wrap items-baseline justify-between gap-2 rounded-control border border-hairline bg-card px-2.5 py-1.5"
                >
                  {onOpenLocation ? (
                    <button
                      type="button"
                      onClick={() => onOpenLocation(finding.location)}
                      className="font-mono text-2xs text-info underline-offset-2 hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded"
                    >
                      {finding.location}
                    </button>
                  ) : (
                    <span className="font-mono text-2xs text-info">{finding.location}</span>
                  )}
                  <span className="text-2xs text-secondary-foreground">{finding.detail}</span>
                </div>
              ))}
            </div>
          )}

          {distilledText && (
            <p
              data-testid="sidekick-delegation-text"
              className="rounded-control border border-hairline bg-card px-2.5 py-2 text-2xs leading-relaxed text-secondary-foreground whitespace-pre-wrap"
            >
              {distilledText}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-3xs text-faint">
            <span>Sidekick tool sandbox: {sandboxToolsNote}</span>
            {readOnlyEnforced && <span className="font-medium text-success">0 edits attempted</span>}
          </div>
        </div>
      )}
    </div>
  );
}
