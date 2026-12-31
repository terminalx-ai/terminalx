import { useMemo, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/menu";
import { agentName } from "@/components/AgentMark";
import { AGENT_MODEL_MENU_CONTENT_CLASS, AgentModelMenu } from "@/components/models/AgentModelMenu";
import { useFormAgentPicker } from "@/components/models/useFormAgentPicker";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { StateWord, type Tone } from "@/components/ui/page";
import { ChevronDown, Terminal } from "@/icons";
import { cn } from "@/lib/cn";
import { EFFORT_LABEL, effortChoices, modelForTab, modelLabel, useModels } from "@/lib/models";
import { durationText, MERGE_STATE_LABEL, TIER_DOT, type MergeRowState } from "@/lib/orchestration";
import { modelTier } from "@/lib/runFamily";
import type { CommandRun, Run, RunPiece, RunPlanPiece, Tier } from "@/types/orchestration";

/** Runs one action of a run at a time; answers whether it was accepted. */
export type Act = (name: string, work: () => Promise<Run | null>) => Promise<boolean>;

export const codeClass = "rounded bg-veil-raised px-1 font-mono text-code";
export const fieldClass = "tx-field w-full rounded-[10px] bg-transparent px-3 py-2 text-body text-foreground outline-none placeholder:text-faint disabled:opacity-60";

/**
 * A path, branch or command that may wrap only where a reader would break it: after a `/` and at its spaces,
 * never in the middle of a name (PRO-383). Its container keeps `break-words` for a single name wider than the line.
 */
export function Unbroken({ text }: { text: string }) {
  return <>{text.split(/(?<=\/)/).map((part, index) => <span key={index}>{index > 0 && <wbr />}{part}</span>)}</>;
}

/** Text with `code` in backticks, as reports and notes write it. */
export function Prose({ text }: { text: string }) {
  return <>{text.split(/`([^`]+)`/).map((part, index) => (index % 2 ? <code key={index} className={codeClass}>{part}</code> : part))}</>;
}

/** One line of evidence: a command and how it ended (`cargo t: exit 0`), or a claim with its place. */
export function EvidenceLine({ line }: { line: string }) {
  const ran = /^`?(.+?)`?(?::\s*|\s+[·-]\s+)((?:exit(?:ed)?|exit code)\s+-?\d+.*)$/i.exec(line.trim());
  if (!ran) return <Prose text={line} />;
  return <><code className={codeClass}>{ran[1]}</code> <span className="text-muted-foreground">{ran[2]}</span></>;
}

const MERGE_TONE: Record<MergeRowState, Tone> = {
  merged: "done", nothingToMerge: "neutral", conflict: "attention", integrationFailed: "failed", skipped: "neutral", failed: "failed", merging: "working", waiting: "neutral", notAccepted: "neutral",
};
export function MergeStateWord({ state }: { state: MergeRowState }) {
  return <StateWord tone={MERGE_TONE[state]} live={state === "merging"}>{MERGE_STATE_LABEL[state]}</StateWord>;
}

/** A model and effort as a row names them, marked with its tier's colour: the tier an agent ran at, else its model's
 * family, so a queued piece has its dot too (PRO-383). */
export function ModelName({ piece }: { piece: Pick<RunPiece, "agent" | "model" | "effort"> & { tier?: Tier } }) {
  const colour = piece.tier ? TIER_DOT[piece.tier] : piece.model ? modelTier(piece.agent, piece.model).className : null;
  return <>
    {colour && <span aria-hidden data-testid="model-dot" className={cn("me-1.5 inline-block size-1.5 rounded-full bg-current align-middle", colour)} />}
    <span>{piece.model ? modelLabel(piece.agent, piece.model) : `${piece.agent === "codex" ? "Codex" : "Claude"} default`}</span>
    {piece.effort && <span className="text-muted-foreground">{" "}{EFFORT_LABEL[piece.effort] ?? piece.effort}</span>}
  </>;
}

/** The tiers `modelTier` names, as the routing table's tiers. */
const NAMED_TIER: Record<string, Tier | undefined> = { Haiku: "small", Sonnet: "mid", Opus: "large", Fable: "top" };

/**
 * A piece's model and effort as one button (18.02): the tier's dot, the model, the effort. It opens one menu with
 * both choices, as the composer's model picker does; each change is saved as part of the plan.
 */
export function ModelAndEffort({ piece, disabled, onChange }: { piece: RunPiece; disabled: boolean; onChange: (patch: Partial<RunPlanPiece>) => void }) {
  const models = useModels(piece.agent);
  const menu = useRowMenu({ onOpenChange: (open) => { if (!open) picker.resetQuery(); } });
  const current = modelForTab(models, piece.model);
  const efforts = effortChoices(current, piece.effort);
  // The empty choice is "not named by the plan": the piece's kind decides, and it shows what that came to.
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
    defaultModelLabel: piece.modelByKind ? `${kindModel} (chosen for this kind of work)` : "Choose for this kind of work",
    defaultEffortLabel: piece.effortByKind && piece.effort ? `${EFFORT_LABEL[piece.effort] ?? piece.effort} (chosen for this kind of work)` : "Default",
    unknownModelLabel: (id) => modelLabel(piece.agent, id),
    groupLabels: { model: `Model of ${piece.title}`, effort: `Effort of ${piece.title}` },
    onPicked: () => menu.setOpen(false),
  });
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <button
          type="button" disabled={disabled} data-testid="piece-model-pill"
          aria-label={`Model and effort of ${piece.title}`}
          title={fromKind ? `The ${fromKind} ${fromKind.includes(" and ") ? "were" : "was"} chosen for this kind of work, from Settings` : undefined}
          className="tx-pressable inline-flex h-7 min-w-0 max-w-full items-center justify-between gap-1 rounded-[9px] px-2 text-body text-foreground outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-ring/45 disabled:opacity-60 data-[state=open]:bg-(--control)"
        >
          <span className="min-w-0 truncate"><ModelName piece={{ ...piece, tier }} /></span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={AGENT_MODEL_MENU_CONTENT_CLASS}>
        <AgentModelMenu {...picker.menu} testIdPrefix="piece-model" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One command a piece had to pass: what was run, how it ended, and for one that failed the end of what it printed. */
export function CommandCard({ command, label, passedOver = false }: { command: CommandRun; label?: string; /** It failed before this change too, so it was not held against the piece (#1004). */ passedOver?: boolean }) {
  const lines = (command.output ?? "").split("\n").filter((line) => line.trim()).slice(-12);
  const tone: Tone = command.passed ? "done" : passedOver ? "attention" : "failed";
  const ended = command.exitCode != null ? `exit code ${command.exitCode}` : "did not finish";
  return (
    <div data-testid="done-check" data-check={command.passed ? "passed" : passedOver ? "onBase" : "failed"}>
      <div className="flex min-w-0 items-start gap-2">
        <Terminal aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />
        <div className="min-w-0 flex-1">
          <code className="break-words font-mono text-code text-foreground"><Unbroken text={command.run} /></code>
          {(label ?? (command.project ? "The project's own check" : null)) && <div className="text-support text-muted-foreground">{label ?? "The project's own check"}</div>}
        </div>
        <span className="shrink-0 pt-px"><StateWord tone={tone}>{command.passed ? `Passed in ${durationText(command.millis)}` : passedOver ? `Failed before too, ${ended}` : `Failed, ${ended}`}</StateWord></span>
      </div>
      {command.onBase && <OnBaseLine base={command.onBase} passedOver={passedOver} />}
      {lines.length > 0 && (
        <pre className="tx-notice mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg px-3 py-2 font-mono text-code text-muted-foreground scrollbar-thin">
          {lines.map((line, index) => <div key={index}>{line.split(/(FAILED|panicked|error(?=[:\[]))/).map((part, at) => (at % 2 ? <span key={at} className="text-destructive">{part}</span> : part))}</div>)}
        </pre>
      )}
    </div>
  );
}

/** How a failed command came out on the commit the result started from (#1004), and what that made of the failure. */
function OnBaseLine({ base, passedOver }: { base: CommandRun; passedOver: boolean }) {
  return (
    <p className={cn("mt-1 ps-5.5 text-body", passedOver ? "text-muted-foreground" : "text-destructive")} data-testid="done-check-base" data-same={passedOver}>
      {passedOver ? "It fails the same way without this change, so it is not this piece's." : base.passed ? "It passes without this change: only this piece fails it." : "It fails differently without this change: this failure is the piece's own."}
    </p>
  );
}

/** A small titled part of the piece's panel. */
export function Part({ title, children, className, ...props }: { title: ReactNode; children: ReactNode; className?: string; "data-testid"?: string }) {
  return (
    <section {...props} className={cn("min-w-0", className)}>
      <h3 className="text-body font-medium text-muted-foreground">{title}</h3>
      <div className="mt-1 text-body text-foreground">{children}</div>
    </section>
  );
}
