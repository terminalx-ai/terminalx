import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, EllipsisVertical, Github, RefreshCw, Search } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { Notice, Row, Rows } from "@/components/ui/page";
import { NoAccessNote } from "@/components/ui/SurfaceState";
import { GithubConnectWaiting } from "@/components/GithubConnectWaiting";
import { organizationMembers } from "@/lib/organizationMembers";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import {
  INSTALLATION_STATE_LABEL,
  MAX_SELECTED_REPOSITORIES,
  githubAppErrorCode,
  githubAppErrorMessage,
  organizationGithubApp,
  repositoryExplanation,
  type AttemptOutcome,
  type GithubAppSummary,
  type GithubInstallation,
  type LiveRepositories,
  type LiveRepository,
  type RepositoryChoice,
} from "@/lib/organizationGithubApp";
import { cn } from "@/lib/cn";
import { PrimaryButton, StepActions, StepError, StepPage } from "./FlowLayout";
import type { StepProps } from "./stepProps";
import { CONNECT_POLL_INTERVAL_MS, githubConnectActions, useGithubConnectAttempt } from "@/lib/useGithubConnectAttempt";
import { WithTooltip } from "@/components/ui/tooltip";

const SEARCH_DELAY_MS = 300;

/** One installation's repositories as GitHub lists them now (unfiltered). */
interface Listing {
  live: LiveRepositories | null;
  loading: boolean;
  error: string | null;
}

/** A server search, used only when an installation's list is truncated and a filter is typed. */
interface ServerSearch {
  installationId: string;
  query: string;
  live: LiveRepositories | null;
  loading: boolean;
  error: string | null;
}

type Busy = "connect" | "cancel" | "save" | null;

/** "procyon-labs/terminalx" → "terminalx". */
function shortName(fullName: string): string {
  return fullName.slice(fullName.lastIndexOf("/") + 1) || fullName;
}

const choiceKey = (choice: RepositoryChoice) => `${choice.installationId}:${choice.githubRepositoryId}`;

/**
 * Step 2 (12.02): install the TerminalX GitHub App on a GitHub account or
 * organization, then choose the repositories the organization's cloud
 * workspaces can use. The choice is a draft until Continue, which saves the
 * whole selection (the server replaces it) only when it changed. GitHub can
 * wait: Continue goes on with nothing chosen.
 */
