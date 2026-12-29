import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Fold } from "@/components/ui/Fold";
import { Notice, StateWord, type Tone } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { skillsSync } from "@/lib/skillsSync";
import type { SkillLockEntryStatus, SkillsLockStatus, SkillSyncState } from "@/types/skills";

export interface SkillsSyncBannerProps {
  projectPath: string | null;
  refreshKey?: number;
  onSynced?: () => void;
}

/** Whether the skills a project's `skills-lock.json` names are in place. `npx skills` runs only on a person's press. */
export function SkillsSyncBanner({ projectPath, refreshKey = 0, onSynced }: SkillsSyncBannerProps) {
  const [status, setStatus] = useState<SkillsLockStatus | null>(null);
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

  const waiting = status.missingCount + status.driftedCount;
  const counts = [
    status.syncedCount > 0 && `${status.syncedCount} in place`,
    status.missingCount > 0 && `${status.missingCount} missing`,
    status.driftedCount > 0 && `${status.driftedCount} changed`,
  ].filter(Boolean).join(", ");
  const list = status.skills.length > 0 && (
    <Fold className="mt-1" label={counts ? `Skills this project asks for: ${counts}` : "Skills this project asks for"}>
      <ul className="flex flex-col gap-2 py-2">{status.skills.map((entry) => <LockedSkillRow key={entry.name} entry={entry} />)}</ul>
    </Fold>
  );

  return (
    <div data-testid="skills-sync-banner" className="mb-6">
      {status.parseError ? (
        <Notice tone="failed" title="Couldn’t read skills-lock.json">{status.parseError}</Notice>
      ) : (
        <Notice
          tone={needsSync ? "attention" : "neutral"}
          title={needsSync ? `${waiting} of this project’s skills ${waiting === 1 ? "is" : "are"} missing or changed` : status.total > 0 ? "This project’s skills are all in place" : "This project asks for no skills"}
          action={canSync && <Button size="sm" variant={needsSync ? "secondary" : "ghost"} busy={syncing} onClick={() => void handleSync()}>{needsSync ? "Sync skills" : "Sync again"}</Button>}
        >
          {needsSync && <p>Its skills-lock.json names them. Syncing runs npx skills in this project, and only when you press it.</p>}
          {status.trustRequired && <p className="text-warning">Trust this project’s configuration to have new worktrees synced by themselves.</p>}
          {status.autoSyncEnabled && !status.trustRequired && <p>New worktrees are synced by themselves.</p>}
          {syncError && <p role="alert" className="mt-1 break-words text-destructive">{syncError}</p>}
          {syncNote && !syncError && <p role="status">{syncNote}</p>}
          {list}
        </Notice>
      )}
    </div>
  );
}

const STATE: Record<SkillSyncState, { label: string; tone: Tone }> = {
  synced: { label: "In place", tone: "done" },
  missing: { label: "Missing", tone: "attention" },
  drifted: { label: "Changed", tone: "attention" },
};

function LockedSkillRow({ entry }: { entry: SkillLockEntryStatus }) {
  const facts = [entry.installedScope && (entry.installedScope === "repo" ? "in the project" : "yours"), entry.version && `v${entry.version}`, entry.reason ?? entry.source].filter(Boolean).join(" · ");
  return (
    <li className="flex items-baseline justify-between gap-3">
      <span className="min-w-0"><span className="font-mono text-foreground">{entry.name}</span>{facts && <span className="block truncate text-faint" title={facts}>{facts}</span>}</span>
      <StateWord tone={STATE[entry.status].tone}>{STATE[entry.status].label}</StateWord>
    </li>
  );
}
