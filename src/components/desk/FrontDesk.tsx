import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronRight, RotateCw } from "@/icons";
import { deskReady } from "@terminalx/portable/desk";
import type { OverviewSession } from "@/components/dashboard/sessionFacts";
import { Button } from "@/components/ui/button";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { refreshAccount, useAccount } from "@/lib/account";
import { botNameOf } from "@/lib/botChats";
import { refreshNeedsYou } from "@/lib/botItems";
import { useBotStore } from "@/lib/bots";
import { refreshCloudCatalog } from "@/lib/cloudCatalog";
import { isCloudDashboardSession } from "@/lib/cloudDashboard";
import { cn } from "@/lib/cn";
import { openPrOf, type ReadyThing } from "@/lib/desk";
import { retryDesk, useDesk } from "@/lib/deskState";
import { readPipelinesAgain } from "@/lib/issuePipeline";
import { reconnectMachine, refreshPairedMachines, useMachineConnections } from "@/lib/machineConnections";
import { lazyView } from "@/lib/lazyView";
import { isMachineDashboardSession } from "@/lib/machineDashboard";
import { readRunsAgain } from "@/lib/orchestration";
import { ThisComputer } from "@/lib/platform";
import { sessionProjectName } from "@/lib/quickChats";
import { openAgents, useSessionStore } from "@/lib/sessions";
import { useSessionSummaries } from "@/lib/summaries";
import type { SessionEntry } from "@/types/session";
import type { DeskContext } from "./DeskRow";
import { useDeskRows } from "./useDeskRows";

/** The pull request that finished work is about, as far as this window knows. */
const prOf = ({ session, view }: ReadyThing): number | null => (session && openPrOf(session)) ?? view?.ticket.pr?.number ?? null;

/** The message box under this page: `NewSessionView` draws both. */
export interface DeskBox {
  field: RefObject<HTMLTextAreaElement | null>;
  /** Told whether something waits or is ready, so that the box can leave it the room. */
  onBusy: (busy: boolean) => void;
}

/**
 * The rows, and with them reading and answering requests, git and the merge, are no part of what the window starts
 * with: Home is drawn first. They are asked for as soon as it is, and are here before the queue is known.
 */
const DeskRow = lazyView(() => import("./DeskRow").then((module) => ({ default: module.DeskRow })));
const ReadyRow = lazyView(() => import("./ReadyRow").then((module) => ({ default: module.ReadyRow })));
export const preloadDeskRows = () => Promise.all([DeskRow.preload(), ReadyRow.preload()]);

/** The first are on the page whole, with their answers. */
const OPEN_ROWS = 3;
/** The next are a line each. Only a row on the page reads its chat, so this also bounds what is read at once. */
const WAITING_SHOWN = 8;
/** Finished work costs a look at GitHub for each row, and none of it is urgent. */
const READY_SHOWN = 4;
/** How many more each press brings. */
const MORE = 10;

/** The button of each row that opens or unfolds it: the arrow keys go from one to the next, past the answers between them. */
const openers = (list: HTMLElement | null) => [...(list?.querySelectorAll<HTMLButtonElement>("[data-desk-open]:not(:disabled)") ?? [])];
const rowOf = (element: Element | null) => element?.closest<HTMLElement>("li[data-desk-row], li[data-ready-row]") ?? null;

/** Goes to a row by the keyboard. The page only scrolls as far as it must for all of the row to be seen. */
function goTo(target: HTMLElement | null | undefined) {
  if (!target) return;
  target.focus({ preventScroll: true });
  (rowOf(target) ?? target).scrollIntoView?.({ block: "nearest" });
}

/**
 * Home's page above the message box: how things stand in one sentence, everything that waits for this person in one
 * queue, the finished work that wants a decision, and one line for what goes on. With nothing of that it is the
 * greeting and a line of text. `children` are the projects, which come last.
 */
