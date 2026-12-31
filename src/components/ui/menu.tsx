import * as React from "react";
import { joinKeycaps } from "@/lib/shortcuts";
import { ContextMenu as Ctx, DropdownMenu as Prim } from "radix-ui";
import { Check, ChevronRight } from "@/icons";
import { cn } from "@/lib/cn";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { isContextMenuKey, isContextMenuTextField, openContextMenu } from "@/lib/contextMenu";

const CloseMenu = React.createContext<(() => void) | null>(null);

/** Close the owning root after an asynchronous menu action succeeds. */
export const useCloseMenu = () => React.useContext(CloseMenu);

function useMenuState({ open, defaultOpen = false, onOpenChange }: { open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void }) {
  const [ownOpen, setOwnOpen] = React.useState(defaultOpen);
  const change = React.useCallback((value: boolean) => { setOwnOpen(value); onOpenChange?.(value); }, [onOpenChange]);
  const close = React.useCallback(() => change(false), [change]);
  return { open: open ?? ownOpen, onOpenChange: change, close };
}

export const DropdownMenu = Prim.Root;

/** Opt in only when an action must close its menu after asynchronous work. */
export function AsyncDropdownMenu(props: React.ComponentProps<typeof Prim.Root>) {
  const { close, ...state } = useMenuState(props);
  return <Prim.Root {...props} {...state}><CloseMenu.Provider value={close}>{props.children}</CloseMenu.Provider></Prim.Root>;
}
export const DropdownMenuTrigger = Prim.Trigger;
export const DropdownMenuGroup = Prim.Group;
export const DropdownMenuSub = Prim.Sub;
export const DropdownMenuRadioGroup = Prim.RadioGroup;

/**
 * How far a menu keeps from the window's edges when it has to move to fit
 * (Radix flips or shifts it): it never sits flush, so its opening slide
 * (`animate-fade-in`) never pokes past the window either.
 */
const COLLISION_PADDING = 12;

const contentClass =
  "z-(--z-menu) min-w-[10rem] overflow-x-hidden overflow-y-auto overscroll-contain rounded-[14px] bg-popover p-1.5 text-popover-foreground shadow-elevated hairline scrollbar-thin animate-menu-in";

const dropdownHeightClass =
  "max-h-[min(var(--radix-dropdown-menu-content-available-height),32rem,calc(100dvh-24px))] max-w-[min(var(--radix-dropdown-menu-content-available-width),calc(100vw-24px))]";
const dropdownSubHeightClass =
  "max-h-[min(var(--radix-dropdown-menu-content-available-height),24rem,calc(100dvh-24px))]";
const contextHeightClass =
  "max-h-[min(var(--radix-context-menu-content-available-height),32rem,calc(100dvh-24px))]";
const contextSubHeightClass =
  "max-h-[min(var(--radix-context-menu-content-available-height),24rem,calc(100dvh-24px))]";

function scrollFocusedMenuItemIntoView(event: React.FocusEvent<HTMLElement>) {
  const container = event.currentTarget;
  const target = event.target;
  if (!(target instanceof HTMLElement) || target === container) return;
  if (!target.matches('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')) return;
  if (container.scrollHeight > container.clientHeight) {
    target.scrollIntoView?.({ block: "nearest" });
  }
}

/** Where the pointer last went down, anywhere in the window. */
let lastPress: { x: number; y: number } | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (event) => { lastPress = { x: event.clientX, y: event.clientY }; }, { capture: true, passive: true });
}

/** How far a pointer may slip between press and release and still be a click where it stands. */
const CLICK_SLOP = 5;

/**
 * A menu opens on the press, and its items take a release that began elsewhere: press, drag to an item, let go. When
 * the page still scrolls, or the menu has to cover its button, an item can come to lie under a pointer that never
 * moved, and one click would open the menu and choose from it. Such a release chooses nothing. A click that begins on
 * an item is not affected: it is chosen by its click, not by the release.
 */
function ignoreReleaseOfOpeningPress(event: React.PointerEvent<HTMLElement>) {
  if (lastPress && Math.hypot(event.clientX - lastPress.x, event.clientY - lastPress.y) <= CLICK_SLOP) event.preventDefault();
}

