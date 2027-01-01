import { gh } from "@/lib/api";
import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChevronDown, CircleX, GitBranch } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { isFailingCheck } from "@/lib/checks";
import { checksMarkOf, noteChecksMark } from "@/lib/panelMarks";
import { cn } from "@/lib/cn";
import { showPanelTab } from "@/lib/panelTab";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { isMac, joinKeycaps } from "@/lib/shortcuts";
import { useShortcut, useShortcutKeycaps } from "@/lib/hotkeys";
import { BRANCH_ACTIONS, BRANCH_STATES, branchError, branchStep, useBranchStep, type BranchAction, type BranchRequest } from "@/lib/branchStep";
import { MERGE_VERB, fixChecksLabel, mergeWords, noteBranchStep } from "@/lib/branchStepView";
import { createPrInstructions, githubCompareUrl } from "@/lib/gitPrompts";
import { getPrefs } from "@/lib/prefs";
import { prExternalUrl } from "@/lib/prUrl";
import { openSettingRow } from "@/lib/settingsLinks";
import type { SessionEntry } from "@/types/session";
import type { AgentEvent } from "@/types/events";

/**
 * The header's Git step, and the Git shortcuts (commit and push, create PR, pull, fix checks, merge) that
 * the command palette's rows run too. `keysOnly`: the calm local header draws no Git pill, yet the keys,
 * the palette rows and their confirmation dialogs must still work, so it mounts this with only the dialog
 * and a quiet result line.
 */
