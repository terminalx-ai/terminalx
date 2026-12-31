import { CircleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { DropdownMenuItem } from "@/components/ui/menu";

/**
 * What the model picker says, beside its Model row, while the agent's models
 * load, and the card it shows when the agent answered with none.
 */
export function ModelPickerEmpty({ agent, signIn, other, loading, retrying, onRetry, onOpenSettings }: {
  agent: string;
  /** Whose account the agent signs in with ("ChatGPT" for Codex), when it is not the agent's own. */
  signIn?: string;
  /** The other agent, whose models may still work. */
  other?: string;
  loading: boolean;
  retrying: boolean;
  onRetry: () => void;
  onOpenSettings: () => void;
}) {
  if (loading || retrying) {
    return (
      <div className="tx-late flex items-center gap-2 px-3 py-2.5 text-support text-muted-foreground" role="status" data-testid="model-picker-loading">
        <ProcessingMark tone="current" decorative className="size-3.5" />
        Loading {agent} models…
      </div>
    );
  }
  return (
    <div data-testid="model-picker-empty" className="p-1">
      <div className="flex items-start gap-2.5 px-2.5 pb-2 pt-2.5">
        <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="min-w-0">
          <p className="text-body font-medium leading-snug text-foreground">No models from {agent}</p>
          <p className="mt-1 text-support leading-relaxed text-muted-foreground">
            {agent} answered with an empty model list. Its {signIn ? `${signIn} ` : ""}sign-in may have expired: check it in Settings → Agents.
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-1 px-1.5 pb-1.5 pl-7">
        <DropdownMenuItem onSelect={onOpenSettings} className="tx-control rounded-[8px] px-2.5 py-1 text-body">Open Settings → Agents</DropdownMenuItem>
        <DropdownMenuItem onSelect={(e) => { e.preventDefault(); onRetry(); }} className="rounded-[8px] px-2.5 py-1 text-body">Retry</DropdownMenuItem>
      </div>
      {other ? <p className="border-t border-hairline px-2.5 pb-1.5 pt-2 text-support text-muted-foreground">{other} models still work. Pick {other} under Agent; it opens in a new tab.</p> : null}
    </div>
  );
}
