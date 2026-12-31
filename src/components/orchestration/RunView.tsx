import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { FoldBody } from "@/components/ui/Fold";
import { Blank, Facts, NeedsYou, Notice, Page, PageHeader, Section, StateWord, type NeedsYouItem, type Tone } from "@/components/ui/page";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { LiveSwarmBoard } from "@/components/orchestration/LiveSwarmBoard";
import { PieceDetail } from "@/components/orchestration/PieceDetail";
import { MergeList, modeWarning, PieceBoard, PieceList, PieceMap } from "@/components/orchestration/PieceViews";
import { codeClass, CommandCard, fieldClass, ModelName, Prose, Unbroken, type Act } from "@/components/orchestration/runParts";
import { Check, Network, X } from "@/icons";
import { useMinute } from "@/lib/statusTime";
import { agent as agentApi, errorMessage, fs, orchestration } from "@/lib/api";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import { modeLabel } from "@/lib/models";
import {
  AUTO_STEP_LABEL, budgetText, capAt, changedFiles, currentMerge, dollarsText, donePieces, estimateText, limitsText, mainWindow, mergeButton, mergeNote, mergeRows, mergeSubtitle, noteRun, numberList,
  pieceCheck, pieceGroup, pieceNumbers, planOf, progressText, readOnlyPieces, refusalOf, requestOrchestratorSettings, resetClock, RUN_STATE_LABEL, shortCommit, stuckText, unresolvedMerge, useRun, waitsForReset, windowName, withoutPiece,
} from "@/lib/orchestration";
import { PLAN_A_RUN_PROMPT } from "@/lib/orchestrateStart";
import { showPanelTab } from "@/lib/panelTab";
import { familyNeeds, pieceSpend, runSpend, tryOf, type Need } from "@/lib/runFamily";
import { useSessionRowStatuses } from "@/lib/sessionRowStatus";
import { selectSession, setActiveTab, useSessionStore } from "@/lib/sessions";
import { SWARM_LAUNCHED_EVENT, consumePendingSwarmOpen, swarmEventTargetsSession, useResolvedSwarmId } from "@/lib/swarmCommand";
import type { SwarmSnapshot } from "@/lib/swarmClient";
import { relativeTime } from "@/lib/time";
import { formatCost } from "@/components/session/SessionCost";
import { SESSION_STATUSES } from "@terminalx/portable/sessionStatus";
import type { Cap, OrchestratorLimits, Run, RunEvent, RunLimits, RunPiece, RunPlan, RunPlanPiece } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

export { PLAN_A_RUN_PROMPT };

/** The open piece's panel is the window's right column (18.01–18.04) once the Run view and it have this much room together. */
const PIECE_COLUMN_AT = 900;

/** Whether the run view and the column beside it are wide enough for the piece to open in the column. Their sum
 * does not change as the panel moves between them, so the choice never flips on its own move. */
function useWideBeside(view: HTMLElement | null, column: HTMLElement | null | undefined): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (!view || !column) { setWide(false); return; }
    const measure = () => setWide(view.getBoundingClientRect().width + column.getBoundingClientRect().width >= PIECE_COLUMN_AT);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    observer.observe(column);
    return () => observer.disconnect();
  }, [view, column]);
  return wide;
}

/** The run itself, or the team of a live swarm this session coordinates. */
export type RunViewMode = "run" | "team";
type PiecesView = "list" | "board" | "map";
/** How each run's pieces were last looked at, while the window lives. */
const piecesViews = new Map<string, PiecesView>();

/**
 * A session's Run view: the run it leads, or how to start one. It answers one question by where the run is: is this
 * plan right, how far is it and who is stuck, is the result safe to merge. `pieceColumn` is the window's right column,
 * beside the title bar, where an open piece is shown when there is room (PRO-383); without it the piece opens under its row.
 */
export function RunView({ session, onShowChat, pieceColumn, swarmId, initialMode }: {
  session: SessionEntry;
  onShowChat: () => void;
  pieceColumn?: HTMLElement | null;
  swarmId?: string | null;
  initialMode?: RunViewMode;
}) {
  const run = useRun(session.id);
  const { swarmId: effectiveSwarmId } = useResolvedSwarmId(swarmId ?? null, session.id);
  // Until the person picks, a live team is what a session without a run has to show.
  const [picked, setPicked] = useState<RunViewMode | null>(() => (consumePendingSwarmOpen() ? "team" : initialMode ?? null));
  const [view, setView] = useState<HTMLDivElement | null>(null);
  const wide = useWideBeside(view, pieceColumn);

  useEffect(() => {
    const onSwarmLaunched = (event: Event) => {
      const detail = (event as CustomEvent<SwarmSnapshot>).detail;
      if (!swarmEventTargetsSession(detail, session.id)) return;
      consumePendingSwarmOpen();
      setPicked("team");
    };
    window.addEventListener(SWARM_LAUNCHED_EVENT, onSwarmLaunched);
    return () => window.removeEventListener(SWARM_LAUNCHED_EVENT, onSwarmLaunched);
  }, [session.id]);

  if (run === undefined) {
    return (
      <div role="status" aria-label="Reading the run" className="flex min-h-0 flex-1 flex-col" data-testid="run-view">
        <Page><SkeletonRows rows={5} /></Page>
      </div>
    );
  }
  const mode: RunViewMode = effectiveSwarmId ? picked ?? (run ? "run" : "team") : "run";
  return (
    <div ref={setView} className="flex min-h-0 flex-1 flex-col bg-chat" data-testid="run-view" data-run-state={run?.state ?? "none"}>
      {effectiveSwarmId && (
        <div className="flex shrink-0 px-4 pt-3" data-testid="run-view-switch">
          <Segmented aria-label="Show" value={mode} onChange={setPicked} options={[{ value: "run", label: run ? "Run" : "Plan a run" }, { value: "team", label: "Team" }]} />
        </div>
      )}
      {mode === "team"
        ? <TeamPanel swarmId={effectiveSwarmId!} />
        : run ? <RunBoard key={run.id} run={run} lead={session} onShowChat={onShowChat} column={wide ? pieceColumn ?? null : null} /> : <NoRun session={session} onShowChat={onShowChat} />}
    </div>
  );
}

function TeamPanel({ swarmId }: { swarmId: string }) {
  const { sessions } = useSessionStore();
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="run-swarm-panel">
      <LiveSwarmBoard key={swarmId} swarmId={swarmId} className="min-h-0 flex-1" onSelectWorker={(worker) => { if (sessions.some((session) => session.id === worker.id)) selectSession(worker.id); }} />
    </div>
  );
}

