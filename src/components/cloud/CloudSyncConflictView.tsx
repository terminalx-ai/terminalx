import { useEffect, useMemo, useState } from "react";
import { TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { CloudSyncConflict, CloudSyncConflictChoice } from "@/lib/api";
import { applyCloudConflictChoices, loadCloudConflictPreview, type CloudSyncConflictPreview } from "@/lib/cloudMirror";
import { cn } from "@/lib/cn";
import { thisComputer } from "@/lib/platform";

export interface DiffRow {
  kind: "context" | "removed" | "added";
  cloudLine: number | null;
  localLine: number | null;
  text: string;
}

/** Compute a clean line-by-line LCS diff between the cloud and local versions. */
export function computeLineDiff(cloudText: string, localText: string): DiffRow[] {
  const split = (text: string) => {
    if (!text) return [];
    const raw = text.split(/\r?\n/);
    if (raw[raw.length - 1] === "") raw.pop();
    return raw;
  };
  const a = split(cloudText);
  const b = split(localText);
  // Guard pathological huge files with a simple block fallback.
  if (a.length * b.length > 200_000) {
    return [
      ...a.map((text, idx): DiffRow => ({ kind: "removed", cloudLine: idx + 1, localLine: null, text })),
      ...b.map((text, idx): DiffRow => ({ kind: "added", cloudLine: null, localLine: idx + 1, text })),
    ];
  }
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ kind: "context", cloudLine: i + 1, localLine: j + 1, text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ kind: "removed", cloudLine: i + 1, localLine: null, text: a[i] });
      i++;
    } else {
      rows.push({ kind: "added", cloudLine: null, localLine: j + 1, text: b[j] });
      j++;
    }
  }
  while (i < n) {
    rows.push({ kind: "removed", cloudLine: i + 1, localLine: null, text: a[i] });
    i++;
  }
  while (j < m) {
    rows.push({ kind: "added", cloudLine: null, localLine: j + 1, text: b[j] });
    j++;
  }
  return rows;
}

export function conflictKindLabel(kind: CloudSyncConflict["kind"]): string {
  switch (kind) {
    case "deleted-in-cloud-edited-here":
      return "Deleted in the cloud, edited here";
    case "edited-in-cloud-deleted-here":
      return "Edited in the cloud, deleted here";
    case "in-the-way":
      return "Created in both places";
    case "modified-both":
    default:
      return "Changed in both places";
  }
}

/**
 * Conflict resolution view for two-way cloud↔local sync (PRO-143):
 * lists every conflicted file, shows a per-file diff of cloud vs local, lets
 * the user pick "Keep local", "Keep cloud", or "Keep both" (saving cloud copy
 * as `.cloud`), defer with "Later", or apply all selected choices at once.
 */
