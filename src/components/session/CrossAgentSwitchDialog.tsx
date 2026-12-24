import { useRef } from "react";
import { ArrowRight } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import type { ContextMode } from "@/lib/continuation";

export interface CrossAgentSwitchDialogProps {
  open: boolean;
  fromAgent: string;
  toAgent: string;
  /** Optional provider ids (`claude`, `antigravity`, `codex`, …) used to render brand marks. */
  fromProvider?: string;
  toProvider?: string;
  toModel?: string | null;
  canContinue?: boolean;
  /** Structured reason why carrying context is unavailable (`"offline" | "old-runtime" | "need-admin"`). */
  handoffOffReason?: "offline" | "old-runtime" | "need-admin" | null;
  /** Optional explicit message explaining why carrying context is unavailable. */
  handoffOffMessage?: string | null;
  /** Context carry-over mode shown directly in the dialog so switching takes 1 click (no 2nd modal). */
  contextMode?: ContextMode;
  onContextModeChange?: (mode: ContextMode) => void;
  busy?: boolean;
  /** True while waking a stopped/asleep workspace before switching or opening a new tab. */
  waking?: boolean;
  /** Which action is currently in flight (`"continue"` | `"new-tab"`), so the matching button shows progress. */
  busyAction?: "continue" | "new-tab" | null;
  error?: string | null;
  /** When this session already has an open chat tab for `toAgent`, return to it directly as the primary action. */
  onBackToExistingTab?: () => void;
  onContinue: () => void;
  onNewTab: () => void;
  onCancel: () => void;
}

/**
 * Picking another agent's model in a chat with history switches at once (P6). This dialog opens only when that switch
 * did not start (it says why and offers a retry, with the Focused/Full choice) or cannot be done here, and offers an
 * empty chat in the target agent instead.
 */
