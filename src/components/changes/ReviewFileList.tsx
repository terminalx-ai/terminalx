import { useRef, useState } from "react";
import { Check, ListFilter } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { Checkbox } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";
import { useViewedChanges } from "@/lib/viewedChanges";
import type { ChangedFile } from "@/types/session";
import { FileList } from "./FileList";
import type { MergeGroup } from "./MergeInProgress";

/** Shared review controls for workspace, turn, commit and uncommitted files. */
export function ReviewFileList({ workspace, base, files, groups, selected, onSelect, empty, trailing, loading = false }: {
  workspace: string;
  /** The diff base, so each row can count the review comments made against it. */
  base?: string;
  files: ChangedFile[];
  groups?: MergeGroup[] | null;
  selected: string | null;
  onSelect: (path: string) => void;
  empty: string;
  /** Row actions such as Discard: shown when the row is hovered or focused. */
  trailing?: (file: ChangedFile) => React.ReactNode;
  /** A refresh is reading the list again. */
  loading?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const filterField = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<"flat" | "folders">("flat");
  const reducedMotion = useReducedMotion();
  const viewed = useViewedChanges(workspace);
  const query = filter.trim().toLocaleLowerCase();
  const matches = (file: ChangedFile) => !query || file.path.toLocaleLowerCase().includes(query) || !!file.oldPath?.toLocaleLowerCase().includes(query);
  const visible = files.filter(matches);
  const count = files.filter((file) => viewed.status(file).viewed).length;
  // Once reading has begun, the way on: the first file not viewed yet, after the one that is open.
  const at = files.findIndex((file) => file.path === selected);
  const waiting = [...files.slice(at + 1), ...files.slice(0, at + 1)].filter((file) => file.blobHash && file.path !== selected && !viewed.status(file).viewed);
  const next = count > 0 ? waiting[0] : undefined;
  const allViewed = files.length > 0 && count === files.length;
  // An empty list is only its empty state: no filter, view toggle or "0 of 0 viewed" over nothing.
  if (!files.length) return <FileList files={[]} selected={null} onSelect={onSelect} empty={empty} />;
  const list = (items: ChangedFile[]) => <FileList base={base} files={items} folders={view === "folders"} expandAll={!!query}
    selected={selected} onSelect={onSelect} empty={query ? "No files match this filter." : empty}
    leading={(file) => {
      const status = viewed.status(file);
      // Once anything is marked the boxes stay, so progress reads down the list; before that they come with the pointer.
      return <Checkbox label={`Viewed ${file.path}`} checked={status.viewed} disabled={!file.blobHash} onChange={(on) => viewed.set(file, on)}
        title={!file.blobHash ? "Viewed marks require file identities from the workspace. Update its runtime and reconnect." : "Viewed"}
        className={cn(count === 0 && !status.changed && "opacity-0 focus-within:opacity-100 group-hover:opacity-100")} />;
    }}
    trailing={(file) => {
      const status = viewed.status(file);
      if (!status.changed) return null;
      return <div className="flex shrink-0 items-center gap-1 pr-1">
        <span title="Changed since viewed" className="whitespace-nowrap text-dense text-warning" aria-label={`Changed since viewed: ${file.path}`}>Changed</span>
      </div>;
    }}
    overlayTrailing={trailing ? (file) => trailing(file) : undefined} />;
  return <>
    <div className="sticky top-0 z-10 bg-popover text-dense">
      <div className="flex h-9 min-w-0 items-center gap-2 border-b border-hairline px-3 text-muted-foreground">
        <span className="min-w-0 truncate font-medium tabular-nums text-foreground/90">{allViewed && <Check aria-hidden className="me-1 inline size-3.5 text-success" />}{count} of {files.length} viewed{query && ` · ${visible.length} matching`}</span>
        <div role="progressbar" aria-label="Files viewed" aria-valuemin={0} aria-valuemax={files.length} aria-valuenow={count} className="h-1 min-w-6 flex-1 overflow-hidden rounded-full bg-veil-strong">
          <div className={cn("h-full rounded-full", !reducedMotion && "transition-[width,background-color] duration-200", allViewed ? "bg-success" : "bg-foreground")} style={{ width: `${files.length ? (count / files.length) * 100 : 0}%` }} />
        </div>
        {loading && <span aria-hidden className="text-faint">…</span>}
        {next && <Button size="xs" variant="ghost" className="shrink-0" title={next.path} onClick={() => onSelect(next.path)}>Next file</Button>}
        <DropdownMenu>
          <WithTooltip label="List options">
            <DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label="List options" className="shrink-0"><ListFilter /></Button></DropdownMenuTrigger>
          </WithTooltip>
          <DropdownMenuContent align="end" onCloseAutoFocus={(event) => { if (filterField.current) { event.preventDefault(); filterField.current.focus(); } }}>
            <DropdownMenuItem onSelect={() => { if (filtering) setFilter(""); setFiltering(!filtering); }}>{filtering || query ? "Stop filtering" : "Filter files…"}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={view} onValueChange={(next) => setView(next as "flat" | "folders")}>
              <DropdownMenuRadioItem value="flat">Flat list</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="folders">By folder</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {(filtering || query) && <div className="border-b border-hairline bg-background px-3 py-1.5">
        <input ref={filterField} type="search" autoFocus aria-label="Filter changed files" placeholder="Filter files…" value={filter} onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") { setFilter(""); setFiltering(false); } }}
          className="h-7 w-full rounded-md border border-hairline bg-well px-2.5 text-dense text-foreground placeholder:text-faint outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30" />
      </div>}
    </div>
    {groups?.length && visible.length ? groups.map((group) => {
      const matching = group.files.filter(matches);
      return matching.length > 0 && <section key={group.key} aria-label={group.title}>
        <h3 className="px-3 pt-2 text-dense font-medium text-muted-foreground">{group.title} · {matching.length}</h3>{list(matching)}
      </section>;
    }) : list(visible)}
  </>;
}
