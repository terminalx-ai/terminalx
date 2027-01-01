import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EllipsisVertical, Filter, Play } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { Row, Rows, Section, StateWord, Toolbar, type Tone } from "@/components/ui/page";
import { openOverlays } from "@/lib/hotkeys";
import { ThisComputer } from "@/lib/platform";

export type TriggerFilter = "all" | "schedule" | "issues" | "linear" | "pullRequests" | "webhook";
type StateFilter = "all" | "on" | "off";
type WhereFilter = "all" | "local" | "cloud";

/** From how many automations on the list can be searched and narrowed. */
const WORTH_SEARCHING = 8;

/** One automation as the list shows it, wherever it runs. What it cannot do now is not there. */
export interface AutomationRowModel {
  key: string;
  name: string;
  /** The agent, or the cloud. */
  lead: ReactNode;
  /** When it starts and where, on one line. */
  note: string;
  /** How the last run stands. */
  state?: { label: string; tone: Tone; live?: boolean } | null;
  /** The next start, or the last look. */
  meta?: ReactNode;
  /** Why it does not start by itself now: paused, or done for good. */
  off: "Paused" | "Finished" | null;
  /** A person should look: the last run did not work, or something waits. */
  attention: boolean;
  /** Under the row: what is wrong, or what it cost. */
  detail?: ReactNode;
  kind: Exclude<TriggerFilter, "all">;
  where: Exclude<WhereFilter, "all">;
  /** Smaller comes first; equal ones go by name. */
  order: number;
  onOpen: () => void;
  /** What mends it, beside a row that needs a look. */
  mend?: { label: string; onPress: () => void };
  busy?: boolean;
  onRunNow?: () => void;
  onEdit?: () => void;
  onDuplicate?: () => void;
  onToggle?: () => void;
  onCopyLink?: () => void;
  onDelete?: () => void;
}

const STATES: { value: StateFilter; label: string }[] = [{ value: "all", label: "On and off" }, { value: "on", label: "Only on" }, { value: "off", label: "Only off" }];
const KINDS: { value: TriggerFilter; label: string }[] = [
  { value: "all", label: "Anything" },
  { value: "schedule", label: "A schedule" },
  { value: "issues", label: "GitHub or Jira issues" },
  { value: "linear", label: "Linear issues" },
  { value: "pullRequests", label: "Pull requests" },
  { value: "webhook", label: "A webhook" },
];
const labelIn = (options: { value: string; label: string }[], value: string) => options.find((option) => option.value === value)!.label;

/**
 * What runs by itself, with what did not work first. An automation stands in one place only: the ones to look at, the
 * ones that are on, the ones that are off.
 */
