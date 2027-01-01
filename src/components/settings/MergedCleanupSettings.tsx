import { SettingsFold } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";
import { CONVERSATION_DELETION } from "@/lib/conversationRetention";
import { useCallback, useEffect, useMemo, useState } from "react";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Undo2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { MergedRemovalView } from "@terminalx/portable/workspace";
import { openWorkspaceRemove, openWorktreeCleanup } from "@/lib/dialogs";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { MERGED_GRACE_MINUTES, MERGED_STALE_GRACE_HOURS, errorMessage, mergedCleanup as native, type HeadBranchSetting, type MergedCleanupSettings as Settings } from "@/lib/api";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { useCloudConnectionsVersion } from "@/lib/cloudConnections";
import {
  bootMergedCleanup,
  branchOutcome,
  cloudMergedTargets,
  dismissMergedNotice,
  isStaleNoPr,
  mergedCleanupOn,
  mergedRecords,
  LOCAL_HOST,
  restoreMergedRemoval,
  saveMergedCleanupSettings,
  statusKey,
  useMergedCleanup,
  type HostRecords,
} from "@/lib/mergedCleanup";
import { useSessionStore } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";

/** How many removals are listed before "Show all". */
const LISTED = 10;

type Choice = "default" | "on" | "off";

function staleHourLabel(hours: number): string {
  if (hours === 1) return "1 hour";
  if (hours < 24) return `${hours} hours`;
  const days = hours / 24;
  return days === 1 ? "1 day" : `${days} days`;
}

function when(iso: string): string {
  const ago = relativeTime(iso);
  if (ago === "now") return "just now";
  return /^\d+[mhd]$/.test(ago) ? `${ago} ago` : `on ${ago}`;
}

/**
 * GitHub's own "Automatically delete head branches" for a project's
 * repository. It covers the remote branch of a pull request merged while
 * TerminalX is closed, so it is offered here, to a reader who administers
 * the repository. Nothing is shown when GitHub cannot be asked.
 */
