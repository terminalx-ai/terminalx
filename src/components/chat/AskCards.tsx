import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { bindingText, joinKeycaps } from "@/lib/shortcuts";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Clock,
  Eye,
  EyeOff,
  Globe,
  Monitor,
  QuestionCircle,
  Return,
  RotateCcw,
  ShieldAlert,
  SquareTerminal,
  Users,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/tooltip";
import { revealInOwnScroller } from "@/lib/shellScroll";
import { hasEscapeOverlay, inTerminal, isEditable, useShortcut, useShortcutKeycaps } from "@/lib/hotkeys";
import { cn } from "@/lib/cn";
import { usePromptTextProps } from "@/lib/autocorrect";
import { askAgentNote, questionAnswers, toggleQuestionChoice, type PendingAsk, type QuestionChoices, type WorkItem } from "@/lib/transcript";
import { approvalFiles, rawPatch } from "@/lib/approvalDiff";
import { ApprovalDiff, Counts } from "./ApprovalDiff";
import type { Question, ScreenPrompt } from "@/types/events";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { LinkedText } from "./LinkedText";
import { cloudBrowserAskDetail, isCloudBrowserAsk, openCloudDesktop } from "@/lib/cloudBrowser";

function inVnc(el: Element | null): boolean {
  return !!el?.closest('[data-testid="vnc-view"][data-interactive="true"]');
}

/**
 * Someone is typing outside the card: in the composer, a field, a terminal or
 * the editor. A card that took the focus then would turn their next Return or
 * Space into an answer they never meant, so it waits to be clicked or tabbed to.
 */
export function typingElsewhere(card: Element | null): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || card?.contains(active)) return false;
  return (
    isEditable(active) ||
    inTerminal(active) ||
    inVnc(active) ||
    !!active.closest('.editor-pane, [data-testid="browser-surface"], [role="tree"], [role="dialog"], [role="menu"], .diff-pane, [data-testid="conflict-view"]')
  );
}

/** How long a request is on screen before Return answers it. */
const RETURN_ANSWERS_AFTER_MS = 500;

/**
 * Whether a key press is meant for this card. A card takes the focus as it appears, so the Return that answered
 * the one before it, still held or pressed twice, would answer this one unread. `busy` is on while an answer to any
 * request is on its way: a card that was there beside the answered one waits again too.
 */
export function useMeantForCard(takesKeys: boolean, busy = false) {
  const shownAt = useRef(0);
  useLayoutEffect(() => {
    if (takesKeys && !busy) shownAt.current = performance.now();
  }, [takesKeys, busy]);
  return useCallback((event: { key: string; repeat: boolean }) =>
    !event.repeat && (event.key !== "Enter" || performance.now() - shownAt.current >= RETURN_ANSWERS_AFTER_MS), []);
}

function field(input: unknown, ...names: string[]): string | null {
  if (!input || typeof input !== "object") return null;
  for (const name of names) {
    const value = (input as Record<string, unknown>)[name];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/**
 * What the reader is approving. Preserve the full command, including its
 * whitespace: a suffix or a second line can change what it does.
 */
export function askDetail(ask: Pick<PendingAsk, "toolName" | "input" | "title">): string | null {
  const tool = ask.toolName ?? "";
  const detail =
    ["Bash", "shell", "shell_command", "exec_command", "functions.exec_command", "functions.shell_command"].includes(tool)
      ? field(ask.input, "command", "cmd")
      : tool === "WebFetch"
        ? field(ask.input, "url")
        : tool === "WebSearch"
          ? field(ask.input, "query")
          : tool === "apply_patch"
            // The whole patch, when the card cannot show it as a diff: its first line says nothing.
            ? rawPatch(ask.input)
            : tool === "Grep" || tool === "Glob"
              ? field(ask.input, "pattern", "path")
              : tool === "Task" || tool === "Agent"
                ? field(ask.input, "description", "prompt")
                : tool === "SendMessage"
                  ? field(ask.input, "to", "summary", "content")
                  : (field(ask.input, "file_path", "path", "notebook_path") ?? (tool.startsWith("mcp__") ? tool.replace(/^mcp__/, "").replace(/__/g, " · ") : null));
  const text = detail ?? ask.title?.trim() ?? (tool || null);
  if (!text) return null;
  return text;
}

/** Whether a question asks for a secret value (password, token, API key, etc.) and should mask its free-text input. */
export function isSecretQuestion(q: Pick<Question, "question" | "header" | "secret">): boolean {
  if (q.secret) return true;
  const text = `${q.header ?? ""} ${q.question}`;
  return /\b(secret|password|passphrase|api[\s_-]?key|access[\s_-]?key|auth[\s_-]?token|bearer[\s_-]?token|token|credential|private[\s_-]?key|client[\s_-]?secret)\b/i.test(text);
}

/**
 * The one look both requests share: a labelled card, its body, and a bar of
 * actions. `heading` puts what is asked on the label's own line, with
 * `meta` at its end; its body is then flush, each part divided by a rule.
 */
const AskShell = forwardRef<HTMLDivElement, { icon: ReactNode; label: string; tone: "warning" | "info"; children: ReactNode; actions: ReactNode; aside?: ReactNode; warningNote?: ReactNode; note?: ReactNode; heading?: ReactNode; badge?: ReactNode; meta?: string | null; onKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void }>(
  function AskShell({ icon, label, tone, children, actions, aside, warningNote, note, heading, badge, meta, onKeyDown }, ref) {
    const labelText = (
      // The mark says it needs you; the word is for a screen reader, since the question itself says what this is.
      <span className={cn("inline-flex shrink-0 [&_svg]:size-4", tone === "warning" ? "text-warning" : "text-info")}>
        {icon}
        <span className={heading ? "sr-only" : "ml-1.5 text-xs font-medium"}>{label}</span>
      </span>
    );
    return (
      // A toast rising off the composer rises past this card too, never onto its Allow and Deny (PRO-386).
      // Its ground is the popover's, which glass mode never veils: --card turns near-transparent there, and a card
      // drawn over the transcript let the reply's words show through its own (#1293).
      <div
        ref={ref}
        tabIndex={-1}
        data-ask-card
        onKeyDown={onKeyDown}
        className="animate-fade-in overflow-hidden rounded-[16px] border border-border-control bg-popover shadow-elevated outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        {heading ? (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-2 px-4 pb-2 pt-3.5" data-testid="ask-header">
              {labelText}
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-semibold leading-snug text-foreground">{heading}</div>
              {badge}
              {meta && <span className="ml-auto min-w-0 shrink truncate pl-2 text-xs text-faint" title={meta} data-testid="ask-meta">{meta}</span>}
            </div>
            <div className="empty:hidden">{children}</div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 px-4 pt-3">
              {labelText}
              {badge}
            </div>
            <div className="px-4 pb-3.5 pt-2">{children}</div>
          </>
        )}
        <div className="flex flex-wrap items-center gap-1.5 px-4 pb-3.5 pt-2">
          {aside && <div className="mr-auto flex items-center gap-1.5">{aside}</div>}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5" data-ask-actions>{actions}</div>
        </div>
        {warningNote && (
          <p
            role="status"
            data-testid="expired-decision-note"
            className="flex items-center gap-1.5 border-t border-warning/30 px-4 py-2 text-xs text-foreground"
          >
            <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
            <span>{warningNote}</span>
          </p>
        )}
        {note && <p className="border-t border-border-subtle px-4 py-2 text-xs text-muted-foreground" data-testid="answer-blocked">{note}</p>}
      </div>
    );
  },
);