/** One action at a time, and why the last one was refused. */
function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; piece?: string } | null>(null);
  const act = async (name: string, work: () => Promise<Run | null>) => {
    if (busy) return false;
    setBusy(name);
    setError(null);
    try {
      const run = await work();
      if (run) noteRun(run);
      return true;
    } catch (e) {
      const refusal = refusalOf(e);
      setError({ message: refusal.message, piece: refusal.details?.piece });
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, act, clear: () => setError(null) };
}

const NO_STATUS = SESSION_STATUSES.find((status) => status.id === "no_changes")!;

/**
 * What each piece has cost, the run's spend, and what waits on the person: the
 * run's record of each try (PRO-275), with a current worker read from its
 * session as that changes (PRO-281).
 */
function useRunLedger(run: Run, lead: SessionEntry) {
  const { sessions } = useSessionStore();
  const byId = useMemo(() => new Map(sessions.map((entry) => [entry.id, entry])), [sessions]);
  const workers = useMemo(() => run.pieces.flatMap((piece) => (piece.worker && byId.get(piece.worker.sessionId) ? [byId.get(piece.worker.sessionId)!] : [])), [run, byId]);
  const statuses = useSessionRowStatuses(useMemo(() => [lead, ...workers], [lead, workers]));
  return useMemo(() => {
    const spend = runSpend(run, byId);
    const spent = new Map(run.pieces.map((piece) => [piece.id, pieceSpend(piece, byId)]));
    // `$0.61`, `$0.61+` when a model's tokens are not in it, `null` before any cost was read.
    const costOf = (piece: RunPiece) => {
      const { cost, unpriced } = spent.get(piece.id) ?? { cost: null, unpriced: [] };
      return cost == null ? null : `${formatCost(cost)}${unpriced.length ? "+" : ""}`;
    };
    const unpriced = [...spent.values()].some((piece) => piece.unpriced.length > 0) || !!run.costUnpricedModels?.length;
    // The lead's own chat is in front of the person already: the Run view lists what its run waits on.
    const needs = familyNeeds({ lead, leadStatus: NO_STATUS, run, workers, statusOf: (id) => statuses[id] ?? NO_STATUS, spend }).filter((need) => need.text !== "The plan waits for your approval");
    return { spend, unpriced, costOf, needs };
  }, [run, byId, lead, workers, statuses]);
}


/** Where the run stands, as the word beside its name. A run that waits for this person says so, whatever its workers do. */
function stateOf(run: Run): { tone: Tone; text: string; live?: boolean } {
  const stuck = run.pieces.some((piece) => pieceGroup(piece) === "needsYou");
  const moving = run.pieces.some((piece) => pieceGroup(piece) === "working");
  const merge = mergeButton(run);
  if (run.state === "awaitingApproval") return { tone: "attention", text: RUN_STATE_LABEL[run.state] };
  if (run.state === "needsYou") return waitsForReset(run) ? { tone: "neutral", text: `Paused until ${resetClock(run.pause!.resumeAt!)}` } : { tone: "attention", text: RUN_STATE_LABEL[run.state] };
  if (run.state === "failed") return { tone: "failed", text: RUN_STATE_LABEL.failed };
  if (run.state === "done") return { tone: "done", text: RUN_STATE_LABEL.done };
  if (run.state === "stopped" || run.state === "planned") return { tone: "neutral", text: RUN_STATE_LABEL[run.state] };
  if (run.mergeUnderWay) return { tone: "working", text: RUN_STATE_LABEL.merging, live: true };
  if (stuck && !moving) return { tone: "attention", text: "Needs you" };
  if (merge && !merge.disabled) return run.merge?.into ? { tone: "attention", text: "Merge not finished" } : { tone: "attention", text: "Ready to merge" };
  return { tone: "working", text: RUN_STATE_LABEL[run.state], live: true };
}

