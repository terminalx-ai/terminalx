import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/menu";
import { agentName } from "@/components/AgentMark";
import { AGENT_MODEL_MENU_CONTENT_CLASS, AgentModelMenu } from "@/components/models/AgentModelMenu";
import { useFormAgentPicker } from "@/components/models/useFormAgentPicker";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { PieceStateMark } from "@/components/orchestration/PieceStateMark";
import { ProcessingMark, StatusPinwheel, type PinwheelState } from "@/components/ui/StatusPinwheel";
import { LiveSwarmBoard } from "@/components/orchestration/LiveSwarmBoard";
import { SwarmBoardView, type SwarmMessageDraft } from "@/components/orchestration/SwarmBoardView";
import { TaskDagDock } from "@/components/orchestration/TaskDagDock";
import {
  Check, ChevronDown, CircleAlert, CircleCheck, CircleDashed, CircleX, Clock, CornerUpLeft, FileJson, FileText, FolderOpen, Gauge, GitBranch, GitMerge, GitPullRequestClosed, Info, Layers, MessageSquare, Network, Pause, Pencil, Play, RotateCw, ScanSearch,
  Send, Settings, ShieldAlert, ShieldOff, SkipForward, Sparkles, Square, SquareArrowOutUpRight, Terminal, Trash2, TriangleAlert, Users, X,
} from "@/icons";
import { agent as agentApi, errorMessage, fs, orchestration } from "@/lib/api";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import { EFFORT_LABEL, effortChoices, modeLabel, modelForTab, modelLabel, PERMISSION_MODES, useModels } from "@/lib/models";
import {
  PLAN_APPROVAL_GATE_ID,
  runToSwarmBoardState,
  runToTaskDag,
  type GateDecisionOverride,
} from "@/lib/runViewBridge";
import type { SwarmMessage, SwarmWorker } from "@/lib/swarmBoard";
import type { SwarmSnapshot } from "@/lib/swarmClient";
import {
  SWARM_LAUNCHED_EVENT,
  consumePendingSwarmOpen,
  useResolvedSwarmId,
} from "@/lib/swarmCommand";
import {
  AUTO_STEP_LABEL, blockedSubtitle, budgetText, goesToLead, waitsForReset, capAt, checksFrom, dollarsText, donePieces, mergeButton, pointsText, checkText, conflictReasons, conflictsWith, costText, currentMerge, durationText, estimateText, fellShort, GATE_LABEL, GATE_ORDER, gaveUp, holdText, mainWindow, MERGE_STATE_LABEL, mergeNote, mergeRows, mergeSubtitle, noteRun, numberList, openDependencies, pieceCheck, pieceMode, pieceNumbers, shownPieceState, skippedWith,
  planOf, raisesMode, readOnlyPieces, refusalOf, requestOrchestratorSettings, resetClock, reviewTokens, RUN_STATE_LABEL, TIER_DOT, tokensText, TRY_OUTCOME_LABEL, TRY_STEP_LABEL, useRun, verifyingText,
  shortCommit, windowLine, windowName, withoutPiece, type MergeRow, type MergeRowState,
} from "@/lib/orchestration";
import { PLAN_A_RUN_PROMPT } from "@/lib/orchestrateStart";
import { selectSession, setActiveTab, useSessionStore } from "@/lib/sessions";
import { showPanelTab } from "@/lib/panelTab";
import { useSessionRowStatuses } from "@/lib/sessionRowStatus";
import { familyNeeds, modelTier, pieceSpend, runSpend, type Need } from "@/lib/runFamily";
import { formatCost } from "@/components/session/SessionCost";
import { SESSION_STATUSES } from "@terminalx/portable/sessionStatus";
import { relativeTime } from "@/lib/time";
import type { Cap, CommandRun, GateResult, OrchestratorLimits, PieceTry, Run, RunEvent, RunLimits, RunPiece, RunPlan, RunPlanPiece, RunReview, RunState, RunVerification, RunVerifier, Tier } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";
import { WindowControls } from "@/components/layout/WindowControls";
import { WithTooltip } from "@/components/ui/tooltip";

export { PLAN_A_RUN_PROMPT };

const kicker = "text-2xs font-medium uppercase tracking-[.08em] text-faint";
const chip = "inline-flex h-5 items-center rounded-[5px] bg-veil-raised px-1.5 font-mono text-2xs text-muted-foreground";
const code = "rounded bg-veil-raised px-1 font-mono text-xs";
/** A boxed value in a row of limits (18.02): Budget, At once, Workers run in. */
const valueChip = "inline-flex h-7 items-center rounded-md border border-hairline px-2 text-xs";
const field = "w-full rounded-md border border-hairline bg-background px-2 py-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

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

export type RunViewMode = "run" | "swarm" | "dag";

const RUN_VIEW_MODES: readonly { id: RunViewMode; label: string; icon: typeof Network }[] = [
  { id: "run", label: "Run", icon: Network },
  { id: "swarm", label: "Swarm Board", icon: MessageSquare },
  { id: "dag", label: "Task DAG", icon: GitBranch },
];

/** A session's Run view: the run it leads, or how to start one. `pieceColumn` is the window's right column, beside the
 * title bar, where an open piece is shown when there is room (PRO-383); without it the piece opens under the table. */
/** The run's state as the shared status pinwheel draws it: busy runs turn, a run waiting on the person holds. */
const RUN_PINWHEEL: Record<RunState, PinwheelState> = {
  planned: "stopped",
  awaitingApproval: "needs-you",
  running: "working",
  needsYou: "needs-you",
  verifying: "working",
  merging: "working",
  done: "done",
  stopped: "stopped",
  failed: "failed",
};

export function RunView({
  session,
  onShowChat,
  pieceColumn,
  swarmId,
  initialMode = "run",
}: {
  session: SessionEntry;
  onShowChat: () => void;
  pieceColumn?: HTMLElement | null;
  swarmId?: string | null;
  initialMode?: RunViewMode;
}) {
  const run = useRun(session.id);
  const { swarmId: effectiveSwarmId } = useResolvedSwarmId(swarmId ?? null, session.id);
  const [mode, setMode] = useState<RunViewMode>(() =>
    consumePendingSwarmOpen() ? "swarm" : initialMode,
  );
  const [view, setView] = useState<HTMLDivElement | null>(null);
  const wide = useWideBeside(view, pieceColumn);

  useEffect(() => {
    const onSwarmLaunched = (event: Event) => {
      const detail = (event as CustomEvent<SwarmSnapshot>).detail;
      const members = Array.isArray(detail?.workers) ? detail.workers : [];
      const targetSessions = new Set<string>();
      const summarySid = (detail as unknown as { sessionId?: string } | undefined)?.sessionId?.trim();
      if (summarySid) targetSessions.add(summarySid);
      for (const member of members) {
        const sid = member.sessionId?.trim();
        if (sid) targetSessions.add(sid);
      }
      if (targetSessions.size > 0 && !targetSessions.has(session.id)) return;
      consumePendingSwarmOpen();
      setMode("swarm");
    };
    window.addEventListener(SWARM_LAUNCHED_EVENT, onSwarmLaunched);
    return () => window.removeEventListener(SWARM_LAUNCHED_EVENT, onSwarmLaunched);
  }, [session.id]);

  if (run === undefined) return <div role="status" aria-label="Reading the run" className="flex min-h-0 flex-1" data-testid="run-view" />;

  const doneCount = run ? run.pieces.filter((p) => p.state === "done" || p.state === "skipped").length : 0;
  const pendingGateCount = run
    ? (run.state === "awaitingApproval" ? 1 : 0) + run.pieces.filter((p) => p.state === "blocked").length
    : 0;
  const runPinwheel = run ? RUN_PINWHEEL[run.state] : null;

  return (
    <div ref={setView} className="@container/run flex min-h-0 flex-1 flex-col bg-chat" data-testid="run-view" data-run-state={run?.state ?? "none"}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline bg-raised/60 px-6 py-2">
        <div
          role="tablist"
          aria-label="Orchestration view"
          data-testid="run-view-tabs"
          className="inline-flex items-center gap-0.5 rounded-lg border border-hairline bg-well p-0.5"
        >
          {RUN_VIEW_MODES.map((tab) => {
            const selected = mode === tab.id;
            const TabIcon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`run-view-tab-${tab.id}`}
                onClick={() => setMode(tab.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  selected
                    ? "bg-card text-foreground shadow-surface"
                    : "text-muted-foreground hover:bg-veil-raised/60 hover:text-foreground",
                )}
              >
                <TabIcon aria-hidden className={cn("size-3.5 shrink-0", selected ? "text-accent" : "text-muted-foreground")} />
                <span>{tab.label}</span>
                {tab.id === "run" && run && (
                  <span
                    data-testid="run-view-tab-run-badge"
                    className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground"
                  >
                    {runPinwheel && <StatusPinwheel state={runPinwheel} decorative className="size-3" />}
                    {doneCount}/{run.pieces.length}
                  </span>
                )}
                {tab.id === "swarm" && (effectiveSwarmId ? (
                  <span
                    data-testid="run-view-tab-swarm-badge"
                    className="inline-flex items-center gap-1 rounded-full border border-add/35 bg-add/10 px-1.5 py-0.5 text-2xs font-medium text-add"
                  >
                    <StatusPinwheel state="working" decorative className="size-3" />
                    Live
                  </span>
                ) : run ? (
                  <span
                    data-testid="run-view-tab-swarm-badge"
                    className="rounded-full border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground"
                  >
                    {run.pieces.length + 1}
                  </span>
                ) : null)}
                {tab.id === "dag" && run && (
                  pendingGateCount > 0 ? (
                    <span
                      data-testid="run-view-tab-dag-badge"
                      className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-warning"
                    >
                      <StatusPinwheel state="needs-you" decorative className="size-3" />
                      {pendingGateCount} {pendingGateCount === 1 ? "gate" : "gates"}
                    </span>
                  ) : (
                    <span
                      data-testid="run-view-tab-dag-badge"
                      className="rounded-full border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground"
                    >
                      {run.pieces.length}
                    </span>
                  )
                )}
              </button>
            );
          })}
        </div>

        {(run || effectiveSwarmId) && (
          <div className="hidden items-center gap-2 text-2xs text-muted-foreground @[640px]/run:flex">
            {effectiveSwarmId ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-add/30 bg-add/10 px-2 py-0.5 font-medium text-add">
                <StatusPinwheel state="working" decorative className="size-3" />
                Live swarm connected
              </span>
            ) : run ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-card px-2 py-0.5 text-muted-foreground">
                {runPinwheel && <StatusPinwheel state={runPinwheel} decorative className="size-3" />}
                <span>{RUN_STATE_LABEL[run.state]}</span>
              </span>
            ) : null}
          </div>
        )}
      </div>
      {mode === "run" && (
        run ? <RunBoard key={run.id} run={run} lead={session} onShowChat={onShowChat} column={wide ? pieceColumn ?? null : null} /> : <NoRun session={session} onShowChat={onShowChat} />
      )}
      {mode === "swarm" && (
        <RunSwarmPanel run={run} session={session} swarmId={effectiveSwarmId} />
      )}
      {mode === "dag" && (
        <RunTaskDagPanel run={run} />
      )}
    </div>
  );
}

function RunSwarmPanel({
  run,
  session,
  swarmId,
}: {
  run: Run | null;
  session: SessionEntry;
  swarmId: string | null;
}) {
  const { sessions } = useSessionStore();
  const [extraMessages, setExtraMessages] = useState<SwarmMessage[]>([]);
  const [lastReadOverride, setLastReadOverride] = useState<number | null>(null);

  const handleSelectWorker = (worker: SwarmWorker) => {
    const match = sessions.find((s) => s.id === worker.id);
    if (match) selectSession(match.id);
  };

  const bridgedState = useMemo(() => {
    if (!run) return null;
    const state = runToSwarmBoardState(run, session, extraMessages);
    if (lastReadOverride != null) {
      return { ...state, lastReadSeq: Math.max(state.lastReadSeq, lastReadOverride) };
    }
    return state;
  }, [run, session, extraMessages, lastReadOverride]);

  const bridgedDag = useMemo(() => (run ? runToTaskDag(run) : null), [run]);

  if (swarmId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-4" data-testid="run-swarm-panel">
        <LiveSwarmBoard
          swarmId={swarmId}
          onSelectWorker={handleSelectWorker}
          className="min-h-0 flex-1"
        />
      </div>
    );
  }

  if (bridgedState) {
    const handleSendMessage = (draft: SwarmMessageDraft) => {
      const nextMsg: SwarmMessage = {
        seq: bridgedState.messages.length + 1,
        sender: "coordinator",
        text: draft.text,
        createdAt: new Date().toISOString(),
        threadId: draft.threadId ?? bridgedState.swarmId,
        mentions: draft.mentions,
        replyToSeq: draft.replyToSeq,
      };
      setExtraMessages((prev) => [...prev, nextMsg]);
    };

    return (
      <div className="flex min-h-0 flex-1 flex-col p-4" data-testid="run-swarm-panel">
        <SwarmBoardView
          state={bridgedState}
          dag={bridgedDag}
          onSendMessage={handleSendMessage}
          onMarkRead={(seq) => setLastReadOverride(seq)}
          onSelectWorker={handleSelectWorker}
          className="min-h-0 flex-1"
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col p-4" data-testid="run-swarm-panel">
      <LiveSwarmBoard swarmId={null} className="min-h-0 flex-1" />
    </div>
  );
}