export const DropdownMenuContent = React.forwardRef<
  React.ComponentRef<typeof Prim.Content>,
  React.ComponentPropsWithoutRef<typeof Prim.Content>
>(({ className, sideOffset = 4, collisionPadding = COLLISION_PADDING, sticky = "always", avoidCollisions = true, onFocusCapture, onPointerUpCapture, onCloseAutoFocus = returnFocusAfterKeyboardOnly, ...props }, ref) => (
  <Prim.Portal>
    <Prim.Content
      ref={ref}
      onPointerUpCapture={(event) => {
        onPointerUpCapture?.(event);
        ignoreReleaseOfOpeningPress(event);
      }}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      sticky={sticky}
      avoidCollisions={avoidCollisions}
      onCloseAutoFocus={onCloseAutoFocus}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        scrollFocusedMenuItemIntoView(event);
      }}
      className={cn(contentClass, dropdownHeightClass, className)}
      {...props}
    />
  </Prim.Portal>
));
DropdownMenuContent.displayName = "DropdownMenuContent";

export const DropdownMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof Prim.SubContent>,
  React.ComponentPropsWithoutRef<typeof Prim.SubContent>
>(({ className, collisionPadding = COLLISION_PADDING, sticky = "always", avoidCollisions = true, onFocusCapture, ...props }, ref) => (
  <Prim.Portal>
    {/* Beside its row, flipped to the other side or shifted inside the viewport when the window has no room there. */}
    <Prim.SubContent
      ref={ref}
      collisionPadding={collisionPadding}
      sticky={sticky}
      avoidCollisions={avoidCollisions}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        scrollFocusedMenuItemIntoView(event);
      }}
      className={cn(contentClass, dropdownSubHeightClass, className)}
      {...props}
    />
  </Prim.Portal>
));
DropdownMenuSubContent.displayName = "DropdownMenuSubContent";

/** A text field participates in the menu's arrow navigation, while typing stays in the field. */
export function DropdownMenuSearch({ onKeyDownCapture, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    // The menu takes the focus back from an item the mouse leaves. Here that would end the typing.
    <Prim.Item asChild onSelect={(event) => event.preventDefault()} onPointerLeave={(event) => event.preventDefault()}>
      <input {...props} role="searchbox" data-menu-search="" onKeyDownCapture={(event) => {
        onKeyDownCapture?.(event);
        if (event.defaultPrevented || event.key === "Escape") return;
        // Capture runs before the menu item interprets Space or Enter as a selection.
        event.stopPropagation();
        if (event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp", "Tab"].includes(event.key)) return;
        event.preventDefault();
        const menu = event.currentTarget.closest('[role="menu"]');
        if (!menu) return;
        const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [data-menu-search]'))
          .filter((item) => !item.hasAttribute("data-disabled") && item.closest('[role="menu"]') === menu);
        const direction = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1;
        const index = items.indexOf(event.currentTarget);
        items[(index + direction + items.length) % items.length]?.focus();
      }} />
    </Prim.Item>
  );
}

const itemClass =
  "relative flex cursor-default select-none items-center gap-2.5 whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-body outline-none data-[highlighted]:bg-(--control-hover) data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

/** A row that opens a submenu, styled as an item; the arrow at its end says so. */
export const DropdownMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof Prim.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof Prim.SubTrigger>
>(({ className, children, ...props }, ref) => (
  <Prim.SubTrigger ref={ref} className={cn(itemClass, "data-[state=open]:bg-(--control)", className)} {...props}>
    <span className="flex min-w-0 flex-1 items-center gap-2.5">{children}</span>
    <ChevronRight className="shrink-0 size-3.5! text-faint!" />
  </Prim.SubTrigger>
));
DropdownMenuSubTrigger.displayName = "DropdownMenuSubTrigger";

export const DropdownMenuItem = React.forwardRef<
  React.ComponentRef<typeof Prim.Item>,
  React.ComponentPropsWithoutRef<typeof Prim.Item> & { destructive?: boolean }
>(({ className, destructive, ...props }, ref) => (
  <Prim.Item
    ref={ref}
    className={cn(itemClass, destructive && "text-destructive [&_svg]:text-destructive", className)}
    {...props}
  />
));
DropdownMenuItem.displayName = "DropdownMenuItem";

/**
 * A toggle row. `indicator="box"` draws a checkbox ahead of the label (a
 * list of view options), instead of a check mark at the row's end.
 */
export const DropdownMenuCheckboxItem = React.forwardRef<
  React.ComponentRef<typeof Prim.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof Prim.CheckboxItem> & { indicator?: "end" | "box" }
>(({ className, children, indicator = "end", ...props }, ref) => indicator === "box" ? (
  <Prim.CheckboxItem ref={ref} className={cn(itemClass, "group/check", className)} {...props}>
    <span aria-hidden className="grid size-3.5 shrink-0 place-items-center rounded-[4px] border border-muted-foreground/60 group-data-[state=checked]/check:border-transparent group-data-[state=checked]/check:bg-accent">
      <Prim.ItemIndicator className="contents">
        <Check className="size-2.5! text-accent-foreground!" />
      </Prim.ItemIndicator>
    </span>
    {children}
  </Prim.CheckboxItem>
) : (
  <Prim.CheckboxItem ref={ref} className={cn(itemClass, "pr-7", className)} {...props}>
    {children}
    <Prim.ItemIndicator className="absolute right-2">
      <Check className="size-3.5" />
    </Prim.ItemIndicator>
  </Prim.CheckboxItem>
));
DropdownMenuCheckboxItem.displayName = "DropdownMenuCheckboxItem";

export const DropdownMenuRadioItem = React.forwardRef<
  React.ComponentRef<typeof Prim.RadioItem>,
  React.ComponentPropsWithoutRef<typeof Prim.RadioItem>
>(({ className, children, ...props }, ref) => (
  <Prim.RadioItem ref={ref} className={cn(itemClass, "pr-7", className)} {...props}>
    {children}
    <Prim.ItemIndicator className="absolute right-2">
      <Check className="size-3.5" />
    </Prim.ItemIndicator>
  </Prim.RadioItem>
));
DropdownMenuRadioItem.displayName = "DropdownMenuRadioItem";

export function DropdownMenuLabel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("px-2.5 pb-1 pt-1.5 text-support font-medium text-faint", className)} {...props} />;
}

