import { useMemo } from "react";
import { ExternalLink } from "@/icons";
import { Button } from "@/components/ui/button";
import { StateWord } from "@/components/ui/page";
import { cn } from "@/lib/cn";
import { openExternalWebUrl, validateExternalWebUrl } from "@/lib/externalUrl";
import {
  MAX_INLINE_PR_COMMENT_BYTES,
  getInlinePrCommentByteLength,
  isInlinePrCommentBodyValid,
  isPrReviewContextReady,
  type InlineReviewCommentResult,
  type InlineReviewCommentSide,
} from "@/lib/semanticReview";

export interface InlinePrCommentComposerProps {
  anchorKey: string;
  prNumber: number;
  filePath: string;
  line: number;
  side: InlineReviewCommentSide;
  draft: string;
  onDraftChange: (next: string) => void;
  posting: boolean;
  error: string | null;
  onSubmit: () => void;
  onCancel: () => void;
  testIdPrefix: string;
  /** Local workspace path validated before enabling submission. */
  workspacePath?: string | null;
  /** Active PR head commit SHA validated before enabling submission. */
  commitSha?: string | null;
  /** True when the connected remote runtime advertises `semantic-review/1`. */
  remoteCapable?: boolean;
}

/** The size is said only once it is close to what GitHub takes: until then nobody acts on it. */
const SIZE_SAID_FROM = MAX_INLINE_PR_COMMENT_BYTES * 0.8;

/** Writes a pull request comment on one line. Nothing is posted until its button is pressed. */
export function InlinePrCommentComposer({ anchorKey, prNumber, filePath, line, side, draft, onDraftChange, posting, error, onSubmit, onCancel, testIdPrefix, workspacePath, commitSha, remoteCapable = false }: InlinePrCommentComposerProps) {
  const byteLength = useMemo(() => getInlinePrCommentByteLength(draft), [draft]);
  const tooLong = byteLength > MAX_INLINE_PR_COMMENT_BYTES;
  const contextValid = workspacePath !== undefined || commitSha !== undefined
    ? isPrReviewContextReady(prNumber, commitSha, workspacePath, { remoteCapable })
    : true;
  const canSubmit = !posting && contextValid && isInlinePrCommentBodyValid(draft);
  const size = `${byteLength.toLocaleString()} / ${MAX_INLINE_PR_COMMENT_BYTES.toLocaleString()} bytes`;
  const shownError = error ?? (tooLong ? `This comment is too long to post (${size}). Shorten it.` : null);
  return (
    <div data-testid={`${testIdPrefix}-composer-${anchorKey}`} className="tx-unfold mt-2">
      <div className="tx-field rounded-[10px]">
        <textarea
          autoFocus
          data-testid={`${testIdPrefix}-textarea-${anchorKey}`}
          aria-label={`Inline PR review comment for ${filePath} line ${line}`}
          aria-invalid={tooLong || undefined}
          rows={4}
          value={draft}
          disabled={posting}
          placeholder={`What should change here?`}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              if (!posting) onCancel();
            } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && canSubmit) {
              event.preventDefault();
              onSubmit();
            }
          }}
          className="block w-full resize-y bg-transparent px-3 py-2 text-dense leading-relaxed text-foreground outline-none placeholder:text-faint"
        />
      </div>
      {shownError && <p role="alert" data-testid={`${testIdPrefix}-error-${anchorKey}`} className="mt-1.5 text-dense break-words text-destructive">{shownError}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 basis-40 text-support text-muted-foreground">
          On line {line}{side === "LEFT" ? " (before)" : ""}. Secrets are taken out before it is posted.
          <span data-testid={`${testIdPrefix}-bytes-${anchorKey}`} className={cn("ms-1.5 tabular-nums", tooLong && "text-destructive")} hidden={byteLength < SIZE_SAID_FROM}>{size}</span>
        </p>
        <Button size="xs" variant="ghost" disabled={posting} data-testid={`${testIdPrefix}-cancel-${anchorKey}`} onClick={onCancel}>Cancel</Button>
        <Button size="xs" variant="secondary" busy={posting} disabled={!canSubmit && !posting} data-testid={`${testIdPrefix}-submit-${anchorKey}`} onClick={onSubmit}>Post on #{prNumber}</Button>
      </div>
    </div>
  );
}

/** That a comment is on the pull request, and the way to it. */
export function PostedPrCommentBadge({ result, prNumber, testId }: { result: InlineReviewCommentResult; prNumber?: number | null; testId: string }) {
  const safeUrl = validateExternalWebUrl(result.url);
  return (
    <div role="status" data-testid={testId} className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
      <StateWord tone="done">
        Commented on {prNumber ? `#${prNumber}` : "the pull request"}, line {result.line}
        {result.redactedSecretsCount > 0 ? ` · ${result.redactedSecretsCount} redacted` : ""}
      </StateWord>
      {safeUrl && (
        <a href={safeUrl} target="_blank" rel="noopener noreferrer" data-testid={`${testId}-link`}
          onClick={(event) => { event.preventDefault(); void openExternalWebUrl(safeUrl).catch(() => {}); }}
          className="inline-flex shrink-0 items-center gap-1 rounded text-dense text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">
          View on GitHub<ExternalLink aria-hidden className="size-3" />
        </a>
      )}
    </div>
  );
}
