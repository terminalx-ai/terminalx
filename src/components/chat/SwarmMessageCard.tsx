import { useState, type ReactNode } from "react";
import { swarmLaunchGoal } from "@terminalx/portable/transcript";
import { Check, ChevronRight, CodeSimple, Cpu, FolderGit2, MessageSquare, RefreshCw, Server, Users } from "@/icons";
import { cn } from "@/lib/cn";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { deriveSwarmTitle, parseSwarmCommand } from "@/lib/swarmCommand";
import { ChatLink } from "./ChatLink";
import { LinkedText } from "./LinkedText";

export interface ParsedSwarmLaunch {
  kind: "launch";
  swarmId: string;
  title: string;
  goal: string;
  swarmHref: string;
  workerCount?: string;
  workerModel?: string;
  coordinatorModel?: string;
  workspaceMode?: string;
  machineTarget?: string;
  rawPayload: string;
}

export interface ParsedSwarmWorkerAssignment {
  kind: "worker_assignment";
  memberName: string;
  coordinator: string;
  boardSeq?: number;
  summary: string;
  worktreePath?: string;
  rawPayload: string;
}

export interface ParsedSwarmWake {
  kind: "wake";
  throughSeq: number;
  summary: string;
  rawPayload: string;
}

export interface ParsedSwarmRelay {
  kind: "relay";
  sender?: string;
  mentions: string[];
  done: boolean;
  boardSeq?: number;
  summary: string;
  rawPayload: string;
}

export type ParsedSwarmChatMessage =
  | ParsedSwarmLaunch
  | ParsedSwarmWorkerAssignment
  | ParsedSwarmWake
  | ParsedSwarmRelay;

const COORDINATOR_LAUNCH_RE =
  /^You are `?@coordinator`? for swarm `?([a-zA-Z0-9._-]+)`?\s*\(([^)\n]+)\)\.(?:\s*\[[^\]]+\]\((terminalx:\/\/swarm\/[^)\s]+)\))?/i;

const WORKER_DISPATCH_RE =
  /^You are swarm member\s+`?@?([a-zA-Z0-9._-]+)`?\.\s*Coordinator is `?(@[a-zA-Z0-9._-]+)`?\./i;

const BOARD_ASSIGNMENT_RE =
  /^You have just started\.\s*Your assignment\s*\(recorded on the board as #(\d+)\s+for\s+@([a-zA-Z0-9._-]+)\):/i;

const WAKE_PROMPT_RE =
  /^Swarm wake through sequence\s+(\d+)\./i;

const BOARD_NOTIFY_RE =
  /^\[swarm\]\s+new board message\s+#(\d+)\b/i;

const BOARD_RELAY_RE =
  /^\[swarm(?:\s+board)?(?::[^\]]+|\s+#(\d+))?\]\s+@([a-zA-Z0-9._-]+)(?:\s*(?:->|→)\s*(@[a-zA-Z0-9._-]+))?\s*:?\s*([\s\S]+)$/i;

function summarizeBodyText(body: string, maxLength = 200): string {
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !/^Isolated worktree directory:/i.test(line));

  const first = lines[0] ?? "";
  if (!first) return "Assigned swarm task";
  if (first.length <= maxLength) return first;
  return `${first.slice(0, maxLength - 1).trimEnd()}…`;
}

function stripBackticks(value: string): string {
  return value.trim().replace(/^`+|`+$/g, "").trim();
}

function extractMentions(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s(])(@[a-zA-Z0-9._-]+)/g)) {
    found.add(match[1]);
  }
  return [...found];
}

/**
 * Parse verbose swarm launch, worker assignment, board wake, and relay payloads
 * into a concise human-readable structure so the chat stream shows a calm summary
 * card instead of dumping raw technical system instructions.
 */
