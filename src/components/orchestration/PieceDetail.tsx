import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { FoldBody } from "@/components/ui/Fold";
import { Facts, Section } from "@/components/ui/page";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { WindowControls } from "@/components/layout/WindowControls";
import { PieceStateWord } from "@/components/orchestration/PieceStateMark";
import { CommandCard, EvidenceLine, fieldClass, MergeStateWord, ModelName, Part, Prose, Unbroken, type Act } from "@/components/orchestration/runParts";
import { CircleCheck, CircleDashed, CircleX, ScanSearch, Terminal, X } from "@/icons";
import { orchestration } from "@/lib/api";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import { modeLabel, modelLabel, PERMISSION_MODES } from "@/lib/models";
import {
  afterText, checksFrom, checkText, conflictReasons, conflictsWith, costText, currentMerge, fellShort, GATE_FAILED_LABEL, GATE_LABEL, GATE_ORDER, gateFailureLine, holdText, numberList,
  pieceMode, pieceNumbers, raisesMode, refusalOf, reviewTokens, shortCommit, shownPieceState, skippedWith, stuckText, tokensText, TRY_OUTCOME_LABEL, TRY_STEP_LABEL, verifyingText,
} from "@/lib/orchestration";
import { showPanelTab } from "@/lib/panelTab";
import { selectSession, setActiveTab } from "@/lib/sessions";
import type { PieceTry, Run, RunLimits, RunPiece, RunPlanPiece, RunReview, RunVerification, RunVerifier } from "@/types/orchestration";

const FALLBACK_LIMITS: RunLimits = { workers: 4, dollars: 15, points: 25, ceiling: 85 };

/** What a try came to: a label, the line after it, and for a failed check what the check printed. */
function tryResult(attempt: PieceTry): { label: string; text: string; output: string[]; tone: string } {
  if (!attempt.outcome) return { label: attempt.worker ? "Working on it" : "Waiting for a free place", text: "", output: [], tone: attempt.worker ? "text-info" : "text-muted-foreground" };
  const detail = attempt.detail ?? "";
  const tone = fellShort(attempt) ? "text-destructive" : attempt.outcome === "done" ? "text-foreground" : "text-warning";
  const label = TRY_OUTCOME_LABEL[attempt.outcome];
  const failed = attempt.verification?.gates.find((gate) => !gate.passed);
  // A check TerminalX ran: which one, in a line. What it printed is shown with the checks.
  if (attempt.outcome === "checkFailed" && failed) return { label, text: gateFailureLine(failed), output: [], tone };
  if (attempt.outcome === "checkFailed") {
    const [first = "", ...rest] = detail.split("\n");
    // The end of what the check printed: that is where a test run says what failed.
    return { label, text: first.replace(/^The done-check did not hold:\s*/, ""), output: rest.filter((line) => line.trim()).slice(-8), tone };
  }
  return { label, text: detail.replace(/^The worker reported (failed|partial):\s*/, "").replace(/^Reported (partial|blocked):\s*/, ""), output: [], tone };
}

