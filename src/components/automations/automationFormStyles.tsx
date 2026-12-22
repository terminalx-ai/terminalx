import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";

/** Shared automation form input styles across AutomationEditor, AutomationSourceFields, and PrecheckSection. */
export const AUTOMATION_INPUT =
  "h-9 w-full min-w-0 rounded-xl border border-hairline bg-well px-3 text-sm text-foreground placeholder:text-placeholder outline-none ring-offset-background transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20 aria-[invalid=true]:border-destructive/60 aria-[invalid=true]:focus:border-destructive aria-[invalid=true]:focus:ring-destructive/20";

export const AUTOMATION_TEXTAREA =
  "w-full min-w-0 resize-y rounded-xl border border-hairline bg-well px-3.5 py-2.5 text-sm leading-relaxed text-foreground placeholder:text-placeholder outline-none transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20 aria-[invalid=true]:border-destructive/60 aria-[invalid=true]:focus:border-destructive aria-[invalid=true]:focus:ring-destructive/20";

export const AUTOMATION_LABEL = "flex min-w-0 flex-col gap-1.5 text-xs font-medium text-foreground";

export const AUTOMATION_TOGGLE_ROW =
  "col-span-2 flex items-center justify-between gap-3 rounded-xl border border-hairline bg-well/80 px-3.5 py-2.5 text-xs transition-colors hover:border-hairline-strong";

export const AUTOMATION_WARNING_NOTE =
  "col-span-2 rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground";

export const AUTOMATION_SECTION_TITLE =
  "col-span-2 flex items-center justify-between gap-2 border-t border-hairline pt-3.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground";

/**
 * Numeric input that allows clearing or editing freely without snapping to the
 * minimum mid-keystroke. Emits clamped integers while typing and restores the
 * committed value on blur if left empty or non-numeric.
 */
export function BoundedNumberInput({
  value,
  min,
  max,
  onChange,
  className,
  placeholder,
  "aria-label": ariaLabel,
}: {
  value: number;
  min: number;
  max?: number;
  onChange: (next: number) => void;
  className?: string;
  placeholder?: string;
  "aria-label"?: string;
}) {
  const [text, setText] = useState(() => String(value));

  useEffect(() => {
    if (text.trim() !== "" && Number(text) !== value) {
      setText(String(value));
    }
  }, [value]);

  const clamp = (raw: number) => {
    const rounded = Math.round(raw);
    const floored = Math.max(min, rounded);
    return max === undefined ? floored : Math.min(max, floored);
  };

  return (
    <input
      type="number"
      min={min}
      max={max}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={text}
      onChange={(event) => {
        const nextText = event.target.value;
        setText(nextText);
        if (nextText.trim() === "") return;
        const parsed = Number(nextText);
        if (Number.isFinite(parsed)) onChange(clamp(parsed));
      }}
      onBlur={() => {
        if (text.trim() === "") {
          setText(String(value));
          return;
        }
        const parsed = Number(text);
        const committed = Number.isFinite(parsed) ? clamp(parsed) : value;
        if (committed !== value) onChange(committed);
        setText(String(committed));
      }}
      className={cn(AUTOMATION_INPUT, className)}
    />
  );
}
