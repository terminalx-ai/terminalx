import * as React from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { X } from "@/icons";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import { useNoticeDeferral } from "@/lib/noticeDeferral";

function DeferDialogNotices() {
  useNoticeDeferral(true, "modal");
  return null;
}

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

/** A dialog's name and the sentence under it. They carry their own type, so a dialog that styles neither still reads as one. */
export const DialogTitle = React.forwardRef<React.ComponentRef<typeof DialogPrimitive.Title>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title ref={ref} className={cn("text-heading font-semibold text-foreground [overflow-wrap:anywhere]", className)} {...props} />
));
DialogTitle.displayName = "DialogTitle";
export const DialogDescription = React.forwardRef<React.ComponentRef<typeof DialogPrimitive.Description>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn("text-body text-muted-foreground", className)} {...props} />
));
DialogDescription.displayName = "DialogDescription";

/**
 * Most dialogs are rendered only while open, so closing one removes it at
 * once and Radix never gets to play its exit. When a dialog leaves while
 * still drawn open, a copy of it and its backdrop stays for the length of the
 * exit animation, inert and hidden from assistive technology, then goes. A
 * dialog Radix closed itself has already animated out and is left alone.
 * Not in a document without animations (tests), nor under reduced motion.
 */
export function leaveGracefully(node: HTMLElement | null) {
  if (!node || node.getAttribute("data-state") !== "open") return;
  if (typeof document.documentElement.getAnimations !== "function") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const overlay = node.previousElementSibling instanceof HTMLElement && node.previousElementSibling.hasAttribute("data-dialog-overlay") ? node.previousElementSibling : null;
  const ghosts = [overlay, node].flatMap((el) => {
    if (!el) return [];
    const ghost = el.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("id");
    ghost.removeAttribute("role");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    ghost.style.pointerEvents = "none";
    ghost.dataset.dialogGhost = "";
    if (el === node) ghost.scrollTop = node.scrollTop;
    ghost.setAttribute("data-state", "closed");
    document.body.appendChild(ghost);
    return [ghost];
  });
  const done = () => ghosts.forEach((ghost) => ghost.remove());
  // Its own exit only: animations inside it (a looping illustration) end too, and bubble.
  const dialog = ghosts.at(-1);
  dialog?.addEventListener("animationend", (event) => { if (event.target === dialog) done(); });
  window.setTimeout(done, 400);
}

/** A ref for a dialog's content that plays its exit even when the dialog is removed at once (`leaveGracefully`). */
export function useGracefulLeave<T extends HTMLElement>() {
  const node = React.useRef<T | null>(null);
  React.useLayoutEffect(() => () => leaveGracefully(node.current), []);
  return node;
}

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    showClose?: boolean;
    width?: string;
    /**
     * Every dialog is kept inside the window. "page" scrolls the dialog as a
     * whole when it is too tall. "pinned" is for a dialog holding a list that
     * can grow without limit: the list goes in a `DialogScrollArea`, which
     * scrolls on its own while the header and footer stay where they are.
     */
    layout?: "page" | "pinned";
    /** Classes for the backdrop, for a dialog that holds the whole window and dims it further. */
    overlayClassName?: string;
    /**
     * "center" (the default) floats the dialog in the middle of the window.
     * "right" is a side sheet: the window's full height at its right edge,
     * sliding in from there; give it `layout="pinned"` and a `width`.
     */
    placement?: "center" | "right";
    /**
     * For a centred dialog. "conversation": over the session's centre column (`data-conversation-column`), near its
     * top, for a dialog about that session (design 05.19). Centred on the window when there is no such column or it
     * is too narrow.
     */
    anchor?: "window" | "conversation";
  }
