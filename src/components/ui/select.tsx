import * as React from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover as PopoverPrimitive, Select as SelectPrimitive } from "radix-ui";
import { Check, ChevronDown, ChevronUp, Search } from "@/icons";
import { cn } from "@/lib/cn";

const EMPTY_VALUE_SENTINEL = "__onyx_select_empty__";

export const Select = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export type SelectTriggerVariant = "field" | "pill" | "compact";

const TRIGGER_VARIANTS: Record<SelectTriggerVariant, string> = {
  field:
    "h-9 w-full min-w-0 rounded-[11px] border border-hairline-strong bg-transparent px-3 text-sm text-foreground hover:border-hairline-strong hover:bg-surface-hover/50",
  pill:
    "h-8 min-w-0 max-w-full rounded-[10px] border border-transparent bg-(--control) px-3 text-xs font-medium text-foreground hover:border-hairline-strong hover:bg-surface-hover",
  compact:
    "h-8 min-w-0 max-w-full rounded-[10px] border border-transparent bg-(--control) px-3 text-xs font-medium text-foreground hover:border-hairline-strong hover:bg-surface-hover",
};

export const SelectTrigger = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> & {
    variant?: SelectTriggerVariant;
    leadingIcon?: React.ReactNode;
  }
>(({ className, children, variant = "field", leadingIcon, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      "inline-flex items-center justify-between gap-2 whitespace-nowrap outline-none transition-colors select-none",
      "focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20",
      "disabled:cursor-not-allowed disabled:opacity-50",
      "aria-[invalid=true]:border-destructive/60 aria-[invalid=true]:focus-visible:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/20",
      "data-[placeholder]:text-placeholder [&>span]:min-w-0 [&>span]:truncate",
      TRIGGER_VARIANTS[variant],
      className,
    )}
    {...props}
  >
    <span className="inline-flex min-w-0 flex-1 items-center gap-2 truncate text-left">
      {leadingIcon ? <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">{leadingIcon}</span> : null}
      <span className="min-w-0 truncate">{children}</span>
    </span>
    <SelectPrimitive.Icon asChild>
      <ChevronDown aria-hidden className="size-3.5 shrink-0 text-faint transition-transform duration-150" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = "SelectTrigger";

export const SelectScrollUpButton = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    ref={ref}
    className={cn("flex cursor-default items-center justify-center py-1 text-faint", className)}
    {...props}
  >
    <ChevronUp className="size-3.5" />
  </SelectPrimitive.ScrollUpButton>
));
SelectScrollUpButton.displayName = "SelectScrollUpButton";

export const SelectScrollDownButton = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    ref={ref}
    className={cn("flex cursor-default items-center justify-center py-1 text-faint", className)}
    {...props}
  >
    <ChevronDown className="size-3.5" />
  </SelectPrimitive.ScrollDownButton>
));
SelectScrollDownButton.displayName = "SelectScrollDownButton";

export const SelectContent = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = "popper", sideOffset = 4, collisionPadding = 8, ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      ref={ref}
      position={position}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={cn(
        "z-(--z-menu) overflow-hidden rounded-card border border-hairline-strong bg-popover text-popover-foreground shadow-elevated",
        "max-h-[min(18rem,var(--radix-select-content-available-height))] max-w-[var(--radix-select-content-available-width)]",
        position === "popper" && "min-w-[var(--radix-select-trigger-width)]",
        "motion-safe:data-[state=open]:animate-menu-in",
        className,
      )}
      {...props}
    >
      <SelectScrollUpButton />
      <SelectPrimitive.Viewport className="max-h-[min(17.5rem,var(--radix-select-content-available-height))] overflow-y-auto p-1.5 scrollbar-thin">
        {children}
      </SelectPrimitive.Viewport>
      <SelectScrollDownButton />
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
));
SelectContent.displayName = "SelectContent";

export const SelectLabel = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn("px-2.5 py-1 text-2xs font-medium text-faint", className)}
    {...props}
  />
));
SelectLabel.displayName = "SelectLabel";

export const SelectItem = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & {
    leadingIcon?: React.ReactNode;
    note?: string;
  }
>(({ className, children, leadingIcon, note, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      "relative flex w-full cursor-default select-none items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-8 text-xs text-foreground outline-none transition-colors",
      "data-[highlighted]:bg-veil-strong data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
      className,
    )}
    {...props}
  >
    {leadingIcon ? <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">{leadingIcon}</span> : null}
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    {note ? <span className="ml-auto pl-2 text-2xs text-faint">{note}</span> : null}
    <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="size-3.5 text-foreground" />
      </SelectPrimitive.ItemIndicator>
    </span>
  </SelectPrimitive.Item>
));
SelectItem.displayName = "SelectItem";