export function parseSwarmChatMessage(rawText: string): ParsedSwarmChatMessage | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // 1. Coordinator launch prompt produced by `/swarm <goal>`
  const launchMatch = COORDINATOR_LAUNCH_RE.exec(trimmed);
  if (launchMatch) {
    const swarmId = launchMatch[1].trim();
    const title = launchMatch[2].trim();
    const swarmHref = launchMatch[3]?.trim() || `terminalx://swarm/${swarmId}`;

    const goal = swarmLaunchGoal(trimmed) ?? title;

    const workerCount = /^-\s*Target worker count:\s*(.+)$/m.exec(trimmed)?.[1]?.trim();
    const workerModelRaw = /^-\s*Requested worker model:\s*(.+)$/m.exec(trimmed)?.[1];
    const coordinatorModelRaw = /^-\s*Coordinator model:\s*(.+)$/m.exec(trimmed)?.[1];
    const workspaceModeRaw = /^-\s*Requested worker workspace mode:\s*(.+)$/m.exec(trimmed)?.[1];
    const machineTargetRaw = /^-\s*Requested machine target:\s*(.+)$/m.exec(trimmed)?.[1];

    return {
      kind: "launch",
      swarmId,
      title,
      goal,
      swarmHref,
      workerCount: workerCount || undefined,
      workerModel: workerModelRaw ? stripBackticks(workerModelRaw) : undefined,
      coordinatorModel: coordinatorModelRaw ? stripBackticks(coordinatorModelRaw) : undefined,
      workspaceMode: workspaceModeRaw ? stripBackticks(workspaceModeRaw) : undefined,
      machineTarget: machineTargetRaw ? stripBackticks(machineTargetRaw) : undefined,
      rawPayload: rawText,
    };
  }

  // 2. Worker assignment dispatch prompt (`worker_dispatch_prompt` from swarm host)
  const workerMatch = WORKER_DISPATCH_RE.exec(trimmed);
  if (workerMatch) {
    const memberName = workerMatch[1].trim();
    const coordinator = workerMatch[2].trim();
    const firstNewline = trimmed.indexOf("\n");
    const body = firstNewline >= 0 ? trimmed.slice(firstNewline + 1).trim() : "";
    const worktreePath = /^Isolated worktree directory:\s*(.+)$/m.exec(body)?.[1]?.trim();

    return {
      kind: "worker_assignment",
      memberName,
      coordinator,
      summary: summarizeBodyText(body),
      worktreePath: worktreePath || undefined,
      rawPayload: rawText,
    };
  }

  // 3. Initial board assignment prompt
  const boardAssignMatch = BOARD_ASSIGNMENT_RE.exec(trimmed);
  if (boardAssignMatch) {
    const boardSeq = Number.parseInt(boardAssignMatch[1], 10);
    const memberName = boardAssignMatch[2].trim();
    const rest = trimmed.slice(boardAssignMatch[0].length).trim();

    return {
      kind: "worker_assignment",
      memberName,
      coordinator: "@coordinator",
      boardSeq: Number.isFinite(boardSeq) ? boardSeq : undefined,
      summary: summarizeBodyText(rest),
      rawPayload: rawText,
    };
  }

  // 4. Swarm wake / board sync notification
  const wakeMatch = WAKE_PROMPT_RE.exec(trimmed);
  if (wakeMatch) {
    const throughSeq = Number.parseInt(wakeMatch[1], 10);
    return {
      kind: "wake",
      throughSeq,
      summary: `Checking swarm board updates through #${throughSeq}`,
      rawPayload: rawText,
    };
  }

  const notifyMatch = BOARD_NOTIFY_RE.exec(trimmed);
  if (notifyMatch) {
    const throughSeq = Number.parseInt(notifyMatch[1], 10);
    return {
      kind: "wake",
      throughSeq,
      summary: `New swarm board message #${throughSeq}`,
      rawPayload: rawText,
    };
  }

  // 5. Explicit swarm board relay line
  const relayMatch = BOARD_RELAY_RE.exec(trimmed);
  if (relayMatch) {
    const boardSeq = relayMatch[1] ? Number.parseInt(relayMatch[1], 10) : undefined;
    const sender = relayMatch[2].trim();
    const directTarget = relayMatch[3]?.trim();
    const body = relayMatch[4].trim();
    const mentions = extractMentions(directTarget ? `${directTarget} ${body}` : body);
    const done = /\[done\]/i.test(body);
    const cleanedBody = body
      .replace(/^(?:@[a-zA-Z0-9._-]+\s+)+/, "")
      .replace(/^\[done\]\s*/i, "")
      .trim();

    return {
      kind: "relay",
      sender,
      mentions,
      done,
      boardSeq: boardSeq && Number.isFinite(boardSeq) ? boardSeq : undefined,
      summary: summarizeBodyText(cleanedBody || body),
      rawPayload: rawText,
    };
  }

  return null;
}