>(({ className, children, showClose = true, width = "max-w-[34rem]", layout = "page", overlayClassName, placement = "center", anchor = "window", style, ...props }, ref) => {
  const own = React.useRef<HTMLDivElement | null>(null);
  const setRef = React.useCallback((node: HTMLDivElement | null) => {
    own.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  // Read as the dialog unmounts, while its node still says how it was drawn.
  React.useLayoutEffect(() => () => leaveGracefully(own.current), []);
  const placed = useConversationPlacement(placement === "center" && anchor === "conversation");
  return (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay data-dialog-overlay className={cn("fixed inset-0 z-(--z-dialog-overlay) bg-(--scrim) data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out", overlayClassName)} />
    <DialogPrimitive.Content
      ref={setRef}
      className={cn(
        // Centred by layout (inset-0, auto margins, as tall as its content), not by translate(-50%): WebKit holds a
        // translated layer where it was while the entrance plays, so a dialog that grew as it opened jumped at the end.
        placement === "right"
          ? "fixed inset-y-0 right-0 z-(--z-dialog) h-full w-full border-l border-card-edge bg-popover p-5 text-popover-foreground shadow-elevated outline-none data-[state=open]:animate-sheet-in data-[state=closed]:animate-sheet-out"
          : "fixed inset-0 z-(--z-dialog) m-auto h-fit w-[calc(100%-2rem)] rounded-dialog bg-popover p-5 text-popover-foreground shadow-elevated hairline outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out",
        // Should the header and footer alone be taller than the window, the dialog still scrolls as a whole.
        placement === "right" ? "max-h-dvh overflow-y-auto scrollbar-thin" : "max-h-[calc(100dvh-2rem)] overflow-y-auto scrollbar-thin",
        // Parts that take the free height (`flex-1`) start from their content, not from 0%: Safari takes that for
        // zero in a box as tall as its content (seen in 26.5.2, not in 26.6), and only a strip of the dialog was left.
        layout === "pinned" && "flex flex-col *:basis-auto",
        width,
        className,
      )}
      style={placed ? { ...placed, ...style } : style}
      {...props}
    >
      <DeferDialogNotices />
      {children}
      {showClose && (
        <DialogPrimitive.Close asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Close"
            className="absolute right-3 top-3 text-muted-foreground"
          >
            <X />
          </Button>
        </DialogPrimitive.Close>
      )}
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
  );
});
DialogContent.displayName = "DialogContent";

/** The column's inset as the dialog's own, kept while the window resizes; null to centre on the window. */
function useConversationPlacement(on: boolean): React.CSSProperties | null {
  const read = React.useCallback((): React.CSSProperties | null => {
    if (!on || typeof document === "undefined") return null;
    const column = document.querySelector<HTMLElement>("[data-conversation-column]");
    const rect = column?.getBoundingClientRect();
    // Too narrow for the dialog and its margins: the window's centre reads better than a squeezed column.
    if (!rect || rect.width < 480) return null;
    const top = Math.round(rect.top + 104);
    return {
      top,
      bottom: "auto",
      left: Math.round(rect.left + 16),
      right: Math.round(window.innerWidth - rect.right + 16),
      width: "auto",
      maxHeight: `calc(100dvh - ${top}px - 1rem)`,
      marginTop: 0,
    };
  }, [on]);
  const [placed, setPlaced] = React.useState(read);
  React.useLayoutEffect(() => {
    if (!on) return;
    const update = () => setPlaced(read());
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [on, read]);
  return placed;
}

export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mb-4 flex shrink-0 flex-col gap-1 pe-6", className)} {...props} />;
}

export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mt-5 flex shrink-0 flex-wrap justify-end gap-2", className)} {...props} />;
}

/**
 * The scrolling part of a `layout="pinned"` dialog. It takes the height the
 * header and footer leave, and is a tab stop so the keyboard can scroll it
 * (arrows, Page Up/Down, Home/End); name it with `aria-label`.
 */
export const DialogScrollArea = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    role="group"
    tabIndex={0}
    data-dialog-scroll-area
    className={cn("-mr-2 min-h-16 shrink overflow-y-auto overscroll-contain rounded-lg pr-2 outline-none scrollbar-thin focus-visible:ring-1 focus-visible:ring-ring/50", className)}
    {...props}
  />
));
DialogScrollArea.displayName = "DialogScrollArea";
