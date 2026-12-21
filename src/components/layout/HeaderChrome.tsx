import { useEffect, useState } from "react";
import { HEADER_ICON_BUTTON, PanelToggleButton } from "@/components/ui/PanelToggleButton";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";

/** One look for every icon button in a title strip; it lives beside the panel toggle that is built on it. */
export { HEADER_ICON_BUTTON };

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
        // Only ever the Show half of the toggle: while it folds away the open panel's own Hide panel takes over.
        <PanelToggleButton
          side="right"
          open={false}
          label="panel"
          shortcut="app.togglePanel"
          aria-label="Toggle panel"
          aria-pressed={panelOpen}
          tabIndex={panelOpen ? -1 : undefined}
          data-testid="header-panel-toggle"
          onToggle={onToggle}
        />
      )}
    </span>
  );
}