export function AutomationList({ rows, actions, children }: {
  rows: AutomationRowModel[];
  /** At the end of the first heading. */
  actions?: ReactNode;
  /** Between the toolbar and the list. */
  children?: ReactNode;
}) {
  const [search, setSearch] = useState("");
  const [state, setState] = useState<StateFilter>("all");
  const [kind, setKind] = useState<TriggerFilter>("all");
  const [where, setWhere] = useState<WhereFilter>("all");
  const searchRef = useRef<HTMLInputElement>(null);
  const places = useMemo(() => new Set(rows.map((row) => row.where)), [rows]);
  const wheres = [{ value: "all", label: "Anywhere" }, { value: "local", label: `${ThisComputer} and paired machines` }, { value: "cloud", label: "The cloud" }];

  const narrowed = !!search.trim() || state !== "all" || kind !== "all" || where !== "all";
  const clear = () => {
    setSearch("");
    setState("all");
    setKind("all");
    setWhere("all");
  };
  const query = search.trim().toLowerCase();
  const found = useMemo(() => rows
    .filter((row) => (state === "all" || (state === "on") === !row.off) && (kind === "all" || row.kind === kind) && (where === "all" || row.where === where) && (!query || `${row.name} ${row.note}`.toLowerCase().includes(query)))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)), [rows, state, kind, where, query]);
  const searchable = rows.length >= WORTH_SEARCHING || narrowed;

  useEffect(() => {
    if (!searchable) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const typing = target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
      if (event.key !== "/" || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || typing || openOverlays().length > 0) return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchable]);

  const sections = [
    { title: "Needs a look", rows: found.filter((row) => row.attention) },
    { title: "On", rows: found.filter((row) => !row.attention && !row.off) },
    { title: "Off", rows: found.filter((row) => !row.attention && row.off) },
  ].filter((section) => section.rows.length > 0);

  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="automation-list">
      {searchable && (
        <Toolbar
          search={search}
          onSearch={setSearch}
          searchRef={searchRef}
          searchLabel="Search automations"
          placeholder="Search by name, project or trigger"
          onClear={clear}
          filters={[
            ...(state !== "all" ? [{ id: "state", label: labelIn(STATES, state), onRemove: () => setState("all") }] : []),
            ...(kind !== "all" ? [{ id: "kind", label: `Started by: ${labelIn(KINDS, kind).toLowerCase()}`, onRemove: () => setKind("all") }] : []),
            ...(where !== "all" ? [{ id: "where", label: labelIn(wheres, where), onRemove: () => setWhere("all") }] : []),
          ]}
        >
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button variant="secondary"><Filter aria-hidden /> Filter</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuLabel>State</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={state} onValueChange={(next) => setState(next as StateFilter)}>
                {STATES.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Started by</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={kind} onValueChange={(next) => setKind(next as TriggerFilter)}>
                {KINDS.filter((option) => option.value !== "webhook" || rows.some((row) => row.kind === "webhook")).map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
              {places.size > 1 && <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Runs on</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={where} onValueChange={(next) => setWhere(next as WhereFilter)}>
                  {wheres.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </>}
            </DropdownMenuContent>
          </DropdownMenu>
        </Toolbar>
      )}
      {children}
      {sections.length === 0 && narrowed && (
        <div role="status" className="flex flex-col items-center gap-3 py-10 text-center">
          <p className="text-body text-muted-foreground">No automation is like that.</p>
          <Button variant="secondary" size="sm" onClick={clear}>Clear filters</Button>
        </div>
      )}
      {sections.map((section, index) => (
        <Section key={section.title} title={section.title} count={section.rows.length} actions={index === 0 ? actions : undefined}>
          <Rows label={section.title}>{section.rows.map((row) => <AutomationRow key={row.key} row={row} />)}</Rows>
        </Section>
      ))}
    </div>
  );
}

function AutomationRow({ row }: { row: AutomationRowModel }) {
  const acts = row.onRunNow || row.onEdit || row.onDuplicate || row.onToggle || row.onCopyLink || row.onDelete;
  // The press one is likely to want here; every one of them is in the menu.
  const first = row.off
    ? (row.onToggle && row.off === "Paused" ? { label: "Resume", onPress: row.onToggle, icon: <Play aria-hidden /> } : undefined)
    : row.mend ? { ...row.mend, icon: undefined } : row.onRunNow && { label: "Run now", onPress: row.onRunNow, icon: <Play aria-hidden /> };
  return (
    <Row
      data-testid="automation-row"
      data-automation-card={row.key}
      className="@max-[480px]/page:pe-1"
      lead={row.lead}
      title={<span title={row.name}>{row.name}</span>}
      openLabel={row.name}
      note={<span title={row.note}>{row.note}</span>}
      onOpen={row.onOpen}
      muted={!!row.off && !row.attention}
      state={row.state && <StateWord tone={row.state.tone} live={row.state.live}>{row.state.label}</StateWord>}
      meta={row.meta && <span className="inline-block min-w-20">{row.meta}</span>}
      keepActions={row.attention && !!row.mend}
      actions={acts && <>
        {first && <Button variant={row.attention && row.mend ? "secondary" : "ghost"} size={first.icon ? "icon-xs" : "xs"} busy={row.busy ?? false} title={first.icon && first.label} aria-label={`${first.label}: ${row.name}`} onClick={first.onPress}>{first.icon ?? first.label}</Button>}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={`Actions for ${row.name}`}><EllipsisVertical /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {row.onRunNow && <DropdownMenuItem disabled={row.busy} onSelect={row.onRunNow}>Run now</DropdownMenuItem>}
            {row.onToggle && <DropdownMenuItem onSelect={row.onToggle}>{row.off ? "Resume" : "Pause"}</DropdownMenuItem>}
            {row.onEdit && <DropdownMenuItem onSelect={row.onEdit}>Edit</DropdownMenuItem>}
            {row.onDuplicate && <DropdownMenuItem onSelect={row.onDuplicate}>Duplicate</DropdownMenuItem>}
            {row.onCopyLink && <DropdownMenuItem onSelect={row.onCopyLink}>Copy link</DropdownMenuItem>}
            {row.onDelete && <><DropdownMenuSeparator /><DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={row.onDelete}>Delete</DropdownMenuItem></>}
          </DropdownMenuContent>
        </DropdownMenu>
      </>}
    >
      {row.detail}
    </Row>
  );
}
