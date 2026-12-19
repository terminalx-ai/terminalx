import { useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Download, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import { skillsSync } from "@/lib/skillsSync";
import type { SkillLockEntryStatus, SkillsLockStatus, SkillSyncState } from "@/types/skills";

const STATUS_BADGE: Record<SkillSyncState, { label: string; className: string }> = {
  synced: {
    label: "Synced",
    className: "text-add ring-add/30 bg-add/10",
  },
  missing: {
    label: "Missing",
    className: "text-warning ring-warning/30 bg-warning/10",
  },
  drifted: {
    label: "Drifted",
    className: "text-destructive ring-destructive/30 bg-destructive/10",
  },
};

export interface SkillsSyncBannerProps {
  projectPath: string | null;
  refreshKey?: number;
  onSynced?: () => void;
}

/**
 * Surfaces detected `skills-lock.json` skills (synced / missing / drifted) for
 * the active project and provides an explicit opt-in `npx skills` sync trigger.
 */
export function SkillsSyncBanner({ projectPath, refreshKey = 0, onSynced }: SkillsSyncBannerProps) {
  const [status, setStatus] = useState<SkillsLockStatus | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);

  useEffect(() => {
    if (!projectPath) {
      setStatus(null);
      return;
    }
    let live = true;
    setSyncError(null);
    void Promise.resolve(skillsSync.status(projectPath))
      .then((next) => {
        if (!live) return;
        if (!next || typeof next !== "object" || !next.lockfileExists) {
          setStatus(null);
          return;
        }
        setStatus(next);
        if (next.missingCount > 0 || next.driftedCount > 0 || !!next.parseError) {
          setExpanded(true);
        }
      })
      .catch(() => {
        if (live) setStatus(null);
      });
    return () => {
      live = false;
    };
  }, [projectPath, refreshKey]);

  if (!projectPath || !status || !status.lockfileExists) {
    return null;
  }

  const needsSync = status.missingCount > 0 || status.driftedCount > 0;
  const canSync = !status.parseError && status.total > 0;

  const handleSync = async () => {
    if (syncing || !canSync) return;
    setSyncing(true);
    setSyncError(null);
    setSyncNote(null);
    try {
      const result = await skillsSync.sync(projectPath, status.recommendedSubcommand);
      if (result.status && result.status.lockfileExists) {
        setStatus(result.status);
      }
      if (result.ok) {
        setSyncNote(`Ran ${result.command}`);
        onSynced?.();
      } else {
        const detail = result.stderr.trim() || result.stdout.trim() || `Exited with code ${result.exitCode ?? "unknown"}`;
        setSyncError(`${result.command} failed: ${detail}`);
      }
    } catch (cause) {
      setSyncError(errorMessage(cause));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <section
      aria-label="Repository skills lockfile"
      data-testid="skills-sync-banner"
      className="flex flex-col gap-3 rounded-2xl border border-hairline bg-veil-card/60 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((open) => !open)}
              className="-ml-1 inline-flex items-center gap-1.5 rounded-lg px-1 py-0.5 text-left text-xs font-semibold text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {expanded ? (
                <ChevronDown aria-hidden className="size-3.5 text-faint" />
              ) : (
                <ChevronRight aria-hidden className="size-3.5 text-faint" />
              )}
              <span className="font-mono">skills-lock.json</span>
            </button>
            {!status.parseError && (
              <div className="flex flex-wrap items-center gap-1.5 text-2xs tabular-nums">
                {status.syncedCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-add/10 px-2 py-0.5 font-medium text-add ring-1 ring-inset ring-add/30">
                    <Check aria-hidden className="size-3" />
                    {status.syncedCount} synced
                  </span>
                )}
                {status.missingCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 font-medium text-warning ring-1 ring-inset ring-warning/30">
                    <AlertTriangle aria-hidden className="size-3" />
                    {status.missingCount} missing
                  </span>
                )}
                {status.driftedCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 font-medium text-destructive ring-1 ring-inset ring-destructive/30">
                    <AlertTriangle aria-hidden className="size-3" />
                    {status.driftedCount} drifted
                  </span>
                )}
                {status.total === 0 && (
                  <span className="text-faint">No skills declared</span>
                )}
              </div>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {status.parseError
              ? "Could not parse repository skills lockfile."
              : needsSync
                ? "Some declared repository skills are missing or out of date. Sync is opt-in and runs npx skills in this repository."
                : "All declared repository skills are installed and match skills-lock.json."}
            {status.trustRequired && (
              <span className="ml-1 text-warning">
                Trust repository configuration to allow automatic worktree sync.
              </span>
            )}
            {status.autoSyncEnabled && !status.trustRequired && (
              <span className="ml-1 text-faint">Auto-sync on new worktrees enabled.</span>
            )}
          </p>
        </div>

        {canSync && (
          <Button
            size="xs"
            variant={needsSync ? "secondary" : "outline"}
            disabled={syncing}
            onClick={() => void handleSync()}
            className="shrink-0 rounded-full"
          >
            {syncing ? (
              <>
                <ProcessingMark tone="current" decorative className="size-3" />
                <span>Syncing…</span>
              </>
            ) : needsSync ? (
              <>
                <Download aria-hidden className="size-3" />
                <span>Sync skills</span>
              </>
            ) : (
              <>
                <RefreshCw aria-hidden className="size-3" />
                <span>Re-sync</span>
              </>
            )}
          </Button>
        )}
      </div>

      {status.parseError && (
        <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {status.parseError}
        </div>
      )}

      {syncError && (
        <div role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {syncError}
        </div>
      )}

      {syncNote && !syncError && (
        <div role="status" className="rounded-xl bg-add/10 px-3 py-2 text-xs text-add">
          {syncNote}
        </div>
      )}

      {expanded && !status.parseError && status.skills.length > 0 && (
        <ul className="flex flex-col divide-y divide-hairline rounded-xl border border-hairline bg-card/60">
          {status.skills.map((entry) => (
            <LockedSkillRow key={entry.name} entry={entry} />
          ))}
        </ul>
      )}
    </section>
  );
}

function LockedSkillRow({ entry }: { entry: SkillLockEntryStatus }) {
  const badge = STATUS_BADGE[entry.status];
  return (
    <li className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-mono text-xs font-medium text-foreground">{entry.name}</span>
          {entry.installedScope && (
            <span className="rounded-full bg-well px-1.5 py-0.5 text-2xs text-muted-foreground">
              {entry.installedScope === "repo" ? "Repo" : "Personal"}
            </span>
          )}
          {entry.version && (
            <span className="font-mono text-2xs text-faint">v{entry.version}</span>
          )}
        </div>
        {(entry.source || entry.reason) && (
          <p className="mt-0.5 truncate text-2xs text-faint" title={entry.reason ?? entry.source}>
            {entry.reason ? entry.reason : entry.source}
          </p>
        )}
      </div>
      <span
        className={cn(
          "shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium ring-1 ring-inset",
          badge.className,
        )}
      >
        {badge.label}
      </span>
    </li>
  );
}