function HeadBranchOffer({ projectPath }: { projectPath: string }) {
  const [setting, setSetting] = useState<HeadBranchSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSetting(null);
    native
      .headBranchSetting(projectPath)
      .then((found) => !cancelled && setSetting(found))
      // No `gh`, not signed in, or not on GitHub: there is nothing to offer.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectPath]);
  if (!setting) return null;
  if (setting.enabled) return <p className="text-support leading-relaxed text-muted-foreground">GitHub deletes the merged branches of {setting.repository} itself.</p>;
  if (!setting.admin || setting.enabled === null) return null;
  const enable = () => {
    setBusy(true);
    setError(null);
    native
      .enableHeadBranchDeletion(projectPath)
      .then(setSetting)
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-support leading-relaxed text-muted-foreground">
      <span className="min-w-0 flex-1 basis-[16rem]">
        GitHub can delete the merged branches of {setting.repository} itself. That also covers pull requests merged while TerminalX is not running.
      </span>
      <Button size="xs" variant="outline" disabled={busy} onClick={enable}>
        {busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} Turn on “Automatically delete head branches”
      </Button>
      {error ? (
        <span role="alert" className="basis-full text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function ProjectChoice({
  settings,
  name,
  where,
  storedAs,
  note,
  problem,
  disabled,
  onChoose,
  children,
}: {
  settings: Settings;
  name: string;
  /** Its path, or what kind of place it is. */
  where: string;
  storedAs: string;
  note?: string | null;
  /** Why nothing in it can go right now. */
  problem?: string | null;
  disabled: boolean;
  onChoose: (key: string, enabled: boolean | null) => void;
  children?: React.ReactNode;
}) {
  const own = settings.projects[storedAs];
  const choice: Choice = own === undefined ? "default" : own ? "on" : "off";
  return (
    <li className="flex flex-col gap-1.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-[12rem]">
          <div className="truncate text-body font-medium text-foreground">{name}</div>
          <div className="truncate font-mono text-code text-faint">{where}</div>
        </div>
        <Segmented<Choice>
          aria-label={`Delete merged workspaces of ${name}`}
          disabled={disabled}
          value={choice}
          onChange={(next) => onChoose(storedAs, next === "default" ? null : next === "on")}
          options={[
            { value: "default", label: `Default (${settings.enabled ? "on" : "off"})` },
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ]}
        />
      </div>
      {note ? <p className="text-support leading-relaxed text-muted-foreground">{note}</p> : null}
      {problem ? <p className="text-body leading-relaxed text-warning">{problem}</p> : null}
      {children}
    </li>
  );
}

/** What was removed, newest first, each with Restore while it can still be brought back. */
function RemovedList({ changes }: { changes: number }) {
  const [hosts, setHosts] = useState<HostRecords[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** What a restore said, by record: an error, or what it could not put back. */
  const [said, setSaid] = useState<Record<string, { text: string; failed: boolean }>>({});
  const [all, setAll] = useState(false);
  const load = useCallback(() => mergedRecords().then(setHosts, () => setHosts([])), []);
  useEffect(() => {
    void load();
  }, [load, changes]);

  const rows = useMemo(
    () =>
      (hosts ?? [])
        .flatMap((host) => (host.records ?? []).map((record) => ({ host, record })))
        .sort((a, b) => b.record.removedAt.localeCompare(a.record.removedAt)),
    [hosts],
  );
  const restore = (hostId: string, record: MergedRemovalView) => {
    setBusy(record.id);
    restoreMergedRemoval(hostId, record.id)
      .then((restored) => {
        dismissMergedNotice(record.id);
        setSaid((before) => ({ ...before, [record.id]: { text: restored.notes.join(" "), failed: false } }));
      })
      .catch((e: unknown) => setSaid((before) => ({ ...before, [record.id]: { text: errorMessage(e), failed: true } })))
      .finally(() => {
        setBusy(null);
        void load();
      });
  };

  return (
    <RegisteredSetting setting="storage.removed"><div data-testid="merged-cleanup-records">
      <h3 className="mb-2 text-body font-medium text-foreground">Removed automatically</h3>
      {hosts === null ? (
        <div className="tx-quiet overflow-hidden rounded-xl px-4 py-2">
          <p className="text-support text-muted-foreground">Looking…</p>
        </div>
      ) : null}
      {hosts !== null && rows.length === 0 ? (
        <div className="tx-quiet overflow-hidden rounded-xl px-4 py-2">
          <p className="text-support text-muted-foreground">Nothing has been removed yet.</p>
        </div>
      ) : null}
      {rows.length > 0 ? (
        <ul aria-label="Workspaces removed after their pull request merged" className="tx-quiet flex flex-col divide-y divide-hairline overflow-hidden rounded-xl">
          {(all ? rows : rows.slice(0, LISTED)).map(({ host, record }) => {
            const result = said[record.id];
            return (
              <li key={`${host.hostId}\n${record.id}`} className="flex items-start gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-body text-foreground">
                    {record.name}
                    {host.name ? ` · ${host.name}` : ""}
                  </span>
                  <span className="block truncate font-mono text-code text-faint" title={`${record.path}\n${record.commit}`}>
                    {record.branch} at {record.commit.slice(0, 7)}
                  </span>
                  <span className="block text-support text-muted-foreground">
                    {isStaleNoPr(record) ? (
                      <>Idle workspace (no pull request)</>
                    ) : (
                      <>
                        <button type="button" className="rounded-sm underline decoration-dotted underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40" onClick={() => void openExternalWebUrl(record.pr.url)}>
                          Pull request #{record.pr.number}
                        </button>{" "}
                        merged
                      </>
                    )}
                    ; removed {when(record.removedAt)}. {branchOutcome(record)}
                  </span>
                  {record.restoredAt ? (
                    <span className="block text-support text-muted-foreground">Brought back {when(record.restoredAt)}.</span>
                  ) : record.blocked ? (
                    <span className="block text-support text-muted-foreground">Cannot be brought back: {record.blocked}</span>
                  ) : null}
                  {result?.text ? (
                    <span role={result.failed ? "alert" : "status"} className={result.failed ? "block text-body text-destructive" : "block text-body text-foreground"}>
                      {result.text}
                    </span>
                  ) : null}
                </div>
                {!record.restoredAt && !record.blocked ? (
                  <Button size="xs" variant="outline" disabled={busy !== null} aria-label={`Restore ${record.name}`} onClick={() => restore(host.hostId, record)}>
                    {busy === record.id ? <ProcessingMark size="icon" tone="current" decorative /> : <Undo2 aria-hidden />} Restore
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {!all && rows.length > LISTED ? (
        <Button variant="ghost" size="xs" className="mt-1" onClick={() => setAll(true)}>
          Show all {rows.length}
        </Button>
      ) : null}
    </div></RegisteredSetting>
  );
}

/**
 * The setting that removes a workspace by itself once its pull request has
 * merged: the default, each project's own answer, the grace period, whether
 * conversations go too, and what has been removed so far.
 */
export function MergedCleanupSettings({ projectPath }: { projectPath?: string } = {}) {
  const { settings, ready, notices, unreadable, statuses } = useMergedCleanup();
  const store = useSessionStore();
  const catalog = useCloudCatalog();
  const connections = useCloudConnectionsVersion();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void bootMergedCleanup();
  }, []);

  const save = (patch: Parameters<typeof saveMergedCleanupSettings>[0]) => {
    setError(null);
    saveMergedCleanupSettings(patch).catch((e: unknown) => setError(errorMessage(e)));
  };
  const choose = (key: string, enabled: boolean | null) => save({ project: { key, enabled } });
  const projects = store.projects.filter((project) => project.kind !== "folder" && !project.archived);
  // The connections are part of what a cloud workspace can be told.
  const cloud = useMemo(() => cloudMergedTargets(catalog), [catalog, connections]);
  const anywhere = settings.enabled || Object.values(settings.projects).some(Boolean);
  // Read the list again when a pass removes something.
  const removals = notices.filter((notice) => notice.kind === "removed").length;
  /** Nothing in a project goes while GitHub cannot be asked about it: say so where it is turned on. */
  const unread = (reason: string | undefined) => (reason ? `Its pull requests could not be read: ${reason}` : null);
  const cloudUnread = (key: string) => Object.entries(unreadable).find(([entry]) => entry.startsWith(`${key}\n`))?.[1];

  const pausedArchives = Object.values(statuses)
    .filter((status) => status.hostId === LOCAL_HOST && status.archiveBlocked && (!projectPath || status.projectPath === projectPath))
    .map((status) => <div key={status.path} className="mt-3 rounded-lg bg-well p-3 text-body">
      <p className="font-medium">Archive cleanup paused: {status.name}</p>
      <p className="mt-1 text-muted-foreground">{status.detail}</p>
      <Button className="mt-2" size="xs" variant="outline" onClick={() => openWorkspaceRemove({ projectPath: status.projectPath, path: status.path, name: status.name, mode: "settle", archiveNotice: status.detail ?? undefined })}>Review removal</Button>
    </div>);

  const blockedKept = Object.values(statuses).filter(
    (status) =>
      status.phase === "kept" &&
      !status.archiveBlocked &&
      (!projectPath || (status.hostId === LOCAL_HOST && status.projectPath === projectPath)),
  );
  const blockedSection = blockedKept.length > 0 ? (
    <div data-testid="merged-cleanup-blocked">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-body font-medium text-foreground">Kept by automatic cleanup</h3>
        {!projectPath ? (
          <Button size="xs" variant="outline" onClick={() => openWorktreeCleanup()}>
            Clean up worktrees…
          </Button>
        ) : null}
      </div>
      <ul aria-label="Workspaces kept by automatic cleanup" className="tx-quiet flex flex-col divide-y divide-hairline overflow-hidden rounded-xl">
        {blockedKept.map((status) => (
          <li key={`${status.hostId}\n${status.path}`} className="flex items-start gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="truncate text-body text-foreground">{status.name}</div>
              <div className="truncate text-support text-warning">
                {isStaleNoPr(status) ? "Idle workspace" : `PR #${status.pr.number} merged`} · {status.reason ?? "it could not be checked"}
              </div>
            </div>
            {status.hostId === LOCAL_HOST ? (
              <Button size="xs" variant="outline" onClick={() => openWorkspaceRemove({ projectPath: status.projectPath, path: status.path, name: status.name, mode: "settle" })}>
                Review removal
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  ) : null;

  if (projectPath) {
    const project = store.projects.find((candidate) => !candidate.archived && candidate.path === projectPath);
    if (!project) return null;
    const own = settings.projects[project.path];
    const choice: Choice = own === undefined ? "default" : own ? "on" : "off";
    const problem = mergedCleanupOn(settings, project.path) ? unread(unreadable[statusKey(LOCAL_HOST, project.path)]) : null;
    return (
      <RegisteredSetting setting="repositories.mergedCleanup" instance={project.path}>
        <section className="flex flex-col gap-2.5 px-4 py-2" aria-label="Repository workspace cleanup">
          {project.kind === "folder" ? (
            <div>
              <h4 className="text-body font-medium text-foreground">Delete workspaces once merged</h4>
              <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">Workspace cleanup is available for Git repositories. This project is a folder.</p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="min-w-0 flex-1 basis-[12rem]">
                  <h4 className="text-body font-medium text-foreground">Delete workspaces once merged</h4>
                  <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">
                    How long to wait, and what happens to the chats, is the same for every project: Settings → Storage.
                  </p>
                </div>
                <Segmented<Choice>
                  aria-label={`Delete merged workspaces of ${project.name}`}
                  disabled={!ready}
                  value={choice}
                  onChange={(next) => choose(project.path, next === "default" ? null : next === "on")}
                  options={[
                    { value: "default", label: `Default (${settings.enabled ? "on" : "off"})` },
                    { value: "on", label: "On" },
                    { value: "off", label: "Off" },
                  ]}
                />
              </div>
              {problem ? <p className="text-body leading-relaxed text-warning">{problem}</p> : null}
              {mergedCleanupOn(settings, project.path) ? <HeadBranchOffer projectPath={project.path} /> : null}
            </div>
          )}
          {pausedArchives}
          {blockedSection}
          {error && <p role="alert" className="text-body text-destructive">{error}</p>}
        </section>
      </RegisteredSetting>
    );
  }

  return (
    <section data-testid="merged-cleanup-settings" aria-labelledby="merged-cleanup-title" className="flex flex-col gap-6">
      <div>
        <h3 id="merged-cleanup-title" className="mb-2 text-body font-medium text-foreground">
          When a pull request is merged
        </h3>
        <div className="tx-quiet divide-y divide-hairline overflow-hidden rounded-xl [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:px-4 [&>[data-setting-id]>div]:py-2">
          <RegisteredSetting setting="storage.mergedCleanup"
            control={<Switch aria-label="Delete a workspace once its pull request is merged" checked={settings.enabled} disabled={!ready} onCheckedChange={(enabled) => save({ enabled })} />}
          />
          <RegisteredSetting setting="storage.gracePeriod"
            disabled={!anywhere}
            control={
              <Segmented
                aria-label="Wait before deleting"
                disabled={!ready || !anywhere}
                value={String(settings.graceMinutes)}
                onChange={(minutes) => save({ graceMinutes: Number(minutes) })}
                options={MERGED_GRACE_MINUTES.map((minutes) => ({ value: String(minutes), label: minutes === 60 ? "1 hour" : `${minutes} min` }))}
              />
            }
          />
          <RegisteredSetting setting="storage.deleteConversations"
            description={settings.deleteConversations ? CONVERSATION_DELETION : undefined}
            disabled={!anywhere}
            control={<Switch aria-label="Also delete its chats" checked={settings.deleteConversations} disabled={!ready || !anywhere} onCheckedChange={(deleteConversations) => save({ deleteConversations })} />}
          />
          <RegisteredSetting setting="storage.cleanStaleNoPr"
            disabled={!anywhere}
            control={
              <Switch
                aria-label="Also delete idle workspaces with no pull request"
                checked={settings.cleanStaleNoPr ?? true}
                disabled={!ready || !anywhere}
                onCheckedChange={(cleanStaleNoPr) => save({ cleanStaleNoPr })}
              />
            }
          />
          <RegisteredSetting setting="storage.staleGraceHours"
            disabled={!anywhere || !(settings.cleanStaleNoPr ?? true)}
            control={
              <Segmented
                aria-label="Wait before deleting idle workspaces"
                disabled={!ready || !anywhere || !(settings.cleanStaleNoPr ?? true)}
                value={String(settings.staleGraceHours ?? 24)}
                onChange={(hours) => save({ staleGraceHours: Number(hours) })}
                options={MERGED_STALE_GRACE_HOURS.map((hours) => ({ value: String(hours), label: staleHourLabel(hours) }))}
              />
            }
          />
        </div>
        {error ? (
          <p role="alert" className="mt-2 text-body text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      {projects.length + cloud.length > 0 ? (
        <SettingsFold title="By project" note="Projects that should do it differently">
          <RegisteredSetting setting="storage.projects"><ul aria-label="Projects" className="tx-quiet flex flex-col divide-y divide-hairline overflow-hidden rounded-xl">
            {projects.map((project) => (
              <ProjectChoice
                key={project.path}
                settings={settings}
                name={project.name}
                where={project.path}
                storedAs={project.path}
                problem={mergedCleanupOn(settings, project.path) ? unread(unreadable[statusKey(LOCAL_HOST, project.path)]) : null}
                disabled={!ready}
                onChoose={choose}
              >
                {mergedCleanupOn(settings, project.path) ? <HeadBranchOffer projectPath={project.path} /> : null}
              </ProjectChoice>
            ))}
            {cloud.map((target) => (
              <ProjectChoice
                key={target.key}
                settings={settings}
                name={target.name}
                where="Cloud VM"
                storedAs={target.key}
                note={mergedCleanupOn(settings, target.key) ? target.unavailable : null}
                problem={mergedCleanupOn(settings, target.key) && !target.unavailable ? unread(cloudUnread(target.key)) : null}
                disabled={!ready}
                onChoose={choose}
              />
            ))}
          </ul></RegisteredSetting>
        </SettingsFold>
      ) : null}

      {pausedArchives}
      {blockedSection}
      <RemovedList changes={removals} />
    </section>
  );
}
