import { latestSwarmLink, type Turn } from "@terminalx/portable/transcript";
import type { ChatNote, QueuedMessage } from "@mobile/data/host-api";
import { textChunks } from "./markdown-blocks";
import { richTurnRows, type TurnRow } from "./transcript-rows";

export type ConversationItem = { key: string; kind: "swarm"; swarmId: string } | { key: string; kind: "turn"; row: TurnRow } | { key: string; kind: "note"; note: ChatNote; first: boolean };

/** Preserves `ConversationItem` object identity for cached `TurnRow`s so FlatList cells skip re-rendering committed turns. */
const turnItemCache = new WeakMap<TurnRow, ConversationItem>();
function turnItemForRow(row: TurnRow): ConversationItem {
  let item = turnItemCache.get(row);
  if (!item) {
    item = { key: row.key, kind: "turn", row };
    turnItemCache.set(row, item);
  }
  return item;
}

/**
 * How long after saving a note a phone from before #541 sent it on. Those
 * phones saved every message for the agent as a worktree note and then
 * promoted it, and the host did not record the promotion.
 */
const UNRECORDED_PROMOTION_MS = 30_000;

type SentPrompt = { text: string; at: number; author?: { userId: string } };

/**
 * One tab's conversation: its turns and the session's worktree notes in time
 * order. A note that was sent to this tab's agent is already the user message
 * of the turn it started, so it is left out rather than shown twice (#541).
 */
export function conversationItems(turns: Turn[], notes: ChatNote[], tabId: string): ConversationItem[] {
  const board = latestSwarmLink(turns);
  const prompts = sentPrompts(turns);
  const groups: ({ kind: "turn"; turn: Turn } | { kind: "note"; note: ChatNote })[] = [
    ...turns.map((turn) => ({ kind: "turn" as const, turn })),
    ...notes.filter((note) => !sentToAgent(note, tabId, prompts)).map((note) => ({ kind: "note" as const, note })),
  ].sort((left, right) => itemTime(left) - itemTime(right));
  return groups.flatMap<ConversationItem>((group) => {
    if (group.kind === "note") {
      return textChunks(group.note.body).map((body, index) => ({ key: `note-${group.note.id}:${index}`, kind: "note" as const, note: { ...group.note, body }, first: index === 0 }));
    }
    const rows: ConversationItem[] = richTurnRows(group.turn).map(turnItemForRow);
    if (board?.turn === group.turn) rows.push({ key: `swarm:${board.id}`, kind: "swarm", swarmId: board.id });
    return rows;
  });
}

/**
 * Held messages stay at the latest edge as one unified bubble per message even as the active turn streams more work.
 * One from a phone says what it waits for: the turn's end, or, while the agent is `asking`, the reader's answer.
 */
export function queuedRows(messages: readonly QueuedMessage[], asking = false): ConversationItem[] {
  return messages.map(({ id, text, fromPhone }) => {
    const key = `held:${id}:0`;
    return { key, kind: "turn", row: { key, kind: "prompt", text: text || "Attachment", startsTurn: true, delivery: !fromPhone ? "queued" : asking ? "afterAnswer" : "afterTurn" } };
  });
}

function sentToAgent(note: ChatNote, tabId: string, prompts: SentPrompt[]): boolean {
  if (note.promotedTo?.some((promotion) => promotion.tabId === tabId)) return true;
  // A heuristic for notes from before the host recorded promotions: a prompt
  // with the same text, from the same person when the prompt names one,
  // published within moments after the note was saved. It can also hide a
  // note someone added by hand and then sent word for word; the text is
  // still shown once, as the prompt.
  const body = note.body.trim();
  return prompts.some((prompt) => prompt.text === body
    && prompt.at >= note.createdAt && prompt.at - note.createdAt <= UNRECORDED_PROMOTION_MS
    && (!prompt.author || prompt.author.userId === note.author.userId));
}

/** Every message sent to the agent: turn prompts, and messages sent inside a turn, still queued or taken mid-turn (#551). */
function sentPrompts(turns: Turn[]): SentPrompt[] {
  return turns.flatMap((turn) => [
    ...(turn.prompt ? [{ text: turn.prompt.text.trim(), at: Date.parse(turn.prompt.ts), author: turn.prompt.author }] : []),
    ...turn.work.flatMap((item) => item.kind === "queued" || item.kind === "message" ? [{ text: item.text.trim(), at: Date.parse(item.ts ?? ""), author: item.author }] : []),
  ]);
}

function itemTime(item: { kind: "turn"; turn: Turn } | { kind: "note"; note: ChatNote }) { return item.kind === "turn" ? Date.parse(item.turn.ts) : item.note.createdAt; }
