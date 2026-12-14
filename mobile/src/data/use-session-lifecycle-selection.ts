import { useEffect, useMemo, useRef, useState } from "react";
import type { HostApi, SessionDeletePreflight } from "./host-api";
import type { ChatRow } from "./session-list";
import { requiresDirtyDeleteConfirmation, type SessionLifecycleController } from "./use-session-lifecycle";

interface DeleteFlow {
  row: ChatRow;
  preflight: SessionDeletePreflight | null;
  loading: boolean;
  deleting: boolean;
  error: string | null;
}

/** Selection is scoped to one connected host and the rows currently shown. */
export function useSessionLifecycleSelection({ api, hostId, viewKey, enabled, rows, lifecycle, refresh }: {
  api: HostApi | null;
  hostId: string | null;
  viewKey: string;
  enabled: boolean;
  rows: ChatRow[];
  lifecycle: SessionLifecycleController;
  refresh(): Promise<void>;
}) {
  const scope = useMemo(() => ({}), [api, hostId, viewKey, enabled]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const mounted = useRef(true);
  const [stateScope, setStateScope] = useState(scope);
  const [selecting, setSelecting] = useState(false);
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const [archiving, setArchiving] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const [deleteFlow, setDeleteFlow] = useState<DeleteFlow | null>(null);
  const remaining = useRef<ChatRow[]>([]);
  const operation = useRef(0);
  const locked = useRef(false);
  const deleted = useRef(0);
  const skipped = useRef(0);
  const active = enabled && stateScope === scope;
  const selected = active ? rows.filter((row) => ids.has(row.session.id)) : [];
  const valid = (run: number) => mounted.current && enabled && currentScope.current === scope && operation.current === run;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; operation.current++; };
  }, []);
  useEffect(() => {
    operation.current++;
    locked.current = false;
    remaining.current = [];
    setStateScope(scope);
    setSelecting(false);
    setIds(new Set());
    setArchiving(false);
    setDeleteFlow(null);
    setReport(null);
  }, [scope]);
  useEffect(() => {
    const visible = new Set(rows.map((row) => row.session.id));
    setIds((previous) => {
      const next = new Set([...previous].filter((id) => visible.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [rows]);

  const remove = (id: string) => setIds((previous) => {
    const next = new Set(previous);
    next.delete(id);
    return next;
  });
  const refreshAfter = async (run: number) => {
    try { await refresh(); }
    catch {
      if (valid(run)) setReport((message) => `${message ?? "Changes saved."} Could not refresh the list. Pull to refresh.`);
    }
  };
  const archive = async (archived: boolean) => {
    if (!active || locked.current || deleteFlow || !selected.length) return;
    locked.current = true;
    const run = ++operation.current;
    setArchiving(true);
    setReport(null);
    let count = 0;
    const failures: string[] = [];
    for (const row of selected) {
      if (!valid(run)) return;
      if (row.archived === archived) continue;
      const result = await lifecycle.setArchived(row.session.id, archived);
      if (!valid(run)) return;
      if (result.done) { count++; remove(row.session.id); }
      else failures.push(`${row.title}: ${result.message}`);
    }
    setReport(`${archived ? "Archived" : "Restored"} ${count} ${count === 1 ? "session" : "sessions"}.${failures.length ? ` ${failures.length} failed. ${failures.join(" ")}` : ""}`);
    await refreshAfter(run);
    if (valid(run)) { locked.current = false; setArchiving(false); }
  };
  const loadPreflight = async (row: ChatRow, run: number) => {
    if (!valid(run)) return;
    locked.current = true;
    setDeleteFlow({ row, preflight: null, loading: true, deleting: false, error: null });
    const result = await lifecycle.deletePreflight(row.session.id);
    if (!valid(run)) return;
    locked.current = false;
    const matches = result.ok && result.preflight.sessionId === row.session.id;
    setDeleteFlow({ row, preflight: matches ? result.preflight : null, loading: false, deleting: false,
      error: !result.ok ? result.message : !matches ? "The safety check belongs to another session. Try again." : null });
  };
  const nextDelete = (run: number) => {
    if (!valid(run)) return;
    const next = remaining.current.shift();
    if (next) void loadPreflight(next, run);
    else {
      setDeleteFlow(null);
      setReport(`Deleted ${deleted.current} ${deleted.current === 1 ? "session" : "sessions"}.${skipped.current ? ` Skipped ${skipped.current}.` : ""}`);
      void refreshAfter(run);
    }
  };
  const startDelete = () => {
    if (!active || locked.current || deleteFlow || !selected.length) return;
    const run = ++operation.current;
    deleted.current = 0;
    skipped.current = 0;
    setReport(null);
    remaining.current = selected.slice(1);
    void loadPreflight(selected[0], run);
  };
  const confirmDelete = async ({ confirmDirty }: { confirmDirty: boolean }) => {
    if (!active || !deleteFlow?.preflight || locked.current || deleteFlow.loading || deleteFlow.deleting) return;
    if (requiresDirtyDeleteConfirmation(deleteFlow.preflight) && !confirmDirty) return;
    const run = operation.current;
    if (!valid(run)) return;
    locked.current = true;
    setDeleteFlow({ ...deleteFlow, deleting: true, error: null });
    const result = await lifecycle.deleteSession(deleteFlow.row.session.id, { confirmDirty });
    if (!valid(run)) return;
    locked.current = false;
    if (!result.done) { setDeleteFlow({ ...deleteFlow, deleting: false, error: result.message }); return; }
    deleted.current++;
    remove(deleteFlow.row.session.id);
    nextDelete(run);
  };

  return {
    selecting: active && selecting,
    selected,
    isSelected: (id: string) => active && ids.has(id),
    busy: active && (archiving || deleteFlow !== null),
    report: active ? report : null,
    deleteFlow: active ? deleteFlow : null,
    begin: () => { if (active) { setSelecting(true); setReport(null); } },
    finish: () => { if (!locked.current && !deleteFlow) { setSelecting(false); setIds(new Set()); setReport(null); } },
    toggle: (id: string) => {
      if (!active || locked.current || deleteFlow) return;
      setIds((previous) => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });
    },
    selectAll: () => { if (active && !locked.current && !deleteFlow) setIds(new Set(rows.map((row) => row.session.id))); },
    archive,
    startDelete,
    confirmDelete,
    retryPreflight: () => { if (active && deleteFlow && !locked.current) void loadPreflight(deleteFlow.row, operation.current); },
    skipDelete: () => { if (active && deleteFlow && !locked.current) { skipped.current++; nextDelete(operation.current); } },
    cancelDelete: () => {
      if (deleteFlow?.deleting) return;
      operation.current++;
      locked.current = false;
      remaining.current = [];
      setDeleteFlow(null);
      setReport(`Delete cancelled. ${deleted.current} deleted; remaining sessions kept.`);
    },
  };
}
