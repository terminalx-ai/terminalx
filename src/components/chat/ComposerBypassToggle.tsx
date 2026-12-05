import { ShieldOff } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";

/**
 * First-class Bypass permissions toggle pill for both the active chat composer
 * and the Home / New Session composer. Sits quietly next to the Model selector
 * and switches cleanly between Bypass (`bypassPermissions`) and the previous
 * guarded permission mode.
 */
export function ComposerBypassToggle({
  active,
  pending = false,
  disabled = false,
  lockReason = null,
  onToggle,
  testId = "composer-bypass-toggle",
}: {
  active: boolean;
  pending?: boolean;
  disabled?: boolean;
  lockReason?: string | null;
  onToggle: () => void;
  testId?: string;
}) {
  const tooltip = lockReason
    ? lockReason
    : pending
      ? "Switching to Bypass permissions"
      : active
        ? "Bypass permissions on — click to turn off"
        : "Enable Bypass permissions (run without asking)";

  return (
    <WithTooltip label={tooltip} side="top">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-pressed={active}
        aria-label={lockReason ? `Bypass permissions: ${lockReason}` : active ? "Bypass permissions on" : "Bypass permissions"}
        title={tooltip}
        disabled={disabled || !!lockReason}
        onClick={onToggle}
        data-testid={testId}
        data-bypass-active={active ? "true" : "false"}
        className={cn(
          "h-7 shrink-0 gap-1 rounded-full border px-2 text-xs transition-colors",
          active
            ? "border-warning/35 bg-warning/12 font-medium text-warning hover:bg-warning/20 hover:text-warning"
            : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
        )}
      >
        <ShieldOff className="size-3.5 shrink-0" aria-hidden />
        <span>Bypass</span>
      </Button>
    </WithTooltip>
  );
}
