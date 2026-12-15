import { useEffect, useRef, useState } from "react";
import { Search } from "@/icons";
import { Button } from "@/components/ui/button";
import { api, type CloudGroupPage } from "@/lib/api";
import { groupDetail, shareRowKey, type ShareRow } from "@/lib/cloudShareDraft";

type SearchProps = {
  orgId: string;
  organization: string;
  contextRevision: string;
  people: ShareRow[];
  shared: Set<string>;
  disabled: boolean;
  canRequest: () => boolean;
  onSelect: (row: ShareRow) => void;
};

export function CloudShareSearch({ orgId, organization, contextRevision, people, shared, disabled, canRequest, onSelect }: SearchProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const matchingPeople = people.filter((person) =>
    person.name.toLowerCase().includes(needle) || person.detail?.toLowerCase().includes(needle));
  const label = `Add people or groups from ${organization}`;

  useEffect(() => {
    if (!open) return;
    const node = containerRef.current;
    const onPointerDown = (event: PointerEvent | MouseEvent) => {
      if (!node?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setOpen(false);
    };
    node?.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      node?.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  return (
    <div
      ref={containerRef}
      data-cloud-share-search-open={open && !disabled ? "" : undefined}
      className="flex min-w-0 flex-col gap-1.5"
    >
      <label className="flex min-w-0 items-center gap-2 rounded-md border border-hairline px-3 py-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/50">
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input type="search" className="min-w-0 flex-1 bg-transparent text-sm outline-none" aria-label={label}
          placeholder={label} maxLength={120} value={query} disabled={disabled}
          onFocus={() => setOpen(true)} onChange={(event) => { setQuery(event.target.value); setOpen(true); }} />
      </label>
      {open && !disabled && <SearchResults {...{ query, orgId, organization, contextRevision, shared, canRequest }} people={matchingPeople}
        onSelect={(row) => { onSelect(row); setQuery(""); setOpen(false); }} />}
    </div>
  );
}

function SearchResults({ query, orgId, organization, contextRevision, people, shared, canRequest, onSelect }:
  Omit<SearchProps, "disabled"> & { query: string }) {
  const [page, setPage] = useState<CloudGroupPage>();
  const [failed, setFailed] = useState(false);
  const [pagination, setPagination] = useState<{ query: string; cursor: string | null }>({ query, cursor: null });
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const activeCursor = pagination.query === query ? pagination.cursor : null;

  useEffect(() => {
    let current = true;
    setLoading(true);
    setFailed(false);
    const timer = window.setTimeout(async () => {
      if (!canRequest()) return;
      try {
        const next = await api.cloudWorkspaceGroups(orgId, query, activeCursor, contextRevision);
        if (current && canRequest()) setPage((previous) => ({
          nextCursor: next.nextCursor,
          groups: activeCursor && previous
            ? [...previous.groups, ...next.groups.filter(({ id }) => !previous.groups.some((group) => group.id === id))]
            : next.groups,
        }));
      } catch {
        if (current) setFailed(true);
      } finally {
        if (current) setLoading(false);
      }
    }, activeCursor ? 0 : 160);
    return () => { current = false; window.clearTimeout(timer); };
  }, [orgId, contextRevision, query, activeCursor, attempt, canRequest]);

  const groups = (page?.groups ?? []).map((group): ShareRow => ({
    subject: { type: "group", id: group.id },
    name: group.name,
    detail: groupDetail(group.memberCount),
    role: "viewer",
    canApprove: false,
  }));
  const matches = [...people, ...groups];
  return (
    <div className="max-h-48 overflow-y-auto rounded-md border border-hairline" role="region" aria-label="People and groups matching the search">
      {matches.length > 0 && <ul className="divide-y divide-hairline">
        {matches.map((row) => {
          const added = shared.has(shareRowKey(row));
          return <li key={shareRowKey(row)}>
            <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left outline-none hover:bg-well focus-visible:bg-well focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:text-muted-foreground" disabled={added} onClick={() => onSelect(row)}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{row.name}</span>
                {row.detail && <span className="block truncate text-muted-foreground">{row.detail}</span>}
              </span>
              {added && <span>Already added</span>}
            </button>
          </li>;
        })}
      </ul>}
      {loading && <p className="px-3 py-2 text-muted-foreground" role="status">Searching groups…</p>}
      {failed && <div className="flex items-center justify-between gap-2 px-3 py-2" role="alert">
        Could not load groups.
        <Button size="sm" variant="outline" onClick={() => { setFailed(false); setLoading(true); setAttempt((count) => count + 1); }}>Retry search</Button>
      </div>}
      {!loading && !failed && page?.nextCursor && <Button size="sm" variant="ghost" className="m-1" onClick={() => { setLoading(true); setPagination({ query, cursor: page.nextCursor }); }}>More groups</Button>}
      {!loading && !failed && matches.length === 0 && <p className="px-3 py-2 text-muted-foreground">
        No one matches the search. You can add members and groups of {organization}.
      </p>}
    </div>
  );
}