export function DropdownMenuSeparator({ className }: { className?: string }) {
  return <Prim.Separator className={cn("mx-2.5 my-1.5 h-px bg-hairline", className)} />;
}

export function MenuShortcut({ keys }: { keys: string[] }) {
  return (
    <span className="ml-auto flex gap-0.5 pl-4 text-support text-faint">
      {keys.map((k, i) => (
        <span key={i}>{k}</span>
      ))}
    </span>
  );
}

/** A key hint at an item's end, drawn as one keycap ("R", "⌘N") as the designed menus have them (02.13). */
export function MenuKbd({ keys }: { keys: string | string[] }) {
  const text = Array.isArray(keys) ? joinKeycaps(keys) : keys;
  if (!text) return null;
  return (
    <kbd aria-hidden data-menu-kbd="" className="ml-auto inline-flex shrink-0 items-center justify-center pl-4 font-sans text-support font-medium text-faint">
      {text}
    </kbd>
  );
}

/** An item's label with a quieter line under it saying what it does (02.14: "Hide project", "Remove project…"). */
export function MenuItemText({ label, hint }: { label: React.ReactNode; hint: React.ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{label}</span>
      <span className="whitespace-normal text-support leading-4 text-faint">{hint}</span>
    </span>
  );
}

// ---- Context menus share the dropdown's look; only the trigger differs.

export const ContextMenu = Ctx.Root;

export function AsyncContextMenu(props: React.ComponentProps<typeof Ctx.Root>) {
  const { close, ...state } = useMenuState(props);
  return <Ctx.Root {...props} {...state}><CloseMenu.Provider value={close}>{props.children}</CloseMenu.Provider></Ctx.Root>;
}
export const ContextMenuTrigger = React.forwardRef<
  React.ComponentRef<typeof Ctx.Trigger>,
  React.ComponentPropsWithoutRef<typeof Ctx.Trigger>