export const SelectSeparator = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    className={cn("-mx-1 my-1 h-px bg-hairline", className)}
    {...props}
  />
));
SelectSeparator.displayName = "SelectSeparator";

export interface OnyxSelectOption {
  value: string;
  label: string;
  note?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  title?: string;
}

export interface OnyxSelectGroup {
  label?: string;
  options: OnyxSelectOption[];
}

/**
 * Single-value selector built on Radix Popover with WAI-ARIA
 * combobox/listbox semantics. Renders zero native `<select>` elements (even
 * inside `<form>`), handles empty-string ("") options natively, and provides
 * full keyboard navigation + portal collision handling across Dark & Light.
 */
export function OnyxSelect({
  value,
  onValueChange,
  options,
  groups,
  placeholder,
  variant = "field",
  leadingIcon,
  disabled,
  id,
  className,
  contentClassName,
  align = "start",
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-invalid": ariaInvalid,
  "data-testid": testId,
}: {
  value: string;
  onValueChange: (next: string) => void;
  options?: OnyxSelectOption[];
  groups?: OnyxSelectGroup[];
  placeholder?: string;
  variant?: SelectTriggerVariant;
  leadingIcon?: React.ReactNode;
  disabled?: boolean;
  id?: string;
  name?: string;
  className?: string;
  contentClassName?: string;
  align?: "start" | "center" | "end";
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  "data-testid"?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const listboxId = React.useId();
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const typeaheadRef = React.useRef<{ buffer: string; timer: number | null }>({ buffer: "", timer: null });

  React.useEffect(() => () => {
    if (typeaheadRef.current.timer !== null) window.clearTimeout(typeaheadRef.current.timer);
  }, []);

  const flatOptions = React.useMemo(
    () => (groups ? groups.flatMap((group) => group.options) : (options ?? [])),
    [groups, options],
  );
  const selectedOption = flatOptions.find((option) => option.value === value) ?? null;

  const focusOptionAt = React.useCallback((nextIndex: number) => {
    const items = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not([aria-disabled="true"])');
    if (!items || items.length === 0) return;
    const bounded = ((nextIndex % items.length) + items.length) % items.length;
    const target = items[bounded];
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
  }, []);

  React.useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const targetEl =
        listRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]:not([aria-disabled="true"])') ??
        listRef.current?.querySelector<HTMLButtonElement>('[role="option"]:not([aria-disabled="true"])');
      if (targetEl) {
        targetEl.focus();
        targetEl.scrollIntoView?.({ block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen(true);
    }
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = listRef.current ? [...listRef.current.querySelectorAll<HTMLButtonElement>('[role="option"]:not([aria-disabled="true"])')] : [];
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusOptionAt(currentIndex < 0 ? 0 : currentIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusOptionAt(currentIndex < 0 ? items.length - 1 : currentIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusOptionAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusOptionAt(items.length - 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const char = event.key.toLowerCase();
      if (char.trim() === "") return;
      const state = typeaheadRef.current;
      if (state.timer !== null) window.clearTimeout(state.timer);
      state.buffer = `${state.buffer}${char}`;
      state.timer = window.setTimeout(() => {
        state.buffer = "";
        state.timer = null;
      }, 500);
      const start = currentIndex >= 0 ? currentIndex + 1 : 0;
      const ordered = [...items.slice(start), ...items.slice(0, start)];
      const match =
        ordered.find((item) => (item.textContent?.trim().toLowerCase() ?? "").startsWith(state.buffer)) ??
        ordered.find((item) => (item.textContent?.trim().toLowerCase() ?? "").startsWith(char));
      if (match) {
        event.preventDefault();
        match.focus();
        match.scrollIntoView?.({ block: "nearest" });
      }
    }
  };

  const renderOption = (option: OnyxSelectOption, index: number) => {
    const isSelected = option.value === value;
    return (
      <button
        key={`${option.value || EMPTY_VALUE_SENTINEL}:${index}`}
        type="button"
        role="option"
        aria-selected={isSelected}
        aria-disabled={option.disabled ? "true" : undefined}
        data-disabled={option.disabled ? "" : undefined}
        title={option.title}
        tabIndex={option.disabled ? -1 : 0}
        onClick={() => {
          if (option.disabled) return;
          onValueChange(option.value);
          setOpen(false);
        }}
        onKeyDown={(event) => {
          if (option.disabled) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onValueChange(option.value);
            setOpen(false);
          }
        }}
        className={cn(
          "relative flex w-full cursor-default select-none items-center gap-2 rounded-lg py-1.5 pl-2.5 pr-8 text-left text-xs text-foreground outline-none transition-colors",
          "hover:bg-veil-strong focus-visible:bg-veil-strong",
          option.disabled && "pointer-events-none opacity-45",
          isSelected && "font-medium",
        )}
      >
        {option.icon ? <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">{option.icon}</span> : null}
        <span className="min-w-0 truncate">{option.label}</span>
        {option.note ? <span className="ml-auto pl-2 text-2xs text-faint">{option.note}</span> : null}
        {isSelected && (
          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
            <Check className="size-3.5 text-foreground" />
          </span>
        )}
      </button>
    );
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? listboxId : undefined}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-invalid={ariaInvalid}
          data-testid={testId}
          data-value={value}
          data-state={open ? "open" : "closed"}
          disabled={disabled}
          onKeyDown={handleTriggerKeyDown}
          className={cn(
            "inline-flex items-center justify-between gap-2 whitespace-nowrap outline-none transition-colors select-none",
            "focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20",
            "disabled:cursor-not-allowed disabled:opacity-50",
            "aria-[invalid=true]:border-destructive/60 aria-[invalid=true]:focus-visible:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/20",
            !selectedOption && "text-placeholder",
            TRIGGER_VARIANTS[variant],
            className,
          )}
        >
          <span className="inline-flex min-w-0 flex-1 items-center gap-2 truncate text-left">
            {leadingIcon ? <span className="inline-flex shrink-0 items-center text-muted-foreground [&_svg]:size-3.5">{leadingIcon}</span> : null}
            <span className="min-w-0 truncate">{selectedOption?.label ?? placeholder ?? ""}</span>
          </span>
          <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-180")} />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          align={align}
          sideOffset={4}
          collisionPadding={8}
          className={cn(
            "z-(--z-menu) min-w-[var(--radix-popover-trigger-width)] max-w-[min(22rem,var(--radix-popover-content-available-width))] overflow-hidden rounded-card border border-hairline-strong bg-popover p-1.5 text-popover-foreground shadow-elevated",
            "motion-safe:data-[state=open]:animate-menu-in",
            contentClassName,
          )}
        >
          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            onKeyDown={handleListKeyDown}
            className="max-h-[min(17.5rem,var(--radix-popover-content-available-height))] overflow-y-auto scrollbar-thin"
          >
            {groups ? (
              groups.map((group, groupIndex) => (
                <React.Fragment key={group.label ?? `group-${groupIndex}`}>
                  {groupIndex > 0 && <div className="-mx-1 my-1 h-px bg-hairline" role="separator" />}
                  {group.label ? <div className="px-2.5 py-1 text-2xs font-medium text-faint">{group.label}</div> : null}
                  {group.options.map(renderOption)}
                </React.Fragment>
              ))
            ) : (
              (options ?? []).map(renderOption)
            )}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

/** Format "09:00" -> "9:00 AM", "17:30" -> "5:30 PM". */
export function formatTime12h(hhmm: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return hhmm;
  const hour24 = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour24) || !Number.isFinite(minute) || hour24 < 0 || hour24 > 23 || minute < 0 || minute > 59) {
    return hhmm;
  }
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

/** Normalize user-typed time ("9:15", "09:15", "9:15 pm") into 24h "HH:MM", or null if invalid. */
export function parseTimeInput(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})\s*(am|pm)?$/i.exec(trimmed);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiem = match[3]?.toLowerCase();
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const HALF_HOUR_SLOTS: string[] = Array.from({ length: 48 }, (_, index) => {
  const hour = Math.floor(index / 2);
  const minute = (index % 2) * 30;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
});

/**
 * Friendly time-of-day picker ("9:00 AM ⌄") with 30-minute presets and
 * an inline custom HH:MM entry inside the popover — zero native `<input type="time">`.
 */
export function OnyxTimePicker({
  value,
  onChange,
  variant = "pill",
  disabled,
  id,
  className,
  "aria-label": ariaLabel = "Time",
  "aria-invalid": ariaInvalid,
  "data-testid": testId,
}: {
  value: string;
  onChange: (next: string) => void;
  variant?: SelectTriggerVariant;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  "data-testid"?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const [customText, setCustomText] = React.useState(value);
  const [customInvalid, setCustomInvalid] = React.useState(false);
  const listboxId = React.useId();
  const listRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    setCustomText(value);
    setCustomInvalid(false);
  }, [value, open]);

  React.useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const selectedEl = listRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
      if (selectedEl) {
        selectedEl.focus();
        selectedEl.scrollIntoView?.({ block: "center" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const slots = React.useMemo(() => {
    if (HALF_HOUR_SLOTS.includes(value)) return HALF_HOUR_SLOTS;
    const normalized = parseTimeInput(value);
    if (!normalized || HALF_HOUR_SLOTS.includes(normalized)) return HALF_HOUR_SLOTS;
    return [...HALF_HOUR_SLOTS, normalized].sort();
  }, [value]);

  const focusSlotAt = React.useCallback((nextIndex: number) => {
    const items = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (!items || items.length === 0) return;
    const bounded = ((nextIndex % items.length) + items.length) % items.length;
    const target = items[bounded];
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const handleTimeListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = listRef.current ? [...listRef.current.querySelectorAll<HTMLButtonElement>('[role="option"]')] : [];
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusSlotAt(currentIndex < 0 ? 0 : currentIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusSlotAt(currentIndex < 0 ? items.length - 1 : currentIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusSlotAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusSlotAt(items.length - 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    }
  };

  const commitCustom = () => {
    const parsed = parseTimeInput(customText);
    if (!parsed) {
      setCustomInvalid(true);
      return;
    }
    onChange(parsed);
    setCustomInvalid(false);
    setOpen(false);
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? listboxId : undefined}
          aria-label={ariaLabel}
          aria-invalid={ariaInvalid}
          data-testid={testId}
          data-value={value}
          disabled={disabled}
          onKeyDown={(event) => {
            if (disabled) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setOpen(true);
            }
          }}
          className={cn(
            "inline-flex items-center justify-between gap-2 whitespace-nowrap outline-none transition-colors select-none tabular-nums",
            "focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20",
            "disabled:cursor-not-allowed disabled:opacity-50",
            "aria-[invalid=true]:border-destructive/60",
            TRIGGER_VARIANTS[variant],
            className,
          )}
        >
          <span className="truncate">{formatTime12h(value)}</span>
          <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-180")} />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="z-(--z-menu) w-48 overflow-hidden rounded-card border border-hairline-strong bg-popover p-1.5 text-popover-foreground shadow-elevated motion-safe:data-[state=open]:animate-menu-in"
        >
          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            onKeyDown={handleTimeListKeyDown}
            className="max-h-56 overflow-y-auto scrollbar-thin"
          >
            {slots.map((slot) => {
              const selected = slot === value;
              return (
                <button
                  key={slot}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    onChange(slot);
                    setOpen(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onChange(slot);
                      setOpen(false);
                    }
                  }}
                  className={cn(
                    "relative flex w-full cursor-default select-none items-center rounded-lg py-1.5 pl-2.5 pr-8 text-left text-xs tabular-nums text-foreground outline-none transition-colors",
                    "hover:bg-veil-strong focus-visible:bg-veil-strong",
                    selected && "font-medium",
                  )}
                >
                  <span>{formatTime12h(slot)}</span>
                  {selected && (
                    <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
                      <Check className="size-3.5 text-foreground" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="mt-1.5 border-t border-hairline px-1 pt-1.5">
            <div className="flex items-center gap-1.5">
              <input
                aria-label="Custom time"
                aria-invalid={customInvalid || undefined}
                value={customText}
                onChange={(event) => {
                  setCustomText(event.target.value);
                  setCustomInvalid(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitCustom();
                  }
                }}
                placeholder="09:00"
                className="h-7 min-w-0 flex-1 rounded-lg border border-hairline bg-well px-2 font-mono text-xs text-foreground outline-none focus:border-ring/50 aria-[invalid=true]:border-destructive/60"
              />
              <button
                type="button"
                onClick={commitCustom}
                className="h-7 shrink-0 rounded-lg border border-hairline bg-card px-2 text-2xs font-medium text-foreground transition-colors hover:border-hairline-strong hover:bg-surface-hover"
              >
                Set
              </button>
            </div>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

/** Format an IANA timezone into a compact GMT offset label such as "GMT+5:30" or "GMT+0". */
export function formatGmtOffset(timezone: string): string {
  const trimmed = timezone.trim();
  if (!trimmed) return "GMT";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const offset = parts.find((part) => part.type === "timeZoneName")?.value;
    if (offset) return offset;
  } catch {
    // Fall back to the raw identifier for unknown or invalid zones.
  }
  return trimmed;
}

/**
 * Searchable IANA timezone picker.
 * Renders either a calm inline offset chip ("GMT+5:30") or a standard field trigger.
 */
export function OnyxTimezonePicker({
  value,
  onChange,
  zones,
  variant = "field",
  disabled,
  id,
  className,
  "aria-label": ariaLabel = "Timezone",
  "aria-invalid": ariaInvalid,
  "data-testid": testId,
}: {
  value: string;
  onChange: (next: string) => void;
  zones: string[];
  variant?: "inline" | "field";
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  "data-testid"?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const listboxId = React.useId();
  const listRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const offsetText = React.useMemo(() => formatGmtOffset(value), [value]);
  const allZones = React.useMemo(() => {
    const unique = new Set(zones);
    if (value && !unique.has(value)) return [value, ...zones];
    return zones;
  }, [zones, value]);

  const filtered = React.useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return allZones.slice(0, 80);
    return allZones.filter((zone) => zone.toLowerCase().includes(needle)).slice(0, 80);
  }, [allZones, query]);

  React.useEffect(() => {
    if (!open) return;
    const selectedIdx = filtered.indexOf(value);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
  }, [open, filtered, value]);

  React.useEffect(() => {
    if (!open || filtered.length === 0) return;
    const optionEl = listRef.current?.querySelector<HTMLButtonElement>(`[data-tz-index="${activeIndex}"]`);
    optionEl?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, filtered.length]);

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((prev) => (prev + 1) % filtered.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex(filtered.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const picked = filtered[activeIndex];
      if (picked) {
        onChange(picked);
        setOpen(false);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        {variant === "inline" ? (
          <button
            id={id}
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-controls={open ? listboxId : undefined}
            aria-label={ariaLabel}
            aria-invalid={ariaInvalid}
            data-testid={testId}
            data-value={value}
            disabled={disabled}
            title={value || "Choose timezone"}
            onKeyDown={(event) => {
              if (disabled) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setOpen(true);
              }
            }}
            className={cn(
              "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50",
              className,
            )}
          >
            <span>{offsetText}</span>
          </button>
        ) : (
          <button
            id={id}
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-controls={open ? listboxId : undefined}
            aria-label={ariaLabel}
            aria-invalid={ariaInvalid}
            data-testid={testId}
            data-value={value}
            disabled={disabled}
            onKeyDown={(event) => {
              if (disabled) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setOpen(true);
              }
            }}
            className={cn(
              "inline-flex items-center justify-between gap-2 whitespace-nowrap outline-none transition-colors select-none",
              "focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20",
              "disabled:cursor-not-allowed disabled:opacity-50",
              "aria-[invalid=true]:border-destructive/60",
              TRIGGER_VARIANTS.field,
              className,
            )}
          >
            <span className="truncate">{value || "Choose timezone"}</span>
            <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", open && "rotate-180")} />
          </button>
        )}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="z-(--z-menu) w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-card border border-hairline-strong bg-popover p-1.5 text-popover-foreground shadow-elevated motion-safe:data-[state=open]:animate-menu-in"
        >
          <div className="relative mb-1.5">
            <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <input
              aria-label="Search timezones"
              aria-controls={listboxId}
              aria-activedescendant={filtered[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="Search timezone (e.g. UTC, Tokyo)…"
              className="h-8 w-full rounded-lg border border-hairline bg-well pl-8 pr-2.5 text-xs text-foreground placeholder:text-placeholder outline-none focus:border-ring/50"
            />
          </div>
          <div ref={listRef} id={listboxId} role="listbox" aria-label={ariaLabel} className="max-h-56 overflow-y-auto scrollbar-thin">
            {filtered.length === 0 ? (
              <div className="px-2.5 py-2 text-2xs text-faint">No matching timezones</div>
            ) : (
              filtered.map((zone, index) => {
                const selected = zone === value;
                const active = index === activeIndex;
                return (
                  <button
                    key={zone}
                    id={`${listboxId}-opt-${index}`}
                    data-tz-index={index}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => {
                      onChange(zone);
                      setOpen(false);
                    }}
                    className={cn(
                      "relative flex w-full cursor-default select-none items-center justify-between gap-2 rounded-lg py-1.5 pl-2.5 pr-8 text-left text-xs text-foreground outline-none transition-colors",
                      "hover:bg-veil-strong focus-visible:bg-veil-strong",
                      active && "bg-veil-strong",
                      selected && "font-medium",
                    )}
                  >
                    <span className="min-w-0 truncate">{zone}</span>
                    {selected && (
                      <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
                        <Check className="size-3.5 text-foreground" />
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
