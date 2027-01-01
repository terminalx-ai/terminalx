import { useEffect, useMemo, useRef, useState } from "react";
import { GOES_ON_GRACE_MS, GOES_ON_KNOWN_MS, goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import type { SessionStatusInput } from "@terminalx/portable/sessionStatus";
import { asideFamilies, readAside } from "@terminalx/portable/setAside";
import { useSessionPipelines } from "@/lib/issuePipeline";
import { useRowStatesUnreadable, useSessionRowFacts } from "@/lib/sessionRowStatus";
import { bringSessionBack } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";

const NONE: ReadonlySet<string> = new Set();

/** Looked at again at least this often: a long timer does not run while the computer sleeps. */
const LOOK_AGAIN_MS = 10 * 60_000;

/** The time, renewed when the next of `times` has come and when the window is looked at again. */
export function useNowAt(times: readonly number[]): number {
  const [now, setNow] = useState(() => Date.now());
  const next = times.reduce((first, time) => (time > now && time < first ? time : first), Infinity);
  useEffect(() => {
    if (!times.length) return;
    const look = () => setNow(Date.now());
    const timer = setTimeout(look, Math.min(Math.max(0, next - Date.now()), LOOK_AGAIN_MS));
    window.addEventListener("focus", look);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", look);
    };
  }, [next, now, times.length]);
  return now;
}

/** Those of `ids` that have been among them for `ms`. */
function useAfter(ids: readonly string[], ms: number): ReadonlySet<string> {
  const [after, setAfter] = useState(NONE);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const key = JSON.stringify(ids);
  useEffect(() => {
    const now: string[] = JSON.parse(key);
    for (const [id, timer] of timers.current) {
      if (now.includes(id)) continue;
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setAfter((before) => ([...before].every((id) => now.includes(id)) ? before : new Set([...before].filter((id) => now.includes(id)))));
    for (const id of now) if (!timers.current.has(id)) timers.current.set(id, setTimeout(() => setAfter((before) => new Set([...before, id])), ms));
  }, [key, ms]);
  useEffect(() => {
    const running = timers.current;
    return () => {
      for (const timer of running.values()) clearTimeout(timer);
      running.clear();
    };
  }, []);
  return after;
}

/** The session and its facts as they would be if every wait that gives no reason went on by itself. */
const goingOn = (session: SessionEntry): SessionEntry => ({ ...session, tabs: session.tabs.map((tab) => (tabNeedsPerson(tab) ? { ...tab, status: "in_progress" } : tab)) });
const factsGoingOn = (facts: SessionStatusInput | null | undefined) => facts && { ...facts, tabs: facts.tabs.map((tab) => (tab.status === "waiting" && !tab.activity ? { ...tab, status: "in_progress" as const } : tab)) };

/**
 * The ids of the sessions that are set aside now, and the marked ones that have come back. The sessions a set-aside
 * one started go with it, and it comes back as soon as one of them wants the person (the runtime sees to that too,
 * with no window open).
 *
 * A chat whose turn was cut off waits a moment before it says that it goes on by itself. One that waits and gives no
 * reason stays out until that is known; one that asks something, or whose turn failed, comes back at once.
 */
export function useSetAsideIds(sessions: readonly SessionEntry[]): { aside: ReadonlySet<string>; back: readonly string[] } {
  const families = useMemo(() => asideFamilies(sessions, (session) => session.parent?.sessionId), [sessions]);
  // Rows that are not drawn are not asked about otherwise, and a pull request can start to need the person meanwhile.
  const watched = useMemo(() => [...new Set(families.flatMap(({ lead, started }) => [lead, ...started]))], [families]);
  const facts = useSessionRowFacts(watched);
  const unreadable = useRowStatesUnreadable();
  const pipelines = useSessionPipelines();
  const now = useNowAt(useMemo(() => [
    ...families.flatMap(({ lead }) => (lead.setAside?.until ? [Date.parse(lead.setAside.until)] : [])),
    // A chat that was to go on by itself and did not wants the person from then on, and nobody else says so.
    ...watched.flatMap((session) => session.tabs.flatMap((tab) => (goesOnByItself(tab) ? [tab.goesOnAt! + GOES_ON_GRACE_MS] : []))),
  ], [families, watched]));
  const read = useMemo(() => {
    const factsOf = (session: SessionEntry) => facts[session.id] ?? session.rowStatus;
    const pipelineOf = (session: SessionEntry) => pipelines.get(session.id);
    const known = readAside(families, now, factsOf, pipelineOf);
    if (!known.back.length) return { ...known, unsure: [] };
    const sure = new Set(readAside(families.map(({ lead, started }) => ({ lead: goingOn(lead), started: started.map(goingOn) })), now, (session) => factsGoingOn(factsOf(session)), pipelineOf).back);
    return { ...known, unsure: known.back.filter((id) => !sure.has(id)) };
  }, [families, now, facts, pipelines]);
  const waited = useAfter(read.unsure, GOES_ON_KNOWN_MS);
  return useMemo(() => {
    const held = new Set(read.unsure.filter((id) => !waited.has(id)));
    const aside = held.size ? new Set([...read.aside, ...families.filter(({ lead }) => held.has(lead.id)).flatMap(({ lead, started }) => [lead.id, ...started.map((session) => session.id)])]) : read.aside;
    const back = held.size ? read.back.filter((id) => !held.has(id)) : read.back;
    // Whether a pull request needs the person cannot be told now: show them all, and keep their marks for when it can.
    return { aside: unreadable ? NONE : aside, back };
  }, [families, read, waited, unreadable]);
}

/**
 * The ids the sidebar's list leaves out now. A chat that has come back loses its mark here, or it would be gone again
 * the moment its question is answered.
 */
export function useSetAside(sessions: readonly SessionEntry[]): ReadonlySet<string> {
  const { aside, back } = useSetAsideIds(sessions);
  const clearing = useRef(new Set<string>());
  useEffect(() => {
    for (const id of back) {
      if (clearing.current.has(id)) continue;
      clearing.current.add(id);
      // It is shown either way; a mark that could not be taken off is tried again with the next change.
      void bringSessionBack(id).catch(() => undefined).finally(() => clearing.current.delete(id));
    }
  }, [back]);
  return aside;
}
