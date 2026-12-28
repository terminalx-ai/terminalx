import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover } from "radix-ui";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ListFilter, Search, UserRound, Users, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { PeoplePicker, PeoplePickerAction } from "@/components/issues/People";
import { errorMessage, type IssueTeam } from "@/lib/api";
import { issueOps, type IssueUser } from "@/lib/issueOps";
import { DEFAULT_ISSUE_FILTER, SORT_CHOICES, STATE_CHOICES, type IssueListFilter, type IssueListProvider } from "@/lib/issueListFilter";
import { cn } from "@/lib/cn";

/** Which issues the list shows by who works on them (#441): what this computer, the reader's other machines and the team say, not the tracker. */
export type WorkFilter = "all" | "free" | "mine";
const WORK_CHOICES: { value: WorkFilter; label: string }[] = [
  { value: "all", label: "Anyone or nobody" },
  { value: "free", label: "Nobody yet" },
  { value: "mine", label: "Me" },
];

export interface IssueFilterProps {
  projectPath: string | null;
  provider: IssueListProvider;
  filter: IssueListFilter;
  onChange: (filter: IssueListFilter) => void;
  /** Linear's teams, or Jira's projects; empty for GitHub. */
  teams: IssueTeam[];
  viewer?: IssueUser | null;
  work: WorkFilter;
  onWork: (work: WorkFilter) => void;
}

const assigneeText = ({ assignee }: IssueListFilter) => (!assignee ? "Anyone" : assignee.kind === "me" ? "Me" : assignee.kind === "unassigned" ? "Nobody" : assignee.name ?? assignee.id);

/** What narrows the list now, each with a way to take it off. The state a list starts in, open, is not a filter. */
export function issueFilterChips({ provider, filter, onChange, teams, work, onWork }: Omit<IssueFilterProps, "projectPath" | "viewer">): { id: string; label: string; onRemove: () => void }[] {
  const set = (patch: Partial<IssueListFilter>) => onChange({ ...filter, ...patch });
  const state = STATE_CHOICES[provider].find((choice) => choice.value === filter.state);
  const team = provider === "linear" ? teams.find((each) => each.id === filter.teamId) : undefined;
  return [
    ...(filter.state !== DEFAULT_ISSUE_FILTER.state && state ? [{ id: "state", label: state.value === "all" ? "Open and closed" : state.label, onRemove: () => set({ state: DEFAULT_ISSUE_FILTER.state }) }] : []),
    ...(filter.assignee ? [{ id: "assignee", label: filter.assignee.kind === "unassigned" ? "Assigned to nobody" : `Assigned to ${filter.assignee.kind === "me" ? "me" : assigneeText(filter)}`, onRemove: () => set({ assignee: null }) }] : []),
    ...filter.labels.map((name) => ({ id: `label:${name}`, label: name, onRemove: () => set({ labels: filter.labels.filter((each) => each !== name) }) })),
    ...(team ? [{ id: "team", label: team.name, onRemove: () => set({ teamId: null }) }] : []),
    ...(work !== "all" ? [{ id: "work", label: work === "free" ? "Nobody working on it" : "I am working on it", onRemove: () => onWork("all") }] : []),
  ];
}

type FilterPage = "state" | "assignee" | "labels" | "team" | "work" | "sort";
const PAGE_NAME: Record<FilterPage, string> = { state: "Filter by state", assignee: "Filter by assignee", labels: "Filter by labels", team: "Filter by team", work: "Filter by who is working", sort: "Sort issues" };

/**
 * The Issues list's one Filter button. It opens on what can be narrowed and how each stands; pressing one turns the
 * panel to its choices, and choosing turns it back. A change goes to `onChange` whole, and the view keeps it per
 * project and tracker. The people and labels offered are the tracker's own (the repository's, or the team's; every
 * team's together when none is chosen), read when one of those is first opened.
 */
