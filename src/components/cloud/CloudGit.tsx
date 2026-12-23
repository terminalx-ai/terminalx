import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitBranch, Plus, RefreshCw, ShieldAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { WorkspaceConnectionState, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import {
  RemoteGit,
  dispositionFacts,
  gitErrorMessage,
  hasUnpublishedWork,
  listRepositories,
  type DispositionFacts,
  type GitAuthor,
  type RemoteRepository,
  type RepositoryFacts,
} from "@terminalx/portable/workspaceGit";
import { PrPanel } from "@/components/changes/PrPanel";
import { RepoPanel, type RepoView } from "@/components/changes/RepoPanel";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { effectiveYou, useCollab } from "@/lib/cloudCollab";
import { cloudGitSource, desktopGitIdentity } from "@/lib/gitSource";
import { repositoryLabel } from "@/lib/cloudLifecycle";
import type { ReplicaDiffSummary } from "@/lib/replicaCache";
import { ago } from "@/lib/time";
import {
  adaptUnifiedClientForLegacyConsumers,
  type WorkspaceRpcClient as UnifiedWorkspaceRpcClient,
} from "@/lib/unifiedWorkspace";
import { useMachinePlace } from "./workspacePlace";
import { WithTooltip } from "@/components/ui/tooltip";

type Panel = "repo" | "pr";

/**
 * Review, commit, push and pull requests for a cloud workspace (PRO-27): the
 * desktop's Repo and PR panels on one of the workspace's repositories,
 * through the runtime's `git/1`. With several repositories nothing is shown
 * until one is chosen; commits carry this person's Git identity, and
 * publishing uses the workspace's own GitHub access, never this computer's.
 */
export function CloudGitView({
  workspaceKey,
  client,
  unifiedClient = null,
  cachedDiffSummaries,
  cachedDiffSummary = null,
  onDiffSummaryHydrated,
  onRepositoriesListed,
  state,
  active,
}: {
  workspaceKey: string;
  client: WorkspaceRpcClient;
  /** Unified `WorkspaceRpcClient` bridged via `createCloudViewBridge` (PRO-614). */
  unifiedClient?: UnifiedWorkspaceRpcClient | null;
  /** Cached per-repo diff summaries hydrated from `ReplicaCache` (PRO-614). */
  cachedDiffSummaries?: Record<string, ReplicaDiffSummary>;
  /** Single cached diff summary fallback when caller resolves a single entry. */
  cachedDiffSummary?: ReplicaDiffSummary | null;
  /** Persists fresh diff summary metadata into `ReplicaCache` once live Git status arrives. */
  onDiffSummaryHydrated?: (repoKey: string, summary: ReplicaDiffSummary) => void | Promise<void>;
  /** The repositories the workspace has now, so the cache lets go of removed ones' summaries. */
  onRepositoriesListed?: (repositories: string[]) => void | Promise<void>;
  state: WorkspaceConnectionState;
  active: boolean;
}) {
  const connected = state.state === "connected";
  const machine = useMachinePlace();
  const collab = useCollab(workspaceKey);
  const you = effectiveYou(state, collab);
  const manage = connected && state.authority === "manage" && (!you || you.role === "manager");
  const generation = connected ? `${state.runtimeGeneration}:${state.runtimeEpoch ?? ""}` : null;
  const rpcClient = useMemo(
    () => adaptUnifiedClientForLegacyConsumers(unifiedClient, client),
    [unifiedClient, client],
  );

  const [repositories, setRepositories] = useState<RemoteRepository[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>("repo");
  const [repoView, setRepoView] = useState<RepoView>("uncommitted");
  const [author, setAuthor] = useState<GitAuthor | null | undefined>(undefined);
  // `undefined` while loading so the header never flashes "detached" before status arrives.
  const [branch, setBranch] = useState<string | null | undefined>(undefined);
  const [tick, setTick] = useState(0);

  const onDiffSummaryHydratedRef = useRef(onDiffSummaryHydrated);
  onDiffSummaryHydratedRef.current = onDiffSummaryHydrated;
  const onRepositoriesListedRef = useRef(onRepositoriesListed);
  onRepositoriesListedRef.current = onRepositoriesListed;

  useEffect(() => {
    if (!active || !generation) return;
    let cancelled = false;
    listRepositories(rpcClient)
      .then((found) => {
        if (cancelled) return;
        setRepositories(found);
        setError(null);
        void Promise.resolve(onRepositoriesListedRef.current?.(found.map((repo) => repo.repo))).catch((cause) =>
          console.warn(`Git: could not prune cached summaries: ${gitErrorMessage(cause)}`),
        );
        // Only an unambiguous workspace picks for itself.
        setSelected((current) => (current && found.some((repo) => repo.repo === current) ? current : found.length === 1 ? found[0]!.repo : null));
      })
      .catch((e) => !cancelled && setError(gitErrorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [rpcClient, active, generation, tick]);

  useEffect(() => {
    if (!active) return;
    void desktopGitIdentity().then(setAuthor);
  }, [active]);

  const remote = useMemo(() => (selected ? new RemoteGit(rpcClient, selected) : null), [rpcClient, selected]);
  const source = useMemo(
    () => (remote ? cloudGitSource({ workspaceKey, remote, canWrite: manage, author: desktopGitIdentity }) : null),
    [workspaceKey, remote, manage],
  );

  useEffect(() => {
    setBranch(undefined);
    if (!source || !active || !generation) return;
    let cancelled = false;
    source
      .workStatus()
      .then((status) => {
        if (cancelled) return;
        setBranch(status.branch);
        const persist = onDiffSummaryHydratedRef.current;
        if (!selected || !persist) return;
        void source
          .workingChanges()
          .then(({ files }) => {
            if (cancelled) return;
            const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0);
            const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0);
            void persist(selected, {
              branch: status.branch ?? undefined,
              filesChanged: files.length,
              additions,
              deletions,
              files: files.slice(0, 50).map((file) => ({
                path: file.path,
                status: file.status,
                additions: file.additions,
                deletions: file.deletions,
              })),
              updatedAt: Date.now(),
            });
          })
          .catch(() => {
            // Do not overwrite cached diff summaries with zeros on transient workingChanges failure.
          });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [source, selected, active, generation, panel, tick]);

  const refresh = useCallback(() => setTick((value) => value + 1), []);

  // Auto-refresh when the window regains focus or becomes visible.
  useEffect(() => {
    if (!active || !connected) return;
    const onFocus = () => refresh();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, connected, refresh]);

  const hydratedCachedDiff = useMemo<{ repo: string | null; summary: ReplicaDiffSummary } | null>(() => {
    // Only the chosen repository's, or the one repository cached: never another
    // repository's counts standing in for the one being looked at.
    if (cachedDiffSummaries) {
      if (selected) {
        const summary = cachedDiffSummaries[selected];
        return summary ? { repo: selected, summary } : null;
      }
      const entries = Object.entries(cachedDiffSummaries);
      return entries.length === 1 ? { repo: entries[0]![0], summary: entries[0]![1] } : null;
    }
    if (cachedDiffSummary) {
      return { repo: selected, summary: cachedDiffSummary };
    }
    return null;
  }, [selected, cachedDiffSummaries, cachedDiffSummary]);

  return (
    <div className="flex min-h-0 flex-1" data-testid="cloud-git" data-unified-bridge={unifiedClient ? "active" : undefined}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-raised/60 px-3 py-1.5">
          <GitBranch className="size-3.5 text-muted-foreground" />
          {repositories && repositories.length > 1 ? (
            <OnyxSelect
              aria-label="Repository"
              variant="compact"
              value={selected ?? ""}
              onValueChange={(next) => setSelected(next || null)}
              placeholder="Choose a repository…"
              className="h-7 font-mono"
              options={[
                { value: "", label: "Choose a repository…" },
                ...repositories.map((repo) => ({ value: repo.repo, label: repo.repo })),
              ]}
            />
          ) : (
            <span className="font-mono text-xs">{selected ?? ""}</span>
          )}
          {remote && <BranchControl remote={remote} branch={branch} manage={manage && connected} tick={tick} onChanged={refresh} />}
          <div className="ml-auto flex items-center gap-1.5">
            {connected && (
              <WithTooltip label="Refresh Git">
                <Button size="icon-xs" variant="ghost" aria-label="Refresh Git" onClick={refresh}>
                  <RefreshCw />
                </Button>
              </WithTooltip>
            )}
            {selected && (
              <Segmented<Panel>
                aria-label="Git panel"
                value={panel}
                onChange={setPanel}
                options={[
                  { value: "repo", label: "Changes" },
                  { value: "pr", label: "Pull request" },
                ]}
              />
            )}
          </div>
        </div>
        {!connected && <p className="px-3 py-1 text-xs text-muted-foreground">Git appears once {machine ? machine.name : "the workspace"} is connected.</p>}
        {(!connected || !repositories) && hydratedCachedDiff && (
          <div
            className="mx-3 my-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-raised/45 px-2.5 py-1.5 text-xs text-muted-foreground"
            data-testid="cloud-git-cached-diff"
          >
            <span className="rounded-full border border-hairline bg-well px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
              Cached
            </span>
            {(hydratedCachedDiff.repo || hydratedCachedDiff.summary.branch) && (
              <span className="font-mono text-foreground">
                {[hydratedCachedDiff.repo, hydratedCachedDiff.summary.branch].filter(Boolean).join(" · ")}
              </span>
            )}
            <span>
              {hydratedCachedDiff.summary.filesChanged} changed file{hydratedCachedDiff.summary.filesChanged === 1 ? "" : "s"}
            </span>
            {(hydratedCachedDiff.summary.additions > 0 || hydratedCachedDiff.summary.deletions > 0) && (
              <span className="font-mono">
                <span className="text-add">+{hydratedCachedDiff.summary.additions}</span>{" "}
                <span className="text-destructive">-{hydratedCachedDiff.summary.deletions}</span>
              </span>
            )}
            {hydratedCachedDiff.summary.updatedAt !== undefined && (
              <span className="text-faint">read {ago(hydratedCachedDiff.summary.updatedAt)}</span>
            )}
          </div>
        )}
        {error && <p role="alert" className="px-3 py-1 text-xs text-destructive">{error} <Button size="xs" variant="outline" onClick={refresh}>Retry</Button></p>}
        {connected && repositories?.length === 0 && <p className="px-3 py-3 text-xs text-muted-foreground">{machine ? machine.name : "This workspace"} has no Git repository.</p>}
        {connected && repositories && repositories.length > 1 && !selected && (
          <p className="px-3 py-3 text-xs text-muted-foreground" data-testid="cloud-git-choose">
            {machine ? machine.name : "This workspace"} has {repositories.length} repositories. Choose one to review, commit or publish; nothing is done in all of them at once.
          </p>
        )}
        {source && (
          <div className="min-h-0 flex-1">
            {panel === "repo" ? (
              <RepoPanel
                key={source.key}
                revision={tick}
                source={source}
                active={active && connected}
                view={repoView}
                onViewChange={setRepoView}
                author={manage ? (author === undefined ? undefined : author ? `${author.name} <${author.email}>` : null) : undefined}
              />
            ) : (
              <PrPanel source={source} branch={branch ?? null} active={active && connected} busy={false} />
            )}
          </div>
        )}
      </div>
      <aside className="w-64 shrink-0 overflow-y-auto border-l border-hairline bg-raised/35 scrollbar-thin">
        <UnpublishedWork client={rpcClient} active={active && connected} generation={generation} tick={tick} />
      </aside>
    </div>
  );
}

/** Switch to or create a branch in the chosen repository. */
function BranchControl({ remote, branch, manage, tick, onChanged }: { remote: RemoteGit; branch: string | null | undefined; manage: boolean; tick: number; onChanged: () => void }) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [branches, setBranches] = useState<{ name: string; current: boolean; remote: boolean }[]>([]);

  useEffect(() => {
    if (!manage) {
      setBranches([]);
      return;
    }
    let cancelled = false;
    remote
      .branches()
      .then((res) => {
        if (!cancelled && Array.isArray(res?.branches)) setBranches(res.branches);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [remote, manage, tick]);

  const checkout = async (target: string) => {
    if (!target || target === branch) return;
    setBusy(true);
    setError(null);
    try {
      await remote.checkout(target);
      onChanged();
    } catch (e) {
      setError(gitErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await remote.checkout(name.trim(), { create: true });
      setCreating(false);
      setName("");
      onChanged();
    } catch (e) {
      setError(gitErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const branchOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: { value: string; label: string }[] = [];
    if (branch) {
      seen.add(branch);
      list.push({ value: branch, label: branch });
    }
    for (const item of branches) {
      const normalized = item.remote ? item.name.replace(/^origin\//, "") : item.name;
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      list.push({ value: normalized, label: normalized });
    }
    return list;
  }, [branch, branches]);

  const branchLabel = branch === undefined ? "…" : branch ?? "detached";

  return (
    <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      {manage && !creating && branch !== undefined && branchOptions.length > 0 ? (
        <OnyxSelect
          aria-label="Branch"
          variant="compact"
          value={branch ?? ""}
          disabled={busy}
          onValueChange={(next) => void checkout(next)}
          placeholder={branchLabel}
          className="h-7 font-mono"
          data-testid="cloud-git-branch"
          options={branchOptions}
        />
      ) : (
        <span className="truncate font-mono" data-testid="cloud-git-branch">
          {branchLabel}
        </span>
      )}
      {manage && !creating && (
        <WithTooltip label="New branch from here">
          <Button size="icon-xs" variant="ghost" aria-label="New branch" onClick={() => setCreating(true)}>
            <Plus />
          </Button>
        </WithTooltip>
      )}
      {creating && (
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <input
            autoFocus
            aria-label="New branch name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="feature/name"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            autoComplete="off"
            className="h-6 w-36 rounded-md border border-hairline bg-transparent px-1 font-mono text-xs outline-none focus:border-ring"
          />
          <Button size="xs" type="submit" disabled={!name.trim() || busy}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : "Create"}
          </Button>
          <Button size="xs" variant="ghost" type="button" onClick={() => setCreating(false)}>
            Cancel
          </Button>
        </form>
      )}
      {error && <span className="text-destructive">{error}</span>}
    </span>
  );
}

function describeFacts(facts: RepositoryFacts): string[] {
  const parts: string[] = [];
  if (facts.dirtyFiles) parts.push(`${facts.dirtyFiles} uncommitted file${facts.dirtyFiles === 1 ? "" : "s"}${facts.untrackedFiles ? ` (${facts.untrackedFiles} untracked)` : ""}`);
  if (facts.unpushedCommits) parts.push(`${facts.unpushedCommits} unpushed commit${facts.unpushedCommits === 1 ? "" : "s"}`);
  if (facts.localOnlyCommits && facts.localOnlyCommits !== facts.unpushedCommits) {
    parts.push(`${facts.localOnlyCommits} commit${facts.localOnlyCommits === 1 ? "" : "s"} on no remote branch`);
  }
  if (facts.openPullRequests?.length) parts.push(facts.openPullRequests.map((pr) => `PR #${pr.number} open`).join(", "));
  if (facts.openPullRequests === null) parts.push("pull requests unknown (GitHub not reachable)");
  return parts;
}

/**
 * What archiving or deleting this workspace would put at risk, from the
 * runtime (`lifecycle.dispositionFacts`): uncommitted and unpushed work and
 * open pull requests per repository, running agent turns and terminals.
 */
export function UnpublishedWork({ client, active, generation, tick }: { client: WorkspaceRpcClient; active: boolean; generation: string | null; tick: number }) {
  const machine = useMachinePlace();
  const [facts, setFacts] = useState<DispositionFacts | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!active || !generation) return;
    let cancelled = false;
    setLoading(true);
    dispositionFacts(client)
      .then((next) => {
        if (cancelled) return;
        setFacts(next);
        setError(null);
      })
      .catch((e) => !cancelled && setError(gitErrorMessage(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [client, active, generation, tick, again]);

  const atRisk = facts?.repositories.filter(hasUnpublishedWork) ?? [];
  return (
    <section className="flex flex-col gap-2 px-3 py-3 text-xs" data-testid="cloud-unpublished-work" aria-label="Before archiving or deleting">
      <div className="flex items-center gap-1">
        <ShieldAlert className="size-3.5 text-muted-foreground" />
        <h3 className="font-medium">Before archiving or deleting</h3>
        <Button size="icon-xs" variant="ghost" className="ml-auto" aria-label="Check again" disabled={loading || !active} onClick={() => setAgain((value) => value + 1)}>
          {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
        </Button>
      </div>
      {!generation && <p className="text-muted-foreground">Offline: what is unpublished cannot be checked until {machine ? machine.name : "the workspace"} is connected.</p>}
      {error && <p className="text-destructive">{error}</p>}
      {generation && facts === null && <p className="text-muted-foreground">{machine ? `The TerminalX on ${machine.name} does not report unpublished work.` : "This workspace's runtime does not report unpublished work."}</p>}
      {facts && atRisk.length === 0 && facts.repositories.length > 0 && <p className="text-muted-foreground">Everything is committed and pushed.</p>}
      {atRisk.map((repo) => (
        <div key={repo.path} className="rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2" data-testid="cloud-unpublished-repo">
          <div className="font-mono">
            {repositoryLabel(repo)}
            {repo.branch ? ` · ${repo.branch}` : ""}
          </div>
          <ul className="mt-0.5 list-disc pl-4 text-muted-foreground">
            {describeFacts(repo).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ))}
      {facts && facts.activeTasks.length > 0 && (
        <p className="text-muted-foreground">
          {facts.activeTasks.length} agent turn{facts.activeTasks.length === 1 ? " is" : "s are"} running.
        </p>
      )}
      {facts && facts.runningProcesses > 0 && (
        <p className="text-muted-foreground">
          {facts.runningProcesses} terminal{facts.runningProcesses === 1 ? " is" : "s are"} running.
        </p>
      )}
    </section>
  );
}
