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
  "max-h-[min(var(--radix-dropdown-menu-content-available-height),28rem,calc(100dvh-24px))] max-w-[min(var(--radix-dropdown-menu-content-available-width),calc(100vw-24px))]";
const dropdownSubHeightClass =
  "max-h-[min(var(--radix-dropdown-menu-content-available-height),24rem,calc(100dvh-24px))]";
const contextHeightClass =
  "max-h-[min(var(--radix-context-menu-content-available-height),28rem,calc(100dvh-24px))]";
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

export const DropdownMenuContent = React.forwardRef<
  React.ComponentRef<typeof Prim.Content>,
  React.ComponentPropsWithoutRef<typeof Prim.Content>
>(({ className, sideOffset = 4, collisionPadding = COLLISION_PADDING, sticky = "always", avoidCollisions = true, onFocusCapture, onCloseAutoFocus = returnFocusAfterKeyboardOnly, ...props }, ref) => (
  <Prim.Portal>
    <Prim.Content
      ref={ref}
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
    <Prim.Item asChild onSelect={(event) => event.preventDefault()}>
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
  "relative flex cursor-default select-none items-center gap-2.5 whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-xs outline-none data-[highlighted]:bg-(--control-hover) data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

/** A row that opens a submenu, styled as an item; the arrow at its end says so. */
export const DropdownMenuSubTrigger = React.forwardRef<
  React.ComponentRef<typeof Prim.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof Prim.SubTrigger>
>(({ className, children, ...props }, ref) => (
  <Prim.SubTrigger ref={ref} className={cn(itemClass, "data-[state=open]:bg-(--control)", className)} {...props}>
    <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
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
  return <div className={cn("px-2.5 pb-1 pt-1.5 text-2xs font-medium text-faint", className)} {...props} />;
}

export function DropdownMenuSeparator({ className }: { className?: string }) {
  return <Prim.Separator className={cn("mx-2.5 my-1.5 h-px bg-hairline", className)} />;
}

export function MenuShortcut({ keys }: { keys: string[] }) {
  return (
    <span className="ml-auto flex gap-0.5 pl-4 text-xs text-faint">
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
    <kbd aria-hidden data-menu-kbd="" className="ml-auto inline-flex shrink-0 items-center justify-center pl-4 font-sans text-2xs font-medium text-faint">
      {text}
    </kbd>
  );
}

/** An item's label with a quieter line under it saying what it does (02.14: "Hide project", "Remove project…"). */
export function MenuItemText({ label, hint }: { label: React.ReactNode; hint: React.ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{label}</span>
      <span className="whitespace-normal text-xs leading-4 text-faint">{hint}</span>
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
>(({ className, collisionPadding = COLLISION_PADDING, sticky = "always", avoidCollisions = true, onFocusCapture, ...props }, ref) => (
  <Ctx.Portal>
    <Ctx.Content
      ref={ref}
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
    <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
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
