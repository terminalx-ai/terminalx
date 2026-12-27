import { useState, type ReactNode } from "react";
import { ChevronRight, ListFilter, SlidersHorizontal, UserRound } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/menu";
import { initials } from "@/lib/cloudPeople";
import { cn } from "@/lib/cn";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { thisComputer } from "@/lib/platform";
import { TABLE_COLUMNS, REQUIRED_COLUMN, type DashboardPreferences, type DashboardSort, type Inclusion, type TableColumn, type TableColumnId } from "@terminalx/portable/dashboard";
import type { OwnerFilter, TeamView } from "./TeamOverview";

/** Someone who owns a session on the overview, with how recently they worked. */
export interface OverviewPerson {
  id: string;
  name: string;
  you: boolean;
  /** Their latest session activity. */
  activeAt: string | null;
  /** One of their agents is working now. */
  working: boolean;
}

/** Active means an agent of theirs is working, or they touched a session in the last five minutes. */
const ACTIVE_MS = 5 * 60_000;
export function isActive(person: OverviewPerson, now = Date.now()): boolean {
  if (person.working) return true;
  const at = person.activeAt ? Date.parse(person.activeAt) : NaN;
  return Number.isFinite(at) && now - at < ACTIVE_MS;
}

/** Initials in a round face; the dot says they are active now. */
export function PersonFace({ name, size = 22, active = false, className }: { name: string; size?: number; active?: boolean; className?: string }) {
  return (
    <span aria-hidden className={cn("relative inline-grid shrink-0 place-items-center rounded-[9px] bg-veil-strong font-semibold leading-none text-foreground", className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}>
      {name === "You" ? <UserRound className="size-[60%]" /> : initials(name)}
      {active && <span className="absolute -bottom-px -right-px size-[7px] rounded-[9px] border-2 border-background bg-add" />}
    </span>
  );
}

/** Others with an agent working or a session touched in the last few minutes. */
export function ActiveNow({ people }: { people: OverviewPerson[] }) {
  const active = people.filter((person) => !person.you && isActive(person));
  if (!active.length) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 whitespace-nowrap text-xs" aria-label={`Active now: ${active.map((person) => person.name).join(", ")}`} role="group">
      <span className="text-faint">Active now</span>
      <span className="flex items-center -space-x-1">
        {active.slice(0, 4).map((person) => <span key={person.id} title={person.name}><PersonFace name={person.name} size={24} active className="ring-2 ring-background" /></span>)}
      </span>
    </div>
  );
}