function RunBoard({ run, lead, onShowChat, column }: { run: Run; lead: SessionEntry; onShowChat: () => void; /** Where the open piece goes, when it has the window's right column. */ column: HTMLElement | null }) {
  const ledger = useRunLedger(run, lead);
  const [selected, setSelected] = useState<string | null>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [editingPlan, setEditingPlan] = useState(false);
  const [view, setView] = useState<PiecesView>(() => piecesViews.get(run.id) ?? "list");
  const { busy, error, act, clear } = useAction();
  const editable = run.state === "awaitingApproval" || run.state === "planned";
  const numbers = useMemo(() => pieceNumbers(run), [run]);
  const piece = run.pieces.find((candidate) => candidate.id === selected) ?? null;
  // Once results are being brought together, the list is the merge. A run whose lead took a piece over records
  // that call under `merge` too, before any merge began: `into` says one did.
  const merging = !editable && (!!run.merge?.into || run.state === "merging");
  // Before the first merge every result is simply ready: the list keeps saying what each piece did.
  const mergeBegan = merging && !!run.merge?.into;
  const mergeAction = mergeButton(run);
  const state = stateOf(run);
  const files = useMemo(() => (merging || run.state === "done" ? changedFiles(run) : []), [run, merging]);
  const merge = (skip: string[] = []) => act("merge", () => orchestration.merge(run.id, { skip }));
  // Under the list or its row, an opened piece may start below the edge of the page: bring its top into view.
  useEffect(() => {
    if (selected && !column) slot?.scrollIntoView?.({ block: "nearest" });
  }, [selected, slot, column]);
  // Pressing the open piece's row closes it, as any row that unfolds does.
  const toggle = (id: string) => setSelected((now) => (now === id ? null : id));
  const save = (plan: RunPlan) => act("save", () => orchestration.updatePlan(run.id, plan));
  const change = (id: string, patch: Partial<RunPlanPiece>) => {
    const plan = planOf(run);
    return save({ ...plan, pieces: plan.pieces.map((candidate) => (candidate.id === id ? { ...candidate, ...patch } : candidate)) });
  };
  const stop = async (discard: boolean) => {
    const yes = await confirmInApp(discard
      ? { title: "Discard this plan?", body: "Nothing has started. The main agent can write another plan.", action: "Discard plan", destructive: true }
      : { title: "Stop this run?", body: "Its agents stop where they are. What is done stays done, and their branches are kept.", action: "Stop run", destructive: true });
    if (yes) void act("stop", async () => (await orchestration.stop(run.id)).run);
  };
  const renderSlot = () => (column ? null : <li key="slot" ref={setSlot} className="tx-unfold list-none scroll-mt-20 ps-10 pe-3 pt-2" />);

  const actions = editingPlan ? undefined : editable ? <>
    <Button variant="ghost" disabled={!!busy} onClick={() => void stop(true)}>Discard</Button>
    <Button variant="secondary" disabled={!!busy} onClick={() => setEditingPlan(true)}>Edit plan</Button>
    {run.state === "awaitingApproval"
      ? <Button variant="accent" busy={busy === "approve"} disabled={!!busy} onClick={() => void act("approve", async () => (await orchestration.approve(run.id)).run)}>Approve and start</Button>
      // A project that asks for no approval (PRO-365): the person starts the plan as last saved, never while a change is being saved.
      : <Button variant="accent" busy={busy === "start"} disabled={!!busy} title={busy === "save" || busy === "limits" ? "Saving your change first" : undefined} onClick={() => void act("start", async () => (await orchestration.start(run.id)).run)}>Start run</Button>}
  </> : run.state === "done" ? <Button variant="accent" title="Opens the branch beside the chat, where its pull request is made" onClick={() => showPanelTab("branch")}>Review the branch</Button>
    : run.state === "stopped" || run.state === "failed" ? <PlanAgain session={lead} onShowChat={onShowChat} />
    : <>
      <Button variant={mergeAction && !mergeAction.disabled ? "ghost" : "secondary"} disabled={!!busy} onClick={() => void stop(false)}>Stop run</Button>
      {/* Merge is there once it can be pressed: until then the line under the name says what it waits for. */}
      {mergeAction && (run.mergeUnderWay || !mergeAction.disabled) && (
        <Button variant="accent" busy={busy === "merge" || !!run.mergeUnderWay} disabled={!!busy || mergeAction.disabled} aria-label={mergeAction.label} data-testid="run-merge" onClick={() => void merge()}>{mergeAction.label}</Button>
      )}
    </>;

  return (
    <Page width={view === "list" ? "list" : "wide"}>
      {editingPlan && editable
        ? <PlanForm run={run} busy={busy === "save"} onCancel={() => setEditingPlan(false)} onSave={async (plan) => { if (await save(plan)) setEditingPlan(false); }} />
        : (
          <PageHeader
            title={<span className="line-clamp-3" title={run.goal.length > 120 ? run.goal : undefined}>{run.goal}</span>}
            accessory={<span data-testid="run-state"><StateWord tone={state.tone} live={state.live}>{state.text}</StateWord></span>}
            lead={<span data-testid="run-subtitle">{merging ? mergeSubtitle(run) : editable ? planLead(run) : run.state === "stopped" ? <>{run.pieces.some((piece) => piece.attempts > 0 || piece.tries?.length) && `${progressText(run)}. `}{run.reason && <span role="status">{run.reason}</span>}</> : `${progressText(run)}. ${startedText(run)}`}</span>}
            actions={actions}
          >
            {!editable && run.state !== "done" && <RunProgress run={run} spend={ledger.spend} unpriced={ledger.unpriced} busy={!!busy} act={act} />}
          </PageHeader>
        )}
      <Alerts run={run} lead={lead} needs={ledger.needs} error={error?.message} busy={!!busy} act={act} onDismiss={clear} onOpen={setSelected} onShowChat={onShowChat} />
      {editable && <PlanSummary run={run} busy={!!busy} act={act} />}
      <Section
        title="Pieces" count={run.pieces.length} className="min-w-0" data-testid="run-pieces"
        actions={run.pieces.length > 1 && <Segmented aria-label="Show pieces as" value={view} onChange={(next) => { piecesViews.set(run.id, next); setView(next); }} options={[{ value: "list", label: "List" }, { value: "board", label: "Board" }, { value: "map", label: "Map", title: "How the pieces depend on each other" }]} />}
      >
        {merging && <MergeLine run={run} />}
        {view === "board" ? <PieceBoard run={run} selected={selected} onSelect={toggle} />
          : view === "map" ? <PieceMap run={run} selected={selected} onSelect={toggle} />
          : mergeBegan ? <MergeList run={run} selected={selected} onSelect={toggle} renderSlot={renderSlot} />
          : <PieceList run={run} selected={selected} editable={editable} busy={!!busy} refused={error?.piece} costOf={ledger.costOf} onSelect={toggle} onChange={change} renderSlot={renderSlot} />}
        {view !== "list" && piece && !column && <div className="mt-4 border-t border-hairline pt-4"><h3 className="mb-3 text-body font-medium">{numbers[piece.id]}. {piece.title}</h3><div ref={setSlot} className="scroll-mt-12" /></div>}
        {mergeBegan && <MergeFootnote run={run} />}
      </Section>
      {merging && <FinalChecks run={run} />}
      {files.length > 0 && <ChangedFiles files={files} open={run.state === "done" && files.length <= 12} />}
      {!editable && <div className="flex flex-col gap-3"><RunEvents run={run} numbers={numbers} onSelect={setSelected} /><AboutRun run={run} lead={lead} /></div>}
      {piece && (
        <PieceDetail
          key={piece.id}
          run={run}
          piece={piece}
          number={numbers[piece.id]}
          editable={editable}
          column={column}
          slot={slot}
          busy={!!busy}
          cost={ledger.costOf(piece)}
          act={act}
          onShowChat={onShowChat}
          onClose={() => setSelected(null)}
          onSendBack={() => void act("sendBack", () => orchestration.sendBack(run.id, piece.id))}
          onResolve={() => void act("resolve", () => orchestration.resolveInLead(run.id, piece.id))}
          onSkip={() => void merge([piece.id])}
          onSave={(patch) => change(piece.id, patch)}
          onRemove={async () => { if (await save(withoutPiece(planOf(run), piece.id))) setSelected(null); }}
        />
      )}
    </Page>
  );
}

function planLead(run: Run): string {
  const count = `${run.pieces.length} ${run.pieces.length === 1 ? "piece" : "pieces"}, each done by its own agent on its own branch.`;
  return run.state === "awaitingApproval" ? `${count} Nothing starts until you approve.` : `${count} This repository starts runs without asking: start it here, or the main agent does.`;
}

function startedText(run: Run): string {
  const when = (at: string) => {
    const since = relativeTime(at);
    return since === "now" ? "just now" : /^\d/.test(since) ? `${since} ago` : since;
  };
  if (run.approval) return `You approved it ${when(run.approval.at)}.`;
  if (run.startedByPerson) return `You started it ${when(run.startedByPerson.at)}.`;
  return "Started without asking, as this repository is set.";
}

