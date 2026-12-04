import * as React from "react";
import { cn } from "@/lib/cn";

export interface ScrollAreaProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Which axes may scroll. Defaults to vertical. */
  orientation?: "vertical" | "horizontal" | "both";
  /** "thin" draws a subtle persistent 8px inset bar; "visible" draws the wider 10px bar. */
  scrollbar?: "thin" | "visible";
}

/**
 * Scroll container that keeps a persistent subtle inset scrollbar visible on
 * overflowing panes instead of relying on vanishing overlay scrollbars.
 */
export const ScrollArea = React.forwardRef<HTMLDivElement, ScrollAreaProps>(
  ({ className, orientation = "vertical", scrollbar = "thin", ...props }, ref) => (
    <div
      ref={ref}
      data-scroll-area=""
      className={cn(
        "min-h-0 min-w-0 overscroll-contain",
        orientation === "vertical" && "overflow-y-auto overflow-x-hidden",
        orientation === "horizontal" && "overflow-x-auto overflow-y-hidden",
        orientation === "both" && "overflow-auto",
        scrollbar === "visible" ? "scrollbar-visible" : "scrollbar-thin",
        className,
      )}
      {...props}
    />
  ),
);
ScrollArea.displayName = "ScrollArea";