export function FrontDesk({ greeting, box: under, children }: { greeting: ReactNode; box?: DeskBox; children?: ReactNode }) {
  const store = useSessionStore();
  const { status } = useAccount();
  const { machines } = useMachineConnections();
  const { bots } = useBotStore();
  const { things, ready, working, words, loading, unread, off, blank } = useDesk();
  const queue = useDeskRows(things);
  /** Which pull request of each was merged here: a later one of the same chat is work to look at again. */
  const [merged, setMerged] = useState<ReadonlyMap<string, number>>(() => new Map());
  /** Rows with an active or lost-reply merge stay mounted until reconciliation settles. */
  const [mergingIds, setMergingIds] = useState<ReadonlySet<string>>(() => new Set());
  /** Finished rows set aside from here keep their place under the pointer until the pointer leaves. */
  const [asideIds, setAsideIds] = useState<ReadonlySet<string>>(() => new Set());
  const lastReady = useRef<Map<string, ReadyThing>>(new Map());
  for (const entry of ready) lastReady.current.set(entry.id, entry);
  const activeReady = useMemo(() => {
    if (!mergingIds.size) return ready;
    const present = new Set(ready.map((entry) => entry.id));
    const held: ReadyThing[] = [];
    for (const id of mergingIds) {
      if (!present.has(id) && !merged.has(id)) {
        const entry = lastReady.current.get(id);
        if (entry) held.push(entry);
      }
    }
    return held.length ? [...ready, ...held] : ready;
  }, [ready, mergingIds, merged]);
  // Finished work also leaves when its facts are read at last. Only a merge or set-aside from here has something to say.
  const work = useDeskRows(activeReady, (id) => merged.has(id) || asideIds.has(id) || mergingIds.has(id));
  const [waitingShown, setWaitingShown] = useState(WAITING_SHOWN);
  const [readyShown, setReadyShown] = useState(READY_SHOWN);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const page = useRef<HTMLDivElement>(null);
  // One that does not come now is asked for again when a row is drawn.
  useEffect(() => { void preloadDeskRows().catch(() => {}); }, []);
  const field = under?.field;
  const box = useCallback(() => field?.current ?? null, [field]);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // One more than the limit is simply shown: a "Show 1 more" would take the same room as the thing it hides.
  // A row that is on the page stays while somebody is in the list, also when it was that one more and others come.
  const drawn = useRef(0);
  const { rows } = queue;
  const shown = rows.slice(0, Math.max(rows.length <= waitingShown + 1 ? rows.length : waitingShown, queue.held ? drawn.current : 0));
  useEffect(() => { drawn.current = shown.length; });
  // Which rows are whole. While somebody is in the list none folds or unfolds by itself.
  const whole = useRef<ReadonlySet<string>>(new Set());
  const open = new Set([...(queue.held ? whole.current : []), ...(queue.held && whole.current.size ? [] : shown.slice(0, OPEN_ROWS).map((row) => row.id)), ...unfolded]);
  useEffect(() => { whole.current = open; });
  const finished = work.rows.length <= readyShown + 1 ? work.rows : work.rows.slice(0, readyShown);
  // The last words of the chats on the page, and of no other.
  const quoted = useMemo(() => {
    const ids = new Set([...shown.map((row) => row.id), ...finished.flatMap((entry) => entry.thing.session?.id ?? [])]);
    return store.sessions.filter((session) => ids.has(session.id)) as SessionEntry[];
  }, [store.sessions, shown, finished]);
  const summaries = useSessionSummaries(quoted, quoted.length > 0);
  const context = useMemo<DeskContext>(() => {
    const projects = new Map(store.projects.map((project) => [project.path, project]));
    const byId = new Map(machines.map((machine) => [machine.machineId, machine]));
    return {
      now,
      botName: (session: OverviewSession) => (isCloudDashboardSession(session) || isMachineDashboardSession(session) ? null : botNameOf(session, bots)),
      projectName: (session: OverviewSession) => (isCloudDashboardSession(session) || isMachineDashboardSession(session) ? session.projectName : sessionProjectName(session as SessionEntry, projects.get(session.projectPath))),
      machineOf: (id) => byId.get(id) ?? null,
      placeName: (place) => (place.kind === "here" ? ThisComputer : place.kind === "machine" ? byId.get(place.id)?.name ?? "A paired machine"
        : status.organizations?.find((org) => org.id === place.id)?.name ?? "Cloud"),
      summaryOf: summaries.get,
    };
  }, [store.projects, machines, bots, status.organizations, summaries, now]);

  /** The row to go to once it is drawn: the first that "Show more" brings, or a line that has just unfolded. */
  const firstNew = useRef<string | null>(null);
  const unfold = useCallback((id: string) => {
    firstNew.current = `[data-desk-row="${CSS.escape(id)}"]:not([data-folded])`;
    setUnfolded((before) => new Set([...before, id]));
  }, []);

  /** From a row that takes nothing more the keyboard goes on to the next of its list, or to the message box after the last. */
  const next = useCallback((from: string, tries = 20) => {
    const root = page.current;
    const row = root?.querySelector<HTMLElement>(from);
    // Whoever went elsewhere meanwhile, to the message box for one, stays there.
    const active = document.activeElement;
    // The question of a merge is still closing: it gives the focus back first.
    if (active?.closest("[role=dialog]") && tries) return void window.setTimeout(() => next(from, tries - 1), 50);
    if (!root || !row || (active && active !== document.body && !row.contains(active))) return;
    const others = [...(row.parentElement?.children ?? [])].filter((element) => element !== row && element.getAttribute("data-state") !== "settled");
    const after = others.find((element) => row.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) ?? others[0];
    // The next question comes whole: whoever answers one after the other does not open each line first.
    if (after instanceof HTMLElement && after.dataset.folded !== undefined && after.dataset.deskRow) return unfold(after.dataset.deskRow);
    goTo(after?.querySelector<HTMLElement>("[data-desk-open]") ?? box());
  }, [box, unfold]);

  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowDown", "ArrowUp", "Escape"].includes(event.key)) return;
    const target = event.target as HTMLElement;
    const row = rowOf(target);
    // A field, a menu or a list of ways to merge has keys of its own.
    if (!row || target.closest("input, textarea, select, [role=radiogroup], [role=menu], [role=dialog], [role=slider]")) return;
    const all = openers(event.currentTarget);
    const at = all.findIndex((button) => row.contains(button));
    const to = event.key === "Escape" ? box() : event.key === "ArrowDown" ? all[at + 1] ?? box() : all[at - 1];
    if (!to) return;
    event.preventDefault();
    goTo(to);
  };
  // Up from an empty message box goes to the first thing that waits: there is no line above the cursor to go to.
  useEffect(() => {
    const field = box();
    if (!field) return;
    const up = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "ArrowUp" || field.value || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const [first] = openers(page.current);
      if (!first) return;
      event.preventDefault();
      goTo(first);
    };
    field.addEventListener("keydown", up);
    return () => field.removeEventListener("keydown", up);
  }, [box]);

  useEffect(() => {
    const row = firstNew.current && page.current?.querySelector<HTMLElement>(firstNew.current);
    if (!row) return;
    firstNew.current = null;
    goTo(row.querySelector<HTMLElement>("[data-desk-open]"));
  }, [shown.length, finished.length, unfolded]);

  // Whether more lies below the lower edge, and whether the finished work is among it.
  const readyPart = useRef<HTMLElement>(null);
  const [below, setBelow] = useState({ more: false, ready: false });
  const look = useCallback(() => {
    const root = page.current;
    if (!root) return;
    const edge = root.scrollTop + root.clientHeight;
    const more = root.scrollHeight - edge > 1;
    const part = readyPart.current;
    const out = !!part && root.clientHeight > 0 && (part.offsetTop + 40 > edge);
    setBelow((before) => (before.more === more && before.ready === out ? before : { more, ready: out }));
  }, []);
  useEffect(look, [look, shown.length, finished.length, rows.length, work.rows.length]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !page.current) return;
    const observer = new ResizeObserver(look);
    observer.observe(page.current);
    if (page.current.firstElementChild) observer.observe(page.current.firstElementChild);
    return () => observer.disconnect();
  }, [look]);

  const lookAgain = () => {
    retryDesk();
    readRunsAgain();
    readPipelinesAgain();
    refreshNeedsYou();
    void refreshCloudCatalog().catch(() => {});
    if (unread.includes("your account")) void refreshAccount().catch(() => {});
    if (unread.includes("the list of machines")) void refreshPairedMachines().catch(() => {});
    for (const machine of machines) if (unread.includes(machine.name)) void reconnectMachine(machine.machineId).catch(() => {});
  };

  // One that was merged here is dealt with, though GitHub and the session have not said so yet.
  const toLookAt = words.ready && deskReady(ready.filter((entry) => { const number = merged.get(entry.id); return number === undefined || (prOf(entry) ?? number) !== number; }).length);

  const calm = rows.length === 0 && work.rows.length === 0;
  const onBusy = under?.onBusy;
  // Before it is painted: a Home that opens with something on it never shows the box at another height first.
  useLayoutEffect(() => { onBusy?.(!calm); }, [onBusy, calm]);
  // The last answer stands on the page a moment longer: "Nothing needs you" over it would be said to a row that is there.
  const last = rows.length > 0 && things.length === 0 && !unread.length && !off.length && !loading;
  const title = last ? "That was the last one" : words.title ?? "Looking at what needs you…";
  const again = unread.length > 0 && <Button variant="link" size="xs" className="h-auto px-0" onClick={lookAgain}><RotateCw aria-hidden />Look again</Button>;
  const going = working > 0 && (
    <button type="button" data-testid="desk-working" onClick={openAgents}
      className="tx-pressable group flex w-fit items-center gap-2 rounded-lg px-2 py-1 text-body text-muted-foreground outline-none hover:bg-(--control) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">
      <StatusPinwheel state="working" decorative />
      <span>{working} working</span>
      <ChevronRight aria-hidden className="size-3.5 text-faint" />
      <span className="sr-only">Show them in Overview</span>
    </button>
  );
  return (
    <div className="relative flex min-h-0 flex-1 flex-col [@media(max-height:420px)]:flex-none">
      {/* Scrolling moves the rows under the pointer as well: a press right after it was not meant for what came there. */}
      <div ref={page} data-testid="front-desk" data-desk-scroll data-calm={calm || undefined} onScroll={() => { queue.moved(); look(); }}
        className="@container relative flex min-h-0 flex-1 flex-col overflow-y-scroll scrollbar-gutter-stable scrollbar-visible [@media(max-height:420px)]:overflow-visible">
        <div data-desk-page onKeyDown={keys} className={cn("mx-auto flex w-full max-w-[var(--conversation-max-width,780px)] flex-col px-6 pt-10 pb-4 max-[900px]:px-4 @max-[520px]:pt-6 [@media(max-height:640px)]:pt-4",
          // Held by its top, not by its middle: what is read later comes under it, and the greeting stays where it is.
          calm && "pt-[18vh] @max-[520px]:pt-[10vh] [@media(max-height:640px)]:pt-6")}>
          {calm ? <>
            {greeting}
            <div className="mt-2 flex flex-col items-center gap-1 text-center text-body text-muted-foreground" data-testid="desk-words">
              <div aria-live="polite" className="min-h-5">{!blank && (words.title || loading) && <p key={words.title} className="tx-appear">{words.title ? [words.title, words.note].filter(Boolean).join(". ").replace(/\.?$/, ".") : title}</p>}</div>
              {again}
              {going}
            </div>
          </> : (
            <header className="mb-6 flex flex-col gap-1.5 [@media(max-height:640px)]:mb-1" data-testid="desk-words">
              <div aria-live="polite"><h1 key={title} className="tx-appear text-title text-balance text-foreground [@media(max-height:640px)]:text-heading">{title}</h1></div>
              {(words.note || again) && <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body text-muted-foreground">{words.note}{again}</p>}
              {/* Its place is kept while the work itself is in sight: a line that came and went would move the rows. */}
              {toLookAt && rows.length > 0 && (
                <button type="button" onClick={() => readyPart.current?.scrollIntoView?.({ block: "nearest" })} aria-hidden={!below.ready} tabIndex={below.ready ? undefined : -1}
                  className={cn("w-fit rounded-md text-start text-body text-muted-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45 [@media(max-height:640px)]:hidden", !below.ready && "invisible")}>{toLookAt}</button>
              )}
            </header>
          )}
          {rows.length > 0 && <Suspense fallback={null}>
            <section aria-label="Needs you" data-testid="desk-needs-you" className="mb-8">
              <h2 className={cn("mb-1 text-body font-medium transition-colors duration-[160ms] [@media(max-height:640px)]:sr-only", things.length ? "text-warning" : "text-muted-foreground")}>Needs you</h2>
              <ul {...queue.list}>
                {shown.map((row) => <DeskRow key={row.id} thing={row.thing} goneAt={row.goneAt} closing={row.closingAt !== undefined} folded={!open.has(row.id)} context={context} still={queue.still} moved={queue.moved}
                  unfolded={unfolded.has(row.id)} onUnfold={() => unfold(row.id)}
                  onSettled={() => next(`[data-desk-row="${CSS.escape(row.id)}"]`)} />)}
              </ul>
              {shown.length < rows.length && <Button variant="ghost" size="sm" className="-mx-2.5 mt-1" onClick={() => { firstNew.current = `[data-desk-row="${CSS.escape(rows[shown.length]!.id)}"]`; setWaitingShown(shown.length + MORE); }}>Show {Math.min(MORE, rows.length - shown.length)} more</Button>}
            </section>
          </Suspense>}
          {work.rows.length > 0 && <Suspense fallback={null}>
            <section ref={readyPart} aria-label="Ready to review" data-testid="desk-ready" className="mb-8">
              <h2 className="mb-1 text-body font-medium text-foreground">Ready to review</h2>
              <ul {...work.list}>
                {finished.map((entry, index) => <ReadyRow key={entry.id} thing={entry.thing} further={index >= READY_SHOWN} goneAt={entry.goneAt} closing={entry.closingAt !== undefined} context={context}
                  onSetAside={() => { setAsideIds((before) => new Set([...before, entry.id])); next(`[data-ready-row="${CSS.escape(entry.id)}"]`); }}
                  onMergingChange={(active) => setMergingIds((before) => {
                    if (before.has(entry.id) === active) return before;
                    const nextSet = new Set(before);
                    if (active) nextSet.add(entry.id); else nextSet.delete(entry.id);
                    return nextSet;
                  })}
                  onMerged={(number, late) => { setMerged((before) => new Map([...before, [entry.id, number]])); if (!late) next(`[data-ready-row="${CSS.escape(entry.id)}"]`); }} />)}
              </ul>
              {finished.length < work.rows.length && <Button variant="ghost" size="sm" className="-mx-2.5 mt-1" onClick={() => { firstNew.current = `[data-ready-row="${CSS.escape(work.rows[finished.length]!.id)}"]`; setReadyShown(finished.length + MORE); }}>Show {Math.min(MORE, work.rows.length - finished.length)} more</Button>}
            </section>
          </Suspense>}
          {!calm && going && <div className="-mx-2 mb-4">{going}</div>}
          {children}
        </div>
      </div>
      {below.more && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-linear-to-t from-background to-transparent [@media(max-height:420px)]:hidden" />}
    </div>
  );
}