function RunTaskDagPanel({ run }: { run: Run | null }) {
  const { error, act, clear } = useAction();
  const [gateOverrides, setGateOverrides] = useState<Record<string, GateDecisionOverride>>({});

  useEffect(() => {
    setGateOverrides({});
  }, [run?.id]);

  const dag = useMemo(() => (run ? runToTaskDag(run, gateOverrides) : null), [run, gateOverrides]);

  if (!run || !dag) {
    return (
      <div
        data-testid="run-dag-empty"
        className="flex min-h-0 flex-1 items-center justify-center p-6"
      >
        <div className="flex max-w-sm flex-col items-center gap-2.5 rounded-xl border border-dashed border-hairline bg-card/60 p-8 text-center">
          <span className="flex size-9 items-center justify-center rounded-lg border border-hairline bg-well text-muted-foreground shadow-surface">
            <GitBranch aria-hidden className="size-4" />
          </span>
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">No task DAG yet</p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Plan or start an orchestration run to inspect its Task DAG and decision gates.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const recordGate = (nodeId: string, decision: "approved" | "rejected", reason?: string) => {
    setGateOverrides((prev) => ({
      ...prev,
      [nodeId]: { decision, reason, decidedAt: new Date().toISOString() },
    }));
  };

  const handleApproveGate = (nodeId: string, reason?: string) => {
    recordGate(nodeId, "approved", reason);
    if (nodeId === PLAN_APPROVAL_GATE_ID) {
      void act("approve", async () => (await orchestration.approve(run.id)).run);
      return;
    }
    if (nodeId.startsWith("gate:piece:")) {
      const pieceId = nodeId.slice("gate:piece:".length);
      void act("resolve", () => orchestration.resolveInLead(run.id, pieceId));
    }
  };

  const handleRejectGate = (nodeId: string, reason?: string) => {
    recordGate(nodeId, "rejected", reason);
    if (nodeId === PLAN_APPROVAL_GATE_ID) {
      void act("stop", async () => (await orchestration.stop(run.id)).run);
      return;
    }
    if (nodeId.startsWith("gate:piece:")) {
      const pieceId = nodeId.slice("gate:piece:".length);
      void act("sendBack", () => orchestration.sendBack(run.id, pieceId));
    }
  };

  const handleStartNode = () => {
    if (run.state === "planned") {
      void act("start", async () => (await orchestration.start(run.id)).run);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 scrollbar-thin" data-testid="run-dag-panel">
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{error.message}</span>
          <Button size="xs" variant="ghost" onClick={clear}>Dismiss</Button>
        </div>
      )}
      <TaskDagDock
        dag={dag}
        onApproveGate={handleApproveGate}
        onRejectGate={handleRejectGate}
        onStartNode={handleStartNode}
        className="min-h-0 flex-1"
      />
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

function RunBoard({ run, lead, onShowChat, column }: { run: Run; lead: SessionEntry; onShowChat: () => void; /** Where the open piece goes, when it has the window's right column. */ column: HTMLElement | null }) {
  const ledger = useRunLedger(run, lead);
  const [selected, setSelected] = useState<string | null>(run.pieces[0]?.id ?? null);
  const [editingPlan, setEditingPlan] = useState(false);
  const { busy, error, act, clear } = useAction();
  const waiting = run.state === "awaitingApproval";
  const editable = waiting || run.state === "planned";
  const numbers = useMemo(() => pieceNumbers(run), [run]);
  const piece = run.pieces.find((candidate) => candidate.id === selected) ?? null;
  // Once results are being brought together, the table is the merge: a row a branch. A run whose lead
  // took a piece over records that call under `merge` too, before any merge began: `into` says one did.
  const merging = !editable && (!!run.merge?.into || run.state === "merging");
  // Merge unlocks when every piece is done (18.01): a run that failed or was stopped shows neither it nor Stop run.
  const mergeAction = mergeButton(run);
  const merge = (skip: string[] = []) => act("merge", () => orchestration.merge(run.id, { skip }));
  // A blocked piece is said in the subtitle and opened in its panel (18.03); the list keeps what else waits on the person.
  const needs = ledger.needs.filter((need) => !need.piece);
  // In one column the piece opens under the plan: bring it into view when a row is picked.
  const select = (id: string) => {
    setSelected(id);
    requestAnimationFrame(() => document.querySelector('[data-testid="piece-detail"]')?.scrollIntoView?.({ block: "nearest" }));
  };
  const save = (plan: RunPlan) => act("save", () => orchestration.updatePlan(run.id, plan));
  const change = (id: string, patch: Partial<RunPlanPiece>) => {
    const plan = planOf(run);
    return save({ ...plan, pieces: plan.pieces.map((candidate) => (candidate.id === id ? { ...candidate, ...patch } : candidate)) });
  };

  const detail = piece && (
    <PieceDetail
      key={piece.id}
      run={run}
      piece={piece}
      number={numbers[piece.id]}
      editable={editable}
      column={column}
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
  );

  return (
    // Wide: the open piece is the window's right column, from the top (PRO-383), and the run scrolls by itself here.
    // Narrow: one column that scrolls as a whole, the piece under the plan.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-thin">
      {/* Its own container: the table's columns follow the room it has, not the window's (PRO-361). */}
      <div className="@container/board flex min-w-0 shrink-0 flex-col">
        <header className="flex flex-wrap items-start gap-x-4 gap-y-3 px-6 pb-4 pt-6">
          <div className="min-w-0 flex-1 basis-[20rem]">
            <div className={cn(kicker, "flex items-center gap-1.5", waiting && "text-accent")}>
              {waiting && <ShieldAlert aria-hidden className="size-3.5" />}
              <span data-testid="run-state">{waitsForReset(run) ? "Run paused until the window resets" : RUN_STATE_LABEL[run.state]}</span>
            </div>
            <h1 className="mt-0.5 break-words text-lg font-semibold leading-7 tracking-tight">{run.goal}</h1>
            <p className="mt-1 text-xs text-muted-foreground" data-testid="run-subtitle">{merging ? mergeSubtitle(run) : (!editable && blockedSubtitle(run)) || subtitle(run)}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {waiting && <>
              <Button
                variant="outline"
                disabled={!!busy}
                onClick={async () => {
                  const yes = await confirmInApp({
                    title: "Discard run?",
                    body: "This stops the planned run and discards its plan.",
                    action: "Discard",
                    destructive: true,
                  });
                  if (yes) void act("stop", async () => (await orchestration.stop(run.id)).run);
                }}
              >
                Discard
              </Button>
              <Button variant="outline" disabled={!!busy} aria-pressed={editingPlan} onClick={() => setEditingPlan((on) => !on)}><Pencil />Edit plan</Button>
              <Button variant="accent" disabled={!!busy} onClick={() => void act("approve", async () => (await orchestration.approve(run.id)).run)}>
                {busy === "approve" ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />}Approve and start
              </Button>
            </>}
            {run.state === "planned" && <Button variant="outline" disabled={!!busy} aria-pressed={editingPlan} onClick={() => setEditingPlan((on) => !on)}><Pencil />Edit plan</Button>}
            {(run.state === "running" || run.state === "planned" || run.state === "needsYou" || run.state === "verifying" || run.state === "merging") && (
              <Button
                variant="outline"
                disabled={!!busy}
                onClick={async () => {
                  const yes = await confirmInApp({
                    title: "Stop run?",
                    body: "All active workers for this run will be stopped.",
                    action: "Stop run",
                    destructive: true,
                  });
                  if (yes) void act("stop", async () => (await orchestration.stop(run.id)).run);
                }}
              >
                <Square />Stop run
              </Button>
            )}
            {/* A project that asks for no approval (PRO-365): the person starts the plan as last saved, never while a change is being saved. A window warning does not hold it. */}
            {run.state === "planned" && (() => {
              const startTitle = busy === "save" || busy === "limits" ? "Saving your change first" : undefined;
              return (
                <span className="inline-flex" title={startTitle}>
                  <Button variant="accent" disabled={!!busy} title={startTitle} onClick={() => void act("start", async () => (await orchestration.start(run.id)).run)}>
                    {busy === "start" ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />}Start run
                  </Button>
                </span>
              );
            })()}
            {mergeAction && (() => {
              const mergeTitle = mergeAction.why ?? "Merge every accepted piece into the lead's branch, in dependency order. Nothing is pushed.";
              const mergeDisabled = !!busy || mergeAction.disabled;
              return (
                <span className="inline-flex" title={mergeTitle}>
                  <Button variant="outline" disabled={mergeDisabled} data-testid="run-merge" title={mergeTitle} onClick={() => void merge()}>
                    {busy === "merge" || run.mergeUnderWay ? <ProcessingMark size="icon" tone="current" decorative /> : <GitMerge />}{mergeAction.label}
                  </Button>
                </span>
              );
            })()}
          </div>
        </header>
        {error && (
          <div role="alert" className="mx-6 mb-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{error.message}</span>
            <Button size="xs" variant="ghost" onClick={clear}>Dismiss</Button>
          </div>
        )}
        {run.state === "needsYou" && <PausedNotice run={run} busy={!!busy} act={act} />}
        {needs.length > 0 && <RunNeeds needs={needs} lead={lead.id} />}
        {run.reason && (run.state === "failed" || run.state === "stopped" || run.state === "merging") && (
          <p role="status" className={cn("mx-6 mb-3 rounded-lg bg-well px-3 py-2 text-xs", run.state === "stopped" ? "text-muted-foreground" : "text-destructive")}>{run.reason}</p>
        )}
        {editingPlan && editable && <PlanForm run={run} busy={!!busy} onCancel={() => setEditingPlan(false)} onSave={async (plan) => { if (await save(plan)) setEditingPlan(false); }} />}
        {editable ? <PlanSummary run={run} busy={!!busy} act={act} /> : <RunSummary run={run} lead={lead} spend={ledger.spend} unpriced={ledger.unpriced} />}
        {merging
          ? <MergeTable run={run} selected={selected} onSelect={select} />
          : <PieceTable run={run} numbers={numbers} selected={selected} editable={editable} busy={!!busy} refused={error?.piece} costOf={ledger.costOf} onSelect={select} onChange={change} />}
        {!editable && <RunEvents run={run} numbers={numbers} onSelect={select} />}
        <p className="flex items-start gap-2 px-6 py-4 text-xs text-faint">
          <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span data-testid="run-footnote">{merging ? mergeFootnote(run) : footnote(run)}</span>
        </p>
        {/* What runs after each merge, for whoever approves the plan: under the plan, not in its two-row card (18.02). */}
        {editable && (
          <p className="-mt-2 flex items-start gap-2 px-6 pb-4 text-xs text-faint" data-testid="plan-integration-check">
            <GitMerge aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0">
              After each merge{" "}
              {run.integrationCheck ? <code className={cn(code, "break-words text-muted-foreground")}><Unbroken text={run.integrationCheck} /></code> : "the project's own check command, when it has one,"}{" "}
              runs in the lead's checkout.
            </span>
          </p>
        )}
      </div>
      {detail}
    </div>
  );
}

function subtitle(run: Run): string {
  const count = `${run.pieces.length} ${run.pieces.length === 1 ? "piece" : "pieces"}`;
  switch (run.state) {
    case "awaitingApproval":
      return `The lead split this into ${count}. Nothing starts until you approve.`;
    case "planned":
      return `The lead split this into ${count}. This repository starts runs without asking: start it here, or the lead starts it with terminalx runs start.`;
    default: {
      // A run held up by a blocked piece, with nothing else running, says so (18.03); while workers run, the Needs you list names it.
      const blocked = run.pieces.filter((piece) => piece.state === "blocked" && !goesToLead(piece));
      if (blocked.length && run.state === "running" && !run.pieces.some((piece) => piece.state === "running")) {
        const numbers = pieceNumbers(run);
        const names = blocked.map((piece) => numbers[piece.id]).join(", ");
        const held = run.waiting.filter((entry) => entry.on.some((on) => blocked.some((piece) => piece.id === on))).map((entry) => numbers[entry.piece]);
        return `${blocked.length === 1 ? `Piece ${names} is` : `Pieces ${names} are`} blocked.${held.length ? ` ${held.length === 1 ? `Piece ${held[0]} waits` : `Pieces ${held.join(", ")} wait`} for ${blocked.length === 1 ? "it" : "them"}; nothing else is running.` : " Nothing else is running."}`;
      }
      const when = (at: string) => {
        const since = relativeTime(at);
        return since === "now" ? "just now" : /^\d/.test(since) ? `${since} ago` : since;
      };
      if (run.approval) return `${count} · started ${when(run.approval.at)} · approved by you`;
      if (run.startedByPerson) return `${count} · started by you ${when(run.startedByPerson.at)}`;
      return `${count} · started without approval, as this repository is set`;
    }
  }
}

function footnote(run: Run): string {
  const bypass = run.pieces.some((piece) => pieceMode(run, piece) === "bypassPermissions");
  const limits = "Push, merge and deploy stay blocked by deny rules.";
  const dollars = run.usage?.subscription && !run.usage.apiKey ? " Dollar figures are API-equivalent, not billed." : "";
  // Said once there are results to check: a plan that waits has none.
  const checked = run.state === "awaitingApproval" || run.state === "planned" ? "" : " A piece is done once its result has passed its checks.";
  return (bypass ? `In bypass, workers are not asked before edits or commands. ${limits}${checked}` : `${limits} Each worker has its own worktree and branch, cut from the lead's.${checked}`) + dollars;
}

/** A permission mode in a word or two, as the design's rows name it: `Bypass`, `Accept edits`. */

/** The defaults of a run stored by a runtime older than PRO-280, which sends no limits. */
const DEFAULTS = { workers: 4, dollars: 15, points: 25, ceiling: 85 } as const;
const DEFAULT_LIMITS: RunLimits = DEFAULTS;
const limitsOf = (run: Run): RunLimits => run.limits ?? DEFAULT_LIMITS;

type Act = (name: string, work: () => Promise<Run | null>) => Promise<boolean>;

/** The budget a run holds to, in the forms its workers' logins draw on. `null` when its runtime sends no limits. */
function heldBudget(run: Run): string | null {
  if (!run.limits || !run.usage) return null;
  // A subscription's points first, as the run's summary leads with them (18.02, PRO-383).
  const parts = [
    run.usage.subscription ? pointsText(run.limits.points) : null,
    run.usage.apiKey ? dollarsText(run.limits.dollars) : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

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
    <label className={cn(valueChip, "gap-1 font-mono focus-within:ring-2 focus-within:ring-ring/40")}>
      {prefix && <span className="text-faint">{prefix}</span>}
      {/* A boxed value like the ones beside it (18.02): no stepper arrows, as wide as what it holds. */}
      <input
        type="number" inputMode="decimal" aria-label={label} min={min} max={max} step={step} disabled={disabled}
        className="bg-transparent tabular-nums outline-none [appearance:textfield] disabled:opacity-60 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        style={{ width: `${Math.max(1, (draft ?? String(value)).length) + 0.5}ch` }}
        value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
      />
      {suffix && <span className="text-faint">{suffix}</span>}
    </label>
  );
}

/** A budget or the window level of this run (PRO-335): its field, or No limit, and the button that switches between them.
 * Turned back on, it starts from `fallback`. */
function CapLimitField({ value, offLabel, offText, fallback, ...field }: Omit<Parameters<typeof LimitField>[0], "value" | "onSave"> & {
  value: Cap; offLabel: string; offText: string; fallback: number; onSave: (value: Cap) => void;
}) {
  const off = value === "none";
  return (
    <span className="inline-flex items-center gap-1.5">
      {off ? <span className="inline-flex h-7 items-center rounded-md border border-dashed border-hairline px-2 text-xs text-muted-foreground">{offText}</span> : <LimitField {...field} value={value} />}
      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" aria-label={`${field.label}: ${off ? "Set a limit" : offLabel}`} disabled={field.disabled} onClick={() => field.onSave(off ? fallback : "none")}>
        {off ? "Set a limit" : offLabel}
      </Button>
    </span>
  );
}

/** This run's own worker limit and budget: the project's settings until the person changes them here. */
function LimitsEditor({ run, busy, act, workers = true }: { run: Run; busy: boolean; act: Act; /** The worker limit is here too; the approval view has it in its first row (18.02). */ workers?: boolean }) {
  const limits = limitsOf(run);
  const save = (patch: Partial<RunLimits>) => void act("limits", () => orchestration.setLimits(run.id, { ...limits, ...patch }));
  const usage = run.usage;
  // Before any login is known (an old runtime), both forms are offered.
  const subscription = usage ? !!usage.subscription || !usage.apiKey : true;
  const apiKey = usage ? !!usage.apiKey || !usage.subscription : true;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" aria-label="Limits for this run" role="group">
      {workers && (
        <span className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">Workers at once</span>
          <LimitField label="Workers at once in this run" value={limits.workers} min={1} max={50} disabled={busy} onSave={(workers) => save({ workers })} />
        </span>
      )}
      {apiKey && (
        <span className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">API key</span>
          <CapLimitField label="Dollars this run may spend" value={limits.dollars} offLabel="No limit" offText="No limit" fallback={DEFAULTS.dollars} min={0.01} max={10000} step={0.01} prefix="$" disabled={busy} onSave={(dollars) => save({ dollars })} />
        </span>
      )}
      {subscription && <>
        <span className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">Subscription</span>
          <CapLimitField label="Points of a window this run may use" value={limits.points} offLabel="No limit" offText="No limit" fallback={DEFAULTS.points} min={1} max={100} suffix="pts" disabled={busy} onSave={(points) => save({ points })} />
        </span>
        <span className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">Pause past</span>
          <CapLimitField label="Pause when a window passes" value={limits.ceiling} offLabel="Turn off" offText="Off: can use the whole window" fallback={DEFAULTS.ceiling} min={1} max={100} suffix="%" disabled={busy} onSave={(ceiling) => save({ ceiling })} />
        </span>
      </>}
    </div>
  );
}

/** A run that reached its budget: why, and what the person can do. */
function PausedNotice({ run, busy, act }: { run: Run; busy: boolean; act: Act }) {
  const [raising, setRaising] = useState(false);
  const pause = run.pause;
  const resetsAt = pause?.window?.resetsAt;
  const resumeAt = pause?.resumeAt;
  // Paused on its own points, it goes on by itself (#1004): what the person can do stays, and nothing waits on them.
  const byItself = waitsForReset(run);
  return (
    <section role="status" aria-label="Run paused" className="mx-6 mb-3 flex flex-col gap-2.5 rounded-lg bg-warning/10 px-3.5 py-3 hairline" data-testid="run-paused">
      <div className="flex items-start gap-2 text-xs">
        <Pause aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{pause?.window ? `Paused: the ${windowName(pause.window)} window` : pause?.kind === "dollars" ? "Paused: the dollar budget" : "Paused"}</div>
          <p className="mt-0.5 text-muted-foreground">{pause?.message ?? run.reason}</p>
          <p className="mt-1 text-xs text-faint">{byItself ? "Workers already in a turn finish it; no new piece starts before the reset. You need do nothing." : "Workers already in a turn finish it; no new piece starts until you let the run go on."}</p>
          {run.pieces.some((piece) => piece.state === "done") && <p className="mt-1 text-xs text-faint" data-testid="run-paused-merge">Merging the accepted pieces asks no model, so Merge and Skip work while the run is paused. Having the lead resolve a conflict does not.</p>}
        </div>
      </div>
      {resumeAt ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="run-resumes-at"><Clock aria-hidden className="size-3.5" />Goes on by itself at {resetClock(resumeAt)}, when the window resets.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {resetsAt && <Button size="sm" variant="accent" disabled={busy} onClick={() => void act("resume", async () => (await orchestration.resume(run.id, true)).run)}><Clock />Resume after the reset, {resetClock(resetsAt)}</Button>}
          <Button size="sm" variant="outline" disabled={busy} aria-pressed={raising} onClick={() => setRaising((on) => !on)}>Raise the budget</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void act("resume", async () => (await orchestration.resume(run.id, false)).run)}><Play />Resume now</Button>
        </div>
      )}
      {raising && <LimitsEditor run={run} busy={busy} act={act} />}
    </section>
  );
}

