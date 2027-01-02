import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { AgentMark, agentName } from "@/components/AgentMark";
import { afterMerge, MergeButton, type MergeChoices } from "@/components/changes/MergeDialog";
import { ticketTitle } from "@/components/dashboard/overviewTickets";
import { stateFact } from "@/components/dashboard/sessionFacts";
import { Button } from "@/components/ui/button";
import { DrawnTick } from "@/components/ui/CopySwap";
import { WithTooltip } from "@/components/ui/tooltip";
import { Moon } from "@/icons";
import { showError } from "@/lib/errorToasts";
import { errorMessage } from "@/lib/api";
import { isCloudDashboardSession } from "@/lib/cloudDashboard";
import { cn } from "@/lib/cn";
import { openPrOf, type ReadyThing } from "@/lib/desk";
import { checksFact, proofFact, sizeFact, statusChecksFact, uncommittedFact, type Fact, type FactTone } from "@/lib/deskProof";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { isMergeRequestUrl } from "@/lib/forgeWords";
import { localGitSource } from "@/lib/gitSource";
import { pipelineSettings } from "@/lib/issuePipeline";
import { isMachineDashboardSession } from "@/lib/machineDashboard";
import { noteMerge, type MergeMethod } from "@/lib/mergeMethods";
import { getMergedCleanup, holdMergedWorkspace, LOCAL_HOST, mergedCleanupOn, requestMergedSweep, useMergedCleanup } from "@/lib/mergedCleanup";
import { showPanelTab } from "@/lib/panelRequests";
import { usePrefs } from "@/lib/prefs";
import { mergePullRequest, mergeReadiness } from "@/lib/prMerge";
import { openAttentionSession } from "@/lib/sessionNavigation";
import { prIdentity } from "@/lib/sessionPrs";
import { useSessionStore } from "@/lib/sessions";
import { tomorrowMorning, wantsPerson } from "@/lib/setAside";
import { setAsideWithUndo } from "@/lib/setAsideActions";
import { parseGithubPrTarget } from "@/lib/verifyPr";
import type { SessionEntry } from "@/types/session";
import { sessionStatus, type SessionStatusInput } from "@terminalx/portable/sessionStatus";
import { Whereabouts, waitText, type DeskContext } from "./DeskRow";
import { useInSight, useReadyWork } from "./useReadyWork";

const VerifyPrCard = lazy(() => import("@/components/changes/VerifyPrCard").then((module) => ({ default: module.VerifyPrCard })));

const TONE: Record<FactTone, string> = { good: "text-success", bad: "text-destructive", running: "text-info", warn: "text-warning", plain: "" };

/** The facts, each a few words, on as many lines as they need: none is cut, since each may be the one that decides. */
function Facts({ facts }: { facts: readonly Fact[] }) {
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-0.5 text-support text-muted-foreground" data-testid="desk-facts">
      {facts.map((fact) => <li key={fact.id} title={fact.detail} data-fact={fact.id} className={cn("[overflow-wrap:anywhere]", TONE[fact.tone])}>{fact.text}</li>)}
    </ul>
  );
}

/**
 * Finished work, with what is known of it and what can be done with it. A merge asks with the same dialog as the pull
 * request panel, passes the same gate and is the same command; where the panel would ask more than this row can show,
 * a stack or a merge queue, the row leads there instead.
 */
