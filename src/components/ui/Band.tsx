import type { ComponentType, ReactNode } from "react";
import { X } from "@/icons";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import { TooltipProvider, WithTooltip } from "./tooltip";

type BandTone = "neutral" | "working" | "attention" | "failed";
const TONE: Record<BandTone, string> = { neutral: "text-muted-foreground", working: "text-info", attention: "text-warning", failed: "text-destructive" };

/**
 * One line across the top of a session or a machine, for what is true of all of it: a lost connection, a full disk,
 * code from somewhere else. The words are plain, the icon alone carries the tone, and the one act sits at its end.
 */
export function Band({ icon: Icon, lead, tone = "neutral", title, children, error, action, onDismiss, role = "status", label, className, ...props }: {
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  lead?: ReactNode;
  tone?: BandTone;
  title: ReactNode;
  /** A second, quieter line. */
  children?: ReactNode;
  error?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  role?: "status" | "alert" | "note";
  label?: string;
  className?: string;
  [data: `data-${string}`]: string | undefined;
}) {
  return (
    <div {...props} role={role} aria-label={label} className={cn("flex min-h-10 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-hairline px-4 py-1.5 text-xs", className)}>
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-2.5">
        {lead ?? (Icon && <Icon aria-hidden className={cn("mt-px size-4 shrink-0", TONE[tone])} />)}
        <div className="min-w-0 break-words">
          <div className="text-foreground">{title}</div>
          {children && <div className="text-muted-foreground">{children}</div>}
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </div>
      </div>
      {(action || onDismiss) && (
        <div className="flex shrink-0 items-center gap-1">
          {action}
          {onDismiss && <TooltipProvider><WithTooltip label="Dismiss"><Button size="icon-xs" variant="ghost" aria-label="Dismiss" onClick={onDismiss}><X /></Button></WithTooltip></TooltipProvider>}
        </div>
      )}
    </div>
  );
}
