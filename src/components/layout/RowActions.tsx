import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * Class for a sidebar row that reveals a trailing {@link RowActions} toolbar.
 * The row is a named Tailwind group and scrim host so the absolute overlay
 * matches its idle, hover, selected, and picked surfaces without shifting layout.
 */
export const actionRow = "group/row tx-row-actions-host relative";

/**
 * Trailing content that fades cleanly beneath the overlay toolbar on hover,
 * focus, or open menu without leaving layout flow (0px horizontal shift).
 */
export const yieldsToRowActions =
  "transition-opacity duration-100 group-hover/row:opacity-0 group-hover/row:pointer-events-none group-focus-within/row:opacity-0 group-focus-within/row:pointer-events-none group-has-[[data-state=open]]/row:opacity-0 group-has-[[data-state=open]]/row:pointer-events-none";

/**
 * Right-aligned zero-layout-shift hover toolbar for sidebar rows.
 *
 * Positioned absolutely at the trailing edge with a surface-matched gradient
 * fade so row height, title truncation, and status dots never shift when
 * actions appear. Non-persistent rows use `visibility: hidden` when idle so
 * buttons are neither painted nor tabbable; `persistent` rows keep buttons in
 * the accessibility tree and Tab order (cloud & machine rows, PRO-61).
 */
export function RowActions({
  children,
  className,
  persistent = false,
  open = false,
  trailingInset = "none",
}: {
  children: ReactNode;
  className?: string;
  persistent?: boolean;
  /** Force the toolbar visible while a controlled row menu is open. */
  open?: boolean;
  /** Reserve trailing space for a fixed fold chevron at the row's right edge. */
  trailingInset?: "none" | "chevron";
}) {
  return (
    <span
      data-row-actions
      className={cn(
        "pointer-events-none absolute inset-y-0.5 z-10 flex items-center gap-0 pl-4 opacity-0 transition-opacity duration-100",
        trailingInset === "chevron" ? "right-6 pr-0.5" : "right-1 rounded-r-lg",
        persistent
          ? "group-hover/row:opacity-100 group-hover/row:[&>*]:pointer-events-auto group-focus-within/row:opacity-100 group-focus-within/row:[&>*]:pointer-events-auto group-has-[[data-state=open]]/row:opacity-100 group-has-[[data-state=open]]/row:[&>*]:pointer-events-auto"
          : "invisible group-hover/row:visible group-hover/row:opacity-100 group-hover/row:[&>*]:pointer-events-auto group-focus-within/row:visible group-focus-within/row:opacity-100 group-focus-within/row:[&>*]:pointer-events-auto group-has-[[data-state=open]]/row:visible group-has-[[data-state=open]]/row:opacity-100 group-has-[[data-state=open]]/row:[&>*]:pointer-events-auto",
        open && "visible opacity-100 [&>*]:pointer-events-auto",
        className,
      )}
    >
      {children}
    </span>
  );
}