export function ReadyRow({ thing, goneAt = null, closing = false, context, further = false, onMerged, onMergingChange, onSetAside }: {
  thing: ReadyThing;
  /** It is no longer finished work that waits: somebody dealt with it. */
  goneAt?: number | null;
  closing?: boolean;
  context: DeskContext;
  /** Far down the list: GitHub is asked about it less often. */
  further?: boolean;
  /** Which pull request was merged from here. `late`: found out afterwards, with nobody at the row. */
  onMerged?: (number: number, late: boolean) => void;
  /** True while a merge or lost-reply reconciliation is in flight so FrontDesk keeps this row mounted. */
  onMergingChange?: (active: boolean) => void;
  /** This row was set aside from here, so keep its settled text under the pointer and advance keyboard focus. */
  onSetAside?: () => void;
}) {
  const { session, view } = thing;
  const prefs = usePrefs();
  const store = useSessionStore();
  const cleanup = useMergedCleanup();
  const local = session && !isCloudDashboardSession(session) && !isMachineDashboardSession(session) && !session.worktreeRemoved ? session as SessionEntry : null;
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const seen = useInSight(place);
  const [asking, setAsking] = useState(false);
  const [proving, setProving] = useState(false);
  const [working, setWorking] = useState(false);
  const [asideDone, setAsideDone] = useState(false);
  const [done, setDone] = useState<{ ok: boolean; text: string } | null>(null);
  const busy = useRef(false);
  /** The merge that was said to have failed, and what was ticked with it. */
  const lost = useRef<{ url: string; number: number; choices: MergeChoices; afterSeq: number } | null>(null);
  const onMergingChangeRef = useRef(onMergingChange);
  onMergingChangeRef.current = onMergingChange;
  const status = (session?.rowStatus ?? null) as SessionStatusInput | null;
  const known = session ? openPrOf(session) : null;
  const recovering = Boolean(done && !done.ok && lost.current);
  const { row, pr, stacked, stackUnread, proof, recorded, empty, fresh, merged, readSeq, error, again, current } = useReadyWork(local && (known !== null || recovering) ? local : null, { seen: seen || recovering, further, asking });

  const project = local ? store.projects.find((candidate) => candidate.path === local.projectPath) : undefined;
  const ready = pr ? mergeReadiness(pr, { treatOptionalChecksAsBlocking: prefs.treatOptionalChecksAsBlocking }) : null;
  const offered = !!(local && row && pr && ready?.ok && !pr.mergeQueueEnabled && !stacked && !stackUnread && !done?.ok);
  // Only a worktree this app made is ever archived by itself, and only then is there something to choose.
  const archives = !!local?.worktreeName && mergedCleanupOn(cleanup.settings, local.projectPath);
  const target = pr ? parseGithubPrTarget(pr.url) : null;
  const workspace = local ? store.workspaces?.[local.projectPath]?.find((candidate) => candidate.path === local.cwd) : undefined;

  /** Run the post-merge sweep first so the backend records the merged workspace in its ledger before holding it. */
  const sweep = async (choices: MergeChoices) => {
    await requestMergedSweep();
    if (local && archives && afterMerge(true, choices, mergedCleanupOn(getMergedCleanup().settings, local.projectPath)) === "hold") {
      await holdMergedWorkspace(LOCAL_HOST, local.cwd, true).catch(() => {});
    }
  };
  const sweepRef = useRef(sweep);
  sweepRef.current = sweep;
  useEffect(() => () => {
    onMergingChangeRef.current?.(false);
    const pending = lost.current;
    if (pending) void sweepRef.current(pending.choices).catch(() => {});
  }, []);

  const merge = async (method: MergeMethod, choices: MergeChoices, asked: { number: number; headSha: string | undefined }) => {
    if (!local || !row || !pr || busy.current) return;
    // The computer slept over the question: what it was asked about is looked up first.
    if (!current()) return again();
    busy.current = true;
    setWorking(true);
    setDone(null);
    lost.current = null;
    onMergingChangeRef.current?.(true);
    let landed = false;
    const source = localGitSource(local.cwd);
    try {
      await mergePullRequest(source, { association: row.association, number: asked.number }, method, asked.headSha);
      noteMerge(pr.url, method);
      let kept = "";
      if (choices.deleteBranch && source.deleteMergedBranch) {
        try { await source.deleteMergedBranch(pr.number, row.association?.url); } catch (cause) { kept = ` Its branch was kept: ${source.errorMessage(cause)}`; }
      }
      setDone({ ok: true, text: `Merged #${asked.number}${kept && `.${kept}`}` });
      onMerged?.(asked.number, false);
      onMergingChangeRef.current?.(false);
      landed = true;
      await sweep(choices);
    } catch (cause) {
      // It is merged; only what comes after it did not go through, and that is tried again by itself.
      if (landed) return;
      lost.current = { url: prIdentity(pr.url), number: asked.number, choices, afterSeq: readSeq };
      setDone({ ok: false, text: source.errorMessage(cause) || errorMessage(cause) });
    } finally {
      busy.current = false;
      setWorking(false);
      again();
    }
  };

  // The answer to a merge can be lost on its way though GitHub merged it. What GitHub says afterwards counts.
  const lostRef = done && !done.ok ? lost.current : null;
  // One chat can have associations in two repositories with the same pull request number.
  // The compact branch status has no repository identity. Wait for a fresh full association read after the failure.
  const postFailureRead = !!lostRef && readSeq > lostRef.afterSeq;
  const wasMerged = postFailureRead && merged.includes(lostRef.url);
  useEffect(() => {
    const failed = lost.current;
    if (!wasMerged || !failed) return;
    lost.current = null;
    // The branch goes only with a merge that is known to be this one.
    setDone({ ok: true, text: `Merged #${failed.number}${failed.choices.deleteBranch ? ". Its branch was kept" : ""}` });
    onMerged?.(failed.number, true);
    onMergingChangeRef.current?.(false);
    void sweep(failed.choices).catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once for the merge that was found
  }, [wasMerged]);
  useEffect(() => {
    if (postFailureRead && !wasMerged) onMergingChangeRef.current?.(false);
  }, [postFailureRead, wasMerged]);

  const facts = useMemo(() => {
    const state = session ? stateFact(session) : null;
    const list: (Fact | null)[] = [
      session && sessionStatus((session.rowStatus ?? session) as SessionStatusInput).id === "turn_failed" ? { id: "failed", text: "Last turn failed", tone: "bad" } : null,
      pr ? checksFact(pr, ready?.ok) : statusChecksFact(status),
      // Why it cannot be merged, where the checks do not say it.
      pr && ready && !ready.ok && !/check/i.test(ready.label) ? { id: "blocked", text: ready.label, tone: "warn" } : null,
      stackUnread ? { id: "stack", text: "Whether it is part of a stack could not be read", tone: "warn" } : null,
      stacked ? { id: "stack", text: "Part of a stack", tone: "plain" } : null,
      pr?.mergeQueueEnabled ? { id: "queue", text: "Merges through a queue", tone: "plain" } : null,
      proofFact(proof, recorded, empty),
      pr && target && fresh && proof.state === "none" ? { id: "proof", text: "Not proved yet", tone: "plain" } : null,
      sizeFact(pr ?? (workspace?.branchAdditions !== undefined && workspace.branchDeletions !== undefined ? { additions: workspace.branchAdditions, deletions: workspace.branchDeletions } : null)),
      uncommittedFact(status, workspace?.uncommitted ?? 0),
      view ? { id: "run", text: view.ticket.note ?? view.headline.label, tone: "plain" } : session?.pipeline?.note ? { id: "run", text: session.pipeline.note, tone: "plain" } : null,
      !pr && known === null && status?.work === "committed" ? { id: "local", text: "Committed, with no pull request yet", tone: "plain" } : null,
    ];
    const said = list.filter((fact): fact is Fact => fact !== null);
    // Nothing is known but that it ended: then that is what is said.
    return said.length ? said : [{ id: "state", text: state?.label ?? "Finished", tone: "plain" as const }];
  }, [session, pr, ready?.ok, ready?.label, status, stacked, stackUnread, proof, recorded, empty, target?.repoSlug, fresh, workspace, view, known]);

  const summary = local ? context.summaryOf(local.id)?.lastReply?.trim() : null;
  const harness = session?.tabs[0]?.harness;
  const name = session?.title ?? ticketTitle(view!.ticket);
  const number = pr?.number ?? known ?? view?.ticket.pr?.number ?? null;
  const review = () => {
    if (session) {
      openAttentionSession(session);
      if (local && number !== null) showPanelTab("branch");
      else if (local && status?.work && status.work !== "none") showPanelTab("changes");
      return;
    }
    const url = view?.ticket.pr?.url ?? view?.ticket.issue?.url;
    if (url) void openExternalWebUrl(url);
  };
  // As in the sidebar's menu: not one that wants the person now, nor one that stands under a bot or another session.
  const later = !!local && !local.bot && !local.parent && !local.runWorker && !wantsPerson(local, status, session?.pipeline) && !working && !proving;
  const provable = !!(pr && target && local && fresh && pr.headSha && proof.state !== "running" && (proof.state !== "passed" || empty) && !done?.ok);

  const frame = cn("tx-row group/row relative grid min-w-0 border-t border-hairline transition-[grid-template-rows,opacity] duration-[180ms] ease-(--ease-out-strong) first:border-t-0 motion-reduce:transition-none", closing ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]");
  // Dealt with: what proved it and what could be done with it are of no use any more.
  if (done?.ok || goneAt !== null) {
    return (
      <li data-ready-row={thing.id} data-state="settled" className={frame}>
        <div className={cn("min-h-0 min-w-0", closing && "overflow-hidden")}>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-3.5">
            <span aria-hidden className="flex h-4 w-4 shrink-0 items-center justify-center">{harness && <AgentMark id={harness} decorative className="size-4" />}</span>
            <span className="min-w-0 flex-1 truncate text-body font-medium text-muted-foreground">{name}</span>
            <p role="status" className="flex items-center gap-1.5 text-support text-muted-foreground [overflow-wrap:anywhere]">{done?.ok && <span className="shrink-0 text-success"><DrawnTick /></span>}{done?.ok ? done.text : asideDone ? "Set aside until tomorrow" : "No longer ready to review"}</p>
            <Button size="sm" variant="ghost" aria-label={`Open ${name}`} onClick={review}>Open</Button>
          </div>
        </div>
      </li>
    );
  }
  // A proof that no longer holds is the thing to do first. The merge stays: whoever knows better may do it.
  const proveFirst = proof.state === "outdated";

  return (
    <li ref={setPlace} data-ready-row={thing.id} data-state="ready" className={frame}>
      <div className="flex min-w-0 gap-3 py-3.5">
      <span aria-hidden className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">{harness && <AgentMark id={harness} decorative className="size-4" />}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
            <button type="button" data-desk-open onClick={review}
              className="w-fit max-w-full truncate rounded-md text-start text-body font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">{name}</button>
            <p className="min-w-0 truncate text-support text-muted-foreground">
              {number !== null ? `PR #${number}` : waitText(thing.at || null, context.now) === "Just now" ? "Just now" : `${waitText(thing.at || null, context.now) ?? "Some time"} ago`}
              {session && <Whereabouts session={session} context={context} />}
              {!session && view && <span> · {context.placeName(view.ticket.place)}</span>}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {/* Beside what brings the work forward it only comes when somebody is at the row. Its place is kept. */}
            {later && <WithTooltip label="Set aside until tomorrow"><Button size="icon-sm" variant="ghost" aria-label={`Set ${name} aside until tomorrow`} className="opacity-0 transition-opacity duration-[90ms] group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
              onClick={() => void setAsideWithUndo([local.id], tomorrowMorning(Date.now())).then(() => { setAsideDone(true); onSetAside?.(); }, (cause: unknown) => showError(`Couldn’t set “${name}” aside`, cause))}><Moon aria-hidden /></Button></WithTooltip>}
            {provable && <Button size="sm" variant={proveFirst ? "secondary" : "ghost"} aria-expanded={proving} aria-label={`${proof.state === "none" ? "Prove it" : "Prove again"}: ${name}`} onClick={() => setProving(!proving)}>{proof.state === "none" ? "Prove it" : "Prove again"}</Button>}
            <Button size="sm" variant={offered || asking ? "ghost" : "secondary"} aria-label={`Review ${name}`} onClick={review}>Review</Button>
            {local && pr && (offered || asking || working) && (
              <MergeButton number={pr.number} url={pr.url} base={pr.base} headSha={pr.headSha} methods={pr.mergeMethods} size="sm" variant={proveFirst ? "ghost" : "secondary"} name={name}
                disabled={working || !fresh || !ready?.ok} blocked={ready && !ready.ok ? ready.label : stackUnread ? "its stack could not be read" : stacked ? "it is part of a stack now" : offered ? null : "it goes through a merge queue"} working={working} offered={offered}
                onAsking={setAsking} archive={archives ? true : null} canDeleteBranch={!isMergeRequestUrl(pr.url)} shortcutMethod={project ? pipelineSettings(project).mergeMethod : null}
                onMerge={(method, choices, asked) => void merge(method, choices, asked)} />
            )}
          </div>
        </div>
        <Facts facts={facts} />
        {summary && <p className="line-clamp-2 text-support text-muted-foreground [overflow-wrap:anywhere]" title={summary} data-testid="desk-claim">{harness ? agentName(harness) : "The agent"} says: {summary}</p>}
        {error && <p className="text-support text-muted-foreground [overflow-wrap:anywhere]" title={error}>GitHub could not be read just now, so this may be old. Merging waits until it answers.</p>}
        {done && <p role="alert" className="text-body text-destructive [overflow-wrap:anywhere]">Not merged: {done.text}</p>}
        {proving && pr && target && local && (
          <Suspense fallback={null}>
            <VerifyPrCard repoSlug={target.repoSlug} githubHost={target.githubHost} prNumber={pr.number} branch={pr.head} headSha={pr.headSha ?? ""} workspaceDir={local.cwd}
              onClose={() => { setProving(false); again(); }} onPublished={again} />
          </Suspense>
        )}
      </div>
      </div>
    </li>
  );
}
