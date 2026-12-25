import { useEffect, useState } from "react";
import { CircleAlert, Send, Trash2, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { QueuedCard } from "@/components/chat/TurnBlock";
import { cn } from "@/lib/cn";
import { usePrefs } from "@/lib/prefs";
import { inputRefusalText } from "@/lib/cloudCollab";
import type { OutboxEntry } from "@/lib/cloudAgentApi";
import {
  nextGraceEnd,
  pendingCloudMessages,
  trackPending,
  undeliverable,
  waitingLine,
  type PendingCloudMessage,
  type PendingTrack,
  type WorkspaceStatus,
} from "@/lib/cloudPendingMessages";
import type { AgentEvent } from "@/types/events";

const STATE_TEXT: Record<string, string> = {
  unsent: "Not sent yet — will retry",
  queued: "Queued for the workspace",
  leased: "Delivering to the agent",
  applied: "Delivered",
  rejected: "Not delivered",
  cancelled: "Cancelled",
  "outcome-unknown": "May not have been sent",
  expired: "Not sent: expired before reaching the workspace",
};

/**
 * Why the API or the runtime refused a command, in words, by its category.
 * A category with no sentence here is never shown as its raw code: the code
 * stays on the row's `data-category` for diagnostics.
 */
const REJECTED_TEXT: Record<string, string> = {
  // The API takes no new commands for a workspace that needs attention or is not running (#1582).
  cloud_workspace_agent_command_not_runnable: "Not delivered: the workspace can't take commands while it needs attention or isn't running",
  cloud_workspace_not_found: "Not delivered: the workspace is gone",
  // Cloud mailbox rejects messages over 48 KB as `payload-invalid` (S12).
  "payload-invalid": "Not delivered: this message is too long for a cloud workspace (48 KB limit). Attach it as a file instead.",
};
const REJECTED_FALLBACK = "Not delivered: the workspace refused it";

/** A command's state, in words; a refusal because of sharing says whose turn it is. */
export function outboxStateText(entry: OutboxEntry, nameOf: (userId: string | null | undefined) => string): string {
  if (entry.state === "rejected" && entry.category === "lease-held") {
    const holder = entry.receipt?.holderId;
    return `${typeof holder === "string" ? nameOf(holder) : "Someone else"} is driving — your message was not sent`;
  }
  if (entry.state === "rejected" && entry.category === "access-revoked") return "Not sent: your access changed";
  // The runtime could not write its record of the command (a full disk, most often), so it did not touch the agent.
  if (entry.state === "rejected" && entry.category === "receipt-store-failed") return "Not sent: the workspace could not record it (its disk may be full)";
  const refused = entry.state === "rejected" ? inputRefusalText(entry.category, entry.receipt) : null;
  if (refused) return refused;
  if (entry.state === "rejected") return (entry.category && REJECTED_TEXT[entry.category]) || (entry.category ? REJECTED_FALLBACK : STATE_TEXT.rejected);
  return STATE_TEXT[entry.state] ?? entry.state;
}

/**
 * What this window has seen of each message on its way, by tab, then by
 * command id: a tab's view coming back (another tab chosen meanwhile) keeps
 * following what it followed, and each tab lets go of its own messages once
 * neither the mailbox nor the runtime lists them.
 */
const tracksByTab = new Map<string, Map<string, PendingTrack>>();

/** Inspect or clear tracked tab count (for tests / pruning verification). */
export function pendingTracksCount(): number {
  return tracksByTab.size;
}

/** The cloud messages to draw as Queued cards for a tab, followed until the conversation has each (#1291). */
export function usePendingCloudMessages(
  /** The tab, by a key unique across workspaces. */
  tabKey: string,
  entries: readonly OutboxEntry[],
  followUps: readonly { clientCommandId: string; text: string; actorId?: string | null }[],
  events: readonly AgentEvent[],
  /** The tab's history is read: only then is its newest event the one a message on its way comes after. */
  historyRead: boolean,
): PendingCloudMessage[] {
  const now = Date.now();
  const newestSeq = events.at(-1)?.seq ?? 0;
  // Derive an immutable snapshot for render without mutating `tracksByTab` during render.
  const stored = tracksByTab.get(tabKey);
  const derivedTracks = new Map<string, PendingTrack>();
  if (stored) {
    for (const [id, track] of stored) derivedTracks.set(id, { ...track });
  }
  if (historyRead) trackPending(derivedTracks, entries, followUps, newestSeq, now);
  const messages = pendingCloudMessages(entries, followUps, events, derivedTracks, now);
  // Commit track updates in an effect (StrictMode-safe) and prune empty tab entries.
  useEffect(() => {
    if (!historyRead) return;
    let tracks = tracksByTab.get(tabKey);
    if (!tracks) {
      if (entries.length === 0 && followUps.length === 0) return;
      tracks = new Map();
      tracksByTab.set(tabKey, tracks);
    }
    trackPending(tracks, entries, followUps, newestSeq, Date.now());
    if (tracks.size === 0) tracksByTab.delete(tabKey);
  }, [tabKey, historyRead, entries, followUps, newestSeq]);
  useEffect(() => {
    return () => {
      const tracks = tracksByTab.get(tabKey);
      if (tracks && tracks.size === 0) tracksByTab.delete(tabKey);
    };
  }, [tabKey]);
  // A typed message whose event never comes goes when its grace runs out: look again then.
  const [, setTick] = useState(0);
  const next = nextGraceEnd(messages, derivedTracks);
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(0, next - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [next]);
  return messages;
}

/** A refusal sending again cannot change: what this person may send, their access, or an oversized payload (S12). */
function refusedForGood(entry: OutboxEntry): boolean {
  return entry.state === "rejected" && (entry.category === "access-revoked" || entry.category === "payload-invalid" || inputRefusalText(entry.category, entry.receipt) !== null);
}

/**
 * Messages on their way to a cloud tab's agent, as the Queued cards a local
 * session draws, at the end of the transcript: each with one line under it
 * that follows the workspace, or says why it was not delivered.
 */
export function CloudPendingMessages({
  messages,
  workspace,
  nameOf,
  onSendAgain,
  onSendNow,
  onRemove,
  onDismiss,
}: {
  messages: readonly PendingCloudMessage[];
  workspace: WorkspaceStatus;
  nameOf: (userId: string | null | undefined) => string;
  onSendAgain?: (entry: OutboxEntry) => void;
  /** Interrupt the running turn so the runtime's held follow-ups go now; absent where the runtime cannot. */
  onSendNow?: () => void;
  /** Cancel a message its workspace cannot take (#1582) or an unsent offline message; absent where this person may not. */
  onRemove?: (entry: OutboxEntry) => void;
  /** Dismiss a settled failed/expired outbox message locally so it no longer stays pinned in chat. */
  onDismiss?: (entry: OutboxEntry) => void;
}) {
  const layout = usePrefs().transcriptLayout;
  if (!messages.length) return null;
  return (
    <div data-testid="cloud-pending-messages">
      {messages.map((message) => {
        const failed = message.phase === "failed" && message.entry;
        const stuck = !failed && undeliverable(message, workspace);
        const line = failed ? outboxStateText(message.entry!, nameOf) : waitingLine(message, workspace);
        const moving = !failed && !stuck && line.endsWith("…");
        const attachmentParts: string[] = [];
        if (message.images) attachmentParts.push(message.images === 1 ? "1 image" : `${message.images} images`);
        if (message.files) attachmentParts.push(message.files === 1 ? "1 file" : `${message.files} files`);
        const attachmentSummary = attachmentParts.length ? <span className="text-xs">{attachmentParts.join(" · ")}</span> : null;
        if (failed) {
          return (
            <div
              key={message.id}
              className="my-3 rounded-panel border border-dashed border-border-control bg-surface-subtle px-3.5 py-2.5 text-xs text-muted-foreground"
              data-testid="queued-message"
              data-cloud-command={message.id}
              data-phase={message.phase}
              data-state={message.entry?.state}
            >
              <div className="flex flex-wrap items-center gap-2">
                <CircleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
                {message.actorId && <span className="min-w-0 wrap-anywhere" data-user-id={message.actorId}>{nameOf(message.actorId)}:</span>}
                {attachmentSummary}
              </div>
              {message.text && <p className="mt-1.5 whitespace-pre-wrap wrap-anywhere text-sm text-foreground/85">{message.text}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-warning" role="status" data-testid="queued-status" data-category={message.entry!.category ?? undefined}>
                <span className="min-w-0 flex-1 break-words">{line}</span>
                {onSendAgain && !refusedForGood(message.entry!) && (
                  <Button size="xs" variant="outline" className="shrink-0" onClick={() => onSendAgain(message.entry!)}>
                    <Send /> Send again
                  </Button>
                )}
                {onDismiss && (
                  <Button size="xs" variant="ghost" className="shrink-0" onClick={() => onDismiss(message.entry!)} data-testid="queued-dismiss">
                    <X /> Dismiss
                  </Button>
                )}
              </div>
            </div>
          );
        }
        const canCancelUnsent = !stuck && message.entry?.state === "unsent" && !!onRemove;
        // A1: Newly sent cloud messages (non-held, non-failed, non-stuck) render as a normal user bubble
        // with the live status line underneath (zero layout jump when the runtime echoes user_message).
        if (!stuck && message.phase === "waiting") {
          return (
            <div
              key={message.id}
              className="transcript-turn flow-root pb-5"
              data-testid="sending-message"
              data-cloud-command={message.id}
              data-phase={message.phase}
              data-state={message.entry?.state}
              aria-busy={moving}
            >
              <div className={cn("mb-3 flex flex-col", layout === "chat" ? "items-end" : "items-stretch")}>
                <div
                  className={cn(
                    "min-w-0 select-text whitespace-pre-wrap wrap-anywhere flex flex-col prompt-bubble rounded-[16px] border-[0.5px] border-hairline bg-raised/90 px-4 pt-3 pb-2.5 text-sm leading-relaxed shadow-[inset_0_0_0_0.5px_var(--card-edge,transparent)]",
                    layout === "chat" ? "max-w-[min(85%,560px)]" : "w-full",
                  )}
                >
                  {message.actorId && (
                    <div className="mb-1 text-xs text-muted-foreground" data-user-id={message.actorId}>
                      {nameOf(message.actorId)}
                    </div>
                  )}
                  {attachmentSummary && <div className="mb-1 text-muted-foreground">{attachmentSummary}</div>}
                  {message.text && <div>{message.text}</div>}
                </div>
              </div>
              <div className="mb-3.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status" data-testid="queued-status">
                {moving && <ProcessingMark tone="current" decorative className="size-3 shrink-0" />}
                <span className="min-w-0 flex-1 break-words">{line}</span>
                {canCancelUnsent && (
                  <Button size="xs" variant="ghost" className="shrink-0" onClick={() => onRemove!(message.entry!)} data-testid="queued-cancel-unsent">
                    <Trash2 /> Cancel
                  </Button>
                )}
              </div>
            </div>
          );
        }
        return (
          <QueuedCard
            key={message.id}
            label={stuck ? null : message.kind === "steer" ? "Steer" : "Queued"}
            author={message.actorId ? { userId: message.actorId, displayName: nameOf(message.actorId) } : null}
            text={message.text}
            files={attachmentSummary}
            onSendNow={message.phase === "held" ? onSendNow : undefined}
            data-cloud-command={message.id}
            data-phase={message.phase}
            data-state={message.entry?.state}
          >
            {stuck ? (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-warning" role="status" data-testid="queued-status">
                <CircleAlert className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{line}</span>
                {onRemove && (
                  <Button size="xs" variant="outline" className="shrink-0" onClick={() => onRemove(message.entry!)} data-testid="queued-remove">
                    <Trash2 /> Remove
                  </Button>
                )}
              </div>
            ) : (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-faint" role="status" data-testid="queued-status">
                {moving && <ProcessingMark tone="current" decorative className="size-3 shrink-0" />}
                <span className="min-w-0 flex-1 break-words">{line}</span>
                {canCancelUnsent && (
                  <Button size="xs" variant="ghost" className="shrink-0" onClick={() => onRemove!(message.entry!)} data-testid="queued-cancel-unsent">
                    <Trash2 /> Cancel
                  </Button>
                )}
              </div>
            )}
          </QueuedCard>
        );
      })}
    </div>
  );
}
