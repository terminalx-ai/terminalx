import type { ComponentProps, ReactNode } from "react";
import { SquareTerminal, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";

/*
 * The terminal dock's row of tabs and buttons, the same for a local session
 * (`TerminalDock`), a cloud workspace and a paired machine.
 *
 * The dock is one opaque surface with the shell in it, so nothing here paints
 * a ground of its own: under glass --card is a translucent veil, and one laid
 * over another shows as a grey frame around the terminal's canvas.
 *
 * Corners are 6px: the app's own `rounded-md` is 10px, a pill on a 24px tab.
 */

const TAB_TEXT = "text-2xs font-medium outline-none @[340px]:text-xs";
const TAB_TONE = {
  selected: "bg-veil-strong text-foreground",
  secondary: "bg-veil-raised text-foreground",
  idle: "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
};

/** A tab that is always there and cannot be closed: Setup, Run, Device. */
export const dockTabClass = (selected: boolean) =>
  cn("flex h-6 shrink-0 items-center gap-1 rounded-[6px] px-1 transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 @[340px]:px-1.5 @[440px]:px-2", TAB_TEXT, selected ? TAB_TONE.selected : TAB_TONE.idle);

/** The icon before a fixed tab's name, given up first where the row is narrow. */
export const dockTabIconClass = "hidden size-3 shrink-0 @[440px]:block";

/**
 * A shell's tab. Its icon turns into the close button while the tab is pointed
 * at or the button has the focus, so the tab is as wide either way.
 */
export function DockShellTab({ label, selected, secondary = false, tabIndex, onSelect, onClose }: {
  label: string;
  selected: boolean;
  /** The other half of a split. */
  secondary?: boolean;
  tabIndex?: number;
  onSelect: () => void;
  /** Left out where the shell is not the reader's to close. */
  onClose?: () => void;
}) {
  return (
    <div
      className={cn(
        "group/tab flex h-6 shrink-0 items-center gap-0.5 rounded-[6px] pr-1.5 pl-1 transition-colors has-[[role=tab]:focus-visible]:ring-2 has-[[role=tab]:focus-visible]:ring-ring/50 has-[[role=tab]:focus-visible]:ring-inset @[440px]:pr-2 @[440px]:pl-1.5",
        selected ? TAB_TONE.selected : secondary ? TAB_TONE.secondary : TAB_TONE.idle,
      )}
    >
      {onClose ? (
        <button
          type="button"
          aria-label={`Close ${label}`}
          onClick={onClose}
          className="group/close flex size-4 shrink-0 items-center justify-center rounded outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        >
          <SquareTerminal aria-hidden className="size-3 group-hover/tab:hidden group-focus-visible/close:hidden" />
          <X aria-hidden className="hidden size-3 group-hover/tab:block group-focus-visible/close:block" />
        </button>
      ) : (
        <span className="flex size-4 shrink-0 items-center justify-center">
          <SquareTerminal aria-hidden className="size-3" />
        </span>
      )}
      <button type="button" role="tab" aria-selected={selected} tabIndex={tabIndex} onClick={onSelect} className={cn("flex h-full items-center whitespace-nowrap", TAB_TEXT)}>
        {label}
      </button>
    </div>
  );
}

/** The dock's buttons, joined in one outlined group. */
export function DockActions({ children }: { children: ReactNode }) {
  return <div role="group" aria-label="Terminal actions" className="flex shrink-0 items-center overflow-hidden rounded-[6px] border border-hairline-strong">{children}</div>;
}

/** One button of the group, with a hairline between it and the one before. */
export function DockAction({ label, tooltip = label, className, ...props }: { label: string; tooltip?: string } & Omit<ComponentProps<typeof Button>, "aria-label" | "size" | "variant">) {
  return (
    <WithTooltip label={tooltip}>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={label}
        className={cn(
          "relative h-[22px] rounded-none border-0 focus-visible:ring-ring/50 focus-visible:ring-inset aria-pressed:bg-veil-strong aria-pressed:text-foreground [&_svg]:size-[13px]",
          "before:absolute before:inset-y-[3px] before:left-0 before:w-px before:bg-hairline-strong first:before:hidden",
          className,
        )}
        {...props}
      />
    </WithTooltip>
  );
}
