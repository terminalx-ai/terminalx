import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Titled card section heading matching AppearanceTab verbatim. */
export const SETTINGS_CARD_TITLE_CLASS = "mb-2 text-xs font-medium text-foreground";

/**
 * Grouped settings card container matching AppearanceTab verbatim, with automatic
 * normalization for nested RegisteredSetting rows so they sit inset with crisp
 * hairline dividers and no trailing double-border.
 */
export const SETTINGS_CARD_CONTAINER_CLASS =
  "divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40 "
  + "[&_[data-setting-id]>.border-hairline-strong]:border-b-0 "
  + "[&_[data-setting-id]>.border-hairline-strong]:px-4 "
  + "[&_[data-setting-id]>.border-hairline-strong]:py-3.5";

/** Standard row padding and alignment inside a SettingsCardGroup. */
export const SETTINGS_CARD_ROW_CLASS = "flex items-center justify-between gap-4 px-4 py-3.5";

/** Pill select wrapper matching AppearanceTab select controls verbatim. */
export const SETTINGS_PILL_SELECT_WRAPPER_CLASS =
  "relative inline-flex h-8 min-w-[8.75rem] items-center rounded-full border border-hairline-strong bg-well text-xs transition-colors hover:bg-surface-hover focus-within:ring-2 focus-within:ring-ring/40";

/** Native select element styled cleanly inside SETTINGS_PILL_SELECT_WRAPPER_CLASS. */
export const SETTINGS_PILL_SELECT_CLASS =
  "h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50";

export function SettingsCardGroup({
  title,
  ariaLabel,
  className,
  cardClassName,
  children,
}: {
  title?: string;
  ariaLabel?: string;
  className?: string;
  cardClassName?: string;
  children: ReactNode;
}) {
  return (
    <div role="region" aria-label={ariaLabel ?? title} className={className}>
      {title && <h3 className={SETTINGS_CARD_TITLE_CLASS}>{title}</h3>}
      <div data-settings-card="" className={cn(SETTINGS_CARD_CONTAINER_CLASS, cardClassName)}>
        {children}
      </div>
    </div>
  );
}

export function SettingsCardRow({
  label,
  description,
  control,
  wrap = false,
  disabled = false,
  className,
  children,
  ...anchor
}: {
  label: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  wrap?: boolean;
  disabled?: boolean;
  className?: string;
  children?: ReactNode;
  /** Where a Settings link lands, given by the registry when the row is a registered one. */
  "data-setting-id"?: string;
  "data-setting-instance"?: string;
  tabIndex?: number;
}) {
  return (
    <div {...anchor} className={cn("flex flex-col gap-2 px-4 py-3.5 outline-none", disabled && "opacity-60", className)}>
      <div className={cn("flex items-center justify-between gap-4", wrap && "flex-wrap")}>
        <div className={cn("min-w-0", wrap && "flex-1")}>
          <div className="text-sm font-medium text-foreground">{label}</div>
          {description && (
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
          )}
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {children}
    </div>
  );
}