export function CloudSyncConflictView({
  orgId,
  workspaceId,
  conflicts,
  onClose,
}: {
  orgId: string;
  workspaceId: string;
  conflicts: CloudSyncConflict[];
  onClose: () => void;
}) {
  const [selectedPath, setSelectedPath] = useState<string>(conflicts[0]?.path ?? "");
  const [choices, setChoices] = useState<Record<string, CloudSyncConflictChoice>>({});
  const [previews, setPreviews] = useState<Record<string, CloudSyncConflictPreview>>({});
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const active = useMemo(
    () => conflicts.find((item) => item.path === selectedPath) ?? conflicts[0] ?? null,
    [conflicts, selectedPath],
  );

  useEffect(() => {
    if (!active) return;
    if (active.path !== selectedPath) setSelectedPath(active.path);
    if (previews[active.path]) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadCloudConflictPreview({ orgId, workspaceId }, active)
      .then((preview) => {
        if (!cancelled) setPreviews((prev) => ({ ...prev, [active.path]: preview }));
      })
      .catch((failure) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, orgId, workspaceId, previews, selectedPath]);

  const activePreview = active ? previews[active.path] : undefined;
  const diffRows = useMemo(() => {
    if (!activePreview) return [];
    if (activePreview.local.binary || activePreview.cloud.binary) return [];
    return computeLineDiff(activePreview.cloud.text ?? "", activePreview.local.text ?? "");
  }, [activePreview]);

  const activeChoices = useMemo(() => {
    const valid = new Set(conflicts.map((item) => item.path));
    return Object.fromEntries(Object.entries(choices).filter(([path]) => valid.has(path))) as Record<string, CloudSyncConflictChoice>;
  }, [choices, conflicts]);

  const chosenCount = Object.keys(activeChoices).length;
  const heading = conflicts.length === 1 ? "1 file changed in both places" : `${conflicts.length} files changed in both places`;

  const pick = (path: string, choice: CloudSyncConflictChoice) => {
    setChoices((prev) => ({ ...prev, [path]: choice }));
  };

  const apply = async () => {
    if (chosenCount === 0 || applying) return;
    setApplying(true);
    setError(null);
    try {
      const result = await applyCloudConflictChoices({ orgId, workspaceId }, activeChoices);
      if (result.remaining.length === 0) onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setApplying(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent width="max-w-[52rem]" className="flex max-h-[85vh] flex-col" data-testid="cloud-sync-conflict-view">
        <DialogHeader className="pr-6">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
            <span>{heading}</span>
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Sync to {thisComputer} paused for these files · everything else is in sync
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-cols-[15rem_minmax(0,1fr)] gap-3 overflow-hidden">
          <div className="flex min-h-0 flex-col gap-1 overflow-y-auto border-r border-hairline pr-2" role="listbox" aria-label="Conflicted files">
            {conflicts.map((conflict) => {
              const chosen = activeChoices[conflict.path];
              const isSelected = active?.path === conflict.path;
              return (
                <button
                  key={conflict.path}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => setSelectedPath(conflict.path)}
                  className={cn(
                    "flex flex-col items-start gap-0.5 rounded-md px-2.5 py-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    isSelected ? "bg-veil-raised text-foreground" : "text-muted-foreground hover:bg-well/40 hover:text-foreground",
                  )}
                  data-testid={`conflict-file-${conflict.path}`}
                >
                  <span className="w-full truncate font-mono text-2xs text-foreground">{conflict.path}</span>
                  <span className="text-2xs text-muted-foreground">{conflictKindLabel(conflict.kind)}</span>
                  {chosen && (
                    <span className="rounded bg-well px-1.5 py-0.5 text-2xs text-foreground hairline">
                      {chosen === "keep-local" ? "Keep local" : chosen === "keep-cloud" ? "Keep cloud" : "Keep both"}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
            {active ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-2">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-foreground">{active.path}</div>
                    <div className="text-2xs text-muted-foreground">{conflictKindLabel(active.kind)}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`Resolution for ${active.path}`}>
                    {(
                      [
                        { id: "keep-local", label: "Keep local" },
                        { id: "keep-cloud", label: "Keep cloud" },
                        { id: "keep-both", label: "Keep both" },
                      ] as const
                    ).map((option) => (
                      <Button
                        key={option.id}
                        type="button"
                        size="xs"
                        variant={activeChoices[active.path] === option.id ? "default" : "outline"}
                        aria-pressed={activeChoices[active.path] === option.id}
                        disabled={applying}
                        onClick={() => pick(active.path, option.id)}
                      >
                        {option.label}
                      </Button>
                    ))}
                  </div>
                </div>

                {activeChoices[active.path] === "keep-both" && (
                  <p className="text-2xs text-muted-foreground" data-testid="conflict-keep-both-note">
                    Keeps your local file at <span className="font-mono">{active.path}</span> and saves the cloud copy beside it as{" "}
                    <span className="font-mono">{active.path}.cloud</span>.
                  </p>
                )}

                <div className="min-h-0 flex-1 overflow-auto rounded-md border border-hairline bg-well/30" data-testid="conflict-diff-pane">
                  {loading && !activePreview ? (
                    <div className="flex h-32 items-center justify-center gap-2 text-xs text-muted-foreground">
                      <ProcessingMark tone="current" decorative className="size-3.5" /> Loading diff…
                    </div>
                  ) : activePreview?.local.binary || activePreview?.cloud.binary ? (
                    <div className="p-3 text-xs text-muted-foreground">
                      Binary file changed in both places (local {activePreview.local.size} bytes, cloud {activePreview.cloud.size} bytes). Choose which version to keep.
                    </div>
                  ) : active.kind === "deleted-in-cloud-edited-here" ? (
                    <div className="space-y-2 p-3">
                      <p className="text-xs text-warning">Deleted in the cloud, edited here. Local content:</p>
                      <pre className="whitespace-pre-wrap break-all font-mono text-2xs text-foreground">{activePreview?.local.text ?? ""}</pre>
                    </div>
                  ) : (
                    <div className="py-1 font-mono text-2xs leading-5">
                      <div className="flex items-center justify-between border-b border-hairline px-3 py-1 font-sans text-2xs text-muted-foreground">
                        <span>- Cloud version</span>
                        <span>+ Local version</span>
                      </div>
                      {diffRows.length === 0 ? (
                        <p className="p-3 font-sans text-xs text-muted-foreground">Both versions are currently identical.</p>
                      ) : (
                        diffRows.map((row, index) => (
                          <div
                            key={index}
                            className={cn(
                              "flex px-2",
                              row.kind === "removed" && "bg-destructive/10 text-destructive",
                              row.kind === "added" && "bg-add/10 text-add",
                              row.kind === "context" && "text-muted-foreground",
                            )}
                          >
                            <span className="w-8 shrink-0 select-none pr-2 text-right text-faint tabular-nums">{row.cloudLine ?? ""}</span>
                            <span className="w-8 shrink-0 select-none pr-2 text-right text-faint tabular-nums">{row.localLine ?? ""}</span>
                            <span className="w-4 shrink-0 select-none">{row.kind === "removed" ? "-" : row.kind === "added" ? "+" : " "}</span>
                            <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{row.text || " "}</span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>

        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" disabled={applying} onClick={onClose}>
            Later
          </Button>
          <Button type="button" size="sm" disabled={chosenCount === 0 || applying} onClick={() => void apply()}>
            {applying ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
            {`Apply ${chosenCount} ${chosenCount === 1 ? "choice" : "choices"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