/** Everything on the page that is not as it should be, most pressing first: what was refused, why the run is paused, and who waits for an answer. */
function Alerts({ run, lead, needs, error, busy, act, onDismiss, onOpen, onShowChat }: { run: Run; lead: SessionEntry; needs: Need[]; error?: string; busy: boolean; act: Act; onDismiss: () => void; onOpen: (id: string) => void; onShowChat: () => void }) {
  const items = needsItems({ run, lead, needs, busy, act, onOpen, onShowChat });
  const reason = run.reason && (run.state === "failed" || run.state === "merging") ? run.reason : null;
  if (!error && !items.length && !reason && run.state !== "needsYou") return null;
  return (
    <div className="flex flex-col gap-3">
      {error && <Notice tone="failed" title="That did not go through" onDismiss={onDismiss}><Prose text={error} /></Notice>}
      {run.state === "needsYou" && <PausedNotice run={run} busy={busy} act={act} />}
      {items.length > 0 && <div data-testid="run-needs"><NeedsYou items={items} /></div>}
      {reason && <Notice tone="failed" action={run.state === "failed" ? <Button size="sm" variant="secondary" onClick={onShowChat}>Open chat</Button> : undefined}><Prose text={reason} /></Notice>}
    </div>
  );
}

/** What waits for this person: each stuck piece with the cause and the first thing to try, then each agent that asks something. */
function needsItems({ run, lead, needs, busy, act, onOpen, onShowChat }: { run: Run; lead: SessionEntry; needs: Need[]; busy: boolean; act: Act; onOpen: (id: string) => void; onShowChat: () => void }): NeedsYouItem[] {
  if (run.state === "stopped" || run.state === "done") return [];
  const numbers = pieceNumbers(run);
  const say = (text: string) => <span className="block whitespace-normal break-words"><Prose text={text} /></span>;
  // Paused at its limit, what asks a model waits for the limit: the notice above says so.
  const paused = run.state === "needsYou";
  const asked = new Set(needs.flatMap((need) => tryOf(run, need.sessionId)?.piece.id ?? []));
  const pieces = run.pieces.flatMap((piece): NeedsYouItem[] => {
    if (pieceGroup(piece) !== "needsYou") return [];
    const base = { id: piece.id, title: `${numbers[piece.id]}. ${piece.title}`, onOpen: () => onOpen(piece.id) };
    const button = (label: string, onClick: () => void) => <Button size="sm" variant="secondary" disabled={busy} onClick={onClick}>{label}</Button>;
    if (unresolvedMerge(piece)) {
      const row = mergeRows(run).find((candidate) => candidate.piece.id === piece.id);
      const state = currentMerge(piece)!.state;
      return [{ ...base, note: say(`${row ? mergeNote(run, row) : "Not merged"}.`), actions: paused || state === "failed" || run.mergeUnderWay ? undefined : button("Send back to fix", () => void act("sendBack", () => orchestration.sendBack(run.id, piece.id))) }];
    }
    if (piece.state === "verifying") {
      const session = pieceCheck(piece)?.review?.verifiers.find((verifier) => verifier.waiting)?.session;
      return [{ ...base, note: "The reviewer asks you something.", actions: session && button("Answer", () => {
        selectSession(session.sessionId);
        if (session.tabId) void setActiveTab(session.sessionId, session.tabId).catch(console.error);
      }) }];
    }
    const held = run.pieces.filter((other) => other.state === "queued" && other.dependsOn.includes(piece.id)).map((other) => numbers[other.id]);
    // Its agent asks something: that answer comes first, and the line below for the agent would say it twice.
    if (asked.has(piece.id)) return [];
    return [{ ...base, note: say(`${stuckText(run, piece)}${held.length ? ` ${held.length === 1 ? `Piece ${held[0]} waits` : `Pieces ${numberList(held)} wait`} for it.` : ""}`), actions: paused ? undefined : button("Give to main agent", () => void act("takeOver", () => orchestration.takeOver(run.id, piece.id))) }];
  });
  const others = needs.filter((need) => !need.piece).map((need): NeedsYouItem => {
    const piece = tryOf(run, need.sessionId)?.piece;
    if (need.sessionId !== lead.id) {
      return { id: need.sessionId, title: piece ? `${numbers[piece.id]}. ${piece.title}` : need.text, note: piece ? need.text.replace(`${piece.title}: `, "") : undefined, onOpen: () => selectSession(need.sessionId), actions: <Button size="sm" variant="secondary" onClick={() => selectSession(need.sessionId)}>Answer</Button> };
    }
    return { id: need.text, title: need.text.replace(/^Lead: /, "The main agent: "), ...(need.text.startsWith("Lead: ") ? { onOpen: onShowChat, actions: <Button size="sm" variant="secondary" onClick={onShowChat}>Answer</Button> } : { note: "Change the limits above, or stop the run." }) };
  });
  return [...pieces, ...others];
}

/** The defaults of a run stored by a runtime older than PRO-280, which sends no limits. */
const DEFAULTS = { workers: 4, dollars: 15, points: 25, ceiling: 85 } as const;
const limitsOf = (run: Run): RunLimits => run.limits ?? DEFAULTS;

/** A number typed into a field: saved when the field is left or Enter is pressed, only when it is in range. */
function LimitField({ label, value, min, max, step = 1, prefix, suffix, disabled, onSave }: {
  label: string; value: number; min: number; max: number; step?: number; prefix?: string; suffix?: string; disabled: boolean; onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const next = Number(draft.trim());
    setDraft(null);
    if (draft.trim() !== "" && Number.isFinite(next) && next >= min && next <= max && next !== value) onSave(next);
  };
  return (
    <label className="tx-field inline-flex h-7 items-center gap-1 rounded-[9px] px-2.5 text-body">
      {prefix && <span className="text-muted-foreground">{prefix}</span>}
      {/* No stepper arrows, and as wide as what it holds. */}
      <input
        type="number" inputMode="decimal" aria-label={label} min={min} max={max} step={step} disabled={disabled}
        className="bg-transparent tabular-nums outline-none [appearance:textfield] disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        style={{ width: `${Math.max(1, (draft ?? String(value)).length) + 0.5}ch` }}
        value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
      />
      {suffix && <span className="text-muted-foreground">{suffix}</span>}
    </label>
  );
}

/** A budget or the window level of this run (PRO-335): its field, or that it has none, and the button that switches between them.
 * Turned back on, it starts from `fallback`. */
