import { useId, type AriaRole, type ComponentType, type ReactNode } from "react";
import { X } from "@/icons";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import { TooltipProvider, WithTooltip } from "./tooltip";

export type CornerNoticeTone = "neutral" | "working" | "attention" | "done" | "failed";
type Glyph = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

const TONE: Record<CornerNoticeTone, string> = {
  neutral: "text-muted-foreground",
  working: "text-info",
  attention: "text-warning",
  done: "text-success",
  failed: "text-destructive",
};

/**
 * Something the window says in its corner, over whatever is on screen: every such card is drawn here, so they stack as
 * one deck and close the same way. Top to bottom: what happened, one line about it, what can be done. Its buttons are
 * never solid, because the page under it keeps the one solid button. Escape inside it closes it, as its cross does.
 */
export function CornerNotice({ icon: Icon, lead, tone = "neutral", title, children, error, actions, onOpen, openLabel, onPress, onHold, onDismiss, dismissLabel = "Dismiss", dismissDisabled, role = "status", label, busy, compact = false, className, ...props }: {
  icon?: Glyph;
  /** In place of the icon: a progress ring, an agent's mark. */
  lead?: ReactNode;
  tone?: CornerNoticeTone;
  title: ReactNode;
  children?: ReactNode;
  /** What went wrong with an action on this card, said on the card. */
  error?: ReactNode;
  actions?: ReactNode;
  /** The whole card opens it; the title is the button for the keyboard. */
  onOpen?: () => void;
  openLabel?: string;
  /** The pointer may press anywhere on the card; the same act must also be one of `actions`, for the keyboard. */
  onPress?: () => void;
  /** Told while the pointer rests on it, so that one which goes by itself waits for its reader. */
  onHold?: (held: boolean) => void;
  onDismiss?: () => void;
  dismissLabel?: string;
  dismissDisabled?: boolean;
  role?: AriaRole;
  label?: string;
  busy?: boolean;
  /** Actions beside the words instead of under them, for a card with one short line. */
  compact?: boolean;
  className?: string;
  [data: `data-${string}`]: string | undefined;
}) {
  const id = useId();
  const press = onOpen ?? onPress;
  return (
    <aside
      {...props}
      role={role}
      aria-label={label}
      aria-labelledby={label ? undefined : `${id}-title`}
      aria-describedby={children ? `${id}-body` : undefined}
      aria-busy={busy || undefined}
      onClick={press ? (event) => { if (!(event.target as Element).closest("button")) press(); } : undefined}
      onPointerEnter={onHold && (() => onHold(true))}
      onPointerLeave={onHold && (() => onHold(false))}
      onKeyDown={onDismiss && !dismissDisabled ? (event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onDismiss();
      } : undefined}
      className={cn("tx-corner-notice pointer-events-auto relative flex w-full max-w-full items-start gap-2.5 rounded-xl bg-popover p-3 text-body text-card-foreground tx-elevated animate-fade-in", press && "tx-row-opens", compact && "items-center", className)}
    >
      {lead ?? (Icon && <Icon aria-hidden className={cn("size-4 shrink-0", !compact && "mt-0.5", TONE[tone])} />)}
      <div className="min-w-0 flex-1">
        <div id={`${id}-title`} className="min-w-0 break-words font-medium text-foreground">
          {onOpen
            ? <button type="button" aria-label={openLabel} onClick={onOpen} className="tx-row-target block max-w-full truncate text-start outline-none">{title}</button>
            : title}
        </div>
        {children && <div id={`${id}-body`} className="mt-0.5 min-w-0 break-words text-support text-muted-foreground">{children}</div>}
        {/* Inside a card that is an alert itself, a second alert would be read over the first. */}
        {error && <p role={role === "alert" ? "status" : "alert"} className="mt-1.5 break-words text-body text-destructive">{error}</p>}
        {actions && !compact && <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-1.5">{actions}</div>}
      </div>
      {actions && compact && <div className="relative z-10 flex shrink-0 items-center gap-1.5">{actions}</div>}
      {onDismiss && (
        <TooltipProvider><WithTooltip label={dismissLabel}>
          <Button variant="ghost" size="icon-xs" aria-label={dismissLabel} disabled={dismissDisabled} className={cn("relative z-10 shrink-0", !compact && "-me-1 -mt-0.5")} onClick={onDismiss}><X /></Button>
        </WithTooltip></TooltipProvider>
      )}
    </aside>
  );
}