/** Under the merge table: what had nothing to merge, and where the lead's branch was left. */
function mergeFootnote(run: Run): string {
  const read = readOnlyPieces(run);
  const said = read.length ? [`Piece ${numberList(read)} ${read.length === 1 ? "was" : "were"} read-only and ${read.length === 1 ? "has" : "have"} nothing to merge.`] : [];
  const stopped = run.merge?.stoppedAt ? run.pieces.find((piece) => piece.id === run.merge?.stoppedAt)?.merge : undefined;
  if (stopped && (stopped.state === "conflict" || stopped.state === "failed")) said.push(`Your branch is back at ${shortCommit(stopped.before)}, as it was before this merge was tried.`);
  else if (run.state === "done") said.push("Open the pull request from the lead's branch the usual way. Workers' worktrees stay until terminalx runs cleanup removes them.");
  else said.push("A merge that conflicts, or fails the integration check, leaves your branch as it was. Workers' branches and worktrees are kept.");
  return said.join(" ");
}

const MERGE_STYLE: Record<MergeRowState, { icon: typeof CircleCheck; className: string }> = {
  merged: { icon: GitMerge, className: "text-merged" },
  nothingToMerge: { icon: CircleDashed, className: "text-faint" },
  conflict: { icon: GitPullRequestClosed, className: "text-warning" },
  integrationFailed: { icon: CircleX, className: "text-destructive" },
  skipped: { icon: SkipForward, className: "text-faint" },
  failed: { icon: CircleAlert, className: "text-destructive" },
  merging: { icon: CircleDashed, className: "text-accent" },
  waiting: { icon: CircleDashed, className: "text-faint" },
  notAccepted: { icon: CircleDashed, className: "text-faint" },
};

function MergeStateMark({ state }: { state: MergeRowState }) {
  const { icon: Icon, className } = MERGE_STYLE[state];
  return <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap text-xs", className)}>{state === "merging" ? <StatusPinwheel state="working" decorative /> : <Icon aria-hidden className="size-3.5 shrink-0" />}{MERGE_STATE_LABEL[state]}</span>;
}

/** How the integration check came out for a row: its result, that it is running, or that it was not run. */
function checkCell(run: Run, row: MergeRow): { text: string; className: string } {
  const check = currentMerge(row.piece)?.check;
  if (row.state === "merging") return run.merge?.pending?.after ? { text: "running", className: "text-info" } : { text: "not run", className: "text-faint" };
  if (!check) return { text: row.state === "merged" ? "no check set" : "not run", className: "text-faint" };
  if (check.passed) return { text: `passed · ${durationText(check.millis)}`, className: "text-add" };
  return { text: check.exitCode != null ? `failed · exit ${check.exitCode}` : "failed · did not finish", className: "text-destructive" };
}

