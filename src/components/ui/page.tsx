import { useEffect, useId, useRef, useState, type ComponentType, type ReactNode, type Ref } from "react";
import { Check, ChevronLeft, ChevronRight, CircleAlert, Search, X } from "@/icons";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import { FoldBody } from "./Fold";

/**
 * How every page of the app is put together, so that a person who knows one page knows them all. Read top to bottom:
 *
 *   PageHeader   where am I, what is this for, and the one thing to do here
 *   NeedsYou     what is waiting for this person, with the answer on the same line; nothing when nothing waits
 *   Toolbar      find and narrow; only once there is enough to narrow
 *   Section      the work itself, as rows that open
 *   Blank        what to do when there is none of it yet
 *
 * The rules behind it: one solid button per page. A row opens when pressed anywhere; its other actions wait for the
 * pointer or the keyboard. State is a word with a dot, never a filled box. Numbers are said only when they change
 * what someone does next. Boxes hold things you can move or open, not text.
 */

type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
export type Tone = "neutral" | "working" | "attention" | "done" | "failed";

const TONE_DOT: Record<Tone, string> = {
  neutral: "bg-faint",
  working: "bg-info",
  attention: "bg-warning",
  done: "bg-success",
  failed: "bg-destructive",
};
const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  working: "text-info",
  attention: "text-warning",
  done: "text-muted-foreground",
  failed: "text-destructive",
};

const WIDTHS = { reading: "max-w-2xl", list: "max-w-4xl", wide: "max-w-6xl", full: "max-w-none" } as const;
export type PageWidth = keyof typeof WIDTHS;

/** The scrolling page and its centred column. Lists are `list`, forms and single things `reading`, boards `full`. */
export function Page({ width = "list", className, scrollRef, children, ...props }: {
  width?: PageWidth;
  className?: string;
  scrollRef?: Ref<HTMLDivElement>;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <div ref={scrollRef} {...props} className="@container/page min-h-0 min-w-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin">
      <div className={cn("mx-auto flex w-full flex-col gap-8 px-4 pt-6 pb-16 @min-[640px]/page:px-8 @min-[640px]/page:pt-10", WIDTHS[width], className)}>
        {children}
      </div>
    </div>
  );
}

