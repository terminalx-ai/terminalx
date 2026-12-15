import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Archive, ArchiveRestore, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { confirmDeleteSessions } from "@/lib/deleteSessionFlow";
import { ROW_ATTRIBUTE, beginPickedAction, clearPicked, endPickedAction, getPickedSessions, hasPickedSession, isPickedActionCurrent, keepPicked, removePicked, selectPicked, startPicking, usePickedSessions, usePickingBusy, usePickingSessions } from "@/lib/rowSelection";
import { archiveSessions } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";

/** Only drawn, local rows can be selected, including their grouped branch peers. */
function visibleIds(list: HTMLElement | null, sessions: SessionEntry[]): string[] {
  const eligible = new Set(sessions.filter((session) => !session.bot?.home).map((session) => session.id));
  const ids = new Set<string>();
  for (const row of list?.querySelectorAll<HTMLElement>(`[${ROW_ATTRIBUTE}]`) ?? []) {
    // The confirmation dialog hides the app root from accessibility while
    // open. Only filtering or collapsing *inside* this list removes targets.
    let hidden = false;
    for (let element: HTMLElement | null = row; element && element !== list; element = element.parentElement) {
      if (element.hidden || element.hasAttribute("inert") || element.getAttribute("aria-hidden") === "true" ||
          element.style.display === "none" || element.style.visibility === "hidden") { hidden = true; break; }
    }
    if (!hidden) for (const id of (row.getAttribute(ROW_ATTRIBUTE) ?? "").split(" ")) if (eligible.has(id)) ids.add(id);
  }
  return [...ids];
}

/** Discoverable selection in both sidebar variants, with actions scoped to rows still shown. */
export function SidebarBulkBar({ sessions, listRef, showLocal = true }: { sessions: SessionEntry[]; listRef: RefObject<HTMLElement | null>; showLocal?: boolean }) {
  const picked = usePickedSessions();
  const picking = usePickingSessions();
  const busy = usePickingBusy();
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState<string[]>([]);
  const visibleSet = useRef(new Set<string>());
  const currentSessions = useRef(sessions);
  currentSessions.current = sessions;
  const reconcile = () => {
    const ids = visibleIds(listRef.current, currentSessions.current);
    visibleSet.current = new Set(ids);
    setVisible((old) => old.length === ids.length && old.every((id, index) => id === ids[index]) ? old : ids);
    keepPicked(ids);
  };
  // Filtering, collapsing a group or switching archive views must not leave hidden destructive targets.
  useLayoutEffect(() => { if (picking) reconcile(); }, [picking, sessions, listRef]);
  useEffect(() => {
    if (!picking) return;
    const list = listRef.current;
    if (!list) return;
    const observer = new MutationObserver(reconcile);
    observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: [ROW_ATTRIBUTE, "hidden", "inert", "aria-hidden", "style"] });
    return () => observer.disconnect();
  }, [picking, listRef]);
  useEffect(() => () => clearPicked(), []);
  useEffect(() => {
    if (!picking) { setError(null); return; }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) clearPicked();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picking]);

  if (!picking) return (
    <div className="shrink-0 px-2 py-1">
      <Button variant="ghost" size="xs" className="text-xs" disabled={!showLocal || !sessions.some((session) => !session.bot?.home)} onClick={startPicking}>Select sessions</Button>
    </div>
  );
  const pickedSet = new Set(picked);
  const chosen = sessions.filter((session) => pickedSet.has(session.id) && visibleSet.current.has(session.id) && !session.bot?.home);
  const open = chosen.filter((session) => !session.archived);
  const archived = chosen.filter((session) => session.archived);
  const count = chosen.length === 1 ? "1 conversation" : `${chosen.length} conversations`;
  const run = (kind: "archive" | "restore" | "delete") => async () => {
    if (busy) return;
    const token = beginPickedAction();
    setError(null);
    const current = (session: SessionEntry) => isPickedActionCurrent(token)
      && hasPickedSession(session.id) && visibleSet.current.has(session.id);
    const refreshSelection = () => { if (isPickedActionCurrent(token)) reconcile(); };
    try {
      if (kind === "delete") {
        const result = await confirmDeleteSessions(chosen, { canContinue: current, refreshSelection, onDeleted: (id) => {
          if (isPickedActionCurrent(token)) removePicked([id]);
        } });
        if (!isPickedActionCurrent(token)) return;
        if (result.failed.length) setError(`${result.deleted.length} deleted. ${result.failed.length} failed: ${result.failed.map((failure) => `${failure.title}: ${failure.error}`).join("; ")}. Failed sessions remain selected for retry.`);
        else if (!result.cancelled) clearPicked();
      } else {
        refreshSelection();
        const targets = (kind === "archive" ? open : archived).filter(current).map((session) => session.id);
        // The existing backend archive command is atomic: an error keeps every target selected.
        await archiveSessions(targets, kind === "archive");
        if (!isPickedActionCurrent(token)) return;
        removePicked(targets);
        if (!getPickedSessions().length) clearPicked();
      }
    } catch (cause) {
      if (isPickedActionCurrent(token)) setError(errorMessage(cause));
    } finally {
      endPickedAction(token);
    }
  };

  return (
    <div role="toolbar" aria-label={`${count} selected`} className="shrink-0 border-t border-hairline px-2 py-1.5" data-testid="sidebar-bulk-bar">
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground" aria-live="polite">{count} selected</span>
        <WithTooltip label="Clear selection (Esc)">
          <Button variant="ghost" size="icon-xs" aria-label="Clear selection" onClick={clearPicked}><X /></Button>
        </WithTooltip>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        <Button variant="ghost" size="xs" disabled={busy || !visible.length} onClick={() => { reconcile(); selectPicked([...visibleSet.current]); }}>Select all shown</Button>
        <Button variant="ghost" size="xs" onClick={clearPicked}>{busy ? "Cancel remaining" : "Done"}</Button>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        <Button variant="ghost" size="xs" disabled={busy || !open.length} onClick={run("archive")}><Archive /> Archive</Button>
        <Button variant="ghost" size="xs" disabled={busy || !archived.length} onClick={run("restore")}><ArchiveRestore /> Restore</Button>
        <Button variant="destructive" size="xs" className="ml-auto" disabled={busy || !chosen.length} onClick={run("delete")}><Trash2 /> Delete…</Button>
      </div>
      {error && <p role="alert" className="mt-1 px-1 text-2xs text-destructive">{error}</p>}
    </div>
  );
}