export function CrossAgentSwitchDialog({
  open,
  fromAgent,
  toAgent,
  fromProvider,
  toProvider,
  toModel,
  canContinue = true,
  handoffOffReason = null,
  handoffOffMessage = null,
  contextMode = "focused",
  onContextModeChange,
  busy = false,
  waking = false,
  busyAction = null,
  error = null,
  onBackToExistingTab,
  onContinue,
  onNewTab,
  onCancel,
}: CrossAgentSwitchDialogProps) {
  const primaryRef = useRef<HTMLButtonElement>(null);
  const targetLabel = toModel?.trim() ? `${toAgent} · ${toModel.trim()}` : toAgent;
  const isBusy = busy || waking;
  const wakingContinue = waking && (busyAction === "continue" || (busyAction == null && canContinue));
  const wakingNewTab = waking && (busyAction === "new-tab" || (busyAction == null && !canContinue));
  const unavailableDescription =
    handoffOffMessage?.trim() ||
    (handoffOffReason === "old-runtime"
      ? `This workspace's runtime is too old to carry context to ${toAgent}. Update or restart the workspace, or start a new empty ${toAgent} chat instead.`
      : handoffOffReason === "need-admin"
        ? `Only a workspace admin can carry context to ${toAgent} here.`
        : `This chat's context can't be carried to ${toAgent} here. Start a new empty ${toAgent} chat instead.`);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !isBusy) onCancel();
      }}
    >
      <DialogContent
        width="max-w-[26rem]"
        showClose={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          primaryRef.current?.focus();
        }}
        data-testid="cross-agent-switch-dialog"
      >
        {(fromProvider || toProvider) && (
          <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground" data-testid="cross-agent-logos">
            {fromProvider && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-veil-raised px-2 py-0.5 text-foreground/90">
                <AgentMark id={fromProvider} className="size-3.5 shrink-0" decorative brand />
                <span>{fromAgent}</span>
              </span>
            )}
            {fromProvider && toProvider && <ArrowRight className="size-3 shrink-0 text-faint" aria-hidden />}
            {toProvider && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-veil-raised px-2 py-0.5 font-medium text-foreground">
                <AgentMark id={toProvider} className="size-3.5 shrink-0" decorative brand />
                <span>{toAgent}</span>
              </span>
            )}
          </div>
        )}
        {/* Picking the model already switches; this opens only when that did not start, or cannot be done here. */}
        <DialogTitle className="text-sm font-semibold text-foreground">
          {error ? `Couldn't switch to ${targetLabel}` : `Switch to ${targetLabel}?`}
        </DialogTitle>
        <DialogDescription className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          {error
            ? `This chat is still on ${fromAgent}. Try again, or start a new empty ${toAgent} chat.`
            : canContinue
              ? `This chat runs ${fromAgent}. Continue here with handoff context to keep everything in one session.`
              : unavailableDescription}
        </DialogDescription>

        {canContinue && onContextModeChange && (
          <div
            className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-hairline bg-veil/60 px-2.5 py-1.5"
            data-testid="cross-agent-context-mode"
          >
            <span className="text-xs text-muted-foreground">Context to carry over</span>
            <div className="inline-flex rounded-md bg-veil-raised p-0.5 text-xs" role="radiogroup" aria-label="Context to carry over">
              <button
                type="button"
                role="radio"
                aria-checked={contextMode === "focused"}
                disabled={busy}
                onClick={() => onContextModeChange("focused")}
                className={cn(
                  "rounded-sm px-2 py-0.5 transition-colors",
                  contextMode === "focused" ? "bg-popover font-medium text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                Focused
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={contextMode === "full"}
                disabled={busy}
                onClick={() => onContextModeChange("full")}
                className={cn(
                  "rounded-sm px-2 py-0.5 transition-colors",
                  contextMode === "full" ? "bg-popover font-medium text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                Full history
              </button>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="mt-3 rounded-md bg-pill-error-bg px-2.5 py-1.5 text-xs text-pill-error-fg ring-1 ring-inset ring-pill-error-border">
            {error}
          </p>
        )}

        <div className="mt-4 flex flex-col gap-2">
          {onBackToExistingTab && (
            <Button
              ref={primaryRef}
              variant="default"
              size="sm"
              className="w-full justify-start gap-2 text-left"
              onClick={onBackToExistingTab}
              data-testid="cross-agent-back-to-existing"
            >
              {toProvider && <AgentMark id={toProvider} className="size-3.5 shrink-0" decorative />}
              <span className="min-w-0 truncate">Back to your {toAgent} chat</span>
            </Button>
          )}
          {canContinue && (
            <Button
              ref={onBackToExistingTab ? undefined : primaryRef}
              variant={onBackToExistingTab ? "secondary" : "default"}
              size="sm"
              disabled={isBusy}
              className="w-full justify-start gap-2 text-left"
              onClick={onContinue}
              data-testid="cross-agent-continue"
            >
              {wakingContinue || (isBusy && busyAction !== "new-tab") ? (
                <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
              ) : (
                toProvider && <AgentMark id={toProvider} className="size-3.5 shrink-0" decorative />
              )}
              <span className="min-w-0 truncate">
                {wakingContinue
                  ? "Waking the workspace…"
                  : isBusy && busyAction !== "new-tab"
                    ? `Continuing in ${targetLabel}…`
                    : `Continue this chat in ${targetLabel}`}
              </span>
            </Button>
          )}
          <Button
            ref={!onBackToExistingTab && !canContinue ? primaryRef : undefined}
            variant={onBackToExistingTab ? "outline" : "secondary"}
            size="sm"
            disabled={isBusy}
            className="w-full justify-start gap-2 text-left"
            onClick={onNewTab}
            data-testid="cross-agent-new-tab"
          >
            {wakingNewTab || (isBusy && busyAction === "new-tab") ? (
              <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
            ) : (
              toProvider && <AgentMark id={toProvider} className="size-3.5 shrink-0" decorative brand />
            )}
            <span className="min-w-0 truncate">
              {wakingNewTab
                ? "Waking the workspace…"
                : error && !canContinue
                  ? `Retry new empty ${toAgent} chat`
                  : `New empty ${toAgent} chat`}
            </span>
          </Button>
          <div className="mt-1 flex justify-end">
            <Button
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={onCancel}
              data-testid="cross-agent-cancel"
            >
              Cancel
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
