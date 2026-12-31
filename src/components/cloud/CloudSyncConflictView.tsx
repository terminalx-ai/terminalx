import { useEffect, useMemo, useState } from "react";
import { TriangleAlert } from "@/icons";
import { DiffPane } from "@/components/changes/DiffPane";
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

export function formatConflictSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function conflictKindLabel(kind: CloudSyncConflict["kind"]): string {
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

function isDeletionConflict(kind: CloudSyncConflict["kind"]): boolean {
  return kind === "deleted-in-cloud-edited-here" || kind === "edited-in-cloud-deleted-here";
}

function previewKey(conflict: CloudSyncConflict): string {
  return `${conflict.path}:${conflict.localEtag ?? ""}:${conflict.cloudEtag ?? ""}`;
}

function resolutionOptions(kind: CloudSyncConflict["kind"]): readonly { id: CloudSyncConflictChoice; label: string }[] {
  if (kind === "deleted-in-cloud-edited-here") {
    return [
      { id: "keep-local", label: "Keep local" },
      { id: "keep-cloud", label: "Delete local" },
    ];
  }
  if (kind === "edited-in-cloud-deleted-here") {
    return [
      { id: "keep-local", label: "Delete in cloud" },
      { id: "keep-cloud", label: "Keep cloud" },
    ];
  }
  return [
    { id: "keep-local", label: "Keep local" },
    { id: "keep-cloud", label: "Keep cloud" },
    { id: "keep-both", label: "Keep both" },
  ];
}

function choiceLabel(kind: CloudSyncConflict["kind"], choice: CloudSyncConflictChoice): string {
  return resolutionOptions(kind).find((option) => option.id === choice)?.label ?? choice;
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
  const [diffMode, setDiffMode] = useState<"unified" | "split">("unified");
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const active = useMemo(
    () => conflicts.find((item) => item.path === selectedPath) ?? conflicts[0] ?? null,
    [conflicts, selectedPath],
  );
  const activeKey = active ? previewKey(active) : null;

  useEffect(() => {
    if (!active || !activeKey) {
      setLoading(false);
      return;
    }
    if (active.path !== selectedPath) setSelectedPath(active.path);
    if (previews[activeKey]) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadCloudConflictPreview({ orgId, workspaceId }, active)
      .then((preview) => {
        if (!cancelled) setPreviews((prev) => ({ ...prev, [activeKey]: preview }));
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
  }, [active, activeKey, orgId, workspaceId, previews, selectedPath]);

  const activePreview = activeKey ? previews[activeKey] : undefined;
  const versionsIdentical = Boolean(
    activePreview &&
      !activePreview.local.binary &&
      !activePreview.cloud.binary &&
      (activePreview.cloud.text ?? "") === (activePreview.local.text ?? ""),
  );

  const activeChoices = useMemo(() => {
    const byPath = new Map(conflicts.map((item) => [item.path, item]));
    return Object.fromEntries(
      Object.entries(choices).filter(([path, choice]) => {
        const conflict = byPath.get(path);
        if (!conflict) return false;
        if (choice === "keep-both" && isDeletionConflict(conflict.kind)) return false;
        return true;
      }),
    ) as Record<string, CloudSyncConflictChoice>;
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
          <DialogTitle className="flex items-center gap-2 text-heading">
            <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
            <span>{heading}</span>
          </DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">
            Sync to {thisComputer} paused for these files · everything else is in sync
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-cols-[15rem_minmax(0,1fr)] gap-3 overflow-hidden">
          <div className="flex min-h-0 flex-col gap-1 overflow-y-auto border-r border-hairline pr-2" role="listbox" aria-label="Conflicted files">
            {conflicts.length > 1 && (
              <div className="mb-1 flex items-center gap-1 border-b border-hairline pb-1.5" data-testid="conflict-bulk-actions">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="flex-1"
                  onClick={() => {
                    const next: Record<string, CloudSyncConflictChoice> = {};
                    for (const c of conflicts) next[c.path] = "keep-local";
                    setChoices(next);
                  }}
                >
                  All local
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="flex-1"
                  onClick={() => {
                    const next: Record<string, CloudSyncConflictChoice> = {};
                    for (const c of conflicts) next[c.path] = "keep-cloud";
                    setChoices(next);
                  }}
                >
                  All cloud
                </Button>
              </div>
            )}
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
                    "flex flex-col items-start gap-0.5 rounded-md px-2.5 py-2 text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    isSelected ? "bg-veil-raised text-foreground" : "text-muted-foreground hover:bg-well/40 hover:text-foreground",
                  )}
                  data-testid={`conflict-file-${conflict.path}`}
                >
                  <span className="w-full truncate font-mono text-code text-foreground">{conflict.path}</span>
                  <span className="text-support text-muted-foreground">{conflictKindLabel(conflict.kind)}</span>
                  {chosen && (
                    <span className="tx-quiet rounded px-1.5 py-0.5 text-body text-foreground">
                      {choiceLabel(conflict.kind, chosen)}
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
                    <div className="truncate font-mono text-code text-foreground">{active.path}</div>
                    <div className="text-support text-muted-foreground">{conflictKindLabel(active.kind)}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`Resolution for ${active.path}`}>
                    {resolutionOptions(active.kind).map((option) => (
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

                {activeChoices[active.path] === "keep-both" && !isDeletionConflict(active.kind) && (
                  <p className="text-support text-muted-foreground" data-testid="conflict-keep-both-note">
                    Keeps your local file at <span className="font-mono">{active.path}</span> and saves the cloud copy beside it as{" "}
                    <span className="font-mono">{active.path}.cloud</span>.
                  </p>
                )}

                <div className="tx-quiet flex min-h-0 flex-1 flex-col overflow-auto rounded-md" data-testid="conflict-diff-pane">
                  {loading && !activePreview ? (
                    <div className="tx-late flex h-32 items-center justify-center gap-2 text-support text-muted-foreground">
                      <ProcessingMark tone="current" decorative className="size-3.5" /> Loading diff…
                    </div>
                  ) : activePreview?.local.binary || activePreview?.cloud.binary ? (
                    <div className="p-3 text-support text-muted-foreground">
                      Binary file changed in both places (local {formatConflictSize(activePreview.local.size)}, cloud {formatConflictSize(activePreview.cloud.size)}). Choose which version to keep.
                    </div>
                  ) : active.kind === "deleted-in-cloud-edited-here" ? (
                    <div className="space-y-2 p-3">
                      <p className="text-body text-warning">Deleted in the cloud, edited here. Local content:</p>
                      <pre className="whitespace-pre-wrap break-all font-mono text-code text-foreground">{activePreview?.local.text ?? ""}</pre>
                    </div>
                  ) : active.kind === "edited-in-cloud-deleted-here" ? (
                    <div className="space-y-2 p-3">
                      <p className="text-body text-warning">Edited in the cloud, deleted here. Cloud content:</p>
                      <pre className="whitespace-pre-wrap break-all font-mono text-code text-foreground">{activePreview?.cloud.text ?? ""}</pre>
                    </div>
                  ) : (
                    <div className="flex min-h-0 flex-1 flex-col">
                      <div className="flex items-center justify-between gap-2 border-b border-hairline px-3 py-1 font-sans text-support text-muted-foreground">
                        <div className="flex items-center gap-3">
                          <span>- Cloud version</span>
                          <span>+ Local version</span>
                        </div>
                        <div className="flex items-center gap-1" role="group" aria-label="Diff view mode">
                          <Button
                            type="button"
                            size="xs"
                            variant={diffMode === "unified" ? "secondary" : "ghost"}
                            aria-pressed={diffMode === "unified"}
                            onClick={() => setDiffMode("unified")}
                          >
                            Unified
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant={diffMode === "split" ? "secondary" : "ghost"}
                            aria-pressed={diffMode === "split"}
                            onClick={() => setDiffMode("split")}
                          >
                            Split
                          </Button>
                        </div>
                      </div>
                      {versionsIdentical ? (
                        <p className="p-3 font-sans text-support text-muted-foreground">Both versions are currently identical.</p>
                      ) : activePreview ? (
                        <div className="flex min-h-0 flex-1 flex-col">
                          <DiffPane
                            path={active.path}
                            before={activePreview.cloud.text ?? ""}
                            after={activePreview.local.text ?? ""}
                            mode={diffMode}
                          />
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>

        {error && (
          <p role="alert" className="text-body text-destructive">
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
