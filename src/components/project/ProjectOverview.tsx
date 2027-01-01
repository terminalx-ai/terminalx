import { useEffect, useMemo, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { CheckCircle2, EllipsisVertical, FolderOpen, GitBranch, GitCommitHorizontal, Plus, RefreshCw, Settings } from "@/icons";
import { OverviewList, type EntryContext } from "@/components/dashboard/OverviewList";
import { groupSessions } from "@/components/dashboard/sessionFacts";
import { ProjectGlyph } from "@/components/layout/ProjectRail";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { Blank, Notice, Page, PageHeader, Row, Rows, Section, StateWord, type Tone } from "@/components/ui/page";
import { PrivacyImage } from "@/components/ui/privacy-image";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { useMinute } from "@/lib/statusTime";
import { api, errorMessage, type ProjectOverview as Overview } from "@/lib/api";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { githubAvatarUrl, useGithubIdentity } from "@/lib/githubIdentity";
import { useSessionPipelines, withPipelines } from "@/lib/issuePipeline";
import { homeShort, useHome } from "@/lib/homePath";
import { basename } from "@/lib/paths";
import { revealInFileManager } from "@/lib/platform";
import { requestProjectSettings } from "@/lib/projectAdded";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { openProjectSetup, selectSession, startChat, startSessionIn, useSessionStore } from "@/lib/sessions";
import { useSessionSummaries } from "@/lib/summaries";
import { relativeTime } from "@/lib/time";
import { ProjectContextFiles } from "./ProjectContextFiles";
import { ProjectSharedMemory } from "./ProjectSharedMemory";
import { ProjectLeftovers } from "./ProjectLeftovers";

/** The strip of each contributor, in order. Colour only tells them apart. */
const STRIP = ["bg-warning", "bg-info", "bg-add", "bg-accent", "bg-destructive", "bg-muted-foreground"];
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A project's own page, opened from its name in the sidebar: what is going on in it now. Its sessions come first, in
 * the order the Overview has them, with what waits for the reader answered in place; then its open pull requests. What
 * is looked up now and then (branches, who did what, the files and notes agents read) is folded below, and its
 * settings are one press away in the header.
 */
export function ProjectOverview({ path }: { path: string }) {
  useMinute();
  const home = useHome();
  const store = useSessionStore();
  const project = store.projects.find((entry) => entry.path === path) ?? null;
  const git = project?.kind !== "folder";
  const identity = useGithubIdentity(git ? path : null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Why a session did not start: the project itself was read, so it is said apart from that. */
  const [startError, setStartError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    api.projectOverview(path).then(
      (next) => live && setOverview(next),
      (cause) => live && setError(errorMessage(cause)),
    ).finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [path, reloads]);

  const name = project?.name ?? basename(path);
  const checkouts = store.workspaces[path] ?? [];
  const startOn = (branch: string) => {
    const checkout = checkouts.find((workspace) => workspace.branch === branch);
    setStartError(null);
    void startChat(checkout ? { projectPath: path, cwd: checkout.path } : { projectPath: path, fromBranch: branch }).catch((cause) => setStartError(errorMessage(cause)));
  };

  const mine = useMemo(() => store.sessions.filter((session) => session.projectPath === path && !session.archived), [store.sessions, path]);
  const facts = useSessionRowFacts(mine);
  const pipelines = useSessionPipelines();
  const summaries = useSessionSummaries(mine, store.loaded);
  const groups = useMemo(() => groupSessions(withPipelines(mine.map((session) => ({ ...session, rowStatus: facts[session.id] ?? session.rowStatus })), pipelines), Date.now()), [mine, facts, pipelines]);
  const context: EntryContext = {
    // Every one of them is in this project: its name would be said on each row.
    projectName: () => "", machineOf: () => null, summaryOf: summaries.get, ticketPlace: () => "", ticketMachine: () => null,
    onOpen: ({ session }) => { if (session) selectSession(session.id); }, onDismiss: () => {},
  };

  const prs = overview?.pullRequests ?? null;
  const open = prs?.recent.filter((pr) => pr.state === "OPEN") ?? [];
  const settled = prs?.recent.filter((pr) => pr.state !== "OPEN") ?? [];
  const activity = overview && [overview.recentCommits > 0 && `${count(overview.recentCommits, "commit")} on all branches`, prs && prs.merged > 0 && `${count(prs.merged, "pull request")} merged`].filter(Boolean).join(", ");
  const newSession = () => startSessionIn(path, path);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <Page data-testid="project-overview">
        <PageHeader
          title={name}
          icon={project && <span className="mt-0.5"><ProjectGlyph project={project} size={28} /></span>}
          lead={<>
            {identity?.repo
              ? <button type="button" onClick={() => void openExternalWebUrl(`https://github.com/${identity.repo}`)} className="rounded hover:text-foreground">github.com/{identity.repo}</button>
              : <span className="break-all font-mono text-code" title={path}>{homeShort(path, home)}</span>}
            {overview?.defaultBranch && <> · <span className="font-mono text-code">{overview.defaultBranch}</span></>}
          </>}
          actions={<>
            <Button variant="ghost" onClick={() => requestProjectSettings(path, "general")}><Settings />Settings</Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={`More for ${name}`}>{loading && overview ? <ProcessingMark size="icon" tone="current" decorative /> : <EllipsisVertical />}</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {git && <DropdownMenuItem onSelect={() => startSessionIn(path, null)}><GitBranch />New session on a new branch</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => openProjectSetup(path)}><CheckCircle2 />Set up repository</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void revealItemInDir(path)}><FolderOpen />{revealInFileManager}</DropdownMenuItem>
                <DropdownMenuItem disabled={loading} onSelect={() => setReloads((n) => n + 1)}><RefreshCw />Read again</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="accent" onClick={newSession}>New session</Button>
          </>}
        />

        {error && <Notice tone="failed" title="This project could not be read" action={<Button size="sm" variant="secondary" onClick={() => setReloads((n) => n + 1)}>Try again</Button>}>{error}</Notice>}

        {startError && <Notice tone="failed" title="The session could not be started" onDismiss={() => setStartError(null)}>{startError}</Notice>}

        {mine.length ? <OverviewList groups={groups} context={context} narrowed={false} />
          : store.loaded && <Blank className="py-8" title="No sessions here yet">Start one and it shows here: what it is doing, and when it needs you.</Blank>}

        {/* What earlier sessions left behind, when there is something safe to remove. */}
        <ProjectLeftovers path={path} />

        {open.length > 0 && (
          <Section title="Open pull requests" count={prs!.open}>
            <Rows label="Open pull requests">{open.map((pr) => <PrRow key={pr.number} pr={pr} />)}</Rows>
          </Section>
        )}
        {overview?.pullRequestNote && <p className="text-support text-muted-foreground">{overview.pullRequestNote}</p>}

        <div className="flex flex-col gap-3">
          {overview && overview.branches.length > 0 && (
            <Section title="Branches" count={overview.branches.length} fold>
              <Rows label="Branches">
                {overview.branches.map((branch) => (
                  <Row key={branch.name} lead={<GitBranch aria-hidden />} title={<span className="font-mono">{branch.name}</span>} note={`${branch.subject} · ${branch.author} · ${relativeTime(branch.committedAt)}`}
                    meta={branch.name !== overview.defaultBranch && (branch.ahead || branch.behind) ? <span title={`${branch.ahead} ahead of, ${branch.behind} behind ${overview.defaultBranch ?? "the default branch"}`}>↑{branch.ahead} ↓{branch.behind}</span> : undefined}
                    actions={<Button variant="ghost" size="xs" aria-label={`New session on ${branch.name}`} onClick={() => startOn(branch.name)}><Plus />New session</Button>} />
                ))}
              </Rows>
            </Section>
          )}
          {overview && (overview.contributors.length > 0 || overview.latest.length > 0 || settled.length > 0) && (
            <Section title="Last 30 days" note={activity || undefined} fold>
              <div className="flex flex-col gap-6">
                {overview.contributors.length > 0 && (
                  <Section title="Who worked on it">
                    <ul className="flex flex-col">
                      {overview.contributors.map((person, index) => (
                        <li key={person.email} className="grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto] items-center gap-5 py-2">
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Avatar login={person.login} name={person.name} />
                            <span className="truncate text-body text-foreground" title={person.email}>{person.name}</span>
                          </span>
                          <ActivityStrip days={person.days} tone={STRIP[index % STRIP.length]} />
                          <span className="text-right text-support tabular-nums text-muted-foreground">{count(person.commits, "commit")}</span>
                        </li>
                      ))}
                    </ul>
                  </Section>
                )}
                {settled.length > 0 && <Section title="Finished pull requests"><Rows label="Finished pull requests">{settled.map((pr) => <PrRow key={pr.number} pr={pr} />)}</Rows></Section>}
                {overview.latest.length > 0 && (
                  <Section title={overview.defaultBranch ? `Latest on ${overview.defaultBranch}` : "Latest commits"}>
                    <Rows label="Latest commits">
                      {overview.latest.map((commit) => <Row key={commit.sha} lead={<GitCommitHorizontal aria-hidden />} title={commit.subject} note={<><span className="font-mono">{commit.sha}</span> · {commit.author}</>} meta={relativeTime(commit.at)} />)}
                    </Rows>
                  </Section>
                )}
              </div>
            </Section>
          )}
          {/* The files agents read here (DESIGN.md, CLAUDE.md, AGENTS.md, GEMINI.md), and the notes they share over MCP. */}
          <ProjectContextFiles path={path} reloadKey={reloads} />
          <ProjectSharedMemory path={path} reloadKey={reloads} />
        </div>
      </Page>
    </div>
  );
}