/** The Return hint on a request's default action. */
function EnterKey() {
  return <Kbd className="ml-1 h-4 min-w-4 bg-transparent px-0 text-2xs text-current opacity-60">⏎</Kbd>;
}

/** The option a request's Escape / Backspace answers: its first deny. */
export function denyOption(ask: Pick<PendingAsk, "options">) {
  return ask.options?.find((o) => o.kind === "deny") ?? null;
}

/**
 * The options in the order the bar shows them, the primary last where the
 * eye ends: Deny first, then the rest as the harness lists them, then the
 * first option (the one Return answers).
 */
function barOrder<T extends { kind: string }>(options: T[]): { option: T; primary: boolean }[] {
  const tagged = options.map((option, i) => ({ option, primary: i === 0 }));
  return [
    ...tagged.filter((t) => t.option.kind === "deny" && !t.primary),
    ...tagged.filter((t) => t.option.kind !== "deny" && !t.primary),
    ...tagged.filter((t) => t.primary),
  ];
}

function optionLabel(o: NonNullable<PendingAsk["options"]>[number]): string {
  if (o.kind === "deny") return "Deny";
  if (o.kind === "allow_once") return "Allow";
  if (o.kind === "allow_always") return o.label || "Always allow";
  if (o.kind === "allow_session") return o.label || "Allow for this session";
  return o.label || "Change permission mode";
}