>(({ onKeyDown, disabled, ...props }, ref) => (
  <Ctx.Trigger
    {...props}
    ref={ref}
    disabled={disabled}
    onKeyDown={(event) => {
      onKeyDown?.(event);
      if (event.defaultPrevented || disabled || !isContextMenuKey(event) || isContextMenuTextField(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      openContextMenu(event.currentTarget);
    }}
  />
));
ContextMenuTrigger.displayName = "ContextMenuTrigger";

export const ContextMenuContent = React.forwardRef<
  React.ComponentRef<typeof Ctx.Content>,
  React.ComponentPropsWithoutRef<typeof Ctx.Content>
>(({ className, collisionPadding = COLLISION_PADDING, sticky = "always", avoidCollisions = true, onFocusCapture, onPointerUpCapture, ...props }, ref) => (
  <Ctx.Portal>
    <Ctx.Content
      ref={ref}
      onPointerUpCapture={(event) => {
        onPointerUpCapture?.(event);
        ignoreReleaseOfOpeningPress(event);
      }}
      collisionPadding={collisionPadding}
      sticky={sticky}
      avoidCollisions={avoidCollisions}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        scrollFocusedMenuItemIntoView(event);
      }}
      className={cn(contentClass, contextHeightClass, className)}
      {...props}
    />
  </Ctx.Portal>
));
ContextMenuContent.displayName = "ContextMenuContent";

export const ContextMenuItem = React.forwardRef<
  React.ComponentRef<typeof Ctx.Item>,
  React.ComponentPropsWithoutRef<typeof Ctx.Item> & { destructive?: boolean }
>(({ className, destructive, ...props }, ref) => (
  <Ctx.Item ref={ref} className={cn(itemClass, destructive && "text-destructive [&_svg]:text-destructive", className)} {...props} />
));
ContextMenuItem.displayName = "ContextMenuItem";

export const ContextMenuCheckboxItem = React.forwardRef<
  React.ComponentRef<typeof Ctx.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof Ctx.CheckboxItem>
>(({ className, children, ...props }, ref) => (
  <Ctx.CheckboxItem ref={ref} className={cn(itemClass, "pr-7", className)} {...props}>
    {children}
    <Ctx.ItemIndicator className="absolute right-2">
      <Check className="size-3.5" />
    </Ctx.ItemIndicator>
  </Ctx.CheckboxItem>
));
ContextMenuCheckboxItem.displayName = "ContextMenuCheckboxItem";

export function ContextMenuSeparator({ className }: { className?: string }) {
  return <Ctx.Separator className={cn("mx-2.5 my-1.5 h-px bg-hairline", className)} />;
}

export const ContextMenuSub = Ctx.Sub;

/** A row that opens a submenu; the arrow at its end says so. */
export const ContextMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof Ctx.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof Ctx.SubTrigger>
>(({ className, children, ...props }, ref) => (
  <Ctx.SubTrigger ref={ref} className={cn(itemClass, "data-[state=open]:bg-(--control)", className)} {...props}>
    <span className="flex min-w-0 flex-1 items-center gap-2.5">{children}</span>
    <ChevronRight className="shrink-0 size-3.5! text-faint!" />
  </Ctx.SubTrigger>
));
ContextMenuSubTrigger.displayName = "ContextMenuSubTrigger";

export const ContextMenuSubContent = React.forwardRef<
  React.ComponentRef<typeof Ctx.SubContent>,
  React.ComponentPropsWithoutRef<typeof Ctx.SubContent>
>(({ className, collisionPadding = COLLISION_PADDING, sticky = "always", avoidCollisions = true, onFocusCapture, ...props }, ref) => (
  <Ctx.Portal>
    <Ctx.SubContent
      ref={ref}
      collisionPadding={collisionPadding}
      sticky={sticky}
      avoidCollisions={avoidCollisions}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        scrollFocusedMenuItemIntoView(event);
      }}
      className={cn(contentClass, contextSubHeightClass, className)}
      {...props}
    />
  </Ctx.Portal>
));
ContextMenuSubContent.displayName = "ContextMenuSubContent";

/** A heading over a group of items, as in a dropdown. */
export const ContextMenuLabel = DropdownMenuLabel;