export function IssueListFilters(props: IssueFilterProps) {
  const { projectPath, provider, filter, onChange, teams, viewer, work, onWork } = props;
  const choices = useFilterChoices(projectPath, provider, filter.teamId, teams);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<FilterPage | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const from = useRef<FilterPage | null>(null);
  const set = (patch: Partial<IssueListFilter>) => onChange({ ...filter, ...patch });
  const count = issueFilterChips(props).length;
  const turn = (next: FilterPage | null) => {
    from.current = page;
    if (next === "assignee" || next === "labels") choices.load();
    setPage(next);
  };
  // The keyboard goes with the panel as it turns: to the choice that holds, or back to the line it left.
  useEffect(() => {
    if (!open || page === "assignee" || page === "labels") return;
    const at = page ? '[aria-checked="true"]' : from.current ? `[data-page="${from.current}"]` : "[data-page]";
    panel.current?.querySelector<HTMLElement>(at)?.focus();
  }, [open, page]);
  const state = STATE_CHOICES[provider].find((choice) => choice.value === filter.state) ?? STATE_CHOICES[provider][0];
  const sort = SORT_CHOICES[provider].find((choice) => choice.value === filter.sort) ?? SORT_CHOICES[provider][0];
  const lines: { page: FilterPage; label: string; value: string }[] = [
    { page: "state", label: "State", value: state.label },
    { page: "assignee", label: "Assignee", value: assigneeText(filter) },
    { page: "labels", label: "Labels", value: filter.labels.length ? filter.labels.join(", ") : "Any" },
    ...(provider === "linear" && teams.length > 0 ? [{ page: "team" as const, label: "Team", value: teams.find((team) => team.id === filter.teamId)?.name ?? "All teams" }] : []),
    { page: "work", label: "Working on it", value: WORK_CHOICES.find((choice) => choice.value === work)!.label },
    { page: "sort", label: "Sort", value: sort.label },
  ];
  return (
    <>
      {provider === "jira" && <JiraProjectFilter filter={filter} teams={teams} onChange={(teamId) => set({ teamId })} />}
      <Popover.Root open={open} onOpenChange={(value) => { setOpen(value); from.current = null; if (value) setPage(null); }}>
        <Popover.Trigger asChild>
          <Button variant="secondary" aria-label={count ? `Filter, ${count} on` : "Filter"}><ListFilter />Filter{count > 0 && <span className="tabular-nums text-muted-foreground">{count}</span>}</Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content ref={panel} onCloseAutoFocus={returnFocusAfterKeyboardOnly} onKeyDown={moveBetweenLines} aria-label={page ? PAGE_NAME[page] : "Filter issues"} sideOffset={4} align="end" collisionPadding={12} sticky="always" className={popoverClass}>
            {page && (
              <button type="button" onClick={() => turn(null)} className="m-1.5 mb-0 flex h-7 shrink-0 items-center gap-1 self-start rounded-[8px] pe-2.5 ps-1.5 text-xs text-muted-foreground outline-none hover:bg-(--control-hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">
                <ChevronLeft aria-hidden className="size-3.5" />All filters
              </button>
            )}
            {!page && (
              <div className="flex flex-col p-1.5">
                {lines.map((line) => (
                  <button key={line.page} type="button" data-page={line.page} aria-label={`${line.label}: ${line.value}`} onClick={() => turn(line.page)} className={lineClass}>
                    <span className="shrink-0">{line.label}</span>
                    <span className="ms-auto min-w-0 truncate ps-4 text-faint">{line.value}</span>
                    <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
                  </button>
                ))}
              </div>
            )}
            {page === "state" && <OneOf label="State" value={state.value} choices={STATE_CHOICES[provider]} onChoose={(value) => { set({ state: value }); turn(null); }} />}
            {page === "sort" && <OneOf label="Sort" value={sort.value} choices={SORT_CHOICES[provider]} onChoose={(value) => { set({ sort: value }); turn(null); }} />}
            {page === "work" && <OneOf label="Working on it" value={work} choices={WORK_CHOICES} onChoose={(value) => { onWork(value); turn(null); }} />}
            {page === "team" && <OneOf label="Team" value={filter.teamId ?? ""} choices={[{ value: "", label: "All teams" }, ...teams.map((team) => ({ value: team.id, label: team.name }))]} onChoose={(value) => { set({ teamId: value || null }); turn(null); }} />}
            {page === "assignee" && <AssigneeChoices filter={filter} choices={choices} viewer={viewer} onChange={(assignee) => { set({ assignee }); turn(null); }} />}
            {page === "labels" && <LabelChoices provider={provider} labels={filter.labels} choices={choices} onChange={(labels) => set({ labels })} />}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}

const lineClass = "flex w-full items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-start text-xs outline-none hover:bg-(--control-hover) focus-visible:bg-(--control-hover)";

/** Up and Down go from line to line, as in a menu. A text field keeps them for its own list. */
function moveBetweenLines(event: KeyboardEvent<HTMLDivElement>) {
  if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.defaultPrevented || event.target instanceof HTMLInputElement) return;
  const lines = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
  const at = lines.indexOf(document.activeElement as HTMLElement);
  event.preventDefault();
  lines[(at + (event.key === "ArrowDown" ? 1 : lines.length - 1)) % lines.length]?.focus();
}