export function PermissionCard({
  ask,
  onAnswer,
  busy,
  blockedReason = null,
  expiredNote = null,
  showDetail = true,
  aside,
  meta = null,
  takesKeys = false,
}: {
  ask: PendingAsk;
  onAnswer: (optionId: string) => void;
  busy?: boolean;
  /**
   * Why this reader may not answer at all (a shared workspace's non-approver).
   * Every option is then plainly off: none keeps the accent that says "press
   * me", and the reason is written under them.
   */
  blockedReason?: string | null;
  /** Non-blocking warning when a previous answer expired before reaching the workspace (S10). */
  expiredNote?: string | null;
  /** Show what is asked for: an edit as its diff, anything else quoted (the command, file or tool). */
  showDetail?: boolean;
  /** At the start of the action bar, such as stopping the session; by default, that the agent waits. */
  aside?: ReactNode;
  /** At the end of the header: the session's permission mode and project, as "Ask every time · tx-review-lab". */
  meta?: string | null;
  /** The card's view has the keys: Backspace/Escape denies, Cmd+Enter picks the second option, Enter approves when focused. */
  takesKeys?: boolean;
}) {
  // An edit is shown as what it changes; anything else, or an edit that cannot be read exactly, as asked.
  const files = useMemo(() => (showDetail ? approvalFiles(ask.toolName, ask.input) : null), [showDetail, ask.toolName, ask.input]);
  const detail = showDetail && !files ? askDetail(ask) : null;
  // A command's own working directory, where it says one: the session's is the project the header names.
  const workdir = showDetail ? field(ask.input, "workdir", "cwd") : null;
  // Why the card is up, in the app's words: in bypass mode, Claude Code's own safety check (#775). Never the agent's.
  const why = ask.reason?.trim() || null;
  // What the agent says of the call: what the command does, or why it wants it. Labelled as the agent's, so it is not read as why the card is up.
  const agentNote = showDetail ? askAgentNote(ask) : null;
  const note = showDetail && !agentNote ? ask.description?.trim() || null : null;
  const blocked = !!blockedReason;
  const ordered = useMemo(() => barOrder(ask.options ?? []), [ask.options]);
  const primaryOption = ordered.find((t) => t.primary)?.option ?? null;
  const secondOption = ordered.find((t) => !t.primary && t.option.kind !== "deny")?.option ?? null;
  const deny = denyOption(ask);
  const escKeys = useShortcutKeycaps()("session.interrupt");
  const secondHint = bindingText("mod+enter");
  const ref = useRef<HTMLDivElement>(null);
  const meantForCard = useMeantForCard(takesKeys, busy);

  useEffect(() => {
    // Focus the card container rather than the affirmative Allow button so an
    // unintended Enter/Space never approves an uninspected action.
    const card = ref.current;
    if (!card) return;
    const primary = card.querySelector<HTMLButtonElement>("[data-ask-actions] button[data-primary]");
    if (!typingElsewhere(card)) card.focus({ preventScroll: true });
    revealInOwnScroller(primary ?? card);
  }, []);

  // Escape denies, ahead of the interrupt it otherwise is: the turn is held on this card anyway.
  const denyKey = useCallback((event: KeyboardEvent) => {
    if (!deny || busy || blocked || hasEscapeOverlay() || inVnc(document.activeElement) || document.activeElement?.closest(".editor-pane")) return false;
    // Taken all the same: passed on, a held Escape would stop the turn, and the request with it.
    if (event.repeat) return true;
    onAnswer(deny.id);
    return true;
  }, [deny, busy, blocked, onAnswer]);
  useShortcut("session.interrupt", denyKey, { enabled: takesKeys && !!deny && !blocked, priority: 1 });

  // Backspace denies and Cmd+Enter chooses the second option when the view owns keys and the user isn't typing in a field.
  useEffect(() => {
    if (!takesKeys || busy || blocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasEscapeOverlay()) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && (isEditable(target) || inTerminal(target) || inVnc(target) || target.closest(".editor-pane"))) return;
      if (!meantForCard(event)) return;
      if (event.key === "Backspace" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && deny) {
        event.preventDefault();
        event.stopPropagation();
        onAnswer(deny.id);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "Enter" && secondOption) {
        event.preventDefault();
        event.stopPropagation();
        onAnswer(secondOption.id);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [takesKeys, busy, blocked, deny, secondOption, onAnswer, meantForCard]);

  const verb = verbFor(ask.toolName ?? "", files?.length);
  const subagentLabel = ask.agentType?.trim() || ask.agentId?.trim() || null;

  if (isCloudBrowserAsk(ask)) return <CloudBrowserCard ask={ask} onAnswer={onAnswer} busy={busy} blockedReason={blockedReason} expiredNote={expiredNote} aside={aside} cardRef={ref} takesKeys={takesKeys} escKeys={escKeys} />;
  return (
    <AskShell
      ref={ref}
      icon={<ShieldAlert className="size-3.5" />}
      label="Approval"
      tone="warning"
      heading={
        <>
          <span data-testid="permission-title">{askQuestion(verb)}</span>
          {files && files.length > 1 && <Counts added={files.reduce((n, f) => n + f.added, 0)} removed={files.reduce((n, f) => n + f.removed, 0)} className="font-normal" />}
        </>
      }
      badge={
        subagentLabel ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-veil-strong px-1.5 py-0.5 text-2xs text-muted-foreground"
            data-testid="permission-subagent-badge"
          >
            <Users className="size-3 text-thinking" />
            <span className="font-medium text-foreground/80">Subagent</span>
            <span className="text-faint">from {subagentLabel}</span>
          </span>
        ) : null
      }
      meta={meta}
      aside={aside}
      warningNote={expiredNote}
      note={blocked ? blockedReason : null}
      onKeyDown={(event) => {
        if (!takesKeys || busy || blocked || !primaryOption) return;
        if (event.target === ref.current && event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && meantForCard(event)) {
          event.preventDefault();
          onAnswer(primaryOption.id);
        }
      }}
      actions={ordered.map(({ option: o, primary }) => {
        const isSecond = secondOption?.id === o.id;
        const isDeny = o.kind === "deny" && !primary && o.id === deny?.id;
        return (
          <Button
            key={o.id}
            size="sm"
            // Blocked: the same quiet outline for every option, so Allow reads as off as Deny does.
            variant={blocked || o.kind === "deny" ? "ghost" : primary ? "accent" : "outline"}
            disabled={busy || blocked}
            title={blockedReason ?? undefined}
            onClick={() => onAnswer(o.id)}
            data-primary={primary || undefined}
            className={cn((blocked || o.kind === "deny") && "text-muted-foreground")}
          >
            {optionLabel(o)}
            {/* Return answers nothing for someone who may not answer. */}
            {primary && !blocked && <EnterKey />}
            {isSecond && !blocked && takesKeys && (
              <Kbd className="ml-1 h-4 min-w-4 bg-transparent px-0 text-2xs text-current opacity-60">{secondHint}</Kbd>
            )}
            {isDeny && !blocked && takesKeys && (
              <Kbd className="ml-1 h-4 min-w-4 bg-transparent px-0 text-2xs text-current opacity-60">⌫</Kbd>
            )}
          </Button>
        );
      })}
    >
      {why && <p className="whitespace-pre-wrap break-words px-4 py-2.5 text-xs leading-relaxed text-foreground/80" data-testid="permission-reason">{why}</p>}
      {files && <ApprovalDiff files={files} cwd={workdir ?? ask.cwd ?? undefined} />}
      {(detail || workdir || agentNote || note) && (
        <div className="space-y-2 px-4 py-2.5">
          {detail && (
            <pre className="max-h-60 max-w-full overflow-auto scrollbar-thin whitespace-pre-wrap rounded-[10px] bg-well px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]" data-testid="permission-detail"><code>{detail}</code></pre>
          )}
          {workdir && <p className="break-words text-xs text-muted-foreground">Working directory: <code>{workdir}</code></p>}
          {agentNote && (
            <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground" data-testid="permission-agent-note">
              <span className="font-medium text-foreground/70">Agent:</span> <span>{agentNote}</span>
            </p>
          )}
          {note && <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{note}</p>}
        </div>
      )}
    </AskShell>
  );
}

