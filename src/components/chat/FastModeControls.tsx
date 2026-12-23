import { TriangleAlert, X, Zap } from "@/icons";
import { DropdownMenuItem, DropdownMenuSeparator, MenuShortcut } from "@/components/ui/menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useShortcutKeycaps } from "@/lib/hotkeys";

/**
 * Whether a model supports Claude Fast mode (PRO-216, designs 04.02 & 04.03).
 * Fast mode is Claude-only; Haiku models do not support it.
 */
export function supportsFastMode(harness: string, modelId?: string | null): boolean {
  if (harness !== "claude") return false;
  const id = (modelId ?? "").toLowerCase();
  if (id.includes("haiku")) return false;
  return true;
}

/**
 * Model picker row for Claude Fast mode (PRO-216, designs 04.02 & 04.03):
 * shows "Fast" / "Uses credits 2× faster", shortcut ⇧⌘E, unavailable state,
 * and requested-vs-effective mismatch when the CLI reports a different value.
 */
export function FastModeMenuRow({
  harness,
  modelId,
  modelLabel,
  effective,
  requested,
  disabled = false,
  compact = false,
  showDivider = true,
  onToggle,
}: {
  harness: string;
  modelId?: string | null;
  modelLabel: string;
  effective?: boolean | null;
  requested?: boolean | null;
  disabled?: boolean;
  compact?: boolean;
  showDivider?: boolean;
  onToggle: (next: boolean) => void;
}) {
  const keysOf = useShortcutKeycaps();
  if (harness !== "claude") return null;

  const supported = supportsFastMode(harness, modelId);
  const effectiveOn = effective === true;
  const pending = requested != null && requested !== effectiveOn;
  const keys = keysOf("composer.toggleFastMode");

  if (compact) {
    return (
      <>
        {showDivider && <div className="my-1.5 h-px bg-hairline" data-testid="fast-mode-divider" />}
        <DropdownMenuItem
          disabled={disabled || !supported}
          onSelect={(e) => {
            e.preventDefault();
            if (!supported || disabled) return;
            onToggle(!effectiveOn);
          }}
          title={
            supported
              ? `Uses credits 2× faster${keys.length > 0 ? ` (${keys.join("")})` : ""}`
              : `Not available for ${modelLabel}`
          }
          data-testid="model-picker-fast-mode"
          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Zap className={cn("size-3.5 shrink-0", effectiveOn ? "text-warning" : "text-faint")} />
            <span className="truncate">Fast</span>
          </span>
          <span
            aria-hidden
            data-testid="fast-mode-state"
            className={cn(
              "inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors",
              effectiveOn ? "justify-end bg-accent" : "justify-start bg-veil-strong",
              !supported && "opacity-40",
            )}
          >
            <span className="size-3 rounded-full bg-background shadow-xs" />
          </span>
        </DropdownMenuItem>
        {pending && (
          <div className="px-2 pt-0.5 text-2xs text-faint" data-testid="fast-mode-pending">
            {requested ? "turning on…" : "turning off…"} (effective: {effectiveOn ? "On" : "Off"})
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={disabled || !supported}
        onSelect={(e) => {
          e.preventDefault();
          if (!supported || disabled) return;
          onToggle(!effectiveOn);
        }}
        data-testid="model-picker-fast-mode"
        className="flex items-center gap-2 py-1.5"
      >
        <Zap className={cn("size-3.5 shrink-0", effectiveOn ? "text-warning" : "text-muted-foreground")} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span>Fast</span>
            {pending && (
              <span className="text-2xs text-faint" data-testid="fast-mode-pending">
                {requested ? "turning on…" : "turning off…"} (effective: {effectiveOn ? "On" : "Off"})
              </span>
            )}
          </span>
          <span className="block text-2xs text-faint">
            {supported ? "Uses credits 2× faster" : `Not available for ${modelLabel}`}
          </span>
        </span>
        {keys.length > 0 && <MenuShortcut keys={keys} />}
        <span
          aria-hidden
          data-testid="fast-mode-state"
          className={cn(
            "ml-1 inline-flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors",
            effectiveOn ? "bg-accent justify-end" : "bg-veil-strong justify-start",
            !supported && "opacity-40",
          )}
        >
          <span className="size-3 rounded-full bg-background shadow-xs" />
        </span>
      </DropdownMenuItem>
    </>
  );
}

/** Compact chip shown on the model picker trigger when Fast mode is effectively enabled. */
export function FastModeChip({ effective, requested }: { effective?: boolean | null; requested?: boolean | null }) {
  const effectiveOn = effective === true;
  const mismatch = requested != null && requested !== effectiveOn;
  if (!effectiveOn && !mismatch) return null;
  return (
    <span
      data-testid="fast-mode-chip"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-2xs font-medium",
        effectiveOn ? "bg-warning/15 text-warning" : "bg-veil text-muted-foreground",
      )}
      title={mismatch ? `Requested Fast ${requested ? "on" : "off"}; effective: ${effectiveOn ? "on" : "off"}` : "Fast mode is on"}
    >
      <Zap className="size-2.5" aria-hidden />
      <span>{effectiveOn ? "Fast on" : "Fast off"}</span>
    </span>
  );
}

/**
 * Notice bar above the composer showing Claude's Fast mode credit warning
 * (e.g. "Fast mode is off: your extra usage is out of credits") with Dismiss,
 * or a mismatch notice when requested differs from effective (PRO-216, design 04.03).
 */
export function FastModeNoticeBar({
  notice,
  effective,
  requested,
  onDismiss,
}: {
  notice?: string | null;
  effective?: boolean | null;
  requested?: boolean | null;
  onDismiss?: () => void;
}) {
  const effectiveOn = effective === true;
  const mismatch = requested != null && requested !== effectiveOn;
  if (!notice && !mismatch) return null;

  return (
    <div
      role="status"
      data-testid="fast-mode-notice"
      className="mb-2 flex items-center gap-2 rounded-lg border border-warning/35 bg-[color-mix(in_oklab,var(--color-composer)_90%,var(--color-warning)_10%)] px-3 py-1.5 text-xs text-warning shadow-surface"
    >
      <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 text-foreground/90">
        {notice ?? `Fast mode ${requested ? "on" : "off"} requested — effective state is ${effectiveOn ? "On" : "Off"}.`}
      </span>
      {notice && onDismiss && (
        <Button size="xs" variant="ghost" onClick={onDismiss} className="shrink-0 gap-1">
          <span>Dismiss</span>
          <X className="size-3" />
        </Button>
      )}
    </div>
  );
}