function CapLimitField({ value, offLabel, offText, fallback, ...field }: Omit<Parameters<typeof LimitField>[0], "value" | "onSave"> & {
  value: Cap; offLabel: string; offText: string; fallback: number; onSave: (value: Cap) => void;
}) {
  const off = value === "none";
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {off ? <span className="text-foreground">{offText}</span> : <LimitField {...field} value={value} />}
      <Button size="sm" variant="ghost" aria-label={`${field.label}: ${off ? "Set a limit" : offLabel}`} disabled={field.disabled} onClick={() => field.onSave(off ? fallback : "none")}>{off ? "Set a limit" : offLabel}</Button>
    </span>
  );
}

/** This run's own limits: the project's settings until the person changes them here. */
function LimitsEditor({ run, busy, act }: { run: Run; busy: boolean; act: Act }) {
  const limits = limitsOf(run);
  const save = (patch: Partial<RunLimits>) => void act("limits", () => orchestration.setLimits(run.id, { ...limits, ...patch }));
  const usage = run.usage;
  // Before any login is known (an old runtime), both forms are offered.
  const subscription = usage ? !!usage.subscription || !usage.apiKey : true;
  const apiKey = usage ? !!usage.apiKey || !usage.subscription : true;
  const windows = usage?.windows ?? [];
  const line = (label: string, control: ReactNode) => <div className="contents"><span className="self-center text-muted-foreground">{label}</span><span>{control}</span></div>;
  return (
    <div role="group" aria-label="Limits for this run" className="flex flex-col gap-3 pt-3 text-body">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2">
        {line("Agents at once", <LimitField label="Agents at once in this run" value={limits.workers} min={1} max={50} disabled={busy} onSave={(workers) => save({ workers })} />)}
        {apiKey && line("API spend, at most", <CapLimitField label="Dollars this run may spend" value={limits.dollars} offLabel="No limit" offText="No limit" fallback={DEFAULTS.dollars} min={0.01} max={10000} step={0.01} prefix="$" disabled={busy} onSave={(dollars) => save({ dollars })} />)}
        {subscription && line("Subscription window, at most", <CapLimitField label="Share of a usage window this run may use" value={limits.points} offLabel="No limit" offText="No limit" fallback={DEFAULTS.points} min={1} max={100} suffix="%" disabled={busy} onSave={(points) => save({ points })} />)}
        {subscription && line("Pause when a window is", <CapLimitField label="Pause when a window passes" value={limits.ceiling} offLabel="Never pause" offText="Never, it may fill the window" fallback={DEFAULTS.ceiling} min={1} max={100} suffix="% full" disabled={busy} onSave={(ceiling) => save({ ceiling })} />)}
      </div>
      {windows.length > 0 && (
        <p className="text-muted-foreground" data-testid="run-windows">{windows.map((window) => `Your ${windowName(window)} window is ${Math.round(window.percent)}% full now${window.resetsAt ? ` and resets at ${resetClock(window.resetsAt)}` : ""}.`).join(" ")} Everything else you run draws on it too.</p>
      )}
    </div>
  );
}

/** One line on what the run may use, with the editor that unfolds under it. */
function LimitsLine({ run, busy, act, children, ...props }: { run: Run; busy: boolean; act: Act; children: ReactNode; "data-testid"?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div {...props}>
      <span>{children}</span>{" "}
      {run.limits && !["done", "stopped", "failed"].includes(run.state) && <Button variant="link" size="xs" className="h-auto px-0" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Done" : "Change limits"}</Button>}
      <FoldBody open={open} lazy><LimitsEditor run={run} busy={busy} act={act} /></FoldBody>
    </div>
  );
}

/** How far the run is: a segment a piece, filled as they are done, and under it what the run has used of what it may. */
function RunProgress({ run, spend, unpriced, busy, act }: { run: Run; spend: number | null; unpriced: boolean; busy: boolean; act: Act }) {
  const done = new Set(donePieces(run).map((piece) => piece.id));
  return (
    <div className="flex flex-col gap-3" data-testid="run-progress">
      <div aria-hidden className="tx-run-bar flex gap-1">
        {run.pieces.map((piece) => {
          const group = pieceGroup(piece);
          return <span key={piece.id} data-segment={done.has(piece.id) ? "settled" : group === "settled" ? "open" : group} title={piece.title} className="h-1 flex-1 rounded-full" />;
        })}
      </div>
      <LimitsLine run={run} busy={busy} act={act} data-testid="run-budget"><span className="text-support text-muted-foreground"><UsageText run={run} spend={spend} unpriced={unpriced} /></span></LimitsLine>
    </div>
  );
}

/** What the run has used, against what it may (PRO-280, PRO-361, PRO-383): a subscription's window first, as that is what runs out,
 * and the dollars after it. `spend` is what its agents' tries cost so far as their sessions record it (PRO-273), every try included. */
function UsageText({ run, spend, unpriced }: { run: Run; spend: number | null; unpriced: boolean }) {
  const limits = limitsOf(run);
  const dollars = spend ?? run.usage?.dollars ?? 0;
  // A runtime older than PRO-280 sends the plan's budget only.
  const cap: Cap | undefined = run.limits ? limits.dollars : run.budget.dollars;
  const allowed = capAt(cap);
  const window = run.usage?.subscription ? mainWindow(run) : null;
  const points = capAt(limits.points);
  const ceiling = capAt(limits.ceiling);
  // A subscription's dollars are what its tokens would cost on an API key: no dollar budget applies to them.
  const notBilled = !!run.usage?.subscription && !run.usage.apiKey;
  const strong = (text: string, over: boolean) => <span className={cn("tabular-nums", over ? "text-destructive" : "text-foreground")}>{text}</span>;
  const cost = `${unpriced ? "at least " : ""}$${dollars.toFixed(2)}`;
  return <>
    {window && <>
      <span data-testid="run-points">Used {strong(`${Math.round(window.points)}%`, points !== null && window.points >= points)} of your {windowName(window)} window{points !== null ? `, of ${points}% allowed` : ", with no limit set"}.</span>{" "}
      <span data-testid="run-window">The window is {Math.round(window.percent)}% full{window.resetsAt ? ` and resets at ${resetClock(window.resetsAt)}` : ""}{ceiling === null ? ", and the run may fill it" : `; the run pauses at ${ceiling}%`}.</span>{" "}
    </>}
    {!(notBilled && dollars === 0) && (
      <span data-testid="run-spend">
        {notBilled ? <>That is {strong(cost, false)} at API prices, not billed.</>
          : allowed !== null ? <>Spent {strong(cost, dollars >= allowed)} of ${allowed.toFixed(2)}.</>
          : <>Spent {strong(cost, false)}{cap === "none" ? ", with no limit set" : !run.limits && budgetText(run) ? `, with a budget of ${budgetText(run)}` : ""}.</>}
      </span>
    )}{unpriced && " One model's use has no known price."}
  </>;
}

/** A run that reached its limit: why, and what the person can do. */
function PausedNotice({ run, busy, act }: { run: Run; busy: boolean; act: Act }) {
  const [raising, setRaising] = useState(false);
  const pause = run.pause;
  const resetsAt = pause?.window?.resetsAt;
  const resumeAt = pause?.resumeAt;
  // Paused on its own share of a window, it goes on by itself (#1004): nothing waits on the person.
  const byItself = waitsForReset(run);
  const resume = (afterReset: boolean) => void act("resume", async () => (await orchestration.resume(run.id, afterReset)).run);
  const settled = run.pieces.some((piece) => piece.state === "done");
  return (
    <div data-testid="run-paused">
      <Notice tone={byItself ? "neutral" : "attention"} title={resumeAt ? <span data-testid="run-resumes-at">Paused until {resetClock(resumeAt)}, then it goes on by itself</span> : pause?.window ? `Paused: the ${windowName(pause.window)} window` : pause?.kind === "dollars" ? "Paused: the spending limit" : "Paused"}>
        <p>{pause?.message ?? run.reason}</p>
        <p className="mt-1">Agents already at work finish their turn. No new piece starts.{settled ? " You can still merge or skip pieces, since that asks no model." : ""}</p>
        {!resumeAt && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {resetsAt && <Button size="sm" variant="accent" disabled={busy} onClick={() => resume(true)}>Resume at {resetClock(resetsAt)}</Button>}
            <Button size="sm" variant={resetsAt ? "secondary" : "accent"} disabled={busy} aria-expanded={raising} onClick={() => setRaising((on) => !on)}>Raise the limit</Button>
            <Button size="sm" variant="ghost" disabled={busy} title="Refused while the run is still past its limit" onClick={() => resume(false)}>Resume now</Button>
          </div>
        )}
        <FoldBody open={raising} lazy><LimitsEditor run={run} busy={busy} act={act} /></FoldBody>
      </Notice>
    </div>
  );
}

