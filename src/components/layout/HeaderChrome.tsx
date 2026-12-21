import { useEffect, useState } from "react";
import { PanelRight } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";

/**
 * One look for every icon button in a title strip: the sidebar's, the new-session header's and a session's.
 * 28px square, one radius, one hover token, and a ring drawn inside the button so a strip's edge or a
 * collapsing slot never clips it.
 */
export const HEADER_ICON_BUTTON =
  "size-7 rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4";

/** How long the panel takes to open, in ms: the --duration-panel token. */
export const PANEL_MOTION_MS = 280;

/**
 * "Show panel": the last button of a middle header, there only while the right panel is closed. When the panel
 * opens its own header ends with Hide panel, so this one folds away (width and opacity, never a jump) rather than
 * show a second toggle. It is inert while it folds and gone once folded.
 */
export function HeaderPanelToggle({ panelOpen, onToggle, legacy = false, className }: {
  panelOpen: boolean;
  onToggle: () => void;
  /** The legacy session header's full-height 40px buttons, rather than the 28px ones. */
  legacy?: boolean;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const [rendered, setRendered] = useState(!panelOpen);
  useEffect(() => {
    if (!panelOpen) {
      setRendered(true);
      return;
    }
    if (reduced) {
      setRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), PANEL_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [panelOpen, reduced]);
  return (
    <span
      data-testid="header-panel-toggle-slot"
      data-state={panelOpen ? "folded" : "shown"}
      aria-hidden={panelOpen || undefined}
      inert={panelOpen || undefined}
      className={cn(
        "inline-flex shrink-0 justify-end overflow-hidden",
        // Folded, it also gives back the group's 2px gap, so the button before it ends where this one did.
        panelOpen ? "-ml-0.5 w-0 opacity-0" : cn("ml-0 opacity-100", legacy ? "w-10 self-stretch" : "w-7"),
        !reduced && "transition-[width,opacity,margin] duration-(--duration-panel) ease-(--ease-out-soft)",
        className,
      )}
    >
      {rendered && (
        <WithTooltip label="Show panel" shortcut="app.togglePanel">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Toggle panel"
            aria-pressed={panelOpen}
            tabIndex={panelOpen ? -1 : undefined}
            data-testid="header-panel-toggle"
            className={HEADER_ICON_BUTTON}
            onClick={onToggle}
          >
            <PanelRight />
          </Button>
        </WithTooltip>
      )}
    </span>
  );
}
