import { useRef } from "react";
import { ArrowRight } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

export interface CrossAgentSwitchDialogProps {
  open: boolean;
  fromAgent: string;
  toAgent: string;
  /** Optional provider ids (`claude`, `antigravity`, `codex`, …) used to render brand marks. */
  fromProvider?: string;
  toProvider?: string;
  toModel?: string | null;
  canContinue?: boolean;
  onContinue: () => void;
  onNewTab: () => void;
  onCancel: () => void;
}

/**
 * Choice dialog when picking another agent's model in a chat that already has conversation history (P6).
 * Offers continuing the chat in the target agent (with handoff context + preselected model/effort)
 * or opening a new empty chat, instead of silently jumping away.
 */
export function CrossAgentSwitchDialog({
  open,
  fromAgent,
  toAgent,
  fromProvider,
  toProvider,
  toModel,
  canContinue = true,
  onContinue,
  onNewTab,
  onCancel,
}: CrossAgentSwitchDialogProps) {
  const primaryRef = useRef<HTMLButtonElement>(null);
  const targetLabel = toModel?.trim() ? `${toAgent} · ${toModel.trim()}` : toAgent;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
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
        <DialogTitle className="text-sm font-semibold text-foreground">
          Switch to {targetLabel}?
        </DialogTitle>
        <DialogDescription className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          This chat runs {fromAgent}. Each chat keeps its provider, so switching opens a new chat.
        </DialogDescription>

        <div className="mt-4 flex flex-col gap-2">
          {canContinue && (
            <Button
              ref={primaryRef}
              variant="default"
              size="sm"
              className="w-full justify-start gap-2 text-left"
              onClick={onContinue}
              data-testid="cross-agent-continue"
            >
              {toProvider && <AgentMark id={toProvider} className="size-3.5 shrink-0" decorative />}
              <span className="min-w-0 truncate">Continue this chat in {targetLabel}</span>
            </Button>
          )}
          <Button
            ref={canContinue ? undefined : primaryRef}
            variant="secondary"
            size="sm"
            className="w-full justify-start gap-2 text-left"
            onClick={onNewTab}
            data-testid="cross-agent-new-tab"
          >
            {toProvider && <AgentMark id={toProvider} className="size-3.5 shrink-0" decorative brand />}
            <span className="min-w-0 truncate">New empty {toAgent} chat</span>
          </Button>
          <div className="mt-1 flex justify-end">
            <Button
              variant="ghost"
              size="sm"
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