/**
 * The one card a browser session on the cloud desktop asks for (PRO-209).
 * The runtime asks only in tabs that ask first, once per browser session.
 */
function CloudBrowserCard({ ask, onAnswer, busy, blockedReason, expiredNote, aside, cardRef, takesKeys, escKeys }: {
  ask: PendingAsk;
  onAnswer: (optionId: string) => void;
  busy?: boolean;
  blockedReason: string | null;
  expiredNote: string | null;
  aside?: ReactNode;
  cardRef: RefObject<HTMLDivElement | null>;
  takesKeys: boolean;
  escKeys: string[];
}) {
  const { url, plan, agent } = cloudBrowserAskDetail(ask);
  const meantForCard = useMeantForCard(takesKeys, busy);
  const blocked = !!blockedReason;
  const deny = denyOption(ask);
  const options = barOrder(ask.options ?? []);
  const primaryOption = options.find((t) => t.primary)?.option ?? null;
  const render = ({ option: o, primary }: (typeof options)[number]) => (
    <Button key={o.id} size="sm" variant={blocked || o.kind === "deny" ? "ghost" : primary ? "accent" : "outline"}
      disabled={busy || blocked} title={blockedReason ?? undefined} onClick={() => onAnswer(o.id)} data-primary={primary || undefined}
      className={cn((blocked || o.kind === "deny") && "text-muted-foreground")}>
      {o.kind === "deny" ? "Deny" : "Allow for this browser session"}
      {primary && !blocked && <EnterKey />}
      {o.kind === "deny" && !primary && !blocked && takesKeys && o.id === deny?.id && escKeys.length > 0 && (
        <Kbd className="ml-1.5 h-4 min-w-4 px-1 text-2xs lowercase text-current">{joinKeycaps(escKeys)}</Kbd>
      )}
    </Button>
  );
  const denyButtons = options.filter(({ option }) => option.kind === "deny").map(render);
  const nonDenyButtons = options.filter(({ option }) => option.kind !== "deny").map(render);
  return (
    <AskShell
      ref={cardRef}
      icon={<ShieldAlert className="size-3.5" />}
      label="Approval"
      tone="warning"
      heading={<>
        <span data-testid="permission-title">Use the browser on the cloud desktop?</span>
        <span className="ml-auto flex shrink-0 items-center gap-1 rounded-md bg-veil-strong px-1.5 py-0.5 text-2xs font-normal text-muted-foreground" data-testid="ask-meta">
          <Monitor className="size-3" aria-hidden /> Cloud browser
        </span>
      </>}
      // Deny stands apart on the left, composed alongside any RecoveryBanner aside (e.g. Stop).
      aside={aside || denyButtons.length > 0 ? <>{aside}{denyButtons}</> : undefined}
      warningNote={expiredNote}
      note={blocked ? blockedReason : null}
      onKeyDown={(event) => {
        if (!takesKeys || busy || blocked || !primaryOption) return;
        if (event.target === cardRef.current && event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && meantForCard(event)) {
          event.preventDefault();
          onAnswer(primaryOption.id);
        }
      }}
      actions={<>
        <Button key="open-desktop" size="sm" variant="outline" onClick={() => openCloudDesktop({ sideBySide: true })}><Monitor /> Open Desktop tab</Button>
        {nonDenyButtons}
      </>}
    >
      <div className="space-y-2 px-4 py-2.5 text-xs" data-testid="cloud-browser-ask">
        <p className="tx-quiet flex min-w-0 flex-wrap items-center gap-x-1.5 rounded-md px-2.5 py-1.5 text-muted-foreground">
          <Globe className="size-3.5 shrink-0" aria-hidden />
          <span className="text-foreground">Chrome on the cloud desktop</span>
          {url && <><span>· starts at</span><code className="min-w-0 max-w-full truncate font-mono text-foreground">{url}</code></>}
        </p>
        <p className="leading-relaxed text-muted-foreground">
          {agent} and its sub-agents in this tab can open pages, click and type in a new tab until it closes this browser session. It uses the desktop’s Chrome, with any sites signed in there. One approval covers the whole session; a new session asks again. You and anyone watching see every step in the Desktop tab, and can take control there.
        </p>
        {plan && <p className="whitespace-pre-wrap break-words text-muted-foreground" data-testid="cloud-browser-plan">Plan: {plan}</p>}
      </div>
    </AskShell>
  );
}

/** What the card asks, as a question: "Run a command?" */
export function askQuestion(verb: string): string {
  return `${verb.charAt(0).toUpperCase()}${verb.slice(1)}?`;
}

/** `files`: how many files an edit the card shows as a diff touches. */
export function verbFor(tool: string, files?: number): string {
  switch (tool) {
    case "Bash":
    case "shell":
    case "shell_command":
    case "exec_command":
    case "functions.exec_command":
    case "functions.shell_command":
      return "run a command";
    case "BashOutput":
      return "read command output";
    case "apply_patch":
      return files === 1 ? "edit a file" : files ? `edit ${files} files` : "edit files";
    case "Edit":
    case "MultiEdit":
      return "edit a file";
    case "NotebookEdit":
      return "edit a notebook";
    case "Write":
    case "write_file":
    case "create_file":
      return "write a file";
    case "Read":
    case "read_file":
    case "NotebookRead":
      return "read a file";
    case "Glob":
    case "Grep":
    case "file_search":
    case "grep":
    case "glob":
      return "search files";
    case "LS":
      return "list files";
    case "WebFetch":
      return "fetch a URL";
    case "WebSearch":
    case "web_search":
      return "search the web";
    case "Task":
    case "Agent":
    case "spawn_agent":
      return "delegate to a subagent";
    case "SendMessage":
      return "send a message to an agent";
    case "Skill":
      return "run a skill";
    case "ScheduleWakeup":
      return "schedule a wakeup";
    case "ExitPlanMode":
      return "exit plan mode";
    case "TodoWrite":
      return "update the todo list";
    default:
      return tool.startsWith("mcp__") ? `use ${tool.replace(/^mcp__/, "").replace(/__/g, " · ")}` : tool ? `use ${tool}` : "run a tool";
  }
}

