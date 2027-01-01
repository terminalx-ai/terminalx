import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, CheckCircle2, ChevronDown, ChevronRight, Circle, Copy, FileText, ListChecks, RotateCcw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { bindingText } from "@/lib/shortcuts";
import { hasEscapeOverlay, inTerminal, isEditable } from "@/lib/hotkeys";
import { revealInOwnScroller } from "@/lib/shellScroll";
import type { ChatLinkContext } from "@/lib/chatLinks";
import type { PendingAsk } from "@/lib/transcript";
import { Markdown } from "./Markdown";
import { typingElsewhere, useMeantForCard } from "./AskCards";
import { RunningDotsIcon } from "./RunningStepsBox";

export interface CodexPlanStep {
  step: string;
  status: "completed" | "in_progress" | "pending";
}

export interface CodexPlan {
  explanation?: string;
  steps: CodexPlanStep[];
}

/** Extract the markdown plan string from an ExitPlanMode or plan tool input. */
export function extractPlanText(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  for (const key of ["plan", "markdown", "content", "text"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return "";
}

/** Extract Codex `update_plan` structured steps (`{ explanation?, plan: [{ step, status }] }`). */
export function extractCodexPlan(input: unknown): CodexPlan | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const rawSteps = Array.isArray(record.plan) ? record.plan : Array.isArray(record.steps) ? record.steps : null;
  if (!rawSteps) return null;
  const steps: CodexPlanStep[] = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const step = (item as Record<string, unknown>).step;
    const rawStatus = (item as Record<string, unknown>).status;
    if (typeof step !== "string" || !step.trim()) continue;
    const status: CodexPlanStep["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inProgress" || rawStatus === "in-progress"
          ? "in_progress"
          : "pending";
    steps.push({ step: step.trim(), status });
  }
  if (!steps.length && typeof record.explanation !== "string") return null;
  const explanation = typeof record.explanation === "string" && record.explanation.trim() ? record.explanation.trim() : undefined;
  return { explanation, steps };
}

/** Derive a stable attachment filename like `plan-phone-approvals.md` from markdown headings. */
export function planFilename(markdown: string): string {
  const firstHeading = markdown
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("#"))
    ?.replace(/^#+\s*/, "");
  const fallbackLine = markdown
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const raw = (firstHeading || fallbackLine || "").toLowerCase();
  const slug = raw
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug ? `plan-${slug}.md` : "plan.md";
}

function modeSwitchButtonLabel(label: string): string {
  const match = label.match(/switch to\s+(.+)$/i);
  if (!match) return label;
  const mode = match[1].trim();
  return `Approve, then ${mode.charAt(0).toLowerCase()}${mode.slice(1)}`;
}

/**
 * Interactive plan approval card for Claude's `ExitPlanMode` permission request.
 * Renders the plan markdown in place, saves it to session attachments for later
 * `@`-mentioning, offers Copy, Hand off to a new tab, mode-switch approval, and
 * Approve (`⇧⌘↵`), and handles the empty-plan state (`Ask again` / `Leave plan mode`).
 */
export function PlanCard({
  ask,
  onAnswer,
  onHandOff,
  onSavePlan,
  onLeavePlanMode,
  busy,
  blockedReason = null,
  aside,
  meta = null,
  takesKeys = false,
  linkContext,
}: {
  ask: PendingAsk;
  onAnswer: (optionId: string, message?: string) => void | Promise<unknown>;
  onHandOff?: (plan: string) => void;
  /** Saves the plan markdown to session attachments and returns the stored filename. */
  onSavePlan?: (filename: string, content: string) => Promise<string | null>;
  onLeavePlanMode?: () => void;
  busy?: boolean;
  blockedReason?: string | null;
  aside?: ReactNode;
  meta?: string | null;
  takesKeys?: boolean;
  linkContext?: ChatLinkContext;
}) {
  const plan = useMemo(() => extractPlanText(ask.input), [ask.input]);
  const hasPlan = plan.trim().length > 0;
  const blocked = !!blockedReason;
  const disabled = !!busy || blocked;
  const [copied, setCopied] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  const savedRequestRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const meantForCard = useMeantForCard(takesKeys, busy);

  const options = ask.options ?? [];
  const allowOnce = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind !== "deny") ?? null;
  const switchOptions = options.filter((o) => o.kind === "switch_mode");
  const denyOpt = options.find((o) => o.kind === "deny") ?? null;
  const approveHint = bindingText("mod+shift+enter");

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    if (!typingElsewhere(card)) card.focus({ preventScroll: true });
    revealInOwnScroller(card);
  }, []);

  // Save the plan markdown to session attachments once per request so it can be @-mentioned later.
  useEffect(() => {
    if (!hasPlan || !onSavePlan || savedRequestRef.current === ask.requestId) return;
    savedRequestRef.current = ask.requestId;
    const filename = planFilename(plan);
    let active = true;
    void onSavePlan(filename, plan).then(
      (stored) => {
        if (active && stored) setSavedName(stored);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [ask.requestId, hasPlan, onSavePlan, plan]);

  const approvePrimary = useCallback(() => {
    if (disabled || !allowOnce) return;
    void onAnswer(allowOnce.id);
  }, [disabled, allowOnce, onAnswer]);

  // ⇧⌘↵ approves the proposed plan.
  useEffect(() => {
    if (!takesKeys || !hasPlan || disabled || !allowOnce) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (hasEscapeOverlay()) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && inTerminal(target)) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key === "Enter" && meantForCard(event)) {
        event.preventDefault();
        event.stopPropagation();
        approvePrimary();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [takesKeys, hasPlan, disabled, allowOnce, approvePrimary, meantForCard]);

  if (!hasPlan) {
    const askAgain = () => {
      if (disabled) return;
      void onAnswer(denyOpt?.id ?? "deny", "The plan came back empty. Please write out the full plan before exiting plan mode.");
    };
    const leavePlan = () => {
      if (disabled) return;
      const modeOpt = switchOptions[0] ?? allowOnce;
      if (modeOpt) void onAnswer(modeOpt.id);
      onLeavePlanMode?.();
    };
    return (
      <div
        ref={cardRef}
        tabIndex={-1}
        data-ask-card
        data-plan-card
        data-testid="plan-card-empty"
        className="animate-fade-in overflow-hidden rounded-xl border border-border-control bg-popover shadow-elevated outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-2.5" data-testid="ask-header">
          <span className="flex shrink-0 items-center gap-1.5 text-support text-muted-foreground">
            <ListChecks className="size-3.5" />
            Proposed plan
          </span>
          <span className="text-body font-medium leading-snug text-foreground">The plan came back empty</span>
          {meta && <span className="ml-auto min-w-0 shrink truncate pl-2 text-support text-faint" title={meta} data-testid="ask-meta">{meta}</span>}
        </div>
        <div className="border-t border-border-subtle px-4 py-3 text-support leading-relaxed text-muted-foreground">
          The agent tried to exit plan mode without proposing a plan. Ask it to write the plan again, or leave plan mode to continue normally.
        </div>
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle bg-veil-card px-4 py-2.5">
          {aside && <div className="mr-auto flex items-center gap-1.5">{aside}</div>}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5" data-ask-actions>
            <Button size="sm" variant="outline" disabled={disabled} title={blockedReason ?? undefined} onClick={leavePlan}>
              Leave plan mode
            </Button>
            <Button size="sm" variant={blocked ? "outline" : "accent"} disabled={disabled} title={blockedReason ?? undefined} onClick={askAgain}>
              <RotateCcw className="size-3.5" />
              Ask again
            </Button>
          </div>
        </div>
        {blocked && <p className="border-t border-hairline px-4 py-2 text-support text-muted-foreground" data-testid="answer-blocked">{blockedReason}</p>}
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      data-ask-card
      data-plan-card
      data-testid="plan-card"
      onKeyDown={(event) => {
        if (disabled || !allowOnce || !takesKeys) return;
        if (event.target === cardRef.current && event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !isEditable(event.target as Element) && meantForCard(event)) {
          event.preventDefault();
          approvePrimary();
        }
      }}
      className="animate-fade-in overflow-hidden rounded-xl border border-border-control bg-popover shadow-elevated outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 bg-veil-card/50 px-4 py-2.5" data-testid="ask-header">
        <span className="flex shrink-0 items-center gap-1.5 text-support text-muted-foreground">
          <ListChecks className="size-3.5" />
          Proposed plan
        </span>
        {savedName && (
          <span className="inline-flex min-w-0 max-w-full items-center gap-1 truncate text-support text-faint" title={`Saved as ${savedName}`} data-testid="plan-saved-label">
            <FileText className="size-3 shrink-0" />
            <span className="truncate">Saved as {savedName} · @-mention it later</span>
          </span>
        )}
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">
          {meta && <span className="min-w-0 max-w-44 shrink truncate text-support text-faint" title={meta} data-testid="ask-meta">{meta}</span>}
          <Button
            size="xs"
            variant="ghost"
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => void copyText(plan).then(() => setCopied(true))}
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>

      <div
        role="region"
        aria-label="Proposed plan"
        tabIndex={0}
        className="max-h-[26rem] overflow-y-auto scrollbar-thin border-t border-border-subtle px-4 py-3.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
        data-testid="plan-card-body"
      >
        <Markdown text={plan} linkContext={linkContext} remoteImages={false} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle bg-veil-card px-4 py-2.5">
        <div className="mr-auto flex items-center gap-1.5">
          {aside ?? <span className="text-support text-muted-foreground">Send feedback below to request changes.</span>}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5" data-ask-actions>
          {onHandOff && (
            <Button
              size="sm"
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => onHandOff(plan)}
              data-testid="plan-handoff"
            >
              <ArrowUpRight className="size-3.5" />
              Hand off to a new tab
            </Button>
          )}
          {switchOptions.map((option) => (
            <Button
              key={option.id}
              size="sm"
              variant="outline"
              type="button"
              disabled={disabled}
              title={blockedReason ?? undefined}
              onClick={() => void onAnswer(option.id)}
              className={cn(blocked && "text-muted-foreground")}
              data-testid="plan-approve-switch"
            >
              {modeSwitchButtonLabel(option.label)}
            </Button>
          ))}
          {allowOnce && (
            <Button
              size="sm"
              variant={blocked ? "outline" : "accent"}
              type="button"
              disabled={disabled}
              title={blockedReason ?? undefined}
              onClick={approvePrimary}
              data-primary
              className={cn(blocked && "text-muted-foreground")}
              data-testid="plan-approve"
            >
              Approve
              {!blocked && <Kbd className="ml-1.5 h-4 min-w-4 bg-black/15 px-1 text-support text-current">{approveHint}</Kbd>}
            </Button>
          )}
        </div>
      </div>
      {blocked && <p className="border-t border-hairline px-4 py-2 text-support text-muted-foreground" data-testid="answer-blocked">{blockedReason}</p>}
    </div>
  );
}

const LONG_PLAN_LINE_THRESHOLD = 12;
const LONG_PLAN_CHAR_THRESHOLD = 600;

/** Heuristic for deciding whether a historical markdown plan should start collapsed. */
export function isLongPlanMarkdown(markdown: string): boolean {
  const trimmed = markdown.trim();
  if (!trimmed) return false;
  if (trimmed.length > LONG_PLAN_CHAR_THRESHOLD) return true;
  return trimmed.split("\n").length > LONG_PLAN_LINE_THRESHOLD;
}

/**
 * Read-only plan card for Codex's `update_plan` calls and historical `ExitPlanMode` calls.
 */
export function ReadOnlyPlanCard({
  input,
  label = "Plan",
  active = false,
  planKey,
  linkContext,
}: {
  input: unknown;
  label?: string;
  /** Whether an in-progress Codex step should animate its dot indicator. Defaults to false for historical plans. */
  active?: boolean;
  /** Stable plan identity (e.g. tool call id) so switching plans resets collapse state without collapsing mid-read. */
  planKey?: string;
  linkContext?: ChatLinkContext;
}) {
  const codexPlan = useMemo(() => extractCodexPlan(input), [input]);
  const markdownPlan = useMemo(() => (codexPlan ? "" : extractPlanText(input)), [codexPlan, input]);
  const isLongMarkdown = useMemo(
    () => (!codexPlan ? isLongPlanMarkdown(markdownPlan) : false),
    [codexPlan, markdownPlan],
  );
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState(isLongMarkdown);
  const userToggledRef = useRef(false);
  const prevPlanKeyRef = useRef(planKey);
  const initializedMarkdownRef = useRef(Boolean(markdownPlan.trim()));

  useEffect(() => {
    if (prevPlanKeyRef.current !== planKey) {
      prevPlanKeyRef.current = planKey;
      userToggledRef.current = false;
      initializedMarkdownRef.current = Boolean(markdownPlan.trim());
      setCollapsed(isLongMarkdown);
      return;
    }
    if (!initializedMarkdownRef.current && markdownPlan.trim()) {
      initializedMarkdownRef.current = true;
      if (!userToggledRef.current) {
        setCollapsed(isLongMarkdown);
      }
    }
  }, [planKey, markdownPlan, isLongMarkdown]);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  if (!codexPlan && !markdownPlan.trim()) return null;

  const copyPayload = codexPlan
    ? [
        ...(codexPlan.explanation ? [codexPlan.explanation, ""] : []),
        ...codexPlan.steps.map((s) => `- [${s.status === "completed" ? "x" : s.status === "in_progress" ? "-" : " "}] ${s.step}`),
      ].join("\n")
    : markdownPlan;

  const completed = codexPlan ? codexPlan.steps.filter((s) => s.status === "completed").length : 0;
  const total = codexPlan ? codexPlan.steps.length : 0;
  const showBody = codexPlan ? true : !collapsed;

  return (
    <div
      className="tx-quiet my-2.5 overflow-hidden rounded-xl"
      data-testid="readonly-plan-card"
    >
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2",
          showBody && "border-b border-border-subtle",
        )}
      >
        <ListChecks className="size-3.5 shrink-0 text-info" aria-hidden />
        <span className="text-body font-medium text-foreground">{label}</span>
        {codexPlan && total > 0 && (
          <span className="text-support tabular-nums text-faint" data-testid="readonly-plan-progress">
            {completed} of {total} done
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!codexPlan && (
            <Button
              size="xs"
              variant="ghost"
              type="button"
              aria-expanded={!collapsed}
              data-testid="readonly-plan-toggle"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => {
                userToggledRef.current = true;
                setCollapsed((value) => !value);
              }}
            >
              {collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
              {collapsed ? "Expand" : "Collapse"}
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost"
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => void copyText(copyPayload).then(() => setCopied(true))}
          >
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>
      {codexPlan ? (
        <div className="space-y-2.5 px-4 py-3">
          {codexPlan.explanation && (
            <p className="text-support leading-relaxed text-muted-foreground">{codexPlan.explanation}</p>
          )}
          {codexPlan.steps.length > 0 && (
            <ul className="space-y-2">
              {codexPlan.steps.map((item, idx) => (
                <li
                  key={idx}
                  className="flex min-w-0 items-start gap-3 text-body leading-snug"
                  data-step-status={item.status}
                >
                  {item.status === "completed" ? (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-faint" aria-label="Completed" />
                  ) : item.status === "in_progress" ? (
                    <RunningDotsIcon active={active} className="mt-0.5" />
                  ) : (
                    <Circle className="mt-0.5 size-4 shrink-0 text-faint/80" aria-label="Pending" />
                  )}
                  <span
                    className={cn(
                      "min-w-0 break-words [overflow-wrap:anywhere]",
                      item.status === "completed"
                        ? "text-faint"
                        : item.status === "in_progress"
                          ? "font-medium text-foreground"
                          : "text-foreground/90",
                    )}
                  >
                    {item.step}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        !collapsed && (
          <div
            className="max-h-96 overflow-y-auto scrollbar-thin px-4 py-3 text-body"
            data-testid="readonly-plan-body"
          >
            <Markdown text={markdownPlan} linkContext={linkContext} remoteImages={false} />
          </div>
        )
      )}
    </div>
  );
}