export function BranchGitButton({ session, tabId, keysOnly: noPill = false, nextStep = false }: { session: SessionEntry; tabId?: string; keysOnly?: boolean; nextStep?: boolean }) {
  const statusKey = session.tabs.map((tab) => `${tab.id}:${tab.status}`).join(",");
  const { snapshot, error: readError, refreshing, refresh } = useBranchStep(session.id, statusKey);
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<BranchRequest | null>(null);
  const [message, setMessage] = useState("");
  const [body, setBody] = useState("");
  const [draftPr, setDraftPr] = useState(false);
  const lock = useRef(false);
  const alive = useRef(true);
  const agentRun = useRef<{ tabId: string; started: boolean; acceptedAfter?: number } | null>(null);
  const latestSnapshot = useRef(snapshot);
  latestSnapshot.current = snapshot;
  const [agentPending, setAgentPending] = useState(false);
  const keycaps = useShortcutKeycaps();
  // A new saved status disables actions immediately. Once refreshed, the live
  // runtime wins: saved in_progress/waiting can survive a lost event or restart.
  const statusObservation = useRef({ key: statusKey, revision: 0 });
  if (statusObservation.current.key !== statusKey) {
    statusObservation.current = { key: statusKey, revision: snapshot?.revision ?? 0 };
  }
  const awaitingStatus = !snapshot || snapshot.revision <= statusObservation.current.revision;
  const agentWorking = agentPending || snapshot?.state === "agentWorking"
    || (awaitingStatus && session.tabs.some((tab) => tab.status === "in_progress" || tab.status === "waiting"));
  const state = agentWorking ? BRANCH_STATES.agentWorking : snapshot ? BRANCH_STATES[snapshot.state] : null;
  const agentAction = (action: BranchAction) => BRANCH_ACTIONS[action].agent || (action === "pull" && snapshot?.pullNeedsAgent);
  // `nextStep`: the pill is there only while the branch has a step to take, so it never says what cannot be done.
  const keysOnly = noPill || (nextStep && !(state?.action && !agentWorking && !readError && (running || snapshot?.actions.includes(state.action))));
  const enabled = (action: BranchAction) => !!snapshot?.actions.includes(action) && !readError && !agentWorking && !running && (!agentAction(action) || !!tabId);

  useEffect(() => {
    alive.current = true;
    let stop: (() => void) | undefined;
    let disposed = false;
    void listen<AgentEvent>("agent_event", ({ payload: event }) => {
      const tracked = agentRun.current;
      if (disposed || !tracked || event.sessionId !== session.id || event.tabId !== tracked.tabId || event.subagent) return;
      const payload = event.payload;
      if (payload.type === "turn_started") tracked.started = true;
      if (payload.type === "error" && tracked.started) setError(payload.message);
      if (payload.type === "turn_completed" && tracked.started) {
        agentRun.current = null;
        setAgentPending(false);
        if (payload.status !== "ok") setError(payload.detail ?? "The agent did not complete the Git action. See the conversation for details.");
        else setNotice("Agent finished. Review the changes before committing and pushing.");
        refresh();
      }
    }).then((unlisten) => { if (disposed) unlisten(); else stop = unlisten; }).catch(() => {});
    return () => { disposed = true; alive.current = false; stop?.(); };
  }, [session.id, refresh]);

  // A reconnect can lose the completion event. A fresh native read must still
  // release the header; never keep saying "working" after the runtime is idle.
  useEffect(() => {
    const after = agentRun.current?.acceptedAfter;
    if (snapshot && after != null && snapshot.revision > after && snapshot.state !== "agentWorking") {
      agentRun.current = null;
      setAgentPending(false);
      setNotice("Agent is idle. See the conversation for its result.");
    }
  }, [snapshot]);

  const run = async (request: BranchRequest) => {
    lock.current = true;
    setPending(null);
    setError(null);
    setNotice(null);
    const isAgent = BRANCH_ACTIONS[request.action].agent || !!request.agentPrompt || (request.action === "pull" && request.expected.pullNeedsAgent);
    setRunning(isAgent ? "Sending to agent…" : BRANCH_ACTIONS[request.action].progress);
    if (isAgent && request.tabId) {
      agentRun.current = { tabId: request.tabId, started: false };
      setAgentPending(true);
    }
    try {
      const result = await branchStep.run(session.id, request);
      if (agentRun.current) agentRun.current.acceptedAfter = latestSnapshot.current?.revision ?? 0;
      if (!isAgent || agentRun.current) setNotice(result);
    }
    catch (reason) { agentRun.current = null; setAgentPending(false); setError(branchError(reason)); }
    finally { lock.current = false; setRunning(null); refresh(false); }
  };
  const prepare = async (action: BranchAction, options?: { draft?: boolean; agentPrompt?: boolean }) => {
    if (lock.current || pending || !snapshot || !enabled(action)) return;
    lock.current = true;
    setError(null);
    setNotice(null);
    const request: BranchRequest = {
      action,
      expected: snapshot,
      tabId,
      ...(options?.draft ? { draft: true } : {}),
      ...(options?.agentPrompt ? { agentPrompt: true } : {}),
      ...(action === "createPr" && options?.agentPrompt ? { extraInstructions: createPrInstructions(getPrefs().createPrInstructions) } : {}),
    };
    try {
      request.authority = await gh.checkAuthority();
      if (!alive.current) return;
      if (BRANCH_ACTIONS[action].publishes) {
        setRunning("Checking GitHub account…");
        const account = await branchStep.account(session.id, action, request.authority);
        if (!alive.current) return;
        request.confirmedAccount = account;
      }
      if (options?.agentPrompt) {
        if (request.confirmedAccount && !request.confirmedAccount.approved) {
          setPending(request);
        } else {
          await run(request);
        }
      } else if (action === "commitPush" || action === "createPr" || action === "merge" || (request.confirmedAccount && !request.confirmedAccount.approved)) {
        setMessage(action === "createPr" ? session.title : "");
        setBody("");
        setDraftPr(!!options?.draft);
        setPending(request);
      } else {
        await run(request);
      }
    } catch (reason) { setError(branchError(reason)); }
    finally { lock.current = false; setRunning(null); }
  };
  const latest = useRef({ prepare, enabled, pending, snapshot });
  latest.current = { prepare, enabled, pending, snapshot };
  // Stable registrations keep shortcut precedence unchanged as status updates.
  const shortcuts = useMemo(() => {
    const handler = (action: BranchAction) => (event: KeyboardEvent) => {
      if (!isMac && event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "c" && event.target instanceof Element && event.target.closest(".xterm, .terminal-host")) return false;
      const now = latest.current;
      const actual = action === "commitPush" && now.snapshot?.state === "ahead" ? "push" : action;
      if (lock.current || now.pending || !now.enabled(actual) || document.querySelector('[role="dialog"], [role="alertdialog"]')) return false;
      void now.prepare(actual);
    };
    return { commitPush: handler("commitPush"), createPr: handler("createPr"), pull: handler("pull"), fixChecks: handler("fixChecks"), merge: handler("merge") };
  }, []);
  useShortcut("git.commitPush", shortcuts.commitPush);
  useShortcut("git.createPr", shortcuts.createPr);
  useShortcut("git.pull", shortcuts.pull);
  useShortcut("git.fixChecks", shortcuts.fixChecks);
  useShortcut("git.merge", shortcuts.merge);

  // The panel's Checks tab carries a red dot while a check fails, though the panel has not read the PR (PRO-394).
  useEffect(() => {
    if (!snapshot) return;
    noteChecksMark(session.id, snapshot.pr?.state === "OPEN" ? checksMarkOf([...(snapshot.pr.checks ?? []), ...(snapshot.pr.validation ?? [])]) : null);
  }, [session.id, snapshot]);
  // Failing checks say how many, in red, as the next step (PRO-394, design 05.02: "Fix 2 failing checks").
  const failing = !agentWorking && snapshot?.state === "checksFailing" ? new Set((snapshot.pr?.checks ?? []).filter(isFailingCheck).map((check) => check.name)).size : 0;
  const label = running ?? (failing ? fixChecksLabel(failing) : state?.label || "Git actions");
  const tooltip = snapshot
    ? `${state?.detail}. Base: ${snapshot.base}. Merge method: ${snapshot.mergeMethod}.${snapshot.state === "behind" ? (snapshot.pullNeedsAgent ? " The agent preserves uncommitted work while pulling." : snapshot.behindUpstream ? " Pull fast-forwards from the upstream branch." : " Pull merges the latest base into this branch.") : ""}`
    : "Reading branch status";
  const failure = error;
  // The Changes view says this same step and presses it through here (branchStepView).
  const canStep = !!state?.action && enabled(state.action) && !pending;
  const shownState = agentWorking ? "agentWorking" : snapshot?.state;
  const readable = !!snapshot && !readError;
  useEffect(() => {
    if (!snapshot || !readable || !shownState || shownState === "hidden") { noteBranchStep(session.id, null); return; }
    const action = BRANCH_STATES[shownState].action;
    noteBranchStep(session.id, {
      state: shownState, snapshot, label, action, enabled: canStep, busy: !!running, error, notice,
      run: () => { if (action) void latest.current.prepare(action); },
    });
  }, [session.id, snapshot, readable, shownState, label, canStep, running, error, notice]);
  useEffect(() => () => noteBranchStep(session.id, null), [session.id]);
  if ((!snapshot || snapshot.state === "hidden" || snapshot.state === "merged") && !error && !running && !pending) return null;
  const needsMessage = !pending?.agentPrompt && (pending?.action === "commitPush" || pending?.action === "createPr");
  const manualPrUrl = snapshot ? githubCompareUrl(snapshot.remoteUrl, snapshot.base, snapshot.branch) : null;
  // Without the pill, what the step is doing shows on the result line, so a key's action is never silent.
  const progress = notice ?? (keysOnly ? running : null);
  if (keysOnly && !failure && !progress && !pending) return null;
  return (
    <div className="flex min-w-0 items-center gap-2" data-testid={keysOnly ? "branch-git-keys" : "branch-git-button"}>
      {!keysOnly && <div className="flex shrink-0 items-center">
        <WithTooltip label={tooltip} shortcut={state?.action ? BRANCH_ACTIONS[state.action].shortcut : undefined}>
          <Button variant="outline" size="sm" className={cn("max-w-52 rounded-r-[3px]", failing && "border-destructive/30 bg-destructive/15 text-destructive hover:bg-destructive/25")} aria-label={label} data-tone={failing ? "bad" : undefined} disabled={!state?.action || !enabled(state.action) || !!pending} onClick={() => state?.action && void prepare(state.action)}>
            {running || refreshing || agentWorking ? <ProcessingMark tone="current" decorative className="size-3.5" /> : failing ? <CircleX className="size-3.5" /> : <GitBranch className="size-3.5" />}
            <span className="truncate @max-[520px]/session-header:hidden">{label}</span>
          </Button>
        </WithTooltip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="outline" size="sm" className={cn("ml-px rounded-l-[3px] px-1.5", failing && "border-destructive/30 border-l-black/15 bg-destructive/15 text-destructive hover:bg-destructive/25")} aria-label="Git actions"><ChevronDown className="size-3" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {(Object.entries(BRANCH_ACTIONS) as [BranchAction, typeof BRANCH_ACTIONS[BranchAction]][]).map(([action, definition]) => (
              <DropdownMenuItem key={action} disabled={!enabled(action) || !!pending} onSelect={() => void prepare(action)}>
                {action === "resolveConflicts" && snapshot?.state === "diverged" ? BRANCH_STATES.diverged.label : definition.label}{definition.shortcut && <span className="ml-auto pl-4 text-support text-muted-foreground">{joinKeycaps(keycaps(definition.shortcut))}</span>}
              </DropdownMenuItem>
            ))}
            {enabled("createPr") && tabId && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!!pending} onSelect={() => void prepare("createPr", { agentPrompt: true })}>Create PR with agent</DropdownMenuItem>
                <DropdownMenuItem disabled={!!pending} onSelect={() => void prepare("createPr", { draft: true, agentPrompt: true })}>Create draft PR</DropdownMenuItem>
              </>
            )}
            {enabled("commitPush") && tabId && (
              <DropdownMenuItem disabled={!!pending} onSelect={() => void prepare("commitPush", { agentPrompt: true })}>Commit and push with agent</DropdownMenuItem>
            )}
            {manualPrUrl && (
              <DropdownMenuItem onSelect={() => void openExternalWebUrl(manualPrUrl).catch((reason) => setError(branchError(reason)))}>Create PR manually</DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => openSettingRow("git.createPrInstructions")}>PR instructions…</DropdownMenuItem>
            <DropdownMenuSeparator />
            {snapshot?.pr && <DropdownMenuItem onSelect={() => showPanelTab("branch")}>Show checks</DropdownMenuItem>}
            {snapshot?.pr && <DropdownMenuItem onSelect={() => void openExternalWebUrl(prExternalUrl(snapshot.pr!.url, getPrefs().openPrIn, session.issue?.provider === "linear" ? session.issue.url : null)).catch((reason) => setError(branchError(reason)))}>Open pull request</DropdownMenuItem>}
            <DropdownMenuItem disabled={refreshing} onSelect={() => refresh()}>Refresh Git status</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}
      {failure ? <span role="alert" className="max-w-48 truncate text-body text-destructive" title={failure}>{failure}</span>
        : progress && <span role="status" className="max-w-48 truncate text-support text-muted-foreground" title={progress}>{progress}</span>}
      <Dialog open={!!pending} onOpenChange={(open) => { if (!open) setPending(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{pending?.draft ? "Create draft PR" : pending?.action === "merge" ? `Merge${pending.expected.pr ? ` #${pending.expected.pr.number}` : ""} into ${pending.expected.base.replace(/^origin\//, "")}?` : pending ? BRANCH_ACTIONS[pending.action].label : "Git action"}</DialogTitle>
            <DialogDescription>
              {pending?.action === "commitPush" && !pending.agentPrompt ? "Commit all staged, unstaged and new files in this checkout, then push to origin. " : null}
              {pending?.action === "commitPush" && pending.agentPrompt ? "Ask the agent to commit uncommitted changes and push this branch. " : null}
              {pending?.action === "createPr" && pending.agentPrompt ? `Ask the agent to commit, push, review the diff and open a${pending.draft ? " draft" : ""} pull request into ${pending.expected.base}. ` : null}
              {pending?.action === "merge" ? `${mergeWords(pending.expected.mergeMethod, pending.expected.base)} Everyone who works from ${pending.expected.base.replace(/^origin\//, "")} gets it, and only a new change can take it back. ` : null}
              {pending?.confirmedAccount && <>{pending.action === "merge" ? "GitHub account" : "Push as"}: <strong>{pending.confirmedAccount.login}</strong>. {pending.confirmedAccount.approved ? "Publishing is approved for this session." : "Allow publishing from this session with this account?"}</>}
            </DialogDescription>
          </DialogHeader>
          {pending?.confirmedAccount && <p className="mb-3 break-all text-support text-muted-foreground">{pending.confirmedAccount.destination}</p>}
          {needsMessage && <label className="block text-body">{pending?.action === "createPr" ? "PR title" : "Commit message"}<input autoFocus className="mt-1 w-full rounded-md border border-hairline bg-transparent px-3 py-2" value={message} onChange={(event) => setMessage(event.target.value)} /></label>}
          {needsMessage && pending?.action === "createPr" && <label className="mt-3 block text-body">Description<textarea className="mt-1 min-h-24 w-full rounded-md border border-hairline bg-transparent px-3 py-2" value={body} onChange={(event) => setBody(event.target.value)} /></label>}
          {needsMessage && pending?.action === "createPr" && (
            <label className="mt-2 flex items-center gap-2 text-body text-muted-foreground">
              <input type="checkbox" checked={draftPr} onChange={(event) => setDraftPr(event.target.checked)} />
              Draft pull request
            </label>
          )}
          <DialogFooter>
            {pending?.action === "merge" && <Button variant="ghost" className="me-auto" onClick={() => { setPending(null); showPanelTab("branch"); }}>Other ways to merge</Button>}
            <Button variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
            {needsMessage && pending?.action === "createPr" && tabId && (
              <Button variant="outline" onClick={() => pending && void run({ ...pending, message, body, draft: draftPr, agentPrompt: true, extraInstructions: getPrefs().createPrInstructions })}>
                Let agent write PR
              </Button>
            )}
            <Button disabled={!pending || (needsMessage && !message.trim())} onClick={() => pending && void run({ ...pending, message, body, ...(pending.action === "createPr" ? { draft: pending.draft ?? draftPr } : {}) })}>{pending?.action === "merge" ? MERGE_VERB[pending.expected.mergeMethod] : pending ? BRANCH_ACTIONS[pending.action].label : "Continue"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
