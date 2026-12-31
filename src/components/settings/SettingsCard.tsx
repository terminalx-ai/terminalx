import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { ChevronRight, ChevronsUpDown } from "@/icons";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { cn } from "@/lib/cn";

/** The heading of a group of settings. */
export const SETTINGS_CARD_TITLE_CLASS = "mb-2 text-heading text-foreground";

/**
 * A group of settings: rows on the page itself, with a hairline between two of them and no frame around them. The
 * rows bring their own padding, which the negative margin gives back, so their words start where the heading does.
 * Nested RegisteredSetting rows are normalized to the same padding, with no second line under them.
 */
export const SETTINGS_CARD_CONTAINER_CLASS =
  "tx-setting-rows -mx-4 divide-y divide-hairline "
  + "[&_[data-setting-id]>.border-hairline-strong]:border-b-0 "
  + "[&_[data-setting-id]>.border-hairline-strong]:px-4 "
  + "[&_[data-setting-id]>.border-hairline-strong]:py-3.5";

/** Standard row padding and alignment inside a SettingsCardGroup. */
export const SETTINGS_CARD_ROW_CLASS = "flex items-center justify-between gap-4 px-4 py-3.5";

/** The frame of every pull-down in Settings. */
export const SETTINGS_PILL_SELECT_WRAPPER_CLASS =
  "tx-field relative inline-flex h-8 min-w-[8.75rem] max-w-full items-center rounded-[10px] text-body";

/** Native select element styled cleanly inside SETTINGS_PILL_SELECT_WRAPPER_CLASS. */
export const SETTINGS_PILL_SELECT_CLASS =
  "h-full w-full min-w-0 cursor-default appearance-none truncate bg-transparent pl-3 pr-8 text-body text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50";

/** One pull-down for the whole of Settings. The system's own list opens from it, so it works with every keyboard and reader. */
export function SettingsSelect({ className, children, ...props }: ComponentPropsWithoutRef<"select">) {
  return (
    <span className={cn(SETTINGS_PILL_SELECT_WRAPPER_CLASS, className)}>
      <select {...props} className={SETTINGS_PILL_SELECT_CLASS}>{children}</select>
      <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
    </span>
  );
}

export function SettingsCardGroup({
  title,
  note,
  ariaLabel,
  className,
  cardClassName,
  children,
  ...props
}: {
  title?: string;
  /** One line under the title, when the title alone does not say what the group is for. */
  note?: ReactNode;
  ariaLabel?: string;
  className?: string;
  cardClassName?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <div {...props} role="region" aria-label={ariaLabel ?? title} className={className}>
      {title && <h3 className={cn(SETTINGS_CARD_TITLE_CLASS, note && "mb-0")}>{title}</h3>}
      {note && <p className="mb-2 mt-0.5 text-support text-muted-foreground">{note}</p>}
      <div data-settings-card="" className={cn(SETTINGS_CARD_CONTAINER_CLASS, cardClassName)}>
        {children}
      </div>
    </div>
  );
}

/** Sent up from a row that a link or the search is about to show, so that the folds around it open first. */
export const REVEAL_SETTING_EVENT = "terminalx:reveal-setting";

/**
 * What few people change, closed to a line that says what is inside. The settings stay in the page while it is closed,
 * so a link to one of them opens the fold and lands on it.
 */
export function SettingsFold({ title, note, children, defaultOpen = false, open: held, onOpenChange, ...props }: {
  title: string;
  /** What is in it, in a few words. */
  note?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  /** Opened and closed from outside, for a fold that something on the page can need open. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  "data-testid"?: string;
}) {
  const id = useId();
  const root = useRef<HTMLElement>(null);
  const [own, setOwn] = useState(defaultOpen);
  const open = held ?? own;
  const change = (next: boolean) => { setOwn(next); onOpenChange?.(next); };
  const latest = useRef(change);
  latest.current = change;
  useEffect(() => {
    const element = root.current;
    const reveal = () => latest.current(true);
    element?.addEventListener(REVEAL_SETTING_EVENT, reveal);
    return () => element?.removeEventListener(REVEAL_SETTING_EVENT, reveal);
  }, []);
  return (
    <section ref={root} {...props} aria-labelledby={id} data-settings-fold={open ? "open" : "closed"} className="min-w-0">
      <button type="button" aria-expanded={open} aria-labelledby={id} onClick={() => change(!open)} className="-mx-1.5 flex max-w-full items-center gap-2 rounded-lg px-1.5 py-1 text-start text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/45">
        <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")} />
        <span id={id} className="shrink-0 font-medium text-foreground">{title}</span>
        {note && !open && <span className="min-w-0 truncate text-muted-foreground">{note}</span>}
      </button>
      {/* Room inside the clip for a focus ring, given back outside it so the cards keep the page's edge. */}
      <FoldBody open={open} className="-mx-1 px-1 pb-1"><div className="flex flex-col gap-6 pt-3">{children}</div></FoldBody>
    </section>
  );
}

/** A setting that lives on another page: what it is, and the way there. */
export function SettingsLinkRow({ label, description, action, onOpen }: { label: ReactNode; description?: ReactNode; action: string; onOpen: () => void }) {
  return <SettingsCardRow label={label} description={description} control={<Button size="sm" variant="ghost" onClick={onOpen}>{action}<ChevronRight aria-hidden /></Button>} />;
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
  "data-testid"?: string;
  tabIndex?: number;
}) {
  return (
    <div {...anchor} className={cn("flex flex-col gap-2 px-4 py-3.5 outline-none", disabled && "opacity-60", className)}>
      <div className={cn("flex items-center justify-between gap-4", wrap && "flex-wrap")}>
        <div className={cn("min-w-0", wrap && "flex-1 basis-56")}>
          <div className="text-body font-medium text-foreground">{label}</div>
          {description && (
            <p className="mt-0.5 max-w-[62ch] text-support leading-relaxed text-muted-foreground">{description}</p>
          )}
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {children}
    </div>
  );
}