export function GithubStep({ organization, onContinue, pollIntervalMs = CONNECT_POLL_INTERVAL_MS }: StepProps & { pollIntervalMs?: number }) {
  const [summary, setSummary] = useState<GithubAppSummary | null>(null);
  const summaryRef = useRef<GithubAppSummary | null>(null);
  summaryRef.current = summary;
  const [notConfigured, setNotConfigured] = useState(false);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [active, setActive] = useState<string | null>(null);
  const [lists, setLists] = useState<Record<string, Listing>>({});
  const [drafts, setDrafts] = useState<Record<string, Set<number>>>({});
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<ServerSearch | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Orders reads so an older answer never overwrites a newer one.
  const loadSeq = useRef(0);
  const listSeq = useRef<Record<string, number>>({});
  const searchSeq = useRef(0);

  /** The repositories stored for an installation that workspaces can reach. */
  const stored = useCallback(
    (installationId: string, from: GithubAppSummary | null = summaryRef.current) =>
      (from?.repositories ?? [])
        .filter((repository) => repository.installationId === installationId && repository.state === "accessible")
        .map((repository) => repository.githubRepositoryId),
    [],
  );

  const load = useCallback(async (keepError = false) => {
    const current = ++loadSeq.current;
    const fresh = () => mounted.current && current === loadSeq.current;
    setLoading(true);
    try {
      const next = await organizationGithubApp.summary();
      let manage = next.canManage;
      if (typeof manage !== "boolean") {
        manage = await organizationMembers.list().then(
          (roster) => roster.canManageMembers,
          () => false,
        );
      }
      if (!fresh()) return;
      setSummary(next);
      setNotConfigured(!next.configured);
      setCanManage(Boolean(manage));
      if (!keepError) setError(null);
    } catch (failure) {
      if (!fresh()) return;
      if (githubAppErrorCode(failure) === "github_app_not_configured") {
        setNotConfigured(true);
        setSummary(null);
        setError(null);
      } else {
        setError(githubAppErrorMessage(failure));
      }
    } finally {
      if (fresh()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const loadList = useCallback(
    async (installationId: string, refresh: boolean) => {
      const current = (listSeq.current[installationId] ?? 0) + 1;
      listSeq.current[installationId] = current;
      const fresh = () => mounted.current && listSeq.current[installationId] === current;
      setLists((shown) => ({ ...shown, [installationId]: { live: shown[installationId]?.live ?? null, loading: true, error: null } }));
      try {
        const live = await organizationGithubApp.repositories(installationId, "", refresh);
        if (!fresh()) return;
        setLists((shown) => ({ ...shown, [installationId]: { live, loading: false, error: null } }));
        // The first list seeds the draft from the live flags and the stored
        // selection, so a repository past a truncated list is not dropped on
        // save; later lists keep the person's edits.
        setDrafts((shown) =>
          shown[installationId]
            ? shown
            : {
                ...shown,
                [installationId]: new Set([...live.repositories.filter((repository) => repository.selected).map((repository) => repository.githubRepositoryId), ...stored(installationId)]),
              },
        );
        // A live refresh also updates the stored states.
        if (refresh) void load(true);
      } catch (failure) {
        if (!fresh()) return;
        setLists((shown) => ({ ...shown, [installationId]: { live: shown[installationId]?.live ?? null, loading: false, error: githubAppErrorMessage(failure) } }));
      }
    },
    [load, stored],
  );

  const connected = useMemo(() => (summary?.installations ?? []).filter((installation) => installation.state === "connected"), [summary]);
  const others = useMemo(() => (summary?.installations ?? []).filter((installation) => installation.state !== "connected"), [summary]);

  // Every connected installation's repositories are listed once (for its count and its draft), and one is shown.
  useEffect(() => {
    if (!canManage) return;
    for (const installation of connected) {
      if (!lists[installation.id]) void loadList(installation.id, false);
    }
  }, [canManage, connected, lists, loadList]);
  useEffect(() => {
    if (active && connected.some((installation) => installation.id === active)) return;
    setActive(connected[0]?.id ?? null);
  }, [active, connected]);

  // A filter on a list GitHub truncated is searched on the server; a complete list is filtered here.
  const activeList = active ? lists[active] : undefined;
  const trimmedQuery = query.trim();
  const serverSearch = Boolean(active && trimmedQuery && activeList?.live?.truncated);
  useEffect(() => {
    if (!serverSearch || !active) {
      searchSeq.current += 1;
      setSearch(null);
      return;
    }
    const current = ++searchSeq.current;
    const fresh = () => mounted.current && current === searchSeq.current;
    setSearch((shown) => ({ installationId: active, query: trimmedQuery, live: shown?.installationId === active ? shown.live : null, loading: true, error: null }));
    const timer = setTimeout(async () => {
      try {
        const live = await organizationGithubApp.repositories(active, trimmedQuery, false);
        if (fresh()) setSearch({ installationId: active, query: trimmedQuery, live, loading: false, error: null });
      } catch (failure) {
        if (fresh()) setSearch((shown) => (shown ? { ...shown, loading: false, error: githubAppErrorMessage(failure) } : shown));
      }
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [serverSearch, active, trimmedQuery]);

  const connectAttempt = useGithubConnectAttempt({
    pollIntervalMs,
    onEnd: (outcome: AttemptOutcome | null, ended) => {
      if (!outcome) return;
      if (outcome.kind === "error") setError(outcome.message);
      else setNotice(outcome.message);
      if (outcome.kind === "connected") {
        if (ended?.installation) setActive(ended.installation.id);
        void load();
      } else if (outcome.kind === "unsettled") {
        // The attempt may have connected on the server: re-read to reconcile.
        void load();
      }
    },
  });
  const { attempt, waiting } = connectAttempt;

  // `{ value }` on success: a command that returns nothing resolves to null, which must not read as a failure.
  const act = async <T,>(key: Exclude<Busy, null>, run: (revision: string) => Promise<T>): Promise<{ value: T } | null> => {
    if (!summary || busy) return null;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const value = await run(summary.contextRevision);
      if (!mounted.current) return null;
      return { value };
    } catch (failure) {
      if (!mounted.current) return null;
      setError(githubAppErrorMessage(failure));
      // The server is authoritative; re-read so the step shows what it holds.
      void load(true);
      return null;
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const { connect, cancelAttempt } = githubConnectActions(connectAttempt, act);

  const openOnGithub = (url: string) => {
    void organizationGithubApp.open(url).catch((failure) => {
      if (mounted.current) setError(githubAppErrorMessage(failure));
    });
  };

  const refreshAll = () => {
    setError(null);
    setNotice(null);
    void load();
    if (active && canManage) void loadList(active, true);
  };

  // The selection Continue would save: each installation's draft, or what is stored for one never opened.
  const storedChoices: RepositoryChoice[] = (summary?.repositories ?? [])
    .filter((repository) => repository.state === "accessible")
    .map((repository) => ({ installationId: repository.installationId, githubRepositoryId: repository.githubRepositoryId }));
  const choices: RepositoryChoice[] = [
    ...storedChoices.filter((choice) => !drafts[choice.installationId]),
    ...Object.entries(drafts).flatMap(([installationId, ids]) => [...ids].map((githubRepositoryId) => ({ installationId, githubRepositoryId }))),
  ];
  // Compared with what workspaces can reach now: one no longer reachable is dropped only with a change the person made.
  const storedKeys = new Set(storedChoices.map(choiceKey));
  const changed = choices.length !== storedKeys.size || choices.some((choice) => !storedKeys.has(choiceKey(choice)));
  const dropped = (summary?.repositories ?? []).filter((repository) => repository.state !== "accessible").length;
  const tooMany = choices.length > MAX_SELECTED_REPOSITORIES;

  const toggle = (installationId: string, ids: number[], on: boolean) => {
    setDrafts((current) => {
      const draft = new Set(current[installationId] ?? stored(installationId));
      for (const id of ids) {
        if (on) draft.add(id);
        else draft.delete(id);
      }
      return { ...current, [installationId]: draft };
    });
  };

  const save = async () => {
    if (busy) return;
    const later = choices.length === 0;
    if (!summary || !canManage || notConfigured || !changed) {
      onContinue({ later });
      return;
    }
    if (tooMany) return;
    const saved = await act("save", (revision) => organizationGithubApp.saveRepositories(choices, revision));
    if (saved !== null) {
      onContinue({ later });
      return;
    }
    // Refused or unknown: the lists are read again from GitHub so the next try is against what it holds.
    if (active && mounted.current) void loadList(active, true);
  };

  const manageUrl = (active && (lists[active]?.live?.manageUrl ?? connected.find((installation) => installation.id === active)?.manageUrl)) || connected.find((installation) => installation.manageUrl)?.manageUrl;

  const waitingPanel = waiting && attempt && (
    <GithubConnectWaiting attempt={attempt} busy={Boolean(busy)} open={openOnGithub} cancel={() => void cancelAttempt()} />
  );

  let body: ReactNode;
  if (notConfigured) {
    body = (
      <Notice title="GitHub is not set up on this server yet">
        An administrator of this TerminalX server has to add its GitHub App first. Go on, and connect GitHub later from Settings.
      </Notice>
    );
  } else if (!summary) {
    body = loading ? (
      <p className="tx-late flex items-center gap-2 text-body text-muted-foreground" role="status">
        <ProcessingMark tone="current" decorative className="size-4" /> Loading GitHub access…
      </p>
    ) : (
      <Notice tone="failed" title="GitHub access could not be read" action={<Button variant="secondary" size="sm" onClick={() => void load()}>Try again</Button>}>{error}</Notice>
    );
  } else if (summary.installations.length === 0) {
    body = (
      <div data-testid="cloud-setup-github-install" className="flex flex-col items-start gap-3">
        {!canManage ? (
          <NoAccessNote>Only owners and admins of {organization.name} can connect GitHub. Ask one of them, or go on and come back later.</NoAccessNote>
        ) : waiting ? (
          <div className="w-full">{waitingPanel}</div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" className="h-9" busy={busy === "connect"} disabled={Boolean(busy) && busy !== "connect"} onClick={() => void connect()}>
                <Github /> Install the GitHub App
              </Button>
              <Button variant="ghost" className="h-9" disabled={Boolean(busy)} onClick={() => void connect(true)}>
                Connect existing installation
              </Button>
            </div>
            <p className="max-w-[60ch] text-support text-muted-foreground">
              Your browser opens GitHub, where you choose the account and what it may reach. VMs get short-lived access to those repositories and nothing else. For an app that is installed already, use the GitHub account you sign in to TerminalX with.
            </p>
          </>
        )}
      </div>
    );
  } else {
    const listing = active ? lists[active] : undefined;
    const activeInstallation = connected.find((installation) => installation.id === active) ?? null;
    const draft = active ? (drafts[active] ?? new Set(stored(active))) : new Set<number>();
    let rows: LiveRepository[] | null = null;
    let rowsLoading = false;
    let rowsError: string | null = null;
    if (serverSearch) {
      rows = search?.live?.repositories ?? null;
      rowsLoading = search?.loading ?? true;
      rowsError = search?.error ?? null;
    } else if (listing) {
      const needle = trimmedQuery.toLowerCase();
      rows = listing.live ? listing.live.repositories.filter((repository) => !needle || repository.fullName.toLowerCase().includes(needle)) : null;
      rowsLoading = listing.loading;
      rowsError = listing.error;
    }
    const allOn = Boolean(rows?.length) && rows!.every((repository) => draft.has(repository.githubRepositoryId));
    const missing = listing?.live?.missing ?? [];

    body = !canManage ? (
      <>
        <NoAccessNote>Only owners and admins of {organization.name} choose repositories.</NoAccessNote>
        {summary.repositories.length ? (
          <div className="mt-4">
            <Rows label="Chosen repositories">
              {summary.repositories.map((repository) => (
                <Row key={repository.id} title={repository.fullName} meta={repository.state === "accessible" ? (repository.private ? "Private" : "Public") : undefined}
                  note={repository.state === "accessible" ? undefined : repositoryExplanation(repository)} />
              ))}
            </Rows>
          </div>
        ) : <p className="mt-2 text-body text-muted-foreground">None is chosen yet.</p>}
      </>
    ) : (
      <>
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1" role="radiogroup" aria-label="GitHub accounts">
            {connected.map((installation) => {
              const count = lists[installation.id]?.live;
              const current = installation.id === active;
              return (
                <button
                  key={installation.id}
                  type="button"
                  role="radio"
                  aria-checked={current}
                  className={cn(
                    "tx-pressable inline-flex h-8 min-w-0 items-center gap-2 rounded-[10px] px-2.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                    current ? "bg-(--control) font-medium text-foreground" : "text-muted-foreground hover:bg-(--control) hover:text-foreground",
                  )}
                  onClick={() => {
                    setActive(installation.id);
                    setQuery("");
                  }}
                >
                  <InstallationMark installation={installation} />
                  <span className="min-w-0 truncate">{installation.accountLogin}</span>
                  {count && <span className="text-support font-normal text-faint tabular-nums">{count.repositories.length}{count.truncated ? "+" : ""}</span>}
                </button>
              );
            })}
          </div>
          <WithTooltip label="Read GitHub again">
            <Button variant="ghost" size="icon" aria-label="Refresh from GitHub" busy={loading || Boolean(listing?.loading)} onClick={refreshAll}><RefreshCw /></Button>
          </WithTooltip>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="More for GitHub"><EllipsisVertical /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={Boolean(busy) || waiting} onSelect={() => void connect()}><Github /> Add a GitHub account…</DropdownMenuItem>
              <DropdownMenuItem disabled={Boolean(busy) || waiting} onSelect={() => void connect(true)}><Github /> Connect existing installation…</DropdownMenuItem>
              {manageUrl && <DropdownMenuItem onSelect={() => openOnGithub(manageUrl)}><ArrowUpRight /> Manage on GitHub</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {others.length > 0 && (
          <p className="mt-2 text-body text-warning">
            {others.map((installation) => `${installation.accountLogin}: ${(INSTALLATION_STATE_LABEL[installation.state] ?? installation.state).toLowerCase()}`).join(" · ")}
          </p>
        )}
        {waiting && <div className="mt-3">{waitingPanel}</div>}
        <div className="mt-3 overflow-hidden rounded-xl shadow-[inset_0_0_0_1px_var(--hairline-strong)]">
              <label className="flex h-10 items-center gap-2 border-b border-hairline px-3 text-body">
                <Search className="size-4 shrink-0 text-faint" aria-hidden />
                <input
                  aria-label="Filter repositories"
                  type="search"
                  placeholder="Find a repository"
                  maxLength={200}
                  {...NO_AUTOCORRECT_INPUT_PROPS}
                  className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {activeInstallation && rows && rows.length > 0 && (
                  <Button variant="ghost" size="xs" onClick={() => toggle(activeInstallation.id, rows!.map((repository) => repository.githubRepositoryId), !allOn)}>
                    {allOn ? "Clear all" : "Select all"}
                  </Button>
                )}
              </label>
                <div className="flex max-h-[320px] min-w-0 flex-col">
                  {activeInstallation ? (
                    <>
                      <div className="min-h-0 flex-1 overflow-y-auto">
                        {rows === null ? (
                          rowsLoading ? (
                            <div className="tx-late flex items-center gap-2 px-3 py-2 text-support text-muted-foreground" role="status">
                              <ProcessingMark tone="current" decorative className="size-3.5" /> Loading repositories from GitHub…
                            </div>
                          ) : (
                            <div className="px-3 py-2 text-body">
                              <span className="text-destructive">{rowsError}</span>{" "}
                              <Button variant="ghost" size="xs" onClick={() => void loadList(activeInstallation.id, false)}>
                                Try again
                              </Button>
                            </div>
                          )
                        ) : rows.length === 0 ? (
                          <p className="px-3 py-2 text-support text-muted-foreground">
                            {trimmedQuery ? "No repositories match." : "GitHub lets TerminalX see no repository here. Allow some on GitHub, then refresh."}
                          </p>
                        ) : (
                          <ul aria-label={`Repositories of ${activeInstallation.accountLogin}`}>
                            {rows.map((repository) => {
                              const on = draft.has(repository.githubRepositoryId);
                              return (
                                <li key={repository.githubRepositoryId}>
                                  <label className="flex h-9 cursor-pointer items-center gap-2.5 px-3 hover:bg-(--control)">
                                    <input
                                      type="checkbox"
                                      className="peer sr-only"
                                      aria-label={repository.fullName}
                                      checked={on}
                                      disabled={busy === "save"}
                                      onChange={() => toggle(activeInstallation.id, [repository.githubRepositoryId], !on)}
                                    />
                                    <span
                                      aria-hidden
                                      className={cn(
                                        "grid size-4 shrink-0 place-items-center rounded-[4px] peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40",
                                        on ? "bg-accent text-accent-foreground" : "border border-hairline bg-card",
                                      )}
                                    >
                                      {on && <Check className="size-3" />}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-body" title={repository.fullName}>
                                      {shortName(repository.fullName) === repository.fullName || repository.fullName.startsWith(`${activeInstallation.accountLogin}/`) ? shortName(repository.fullName) : repository.fullName}
                                    </span>
                                    <span className="shrink-0 truncate text-support text-faint">
                                      {repository.private ? "Private" : "Public"}
                                      {repository.defaultBranch ? ` · ${repository.defaultBranch}` : ""}
                                    </span>
                                  </label>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                        {rows && rowsLoading && (
                          <div className="flex items-center gap-2 px-3 py-1.5 text-support text-faint" role="status">
                            <ProcessingMark tone="current" decorative className="size-3" /> Reading GitHub…
                          </div>
                        )}
                        {rows && rowsError && <p className="px-3 py-1.5 text-body text-destructive">{rowsError}</p>}
                      </div>
                    </>
                  ) : (
                    <p className="px-3 py-2 text-support text-muted-foreground">No GitHub account can be used right now. Add one, or repair it on GitHub.</p>
                  )}
                </div>
        </div>
            {listing?.live?.truncated && !trimmedQuery && (
              <p className="mt-2 text-support text-muted-foreground">GitHub listed only the first {listing.live.repositories.length.toLocaleString()} repositories. Filter by name to find the rest.</p>
            )}
            {missing.length > 0 && (
              <div className="mt-2 flex items-start gap-2 text-body leading-[1.4] text-warning">
                <span className="min-w-0 flex-1">
                  No longer granted to the installation, so they are removed when you continue: {missing.map((repository) => repository.fullName).join(", ")}. To keep them, grant them on GitHub,
                  then refresh.
                </span>
                {(listing?.live?.manageUrl ?? activeInstallation?.manageUrl) && (
                  <Button variant="ghost" size="xs" onClick={() => openOnGithub((listing?.live?.manageUrl ?? activeInstallation?.manageUrl)!)}>
                    Manage on GitHub <ArrowUpRight />
                  </Button>
                )}
              </div>
            )}
            {changed && dropped > 0 && (
              <p className="mt-2 text-support text-muted-foreground">
                Continuing also removes {dropped} chosen repositor{dropped === 1 ? "y" : "ies"} that VMs can no longer reach.
              </p>
            )}
      </>
    );
  }

  const note = notConfigured || !summary || choices.length === 0
    ? "A VM without a repository starts empty. You can choose some later."
    : `${choices.length} repositor${choices.length === 1 ? "y" : "ies"} on every VM`;

  return (
    <StepPage
      title="Which repositories may agents work on?"
      description="Every cloud VM gets its own copy of each one. Commits carry the name of the person who asked for the work."
    >
      {body}
      {notice && (
        <p className="mt-3 text-support text-muted-foreground" role="status">
          {notice}
        </p>
      )}
      {tooMany && <StepError>Choose at most {MAX_SELECTED_REPOSITORIES} repositories in total.</StepError>}
      <StepActions note={note}>
        <PrimaryButton busy={busy === "save"} disabled={busy === "save" || busy === "connect" || busy === "cancel" || tooMany} onClick={() => void save()}>
          {choices.length === 0 ? "Do this later" : "Continue"}
        </PrimaryButton>
      </StepActions>
      {summary && <StepError>{error}</StepError>}
    </StepPage>
  );
}

function InstallationMark({ installation }: { installation: GithubInstallation }) {
  const letter = (installation.accountLogin[0] ?? "?").toUpperCase();
  const organization = installation.accountType.toLowerCase() === "organization";
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-4 shrink-0 place-items-center text-body font-bold",
        organization ? "rounded" : "rounded-full",
        organization ? "bg-accent text-accent-foreground" : "bg-accent/15 text-accent",
      )}
    >
      {letter}
    </span>
  );
}