function shellQuoteArg(value: string): string {
  return /^[^\s"'\\]+$/.test(value) ? value : `"${value.replace(/(["\\])/g, "\\$1")}"`;
}

/**
 * The text a copy or save of a `/swarm` prompt takes. A prompt the reader typed is kept exactly as typed (flags,
 * quotes and new lines included). A coordinator launch payload no longer holds the typed line, so the command is
 * rebuilt from the launch configuration it recorded; never the payload's own instructions.
 */
export function swarmPromptCopyText(rawText: string): string {
  if (parseSwarmCommand(rawText)) return rawText.trim();
  const parsed = parseSwarmChatMessage(rawText);
  if (parsed?.kind !== "launch") return rawText;
  const parts = ["/swarm", parsed.goal];
  if (parsed.workerCount) parts.push("--workers", shellQuoteArg(parsed.workerCount));
  if (parsed.workerModel) parts.push("--model", shellQuoteArg(parsed.workerModel));
  if (parsed.workspaceMode) parts.push("--workspace", shellQuoteArg(parsed.workspaceMode));
  if (parsed.machineTarget) parts.push("--target", shellQuoteArg(parsed.machineTarget));
  if (parsed.title && parsed.title !== deriveSwarmTitle(parsed.goal)) parts.push("--title", shellQuoteArg(parsed.title));
  return parts.join(" ");
}

export interface ParsedSwarmUserPrompt {
  goal: string;
  swarmHref?: string;
  swarmId?: string;
}

/**
 * Extract the user's own `/swarm <goal>` prompt from either a dispatched
 * coordinator launch payload or a raw `/swarm <goal>` message so it renders as
 * a clean right-aligned user pill bubble instead of a heavy dashboard card.
 */
export function parseSwarmUserPrompt(rawText: string): ParsedSwarmUserPrompt | null {
  const parsed = parseSwarmChatMessage(rawText);
  if (parsed?.kind === "launch") {
    return {
      goal: parsed.goal,
      swarmHref: parsed.swarmHref,
      swarmId: parsed.swarmId,
    };
  }
  const command = parseSwarmCommand(rawText);
  if (command?.goal) {
    return { goal: command.goal };
  }
  return null;
}

/**
 * Clean right-aligned Onyx user pill bubble for `/swarm <goal>` prompts:
 * inline `<> swarm` tag followed by the goal text, with no heavy card chrome,
 * no details disclosure, and no timestamp clutter inside the bubble.
 */
export function SwarmLaunchBubble({
  goal,
  linkContext,
  layout,
  media,
  files,
  author,
  footerNotes,
  section,
  dimmed = false,
  steered = false,
}: {
  goal: string;
  linkContext?: ChatLinkContext;
  layout: "chat" | "wide";
  media?: ReactNode;
  files?: ReactNode;
  author?: ReactNode;
  footerNotes?: ReactNode;
  section?: Record<string, unknown>;
  dimmed?: boolean;
  steered?: boolean;
}) {
  return (
    <div
      data-testid="swarm-user-bubble"
      className={cn(
        "min-w-0 flex flex-col prompt-bubble select-text whitespace-pre-wrap wrap-anywhere rounded-[16px] border-[0.5px] bg-raised/90 px-4 py-3 text-sm leading-relaxed shadow-[inset_0_0_0_0.5px_var(--card-edge,transparent)]",
        layout === "chat" ? "max-w-[min(85%,560px)]" : "w-full",
        steered ? "border-info/40" : "border-hairline",
      )}
    >
      <div data-chat-scrollbox="prompt" className="min-h-0 -mr-3 pr-3 scrollbar-visible">
        {media}
        {files}
        {author}
        <div {...section} className={cn(dimmed && "text-muted-foreground")}>
          <span
            data-testid="swarm-command-tag"
            className="mr-1.5 whitespace-nowrap font-medium text-foreground"
          >
            <CodeSimple className="mr-1 inline size-3.5 align-[-2px] text-muted-foreground" aria-hidden />
            <span>swarm</span>
          </span>
          <span data-testid="swarm-goal-title">
            <LinkedText text={goal} context={linkContext} mentions />
          </span>
        </div>
        {footerNotes}
      </div>
    </div>
  );
}

export function SwarmMessageCard({
  parsed,
  linkContext,
  media,
  files,
  author,
  footerNotes,
  time,
  dimmed = false,
  steered = false,
}: {
  parsed: ParsedSwarmChatMessage;
  linkContext?: ChatLinkContext;
  media?: ReactNode;
  files?: ReactNode;
  author?: ReactNode;
  footerNotes?: ReactNode;
  time?: ReactNode;
  dimmed?: boolean;
  steered?: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (parsed.kind === "wake") {
    return (
      <SwarmWakeMarker
        parsed={parsed}
        linkContext={linkContext}
        footerNotes={footerNotes}
        time={time}
      />
    );
  }

  return (
    <div
      data-testid="swarm-message-card"
      data-swarm-message-kind={parsed.kind}
      className={cn(
        "min-w-0 select-text rounded-[16px] border-[0.5px] bg-raised/90 px-4 py-3 text-sm leading-relaxed shadow-[inset_0_0_0_0.5px_var(--card-edge,transparent)]",
        steered ? "border-info/40" : "border-hairline",
        dimmed && "text-muted-foreground",
      )}
    >
      {media}
      {files}
      {author}

      {parsed.kind === "launch" && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-veil-raised px-2.5 py-0.5 text-xs font-medium text-foreground">
              <Users className="size-3.5 shrink-0 text-thinking" aria-hidden />
              Swarm
            </span>
            <span
              className="inline-flex items-center rounded-full bg-veil-strong px-2 py-0.5 font-mono text-xs text-muted-foreground"
              data-testid="swarm-role-badge"
            >
              @coordinator
            </span>
            <ChatLink
              href={parsed.swarmHref}
              context={linkContext}
              className="ml-auto inline-flex items-center gap-1 rounded-full border border-border-control bg-surface-subtle px-2.5 py-0.5 text-xs font-medium text-foreground no-underline transition-colors hover:bg-surface-hover"
            >
              Open Swarm
            </ChatLink>
          </div>

          <div className="space-y-1">
            <div className="font-medium text-foreground" data-testid="swarm-goal-title">
              <LinkedText text={parsed.goal} context={linkContext} />
            </div>
            {(parsed.workerCount || parsed.workerModel || parsed.workspaceMode || parsed.machineTarget) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-muted-foreground" data-testid="swarm-launch-meta">
                {parsed.workerCount && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5">
                    <Users className="size-3 shrink-0 text-faint" aria-hidden />
                    {parsed.workerCount} {parsed.workerCount === "1" ? "worker" : "workers"}
                  </span>
                )}
                {parsed.workerModel && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 font-mono">
                    <Cpu className="size-3 shrink-0 text-faint" aria-hidden />
                    {parsed.workerModel}
                  </span>
                )}
                {parsed.workspaceMode && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5">
                    <FolderGit2 className="size-3 shrink-0 text-faint" aria-hidden />
                    {parsed.workspaceMode}
                  </span>
                )}
                {parsed.machineTarget && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 font-mono">
                    <Server className="size-3 shrink-0 text-faint" aria-hidden />
                    {parsed.machineTarget}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {parsed.kind === "worker_assignment" && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-veil-raised px-2.5 py-0.5 text-xs font-medium text-foreground">
              <Users className="size-3.5 shrink-0 text-thinking" aria-hidden />
              Swarm assignment
            </span>
            <span
              className="inline-flex items-center rounded-full bg-veil-strong px-2 py-0.5 font-mono text-xs text-foreground"
              data-testid="swarm-role-badge"
            >
              @{parsed.memberName}
            </span>
            <span className="text-xs text-muted-foreground">from {parsed.coordinator}</span>
            {parsed.boardSeq != null && (
              <span className="rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-xs text-faint">
                #{parsed.boardSeq}
              </span>
            )}
            {parsed.worktreePath && (
              <span className="inline-flex items-center gap-1 rounded-full bg-surface-subtle px-2 py-0.5 text-xs text-muted-foreground">
                <FolderGit2 className="size-3 shrink-0 text-faint" aria-hidden />
                Isolated worktree
              </span>
            )}
          </div>
          <p className="text-sm text-foreground/90" data-testid="swarm-assignment-summary">
            <LinkedText text={parsed.summary} context={linkContext} />
          </p>
        </div>
      )}

      {parsed.kind === "relay" && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-veil-raised px-2.5 py-0.5 text-xs font-medium text-foreground">
              <MessageSquare className="size-3 shrink-0 text-info" aria-hidden />
              Swarm relay
            </span>
            {parsed.sender && (
              <span
                className="inline-flex items-center rounded-full bg-veil-strong px-2 py-0.5 font-mono text-xs text-foreground"
                data-testid="swarm-role-badge"
              >
                @{parsed.sender}
              </span>
            )}
            {parsed.mentions.slice(0, 3).map((mention) => (
              <span
                key={mention}
                className="inline-flex items-center rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-xs text-muted-foreground"
              >
                {mention}
              </span>
            ))}
            {parsed.done && (
              <span className="inline-flex items-center gap-1 rounded-full bg-pill-success-bg px-2 py-0.5 text-xs font-medium text-pill-success-fg">
                <Check className="size-3 shrink-0" aria-hidden />
                Done
              </span>
            )}
            {parsed.boardSeq != null && (
              <span className="ml-auto font-mono text-xs text-faint">#{parsed.boardSeq}</span>
            )}
          </div>
          <p className="text-sm text-foreground/90" data-testid="swarm-relay-summary">
            <LinkedText text={parsed.summary} context={linkContext} />
          </p>
        </div>
      )}

      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-hairline/70 pt-2">
        <button
          type="button"
          onClick={() => setDetailsOpen((open) => !open)}
          aria-expanded={detailsOpen}
          data-testid="swarm-message-details-toggle"
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 -ml-2 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 shrink-0 text-faint transition-transform duration-150", detailsOpen && "rotate-90")}
          />
          <span>{detailsOpen ? "Hide details" : "Show details"}</span>
        </button>
        {time}
      </div>

      {detailsOpen && (
        <div
          data-testid="swarm-message-details"
          className="mt-2 max-h-64 overflow-auto scrollbar-thin rounded-lg border-[0.5px] border-hairline bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
        >
          <LinkedText text={parsed.rawPayload} context={linkContext} />
        </div>
      )}

      {footerNotes}
    </div>
  );
}

/** A board wake is routine plumbing: one quiet line, raw prompt one click away. */
function SwarmWakeMarker({
  parsed,
  linkContext,
  footerNotes,
  time,
}: {
  parsed: Extract<ParsedSwarmChatMessage, { kind: "wake" }>;
  linkContext?: ChatLinkContext;
  footerNotes?: ReactNode;
  time?: ReactNode;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  return (
    <div data-testid="swarm-wake-marker" data-swarm-message-kind="wake" className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={() => setDetailsOpen((open) => !open)}
          aria-expanded={detailsOpen}
          aria-label={`${parsed.summary}. ${detailsOpen ? "Hide" : "Show"} details`}
          title={parsed.summary}
          data-testid="swarm-wake-toggle"
          className="inline-flex min-w-0 items-center gap-1.5 rounded-full px-2 py-0.5 -ml-2 text-xs text-faint transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <RefreshCw className="size-3 shrink-0" aria-hidden />
          <span data-testid="swarm-wake-summary" className="truncate">
            {`Synced board · #${parsed.throughSeq}`}
          </span>
          <ChevronRight
            aria-hidden
            className={cn("size-3 shrink-0 transition-transform duration-150", detailsOpen && "rotate-90")}
          />
        </button>
        {time}
      </div>
      {detailsOpen && (
        <div
          data-testid="swarm-message-details"
          className="mt-1 max-h-40 overflow-auto scrollbar-thin rounded-lg border-[0.5px] border-hairline bg-well px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
        >
          <LinkedText text={parsed.rawPayload} context={linkContext} />
        </div>
      )}
      {footerNotes}
    </div>
  );
}