/**
 * Collapsed one-line state for an answered or expired approval/question request in the transcript (04.07).
 */
export function AnsweredAskRow({
  item,
  linkContext,
}: {
  item: Extract<WorkItem, { kind: "decision" }>;
  linkContext?: ChatLinkContext;
}) {
  const lapsed = !!item.lapsed || /^lapsed$/i.test(item.label.trim());
  const label = lapsed ? "Not answered in time" : item.label;
  return (
    <div
      className={cn(
        "tx-quiet my-1.5 flex min-w-0 items-center gap-2 rounded-control px-3 py-1.5 text-xs",
        lapsed ? "text-faint" : item.allowed ? "text-muted-foreground" : "text-destructive/85",
      )}
      data-testid="answered-ask"
    >
      {lapsed ? (
        <Clock className="size-3.5 shrink-0 text-faint" aria-hidden />
      ) : item.allowed ? (
        <Check className="size-3.5 shrink-0 text-add" aria-hidden />
      ) : (
        <X className="size-3.5 shrink-0 text-destructive" aria-hidden />
      )}
      <span className="shrink-0 font-medium">{label}</span>
      {item.detail && (
        <span className="min-w-0 truncate font-mono text-2xs text-faint" title={item.detail}>
          <LinkedText text={item.detail} context={linkContext} />
        </span>
      )}
    </div>
  );
}

/**
 * AskUserQuestion as a calm, multi-step keyboard-driven card. Choices are kept
 * by position (question index → the indices of its chosen options), so a label
 * holding ", ", or two equal labels or questions, stay distinct. Only Answer
 * turns them into the agent's format: keyed by question text, labels joined
 * with ", ".
 */