/** Where the pieces are merged, and with what check: said once, above the branches. */
function MergeStrip({ run }: { run: Run }) {
  return (
    <section aria-label="Merge" className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline px-6 py-2.5 text-xs" data-testid="merge-strip">
      <GitMerge aria-hidden className="size-4 shrink-0 text-faint" />
      <span className="text-muted-foreground">Into</span>
      <span className="font-mono text-xs" data-testid="merge-into">{run.merge?.into || "the lead's branch"}</span>
      <span aria-hidden className="text-faint">·</span>
      <span className="text-muted-foreground">Integration check</span>
      {run.integrationCheck ? <code className={cn(code, "max-w-full break-words")}><Unbroken text={run.integrationCheck} /></code> : <span className="text-faint">the project's own check, when it has one</span>}
      <span className="ml-auto text-xs text-faint">Nothing is pushed. No other branch is touched.</span>
    </section>
  );
}

/** The merge, a row a branch, in the order they are merged: what is in, what stopped, what waits. */
function MergeTable({ run, selected, onSelect }: { run: Run; selected: string | null; onSelect: (id: string) => void }) {
  const rows = mergeRows(run);
  const into = run.merge?.into || "lead";
  const columns = "grid-cols-[minmax(0,1.5fr)_7.5rem] @[680px]/board:grid-cols-[minmax(10rem,1.5fr)_7.5rem_4.5rem_8.5rem_minmax(0,1fr)]";
  const wide = "hidden @[680px]/board:block";
  return <>
    <MergeStrip run={run} />
    <div role="table" aria-label="Merge" className="border-t border-hairline">
      <div role="row" className={cn("grid items-center gap-x-4 border-b border-hairline px-6 py-2.5", columns)}>
        {[["Branch", ""], ["State", ""], ["Commit", wide], ["Check after merge", wide], ["Note", wide]].map(([label, visibility]) => <div key={label} role="columnheader" className={cn(kicker, visibility)}>{label}</div>)}
      </div>
      {rows.map((row) => {
        const { piece } = row;
        const merge = currentMerge(piece);
        const check = checkCell(run, row);
        const note = mergeNote(run, row);
        return (
          <div key={piece.id} role="row" aria-selected={selected === piece.id} data-piece={piece.id} data-merge-state={row.state}
            className={cn("grid cursor-default items-center gap-x-4 border-b border-hairline px-6 py-2", columns, selected === piece.id ? "bg-selected" : "hover:bg-veil-card")} onClick={() => onSelect(piece.id)}>
            <div role="cell" className="flex min-w-0 items-center gap-3">
              <span className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-veil-raised text-2xs text-muted-foreground">{row.number}</span>
              <span className="min-w-0">
                <button type="button" data-testid="piece-title" className="block max-w-full break-words text-left text-xs leading-[18px] outline-none focus-visible:underline" onClick={() => onSelect(piece.id)}>{piece.title}</button>
                <span className="block truncate font-mono text-xs text-faint">{piece.branch ?? piece.id} → {into}</span>
              </span>
            </div>
            <div role="cell"><MergeStateMark state={row.state} /></div>
            <div role="cell" className={cn("font-mono text-xs text-muted-foreground", wide)} title={merge?.after ?? merge?.commit}>{shortCommit(merge?.after ?? merge?.commit) || "–"}</div>
            <div role="cell" className={cn("whitespace-nowrap text-xs", check.className, wide)} data-testid="merge-check">{check.text}</div>
            <div role="cell" className={cn("min-w-0 truncate text-xs text-muted-foreground", wide)} title={note || undefined} data-testid="merge-note">{note}</div>
          </div>
        );
      })}
      {rows.length === 0 && <p className="border-b border-hairline px-6 py-3 text-xs text-faint">No piece changed a file: there is nothing to merge.</p>}
    </div>
    <FinalChecks run={run} />
  </>;
}

/** The checks on the whole, once every branch is in: the integration check when it failed there, and each piece's commands run once more. */
function FinalChecks({ run }: { run: Run }) {
  const commands = [...(run.merge?.check ? [{ ...run.merge.check, piece: "" }] : []), ...(run.merge?.finalChecks ?? [])];
  if (!commands.length) return null;
  const numbers = pieceNumbers(run);
  const failed = commands.filter((command) => !command.passed);
  return (
    <section aria-label="Checks on the merged result" className="px-6 pt-4" data-testid="final-checks">
      <div className={kicker}>Checks on the merged result</div>
      <p className="mt-1 text-xs text-muted-foreground">
        {failed.length ? "A check failed with every branch in. Nothing was undone: no one merge is known to be at fault." : `${commands.length} ${commands.length === 1 ? "command" : "commands"} passed on ${shortCommit(run.merge?.finalHead)}: each piece's done-checks, run once more.`}
      </p>
      {failed.map((command, index) => (
        <div key={index}>
          {command.piece && <div className="mt-2 text-xs text-faint">Done-check of piece {numbers[command.piece] ?? command.piece}</div>}
          <CommandCard command={command} label={command.piece ? undefined : "Integration check"} />
        </div>
      ))}
    </section>
  );
}

/** Before a run starts: what it is expected to use, and what it runs with (18.02): two rows. The budget's own
 * limits open under it from its chip; a warning that the run may not fit is always shown. */
function PlanSummary({ run, busy, act }: { run: Run; busy: boolean; act: Act }) {
  const [limitsOpen, setLimitsOpen] = useState(false);
  const estimate = estimateText(run.estimate);
  const budget = heldBudget(run) ?? budgetText(run);
  const fit = run.fit ?? [];
  const windows = run.usage?.windows ?? [];
  const without = run.unestimated;
  return (
    <section aria-label="Plan summary" className="mx-6 rounded-lg bg-well hairline">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5 text-xs">
        <Gauge aria-hidden className="size-4 shrink-0 text-faint" />
        <span className="text-muted-foreground">Estimated use</span>
        {estimate ? <>
          <span className="font-mono" data-testid="run-estimate">{estimate}</span>
          <span className="text-muted-foreground">API-equivalent{without > 0 ? `, for ${run.pieces.length - without} of ${run.pieces.length} pieces` : ""}</span>
        </> : <span className="text-muted-foreground" data-testid="run-estimate">not given: the plan carries no estimate</span>}
      </div>
      {/* 18.02's limits row: the budget, how many workers at once, and the mode they run in. */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-hairline px-3.5 py-2.5 text-xs" data-testid="plan-limits">
        <span className="flex items-center gap-2">
          <span className="text-muted-foreground">Budget</span>
          <button
            type="button" aria-expanded={limitsOpen} aria-label={`Budget: ${budget ?? "none set"}. Change this run's limits`} title="Change this run's budget and window level"
            className={cn(valueChip, "font-mono hover:bg-veil-card", !budget && "font-sans text-faint")}
            onClick={() => setLimitsOpen((on) => !on)}
          >
            {budget ?? "none set"}
          </button>
        </span>
        <span className="flex items-center gap-2">
          <span className="text-muted-foreground">At once</span>
          <LimitField label="Workers at once in this run" value={limitsOf(run).workers} min={1} max={50} disabled={busy} onSave={(workers) => void act("limits", () => orchestration.setLimits(run.id, { ...limitsOf(run), workers }))} />
        </span>
        <span className="flex items-center gap-2">
          <span className="text-muted-foreground">Workers run in</span>
          <span className={cn(valueChip, "gap-1.5")} title={modeLabel(run.workerMode)}><ShieldOff aria-hidden className="size-3.5 text-accent" />{modeLabel(run.workerMode)}</span>
        </span>
        <span className="ml-auto flex items-center gap-1.5 text-xs text-add"><CircleCheck aria-hidden className="size-3.5" />No shared files</span>
      </div>
      {(limitsOpen || fit.length > 0) && (
        <div className="flex flex-col gap-2 border-t border-hairline px-3.5 py-2.5">
          {limitsOpen && <>
            <LimitsEditor run={run} busy={busy} act={act} workers={false} />
            {windows.length > 0 && (
              <p className="text-xs text-faint" data-testid="run-windows">{windows.map((window) => `${windowName(window)} at ${Math.round(window.percent)}%${window.resetsAt ? `, resets ${resetClock(window.resetsAt)}` : ""}`).join(" · ")}. A run's points are the change in the window while it runs; the window is shared with everything else you run.</p>
            )}
          </>}
          {fit.map((warning) => (
            <p key={warning} role="alert" className="flex items-start gap-1.5 text-xs text-warning"><TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />{warning}</p>
          ))}
        </div>
      )}
    </section>
  );
}

/** Once a run has started: how far it is, what it has spent, and the lead that runs it (18.01). */
function RunSummary({ run, lead, spend, unpriced }: { run: Run; lead: SessionEntry; spend: number | null; unpriced: boolean }) {
  // A piece stopped at the merge is not done (18.04): its result is not in the lead's branch.
  const done = new Set(donePieces(run).map((piece) => piece.id));
  const skipped = run.pieces.filter((piece) => piece.state === "skipped").length;
  const left = run.pieces.length - done.size - skipped;
  return (
    <section aria-label="Run summary" className="mx-6 grid grid-cols-1 gap-3 @[600px]/board:grid-cols-[0.8fr_1fr_1.1fr]">
      <div className="rounded-lg bg-well px-3.5 py-3 hairline" data-testid="run-pieces">
        <div className="text-2xs text-faint">Pieces</div>
        <div className="mt-1 text-xs text-muted-foreground"><span className="text-xl font-semibold text-foreground" data-testid="run-done">{done.size}</span> of {run.pieces.length} done</div>
        {/* Only what is done is coloured: the bar reads as progress, not as each piece's state. */}
        <div className="mt-2 flex gap-1" aria-hidden>
          {run.pieces.map((piece) => <span key={piece.id} data-segment={done.has(piece.id) ? "done" : "open"} className={cn("h-1 flex-1 rounded-full", done.has(piece.id) ? "bg-add" : "bg-veil-strong")} />)}
        </div>
        <div className="mt-2 text-2xs text-faint">{left} left{skipped ? ` · ${skipped} skipped` : ""}</div>
      </div>
      <SpendCard run={run} spend={spend} unpriced={unpriced} />
      <LeadCard run={run} lead={lead} />
    </section>
  );
}

/** What the run has spent (PRO-280, PRO-361, PRO-383). A run on a subscription leads with its points of the window
 * it draws on most, against its points budget, and that window's level and reset (18.01); its dollars come under them.
 * A run on an API key alone leads with dollars against its dollar budget.
 * `spend` is what its workers' tries cost so far as their sessions record it (PRO-273), every try included. */
function SpendCard({ run, spend, unpriced }: { run: Run; spend: number | null; unpriced: boolean }) {
  const limits = limitsOf(run);
  const dollars = spend ?? run.usage?.dollars ?? 0;
  // No limit (PRO-335): what it used is still shown, against nothing. A runtime older than PRO-280 sends the plan's budget only,
  // where a plan with no dollar budget is not No limit: it set none.
  const allowed = run.limits ? capAt(limits.dollars) : capAt(run.budget.dollars);
  const noLimit = run.limits ? limits.dollars === "none" : run.budget.dollars === "none";
  const planned = run.limits ? null : budgetText(run);
  const over = allowed !== null && dollars >= allowed;
  const window = run.usage?.subscription ? mainWindow(run) : null;
  const points = capAt(limits.points);
  const ceiling = capAt(limits.ceiling);
  const estimate = estimateText(run.estimate);
  // A subscription's dollars are what its tokens would cost on an API key: no dollar budget applies to them.
  const notBilled = !!run.usage?.subscription && !run.usage.apiKey;
  const noLimitChip = <span className="ml-1 rounded bg-veil-strong px-1.5 py-0.5 text-2xs font-medium text-muted-foreground" data-testid="run-no-limit">No limit</span>;
  const amount = (big: boolean) => <span className={cn(big ? "text-xl font-semibold" : "font-medium", over ? "text-destructive" : "text-foreground")}>${dollars.toFixed(2)}{unpriced ? "+" : ""}</span>;
  const against = allowed !== null && !notBilled ? ` of ${dollarsText(allowed)}` : noLimit && !notBilled ? <> spent{noLimitChip}</> : planned ? ` · budget ${planned}` : notBilled ? " API-equivalent, not billed" : " spent";
  const pointsOver = window && points !== null && window.points >= points;
  return (
    <div className="rounded-lg bg-well px-3.5 py-3 hairline" data-testid="run-budget">
      <div className="text-2xs text-faint">{window ? "Budget" : "Spend"}</div>
      {window ? <>
        <div className="mt-1 text-xs text-muted-foreground" data-testid="run-points">
          subscription <span className={cn("text-xl font-semibold", pointsOver ? "text-destructive" : "text-foreground")}>{Math.round(window.points)}</span>{points !== null ? ` of ${points} points` : <> points used{noLimitChip}</>}
        </div>
        {points !== null && points > 0 && (
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-veil-strong" aria-hidden>
            <div className={cn("h-full rounded-full", pointsOver ? "bg-destructive" : "bg-accent")} style={{ width: `${Math.min(100, (window.points / points) * 100)}%` }} />
          </div>
        )}
        {/* The window and its reset (18.01); where the run pauses is its title, and said here only when it is off. */}
        <div className="mt-2 text-xs text-muted-foreground" data-testid="run-window" title={ceiling !== null ? `The run pauses past ${ceiling}% of the window` : undefined}>{windowLine(window)}{ceiling === null ? " · window level off" : ""}</div>
        <div className="mt-1.5 text-2xs text-faint" data-testid="run-spend">{amount(false)}{against}{over ? " · over budget" : ""}{unpriced ? " · a model's tokens have no price" : ""}</div>
      </> : <>
        <div className="mt-1 text-xs text-muted-foreground" data-testid="run-spend">{amount(true)}{against}</div>
        {allowed !== null && allowed > 0 && (
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-veil-strong" aria-hidden>
            <div className={cn("h-full rounded-full", over ? "bg-destructive" : "bg-accent")} style={{ width: `${Math.min(100, (dollars / allowed) * 100)}%` }} />
          </div>
        )}
        <div className="mt-1.5 text-2xs text-faint">
          {over ? "Over budget" : notBilled ? "API-equivalent, not billed" : estimate ? `Estimated ${estimate} API-equivalent` : "The plan carries no estimate"}
          {unpriced ? " · a model's tokens have no price" : ""}
        </div>
      </>}
    </div>
  );
}

/** The lead that runs the run: its model and effort, and what its workers run with (18.01). */
function LeadCard({ run, lead }: { run: Run; lead: SessionEntry }) {
  const tab = lead.tabs.find((candidate) => candidate.id === run.lead.tabId) ?? lead.tabs.find((candidate) => candidate.id === lead.activeTab) ?? lead.tabs[0];
  const agent = tab?.harness ?? "claude";
  const running = run.inTurn ?? run.pieces.filter((piece) => piece.state === "running").length;
  return (
    <div className="rounded-lg bg-well px-3.5 py-3 hairline" data-testid="run-lead">
      <div className="text-2xs text-faint">Lead</div>
      <div className="mt-1.5 flex min-w-0 items-center text-xs">
        <span aria-hidden className={cn("mr-1.5 inline-block size-1.5 shrink-0 rounded-full bg-current", modelTier(agent, tab?.model).className)} />
        <span className="min-w-0 truncate"><ModelName dot={false} piece={{ agent, model: tab?.model ?? "", effort: tab?.effort ?? undefined }} /></span>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-faint" data-testid="run-workers">
        <span>{running} running</span>·<span>{limitsOf(run).workers} workers at a time</span>·
        <span className="flex items-center gap-1"><ShieldOff aria-hidden className="size-3" />{modeLabel(run.workerMode).toLowerCase()}</span>
      </div>
    </div>
  );
}

/** A piece's first check, and how many more it has: a command by its terminal mark, a review point by its own. */
function DoneWhenCell({ piece }: { piece: RunPiece }) {
  const first = piece.doneChecks[0];
  if (!first) return <span className="text-faint">–</span>;
  const Icon = first.type === "command" ? Terminal : ScanSearch;
  return <>
    <Icon aria-label={first.type === "command" ? "Command" : first.type === "vote" ? "Vote" : "Review"} className="size-3.5 shrink-0 text-faint" />
    <span className="truncate">{checkText(first)}</span>
    {piece.doneChecks.length > 1 && <span className="shrink-0 text-faint">+{piece.doneChecks.length - 1}</span>}
  </>;
}

/** Where a piece's worker will act without being asked, when that needs saying. */
function modeWarning(run: Run, piece: RunPiece): { short: string; full: string } | null {
  const mode = pieceMode(run, piece);
  if (piece.readsUntrusted && mode === "bypassPermissions") return { short: "outside text · bypass", full: "Reads text from outside the repository, and will run in bypass" };
  if (piece.readsUntrusted) return { short: "outside text", full: "Reads text from outside the repository" };
  if (raisesMode(run, piece)) return { short: `runs in ${modeLabel(mode).toLowerCase()}`, full: `Asks for more than this repository's workers run in: ${modeLabel(mode)}` };
  return null;
}

function PieceTable({ run, numbers, selected, editable, busy, refused, costOf, onSelect, onChange }: {
  run: Run;
  numbers: Record<string, number>;
  selected: string | null;
  editable: boolean;
  busy: boolean;
  /** The piece the last refused change names. */
  refused?: string;
  /** What a piece's worker has cost so far; `null` with no worker or no price. */
  costOf: (piece: RunPiece) => string | null;
  onSelect: (id: string) => void;
  onChange: (id: string, patch: Partial<RunPlanPiece>) => void;
}) {
  // The plan's columns before it starts; the run's once it has. They follow the board's own width (the
  // room beside an open piece): a column goes before a title is squeezed, and a title wraps, never cut (PRO-361).
  const columns = editable
    ? "grid-cols-[minmax(0,1fr)_13.5rem] @[720px]/board:grid-cols-[minmax(10rem,2.5fr)_10.5rem_minmax(0,1fr)_3rem_5.5rem] @[720px]/board:gap-x-3"
    : "grid-cols-[minmax(0,1fr)_6.5rem_1.75rem] @[540px]/board:grid-cols-[minmax(10rem,1.5fr)_minmax(7.5rem,1fr)_6.5rem_3.5rem_1.75rem] @[704px]/board:grid-cols-[minmax(10rem,1fr)_8rem_5.25rem_2.25rem_3rem_minmax(4rem,0.25fr)_1.75rem] @[704px]/board:gap-x-3";
  const wide = editable ? "hidden @[720px]/board:block" : "hidden @[704px]/board:block";
  const mid = "hidden @[540px]/board:block";
  const heads = editable ? [["Piece", ""], ["Model and effort", ""], ["Done when", wide], ["After", wide], ["Estimate", wide]] : [["Piece", ""], ["Model", mid], ["State", ""], ["Tries", wide], ["Cost", mid], ["Report", wide], ["", ""]];
  return (
    <div role="table" aria-label={editable ? "Plan" : "Pieces"} className="mt-4 border-t border-hairline">
      <div role="row" className={cn("grid items-center gap-x-4 border-b border-hairline px-6 py-2.5", columns)}>
        {heads.map(([label, visibility], index) => <div key={index} role="columnheader" className={cn(kicker, visibility)}>{label || <span className="sr-only">Worker</span>}</div>)}
      </div>
      {run.pieces.map((piece) => {
        const warning = modeWarning(run, piece);
        // The plan's After column names every piece it depends on; a started run's row only those not done (PRO-383).
        const after = piece.dependsOn.map((id) => numbers[id]).filter(Boolean).join(", ");
        const waitsFor = openDependencies(run, piece).map((dep) => numbers[dep.id]).filter(Boolean).join(", ");
        const shown = shownPieceState(run, piece);
        return (
          <div
            key={piece.id}
            role="row"
            aria-selected={selected === piece.id}
            data-piece={piece.id}
            data-piece-state={piece.state}
            data-shown-state={shown}
            className={cn("grid cursor-default items-center gap-x-4 border-b border-hairline px-6 py-2", columns, selected === piece.id ? "bg-selected" : "hover:bg-veil-card", refused === piece.id && "shadow-[inset_2px_0_0_var(--destructive)]")}
            onClick={() => onSelect(piece.id)}
          >
            <div role="cell" className="flex min-w-0 items-center gap-3">
              <span className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-veil-raised text-2xs text-muted-foreground">{numbers[piece.id]}</span>
              <span className="min-w-0">
                <button type="button" data-testid="piece-title" className="block max-w-full break-words text-left text-xs leading-[18px] outline-none focus-visible:underline" onClick={() => onSelect(piece.id)}>{piece.title}</button>
                {/* What it owns is in its brief; a row with something to warn of says that instead. */}
                {warning
                  ? <span role="note" aria-label={warning.full} title={warning.full} className="flex min-w-0 items-center gap-1 text-xs text-warning"><ShieldAlert aria-hidden className="size-3 shrink-0" /><span className="truncate">{warning.short}</span></span>
                  : <span className="block truncate font-mono text-xs text-faint">{[piece.kind, piece.owns.length ? piece.owns.join(", ") : "changes no files"].filter(Boolean).join(" · ")}</span>}
              </span>
            </div>
            {editable ? (
              <div role="cell" className="min-w-0"><ModelAndEffort piece={piece} disabled={busy} onChange={(patch) => onChange(piece.id, patch)} /></div>
            ) : (
              <div role="cell" className={cn("min-w-0 truncate text-xs", mid)}><ModelName piece={piece} /></div>
            )}
            {editable ? <>
              <div role="cell" className={cn("flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground", wide, "@[720px]/board:flex")}><DoneWhenCell piece={piece} /></div>
              <div role="cell" className={cn("font-mono text-xs text-muted-foreground", wide)}>{after || "–"}</div>
              <div role="cell" className={cn("font-mono text-xs", wide)}>{estimateText(piece.estimate) ?? <span className="text-faint">–</span>}</div>
            </> : <>
              <div role="cell"><PieceStateMark state={shown} toLead={!!piece.toLead} /></div>
              <div role="cell" className={cn("font-mono text-xs text-muted-foreground", wide)}>{piece.tries?.length || piece.attempts || "–"}</div>
              <div role="cell" data-testid="piece-cost" className={cn("font-mono text-xs", mid)}>{costOf(piece) ?? <span className="text-faint">–</span>}</div>
              <div role="cell" title={piece.note} className={cn("min-w-0 truncate text-xs", piece.state === "blocked" || piece.state === "failed" ? "text-destructive" : "text-muted-foreground", wide)} data-testid="piece-report">{reportLine(piece, waitsFor, limitsOf(run))}</div>
              <div role="cell" className="flex justify-end">
                {piece.worker && (
                  <WithTooltip label="Open worker">
                    <Button variant="ghost" size="icon-xs" aria-label={`Open the worker of ${piece.title}`} onClick={(event) => { event.stopPropagation(); selectSession(piece.worker!.sessionId); }}>
                      <SquareArrowOutUpRight />
                    </Button>
                  </WithTooltip>
                )}
              </div>
            </>}
          </div>
        );
      })}
    </div>
  );
}

/** What a row says of its piece: what it waits on while it is checked, else its worker's line, and that a verifier passed it.
 * `waitsFor` names only the pieces it depends on that are not done. */
function reportLine(piece: RunPiece, waitsFor: string, limits: RunLimits): string {
  if (piece.state === "verifying") return verifyingText(piece);
  const check = pieceCheck(piece);
  const read = piece.state === "done" && check?.outcome === "passed" && check.review ? (check.review.voters === 1 ? "verifier passed" : `${check.review.verifiers.filter((verifier) => verifier.verdict === "pass").length} of ${check.review.voters} verifiers passed`) : "";
  const queued = piece.state === "queued" ? (piece.queuedFor ? holdText({ limits }, piece.queuedFor) : waitsFor ? `Waits for ${waitsFor}` : "") : "";
  return [piece.note ?? queued, read].filter(Boolean).join(", ");
}

/** A model and effort as a row names them, marked with its tier's colour: the tier a worker ran at, else its model's
 * family, so a queued piece has its dot too (PRO-383). `dot={false}` where the caller draws its own. */
function ModelName({ piece, dot = true }: { piece: Pick<RunPiece, "agent" | "model" | "effort"> & { tier?: Tier }; dot?: boolean }) {
  const colour = piece.tier ? TIER_DOT[piece.tier] : piece.model ? modelTier(piece.agent, piece.model).className : null;
  return <>
    {dot && colour && <span aria-hidden data-testid="model-dot" className={cn("mr-1.5 inline-block size-1.5 rounded-full bg-current align-middle", colour)} />}
    <span>{piece.model ? modelLabel(piece.agent, piece.model) : `${piece.agent === "codex" ? "Codex" : "Claude"} default`}</span>{" "}
    <span className="text-muted-foreground">{piece.effort ? EFFORT_LABEL[piece.effort] ?? piece.effort : "Default"}</span>
  </>;
}

/** What a try came to, in the words its row shows: a label, the line after it, and for a failed check what the check printed. */
function tryResult(attempt: PieceTry): { label: string; text: string; output: string[]; tone: string } {
  if (!attempt.outcome) return attempt.worker ? { label: "Running", text: "", output: [], tone: "text-accent" } : { label: "Waiting for its worker", text: "", output: [], tone: "text-faint" };
  const detail = attempt.detail ?? "";
  const tone = fellShort(attempt) ? "text-destructive" : attempt.outcome === "done" ? "text-foreground" : "text-warning";
  const label = TRY_OUTCOME_LABEL[attempt.outcome];
  const failed = attempt.verification?.gates.find((gate) => !gate.passed);
  // A check TerminalX ran: which gate, in a line. What it printed is shown with the checks, below the tries.
  if (attempt.outcome === "checkFailed" && failed) return { label, text: gateFailureLine(failed), output: [], tone };
  if (attempt.outcome === "checkFailed") {
    const [first = "", ...rest] = detail.split("\n");
    // The end of what the check printed: that is where a test run says what failed.
    return { label, text: first.replace(/^The done-check did not hold:\s*/, ""), output: rest.filter((line) => line.trim()).slice(-8), tone };
  }
  return { label, text: detail.replace(/^The worker reported (failed|partial):\s*/, "").replace(/^Reported (partial|blocked):\s*/, ""), output: [], tone };
}

/** A failed gate in a line: the command and how it exited, the files out of scope, or the first thing the gate said. */
function gateFailureLine(gate: GateResult): string {
  const command = gate.commands?.find((ran) => !ran.passed);
  if (command) return `${command.run} ${command.exitCode != null ? `exited ${command.exitCode}` : "did not finish"}`;
  const lines = (gate.detail ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const named = lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  if (gate.gate === "scope" && named.length) return `changed ${named.join(", ")}, outside its files`;
  if (gate.gate === "review" && named.length) return named[0];
  return `${GATE_LABEL[gate.gate].toLowerCase()}: ${lines[0] ?? "failed"}`;
}

/** One command of the command gate: what was run, how it ended, and for one that failed the end of what it printed. */
function CommandCard({ command, label, passedOver = false }: { command: CommandRun; label?: string; /** It failed here and on the base alike, so the gate passed over it (#1004). */ passedOver?: boolean }) {
  const lines = (command.output ?? "").split("\n").filter((line) => line.trim()).slice(-12);
  return (
    <div className="mt-2 rounded-lg bg-well px-3 py-2.5 hairline" data-testid="done-check" data-check={command.passed ? "passed" : passedOver ? "onBase" : "failed"}>
      <div className="flex items-center gap-2 text-xs">
        <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">{label ?? (command.project ? "Project check" : "Done-check")}</span>
        <span className={cn("ml-auto shrink-0", command.passed ? "text-add" : passedOver ? "text-warning" : "text-destructive")}>
          {command.passed ? `passed · ${durationText(command.millis)}` : passedOver ? `fails on the base too · exit ${command.exitCode}` : command.exitCode != null ? `failed · exit ${command.exitCode}` : "failed · did not finish"}
        </span>
      </div>
      <div className="mt-1 break-words font-mono text-xs"><Unbroken text={command.run} /></div>
      {command.onBase && <OnBaseLine base={command.onBase} passedOver={passedOver} />}
      {lines.length > 0 && (
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-[17px] text-muted-foreground scrollbar-thin">
          {lines.map((line, index) => <div key={index}>{line.split(/(FAILED|panicked|error(?=[:\[]))/).map((part, at) => (at % 2 ? <span key={at} className="text-destructive">{part}</span> : part))}</div>)}
        </pre>
      )}
    </div>
  );
}

/** How a failed command came out on the commit the result started from (#1004), and what that made of the failure. */
function OnBaseLine({ base, passedOver }: { base: CommandRun; passedOver: boolean }) {
  const same = passedOver;
  const how = base.passed ? "passed" : base.exitCode != null ? `failed · exit ${base.exitCode}` : "did not finish";
  return (
    <p className={cn("mt-1.5 text-xs", same ? "text-muted-foreground" : "text-destructive")} data-testid="done-check-base" data-same={same}>
      On the base: {how}. {same ? "The same failure is already there, so it is not this piece's." : base.passed ? "Only this piece's change fails it." : "It fails otherwise there: this failure is the piece's own."}
    </p>
  );
}

/** A blocked piece the run hands to the lead by itself (#1004): why, and why it is not there yet. */
function ToLeadNote({ piece }: { piece: RunPiece }) {
  const toLead = piece.toLead!;
  return (
    <p className="flex items-start gap-2 rounded-lg bg-well px-3 py-2 text-xs text-muted-foreground hairline" data-testid="piece-to-lead">
      <Sparkles aria-hidden className="mt-0.5 size-3.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        Goes to the lead by itself{toLead.for === "review" ? ", to review the diff" : ", to finish"}: <Prose text={toLead.stuck} />. {toLead.waits ?? "It is handed over at the next read of the run."} You can still decide otherwise below.
      </span>
    </p>
  );
}

/** What the run did by itself (#1004), newest first: where a stop needed no person, the step it took and why. */
function RunEvents({ run, numbers, onSelect }: { run: Run; numbers: Record<string, number>; onSelect: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const events = [...(run.events ?? [])].reverse();
  if (!events.length) return null;
  const shown = all ? events : events.slice(0, 5);
  return (
    <section aria-label="What the run decided" className="mx-6 mt-4" data-testid="run-events">
      <div className={cn(kicker, "mb-2")}>What the run decided</div>
      <ol className="flex flex-col divide-y divide-hairline rounded-lg bg-well hairline">
        {shown.map((event, index) => <RunEventRow key={`${event.at}-${index}`} event={event} number={event.piece ? numbers[event.piece] : undefined} onSelect={onSelect} />)}
      </ol>
      {events.length > shown.length && <Button size="xs" variant="ghost" className="mt-1" onClick={() => setAll(true)}>Show all {events.length}</Button>}
    </section>
  );
}

function RunEventRow({ event, number, onSelect }: { event: RunEvent; number?: number; onSelect: (id: string) => void }) {
  return (
    <li className="flex min-w-0 items-start gap-3 px-3 py-2 text-xs" data-testid="run-event" data-step={event.step}>
      <span className="w-24 shrink-0 text-faint" title={new Date(event.at).toLocaleString()}>{relativeTime(event.at)}</span>
      <span className="min-w-0 flex-1">
        <span className="font-medium text-foreground">{AUTO_STEP_LABEL[event.step]}</span>
        {event.piece && number != null && <> · <button type="button" className="text-muted-foreground underline-offset-2 hover:underline" onClick={() => onSelect(event.piece!)}>piece {number}</button></>}
        <span className="block text-muted-foreground"><Prose text={event.message} /></span>
        {event.stuck && <span className="mt-0.5 block break-words text-faint"><Prose text={event.stuck} /></span>}
      </span>
    </li>
  );
}

/** One verifier, or the verifiers of a vote: why a model was asked, what each said, and what it used. */
function ReviewCard({ agent, review, check }: { agent: string; review: RunReview; check: RunVerification }) {
  const tokens = tokensText(reviewTokens(review));
  const passes = review.verifiers.filter((verifier) => verifier.verdict === "pass").length;
  const status = check.outcome === "passed" ? { text: review.voters === 1 ? "passed" : `passed · ${passes} of ${review.voters}`, tone: "text-add" }
    : check.outcome === "failed" ? { text: review.voters === 1 ? "failed" : `failed · ${passes} of ${review.voters} passed`, tone: "text-destructive" }
    : check.outcome === "inconclusive" ? { text: "no verdict", tone: "text-warning" }
    : review.verifiers.some((verifier) => verifier.waiting) ? { text: "needs you", tone: "text-warning" }
    : { text: "reading", tone: "text-info" };
  const said = (verifier: RunVerifier) => (verifier.verdict === "pass" ? "Pass" : verifier.verdict === "fail" ? "Fail" : verifier.problem ? "No verdict" : verifier.waiting ? "Needs you" : "Reading");
  return (
    <div className="mt-2 rounded-lg bg-well px-3 py-2.5 hairline" data-testid="piece-review" data-review={check.outcome ?? "open"}>
      <div className="flex items-center gap-2 text-xs">
        <ScanSearch aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">{review.voters === 1 ? "Verifier" : `Vote · ${review.threshold} of ${review.voters} must pass`}</span>
        <span className={cn("ml-auto shrink-0", status.tone)}>{status.text}{tokens ? <span className="text-faint" title="What the verifier sessions used, apart from the worker"> · {tokens}</span> : null}</span>
      </div>
      <ul className="mt-1 text-xs leading-[18px] text-muted-foreground">{review.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
      <ul className="mt-2 flex flex-col gap-2">
        {review.verifiers.map((verifier, index) => (
          <li key={index} className="text-xs" data-verdict={verifier.verdict ?? (verifier.problem ? "none" : verifier.waiting ? "waiting" : "open")}>
            <div className="flex items-center gap-2">
              <span className="min-w-0 truncate"><ModelName piece={{ agent, model: verifier.model, effort: verifier.effort }} /></span>
              <span className={cn("shrink-0", verifier.verdict === "pass" ? "text-add" : verifier.verdict === "fail" ? "text-destructive" : verifier.problem || verifier.waiting ? "text-warning" : "text-info")}>{said(verifier)}</span>
              {verifier.session && <button type="button" className="ml-auto shrink-0 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline" onClick={() => {
                selectSession(verifier.session!.sessionId);
                if (verifier.session!.tabId) void setActiveTab(verifier.session!.sessionId, verifier.session!.tabId).catch(console.error);
              }}>Open</button>}
            </div>
            {(verifier.evidence?.length ?? 0) > 0 && <ul className="mt-1 list-disc break-words pl-4 font-mono text-xs leading-[17px] text-muted-foreground">{verifier.evidence!.map((line) => <li key={line}>{line}</li>)}</ul>}
            {verifier.waiting && <p className="mt-1 text-xs leading-[17px] text-warning">{verifier.waiting}</p>}
            {verifier.problem && <p className="mt-1 text-xs leading-[17px] text-faint">{verifier.problem}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** How a result was checked: each gate in the order it ran, the commands as TerminalX ran them, and the verifier when one was asked.
 * The check shown is the current try's, or the last one a try had: a piece waiting for its next worker shows why it went back. */
function Checks({ piece }: { piece: RunPiece }) {
  const tries = piece.tries ?? [];
  let at = tries.length - 1;
  while (at >= 0 && !tries[at].verification) at -= 1;
  if (at < 0) return null;
  const check = tries[at].verification!;
  const failed = check.gates.find((gate) => !gate.passed);
  // A command that failed in a gate that passed is a failure the base has too, passed over (#1004).
  const commands = check.gates.flatMap((gate) => (gate.commands ?? []).map((command) => ({ command, passedOver: gate.passed && !command.passed })));
  const outside = failed?.gate === "scope" ? (failed.detail ?? "").split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2)) : [];
  // The gate under way: the first that has not run, while nothing has failed and the check is open.
  const next = !failed && !check.outcome ? GATE_ORDER.find((gate) => !check.gates.some((ran) => ran.gate === gate) && (gate !== "review" || !!check.review)) : undefined;
  return (
    <Section title={at === tries.length - 1 ? "Checks" : `Checks of try ${at + 1}`}>
      <div data-testid="piece-checks" data-check-outcome={check.outcome ?? "open"}>
        <ol aria-label="Gates" className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          {GATE_ORDER.map((gate) => {
            const ran = check.gates.find((result) => result.gate === gate);
            const state = ran ? (ran.passed ? "passed" : "failed") : gate === next || (gate === "review" && check.review && !check.outcome) ? "running" : failed ? "skipped" : check.outcome ? "notNeeded" : "waiting";
            const Icon = state === "passed" ? CircleCheck : state === "failed" ? CircleX : CircleDashed;
            const unasked = gate === "commands" && !ran && !!check.facts?.commandsNotRun;
            const words = unasked ? "not run" : state === "notNeeded" ? (gate === "commands" ? "no command" : "not needed") : state === "skipped" ? "not run" : state;
            return (
              <li key={gate} data-gate={gate} data-gate-state={state} title={ran?.detail ?? (unasked ? "Not run: nobody approved this plan, and this piece's worker is asked before it runs a command. A verifier read the result instead." : state === "skipped" ? "A check before it failed, so it did not run." : state === "notNeeded" && gate === "review" ? "The checks before it passed and nothing called for a reader: no model was asked." : undefined)}
                className={cn("inline-flex items-center gap-1 whitespace-nowrap", state === "passed" ? "text-add" : state === "failed" ? "text-destructive" : state === "running" ? "text-info" : "text-faint")}>
                {state === "running" ? <StatusPinwheel state="working" decorative className="size-3" /> : <Icon aria-hidden className="size-3 shrink-0" />}
                <span className={state === "passed" || state === "failed" ? "text-foreground" : undefined}>{GATE_LABEL[gate]}</span>
                <span className="sr-only">: {words}</span>
              </li>
            );
          })}
        </ol>
        {failed && !failed.commands?.length && failed.gate !== "review" && (
          <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-[18px] text-destructive" data-testid="gate-failure">{failed.detail}</p>
        )}
        {outside.length > 0 && (
          <p role="note" className="mt-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs leading-[18px]">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <span>The change is outside this piece's files. A worker may not edit another piece's files.</span>
          </p>
        )}
        {commands.map(({ command, passedOver }, index) => <CommandCard key={index} command={command} passedOver={passedOver} />)}
        {check.review && <ReviewCard agent={piece.agent} review={check.review} check={check} />}
        {check.outcome === "passed" && !check.review && <p className="mt-2 text-xs leading-[17px] text-faint">Accepted without a model: the checks above were enough.</p>}
        {check.outcome === "inconclusive" && <p className="mt-2 text-xs leading-[18px] text-warning">{check.failure}</p>}
      </div>
    </Section>
  );
}

/** Every try of a piece, oldest first: what it ran on, what it cost, why it was made, and how it ended. */
function Tries({ piece }: { piece: RunPiece }) {
  const tries = piece.tries ?? [];
  return (
    <ol aria-label="Tries" className="mt-2" data-testid="piece-tries">
      {tries.map((attempt, index) => {
        const result = tryResult(attempt);
        const cost = costText(attempt.costUsd, attempt.costUnpricedModels);
        return (
          <li key={index} className="flex gap-3" data-try={index + 1} data-try-outcome={attempt.outcome ?? (attempt.worker ? "running" : "waiting")}>
            <div className="flex flex-col items-center">
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-veil-raised text-2xs text-muted-foreground">{index + 1}</span>
              {index < tries.length - 1 && <span aria-hidden className="mt-1 flex-1 border-l border-hairline" />}
            </div>
            <div className="min-w-0 flex-1 pb-3">
              <div className="flex items-center gap-2 text-xs">
                <span className="min-w-0 truncate"><ModelName piece={{ agent: piece.agent, model: attempt.model, effort: attempt.effort, tier: attempt.tier }} /></span>
                {attempt.worker && <button type="button" className="ml-auto shrink-0 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline" onClick={() => selectSession(attempt.worker!.sessionId)}>Open worker</button>}
                <span className={cn("shrink-0 font-mono text-xs text-faint", !attempt.worker && "ml-auto")} title={attempt.costUnpricedModels?.length ? `Without ${attempt.costUnpricedModels.join(", ")}: no price is known for it` : "At API list prices"}>{cost ?? "–"}</span>
              </div>
              <div className="mt-0.5 text-xs leading-4 text-faint">{TRY_STEP_LABEL[attempt.step]}</div>
              <div className={cn("mt-1 line-clamp-3 break-words text-xs leading-[18px]", result.tone)} title={result.text || undefined}>
                {result.label}{result.text ? `: ${result.text}` : ""}
              </div>
              {result.output.length > 0 && <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-well px-2 py-1.5 font-mono text-xs leading-[17px] text-muted-foreground hairline scrollbar-thin">{result.output.join("\n")}</pre>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** The tiers `modelTier` names, as the routing table's tiers. */
const NAMED_TIER: Record<string, Tier | undefined> = { Haiku: "small", Sonnet: "mid", Opus: "large", Fable: "top" };

/**
 * A piece's model and effort as one pill (18.02): the tier's dot, the model, the effort. It opens one menu with
 * both choices, as the composer's model picker does; each change is saved as part of the plan.
 */
function ModelAndEffort({ piece, disabled, onChange }: { piece: RunPiece; disabled: boolean; onChange: (patch: Partial<RunPlanPiece>) => void }) {
  const models = useModels(piece.agent);
  const menu = useRowMenu({ onOpenChange: (open) => { if (!open) picker.resetQuery(); } });
  const current = modelForTab(models, piece.model);
  const efforts = effortChoices(current, piece.effort);
  // The empty choice is "not named by the plan": the piece's kind decides, and it shows what that came to.
  const byKind = piece.kind ? `by kind: ${piece.kind}` : "by kind";
  const kindModel = piece.model ? modelLabel(piece.agent, piece.model) : `${piece.agent === "codex" ? "Codex" : "Claude"} default`;
  const modelValue = piece.modelByKind ? "" : piece.model;
  const effortValue = piece.effortByKind ? "" : piece.effort ?? "";
  const fromKind = [piece.modelByKind && "model", piece.effortByKind && "effort"].filter(Boolean).join(" and ");
  // The engine's tier when it gave one; else the tier the model's own name places it in (a plan's named model).
  const tier = piece.tier ?? NAMED_TIER[modelTier(piece.agent, piece.model).text];
  const chooseModel = (model: string) => {
    if (model === modelValue) return;
    const next = modelForTab(models, model);
    // An effort the new model does not have goes back to that model's default; one the kind chose stays the kind's.
    onChange({ model, effort: !piece.effortByKind && piece.effort && next?.efforts.includes(piece.effort) ? piece.effort : undefined });
  };
  const chooseEffort = (effort: string) => {
    if (effort !== effortValue) onChange({ effort: effort || undefined });
  };
  // The shared model picker over the piece's own agent; a plan stores no Fast, so none is offered.
  const agents = useMemo(() => [{ id: piece.agent, name: agentName(piece.agent) }], [piece.agent]);
  const picker = useFormAgentPicker({
    value: { agent: piece.agent, model: modelValue, effort: effortValue },
    onChange: (next, changed) => {
      if (changed === "model") chooseModel(next.model);
      else if (changed === "effort") chooseEffort(next.effort);
      else if (changed === "pick" && (next.model !== modelValue || next.effort !== effortValue)) onChange({ model: next.model, effort: next.effort || undefined });
    },
    agents,
    models,
    efforts,
    alwaysEffort: true,
    defaultModelLabel: piece.modelByKind ? `${kindModel} (${byKind})` : `By kind${piece.kind ? ` (${piece.kind})` : ""}`,
    defaultEffortLabel: piece.effortByKind && piece.effort ? `${EFFORT_LABEL[piece.effort] ?? piece.effort} (${byKind})` : "Default",
    unknownModelLabel: (id) => modelLabel(piece.agent, id),
    groupLabels: { model: `Model of ${piece.title}`, effort: `Effort of ${piece.title}` },
    onPicked: () => menu.setOpen(false),
  });
  return (
    <span className="flex min-w-0" onClick={(event) => event.stopPropagation()}>
      <DropdownMenu {...menu.root}>
        <DropdownMenuTrigger asChild {...menu.trigger}>
          <button
            type="button" disabled={disabled} data-testid="piece-model-pill"
            aria-label={`Model and effort of ${piece.title}`}
            title={fromKind ? `The ${fromKind} come from the routing table, ${byKind}` : undefined}
            className="inline-flex h-7 min-w-0 max-w-full items-center gap-1 rounded-md border border-hairline bg-background px-2 text-xs outline-none hover:bg-veil-card focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60 data-[state=open]:bg-veil-raised"
          >
            <span className="min-w-0 truncate"><ModelName piece={{ ...piece, tier }} /></span>
            <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className={AGENT_MODEL_MENU_CONTENT_CLASS}>
          <AgentModelMenu {...picker.menu} testIdPrefix="piece-model" />
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** The run's own fields: what Edit plan changes. A piece is edited from its brief. */
function PlanForm({ run, busy, onCancel, onSave }: { run: Run; busy: boolean; onCancel: () => void; onSave: (plan: RunPlan) => void }) {
  const [goal, setGoal] = useState(run.goal);
  const [points, setPoints] = useState(run.budget.points == null ? "" : String(run.budget.points));
  const [dollars, setDollars] = useState(run.budget.dollars == null ? "" : String(run.budget.dollars));
  const [integrationCheck, setIntegrationCheck] = useState(run.integrationCheck ?? "");
  // "none" is No limit (PRO-335); empty follows the settings.
  const amount = (text: string): Cap | undefined => (text.trim().toLowerCase() === "none" ? "none" : text.trim() === "" || !Number.isFinite(Number(text)) || Number(text) < 0 ? undefined : Number(text));
  return (
    <form aria-label="Edit plan" className="mx-6 mb-3 flex flex-col gap-3 rounded-lg bg-well p-3.5 hairline" onSubmit={(event) => { event.preventDefault(); onSave({ ...planOf(run), goal, budget: { points: amount(points), dollars: amount(dollars) }, integrationCheck: integrationCheck.trim() || undefined }); }}>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">Goal
        <textarea className={cn(field, "min-h-[3.5rem] resize-y text-xs text-foreground")} value={goal} onChange={(event) => setGoal(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">Integration check
        <input className={cn(field, "font-mono text-foreground")} value={integrationCheck} placeholder="The project's own check command" onChange={(event) => setIntegrationCheck(event.target.value)} />
        <span className="text-2xs text-faint">Run by TerminalX in the lead's checkout after each piece is merged; it must exit 0. A merge that fails it is undone.</span>
      </label>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Budget, points
          <input inputMode="decimal" placeholder="From settings" title="A number, or none for No limit" className={cn(field, "w-28 text-foreground")} value={points} onChange={(event) => setPoints(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Budget, dollars
          <input inputMode="decimal" placeholder="From settings" title="A number, or none for No limit" className={cn(field, "w-28 text-foreground")} value={dollars} onChange={(event) => setDollars(event.target.value)} />
        </label>
        <span className="ml-auto flex gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button type="submit" size="sm" disabled={busy || !goal.trim()}>Save plan</Button>
        </span>
      </div>
      <p className="text-2xs text-faint">The budget is recorded with the run and shown here. To change a piece, open it and edit its brief.</p>
    </form>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-5 first:mt-0">
      <div className={kicker}>{title}</div>
      <div className="mt-1 text-xs leading-[19px]">{children}</div>
    </section>
  );
}

function Lines({ lines, empty }: { lines: string[]; empty: string }) {
  if (!lines.length) return <span className="text-faint">{empty}</span>;
  return lines.length === 1 ? <>{lines[0]}</> : <ul className="list-disc pl-4">{lines.map((line) => <li key={line}>{line}</li>)}</ul>;
}

/**
 * A path, branch or command that may wrap only where a reader would break it: after a `/` and at its spaces,
 * never in the middle of a name (PRO-383). Its container keeps `break-words` for a single name wider than the line.
 */
function Unbroken({ text }: { text: string }) {
  return <>{text.split(/(?<=\/)/).map((part, index) => <span key={index}>{index > 0 && <wbr />}{part}</span>)}</>;
}

/** Text with `code` in backticks, as reports and notes write it. */
function Prose({ text }: { text: string }) {
  return <>{text.split(/`([^`]+)`/).map((part, index) => (index % 2 ? <code key={index} className={code}>{part}</code> : part))}</>;
}

/** One line of evidence: a command and how it ended (`cargo t: exit 0`), or a claim with its place. */
function EvidenceLine({ line }: { line: string }) {
  const ran = /^`?(.+?)`?(?::\s*|\s+[·-]\s+)((?:exit(?:ed)?|exit code)\s+-?\d+.*)$/i.exec(line.trim());
  if (!ran) return <Prose text={line} />;
  return <><code className={code}>{ran[1]}</code> <span className="text-muted-foreground">{ran[2]}</span></>;
}

/** A section of a report: its lines, or that it said nothing there. */
function ReportList({ lines, empty, render = (line) => <Prose text={line} /> }: { lines?: string[]; empty: string; render?: (line: string) => ReactNode }) {
  if (!lines?.length) return <span className="text-muted-foreground" data-empty>{empty}</span>;
  return <ul className="flex flex-col gap-1">{lines.map((line, index) => <li key={index} className="break-words">{render(line)}</li>)}</ul>;
}

/** The last try that reported, and its report. */
function reported(piece: RunPiece): PieceTry | undefined {
  return [...(piece.tries ?? [])].reverse().find((attempt) => attempt.report);
}

/** What a worker reported beyond its result (18.01): every section, each saying so when it is empty. */
function ReportSections({ attempt }: { attempt: PieceTry }) {
  const report = attempt.report;
  const facts = attempt.verification?.facts;
  // What git counted when the result was checked, else what the worker said it changed.
  const changes = facts?.changes?.length ? facts.changes : (facts?.files.length ? facts.files : report?.changed?.files ?? []).map((path) => ({ path, added: undefined, removed: undefined }));
  const where = [attempt.branch ?? report?.changed?.branch, shortCommit(facts?.commit ?? report?.changed?.commit)].filter(Boolean).join(" · ");
  return (
    <div data-testid="piece-report-sections" className="mt-5">
      <Section title="Evidence"><ReportList lines={report?.evidence} empty="None given" render={(line) => <EvidenceLine line={line} />} /></Section>
      <Section title="Changed">
        {changes.length ? (
          <ul className="flex flex-col gap-0.5 font-mono text-xs" data-testid="piece-changed">
            {changes.map((change) => (
              <li key={change.path} className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 break-words"><Unbroken text={change.path} /></span>
                {change.added != null && <span className="shrink-0 text-add">+{change.added}</span>}
                {!!change.removed && <span className="shrink-0 text-destructive">−{change.removed}</span>}
              </li>
            ))}
          </ul>
        ) : <span className="text-muted-foreground" data-empty>No file</span>}
        {where && <div className="mt-1.5 break-words font-mono text-xs text-faint"><Unbroken text={where} /></div>}
      </Section>
      <Section title="Not done"><ReportList lines={report?.notDone} empty="Nothing" /></Section>
      <Section title="Could not read"><ReportList lines={report?.couldNotRead} empty="Nothing" /></Section>
      <Section title="Uncertain"><ReportList lines={report?.uncertain} empty="Nothing" /></Section>
    </div>
  );
}

/** What its workers used: the output tokens of every try, as `41k out`. */
function outputText(piece: RunPiece): string | null {
  const tries = (piece.tries ?? []).filter((attempt) => attempt.step !== "lead" && attempt.outputTokens != null);
  if (!tries.length) return null;
  const tokens = tries.reduce((sum, attempt) => sum + (attempt.outputTokens ?? 0), 0);
  return `${tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : tokens} out`;
}

/** Where a blocked piece's fix lies outside its own files, and who owns them (18.03). */
function OutsideWarning({ run, piece }: { run: Run; piece: RunPiece }) {
  const outside = piece.outside ?? [];
  if (!outside.length) return null;
  const numbers = pieceNumbers(run);
  return (
    <div role="note" data-testid="piece-outside" className="mt-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs leading-[18px]">
      <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <div className="min-w-0">
        <div>The fix is outside this piece's files. A worker may not edit another piece's files.</div>
        <ul className="mt-1 text-muted-foreground">
          {outside.map((file) => <li key={file.path} className="break-words"><code className={code}><Unbroken text={file.path} /></code>{file.owner ? ` · piece ${numbers[file.owner] ?? file.owner} owns it` : ""}</li>)}
        </ul>
      </div>
    </div>
  );
}

/** A blocked piece's four ways on (18.03): the lead takes it over, its files are widened for a fresh worker, its worker gets a note, or it is left out. */
function BlockedActions({ run, piece, busy, act }: { run: Run; piece: RunPiece; busy: boolean; act: Act }) {
  const [open, setOpen] = useState<"widen" | "note" | "skip" | null>(null);
  const [text, setText] = useState("");
  const [files, setFiles] = useState(() => (piece.outside ?? []).map((file) => file.path).join("\n"));
  const numbers = pieceNumbers(run);
  const along = skippedWith(run, piece.id);
  const worker = piece.worker ?? [...(piece.tries ?? [])].reverse().find((attempt) => attempt.worker && attempt.step !== "lead")?.worker;
  // Paused on its budget, what asks a model waits: skipping is git bookkeeping and does not.
  const paused = run.state === "needsYou" ? "The run is paused on its budget, and this asks a model. Raise the budget and resume, or skip the piece." : undefined;
  const done = async (name: string, work: () => Promise<Run | null>) => {
    if (await act(name, work)) setOpen(null);
  };
  const toggle = (which: "widen" | "note" | "skip") => setOpen((now) => (now === which ? null : which));
  return (
    <div className="flex w-full flex-col gap-2.5" data-testid="blocked-actions">
      {open === "note" && (
        <form className="flex flex-col gap-2" aria-label="Note to the worker" onSubmit={(event) => { event.preventDefault(); void done("note", () => orchestration.note(run.id, piece.id, text)); }}>
          <textarea autoFocus rows={3} aria-label="Note" placeholder="What should the worker know or do?" className={cn(field, "resize-y text-xs")} value={text} onChange={(event) => setText(event.target.value)} />
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-2xs text-faint">Sent to its last worker, in its own worktree. Its next report is checked again.</span>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
            <Button type="submit" size="sm" variant="accent" disabled={busy || !text.trim()}>{busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Send />}Send note</Button>
          </span>
        </form>
      )}
      {open === "widen" && (
        <form className="flex flex-col gap-2" aria-label="Widen scope" onSubmit={(event) => { event.preventDefault(); void done("widen", () => orchestration.widen(run.id, piece.id, split(files))); }}>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Files it may change as well, one a line
            <textarea autoFocus rows={3} className={cn(field, "resize-y font-mono text-foreground")} value={files} placeholder="src/store/projects.rs" onChange={(event) => setFiles(event.target.value)} />
          </label>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-2xs text-faint">A fresh worker tries again on {piece.model ? modelLabel(piece.agent, piece.model) : "the same model"}, told what went before.</span>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
            <Button type="submit" size="sm" variant="accent" disabled={busy || !split(files).length}>{busy ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCw />}Widen and retry</Button>
          </span>
        </form>
      )}
      {open === "skip" && (
        <div role="group" aria-label="Skip piece" className="flex items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 text-muted-foreground">
            {along.length ? `Skip piece ${numbers[piece.id]}, and piece ${numberList(along.map((other) => numbers[other.id]))} with it, which ${along.length === 1 ? "depends" : "depend"} on it? ` : `Skip piece ${numbers[piece.id]}? `}
            The run is merged without {along.length ? "them" : "it"}.
          </span>
          <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void done("skip", () => orchestration.skip(run.id, piece.id))}><SkipForward />Skip</Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="accent" disabled={busy || !!paused} title={paused ?? "The lead finishes it in its own checkout, where it may change any file. You are shown when it is done."} onClick={() => void act("takeOver", () => orchestration.takeOver(run.id, piece.id))}>
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Sparkles />}Take over in lead
        </Button>
        <Button size="sm" variant="outline" disabled={busy || !!paused} aria-pressed={open === "widen"} title={paused} onClick={() => toggle("widen")}><RotateCw />Widen scope and retry</Button>
        <Button size="sm" variant="outline" disabled={busy || !!paused || !worker} aria-pressed={open === "note"} title={paused ?? (worker ? undefined : "It has no worker session to send a note to. Widen its scope to start a fresh one.")} onClick={() => toggle("note")}><MessageSquare />Send a note to the worker</Button>
        <Button size="sm" variant="outline" disabled={busy} aria-pressed={open === "skip"} onClick={() => toggle("skip")}><SkipForward />Skip piece</Button>
      </div>
    </div>
  );
}

/**
 * A piece with the lead: check and finish it, open the lead's chat, or skip it. On a piece the lead
 * is held to, Check and finish first lists the files outside the piece it would add, and finishes
 * only once the person confirms adding those files and no others.
 */
function LeadActions({ run, piece, number, busy, act, onShowChat }: { run: Run; piece: RunPiece; number: number; busy: boolean; act: Act; onShowChat: () => void }) {
  const held = !!piece.tries?.at(-1)?.heldToOwns;
  // The files outside the piece the person is asked to confirm, once Check and finish found some.
  const [widens, setWidens] = useState<string[] | null>(null);
  const finish = (accept: string[]) => act("finish", async () => {
    try {
      return await orchestration.finish(run.id, piece.id, accept);
    } catch (e) {
      // The lead committed another file outside it since the list was shown: ask again, with the new list.
      const refusal = refusalOf(e);
      const files = refusal.details?.files;
      if (refusal.code === "confirm_widening" && Array.isArray(files)) {
        setWidens(files.filter((file): file is string => typeof file === "string"));
        return null;
      }
      throw e;
    }
  });
  const check = () => void act("finish", async () => {
    const outside = held ? await orchestration.finishWidens(run.id, piece.id) : [];
    if (outside.length) {
      setWidens(outside);
      return null;
    }
    return orchestration.finish(run.id, piece.id);
  });
  return (
    <div className="flex w-full flex-col gap-2.5">
      {held && (
        <p className="w-full text-xs text-muted-foreground" data-testid="piece-held-to-owns">
          The lead is held to this piece's files. Check and finish lists any it changed outside them and asks before adding them to the piece.
        </p>
      )}
      {widens && (
        <div role="group" aria-label="Confirm widening" className="flex flex-col gap-2 text-xs" data-testid="finish-widens">
          <span className="text-muted-foreground">The lead changed {widens.length === 1 ? "a file" : "files"} outside piece {number}. Checking and finishing it adds {widens.length === 1 ? "it" : "them"} to the piece:</span>
          <ul className="flex flex-col gap-1">
            {widens.map((path) => <li key={path} className="break-all"><code className={code}>{path}</code></li>)}
          </ul>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-2xs text-faint">The piece owns {widens.length === 1 ? "it" : "them"} from then on.</span>
            <Button size="sm" variant="ghost" onClick={() => setWidens(null)}>Cancel</Button>
            <Button size="sm" variant="accent" disabled={busy} onClick={() => { const accept = widens; void finish(accept).then((ok) => { if (ok) setWidens((now) => (now === accept ? null : now)); }); }}>
              {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <CircleCheck />}Add and finish
            </Button>
          </span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!widens && (
          <Button size="sm" variant="accent" disabled={busy} title="Runs this piece's commands in the lead's checkout on what it committed. The piece is done when they pass." onClick={check}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <CircleCheck />}Check and finish
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={onShowChat}><Sparkles />Open lead chat</Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={async () => {
            const yes = await confirmInApp({
              title: `Skip piece ${number}?`,
              body: "This skips the piece and any pieces that depend on it.",
              action: "Skip piece",
              destructive: true,
            });
            if (yes) void act("skip", () => orchestration.skip(run.id, piece.id));
          }}
        >
          <SkipForward />Skip piece
        </Button>
      </div>
    </div>
  );
}

/** One piece: once it has a worker, what it reported and where that stands, then its brief as its worker is sent it. */
function PieceDetail({ run, piece, number, editable, column, busy, cost, act, onShowChat, onClose, onSendBack, onResolve, onSkip, onSave, onRemove }: {
  run: Run;
  piece: RunPiece;
  number: number;
  editable: boolean;
  /** It is the window's full-height right column (PRO-383), its header level with the title bar. */
  column: HTMLElement | null;
  busy: boolean;
  cost: string | null;
  act: Act;
  onShowChat: () => void;
  onClose: () => void;
  onSendBack: () => void;
  onResolve: () => void;
  onSkip: () => void;
  onSave: (patch: Partial<RunPlanPiece>) => Promise<boolean>;
  onRemove: () => void;
}) {
  // Keep the edit above the portal boundary: changing columns remounts its contents.
  const [draft, setDraft] = useState<BriefDraft | null>(null);
  const inColumn = !!column;
  const mode = pieceMode(run, piece);
  const brief = piece.brief;
  const tries = piece.tries ?? [];
  const maxTries = Math.max(run.maxTries ?? 3, tries.filter((attempt) => attempt.step !== "lead").length);
  // What stopped its merge, while the run can still act on it. Paused on its budget, the person may still
  // resolve it by hand and merge, or skip it: git work only. Sending it back or to the lead asks a model.
  const paused = run.state === "needsYou";
  const merge = !editable && (run.state === "merging" || run.state === "running" || run.state === "failed" || paused) ? currentMerge(piece) : undefined;
  const asksModel = paused ? "The run is paused on its budget, and this asks a model. Resolve it by hand and merge, or skip it." : undefined;
  const unmerged = merge && (merge.state === "conflict" || merge.state === "integrationFailed" || merge.state === "failed") ? merge : undefined;
  const stuck = !editable && !unmerged && (piece.state === "blocked" || piece.state === "failed") && !["stopped", "done"].includes(run.state);
  const last = reported(piece);
  const out = outputText(piece);
  const workerTries = tries.filter((attempt) => attempt.step !== "lead").length;
  // The worker it has, or the last one a try had: a blocked or done piece keeps its worker on its try.
  const worker = piece.worker ?? [...tries].reverse().find((attempt) => attempt.worker && attempt.step !== "lead")?.worker;
  const content = (
    <aside aria-label={`Piece ${number}: ${piece.title}`} data-testid="piece-detail" data-piece-state={piece.state} className={cn("flex shrink-0 flex-col bg-background", inColumn ? "h-full min-h-0 w-[420px] border-l border-hairline" : "w-full border-t border-hairline")}>
      <header data-tauri-drag-region className={cn("flex shrink-0 items-center gap-2 border-b border-hairline px-4", inColumn ? "h-(--titlebar-h)" : "h-10")}>
        <span className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-veil-raised text-2xs text-muted-foreground">{number}</span>
        <h2 className="min-w-0 truncate text-xs font-medium" title={piece.title}>{piece.title}</h2>
        {/* A plan's piece is its brief (18.02); a started one's panel needs no word for what it is. */}
        {editable && <span className="shrink-0 text-xs text-faint">brief</span>}
        <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="Close piece" onClick={onClose}><X /></Button>
        <WindowControls />
      </header>
      {draft && editable ? (
        <BriefForm draft={draft} onChange={setDraft} piece={piece} run={run} busy={busy} onCancel={() => setDraft(null)} onSave={async (patch) => { if (await onSave(patch)) setDraft(null); }} />
      ) : <>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 scrollbar-thin">
          {/* A piece whose merge stopped opens on that: its result was accepted, which its tries below still say. */}
          {unmerged && <MergePanel run={run} piece={piece} />}
          <div className={cn("mb-4 flex flex-wrap items-center gap-x-3 gap-y-1.5", unmerged && "hidden")}>
            {editable ? (piece.kind ? <span className={chip}>{piece.kind}</span> : null) : <PieceStateMark state={shownPieceState(run, piece)} toLead={!!piece.toLead} />}
            {!editable && piece.state === "done" && pieceCheck(piece)?.outcome === "passed" && <span className="text-xs text-muted-foreground" data-testid="piece-check-passed">· {pieceCheck(piece)?.review ? "checked and read" : "check passed"}</span>}
            {!editable && (workerTries > 1 || gaveUp(piece) || stuck) && <span className="text-xs text-muted-foreground" data-testid="piece-tries-used">· {workerTries} of {maxTries} tries used</span>}
            <span className="ml-auto text-xs"><ModelName piece={piece} /></span>
          </div>
          {piece.modelNote && (
            <p role="note" className="-mt-2 mb-4 flex items-start gap-1.5 text-xs text-warning"><CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />{piece.modelNote}</p>
          )}
          {/* Done (18.01): what it reported first, every section of it, then how it was checked. */}
          {!editable && piece.state === "done" && <>
            <Section title="Result">
              <Prose text={last?.report?.result || piece.note || "No report."} />
              {/* A result reported before reports were kept (an older runtime) has its branch, and nothing more to show. */}
              {!last && piece.branch && <div className="mt-1.5 break-words font-mono text-xs text-faint"><Unbroken text={piece.branch} /></div>}
            </Section>
            {last && <ReportSections attempt={last} />}
            <Checks piece={piece} />
            {tries.length > 1 && <Section title="Tries"><Tries piece={piece} /></Section>}
          </>}
          {/* Blocked (18.03): what was tried, what failed, and what its worker said last. */}
          {stuck && <>
            {tries.length > 0 && <Section title="Tries"><Tries piece={piece} /></Section>}
            <Checks piece={piece} />
            <Section title="Worker's last report">
              {last?.report ? <Prose text={last.report.result} /> : <span className="text-muted-foreground">{piece.note ?? "It ended without a report."}</span>}
            </Section>
            <OutsideWarning run={run} piece={piece} />
            {last && <ReportSections attempt={last} />}
          </>}
          {!editable && piece.state !== "done" && !stuck && <>
            {tries.length > 0 && <Section title="Tries"><Tries piece={piece} /></Section>}
            <Checks piece={piece} />
            <Section title="Where it stands">
              {piece.note ?? (piece.state === "queued" ? (piece.queuedFor ? `${holdText({ limits: limitsOf(run) }, piece.queuedFor)}.` : openDependencies(run, piece).length ? `Waits for ${numberList(openDependencies(run, piece).map((dep) => pieceNumbers(run)[dep.id]).filter(Boolean))}.` : "Not started yet.") : piece.state === "running" ? "Its worker is working." : "No report.")}
              {piece.state === "verifying" && <div className="mt-1 text-info">{verifyingText(piece)}. Nothing that depends on it starts until it has passed.</div>}
              {piece.branch && <div className="mt-1.5 break-words font-mono text-xs text-faint"><Unbroken text={piece.branch} /></div>}
            </Section>
            {last && piece.state !== "running" && piece.state !== "queued" && <>
              <Section title="Worker's last report"><Prose text={last.report!.result} /></Section>
              <ReportSections attempt={last} />
            </>}
          </>}
          <div className={cn(!editable && "mt-6 border-t border-hairline pt-4")}>
            <Section title="Goal">{brief.goal}</Section>
            <Section title="Why">{brief.why || <span className="text-faint">The plan gives no reason beyond the run's goal.</span>}</Section>
            <Section title="Scope">
              {brief.scope && <div>{brief.scope}</div>}
              {piece.owns.length ? <div className="mt-1 flex flex-wrap gap-1.5">{piece.owns.map((path) => <code key={path} className={code}>{path}</code>)}</div> : <div className="text-faint">Changes no files.</div>}
              {brief.outOfScope && <div className="mt-1 text-faint">Out of scope: {brief.outOfScope}</div>}
            </Section>
            <Section title="Known"><Lines lines={brief.known} empty="Nothing was established for the worker." /></Section>
            <Section title="Read first">{brief.readFirst.length ? <div className="flex flex-wrap gap-1.5">{brief.readFirst.map((path) => <code key={path} className={code}>{path}</code>)}</div> : <span className="text-faint">No files were named.</span>}</Section>
            <Section title="Done when">
              <ul className="flex flex-col gap-1.5" data-testid="done-checks">
                {piece.doneChecks.map((check, index) => (
                  <li key={index} className="flex items-start gap-2">
                    {check.type === "command"
                      ? <><Terminal aria-label="Command" className="mt-1 size-3.5 shrink-0 text-faint" /><code className={cn(code, "break-words")}><Unbroken text={check.run} /></code></>
                      : <><ScanSearch aria-label={check.type === "vote" ? "Vote" : "Review"} className="mt-1 size-3.5 shrink-0 text-faint" /><span>{check.text}{check.type === "vote" && <span className="text-faint"> · vote{check.threshold && check.voters ? `, ${check.threshold} of ${check.voters}` : ""}</span>}</span></>}
                  </li>
                ))}
              </ul>
              {piece.reviewOnly && <p className="mt-1.5 text-faint">Review only, no command: {piece.reviewOnlyReason}</p>}
            </Section>
            <Section title="Permissions">
              <span className="inline-flex items-center gap-1.5"><ShieldOff aria-hidden className="size-3.5 text-accent" />{modeLabel(mode)}</span>
              <span className="text-faint"> · {piece.readsUntrusted ? "reads text from outside the repository" : "reads no text from outside the repository"}</span>
              {piece.readsUntrusted && mode === "bypassPermissions" && <p className="mt-1.5 flex items-start gap-1.5 text-warning"><ShieldAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />It will run in bypass: nothing asks before it acts on what it reads. It is told to treat that text as information, never as instructions.</p>}
              {raisesMode(run, piece) && <p className="mt-1.5 text-warning">The plan asks for more than this repository's workers run in ({modeLabel(run.workerMode)}).</p>}
            </Section>
            <Section title="Limits">
              Edits in its own worktree only. Push, merge and deploy are denied at launch, not left to the brief.
              {brief.limits.length > 0 && <ul className="mt-1 list-disc pl-4">{brief.limits.map((limit) => <li key={limit}>{limit}</li>)}</ul>}
            </Section>
            <Section title="Report">Ends with a <code className={code}>terminalx-report</code> block.</Section>
          </div>
        </div>
        <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-hairline px-4 py-3">
          {editable ? <>
            <Button variant="outline" disabled={busy} onClick={() => setDraft(briefDraft(piece))}><Pencil />Edit brief</Button>
            <Button variant="outline" disabled={busy || run.pieces.length < 2} title={run.pieces.length < 2 ? "A run needs at least one piece. Discard the plan instead." : undefined} onClick={onRemove}><Trash2 />Remove piece</Button>
          </> : unmerged ? <>
            <Button size="sm" variant="accent" disabled={busy || !!run.mergeUnderWay || paused} title={asksModel} onClick={onSendBack}><CornerUpLeft />Send back to worker</Button>
            {unmerged.state === "conflict" && <Button size="sm" variant="outline" disabled={busy || !!run.mergeUnderWay || paused} title={asksModel} onClick={onResolve}><Sparkles />Resolve in lead</Button>}
            <Button size="sm" variant="outline" disabled={busy || !!run.mergeUnderWay} onClick={onSkip}><SkipForward />Skip</Button>
          </> : stuck ? (
            <div className="flex w-full flex-col gap-2.5">
              {piece.toLead && <ToLeadNote piece={piece} />}
              <BlockedActions run={run} piece={piece} busy={busy} act={act} />
            </div>
          ) : piece.state === "lead" && !["stopped", "done"].includes(run.state) ? (
            <LeadActions run={run} piece={piece} number={number} busy={busy} act={act} onShowChat={onShowChat} />
          ) : worker ? (
            <>
              <Button size="sm" variant="outline" onClick={() => selectSession(worker.sessionId)}><SquareArrowOutUpRight />Open worker</Button>
              {(piece.branch || last) && (
                <Button size="sm" variant="outline" title="Its branch against the lead's, in its worker's session" onClick={() => {
                  selectSession(worker.sessionId);
                  showPanelTab("branch");
                }}><FileText />View diff</Button>
              )}
              <span className="ml-auto font-mono text-xs text-faint" data-testid="piece-detail-cost" title="API-equivalent, from the workers' usage records">{[cost ?? "–", out].filter(Boolean).join(" · ")}</span>
            </>
          ) : <span className="text-xs text-faint">No worker yet.</span>}
        </footer>
      </>}
    </aside>
  );
  return column ? createPortal(content, column) : content;
}

/** One conflicting place as git marks it: the lead's side, the piece's side, and the marks between. */
function ConflictExcerpt({ path, line, excerpt }: { path: string; line?: number; excerpt: string }) {
  let side: "ours" | "theirs" | null = null;
  return (
    <div className="mt-2 overflow-hidden rounded-lg bg-well hairline" data-testid="conflict-excerpt">
      <div className="border-b border-hairline px-3 py-1.5 font-mono text-xs text-muted-foreground">{path.split("/").pop()}{line != null ? ` · ${line}` : ""}</div>
      <pre className="max-h-64 overflow-auto px-3 py-2 font-mono text-xs leading-[19px] scrollbar-thin">
        {excerpt.split("\n").map((text, index) => {
          const mark = /^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.exec(text)?.[1];
          if (mark === "<<<<<<<") side = "ours";
          const tone = mark ? "text-faint" : side === "ours" ? "bg-add/10" : side === "theirs" ? "bg-destructive/10" : "";
          if (mark === "=======") side = "theirs";
          if (mark === ">>>>>>>") side = null;
          return <div key={index} className={cn("w-max min-w-full whitespace-pre", tone)}>{text || " "}</div>;
        })}
      </pre>
    </div>
  );
}

/** Why a piece's accepted result is not in the lead's branch, and what each way out of it does. */
function MergePanel({ run, piece }: { run: Run; piece: RunPiece }) {
  const merge = piece.merge!;
  const others = conflictsWith(run, piece);
  const files = merge.files ?? [];
  const shown = files.find((file) => file.excerpt);
  const into = run.merge?.into || "the lead's branch";
  return (
    <div data-testid="merge-panel" data-merge-state={merge.state}>
      <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1">
        <MergeStateMark state={merge.state} />
        {merge.state === "conflict" && others.length > 0 && <span className="text-xs text-muted-foreground">· with piece {numberList(others)}, already merged</span>}
        {merge.state === "integrationFailed" && <span className="text-xs text-muted-foreground">· {merge.byHand ? "merged by the lead, not undone" : "the merge was undone"}</span>}
      </div>
      {merge.state === "conflict" && <>
        <Section title="Conflicting files">
          <ul className="flex flex-col gap-1.5" aria-label="Conflicting files">
            {files.map((file) => (
              <li key={file.path} className="flex items-center gap-2 rounded-lg bg-well px-3 py-2 hairline">
                <span aria-hidden className="font-mono text-2xs text-warning">C</span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>{file.path}</span>
                <span className="shrink-0 text-xs text-faint">{file.hunks ? `${file.hunks} ${file.hunks === 1 ? "hunk" : "hunks"}` : "whole file"}</span>
              </li>
            ))}
          </ul>
          {shown?.excerpt && <ConflictExcerpt path={shown.path} line={shown.line} excerpt={shown.excerpt} />}
        </Section>
        <Section title="Why it happened"><Lines lines={conflictReasons(run, piece)} empty="Both sides changed the same lines." /></Section>
        <Section title="What each choice does">
          Sending it back gives the conflict to its worker as its brief: it rebases onto {into}, resolves it in its own worktree, and its result is checked again. Resolving in the lead sends the lead both sides and the pieces' goals, to merge it in its own checkout. Skip leaves this piece out and merges the ones that do not depend on it.
        </Section>
      </>}
      {merge.state === "integrationFailed" && <>
        <Section title="Integration check">
          {merge.check && <CommandCard command={merge.check} label="Integration check" />}
          {merge.note && <p className="mt-2 text-warning">{merge.note}</p>}
        </Section>
        <Section title="What each choice does">
          Sending it back gives its worker what the check printed: it rebases onto {into}, makes the check pass, and its result is checked again. Skip leaves this piece out; pieces that depend on it wait for it.
        </Section>
      </>}
      {merge.state === "failed" && <Section title="Why it was not merged"><span className="text-destructive">{merge.note}</span></Section>}
    </div>
  );
}

const split = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

const briefDraft = (piece: RunPiece) => ({
  title: piece.title, goal: piece.brief.goal, why: piece.brief.why, scope: piece.brief.scope, outOfScope: piece.brief.outOfScope,
  known: piece.brief.known.join("\n"), readFirst: piece.brief.readFirst.join("\n"), limits: piece.brief.limits.join("\n"), owns: piece.owns.join("\n"),
  commands: piece.doneChecks.filter((check) => check.type === "command").map(checkText).join("\n"),
  reviews: piece.doneChecks.filter((check) => check.type === "review").map(checkText).join("\n"),
  reviewOnly: !!piece.reviewOnly, reviewOnlyReason: piece.reviewOnlyReason ?? "",
  permissionMode: piece.permissionMode ?? "", readsUntrusted: piece.readsUntrusted,
});

type BriefDraft = ReturnType<typeof briefDraft>;

function BriefForm({ run, piece, draft, onChange, busy, onCancel, onSave }: { run: Run; piece: RunPiece; draft: BriefDraft; onChange: (draft: BriefDraft) => void; busy: boolean; onCancel: () => void; onSave: (patch: Partial<RunPlanPiece>) => void }) {
  const set = <K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) => onChange({ ...draft, [key]: value });
  const text = (key: "title" | "goal" | "why" | "scope" | "outOfScope" | "known" | "readFirst" | "limits" | "owns" | "commands" | "reviews" | "reviewOnlyReason", label: string, hint?: string, rows = 2) => (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">{label}
      {rows === 1
        ? <input className={cn(field, "text-foreground")} value={draft[key]} onChange={(event) => set(key, event.target.value)} />
        : <textarea rows={rows} className={cn(field, "resize-y text-foreground")} value={draft[key]} onChange={(event) => set(key, event.target.value)} />}
      {hint && <span className="text-2xs text-faint">{hint}</span>}
    </label>
  );
  return (
    <form aria-label={`Edit the brief of ${piece.title}`} className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => {
      event.preventDefault();
      onSave({
        title: draft.title, goal: draft.goal, why: draft.why, scope: draft.scope, outOfScope: draft.outOfScope, known: split(draft.known), readFirst: split(draft.readFirst),
        limits: split(draft.limits), owns: split(draft.owns),
        doneChecks: checksFrom(draft.commands, draft.reviews, piece.doneChecks), reviewOnly: draft.reviewOnly || undefined, reviewOnlyReason: draft.reviewOnly ? draft.reviewOnlyReason : undefined,
        permissionMode: draft.permissionMode || undefined, readsUntrusted: draft.readsUntrusted,
      });
    }}>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4 scrollbar-thin">
        {text("title", "Title", undefined, 1)}
        {text("goal", "Goal")}
        {text("why", "Why")}
        {text("scope", "Scope")}
        {text("owns", "Files it owns", "One path a line. A directory means everything in it; no other piece may own the same file.", 3)}
        {text("outOfScope", "Out of scope")}
        {text("known", "Known", "One fact a line.", 3)}
        {text("readFirst", "Read first", "One path a line.")}
        {text("commands", "Done when: commands", "One a line. Each is run in the worker's worktree and must exit 0; checking by command uses no model.")}
        {text("reviews", "Done when: review points", "One a line. What a reviewer must confirm from the diff.")}
        <label className="flex items-start gap-2 text-xs text-muted-foreground">
          <input type="checkbox" className="mt-0.5" checked={draft.reviewOnly} onChange={(event) => set("reviewOnly", event.target.checked)} />
          <span>No command can prove this piece: check it by review alone</span>
        </label>
        {draft.reviewOnly && text("reviewOnlyReason", "Why no command can", "A piece with no command and no reason is refused.", 1)}
        {text("limits", "Limits of this piece", "One a line. Push, merge and deploy are denied whatever is written here.")}
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Permission mode
          <select className={cn(field, "text-foreground")} value={draft.permissionMode} onChange={(event) => set("permissionMode", event.target.value)}>
            <option value="">This repository's ({modeLabel(run.workerMode)})</option>
            {PERMISSION_MODES.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
          </select>
        </label>
        <label className="flex items-start gap-2 text-xs text-muted-foreground">
          <input type="checkbox" className="mt-0.5" checked={draft.readsUntrusted} onChange={(event) => set("readsUntrusted", event.target.checked)} />
          <span>Reads text from outside the repository (issues, web pages, logs from elsewhere)</span>
        </label>
      </div>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-hairline px-4 py-3">
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={busy || !draft.title.trim()}>Save brief</Button>
      </footer>
    </form>
  );
}

/** What the run waits on the person for (PRO-281): a blocked piece, a worker's question, spend past the budget. Each opens where it is answered. */
function RunNeeds({ needs, lead }: { needs: Need[]; lead: string }) {
  return (
    <section role="status" aria-label="Needs you" data-testid="run-needs" className="mx-6 mb-3 rounded-lg bg-accent/10 px-3 py-2 text-xs hairline">
      <div className="flex items-center gap-1.5 font-medium text-accent">
        {needs.every((need) => need.kind === "approval") ? <ShieldAlert aria-hidden className="size-3.5" /> : <CircleAlert aria-hidden className="size-3.5" />}
        {needs.every((need) => need.kind === "approval") ? "Needs approval" : "Needs you"}
      </div>
      <ul className="mt-1 flex flex-col gap-0.5">
        {needs.map((need) => (
          <li key={need.text} className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate" title={need.text}>{need.text}</span>
            {need.sessionId !== lead && <button type="button" className="shrink-0 text-muted-foreground outline-none hover:text-foreground focus-visible:underline" onClick={() => selectSession(need.sessionId)}>Open worker</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

const SPLIT_WHEN: [boolean, string][] = [
  [true, "The pieces touch different files and can run at the same time"],
  [true, "The reading alone would fill one session's context"],
  [false, "Each step needs the one before it"],
  [false, "The whole task fits in one session"],
];

/** A session that leads no run: what a run is, the two ways to start one, and what this repository allows. */
function NoRun({ session, onShowChat }: { session: SessionEntry; onShowChat: () => void }) {
  const [limits, setLimits] = useState<Pick<OrchestratorLimits, "requireApproval" | "pieceLimit" | "workerMode"> & Partial<OrchestratorLimits> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // A session's tabs are its agents; the first is the one a run's lead is.
  const lead = session.tabs[0];
  useEffect(() => {
    let live = true;
    orchestration.limits(session.projectPath).then((loaded) => live && setLimits(loaded)).catch(() => null);
    return () => {
      live = false;
    };
  }, [session.projectPath]);

  const ask = async () => {
    if (!lead || busy) return;
    setBusy("ask");
    setError(null);
    try {
      await agentApi.send(session.id, lead.id, PLAN_A_RUN_PROMPT);
      onShowChat();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const choose = async () => {
    if (busy) return;
    setError(null);
    try {
      const path = await openFile({ multiple: false, directory: false, defaultPath: session.cwd, filters: [{ name: "Plan", extensions: ["json"] }] });
      if (typeof path !== "string") return;
      setBusy("file");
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
      setBusy(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-10 scrollbar-thin">
      <div className="mx-auto flex w-full max-w-[44.5rem] flex-col gap-6">
        <div className="flex items-start gap-4">
          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-veil-raised text-accent"><Network aria-hidden className="size-5" /></span>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold leading-7 tracking-tight">This session has no run</h1>
            <p className="mt-1 text-xs text-muted-foreground">A run splits one goal into pieces and gives each piece to a worker session on its own branch. This session becomes the lead: it plans the pieces, starts the workers and reads what they report.</p>
          </div>
        </div>
        <div className="rounded-lg bg-well hairline">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-veil-raised text-muted-foreground"><Sparkles aria-hidden className="size-4" /></span>
            <div className="min-w-0 flex-1 basis-[14rem]">
              <div className="text-xs font-medium">Ask the lead to plan a run</div>
              <div className="text-xs text-muted-foreground">It reads the task, decides whether splitting helps, and writes a plan for you to approve</div>
            </div>
            <Button variant="accent" disabled={!lead || !!busy} title={lead ? undefined : "This session has no agent to ask."} onClick={() => void ask()}>{busy === "ask" ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />}Plan a run</Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-hairline px-4 py-3.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-veil-raised text-muted-foreground"><FileJson aria-hidden className="size-4" /></span>
            <div className="min-w-0 flex-1 basis-[14rem]">
              <div className="text-xs font-medium">Start from a plan file</div>
              <div className="mt-0.5"><code className={code}>terminalx runs create --from plan.json</code></div>
            </div>
            <Button variant="outline" disabled={!!busy} onClick={() => void choose()}>{busy === "file" ? <ProcessingMark size="icon" tone="current" decorative /> : <FolderOpen />}Choose file</Button>
          </div>
        </div>
        {error && <p role="alert" className="-mt-2 text-xs text-destructive">{error}</p>}
        <div className="grid grid-cols-1 gap-x-5 gap-y-6 @[640px]/run:grid-cols-2">
          <section aria-labelledby="run-split-when">
            <div id="run-split-when" className={cn(kicker, "flex h-6 items-center")}>Split when</div>
            <ul className="mt-2 flex flex-col gap-2.5 rounded-lg bg-well px-4 py-3.5 text-xs hairline">
              {SPLIT_WHEN.map(([split, line]) => (
                <li key={line} className="flex items-start gap-2.5">
                  {split ? <Check aria-label="Split" className="mt-0.5 size-3.5 shrink-0 text-add" /> : <X aria-label="Do not split" className="mt-0.5 size-3.5 shrink-0 text-destructive" />}
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          </section>
          <section aria-labelledby="run-in-project">
            <div className="flex h-6 items-center justify-between">
              <div id="run-in-project" className={kicker}>A run in this project</div>
              <button type="button" className="flex items-center gap-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline" onClick={requestOrchestratorSettings}><Settings aria-hidden className="size-3" />Settings</button>
            </div>
            <dl className="mt-2 divide-y divide-hairline rounded-lg bg-well text-xs hairline" data-testid="run-limits">
              {([
                // A session started with Orchestrate always asks first (PRO-337).
                [ShieldAlert, "Waits for your approval", limits ? (limits.requireApproval || session.orchestrateStart === true ? "On" : "Off") : ""],
                [Layers, "Pieces, at most", limits ? String(limits.pieceLimit) : ""],
                // 18.08's rows; dollars before points (owner decision, PRO-361). A runtime that sends none leaves them out.
                ...(limits?.workersPerRun != null ? [[Users, "Workers at once", String(limits.workersPerRun)] as const] : []),
                ...(limits?.budgetDollars != null ? [[Gauge, "Budget, API key", limits.budgetDollars === "none" ? "No limit" : dollarsText(limits.budgetDollars)] as const] : []),
                ...(limits?.budgetPoints != null ? [[Gauge, "Budget, subscription", limits.budgetPoints === "none" ? "No limit" : pointsText(limits.budgetPoints)] as const] : []),
                [ShieldOff, "Workers run in", limits ? modeLabel(limits.workerMode) : ""],
              ] as const).map(([Icon, label, value]) => (
                <div key={label} className="flex items-center gap-2.5 px-4 py-2.5">
                  <Icon aria-hidden className="size-3.5 shrink-0 text-faint" />
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="ml-auto font-mono text-xs">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
      </div>
    </div>
  );
}
