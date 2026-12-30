import * as React from "react";
import { flushSync } from "react-dom";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { cn } from "@/lib/cn";
import { keycaps, useKeymap, type ShortcutId } from "@/lib/shortcuts";

export const TooltipProvider = TooltipPrimitive.Provider;

const DIALOG = "[role='dialog'], [role='alertdialog']";
/** The element a tooltip belongs to, set by its trigger for the tooltip around it. */
const TriggerElement = React.createContext<React.RefObject<HTMLElement | null> | null>(null);

/**
 * A tooltip. In a dialog it gives way to Escape: as the topmost layer it would take the key for itself, and a dialog
 * with the pointer resting on one of its buttons would need a second one. So it closes while the key is still on its
 * way to the document, and the dialog, topmost again, gets that same key.
 */
export function Tooltip({ open: fixedOpen, defaultOpen = false, onOpenChange, ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const [ownOpen, setOwnOpen] = React.useState(defaultOpen);
  const trigger = React.useRef<HTMLElement | null>(null);
  const open = fixedOpen ?? ownOpen;
  const change = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const latest = React.useRef(change);
  latest.current = change;
  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && trigger.current?.closest(DIALOG)) flushSync(() => latest.current(false));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);
  return (
    <TriggerElement.Provider value={trigger}>
      <TooltipPrimitive.Root open={open} onOpenChange={change} {...props} />
    </TriggerElement.Provider>
  );
}

/**
 * A trigger whose tooltip also opens on focus, except when a dialog puts the focus there itself as it opens (it comes
 * from outside the dialog, or from nowhere). Nobody asked for that tooltip, and as the topmost layer it would take
 * the first Escape, so that the dialog needed a second one.
 */
export const TooltipTrigger = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ onFocus, ...props }, ref) => {
  const element = React.useContext(TriggerElement);
  const setElement = React.useCallback((node: HTMLButtonElement | null) => {
    if (element) element.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [element, ref]);
  return (
    <TooltipPrimitive.Trigger
      ref={setElement}
      onFocus={(event) => {
        onFocus?.(event);
        const dialog = event.currentTarget.closest(DIALOG);
        // Radix opens the tooltip unless the event is marked as handled.
        if (dialog && !dialog.contains(event.relatedTarget)) event.preventDefault();
      }}
      {...props}
    />
  );
});
TooltipTrigger.displayName = "TooltipTrigger";

export const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, children, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      // Only the first tooltip fades in; the next one, a moment later on a neighbour, is simply there. No animation may
      // start as it closes: the tooltip would stay for it, and as the topmost layer take the Escape meant for a dialog.
      className={cn(
        "z-(--z-tooltip) flex items-center gap-2 rounded-[9px] bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-elevated hairline data-[state=delayed-open]:animate-fade-in has-[>[data-slot=kbd]:first-child]:pl-1.5 has-[>[data-slot=kbd]]:pr-1.5",
        className,
      )}
      {...props}
    >
      {children}
    </TooltipPrimitive.Content>
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = "TooltipContent";

export function Kbd({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-[6px] bg-(--control) px-1 font-sans text-2xs font-medium text-muted-foreground",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export function KbdGroup({ keys }: { keys: string[] }) {
  return (
    <span data-slot="kbd" className="inline-flex items-center gap-0.5">
      {keys.map((k, i) => (
        <Kbd key={i}>{k}</Kbd>
      ))}
    </span>
  );
}

/** Wrap any element with a tooltip carrying a label and optional shortcut. */
export function WithTooltip({
  label,
  keys: fixedKeys,
  shortcut,
  side = "bottom",
  overControls = false,
  children,
}: {
  label?: string;
  keys?: string[];
  /** It opens over something to press: it goes as the pointer leaves its button, instead of staying under it and taking the click. */
  overControls?: boolean;
  /** The action whose current keys to show, kept up to date when the reader changes them. */
  shortcut?: ShortcutId;
  side?: "top" | "bottom" | "left" | "right";
  children: React.ReactElement;
}) {
  if (shortcut) return <ShortcutTooltip label={label} shortcut={shortcut} side={side} overControls={overControls} children={children} />;
  const keys = fixedKeys;
  if (!label && !keys?.length) return children;
  return (
    <Tooltip delayDuration={400} disableHoverableContent={overControls}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>
        {label}
        {keys?.length ? <KbdGroup keys={keys} /> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/** A tooltip whose keys are the action's current ones; only these follow the keymap. */
function ShortcutTooltip({ label, shortcut, side, overControls, children }: { label?: string; shortcut: ShortcutId; side: "top" | "bottom" | "left" | "right"; overControls: boolean; children: React.ReactElement }) {
  const first = useKeymap()[shortcut][0];
  return (
    <WithTooltip label={label} keys={first ? keycaps(first) : []} side={side} overControls={overControls}>
      {children}
    </WithTooltip>
  );
}
