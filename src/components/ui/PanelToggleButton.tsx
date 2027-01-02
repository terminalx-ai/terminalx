import { forwardRef, type ReactNode } from "react";
import { PanelBottom, PanelBottomFilled, PanelLeft, PanelLeftFilled, PanelRight, PanelRightFilled } from "@/icons";
import { Button, type ButtonProps } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import type { ShortcutId } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";

/**
 * One look for every icon button in a title strip: the sidebar's, the new-session header's and a session's.
 * 28px square, one radius, one hover token, and a ring drawn inside the button so a strip's edge or a
 * collapsing slot never clips it.
 */
export const HEADER_ICON_BUTTON =
  "size-7 rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4";

/** The same button for a toolbar of 24px icon buttons, so it lines up with its neighbours. */
const COMPACT_ICON_BUTTON = "size-6 [&_svg]:size-3.5";

const ICONS = {
  left: { closed: PanelLeft, open: PanelLeftFilled, closedName: "panel-left", openName: "panel-left-filled" },
  right: { closed: PanelRight, open: PanelRightFilled, closedName: "panel-right", openName: "panel-right-filled" },
  bottom: { closed: PanelBottom, open: PanelBottomFilled, closedName: "panel-bottom", openName: "panel-bottom-filled" },
} as const;

export type PanelToggleButtonProps = Omit<ButtonProps, "onClick" | "children" | "size" | "variant"> & {
  /** Which edge the panel sits on. */
  side: "left" | "right" | "bottom";
  open: boolean;
  onToggle: () => void;
  /** What the panel is, in lower case where it is a plain noun: "Show {label}" / "Hide {label}". */
  label: string;
  /** The action whose keys the tooltip shows. */
  shortcut?: ShortcutId;
  /** A 24px button for a toolbar of 24px icon buttons; otherwise the 28px header size. */
  compact?: boolean;
  /** Shown after the icon, such as a count of what waits inside the panel. */
  badge?: ReactNode;
};

/**
 * Shows or hides a panel at an edge, the one way the app draws that. Closed: the panel icon and "Show …". Open: the
 * same icon with its side filled in, and "Hide …". A side panel's is the last button of its bar, and it has one of
 * these at a time; the terminal drawer's stays in the session's header, open or closed.
 */
export const PanelToggleButton = forwardRef<HTMLButtonElement, PanelToggleButtonProps>(function PanelToggleButton(
  { side, open, onToggle, label, shortcut, compact = false, badge, className, onFocus, ...rest },
  ref,
) {
  const icons = ICONS[side];
  const Icon = open ? icons.open : icons.closed;
  const text = `${open ? "Hide" : "Show"} ${label}`;
  return (
    <WithTooltip label={text} shortcut={shortcut}>
      <Button
        ref={ref}
        variant="ghost"
        size="icon-sm"
        // The label says the state ("Show …" / "Hide …"), so it is not also a pressed toggle.
        aria-label={text}
        data-state={open ? "open" : "closed"}
        data-panel-toggle={side}
        className={cn(
          HEADER_ICON_BUTTON,
          compact && COMPACT_ICON_BUTTON,
          open && "text-foreground",
          // A badge widens the button rather than covering the icon; the icon stays where it was.
          badge != null && badge !== false && "size-auto h-7 min-w-7 gap-1 px-1.5",
          badge != null && badge !== false && compact && "h-6 min-w-6 px-1",
          className,
        )}
        onClick={onToggle}
        onFocus={(event) => {
          if (event.currentTarget.dataset.suppressFocusTooltip === "1") {
            delete event.currentTarget.dataset.suppressFocusTooltip;
            event.preventDefault();
          }
          onFocus?.(event);
        }}
        {...rest}
      >
        <Icon aria-hidden data-icon={open ? icons.openName : icons.closedName} />
        {badge}
      </Button>
    </WithTooltip>
  );
});