/** Every try of a piece, oldest first: what it ran on, what it cost, why it was made, and how it ended. */
function Tries({ piece }: { piece: RunPiece }) {
  const tries = piece.tries ?? [];
  return (
    <ol aria-label="Tries" className="flex flex-col gap-4" data-testid="piece-tries">
      {tries.map((attempt, index) => {
        const result = tryResult(attempt);
        return (
          <li key={index} className="flex gap-3 text-body" data-try={index + 1} data-try-outcome={attempt.outcome ?? (attempt.worker ? "running" : "waiting")}>
            <span className="w-3 shrink-0 text-support leading-5 text-faint tabular-nums">{index + 1}</span>
            <div className="min-w-0 flex-1">
              <div className={cn("line-clamp-3 break-words", result.tone)} title={result.text || undefined}>
                {result.label}{result.text ? <>: <Prose text={result.text} /></> : ""}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-support text-muted-foreground">
                <span>{TRY_STEP_LABEL[attempt.step]}</span>
                <span className="text-foreground"><ModelName piece={{ agent: piece.agent, model: attempt.model, effort: attempt.effort, tier: attempt.tier }} /></span>
                {costText(attempt.costUsd, attempt.costUnpricedModels) && <span className="tabular-nums" title={attempt.costUnpricedModels?.length ? `Without ${attempt.costUnpricedModels.join(", ")}: no price is known for it` : "At API prices"}>{costText(attempt.costUsd, attempt.costUnpricedModels)}</span>}
                {attempt.worker && <Button variant="link" size="xs" className="h-auto px-0" onClick={() => selectSession(attempt.worker!.sessionId)}>Open session</Button>}
              </div>
              {result.output.length > 0 && <pre className="tx-notice mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg px-3 py-2 font-mono text-code text-muted-foreground scrollbar-thin">{result.output.join("\n")}</pre>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** One reviewer, or the reviewers of a vote: why a model was asked, what each said, and what it used. */
function ReviewCard({ agent, review, check }: { agent: string; review: RunReview; check: RunVerification }) {
  const tokens = tokensText(reviewTokens(review));
  const said = (verifier: RunVerifier) => (verifier.verdict === "pass" ? "Passed it" : verifier.verdict === "fail" ? "Did not pass it" : verifier.problem ? "Gave no answer" : verifier.waiting ? "Asks you something" : "Reading");
  return (
    <div data-testid="piece-review" data-review={check.outcome ?? "open"} className="flex min-w-0 items-start gap-2">
      <ScanSearch aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />
      <div className="min-w-0 flex-1">
        <div className="text-support text-muted-foreground">
          {review.voters > 1 && <p>{review.threshold} of {review.voters} reviewers must pass it.</p>}
          {review.reasons.map((reason) => <p key={reason}>{reason}</p>)}
        </div>
        <ul className="mt-1.5 flex flex-col gap-2">
          {review.verifiers.map((verifier, index) => (
            <li key={index} className="text-body" data-verdict={verifier.verdict ?? (verifier.problem ? "none" : verifier.waiting ? "waiting" : "open")}>
              <div className="flex flex-wrap items-center gap-x-2">
                <span className={cn(verifier.verdict === "fail" ? "text-destructive" : verifier.problem || verifier.waiting ? "text-warning" : "text-foreground")}>{said(verifier)}</span>
                <span className="text-body"><ModelName piece={{ agent, model: verifier.model, effort: verifier.effort }} /></span>
                {tokens && index === 0 && <span className="text-support text-muted-foreground" title="What the reviewers used, apart from the agent">{tokens}</span>}
                {verifier.session && <Button variant="link" size="xs" className="h-auto px-0" onClick={() => {
                  selectSession(verifier.session!.sessionId);
                  if (verifier.session!.tabId) void setActiveTab(verifier.session!.sessionId, verifier.session!.tabId).catch(console.error);
                }}>Open conversation</Button>}
              </div>
              {(verifier.evidence?.length ?? 0) > 0 && <ul className="mt-1 list-disc break-words ps-4 text-support text-muted-foreground">{verifier.evidence!.map((line) => <li key={line}>{line}</li>)}</ul>}
              {verifier.waiting && <p className="mt-1 text-body text-warning">{verifier.waiting}</p>}
              {verifier.problem && <p className="mt-1 text-support text-muted-foreground">{verifier.problem}</p>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** The check of the current try, or the last one a try had: a piece waiting for its next agent shows why it went back. */
function lastCheck(piece: RunPiece): { check: RunVerification; at: number; current: boolean } | null {
  const tries = piece.tries ?? [];
  for (let at = tries.length - 1; at >= 0; at -= 1) {
    const check = tries[at].verification;
    if (check) return { check, at, current: at === tries.length - 1 };
  }
  return null;
}

/** How the checks came out, in a few words: what the fold says while it is closed. */
function checksNote(check: RunVerification): string {
  const failed = check.gates.find((gate) => !gate.passed);
  if (failed) return GATE_FAILED_LABEL[failed.gate];
  if (check.outcome === "inconclusive") return "No answer from a reviewer";
  if (!check.outcome) return "Under way";
  return check.review ? "All passed, read by a reviewer" : "All passed";
}

/** How a result was checked: each check in the order it ran, the commands as TerminalX ran them, and the reviewer when one was asked. */
function Checks({ piece }: { piece: RunPiece }) {
  const found = lastCheck(piece);
  if (!found) return null;
  const { check } = found;
  const failed = check.gates.find((gate) => !gate.passed);
  // A command that failed in a check that passed is a failure that was there before, passed over (#1004).
  const commands = check.gates.flatMap((gate) => (gate.commands ?? []).map((command) => ({ command, passedOver: gate.passed && !command.passed })));
  // The one under way: the first that has not run, while nothing has failed and the check is open.
  const next = !failed && !check.outcome ? GATE_ORDER.find((gate) => !check.gates.some((ran) => ran.gate === gate) && (gate !== "review" || !!check.review)) : undefined;
  return (
    <div data-testid="piece-checks" data-check-outcome={check.outcome ?? "open"} className="flex flex-col gap-4">
      <ol aria-label="Checks" className="flex flex-col gap-1.5 text-body">
        {GATE_ORDER.map((gate) => {
          const ran = check.gates.find((result) => result.gate === gate);
          const state = ran ? (ran.passed ? "passed" : "failed") : gate === next || (gate === "review" && check.review && !check.outcome) ? "running" : failed ? "skipped" : check.outcome ? "notNeeded" : "waiting";
          const Icon = state === "passed" ? CircleCheck : state === "failed" ? CircleX : CircleDashed;
          const unasked = gate === "commands" && !ran && !!check.facts?.commandsNotRun;
          const words = unasked ? "Not run" : { passed: null, failed: null, running: "Running", skipped: "Not run, a check before it failed", waiting: null, notNeeded: gate === "commands" ? "It has no command" : "Not needed" }[state];
          return (
            <li key={gate} data-gate={gate} data-gate-state={state} title={unasked ? "Nobody approved this plan, and this piece's agent is asked before it runs a command. A reviewer read the result instead." : ran?.detail}
              className="flex items-center gap-2">
              {state === "running"
                ? <StatusPinwheel state="working" decorative className="size-3.5 shrink-0" />
                : <Icon aria-hidden className={cn("size-3.5 shrink-0", state === "passed" ? "text-success" : state === "failed" ? "text-destructive" : "text-faint")} />}
              <span className={state === "passed" || state === "failed" ? "text-foreground" : "text-muted-foreground"}>{state === "failed" ? GATE_FAILED_LABEL[gate] : GATE_LABEL[gate]}</span>
              {words ? <span className="text-support text-muted-foreground">{words}</span> : <span className="sr-only">: {state}</span>}
            </li>
          );
        })}
      </ol>
      {failed && !failed.commands?.length && failed.gate !== "review" && (
        <p className="whitespace-pre-wrap break-words text-body text-destructive" data-testid="gate-failure">{failed.detail}</p>
      )}
      {commands.map(({ command, passedOver }, index) => <CommandCard key={index} command={command} passedOver={passedOver} />)}
      {check.review && <ReviewCard agent={piece.agent} review={check.review} check={check} />}
      {check.outcome === "inconclusive" && <p className="text-body text-warning">{check.failure}</p>}
    </div>
  );
}

/** The last try that reported, and its report. */
function reported(piece: RunPiece): PieceTry | undefined {
  return [...(piece.tries ?? [])].reverse().find((attempt) => attempt.report);
}

/** What the agent left open: only what it named, since an empty heading tells nobody anything. */
function OpenEnds({ attempt }: { attempt: PieceTry }) {
  const report = attempt.report;
  const parts = ([["Not done", report?.notDone], ["Not sure about", report?.uncertain], ["Could not read", report?.couldNotRead]] as const).filter(([, lines]) => lines?.length);
  if (!parts.length) return <p className="text-body text-muted-foreground" data-testid="piece-open-ends">It says it finished everything and is unsure of nothing.</p>;
  return (
    <div data-testid="piece-open-ends" className="flex flex-col gap-4">
      {parts.map(([title, lines]) => <Part key={title} title={title}><ul className="flex flex-col gap-1">{lines!.map((line, index) => <li key={index} className="break-words"><Prose text={line} /></li>)}</ul></Part>)}
    </div>
  );
}

/** The files a try changed, as git counted them when the result was checked, else as the agent said. */
function ChangedFiles({ attempt }: { attempt: PieceTry }) {
  const facts = attempt.verification?.facts;
  const changes = facts?.changes?.length ? facts.changes : (facts?.files.length ? facts.files : attempt.report?.changed?.files ?? []).map((path) => ({ path, added: undefined, removed: undefined }));
  if (!changes.length) return <p className="text-body text-muted-foreground">It changed no files.</p>;
  return (
    <Part title={`Changed ${changes.length} ${changes.length === 1 ? "file" : "files"}`}>
      <ul className="flex flex-col gap-1 font-mono text-code" data-testid="piece-changed">
        {changes.map((change) => (
          <li key={change.path} className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 break-words"><Unbroken text={change.path} /></span>
            {change.added != null && <span className="shrink-0 text-add">+{change.added}</span>}
            {!!change.removed && <span className="shrink-0 text-destructive">−{change.removed}</span>}
          </li>
        ))}
      </ul>
    </Part>
  );
}

/** The piece as its agent is told it. Before the run it is what a person approves; after that it waits in a fold. */
function Brief({ run, piece }: { run: Run; piece: RunPiece }) {
  const { brief } = piece;
  const mode = pieceMode(run, piece);
  const lines = (items: string[]) => (items.length === 1 ? items[0] : <ul className="list-disc ps-4">{items.map((line) => <li key={line}>{line}</li>)}</ul>);
  const more = [
    brief.why && <Part key="why" title="Why">{brief.why}</Part>,
    brief.outOfScope && <Part key="out" title="Leave alone">{brief.outOfScope}</Part>,
    brief.known.length > 0 && <Part key="known" title="Already known">{lines(brief.known)}</Part>,
    brief.readFirst.length > 0 && <Part key="read" title="Reads first"><Paths paths={brief.readFirst} /></Part>,
    brief.limits.length > 0 && <Part key="limits" title="Told not to">{lines(brief.limits)}</Part>,
  ].filter(Boolean);
  return (
    <div className="flex flex-col gap-5" data-testid="piece-brief">
      <Part title="Goal">{brief.goal}{brief.scope && <p className="mt-1 text-muted-foreground">{brief.scope}</p>}</Part>
      <Part title="May change">{piece.owns.length ? <Paths paths={piece.owns} /> : "No files. It only reads."}</Part>
      <Part title="Done when">
        <ul className="flex flex-col gap-1.5" data-testid="done-checks">
          {piece.doneChecks.map((check, index) => (
            <li key={index} className="flex items-start gap-2">
              {check.type === "command"
                ? <><Terminal aria-label="Command" className="mt-1 size-3.5 shrink-0 text-faint" /><code className="min-w-0 break-words font-mono text-code leading-5"><Unbroken text={check.run} /></code></>
                : <><ScanSearch aria-label={check.type === "vote" ? "Vote" : "Review"} className="mt-1 size-3.5 shrink-0 text-faint" /><span className="min-w-0"><Prose text={check.text} />{check.type === "vote" && check.threshold && check.voters ? <span className="text-muted-foreground">, say {check.threshold} of {check.voters} reviewers</span> : null}</span></>}
            </li>
          ))}
        </ul>
        {piece.reviewOnly && <p className="mt-1.5 text-support text-muted-foreground">No command can prove it, so a reviewer reads it. {piece.reviewOnlyReason}</p>}
      </Part>
      <Part title="Permissions">
        {modeLabel(mode)}
        {piece.readsUntrusted && <p className="mt-1 text-warning">{mode === "bypassPermissions" ? "It reads text from outside the repository and is asked nothing before it acts. It is told to treat that text as information, never as instructions." : "It reads text from outside the repository."}</p>}
        {raisesMode(run, piece) && <p className="mt-1 text-warning">That is more than agents in this repository get by default ({modeLabel(run.workerMode)}).</p>}
      </Part>
      {more.length > 0 && <div className="flex flex-col gap-5">{more}</div>}
    </div>
  );
}

function Paths({ paths }: { paths: string[] }) {
  return <ul className="flex flex-col gap-1 font-mono text-code">{paths.map((path) => <li key={path} className="min-w-0 break-words"><Unbroken text={path} /></li>)}</ul>;
}

/** What its agents used: the output tokens of every try, as `41k tokens written`. */
function outputText(piece: RunPiece): string | null {
  const tries = (piece.tries ?? []).filter((attempt) => attempt.step !== "lead" && attempt.outputTokens != null);
  if (!tries.length) return null;
  const tokens = tries.reduce((sum, attempt) => sum + (attempt.outputTokens ?? 0), 0);
  return `${tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : tokens} tokens written`;
}

const split = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** A stuck piece's four ways on (18.03): the main agent finishes it, it may change more files and is tried again, its agent gets a note, or it is left out. */
function StuckActions({ run, piece, busy, act }: { run: Run; piece: RunPiece; busy: boolean; act: Act }) {
  const [open, setOpen] = useState<"widen" | "note" | "skip" | null>(null);
  const [text, setText] = useState("");
  const [files, setFiles] = useState(() => (piece.outside ?? []).map((file) => file.path).join("\n"));
  const numbers = pieceNumbers(run);
  const along = skippedWith(run, piece.id);
  const worker = piece.worker ?? [...(piece.tries ?? [])].reverse().find((attempt) => attempt.worker && attempt.step !== "lead")?.worker;
  // Paused on its budget, what asks a model waits: skipping is git bookkeeping and does not.
  const paused = run.state === "needsYou" ? "The run is paused at its limit, and this asks a model. Raise the limit and resume, or skip the piece." : undefined;
  const done = async (name: string, work: () => Promise<Run | null>) => {
    if (await act(name, work)) setOpen(null);
  };
  const toggle = (which: "widen" | "note" | "skip") => setOpen((now) => (now === which ? null : which));
  return (
    <div className="flex w-full flex-col gap-3" data-testid="blocked-actions">
      {open === "note" && (
        <form className="tx-unfold flex flex-col gap-2" aria-label="Note to the agent" onSubmit={(event) => { event.preventDefault(); void done("note", () => orchestration.note(run.id, piece.id, text)); }}>
          <textarea autoFocus rows={3} aria-label="Note" placeholder="What should it know, or do differently?" className={cn(fieldClass, "resize-y")} value={text} onChange={(event) => setText(event.target.value)} />
          <p className="text-support text-muted-foreground">Goes to the agent that tried last. Its next result is checked again.</p>
          <span className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
            <Button type="submit" size="sm" variant="accent" busy={busy} disabled={!text.trim()}>Send note</Button>
          </span>
        </form>
      )}
      {open === "widen" && (
        <form className="tx-unfold flex flex-col gap-2" aria-label="Allow more files" onSubmit={(event) => { event.preventDefault(); void done("widen", () => orchestration.widen(run.id, piece.id, split(files))); }}>
          <label className="flex flex-col gap-1.5 text-body text-muted-foreground">Files it may change as well, one on each line
            <textarea autoFocus rows={3} className={cn(fieldClass, "resize-y font-mono text-code")} value={files} placeholder="src/store/projects.rs" onChange={(event) => setFiles(event.target.value)} />
          </label>
          <p className="text-support text-muted-foreground">A new agent tries again on {piece.model ? modelLabel(piece.agent, piece.model) : "the same model"}, told what went before.</p>
          <span className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
            <Button type="submit" size="sm" variant="accent" busy={busy} disabled={!split(files).length}>Allow and retry</Button>
          </span>
        </form>
      )}
      {open === "skip" && (
        <div role="group" aria-label="Skip piece" className="tx-unfold flex flex-wrap items-center gap-2 text-body">
          <span className="min-w-0 flex-1 basis-48 text-foreground">
            {along.length ? `Skip piece ${numbers[piece.id]}, and piece ${numberList(along.map((other) => numbers[other.id]))} with it, which ${along.length === 1 ? "depends" : "depend"} on it? ` : `Skip piece ${numbers[piece.id]}? `}
            The run goes on without {along.length ? "them" : "it"}.
          </span>
          <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void done("skip", () => orchestration.skip(run.id, piece.id))}>Skip</Button>
        </div>
      )}
      {!open && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="accent" busy={busy} disabled={!!paused} title={paused ?? "It finishes the piece in this session's own checkout, where it may change any file. You are shown when it is done."} onClick={() => void act("takeOver", () => orchestration.takeOver(run.id, piece.id))}>Give to main agent</Button>
          <Button size="sm" variant="secondary" disabled={busy || !!paused} title={paused} onClick={() => toggle("widen")}>Allow more files and retry</Button>
          <Button size="sm" variant="secondary" disabled={busy || !!paused || !worker} title={paused ?? (worker ? undefined : "It has no session to send a note to. Allow more files to start a new one.")} onClick={() => toggle("note")}>Send it a note</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => toggle("skip")}>Skip piece</Button>
        </div>
      )}
    </div>
  );
}

/**
 * A piece with the main agent: check and finish it, open its chat, or skip it. On a piece it is held to,
 * Check and finish first lists the files outside the piece it would add, and finishes only once the person
 * confirms adding those files and no others.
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
  if (widens) {
    return (
      <div role="group" aria-label="Confirm more files" className="tx-unfold flex w-full flex-col gap-2 text-body" data-testid="finish-widens">
        <p>The main agent also changed {widens.length === 1 ? "a file" : "files"} outside piece {number}. Finishing adds {widens.length === 1 ? "it" : "them"} to the piece:</p>
        <Paths paths={widens} />
        <span className="flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setWidens(null)}>Cancel</Button>
          <Button size="sm" variant="accent" busy={busy} onClick={() => { const accept = widens; void finish(accept).then((ok) => { if (ok) setWidens((now) => (now === accept ? null : now)); }); }}>Add and finish</Button>
        </span>
      </div>
    );
  }
  return (
    <div className="flex w-full flex-col gap-2.5">
      {held && <p className="text-support text-muted-foreground" data-testid="piece-held-to-owns">If the main agent changed files outside this piece, you are shown them before it is finished.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="accent" busy={busy} title="Runs this piece's commands on what the main agent committed. The piece is done when they pass." onClick={check}>Check and finish</Button>
        <Button size="sm" variant="secondary" onClick={onShowChat}>Open main chat</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={async () => {
          const yes = await confirmInApp({ title: `Skip piece ${number}?`, body: "The run goes on without it and without the pieces that depend on it.", action: "Skip piece", destructive: true });
          if (yes) void act("skip", () => orchestration.skip(run.id, piece.id));
        }}>Skip piece</Button>
      </div>
    </div>
  );
}

/** One conflicting place as git marks it: this branch's side, the piece's side, and the marks between. */
function ConflictExcerpt({ path, line, excerpt }: { path: string; line?: number; excerpt: string }) {
  let side: "ours" | "theirs" | null = null;
  return (
    <div className="tx-notice mt-3 overflow-hidden rounded-lg" data-testid="conflict-excerpt">
      <div className="px-3 pt-2 font-mono text-code text-muted-foreground">{path.split("/").pop()}{line != null ? `, line ${line}` : ""}</div>
      <pre className="max-h-64 overflow-auto py-2 font-mono text-code leading-5 scrollbar-thin">
        {excerpt.split("\n").map((text, index) => {
          const mark = /^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.exec(text)?.[1];
          if (mark === "<<<<<<<") side = "ours";
          const tone = mark ? "text-faint" : side === "ours" ? "bg-add/10" : side === "theirs" ? "bg-destructive/10" : "";
          if (mark === "=======") side = "theirs";
          if (mark === ">>>>>>>") side = null;
          return <div key={index} className={cn("w-max min-w-full whitespace-pre px-3", tone)}>{text || " "}</div>;
        })}
      </pre>
    </div>
  );
}

/** Why a piece's accepted result is not merged, and what each way out of it does. */
function MergePanel({ run, piece }: { run: Run; piece: RunPiece }) {
  const merge = piece.merge!;
  const others = conflictsWith(run, piece);
  const files = merge.files ?? [];
  const shown = files.find((file) => file.excerpt);
  const reasons = conflictReasons(run, piece);
  return (
    <div data-testid="merge-panel" data-merge-state={merge.state} className="flex flex-col gap-5">
      {merge.state === "conflict" && <>
        <div>
          <p className="text-body">It changes the same lines as {others.length ? `piece ${numberList(others)}, which ${others.length === 1 ? "is" : "are"} already merged` : "this session's branch"}. Nothing was merged.</p>
          <ul className="mt-3 flex flex-col gap-1" aria-label="Conflicting files">
            {files.map((file) => (
              <li key={file.path} className="flex items-baseline gap-2 text-body">
                <span className="min-w-0 flex-1 break-words font-mono"><Unbroken text={file.path} /></span>
                <span className="shrink-0 text-muted-foreground">{file.hunks ? `${file.hunks} ${file.hunks === 1 ? "place" : "places"}` : "whole file"}</span>
              </li>
            ))}
          </ul>
          {shown?.excerpt && <ConflictExcerpt path={shown.path} line={shown.line} excerpt={shown.excerpt} />}
        </div>
        {reasons.length > 0 && <Section title="Why it happened" fold><ul className="flex flex-col gap-1 text-body text-muted-foreground">{reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul></Section>}
      </>}
      {merge.state === "integrationFailed" && (
        <div>
          <p className="mb-3 text-body">The check failed with this piece in. {merge.byHand ? "The main agent merged it, and that was not undone." : "The merge was undone, so your branch is as it was."}</p>
          {merge.check && <CommandCard command={merge.check} />}
          {merge.note && <p className="mt-2 text-body text-warning">{merge.note}</p>}
        </div>
      )}
      {merge.state === "failed" && <p className="text-body text-destructive">{merge.note}</p>}
      {merge.state !== "failed" && (
        <Section title="What each choice does" fold>
          <dl className="flex flex-col gap-2 text-body text-muted-foreground">
            <div><dt className="inline text-foreground">Send back to fix: </dt><dd className="inline">its agent brings the piece up to date with {run.merge?.into || "this session's branch"}, fixes it, and the result is checked again.</dd></div>
            {merge.state === "conflict" && <div><dt className="inline text-foreground">Give to main agent: </dt><dd className="inline">it gets both sides and the goals of the pieces, and merges them here.</dd></div>}
            <div><dt className="inline text-foreground">Skip: </dt><dd className="inline">the merge goes on without this piece. Pieces that depend on it wait.</dd></div>
          </dl>
        </Section>
      )}
    </div>
  );
}

/** One piece: its result or what stops it first, then what may be looked up, then what can be done about it. */
export function PieceDetail({ run, piece, number, editable, column, slot, busy, cost, act, onShowChat, onClose, onSendBack, onResolve, onSkip, onSave, onRemove }: {
  run: Run;
  piece: RunPiece;
  number: number;
  editable: boolean;
  /** It is the window's full-height right column (PRO-383), its header level with the title bar. */
  column: HTMLElement | null;
  /** Without a column it opens in the page, under the row it belongs to. */
  slot: HTMLElement | null;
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
  const target = column ?? slot;
  const tries = piece.tries ?? [];
  const workerTries = tries.filter((attempt) => attempt.step !== "lead").length;
  const maxTries = Math.max(run.maxTries ?? 3, workerTries);
  // What stopped its merge, while the run can still act on it. Paused on its budget, the person may still
  // resolve it by hand and merge, or skip it: git work only. Sending it back or to the lead asks a model.
  const paused = run.state === "needsYou";
  const merge = !editable ? currentMerge(piece) : undefined;
  const mergeOpen = run.state === "merging" || run.state === "running" || run.state === "failed" || paused;
  const asksModel = paused ? "The run is paused at its limit, and this asks a model. Resolve it by hand and merge, or skip it." : undefined;
  const unmerged = mergeOpen && merge && (merge.state === "conflict" || merge.state === "integrationFailed" || merge.state === "failed") ? merge : undefined;
  const stuck = !editable && !unmerged && (piece.state === "blocked" || piece.state === "failed") && !["stopped", "done"].includes(run.state);
  const done = !editable && piece.state === "done";
  const last = reported(piece);
  // The agent it has, or the last one a try had: a stuck or done piece keeps its agent on its try.
  const worker = piece.worker ?? [...tries].reverse().find((attempt) => attempt.worker && attempt.step !== "lead")?.worker;
  const checked = lastCheck(piece);
  const waitsFor = afterText(run, piece, true);
  const spent = [cost, outputText(piece)].filter(Boolean).join(", ");
  const where = last?.branch ?? piece.branch ?? last?.report?.changed?.branch;
  const commit = shortCommit(last?.verification?.facts?.commit ?? checked?.check.facts?.commit ?? last?.report?.changed?.commit);

  const actions: ReactNode = editable ? <>
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDraft(briefDraft(piece))}>Edit piece</Button>
    <Button size="sm" variant="ghost" disabled={busy || run.pieces.length < 2} title={run.pieces.length < 2 ? "A run needs at least one piece. Discard the plan instead." : undefined} onClick={onRemove}>Remove piece</Button>
  </> : unmerged ? <>
    <Button size="sm" variant="accent" disabled={busy || !!run.mergeUnderWay || paused} title={asksModel} onClick={onSendBack}>Send back to fix</Button>
    {unmerged.state === "conflict" && <Button size="sm" variant="secondary" disabled={busy || !!run.mergeUnderWay || paused} title={asksModel} onClick={onResolve}>Give to main agent</Button>}
    <Button size="sm" variant="ghost" disabled={busy || !!run.mergeUnderWay} onClick={onSkip}>Skip</Button>
  </> : stuck ? <StuckActions run={run} piece={piece} busy={busy} act={act} />
    : piece.state === "lead" && !["stopped", "done"].includes(run.state) ? <LeadActions run={run} piece={piece} number={number} busy={busy} act={act} onShowChat={onShowChat} />
    : worker ? <>
      <Button size="sm" variant="secondary" onClick={() => selectSession(worker.sessionId)}>Open session</Button>
      {(piece.branch || last) && <Button size="sm" variant="secondary" title="What this piece changed, in its agent's session" onClick={() => { selectSession(worker.sessionId); showPanelTab("branch"); }}>View diff</Button>}
    </> : null;

  const body = <>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-support text-muted-foreground">
      {!editable && (unmerged ? <MergeStateWord state={unmerged.state} /> : <PieceStateWord state={shownPieceState(run, piece)} toLead={!!piece.toLead} />)}
      {!editable && (workerTries > 1 || stuck) && <span data-testid="piece-tries-used">{workerTries} of {maxTries} tries used</span>}
      <span className="text-foreground"><ModelName piece={piece} /></span>
      {editable && <span>{afterText(run, piece) ?? "Can start at once"}</span>}
      {spent && <span className="tabular-nums" data-testid="piece-detail-cost" title="At API prices, from what its agents used">{spent}</span>}
    </div>
    {piece.modelNote && <p role="note" className="text-body text-warning">{piece.modelNote}</p>}
    {unmerged && <MergePanel run={run} piece={piece} />}
    {stuck && (
      <div className="flex flex-col gap-4" data-testid="piece-stuck">
        <Part title="What stops it"><Prose text={stuckText(run, piece)} /></Part>
        {last?.report && <Part title="What its agent says"><Prose text={last.report.result} /></Part>}
        {/* One such file is named in the cause above; more of them are listed. */}
        {(piece.outside?.length ?? 0) > 1 && (
          <Part title="Files it may not change" data-testid="piece-outside">
            <ul className="flex flex-col gap-1 text-body">{piece.outside!.map((file) => <li key={file.path} className="break-words"><span className="font-mono"><Unbroken text={file.path} /></span>{file.owner && <span className="text-muted-foreground">, belongs to piece {pieceNumbers(run)[file.owner] ?? file.owner}</span>}</li>)}</ul>
          </Part>
        )}
        {piece.toLead && (
          <p className="text-body text-muted-foreground" data-testid="piece-to-lead">
            It goes to the main agent by itself{piece.toLead.for === "review" ? ", to review the change" : ", to finish"}: <Prose text={piece.toLead.stuck} />. {piece.toLead.waits ?? "That happens the next time the run is read."} You can still decide otherwise.
          </p>
        )}
      </div>
    )}
    {done && (
      <div className="flex flex-col gap-5" data-testid="piece-result">
        <Part title="Result"><Prose text={last?.report?.result || piece.note || "It gave no report."} /></Part>
        {last && <><ChangedFiles attempt={last} /><OpenEnds attempt={last} /></>}
      </div>
    )}
    {!editable && !done && !stuck && !unmerged && (
      <Part title="Now">
        {piece.note ? <Prose text={piece.note} /> : piece.state === "queued" ? (piece.queuedFor ? `${holdText({ limits: run.limits ?? FALLBACK_LIMITS }, piece.queuedFor)}.` : waitsFor ? `Starts ${waitsFor.toLowerCase()}.` : "Not started yet.") : piece.state === "running" ? "Its agent is working." : piece.state === "verifying" ? null : "It gave no report."}
        {piece.state === "verifying" && <p className={cn(piece.note && "mt-1 text-muted-foreground")}>{verifyingText(piece)}. Pieces that depend on it start once it has passed.</p>}
      </Part>
    )}
    {editable ? <Brief run={run} piece={piece} /> : (
      <div className="flex flex-col gap-3">
        {checked && <Section key={`checks-${stuck || checked.check.gates.some((gate) => !gate.passed)}-${!!checked.check.outcome}`} title={checked.current ? "Checks" : `Checks of try ${checked.at + 1}`} note={checksNote(checked.check)} fold defaultOpen={stuck || !checked.check.outcome || checked.check.gates.some((gate) => !gate.passed)}><Checks piece={piece} /></Section>}
        {tries.length > 1 && <Section title="Tries" count={tries.length} fold><Tries piece={piece} /></Section>}
        {(last?.report?.evidence?.length ?? 0) > 0 && <Section title="What its agent ran" fold><ul className="flex flex-col gap-1.5 text-body">{last!.report!.evidence!.map((line, index) => <li key={index} className="break-words"><EvidenceLine line={line} /></li>)}</ul></Section>}
        {(stuck || unmerged) && last && <Section title="What it changed" fold><div className="flex flex-col gap-4"><ChangedFiles attempt={last} /><OpenEnds attempt={last} /></div></Section>}
        <Section title="What it was asked to do" fold><Brief run={run} piece={piece} /></Section>
        {(where || commit) && (
          <Section title="Branch" fold note={where}>
            <Facts className="text-body" facts={[
              where ? { label: "Branch", value: <code className="font-mono text-code"><Unbroken text={where} /></code> } : null,
              commit ? { label: "Commit", value: <code className="font-mono text-code">{commit}</code> } : null,
              merge?.state === "merged" && merge.after ? { label: "Merged as", value: <code className="font-mono text-code">{shortCommit(merge.after)}</code> } : null,
            ]} />
          </Section>
        )}
      </div>
    )}
  </>;

  const content = (
    <aside
      aria-label={`Piece ${number}: ${piece.title}`} data-testid="piece-detail" data-piece-state={piece.state}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented && !draft && !/^(INPUT|TEXTAREA|SELECT)$/.test((event.target as HTMLElement).tagName)) { event.stopPropagation(); onClose(); } }}
      className={cn("flex shrink-0 flex-col bg-background", inColumn ? "h-full min-h-0 w-[420px] border-s border-hairline" : "w-full")}
    >
      {inColumn && (
        <header data-tauri-drag-region className="flex h-(--titlebar-h) shrink-0 items-center gap-2.5 px-5">
          <span className="shrink-0 text-support text-faint tabular-nums">{number}</span>
          <h2 className="min-w-0 truncate text-body font-medium" title={piece.title}>{piece.title}</h2>
          <Button variant="ghost" size="icon-sm" className="ms-auto -me-1.5" aria-label="Close piece" onClick={onClose}><X /></Button>
          <WindowControls />
        </header>
      )}
      {draft && editable ? (
        <BriefForm draft={draft} onChange={setDraft} piece={piece} run={run} busy={busy} inColumn={inColumn} onCancel={() => setDraft(null)} onSave={async (patch) => { if (await onSave(patch)) setDraft(null); }} />
      ) : <>
        <div className={cn("flex flex-col gap-5", inColumn ? "min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-6 scrollbar-thin" : "pb-4")}>{body}</div>
        {actions && <footer className={cn("flex shrink-0 flex-wrap items-center gap-2", inColumn ? "border-t border-hairline px-5 py-3" : "pb-2")}>{actions}</footer>}
      </>}
    </aside>
  );
  return target ? createPortal(content, target) : null;
}

const briefDraft = (piece: RunPiece) => ({
  title: piece.title, goal: piece.brief.goal, why: piece.brief.why, scope: piece.brief.scope, outOfScope: piece.brief.outOfScope,
  known: piece.brief.known.join("\n"), readFirst: piece.brief.readFirst.join("\n"), limits: piece.brief.limits.join("\n"), owns: piece.owns.join("\n"),
  commands: piece.doneChecks.filter((check) => check.type === "command").map(checkText).join("\n"),
  reviews: piece.doneChecks.filter((check) => check.type === "review").map(checkText).join("\n"),
  reviewOnly: !!piece.reviewOnly, reviewOnlyReason: piece.reviewOnlyReason ?? "",
  permissionMode: piece.permissionMode ?? "", readsUntrusted: piece.readsUntrusted, dependsOn: piece.dependsOn,
});

type BriefDraft = ReturnType<typeof briefDraft>;

/** Whether `id` is reached from `from` through what each piece waits for: choosing it would make them wait for each other. */
function waitsOn(run: Run, from: string, id: string, seen = new Set<string>()): boolean {
  if (from === id) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return (run.pieces.find((piece) => piece.id === from)?.dependsOn ?? []).some((on) => waitsOn(run, on, id, seen));
}

function BriefForm({ run, piece, draft, onChange, busy, inColumn, onCancel, onSave }: { run: Run; piece: RunPiece; draft: BriefDraft; onChange: (draft: BriefDraft) => void; busy: boolean; inColumn: boolean; onCancel: () => void; onSave: (patch: Partial<RunPlanPiece>) => void }) {
  const [more, setMore] = useState(!!(draft.known || draft.readFirst || draft.limits || draft.outOfScope || draft.why));
  const set = <K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) => onChange({ ...draft, [key]: value });
  const text = (key: "title" | "goal" | "why" | "scope" | "outOfScope" | "known" | "readFirst" | "limits" | "owns" | "commands" | "reviews" | "reviewOnlyReason", label: string, hint?: string, rows = 2, mono = false) => (
    <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">{label}
      {rows === 1
        ? <input className={cn(fieldClass, "h-8 py-0 font-normal")} value={draft[key]} onChange={(event) => set(key, event.target.value)} />
        : <textarea rows={rows} className={cn(fieldClass, "resize-y font-normal", mono && "font-mono text-code")} value={draft[key]} onChange={(event) => set(key, event.target.value)} />}
      {hint && <span className="font-normal text-muted-foreground">{hint}</span>}
    </label>
  );
  const numbers = pieceNumbers(run);
  const others = run.pieces.filter((other) => other.id !== piece.id);
  return (
    <form aria-label={`Edit ${piece.title}`} className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => {
      event.preventDefault();
      onSave({
        title: draft.title, goal: draft.goal, why: draft.why, scope: draft.scope, outOfScope: draft.outOfScope, known: split(draft.known), readFirst: split(draft.readFirst),
        limits: split(draft.limits), owns: split(draft.owns), dependsOn: draft.dependsOn,
        doneChecks: checksFrom(draft.commands, draft.reviews, piece.doneChecks), reviewOnly: draft.reviewOnly || undefined, reviewOnlyReason: draft.reviewOnly ? draft.reviewOnlyReason : undefined,
        permissionMode: draft.permissionMode || undefined, readsUntrusted: draft.readsUntrusted,
      });
    }}>
      <div className={cn("flex flex-col gap-5", inColumn ? "min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-6 scrollbar-thin" : "pb-4")}>
        {text("title", "Title", undefined, 1)}
        {text("goal", "Goal", undefined, 3)}
        {text("scope", "What it covers")}
        {text("owns", "Files it may change", "One path on each line. A folder means everything in it. Two pieces can't have the same file.", 3, true)}
        {text("commands", "Done when these commands pass", "One on each line. TerminalX runs them on the result; no model is asked.", 2, true)}
        {text("reviews", "Done when a reviewer confirms", "One point on each line.")}
        <Checkbox label="No command can prove this piece" checked={draft.reviewOnly} onChange={(checked) => set("reviewOnly", checked)}><span>No command can prove this piece: a reviewer reads it instead</span></Checkbox>
        {draft.reviewOnly && text("reviewOnlyReason", "Why no command can", "A piece needs a command or this reason.", 1)}
        {others.length > 0 && (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-body font-medium">Starts after</legend>
            {others.map((other) => {
              // A piece that already waits for this one can't be waited for.
              const loops = waitsOn(run, other.id, piece.id);
              return (
                <Checkbox key={other.id} label={`After ${numbers[other.id]}: ${other.title}`} checked={draft.dependsOn.includes(other.id)} disabled={loops} title={loops ? "It already waits for this piece" : undefined}
                  onChange={(checked) => set("dependsOn", run.pieces.filter((each) => (each.id === other.id ? checked : draft.dependsOn.includes(each.id))).map((each) => each.id))} className="min-w-0 shrink">
                  <span className="tabular-nums">{numbers[other.id]}</span><span className="min-w-0 truncate">{other.title}</span>
                </Checkbox>
              );
            })}
          </fieldset>
        )}
        <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">Permissions
          <select className={cn(fieldClass, "h-8 py-0 font-normal")} value={draft.permissionMode} onChange={(event) => set("permissionMode", event.target.value)}>
            <option value="">Same as this repository ({modeLabel(run.workerMode)})</option>
            {PERMISSION_MODES.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
          </select>
        </label>
        <Checkbox label="Reads text from outside the repository" checked={draft.readsUntrusted} onChange={(checked) => set("readsUntrusted", checked)}><span>Reads text from outside the repository, such as issues or web pages</span></Checkbox>
        <div>
          <Button variant="ghost" size="sm" className="-ms-2.5" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Fewer notes for the agent" : "More notes for the agent"}</Button>
          <FoldBody open={more} className="flex flex-col gap-5 pt-3">
            {text("why", "Why")}
            {text("outOfScope", "Leave alone")}
            {text("known", "Already known", "One fact on each line.", 3)}
            {text("readFirst", "Read first", "One path on each line.", 2, true)}
            {text("limits", "Told not to", "One on each line. It can never push, merge or deploy, whatever is written here.")}
          </FoldBody>
        </div>
      </div>
      <footer className={cn("flex shrink-0 items-center justify-end gap-2", inColumn ? "border-t border-hairline px-5 py-3" : "pb-2")}>
        <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" busy={busy} disabled={!draft.title.trim()}>Save piece</Button>
      </footer>
    </form>
  );
}
