import { useRef } from "react";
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
  toModel?: string | null;
  canContinue?: boolean;
  onContinue: () => void;
  onNewTab: () => void;
  onCancel: () => void;
}

/**
 * Choice dialog when picking another agent's model in a tab that already has conversation history (P6).
 * Offers continuing the chat in the target agent (with handoff context + preselected model/effort)
 * or opening a new empty tab, instead of silently jumping away.
 */
export function CrossAgentSwitchDialog({
  open,
  fromAgent,
  toAgent,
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
        <DialogTitle className="text-sm font-semibold text-foreground">
          Switch to {targetLabel}?
        </DialogTitle>
        <DialogDescription className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          This tab runs {fromAgent}. A tab keeps its agent, so the switch opens a new tab.
        </DialogDescription>

        <div className="mt-4 flex flex-col gap-2">
          {canContinue && (
            <Button
              ref={primaryRef}
              variant="default"
              size="sm"
              className="w-full justify-start text-left"
              onClick={onContinue}
              data-testid="cross-agent-continue"
            >
              <span className="min-w-0 truncate">Continue this chat in {targetLabel}</span>
            </Button>
          )}
          <Button
            ref={canContinue ? undefined : primaryRef}
            variant="secondary"
            size="sm"
            className="w-full justify-start text-left"
            onClick={onNewTab}
            data-testid="cross-agent-new-tab"
          >
            <span className="min-w-0 truncate">New empty {toAgent} tab</span>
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