/** What the agents of a run may do, in a sentence. */
function permissionText(mode: string): string {
  return `${modeLabel(mode)}${mode === "bypassPermissions" ? ": agents are not asked before they edit or run a command" : ""}. None of them can push, merge or deploy.`;
}

/** Before a run starts, what someone who approves it needs to know: what it costs, what it may use, touch and do, and what is checked. */
function PlanSummary({ run, busy, act }: { run: Run; busy: boolean; act: Act }) {
  const [all, setAll] = useState(false);
  const estimate = estimateText(run.estimate);
  const paths = [...new Set(run.pieces.flatMap((piece) => piece.owns))];
  const shown = all || paths.length <= 5 ? paths : paths.slice(0, 4);
  const outside = run.pieces.filter((piece) => modeWarning(run, piece));
  const numbers = pieceNumbers(run);
  const limits = limitsText(run);
  return (
    <section aria-label="Plan summary" className="flex flex-col gap-4">
      {(run.fit ?? []).map((warning) => <div key={warning} role="alert"><Notice tone="attention">{warning}</Notice></div>)}
      <Facts facts={[
        {
          label: "Cost", value: estimate
            ? <span data-testid="run-estimate">About {estimate} at API prices{run.usage?.subscription && !run.usage.apiKey ? ", not billed on your subscription" : ""}.{run.unestimated > 0 && <span className="text-muted-foreground"> {run.unestimated} of {run.pieces.length} pieces {run.unestimated === 1 ? "has" : "have"} no estimate.</span>}</span>
            : <span data-testid="run-estimate" className="text-muted-foreground">The plan gives no estimate.</span>,
        },
        { label: "Limits", value: <LimitsLine run={run} busy={busy} act={act} data-testid="plan-limits">{limits ?? "None set."}</LimitsLine> },
        {
          label: "Changes", value: paths.length ? (
            <div data-testid="plan-paths">
              <ul className="flex flex-col gap-0.5 font-mono text-code leading-5">{shown.map((path) => <li key={path} className="break-words"><Unbroken text={path} /></li>)}</ul>
              <p className="mt-1 text-support text-muted-foreground">{shown.length < paths.length && <><Button variant="link" size="xs" className="h-auto px-0" onClick={() => setAll(true)}>Show {paths.length - shown.length} more</Button>. </>}No two pieces change the same file.</p>
            </div>
          ) : "No files. Every piece only reads.",
        },
        {
          label: "Permissions", value: <>
            {permissionText(run.workerMode)}
            {outside.map((piece) => <p key={piece.id} role="note" className="mt-1 text-warning">Piece {numbers[piece.id]}: {modeWarning(run, piece)!.replace(/^[A-Z]/, (letter) => letter.toLowerCase())}.</p>)}
          </>,
        },
        { label: "Checks", value: <span data-testid="plan-integration-check">Every piece is checked before it counts as done. After each merge {run.integrationCheck ? <code className={cn(codeClass, "break-words")}><Unbroken text={run.integrationCheck} /></code> : "the project's own check, when it has one,"} must pass.</span> },
      ]} />
    </section>
  );
}

/** Where the pieces are merged, and with what check: said once, above them. */
function MergeLine({ run }: { run: Run }) {
  if (run.state === "done") return null;
  return (
    <p data-testid="merge-strip" className="mb-3 max-w-[70ch] text-support text-muted-foreground">
      Merged one after the other into <span data-testid="merge-into" className={codeClass}>{run.merge?.into || "this session's branch"}</span>. After each, {run.integrationCheck ? <code className={cn(codeClass, "break-words")}><Unbroken text={run.integrationCheck} /></code> : "the project's own check, when it has one,"} must pass, or that merge is undone. Nothing is pushed.
    </p>
  );
}

/** Under the merge: what had nothing to merge, and where the branch was left. */
function MergeFootnote({ run }: { run: Run }) {
  const read = readOnlyPieces(run);
  const stopped = run.merge?.stoppedAt ? run.pieces.find((piece) => piece.id === run.merge?.stoppedAt)?.merge : undefined;
  const said = [
    read.length ? `Piece ${numberList(read)} only read, so ${read.length === 1 ? "it has" : "they have"} nothing to merge.` : null,
    stopped && (stopped.state === "conflict" || stopped.state === "failed") ? `Your branch is at ${shortCommit(stopped.before)}, as it was before this merge was tried.` : null,
    run.state === "done" ? "The agents' branches stay until you clean them up." : null,
  ].filter(Boolean);
  return said.length ? <p className="mt-2 px-1 text-support text-muted-foreground" data-testid="run-footnote">{said.join(" ")}</p> : null;
}

