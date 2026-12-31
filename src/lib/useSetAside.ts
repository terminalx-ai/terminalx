import { useEffect, useMemo, useRef, useState } from "react";
import { useSessionPipelines } from "@/lib/issuePipeline";
import { useRowStatesUnreadable, useSessionRowFacts } from "@/lib/sessionRowStatus";
import { bringSessionBack } from "@/lib/sessions";
import { isSetAside, wantsPerson } from "@/lib/setAside";
import type { SessionEntry } from "@/types/session";

const NONE: ReadonlySet<string> = new Set();

/** Looked at again at least this often: a long timer does not run while the computer sleeps. */
const LOOK_AGAIN_MS = 10 * 60_000;

/** The time, renewed when the next of `times` has come and when the window is looked at again. */
function useNowAt(times: readonly number[]): number {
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

/**
 * The ids the list leaves out now. The sessions a set-aside one started go
 * with it, and it comes back as soon as one of them wants the person (the
 * runtime sees to that too, with no window open). A chat
 * that has come back loses its mark, or it would be gone again the moment its
 * question is answered.
 */
export function useSetAside(sessions: readonly SessionEntry[]): ReadonlySet<string> {
  const families = useMemo(() => {
    const marked = sessions.filter((session) => session.setAside && !session.archived);
    if (!marked.length) return [];
    const children = new Map<string, SessionEntry[]>();
    for (const session of sessions) {
      const parent = session.parent?.sessionId;
      if (parent && !session.archived) children.set(parent, [...(children.get(parent) ?? []), session]);
    }
    return marked.map((lead) => {
      const members = new Set([lead]);
      for (const member of members) for (const child of children.get(member.id) ?? []) members.add(child);
      return { lead, started: [...members].slice(1) };
    });
  }, [sessions]);
  // Rows that are not drawn are not asked about otherwise, and a pull request can start to need the person meanwhile.
  const watched = useMemo(() => [...new Set(families.flatMap(({ lead, started }) => [lead, ...started]))], [families]);
  const facts = useSessionRowFacts(watched);
  const unreadable = useRowStatesUnreadable();
  const pipelines = useSessionPipelines();
  const now = useNowAt(useMemo(() => families.flatMap(({ lead }) => (lead.setAside?.until ? [Date.parse(lead.setAside.until)] : [])), [families]));
  const { aside, back } = useMemo(() => {
    const aside = new Set<string>();
    const back: string[] = [];
    for (const { lead, started } of families) {
      const stays = isSetAside(lead, now, facts[lead.id] ?? lead.rowStatus, pipelines.get(lead.id))
        && !started.some((session) => wantsPerson(session, facts[session.id] ?? session.rowStatus, pipelines.get(session.id)));
      if (!stays) back.push(lead.id);
      else for (const session of [lead, ...started]) aside.add(session.id);
    }
    return { aside, back };
  }, [families, now, facts, pipelines]);
  const clearing = useRef(new Set<string>());
  useEffect(() => {
    for (const id of back) {
      if (clearing.current.has(id)) continue;
      clearing.current.add(id);
      // It is shown either way; a mark that could not be taken off is tried again with the next change.
      void bringSessionBack(id).catch(() => undefined).finally(() => clearing.current.delete(id));
    }
  }, [back]);
  // Whether a pull request needs the person cannot be told now: show them all, and keep their marks for when it can.
  return unreadable ? NONE : aside;
}
