import { useState, type ReactNode } from "react";
import { ChevronRight } from "@/icons";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";

/**
 * `FoldChildren` accepts either eager JSX or a render function so collapsed
 * bodies avoid evaluating and mounting heavy trees until their first open.
 */
export type FoldChildren = ReactNode | (() => ReactNode);

/**
 * The body of anything that folds: a grid row that grows from nothing to its
 * content's height and fades in with the panel's soft motion (a height alone
 * cannot animate, and a native <details> can only snap). Closed, the content
 * stays in the page but out of reach (`inert`, `aria-hidden`), so nothing in it
 * takes focus or is read out. Reduced motion snaps it open and shut.
 *
 * `lazy` mounts the content on its first open only, for bodies that cost
 * something to draw; once drawn it stays, so it can fold away again. Passing a
 * render function as `children` enables `lazy` by default and skips evaluating
 * child JSX while closed.
 * `className` styles the clipped content box: put padding there, so a child's
 * focus ring has room inside the clip.
 */
export function FoldBody({ open, children, className, testId, lazy }: { open: boolean; children: FoldChildren; className?: string; testId?: string; lazy?: boolean }) {
  const reduced = useReducedMotion();
  const isLazy = lazy ?? typeof children === "function";
  const [drawn, setDrawn] = useState(open);
  if (open && !drawn) setDrawn(true);
  const content = isLazy && !drawn ? null : typeof children === "function" ? children() : children;
  return (
    <div
      className={cn("grid", !reduced && "transition-[grid-template-rows,opacity] duration-(--duration-panel) ease-(--ease-out-soft)", open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}
      aria-hidden={!open}
      inert={!open}
      data-state={open ? "open" : "closed"}
      data-testid={testId}
    >
      <div className={cn("min-h-0 overflow-hidden", className)}>{content}</div>
    </div>
  );
}

/**
 * A titled fold: a chevron button that turns as its `FoldBody` eases open and
 * shut below it.
 */
export function Fold({ label, children, defaultOpen = false, lazy, className, testId }: { label: ReactNode; children: FoldChildren; defaultOpen?: boolean; lazy?: boolean; className?: string; testId?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={className} data-state={open ? "open" : "closed"} data-testid={testId}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 rounded-sm py-1 text-support text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <ChevronRight className={cn("size-3 transition-transform duration-200", open && "rotate-90")} aria-hidden /> {label}
      </button>
      <FoldBody open={open} lazy={lazy}>{children}</FoldBody>
    </div>
  );
}