/** Title, one sentence, and the actions: quiet ones first, the one solid button last. */
export function PageHeader({ title, lead, back, icon, accessory, actions, focus = false, onFocused, titleId, className, children }: {
  title: ReactNode;
  /** One sentence that says what this page is for, or how things stand. */
  lead?: ReactNode;
  back?: { label: string; onBack: () => void };
  icon?: ReactNode;
  /** Beside the title: a state word, never a button. */
  accessory?: ReactNode;
  actions?: ReactNode;
  /** Moves the keyboard to the title when the page shows. */
  focus?: boolean;
  onFocused?: () => void;
  titleId?: string;
  className?: string;
  children?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!focus) return;
    heading.current?.focus();
    onFocused?.();
  }, [focus, onFocused]);
  return (
    <header className={cn("flex flex-col gap-4", className)}>
      {back && (
        <Button variant="ghost" size="sm" className="-ms-2.5 -mb-2 self-start" onClick={back.onBack}>
          <ChevronLeft aria-hidden />{back.label}
        </Button>
      )}
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-[min(100%,16rem)] flex-1 items-start gap-3">
          {icon}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 ref={heading} id={titleId} tabIndex={-1} className="min-w-0 break-words text-title text-foreground outline-none">{title}</h1>
              {accessory}
            </div>
            {lead && <p className="mt-1 max-w-[60ch] text-body text-muted-foreground">{lead}</p>}
          </div>
        </div>
        {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

/** A state said in a word, with its dot. The dot breathes only while something is really running. */
export function StateWord({ tone, children, className, live = false }: { tone: Tone; children: ReactNode; className?: string; live?: boolean }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-body", TONE_TEXT[tone], className)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone], live && "tx-breathe")} />
      <span className="truncate">{children}</span>
    </span>
  );
}

export interface NeedsYouItem {
  id: string;
  /** What is waiting, in the words of the thing itself. */
  title: ReactNode;
  /** Whose it is, or why it waits. */
  note?: ReactNode;
  lead?: ReactNode;
  onOpen?: () => void;
  /** The answer, on the same line. */
  actions?: ReactNode;
  /** Under the title, whole: what a person must read before they answer, such as the command. */
  detail?: ReactNode;
  /** The row's name for a screen reader, where the title alone does not say whose it is. */
  openLabel?: string;
}

/** What waits for this person. It comes before everything else on a page and is not there when nothing waits. */
export function NeedsYou({ items, title = "Needs you", limit = 3, className }: { items: NeedsYouItem[]; title?: string; limit?: number; className?: string }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  // One more than the limit is simply shown: a "Show 1 more" would take the same room as the thing it hides.
  const shown = all || items.length <= limit + 1 ? items : items.slice(0, limit);
  return (
    <section aria-label={title} data-testid="page-needs-you" className={className}>
      <h2 className="mb-2 flex min-h-7 items-center gap-2 text-heading text-warning">
        <span aria-hidden className="size-1.5 rounded-full bg-warning" />{title}
        {items.length > 1 && <span className="tabular-nums">{items.length}</span>}
      </h2>
      <ul className="-mx-2">
        {shown.map((item) => <NeedsYouRow key={item.id} item={item} />)}
      </ul>
      {shown.length < items.length && (
        <Button variant="ghost" size="sm" className="mt-1" onClick={() => setAll(true)}>Show {items.length - shown.length} more</Button>
      )}
    </section>
  );
}

function NeedsYouRow({ item }: { item: NeedsYouItem }) {
  return (
    <Row data-row={item.id} lead={item.lead} title={item.title} note={item.note} onOpen={item.onOpen} openLabel={item.openLabel} actions={item.actions} keepActions>{item.detail}</Row>
  );
}

/** A titled part of a page. `fold` closes it to its heading, for what is needed now and then. */
export function Section({ title, note, count, actions, fold, defaultOpen = false, onOpenChange, className, children, ...props }: {
  title: string;
  note?: ReactNode;
  count?: number;
  actions?: ReactNode;
  fold?: boolean;
  defaultOpen?: boolean;
  /** Told when a fold opens or closes, for a body that is read only then. */
  onOpenChange?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  if (fold) {
    return (
      <section {...props} aria-labelledby={id} data-state={open ? "open" : "closed"} className={cn("min-w-0", className)}>
        <h2 id={id}>
          <button type="button" aria-expanded={open} onClick={() => { setOpen(!open); onOpenChange?.(!open); }} className="flex max-w-full items-center gap-2 whitespace-nowrap rounded-lg py-1 pe-2 text-start text-body font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/45">
            <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-faint transition-transform duration-150", open && "rotate-90")} />
            <span className="shrink-0">{title}</span>
            {count !== undefined && <span className="font-normal text-faint tabular-nums">{count}</span>}
            {note && <span className="min-w-0 truncate text-support font-normal text-muted-foreground">{note}</span>}
          </button>
        </h2>
        <FoldBody open={open} className="ps-6 pt-2">{children}</FoldBody>
      </section>
    );
  }
  return (
    <section {...props} aria-labelledby={id} className={cn("min-w-0", className)}>
      <div className="mb-2 flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h2 id={id} className="flex items-baseline gap-2 text-heading text-foreground">
            {title}{count !== undefined && <span className="text-support font-normal text-faint tabular-nums">{count}</span>}
          </h2>
          {note && <p className="mt-0.5 text-support text-muted-foreground">{note}</p>}
        </div>
        {actions && <div className="flex items-center gap-1">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** Rows share one quiet frame. A row's own hover is what says it can be pressed. */
export function Rows({ className, children, label, ...props }: { className?: string; children: ReactNode; label?: string; "data-testid"?: string }) {
  return <ul {...props} aria-label={label} className={cn("tx-rows -mx-2 flex min-w-0 flex-col", className)}>{children}</ul>;
}

/**
 * One thing in a list. The whole row opens it: the title is the real button and its target covers the row, so other
 * controls can still sit on top. `actions` wait for the pointer or the keyboard unless `keepActions`.
 */
export function Row({ lead, title, note, meta, state, actions, keepActions = false, onOpen, selected = false, muted = false, expanded, openLabel, className, children, ...props }: {
  lead?: ReactNode;
  title: ReactNode;
  /** The second line: at most one sentence. */
  note?: ReactNode;
  /** At the end of the row: a time, a size. */
  meta?: ReactNode;
  state?: ReactNode;
  actions?: ReactNode;
  keepActions?: boolean;
  onOpen?: () => void;
  selected?: boolean;
  muted?: boolean;
  /** For a row that opens in place instead of going somewhere: whether it is open. */
  expanded?: boolean;
  openLabel?: string;
  className?: string;
  /** Under the row, inside it: a progress line, an error with its retry. */
  children?: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <li {...props} data-selected={selected || undefined} className={cn("tx-row group/row relative min-w-0 rounded-lg px-3 py-2.5", onOpen && "tx-row-opens", muted && "opacity-60", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 @min-[480px]/page:flex-nowrap">
        {lead && <span className="flex shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4">{lead}</span>}
        <div className="min-w-0 flex-1 basis-40">
          {onOpen ? (
            <button type="button" aria-label={openLabel} aria-current={selected || undefined} aria-expanded={expanded} onClick={onOpen} className="tx-row-target block max-w-full truncate text-start text-body font-medium text-foreground outline-none">{title}</button>
          ) : <div className="truncate text-body font-medium text-foreground">{title}</div>}
          {note && <div className="truncate text-support text-muted-foreground">{note}</div>}
        </div>
        {state && <div className="shrink-0">{state}</div>}
        {meta && <div className="min-w-14 shrink-0 text-end text-support text-faint tabular-nums">{meta}</div>}
        {actions && <div className={cn("relative z-10 flex shrink-0 items-center gap-1", !keepActions && "tx-row-actions")}>{actions}</div>}
      </div>
      {children && <div className="relative z-10 mt-2 empty:mt-0">{children}</div>}
    </li>
  );
}

/** Find and narrow, on one line. Filters that are on show as chips that can be taken off. */
export function Toolbar({ search, onSearch, placeholder = "Search", searchRef, searchLabel, filters, onClear, children, className }: {
  search?: string;
  onSearch?: (value: string) => void;
  placeholder?: string;
  searchRef?: Ref<HTMLInputElement>;
  searchLabel?: string;
  /** What is narrowing the list now. */
  filters?: { id: string; label: string; onRemove: () => void }[];
  onClear?: () => void;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {onSearch && (
          <label className="flex h-8 min-w-40 flex-1 basis-56 items-center gap-2 tx-search rounded-[10px] px-3 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/50">
            <Search aria-hidden className="size-4 shrink-0 text-faint" />
            <input
              ref={searchRef}
              {...NO_AUTOCORRECT_INPUT_PROPS}
              type="text"
              role="searchbox"
              aria-label={searchLabel ?? placeholder}
              placeholder={placeholder}
              value={search}
              onChange={(event) => onSearch(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape" && search) { event.stopPropagation(); onSearch(""); } }}
              className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-faint"
            />
            {search && <button type="button" aria-label="Clear search" onClick={() => onSearch("")} className="text-faint hover:text-foreground"><X className="size-3.5" /></button>}
          </label>
        )}
        {children}
      </div>
      {!!filters?.length && (
        <div className="tx-unfold flex flex-wrap items-center gap-1.5">
          {filters.map((filter) => (
            <button key={filter.id} type="button" onClick={filter.onRemove} aria-label={`Remove filter: ${filter.label}`} className="tx-control tx-pressable inline-flex h-6.5 items-center gap-1 rounded-[8px] ps-2.5 pe-1.5 text-body text-foreground">
              {filter.label}<X aria-hidden className="size-3 text-faint" />
            </button>
          ))}
          {onClear && filters.length > 1 && <Button variant="ghost" size="xs" onClick={onClear}>Clear all</Button>}
        </div>
      )}
    </div>
  );
}

/** A page or a part with nothing in it yet: what it is for, and the first step. Not an apology. */
export function Blank({ icon: Glyph, title, children, action, secondary, className, ...props }: {
  icon?: Icon;
  title: string;
  /** One or two sentences: what will be here, and why someone would want it. */
  children?: ReactNode;
  action?: ReactNode;
  secondary?: ReactNode;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <div {...props} role="status" className={cn("flex flex-col items-center px-6 py-14 text-center", className)}>
      {Glyph && <Glyph aria-hidden className="mb-4 size-6 text-faint" />}
      <p className="text-base font-medium text-foreground">{title}</p>
      {children && <div className="mt-1 max-w-[46ch] text-body text-muted-foreground">{children}</div>}
      {(action || secondary) && <div className="mt-5 flex flex-wrap justify-center gap-2">{action}{secondary}</div>}
    </div>
  );
}

/** Something this page must say: one line, its tone, and at most one thing to do about it. */
export function Notice({ tone = "neutral", title, children, action, onDismiss, className }: {
  tone?: "neutral" | "attention" | "failed";
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  return (
    <div role={tone === "failed" ? "alert" : "status"} data-tone={tone} className={cn("tx-notice flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3", className)}>
      {tone !== "neutral" && <CircleAlert aria-hidden className={cn("size-4 shrink-0", tone === "failed" ? "text-destructive" : "text-warning")} />}
      <div className="min-w-0 flex-1 basis-48 text-support text-muted-foreground">
        {title && <p className="text-body font-medium text-foreground">{title}</p>}
        {children}
      </div>
      {action}
      {onDismiss && <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}><X /></Button>}
    </div>
  );
}

export interface Fact { label: string; value: ReactNode }
/** Labels and values in two columns. For the few facts someone came to check; the rest belongs in a fold. */
export function Facts({ facts, className }: { facts: (Fact | false | null | undefined)[]; className?: string }) {
  return (
    <dl className={cn("grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-6 gap-y-2 text-body", className)}>
      {facts.map((fact) => fact && (
        <div key={fact.label} className="contents">
          <dt className="text-muted-foreground">{fact.label}</dt>
          <dd className="min-w-0 break-words text-foreground">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export type StepState = "done" | "now" | "later" | "failed";
export interface Step { id: string; title: string; note?: ReactNode; state: StepState; content?: ReactNode; optional?: boolean }
/** Work with an order. Only the step at hand is open; a done one keeps its tick and gives way. */
export function Steps({ steps, onPick, className }: { steps: Step[]; onPick?: (id: string) => void; className?: string }) {
  return (
    <ol className={cn("flex min-w-0 flex-col", className)}>
      {steps.map((step, index) => {
        const open = step.state === "now" || step.state === "failed";
        const heading = <>
          <span className={cn("text-body", open ? "font-medium text-foreground" : "text-muted-foreground")}>{step.title}</span>
          {step.optional && <span className="text-support text-faint">Optional</span>}
        </>;
        return (
          <li key={step.id} aria-current={open ? "step" : undefined} className="tx-step relative flex min-w-0 gap-3 pb-5 last:pb-0" data-state={step.state}>
            <span aria-hidden className="tx-step-mark flex size-5 shrink-0 items-center justify-center rounded-full text-body font-medium tabular-nums">
              {step.state === "done" ? <Check className="tx-tick size-3" /> : step.state === "failed" ? "!" : index + 1}
            </span>
            <div className="min-w-0 flex-1">
              {onPick && !open
                ? <button type="button" onClick={() => onPick(step.id)} className="flex max-w-full items-baseline gap-2 rounded text-start outline-none hover:[&>span]:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">{heading}</button>
                : <div className="flex items-baseline gap-2">{heading}</div>}
              {step.note && <p className="mt-0.5 text-support text-muted-foreground">{step.note}</p>}
              {step.content && <FoldBody open={open} className="-mx-1 px-1 pt-3 pb-1">{step.content}</FoldBody>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