type PullRequest = NonNullable<Overview["pullRequests"]>["recent"][number];
const PR_STATE = ({ state, isDraft }: PullRequest): { label: string; tone: Tone } =>
  state === "MERGED" ? { label: "Merged", tone: "done" } : state === "CLOSED" ? { label: "Closed", tone: "neutral" } : isDraft ? { label: "Draft", tone: "neutral" } : { label: "Open", tone: "done" };

function PrRow({ pr }: { pr: PullRequest }) {
  useMinute();
  const { label, tone } = PR_STATE(pr);
  return <Row lead={<Avatar login={pr.author} name={pr.author} />} title={pr.title} note={`#${pr.number} by ${pr.author}`} state={<StateWord tone={tone}>{label}</StateWord>} meta={relativeTime(pr.at)} onOpen={() => void openExternalWebUrl(pr.url)} />;
}

/** Their GitHub picture when their login is known, else their initials. */
function Avatar({ login, name }: { login: string | null; name: string }) {
  const [failed, setFailed] = useState(false);
  if (login && !failed) {
    return <PrivacyImage src={githubAvatarUrl(login, 24)} alt="" onError={() => setFailed(true)} className="size-6 shrink-0 rounded-full bg-well" />;
  }
  const initials = name.split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join("") || "?";
  return <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-veil-strong text-body font-medium text-muted-foreground">{initials}</span>;
}

/** Commits a day over two weeks, today at the right: a dot a day, brighter for more. */
function ActivityStrip({ days, tone }: { days: number[]; tone: string }) {
  const most = Math.max(1, ...days);
  return (
    <span className="flex items-center justify-between gap-1" aria-label={`${days.reduce((a, b) => a + b, 0)} commits in the last two weeks`}>
      {days.map((commits, index) => (
        <span
          key={index}
          className={cn("size-1.5 shrink-0 rounded-full", commits ? tone : "bg-hairline-strong")}
          style={commits ? { opacity: 0.45 + 0.55 * (commits / most) } : undefined}
          title={commits ? `${count(commits, "commit")}, ${days.length - 1 - index === 0 ? "today" : `${days.length - 1 - index}d ago`}` : undefined}
        />
      ))}
    </span>
  );
}