/** The checks on the whole, once every piece is in: the check after a merge when it failed there, and each piece's commands run once more. */
function FinalChecks({ run }: { run: Run }) {
  const commands = [...(run.merge?.check ? [{ ...run.merge.check, piece: "" }] : []), ...(run.merge?.finalChecks ?? [])];
  if (!commands.length) return null;
  const numbers = pieceNumbers(run);
  const failed = commands.filter((command) => !command.passed);
  const count = `${commands.length} ${commands.length === 1 ? "command" : "commands"}`;
  return (
    <Section
      title="Checks on the result" data-testid="final-checks"
      note={failed.length ? "Nothing was undone, since it is not known which piece caused it." : `${count} passed on ${shortCommit(run.merge?.finalHead)}, with every piece in.`}
    >
      {failed.length > 0 && <ul className="flex flex-col gap-4">{failed.map((command, index) => <li key={index}><CommandCard command={command} label={command.piece ? `From piece ${numbers[command.piece] ?? command.piece}` : "Runs after each merge"} /></li>)}</ul>}
    </Section>
  );
}

function ChangedFiles({ files, open }: { files: ReturnType<typeof changedFiles>; open: boolean }) {
  const sum = (key: "added" | "removed") => files.reduce((total, file) => total + (file[key] ?? 0), 0);
  const lines = files.some((file) => file.added != null || file.removed != null);
  return (
    <Section fold defaultOpen={open} title="Files changed" count={files.length} note={lines ? `+${sum("added")} −${sum("removed")}` : undefined} data-testid="run-changed-files">
      <ul className="flex flex-col gap-1 font-mono text-code">
        {files.map((file) => (
          <li key={file.path} className="flex min-w-0 items-baseline gap-3">
            <span className="min-w-0 flex-1 break-words"><Unbroken text={file.path} /></span>
            {file.added != null && <span className="shrink-0 text-add">+{file.added}</span>}
            {!!file.removed && <span className="shrink-0 text-destructive">−{file.removed}</span>}
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** What the run did by itself (#1004), newest first: where a stop needed no person, the step it took and why. */
function RunEvents({ run, numbers, onSelect }: { run: Run; numbers: Record<string, number>; onSelect: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const events = [...(run.events ?? [])].reverse();
  if (!events.length) return null;
  const shown = all ? events : events.slice(0, 5);
  return (
    <Section fold title="What the run did by itself" count={events.length} data-testid="run-events">
      <ol className="flex flex-col gap-3">
        {shown.map((event, index) => <RunEventRow key={`${event.at}-${index}`} event={event} number={event.piece ? numbers[event.piece] : undefined} onSelect={onSelect} />)}
      </ol>
      {events.length > shown.length && <Button size="sm" variant="ghost" className="-ms-2.5 mt-2" onClick={() => setAll(true)}>Show all {events.length}</Button>}
    </Section>
  );
}

function RunEventRow({ event, number, onSelect }: { event: RunEvent; number?: number; onSelect: (id: string) => void }) {
  useMinute();
  return (
    <li className="flex min-w-0 items-baseline gap-3 text-body" data-testid="run-event" data-step={event.step}>
      <span className="w-10 shrink-0 text-support text-faint tabular-nums" title={new Date(event.at).toLocaleString()}>{relativeTime(event.at)}</span>
      <span className="min-w-0 flex-1">
        <span>{AUTO_STEP_LABEL[event.step]}</span>
        {event.piece && number != null && <Fragment>{", "}<Button variant="link" size="xs" className="h-auto px-0 text-body" onClick={() => onSelect(event.piece!)}>piece {number}</Button></Fragment>}
        <span className="block break-words text-support text-muted-foreground"><Prose text={event.message} />{event.stuck && <> <Prose text={event.stuck} /></>}</span>
      </span>
    </li>
  );
}

/** The few facts someone comes to look up while a run is on: who leads it, what its agents may do, and what it was asked. */
function AboutRun({ run, lead }: { run: Run; lead: SessionEntry }) {
  const tab = lead.tabs.find((candidate) => candidate.id === run.lead.tabId) ?? lead.tabs.find((candidate) => candidate.id === lead.activeTab) ?? lead.tabs[0];
  const limits = limitsText(run);
  return (
    <Section fold title="About this run" data-testid="run-about">
      <Facts facts={[
        { label: "Main agent", value: <span data-testid="run-lead"><ModelName piece={{ agent: tab?.harness ?? "claude", model: tab?.model ?? "", effort: tab?.effort ?? undefined }} /></span> },
        { label: "Permissions", value: permissionText(run.workerMode) },
        limits ? { label: "Limits", value: limits } : null,
        { label: "Checks", value: <>Every piece is checked before it counts as done. After each merge {run.integrationCheck ? <code className={cn(codeClass, "break-words")}><Unbroken text={run.integrationCheck} /></code> : "the project's own check, when it has one,"} must pass.</> },
        run.goal.length > 120 ? { label: "Goal", value: run.goal } : null,
      ]} />
    </Section>
  );
}

/** The plan's own fields, edited where they are read. A piece is edited in its own panel. */
function PlanForm({ run, busy, onCancel, onSave }: { run: Run; busy: boolean; onCancel: () => void; onSave: (plan: RunPlan) => void }) {
  const [goal, setGoal] = useState(run.goal);
  const [points, setPoints] = useState(run.budget.points == null ? "" : String(run.budget.points));
  const [dollars, setDollars] = useState(run.budget.dollars == null ? "" : String(run.budget.dollars));
  const [integrationCheck, setIntegrationCheck] = useState(run.integrationCheck ?? "");
  // "none" is No limit (PRO-335); empty follows the settings.
  const amount = (text: string): Cap | undefined => (text.trim().toLowerCase() === "none" ? "none" : text.trim() === "" || !Number.isFinite(Number(text)) || Number(text) < 0 ? undefined : Number(text));
  const label = "flex flex-col gap-1.5 text-body font-medium text-foreground";
  const budget = run.limits ? run.budget : { points: amount(points), dollars: amount(dollars) };
  return (
    <form aria-label="Edit plan" className="tx-unfold flex flex-col gap-4" onKeyDown={(event) => { if (event.key === "Escape") onCancel(); }} onSubmit={(event) => { event.preventDefault(); onSave({ ...planOf(run), goal, budget, integrationCheck: integrationCheck.trim() || undefined }); }}>
      <label className={label}>Goal
        <textarea autoFocus rows={2} className={cn(fieldClass, "resize-y text-heading")} value={goal} onChange={(event) => setGoal(event.target.value)} />
      </label>
      <label className={label}>Check after each merge
        <input className={cn(fieldClass, "h-8 py-0 font-mono text-code font-normal")} value={integrationCheck} placeholder="The project's own check command" onChange={(event) => setIntegrationCheck(event.target.value)} />
        <span className="font-normal text-muted-foreground">A merge that fails it is undone.</span>
      </label>
      {/* A runtime with limits changes them in the line below; an older one knows only the plan's budget. */}
      {!run.limits && (
        <div className="flex flex-wrap gap-3">
          <label className={label}>Budget, points
            <input inputMode="decimal" placeholder="From settings" title="A number, or none for no limit" className={cn(fieldClass, "h-8 w-32 py-0 font-normal")} value={points} onChange={(event) => setPoints(event.target.value)} />
          </label>
          <label className={label}>Budget, dollars
            <input inputMode="decimal" placeholder="From settings" title="A number, or none for no limit" className={cn(fieldClass, "h-8 w-32 py-0 font-normal")} value={dollars} onChange={(event) => setDollars(event.target.value)} />
          </label>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-support text-muted-foreground">To change a piece, open it below.</p>
        <span className="flex gap-2">
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" busy={busy} disabled={!goal.trim()}>Save plan</Button>
        </span>
      </div>
    </form>
  );
}

/** Asks the session's first agent, the one a run's lead is, to write a plan. */
function useAskForPlan(session: SessionEntry, onShowChat: () => void) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lead = session.tabs[0];
  const ask = async () => {
    if (!lead || asking) return;
    setAsking(true);
    setError(null);
    try {
      await agentApi.send(session.id, lead.id, PLAN_A_RUN_PROMPT);
      onShowChat();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setAsking(false);
    }
  };
  return { ask, asking, error, setError, able: !!lead };
}

function PlanAgain({ session, onShowChat }: { session: SessionEntry; onShowChat: () => void }) {
  const { ask, asking, error, able } = useAskForPlan(session, onShowChat);
  return <>
    {error && <span role="alert" className="text-body text-destructive">{error}</span>}
    <Button variant="secondary" busy={asking} disabled={!able} title={able ? "Asks the main agent to write another plan" : "This session has no agent to ask."} onClick={() => void ask()}>Plan a new run</Button>
  </>;
}

const SPLIT_WHEN: [boolean, string][] = [
  [true, "Parts of the work touch different files and can go on at the same time"],
  [true, "There is more to read than one session can hold"],
  [false, "Each step needs the one before it"],
  [false, "One session can do it all"],
];

/** A session that leads no run: what a run is for, the two ways to start one, and what this repository allows. */
function NoRun({ session, onShowChat }: { session: SessionEntry; onShowChat: () => void }) {
  const [limits, setLimits] = useState<Pick<OrchestratorLimits, "requireApproval" | "pieceLimit" | "workerMode"> & Partial<OrchestratorLimits> | null>(null);
  const [reading, setReading] = useState(false);
  const { ask, asking, error, setError, able } = useAskForPlan(session, onShowChat);
  useEffect(() => {
    let live = true;
    orchestration.limits(session.projectPath).then((loaded) => live && setLimits(loaded)).catch(() => null);
    return () => {
      live = false;
    };
  }, [session.projectPath]);

  const choose = async () => {
    if (asking || reading) return;
    setError(null);
    try {
      const path = await openFile({ multiple: false, directory: false, defaultPath: session.cwd, filters: [{ name: "Plan", extensions: ["json"] }] });
      if (typeof path !== "string") return;
      setReading(true);
      const file = await fs.readText(path);
      let plan: unknown;
      try {
        plan = JSON.parse(file.content);
      } catch (e) {
        throw new Error(`${path} is not JSON: ${errorMessage(e)}`);
      }
      noteRun(await orchestration.create(session.id, plan));
    } catch (e) {
      const refusal = refusalOf(e);
      setError(refusal.details?.piece && !refusal.message.includes(refusal.details.piece) ? `${refusal.message} (piece ${refusal.details.piece})` : refusal.message);
    } finally {
      setReading(false);
    }
  };
  const budget = limits && [
    limits.budgetPoints != null ? (limits.budgetPoints === "none" ? "no limit on your subscription" : `${limits.budgetPoints}% of a subscription window`) : null,
    limits.budgetDollars != null ? (limits.budgetDollars === "none" ? "no limit on API spend" : `${dollarsText(limits.budgetDollars)} on the API`) : null,
  ].filter(Boolean).join(", ");

  return (
    <Page width="reading">
      <Blank
        icon={Network} title="Split this work between agents" className="pb-4"
        action={<Button variant="accent" busy={asking} disabled={!able || reading} title={able ? undefined : "This session has no agent to ask."} onClick={() => void ask()}>Plan a run</Button>}
        secondary={<Button variant="secondary" busy={reading} disabled={asking} title="A JSON file. An agent can store one too, with terminalx runs create --from plan.json" onClick={() => void choose()}>Use a plan file</Button>}
      >
        This session's agent splits the task into pieces and writes a plan. Then each piece gets an agent and a branch of its own, and you merge the results.
      </Blank>
      {error && <Notice tone="failed" title="No run was made" onDismiss={() => setError(null)}>{error}</Notice>}
      <Section title="When it helps">
        <ul className="flex flex-col gap-2 text-body">
          {SPLIT_WHEN.map(([split, line]) => (
            <li key={line} className="flex items-start gap-2.5">
              {split ? <Check aria-label="Helps" className="mt-0.5 size-4 shrink-0 text-success" /> : <X aria-label="Does not help" className="mt-0.5 size-4 shrink-0 text-faint" />}
              <span className={split ? undefined : "text-muted-foreground"}>{line}</span>
            </li>
          ))}
        </ul>
      </Section>
      {limits && (
        <Section title="In this project" actions={<Button variant="ghost" size="sm" onClick={requestOrchestratorSettings}>Change in Settings</Button>}>
          <div data-testid="run-limits">
            <Facts facts={[
              // A session started with Orchestrate always asks first (PRO-337).
              { label: "Starts", value: limits.requireApproval || session.orchestrateStart === true ? "Once you approve the plan" : "Without asking you" },
              { label: "Size", value: `Up to ${limits.pieceLimit} pieces${limits.workersPerRun != null ? `, ${limits.workersPerRun} at once` : ""}` },
              budget ? { label: "Limit", value: budget.replace(/^[a-z]/, (letter) => letter.toUpperCase()) } : null,
              { label: "Permissions", value: modeLabel(limits.workerMode) },
            ]} />
          </div>
        </Section>
      )}
    </Page>
  );
}