function OneOf<T extends string>({ label, value, choices, onChoose }: { label: string; value: T; choices: { value: T; label: ReactNode }[]; onChoose: (value: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex min-h-0 flex-col overflow-y-auto p-1.5 scrollbar-thin">
      {choices.map((choice) => (
        <button key={choice.value} type="button" role="radio" aria-checked={choice.value === value} onClick={() => onChoose(choice.value)} className={lineClass}>
          <span className="min-w-0 flex-1 truncate">{choice.label}</span>
          {choice.value === value && <Check aria-hidden className="size-3.5 shrink-0" />}
        </button>
      ))}
    </div>
  );
}

interface FilterChoices {
  people: IssueUser[];
  labels: { name: string; color: string }[];
  loading: boolean;
  error: string | null;
  /** Reads them, once per repository or team set. */
  load: () => void;
}

/** The people and labels the filter menus offer, read on first use. */
function useFilterChoices(projectPath: string | null, provider: IssueListProvider, teamId: string | null, teams: IssueTeam[]): FilterChoices {
  // Every team's, when none is chosen: Linear's options are per team; Jira's are per project key.
  const scopes = useMemo(
    () => (provider === "github" ? [null] : teamId ? [teamId] : provider === "jira" ? [] : teams.slice(0, 10).map((team) => team.id)),
    [provider, teamId, teams],
  );
  const key = projectPath ? `${projectPath}\n${provider}\n${scopes.join(",")}` : null;
  const [state, setState] = useState<{ key: string | null; people: IssueUser[]; labels: FilterChoices["labels"]; loading: boolean; error: string | null }>({ key: null, people: [], labels: [], loading: false, error: null });
  const asked = useRef<string | null>(null);
  const current = useRef(key);
  current.current = key;

  const load = () => {
    if (!key || !projectPath || asked.current === key || ((provider === "linear" || provider === "jira") && scopes.length === 0)) return;
    asked.current = key;
    setState({ key, people: [], labels: [], loading: true, error: null });
    Promise.all(scopes.map((teamId) => issueOps.options(projectPath, provider, { teamId })))
      .then((all) => {
        if (current.current !== key) return;
        const people = new Map<string, IssueUser>();
        const labels = new Map<string, FilterChoices["labels"][number]>();
        for (const options of all) {
          options.members.forEach((person) => people.has(person.id) || people.set(person.id, person));
          options.labels.filter((label) => !label.isGroup).forEach((label) => labels.has(label.name) || labels.set(label.name, { name: label.name, color: label.color }));
        }
        setState({ key, people: [...people.values()], labels: [...labels.values()], loading: false, error: null });
      })
      .catch((e) => {
        if (current.current !== key) return;
        asked.current = null;
        setState({ key, people: [], labels: [], loading: false, error: errorMessage(e) });
      });
  };

  const mine = state.key === key;
  return { people: mine ? state.people : [], labels: mine ? state.labels : [], loading: mine && state.loading, error: mine ? state.error : null, load };
}

function ChoicesStatus({ choices, what }: { choices: FilterChoices; what: string }) {
  if (choices.error) return <div role="alert" className="px-3 py-2 text-xs text-destructive">{choices.error}</div>;
  if (choices.loading) return <div className="tx-late flex items-center gap-1.5 px-3 py-2 text-xs text-faint"><ProcessingMark tone="current" decorative className="size-3.5" /> Loading {what}…</div>;
  return null;
}

const isJiraProjectKey = (key: string) => /^[A-Z][A-Z0-9_]+$/.test(key);

function JiraProjectFilter({ filter, teams, onChange }: { filter: IssueListFilter; teams: IssueTeam[]; onChange: (teamId: string) => void }) {
  const [key, setKey] = useState(filter.teamId ?? "");
  useEffect(() => setKey(filter.teamId ?? ""), [filter.teamId]);
  const typed = key.trim().toUpperCase();
  const valid = isJiraProjectKey(typed);
  const commit = () => {
    if (valid && typed !== filter.teamId) onChange(typed);
  };
  if (teams.length > 0) {
    const active = teams.find((t) => t.id === filter.teamId || t.key === filter.teamId);
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" aria-label={active ? `Project: ${active.name}` : "Choose Jira project"}>
            {active ? (
              <>
                <span className="font-mono text-xs text-faint">{active.key}</span>
                <span>{active.name}</span>
              </>
            ) : (
              filter.teamId || "Choose project"
            )}
            <ChevronDown className="text-faint" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {teams.map((t) => (
            <DropdownMenuItem key={t.id} onSelect={() => onChange(t.key || t.id)}>
              <span className="font-mono text-xs text-faint">{t.key}</span>
              <span>{t.name}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }
  return (
    <label className="tx-field flex h-8 items-center gap-1.5 rounded-[10px] px-3 text-xs text-muted-foreground">
      Project
      <input
        aria-label="Jira project key"
        aria-invalid={!!typed && !valid}
        value={key}
        onChange={(e) => setKey(e.target.value.toUpperCase())}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        placeholder="ENG"
        spellCheck={false}
        className={cn("w-20 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-faint", !!typed && !valid && "text-destructive")}
      />
    </label>
  );
}

const popoverClass = "z-(--z-menu) flex max-h-[min(var(--radix-popover-content-available-height),26rem,calc(100dvh-24px))] w-72 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-[14px] bg-popover text-popover-foreground shadow-elevated hairline outline-none animate-menu-in";

function AssigneeChoices({ filter, onChange, choices, viewer }: { filter: IssueListFilter; onChange: (assignee: IssueListFilter["assignee"]) => void; choices: FilterChoices; viewer?: IssueUser | null }) {
  const { assignee } = filter;
  const personId = assignee?.kind === "person" ? assignee.id : null;
  const personName = assignee?.kind === "person" ? assignee.name : undefined;
  // Kept the same between renders: the picker takes its order afresh when these change.
  const chosen = useMemo(() => (personId ? [choices.people.find((person) => person.id === personId) ?? { id: personId, name: personName ?? personId }] : []), [choices.people, personId, personName]);
  // The reader is "Me", so is not offered again among the people.
  const people = useMemo(() => (viewer ? choices.people.filter((person) => person.id !== viewer.id) : choices.people), [choices.people, viewer]);
  if (choices.error || (choices.loading && !choices.people.length)) return (
    <>
      <div className="flex flex-col border-b border-hairline p-1">
        <AssigneeActions assignee={assignee} choose={onChange} />
      </div>
      <ChoicesStatus choices={choices} what="people" />
    </>
  );
  return <PeoplePicker label="People" people={people} chosen={chosen} onPick={(person) => onChange({ kind: "person", id: person.id, name: person.name })} placeholder="Search people" actions={<AssigneeActions assignee={assignee} choose={onChange} />} />;
}

function AssigneeActions({ assignee, choose }: { assignee: IssueListFilter["assignee"]; choose: (value: IssueListFilter["assignee"]) => void }) {
  const mark = (on: boolean) => <Check className={cn("ml-auto", !on && "invisible")} />;
  return (
    <>
      <PeoplePickerAction icon={<Users />} onClick={() => choose(null)}>
        <span className="flex items-center gap-2">Anyone {mark(!assignee)}</span>
      </PeoplePickerAction>
      <PeoplePickerAction icon={<UserRound />} onClick={() => choose({ kind: "me" })}>
        <span className="flex items-center gap-2">Me {mark(assignee?.kind === "me")}</span>
      </PeoplePickerAction>
      <PeoplePickerAction icon={<X />} onClick={() => choose({ kind: "unassigned" })}>
        <span className="flex items-center gap-2">Nobody {mark(assignee?.kind === "unassigned")}</span>
      </PeoplePickerAction>
    </>
  );
}

function LabelChoices({
  provider,
  labels,
  onChange,
  choices,
}: {
  provider: IssueListProvider;
  labels: string[];
  onChange: (labels: string[]) => void;
  choices: FilterChoices;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  // A chosen label the tracker no longer offers can still be taken off.
  const all = useMemo(() => [...choices.labels, ...labels.filter((name) => !choices.labels.some((label) => label.name === name)).map((name) => ({ name, color: "" }))], [choices.labels, labels]);
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase();
    return all.filter((label) => !words || label.name.toLowerCase().includes(words));
  }, [all, query]);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const toggle = (name: string) => onChange(labels.includes(name) ? labels.filter((each) => each !== name) : [...labels, name]);

  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-hairline px-2">
        <Search className="size-3.5 shrink-0 text-faint" />
        <input
          autoFocus
          aria-label="Search labels"
          placeholder="Search labels"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (shown.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing && shown[active]) {
              e.preventDefault();
              toggle(shown[active].name);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-faint"
        />
      </div>
      <ChoicesStatus choices={choices} what="labels" />
      <div ref={listRef} role="listbox" aria-label="Labels" aria-multiselectable className="min-h-0 flex-1 max-h-64 overflow-y-auto overscroll-contain p-1 scrollbar-thin">
        {!choices.loading && shown.length === 0 && <div className="px-2 py-1.5 text-xs text-faint">{all.length ? "No labels match." : "There are no labels here."}</div>}
        {shown.map((each, index) => {
          const on = labels.includes(each.name);
          return (
            <div
              key={each.name}
              role="option"
              data-index={index}
              aria-selected={on}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => toggle(each.name)}
              className={cn("flex cursor-default items-center gap-2 rounded-md px-2 py-1 text-xs", index === active && "bg-veil-strong")}
            >
              <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: each.color ? `#${each.color}` : "var(--ink-faint)" }} />
              <span className="min-w-0 flex-1 truncate">{each.name}</span>
              {on && <Check className="size-3.5 shrink-0 text-muted-foreground" />}
            </div>
          );
        })}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-hairline px-3 py-1.5 text-xs text-faint">
        <span className="min-w-0 flex-1">{provider === "github" ? "Issues with all of these" : "Issues with any of these"}</span>
        {labels.length > 0 && (
          <button type="button" onClick={() => onChange([])} className="shrink-0 hover:text-foreground">
            Clear
          </button>
        )}
      </div>
    </>
  );
}