/** The one Filter button. Each thing to narrow by is a line that says how it stands and opens its choices. */
export function FilterMenu({ count, onClear, children }: { count: number; onClear: () => void; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" aria-label={count ? `Filter, ${count} on` : "Filter"}><ListFilter />Filter{count > 0 && <span className="tabular-nums text-muted-foreground">{count}</span>}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {children}
        {count > 0 && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={onClear}>Clear filters</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Two menus side by side need this much window. */
const SIDE_BY_SIDE = 544;

/** One line of the Filter menu with its choices: beside the menu, or under the line where the window (or 200% zoom) has no room beside it. */
export function FilterGroup({ label, value, wide, children }: { label: string; value: string; wide?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const line = <>
    <span>{label}</span>
    <span className="ms-auto min-w-0 truncate ps-4 text-faint">{value}</span>
  </>;
  if (window.innerWidth < SIDE_BY_SIDE) return <>
    <DropdownMenuItem aria-expanded={open} onSelect={(event) => { event.preventDefault(); setOpen(!open); }}>
      {line}
      <ChevronRight className={cn("size-3.5! text-faint!", open && "rotate-90")} />
    </DropdownMenuItem>
    {open && <div role="group" aria-label={label} className="ps-3">{children}</div>}
  </>;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{line}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={wide ? "w-64" : "min-w-44"}>{children}</DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** A choice of a filter that takes several: the menu stays open. */
export function FilterCheck({ checked, onChange, children, ...props }: { checked: boolean; onChange: () => void; children: ReactNode; "aria-description"?: string }) {
  return <DropdownMenuCheckboxItem {...props} indicator="box" checked={checked} onSelect={(event) => event.preventDefault()} onCheckedChange={onChange}>{children}</DropdownMenuCheckboxItem>;
}

const INCLUSION: Record<"automations" | "archived", { label: string; hide: string; show: string; only: string; note?: string }> = {
  automations: { label: "Automations", hide: "Hidden", show: "Shown", only: "Only these", note: "Hidden or not, one that needs you is shown, and so is an Autopilot run that is still going." },
  archived: { label: "Archived", hide: "Hidden", show: "Shown", only: "Only these" },
};
/** The chip of a kind of session that is not simply hidden, as it always is. */
export function inclusionText(kind: keyof typeof INCLUSION, value: Inclusion): string | null {
  const noun = kind === "automations" ? "automations" : "archived";
  return value === "hide" ? null : value === "show" ? `With ${noun}` : `Only ${noun}`;
}

/** A kind of session that is left out, shown with the rest, or shown alone. */
export function InclusionFilter({ kind, value, onChange }: { kind: keyof typeof INCLUSION; value: Inclusion; onChange: (value: Inclusion) => void }) {
  const text = INCLUSION[kind];
  return (
    <FilterGroup label={text.label} value={text[value]}>
      <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as Inclusion)}>
        {(["hide", "show", "only"] as const).map((each) => <DropdownMenuRadioItem key={each} value={each}>{text[each]}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      {text.note && <p className="max-w-56 px-2.5 pb-1.5 pt-1 text-xs text-faint">{text.note}</p>}
    </FilterGroup>
  );
}

export function TeamViewItems({ view, views, onChoose }: { view: TeamView; views: { id: TeamView; label: string; count: number | null }[]; onChoose: (view: TeamView) => void }) {
  return (
    <DropdownMenuRadioGroup value={view} onValueChange={(next) => onChoose(next as TeamView)}>
      {views.map(({ id, label, count }) => (
        <DropdownMenuRadioItem key={id} value={id}>{label}{count !== null && <span className="ms-auto ps-4 tabular-nums text-faint">{count}</span>}</DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

/** From this many people on, the list has a search. */
const SEARCH_FROM = 7;
export function OwnerItems({ filter: { people, selected, choose, saved }, title }: { filter: OwnerFilter; title: string }) {
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase();
  const shown = people.filter((person) => person.name.toLowerCase().includes(words));
  return <>
    <DropdownMenuLabel>{title}</DropdownMenuLabel>
    {people.length >= SEARCH_FROM && (
      <div className="tx-field mx-1 mb-1 flex h-7 items-center rounded-[8px] px-2">
        <input {...NO_AUTOCORRECT_INPUT_PROPS} aria-label="Filter people" placeholder="Find a person" value={query} onChange={(event) => setQuery(event.target.value)}
          // The menu's own type-ahead would take the letters; Escape still closes it.
          onKeyDown={(event) => { if (event.key !== "Escape") event.stopPropagation(); }}
          className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-faint" />
      </div>
    )}
    <DropdownMenuCheckboxItem indicator="box" checked={!selected.length} onSelect={(event) => event.preventDefault()} onCheckedChange={() => choose([])}>Anyone</DropdownMenuCheckboxItem>
    {shown.map(({ id, name, active }) => (
      <FilterCheck key={id} checked={selected.includes(id)} aria-description={active ? "Active now" : undefined} onChange={() => choose(selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id])}>
        <PersonFace name={name} size={20} active={active} /><span className="min-w-0 flex-1 truncate">{name}</span>
      </FilterCheck>
    ))}
    {!shown.length && words && <p className="px-2.5 py-1 text-xs text-faint">No one matches.</p>}
    {saved && <p className="px-2.5 pb-1.5 pt-1 text-xs whitespace-normal text-faint">Kept on {thisComputer}. Sessions on it count as yours.</p>}
  </>;
}

const menuName = (id: TableColumnId) => TABLE_COLUMNS.find((column) => column.id === id)!.menu;

/** What only the table has: its order, its columns and how close its rows are. `columns`: the ones it offers (Where only once a machine is paired). */
export function TableOptions({ preferences, sort, columns, onChange }: { preferences: DashboardPreferences; sort: DashboardSort; columns: readonly TableColumn[]; onChange: (preferences: DashboardPreferences) => void }) {
  const { hiddenColumns: hidden } = preferences;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="secondary"><SlidersHorizontal />Columns</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <FilterGroup label="Sort by" value={menuName(sort.column)}>
          <DropdownMenuRadioGroup value={sort.column} onValueChange={(column) => onChange({ ...preferences, sort: { ...sort, column: column as TableColumnId } })}>
            {columns.map(({ id, menu }) => <DropdownMenuRadioItem key={id} value={id}>{menu}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={sort.direction} onValueChange={(direction) => onChange({ ...preferences, sort: { ...sort, direction: direction as DashboardSort["direction"] } })}>
            <DropdownMenuRadioItem value="desc">Descending</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="asc">Ascending</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </FilterGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Show</DropdownMenuLabel>
        {columns.filter(({ id }) => id !== REQUIRED_COLUMN).map(({ id, menu }) => (
          <FilterCheck key={id} checked={!hidden.includes(id)} onChange={() => onChange({ ...preferences, hiddenColumns: hidden.includes(id) ? hidden.filter((each) => each !== id) : [...hidden, id] })}>{menu}</FilterCheck>
        ))}
        <DropdownMenuSeparator />
        <FilterCheck checked={preferences.compact} onChange={() => onChange({ ...preferences, compact: !preferences.compact })}>Compact rows</FilterCheck>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