export function QuestionCard({
  ask,
  onAnswer,
  onCancel,
  busy,
  blockedReason = null,
  expiredNote = null,
  aside,
  takesKeys = true,
  sendError = null,
}: {
  ask: PendingAsk;
  onAnswer: (answers: Record<string, string>) => void | Promise<void>;
  /** Stop the waiting agent's turn (`Stop ⇧⌘⌫`). */
  onCancel?: () => void;
  busy?: boolean;
  /** Why this reader may not answer (see PermissionCard): Answer and Skip are plainly off, with the reason. */
  blockedReason?: string | null;
  /** Non-blocking warning when a previous answer expired before reaching the workspace (S10). */
  expiredNote?: string | null;
  /** At the start of the action bar, such as stopping the session. */
  aside?: ReactNode;
  /** Whether keyboard shortcuts (1–9, 0, ←/→, Enter, ⇧⌘⌫) are active on this card. */
  takesKeys?: boolean;
  /** External send failure message, if tracked by parent. */
  sendError?: string | null;
}) {
  const blocked = !!blockedReason;
  const questions = ask.questions ?? [];
  /** Currently active question index. */
  const [activeTab, setActiveTab] = useState(0);
  /** Whether the card body is collapsed into a compact header bar to peek at the transcript behind it. */
  const [collapsed, setCollapsed] = useState(false);
  /** Per question index, the chosen option indices, in the order they were picked. */
  const [chosen, setChosen] = useState<QuestionChoices>({});
  /** Per question index, the typed answer. */
  const [free, setFree] = useState<Record<number, string>>({});
  /** Per question index, whether a secret free-text input is revealed. */
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});
  /** Whether the last submit attempt failed and can be retried. */
  const [failedAnswers, setFailedAnswers] = useState<Record<string, string> | null>(null);
  const [retrying, setRetrying] = useState(false);

  const textProps = usePromptTextProps();
  const cardRef = useRef<HTMLDivElement>(null);
  const freeInputRef = useRef<HTMLInputElement>(null);

  const clampedTab = questions.length > 0 ? Math.min(activeTab, questions.length - 1) : 0;
  const activeQuestion = questions[clampedTab];
  const hasMultiple = questions.length > 1;
  const hasNext = hasMultiple && clampedTab < questions.length - 1;
  const disabled = !!busy || blocked || retrying;
  const cancelHint = bindingText("mod+shift+backspace");

  const answeredCount = useMemo(
    () =>
      questions.reduce(
        (count, _, qi) => count + ((chosen[qi]?.length ?? 0) > 0 || !!free[qi]?.trim() ? 1 : 0),
        0,
      ),
    [questions, chosen, free],
  );
  const activeAnswered = (chosen[clampedTab]?.length ?? 0) > 0 || !!free[clampedTab]?.trim();
  // Nothing chosen anywhere: Answer would send an empty set, which is what Skip is for.
  const nothingToSend = answeredCount === 0;
  const primaryDisabled = disabled || (!hasNext && nothingToSend);
  const primaryHint = blockedReason ?? (!hasNext && nothingToSend ? "Choose an option or Skip" : undefined);
  const activeHeader = activeQuestion?.header?.trim() || null;

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    if (!typingElsewhere(card)) card.focus({ preventScroll: true });
    revealInOwnScroller(card);
  }, []);

  const toggle = useCallback(
    (question: number, option: number, multi: boolean) => {
      if (disabled) return;
      setFailedAnswers(null);
      setChosen((c) => toggleQuestionChoice(c, question, option, multi));
    },
    [disabled],
  );

  // The phone's card sends the same (`questionAnswers`), so the agent reads one format from either device.
  const dispatchAnswers = useCallback(
    async (answers: Record<string, string>) => {
      if (disabled) return;
      setFailedAnswers(null);
      setRetrying(true);
      try {
        await onAnswer(answers);
      } catch {
        setFailedAnswers(answers);
      } finally {
        setRetrying(false);
      }
    },
    [disabled, onAnswer],
  );

  const submit = useCallback(() => {
    if (disabled || nothingToSend) return;
    void dispatchAnswers(questionAnswers(questions, chosen, free));
  }, [disabled, nothingToSend, dispatchAnswers, questions, chosen, free]);

  const advanceOrSubmit = useCallback(() => {
    if (disabled) return;
    if (hasNext) {
      setActiveTab((t) => Math.min(t + 1, questions.length - 1));
      if (document.activeElement === freeInputRef.current) {
        cardRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    submit();
  }, [disabled, hasNext, questions.length, submit]);

  // Keyboard shortcuts: ←/→ switch questions, 1–9 pick options (or N+1 focuses Other), 0 focuses Other, Enter advances/submits, ⇧⌘⌫ cancels agent.
  useEffect(() => {
    if (!takesKeys || disabled || !activeQuestion) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasEscapeOverlay()) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && (inTerminal(target) || inVnc(target))) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key === "Backspace" && onCancel) {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }
      if (target && (isEditable(target) || target.closest(".editor-pane"))) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (hasMultiple && event.key === "ArrowLeft") {
        event.preventDefault();
        setActiveTab((t) => (t - 1 + questions.length) % questions.length);
        return;
      }
      if (hasMultiple && event.key === "ArrowRight") {
        event.preventDefault();
        setActiveTab((t) => (t + 1) % questions.length);
        return;
      }
      if (collapsed) return;
      if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (idx < activeQuestion.options.length) {
          event.preventDefault();
          toggle(clampedTab, idx, activeQuestion.multiSelect);
        } else if (activeQuestion.freeText && idx === activeQuestion.options.length) {
          event.preventDefault();
          freeInputRef.current?.focus();
        }
        return;
      }
      if (event.key === "0" && activeQuestion.freeText) {
        event.preventDefault();
        freeInputRef.current?.focus();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        if (typingElsewhere(cardRef.current)) return;
        if (target && target.closest("button, a")) return;
        event.preventDefault();
        // One press, one step: held, it would run through every question and send.
        if (event.repeat) return;
        advanceOrSubmit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [takesKeys, disabled, activeQuestion, hasMultiple, questions.length, collapsed, clampedTab, toggle, onCancel, advanceOrSubmit]);

  const showError = failedAnswers !== null || !!sendError;
  const picked = chosen[clampedTab] ?? [];
  const secret = activeQuestion ? isSecretQuestion(activeQuestion) : false;
  const otherValue = free[clampedTab] ?? "";
  const hasOtherValue = otherValue.trim().length > 0;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled) return;
        advanceOrSubmit();
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        data-ask-card
        data-collapsed={collapsed ? "true" : "false"}
        className="animate-fade-in overflow-hidden rounded-2xl border border-border-control bg-popover shadow-elevated outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <div
          className={cn(
            "flex items-start gap-3 px-4 pt-3.5",
            collapsed ? "pb-3.5" : "pb-2",
          )}
          data-testid="question-header"
        >
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center text-muted-foreground" aria-hidden>
            <QuestionCircle className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            {activeQuestion && (
              <>
                <div
                  className={cn(
                    "break-words text-sm font-medium leading-snug text-foreground",
                    collapsed && "truncate",
                  )}
                  data-testid="question-prompt"
                >
                  <LinkedText text={activeQuestion.question} />
                </div>
                {!collapsed && (activeQuestion.multiSelect || (hasMultiple && activeHeader)) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {activeQuestion.multiSelect && (
                      <span
                        className="inline-flex items-center rounded-md bg-veil-raised px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                        data-testid="question-multi-select"
                      >
                        Multi-select
                      </span>
                    )}
                    {hasMultiple && activeHeader && !activeQuestion.multiSelect && (
                      <span
                        className="inline-flex items-center rounded-md bg-veil-raised px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                        data-testid="question-header-chip"
                      >
                        {activeHeader}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5 pl-2">
            {hasMultiple && (
              <div
                className="mr-0.5 inline-flex items-center gap-0.5"
                role="group"
                aria-label="Question navigation"
              >
                <button
                  type="button"
                  aria-label="Previous question"
                  data-testid="question-prev"
                  disabled={clampedTab <= 0}
                  onClick={() => setActiveTab((t) => Math.max(0, t - 1))}
                  title="Previous question (←)"
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <ArrowLeft className="size-3.5" />
                </button>
                <span
                  data-testid="question-stepper"
                  title={`${activeHeader ? `${activeHeader} · ` : ""}${answeredCount} of ${questions.length} answered`}
                  aria-label={`Question ${clampedTab + 1} of ${questions.length}${activeHeader ? `: ${activeHeader}` : ""}, ${answeredCount} answered`}
                  className="inline-flex items-center gap-1 px-1 text-xs font-medium tabular-nums text-muted-foreground select-none"
                >
                  <span>{clampedTab + 1}/{questions.length}</span>
                  {activeAnswered && (
                    <span
                      className="size-1.5 rounded-full bg-accent"
                      aria-hidden
                      data-testid="question-step-answered"
                    />
                  )}
                </span>
                <button
                  type="button"
                  aria-label="Next question"
                  data-testid="question-next"
                  disabled={clampedTab >= questions.length - 1}
                  onClick={() => setActiveTab((t) => Math.min(questions.length - 1, t + 1))}
                  title="Next question (→)"
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-35 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
            )}
            <button
              type="button"
              aria-label={collapsed ? "Expand question" : "Collapse question"}
              aria-expanded={!collapsed}
              data-testid="question-collapse"
              title={collapsed ? "Expand question" : "Collapse question"}
              onClick={() => setCollapsed((c) => !c)}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {collapsed ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </button>
            {onCancel && (
              <button
                type="button"
                disabled={busy}
                aria-label="Stop"
                data-testid="question-cancel-agent"
                title={takesKeys ? `Stop (${cancelHint})` : "Stop"}
                onClick={onCancel}
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-40 outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>

        {!collapsed && (
          <div className="px-1.5 pb-1" data-testid="question-body">
            {activeQuestion && (
              <div key={clampedTab} className="flex flex-col gap-0.5">
                {activeQuestion.options.map((o, oi) => {
                  const on = picked.includes(oi);
                  return (
                    <div
                      key={oi}
                      data-question-option={oi}
                      data-selected={on ? "true" : "false"}
                      onClick={() => {
                        toggle(clampedTab, oi, activeQuestion.multiSelect);
                        cardRef.current?.focus({ preventScroll: true });
                      }}
                      className={cn(
                        "group flex min-w-0 items-start gap-3 rounded-xl px-2.5 py-2 text-left transition-colors",
                        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                        on
                          ? "bg-accent/12 text-foreground ring-1 ring-inset ring-accent/30"
                          : "hover:bg-surface-hover",
                      )}
                    >
                      {/* The choice control itself: links inside label/description stay outside this button. */}
                      <button
                        type="button"
                        data-choice
                        disabled={disabled}
                        aria-label={o.label}
                        aria-pressed={on}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggle(clampedTab, oi, activeQuestion.multiSelect);
                        }}
                        className={cn(
                          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-2xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          on
                            ? "bg-accent text-accent-foreground"
                            : "bg-veil-raised text-muted-foreground group-hover:bg-veil-strong group-hover:text-foreground",
                        )}
                      >
                        <span aria-hidden>{oi + 1}</span>
                      </button>
                      <span className="min-w-0 flex-1 break-words">
                        <span className="block text-sm leading-snug text-foreground">
                          <LinkedText text={o.label} />
                        </span>
                        {o.description && (
                          <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                            <LinkedText text={o.description} />
                          </span>
                        )}
                      </span>
                      <span
                        aria-hidden
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center text-accent transition-opacity",
                          on ? "opacity-100" : "opacity-0",
                        )}
                      >
                        {activeQuestion.multiSelect ? (
                          <Check className="size-3.5" strokeWidth={2.5} />
                        ) : (
                          <span className="size-2 rounded-full bg-accent" />
                        )}
                      </span>
                    </div>
                  );
                })}

                {activeQuestion.freeText && (
                  <div
                    data-question-other
                    onClick={() => {
                      if (!disabled) freeInputRef.current?.focus();
                    }}
                    className={cn(
                      "group flex items-center gap-3 rounded-xl px-2.5 py-2 transition-colors",
                      disabled ? "cursor-not-allowed opacity-60" : "cursor-text",
                      hasOtherValue
                        ? "bg-accent/12 ring-1 ring-inset ring-accent/30"
                        : "hover:bg-surface-hover focus-within:bg-surface-hover focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/40",
                    )}
                  >
                    <span
                      aria-hidden
                      data-testid="question-other-number"
                      className={cn(
                        "flex size-5 shrink-0 items-center justify-center rounded-md text-2xs font-medium tabular-nums transition-colors",
                        hasOtherValue
                          ? "bg-accent text-accent-foreground"
                          : "bg-veil-raised text-muted-foreground group-hover:bg-veil-strong group-hover:text-foreground",
                      )}
                    >
                      {activeQuestion.options.length + 1}
                    </span>
                    <input
                      ref={freeInputRef}
                      {...(secret ? { spellCheck: false, autoComplete: "off" } : textProps)}
                      type={secret && !revealed[clampedTab] ? "password" : "text"}
                      disabled={disabled}
                      aria-label={`Custom answer for: ${activeQuestion.question}`}
                      value={otherValue}
                      onChange={(e) => {
                        setFailedAnswers(null);
                        setFree((f) => ({ ...f, [clampedTab]: e.target.value }));
                      }}
                      placeholder={secret ? "Other… (masked)" : "Other (write your answer)"}
                      className="h-5 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-faint disabled:cursor-not-allowed disabled:opacity-60"
                    />
                    {secret && (
                      <button
                        type="button"
                        disabled={disabled}
                        aria-label={revealed[clampedTab] ? "Hide secret answer" : "Show secret answer"}
                        onClick={(e) => {
                          e.stopPropagation();
                          setRevealed((r) => ({ ...r, [clampedTab]: !r[clampedTab] }));
                        }}
                        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                        data-testid="secret-toggle"
                      >
                        {revealed[clampedTab] ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {showError && (
              <div
                role="alert"
                className="mx-2.5 mt-2 flex flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-xs text-destructive bg-destructive/8"
                data-testid="question-send-error"
              >
                <CircleAlert className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1">{sendError || "Couldn't send your answers. Try again."}</span>
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  disabled={disabled}
                  onClick={() => void dispatchAnswers(failedAnswers ?? questionAnswers(questions, chosen, free))}
                  data-testid="question-retry"
                >
                  <RotateCcw className="size-3" />
                  Retry
                </Button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 px-2.5 pb-2.5 pt-2.5">
              {aside && <div className="mr-auto flex items-center gap-1.5">{aside}</div>}
              <div className="ml-auto flex flex-wrap items-center justify-end gap-2" data-ask-actions>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  disabled={disabled}
                  title={blockedReason ?? undefined}
                  onClick={() => void dispatchAnswers({})}
                  className="text-muted-foreground"
                >
                  Skip
                </Button>
                <Button
                  size="sm"
                  variant={blocked ? "outline" : "accent"}
                  type="submit"
                  disabled={primaryDisabled}
                  title={primaryHint}
                  data-testid="question-primary-action"
                  className={cn("rounded-[6px] px-3.5", blocked && "text-muted-foreground")}
                >
                  {hasNext ? "Continue" : "Answer"}
                  {!blocked && <Return className="size-3 opacity-80" aria-hidden />}
                </Button>
              </div>
            </div>

            {expiredNote && (
              <p
                role="status"
                data-testid="expired-decision-note"
                className="flex items-center gap-1.5 border-t border-warning/30 px-3 py-2 text-xs text-foreground"
              >
                <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
                <span>{expiredNote}</span>
              </p>
            )}

            {blocked && (
              <p
                className="border-t border-border-subtle px-2.5 py-2 text-xs text-muted-foreground"
                data-testid="answer-blocked"
              >
                {blockedReason}
              </p>
            )}
          </div>
        )}
      </div>
    </form>
  );
}

/**
 * A question the agent's CLI drew in its own terminal and is stopped on
 * (PRO-460), such as Claude Code's "We recommend compacting earlier": no hook
 * reports it, so the app read it off the screen. Its options are answered
 * with the keys the CLI's hint names; one that could not be read only sends
 * the reader to the terminal.
 */
export function TerminalPromptCard({
  prompt,
  agent,
  onAnswer,
  onOpenTerminal,
  busy,
  blockedReason = null,
  aside,
}: {
  prompt: ScreenPrompt;
  /** The agent's name, as the header calls it. */
  agent: string;
  /** Answer with an option's index, or null for what Escape does. Absent where the chat cannot type into the terminal. */
  onAnswer?: (choice: number | null) => void;
  onOpenTerminal?: () => void;
  busy?: boolean;
  blockedReason?: string | null;
  aside?: ReactNode;
}) {
  const readable = prompt.options.length > 0;
  const [chosen, setChosen] = useState<number>(prompt.selected ?? 0);
  // A new question, or the pointer moved in the terminal: start from where the CLI is.
  useEffect(() => setChosen(prompt.selected ?? 0), [prompt.id, prompt.selected]);
  const blocked = !!blockedReason;
  const answering = !!onAnswer && readable;
  const open = onOpenTerminal && (
    <Button size="sm" variant={readable ? "ghost" : "accent"} type="button" disabled={busy} onClick={onOpenTerminal} className={cn(readable && "text-muted-foreground")}>
      Open terminal
    </Button>
  );
  const actions = (
    <>
      {open}
      {answering && prompt.dismiss && (
        <Button size="sm" variant="ghost" type="button" disabled={busy || blocked} title={blockedReason ?? "Escape, in the terminal"} onClick={() => onAnswer(null)} className="text-muted-foreground">
          {prompt.dismiss}
        </Button>
      )}
      {answering && (
        <Button size="sm" variant={blocked ? "outline" : "accent"} type="submit" disabled={busy || blocked} title={blockedReason ?? undefined} className={cn(blocked && "text-muted-foreground")}>
          Choose {!blocked && <EnterKey />}
        </Button>
      )}
    </>
  );
  const heading = prompt.title ?? (readable ? `${agent} is asking in its terminal` : `${agent} is waiting on a decision in its terminal`);
  return (
    <form
      data-testid="terminal-prompt"
      onSubmit={(e) => {
        e.preventDefault();
        if (answering && !busy && !blocked) onAnswer(chosen);
      }}
    >
      <AskShell icon={<SquareTerminal className="size-3.5" />} label="In the terminal" tone="info" aside={aside} note={answering && blocked ? blockedReason : null} actions={actions} heading={<span>{heading}</span>}>
        <div className="space-y-3 px-4 py-3">
          {!readable && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              It stopped on a prompt of its own that TerminalX cannot show here. Open the terminal view to read it and answer there.
            </p>
          )}
          {prompt.text?.split("\n\n").map((paragraph, i) => (
            <p key={i} className="text-xs leading-relaxed text-muted-foreground"><LinkedText text={paragraph} /></p>
          ))}
          {readable && (
            <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={prompt.title ?? "Options"}>
              {prompt.options.map((option, i) => {
                const on = chosen === i;
                return (
                  <button
                    key={i}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={!answering}
                    onClick={() => setChosen(i)}
                    className={cn(
                      "group flex items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                      answering ? "cursor-pointer" : "cursor-default",
                      on
                        ? "bg-accent/12 ring-1 ring-inset ring-accent/35"
                        : "ring-1 ring-inset ring-border-subtle enabled:hover:bg-surface-hover",
                    )}
                  >
                    <span className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border", on ? "border-accent bg-accent" : "border-muted-foreground/50")}>
                      {on && <span className="size-1.5 rounded-full bg-accent-foreground" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-xs font-medium leading-5 text-foreground">{option.label}</span>
                      {option.description && <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{option.description}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {readable && !onAnswer && <p className="text-xs text-muted-foreground">Answer it in the terminal view.</p>}
          {readable && prompt.hint && <p className="text-xs text-faint" data-testid="terminal-prompt-hint">In the terminal: {prompt.hint}</p>}
        </div>
      </AskShell>
    </form>
  );
}
