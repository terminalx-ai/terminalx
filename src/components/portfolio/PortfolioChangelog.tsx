import { useMinute } from "@/lib/statusTime";
import { useMemo, useState, type ComponentType } from "react";
import { ArrowUpCircle, CheckCircle2, FileText, Filter, Gauge, History, PanelsTopLeft, Sparkles } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { Blank, Notice, Row, Rows, Section, Toolbar } from "@/components/ui/page";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { formatDayHeading, formatRelativeTime, openPortfolioThread, revertSidebarEdit, type ChangelogEntry, type ChangelogKind, type WorkstreamRowViewModel } from "./portfolioData";

const KINDS: Record<ChangelogKind, { label: string; Icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }> }> = {
  priority_change: { label: "Priorities", Icon: ArrowUpCircle },
  quota_rebalance: { label: "Limits", Icon: Gauge },
  milestone_done: { label: "Milestones", Icon: CheckCircle2 },
  report_updated: { label: "Reports", Icon: FileText },
  sidebar_edit: { label: "Sidebar changes", Icon: PanelsTopLeft },
  decision: { label: "Decisions", Icon: Sparkles },
};

/** What managers and people changed, by day. A change to the sidebar can be taken back where it stands. */
export function PortfolioChangelog({ entries, loading, error, workstreams, kindFilter, onKindFilterChange, workstreamFilter, onWorkstreamFilterChange, onSelectWorkstream, onRefresh }: {
  entries: ChangelogEntry[];
  loading: boolean;
  error: string | null;
  workstreams: WorkstreamRowViewModel[];
  kindFilter: ChangelogKind | null;
  onKindFilterChange: (kind: ChangelogKind | null) => void;
  workstreamFilter: string | null;
  onWorkstreamFilterChange: (sectionId: string | null) => void;
  onSelectWorkstream: (sectionId: string) => void;
  onRefresh: () => void;
}) {
  useMinute();
  const [undoing, setUndoing] = useState<string | null>(null);
  const [undone, setUndone] = useState<Set<string>>(() => new Set());
  const [undoError, setUndoError] = useState<string | null>(null);
  const names = useMemo(() => new Map(workstreams.map((row) => [row.id, row.name])), [workstreams]);
  const days = useMemo(() => {
    const found = new Map<string, ChangelogEntry[]>();
    for (const entry of entries) found.set(formatDayHeading(entry.ts), [...(found.get(formatDayHeading(entry.ts)) ?? []), entry]);
    return [...found.entries()];
  }, [entries]);
  const narrowed = !!kindFilter || !!workstreamFilter;

  const undo = async (editId: string) => {
    setUndoing(editId);
    setUndoError(null);
    try {
      await revertSidebarEdit(editId);
      setUndone((now) => new Set(now).add(editId));
      onRefresh();
    } catch (cause) {
      setUndoError(cause instanceof Error ? cause.message : "The change was not taken back.");
    } finally {
      setUndoing(null);
    }
  };

  return (
    <div className="flex flex-col gap-6" data-testid="portfolio-changelog">
      {(entries.length > 0 || narrowed) && (
        <Toolbar
          onClear={() => { onKindFilterChange(null); onWorkstreamFilterChange(null); }}
          filters={[
            ...(kindFilter ? [{ id: "kind", label: KINDS[kindFilter].label, onRemove: () => onKindFilterChange(null) }] : []),
            ...(workstreamFilter ? [{ id: "workstream", label: names.get(workstreamFilter) ?? "One workstream", onRemove: () => onWorkstreamFilterChange(null) }] : []),
          ]}
        >
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button variant="secondary" size="sm"><Filter aria-hidden /> Filter</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              <DropdownMenuLabel>What changed</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={kindFilter ?? ""} onValueChange={(next) => onKindFilterChange((next || null) as ChangelogKind | null)}>
                <DropdownMenuRadioItem value="">Everything</DropdownMenuRadioItem>
                {(Object.keys(KINDS) as ChangelogKind[]).map((kind) => <DropdownMenuRadioItem key={kind} value={kind}>{KINDS[kind].label}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
              {workstreams.length > 0 && <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Workstream</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={workstreamFilter ?? ""} onValueChange={(next) => onWorkstreamFilterChange(next || null)}>
                  <DropdownMenuRadioItem value="">All of them</DropdownMenuRadioItem>
                  {workstreams.map((row) => <DropdownMenuRadioItem key={row.id} value={row.id}>{row.name}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </>}
            </DropdownMenuContent>
          </DropdownMenu>
        </Toolbar>
      )}
      {undoError && <Notice tone="failed" title="Couldn’t take the change back" onDismiss={() => setUndoError(null)}>{undoError}</Notice>}
      {error && entries.length === 0 ? (
        <Notice tone="failed" title="Couldn’t read the history" action={<Button variant="secondary" size="sm" onClick={onRefresh}>Try again</Button>}>{error}</Notice>
      ) : loading && entries.length === 0 ? (
        <><p role="status" className="sr-only">Reading the history…</p><SkeletonRows rows={4} /></>
      ) : days.length === 0 ? (
        narrowed ? <p role="status" data-testid="changelog-empty" className="py-4 text-body text-muted-foreground">Nothing like that has changed.</p> : (
          <Blank data-testid="changelog-empty" icon={History} title="Nothing has changed yet">
            When a priority moves, a milestone is done or a manager rearranges the sidebar, it is written here, and what was rearranged can be taken back.
          </Blank>
        )
      ) : days.map(([day, items]) => (
        <Section key={day} title={day}>
          <Rows label={day}>
            {items.map((entry) => {
              const { Icon, label } = KINDS[entry.kind] ?? KINDS.decision;
              const workstream = entry.sectionId ? names.get(entry.sectionId) : null;
              const editId = entry.kind === "sidebar_edit" ? entry.revertEditId : null;
              const wasUndone = !!editId && undone.has(editId);
              return (
                <Row
                  key={entry.id}
                  data-testid={`changelog-entry-${entry.id}`}
                  lead={<span title={label}><Icon aria-hidden className="size-4" /></span>}
                  title={<span title={entry.summary}>{entry.summary}</span>}
                  onOpen={entry.sectionId ? () => onSelectWorkstream(entry.sectionId!) : undefined}
                  note={[workstream, entry.actorLabel && `by ${entry.actorLabel}`, formatRelativeTime(entry.ts)].filter(Boolean).join(" · ")}
                  keepActions={!!editId}
                  actions={(editId || entry.actorSessionId) && <>
                    {entry.actorSessionId && <Button variant="ghost" size="xs" aria-label={`Open ${entry.actorLabel || "the session"} that did this`} onClick={() => openPortfolioThread(entry.actorSessionId!)}>Open session</Button>}
                    {editId && <Button variant="secondary" size="xs" data-testid={`revert-sidebar-edit-${entry.id}`} busy={undoing === editId} disabled={wasUndone} onClick={() => void undo(editId)}>{wasUndone ? "Undone" : "Undo"}</Button>}
                  </>}
                >
                  {entry.detail && <p className="pointer-events-none -mt-1.5 ps-7 text-support text-muted-foreground">{entry.detail}</p>}
                </Row>
              );
            })}
          </Rows>
        </Section>
      ))}
    </div>
  );
}
