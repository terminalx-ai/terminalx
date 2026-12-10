import { useState, type ReactNode } from "react";
import { Check, FileText, Loader2, X } from "@/icons";
import { cn } from "@/lib/cn";
import type { ChatLinkContext } from "@/lib/chatLinks";
import type { StepResult } from "@/lib/stepResult";
import { formatDuration } from "@/lib/time";
import { ChatLink } from "./ChatLink";
import { LinkedText } from "./LinkedText";

const FOLD_LINES = 12;

/** Where a step went, as `host › path`. */
export function stepTargetLabel(result: StepResult): string | null {
  if (!result.target) return null;
  return result.target.path ? `${result.target.host} › ${result.target.path}` : result.target.host;
}

/**
 * One agent step as a compact row: whether it worked, what it did, where,
 * and how it ended. A click opens its goal, result, screenshot, output file
 * and, folded, its raw output.
 */
export function StepResultRow({
  result,
  running = false,
  durationMs,
  linkContext,
  defaultOpen = false,
  className,
}: {
  result: StepResult;
  running?: boolean;
  durationMs?: number | null;
  linkContext?: ChatLinkContext;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const where = stepTargetLabel(result);
  const failed = !running && !result.ok;
  const ending = running ? "Running…" : [result.summary, durationMs != null ? formatDuration(durationMs) : null].filter(Boolean).join(" · ");

  return (
    <div className={cn("min-w-0", className)} data-testid="step-result" data-ok={running ? undefined : String(result.ok)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1 text-left text-xs transition-colors outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        {running ? (
          <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin text-warning" data-testid="step-result-running" />
        ) : failed ? (
          <X aria-hidden className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Check aria-hidden className="size-3.5 shrink-0 text-add" />
        )}
        <span className="shrink-0 font-medium text-foreground">{result.action}</span>
        {where && <span className="min-w-0 truncate text-muted-foreground" title={where}>{where}</span>}
        <span
          className={cn("ml-auto shrink-0 pl-2 tabular-nums", failed ? "text-destructive" : "text-faint")}
          data-testid="step-result-summary"
        >
          {ending}
        </span>
      </button>
      {open && (
        <div className="mb-1 ml-7 mr-2 mt-0.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs" data-testid="step-result-details">
          {result.intent && <Fact label="Goal"><LinkedText text={result.intent} context={linkContext} /></Fact>}
          <Fact label="Result">
            {result.error ? (
              <span className="text-destructive">
                {result.error.message}
                {result.error.code && result.error.code !== result.error.message && <span className="text-faint"> ({result.error.code})</span>}
              </span>
            ) : (
              <span className="text-foreground">{running ? "Running…" : result.summary}</span>
            )}
          </Fact>
          {(result.screenshotSrc || result.screenshot) && (
            <Fact label="Screenshot">
              {result.screenshotSrc ? (
                <img
                  src={result.screenshotSrc}
                  alt={`Screenshot of ${result.target?.host ?? "the page"}`}
                  className="max-h-40 max-w-full rounded-md object-contain hairline"
                />
              ) : (
                <span className="text-muted-foreground">Saved with the step</span>
              )}
            </Fact>
          )}
          {result.file && (
            <Fact label="Output">
              <span data-testid="step-result-file" className="inline-flex max-w-full">
                {result.filePath && linkContext ? (
                  <ChatLink href={result.filePath} context={linkContext} file title={result.file}>{result.file}</ChatLink>
                ) : (
                  <span className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-md bg-veil-raised px-2 text-xs font-medium text-foreground">
                    <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate">{result.file}</span>
                  </span>
                )}
              </span>
            </Fact>
          )}
          <details className="col-span-2 mt-0.5 min-w-0" data-testid="step-result-raw">
            <summary className="w-fit cursor-pointer rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
              Show raw output
            </summary>
            <FoldedJson json={result.raw} className="mt-1" />
          </details>
        </div>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <span className="text-faint">{label}</span>
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </>
  );
}

/**
 * Prettified JSON, folded after twelve lines so a long result does not push
 * the chat away; the rest is one click away.
 */
export function FoldedJson({
  json,
  failed = false,
  linkContext,
  className,
  sectionProps,
}: {
  json: string;
  failed?: boolean;
  linkContext?: ChatLinkContext;
  className?: string;
  /** Marks the text for the chat's search. */
  sectionProps?: Record<string, string>;
}) {
  const [all, setAll] = useState(false);
  const lines = json.split("\n");
  const folds = lines.length > FOLD_LINES;
  const shown = folds && !all ? lines.slice(0, FOLD_LINES).join("\n") : json;
  return (
    <div className={cn("min-w-0", className)}>
      <pre
        className={cn(
          "max-h-[280px] overflow-auto scrollbar-thin rounded-xl bg-well/60 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
        data-testid="folded-json"
      >
        <span {...sectionProps}><LinkedText text={shown} context={linkContext} /></span>
      </pre>
      {folds && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="mt-0.5 rounded px-1 text-2xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {all ? "Show less" : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  );
}
