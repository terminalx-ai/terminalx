import { latestSwarmLink, type Turn } from "@terminalx/portable/transcript";
import type { ChatNote, QueuedMessage } from "@mobile/data/host-api";
import { textChunks } from "./markdown-blocks";
import { richTurnRows, type TurnRow } from "./transcript-rows";

export type ConversationItem = { key: string; kind: "swarm"; swarmId: string } | { key: string; kind: "turn"; row: TurnRow; unsentId?: string } | { key: string; kind: "note"; note: ChatNote; first: boolean };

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

/** Caches the `ConversationItem[]` slice for a `Turn` reference (backed by `richTurnRows`'s own WeakMap cache). */
const turnItemsCache = new WeakMap<Turn, readonly ConversationItem[]>();
function turnItemsForTurn(turn: Turn): readonly ConversationItem[] {
  let items = turnItemsCache.get(turn);
  if (!items) {
    items = richTurnRows(turn).map(turnItemForRow);
    turnItemsCache.set(turn, items);
  }
  return items;
}

/**
 * Single-slot incremental cache for the common streaming path (`notes.length === 0`):
 * while committed turns `turns[0..prefixLen-1]` keep identical object references and
 * only the active last turn streams updates, we reuse the flattened prefix items and
 * skip rescanning all earlier turns for swarm links.
 */
interface NoNotesPrefixCache {
  turns: Turn[];
  items: ConversationItem[];
  hasSwarm: boolean;
}
let noNotesPrefixCache: NoNotesPrefixCache | null = null;

function prefixMatches(turns: readonly Turn[], cached: readonly Turn[]): boolean {
  if (turns.length < cached.length) return false;
  for (let i = 0; i < cached.length; i += 1) {
    if (turns[i] !== cached[i]) return false;
  }
  return true;
}

function appendTurnItems(target: ConversationItem[], turn: Turn, board: { turn: Turn; id: string } | undefined): void {
  const rows = turnItemsForTurn(turn);
  for (let i = 0; i < rows.length; i += 1) target.push(rows[i]!);
  if (board?.turn === turn) target.push({ key: `swarm:${board.id}`, kind: "swarm", swarmId: board.id });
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
  if (notes.length === 0) {
    const count = turns.length;
    if (count === 0) return [];
    if (count === 1) {
      const only = turns[0]!;
      const board = latestSwarmLink(turns);
      const out: ConversationItem[] = [];
      appendTurnItems(out, only, board);
      return out;
    }

    const prefixLen = count - 1;
    const lastTurn = turns[prefixLen]!;
    const cached = noNotesPrefixCache;

    if (cached && !cached.hasSwarm && prefixMatches(turns, cached.turns)) {
      if (prefixLen > cached.turns.length) {
        // Advance the cached finalized prefix with newly committed turns only.
        const added = turns.slice(cached.turns.length, prefixLen);
        if (latestSwarmLink(added) !== undefined) {
          cached.hasSwarm = true;
        } else {
          for (let i = 0; i < added.length; i += 1) {
            const turn = added[i]!;
            cached.turns.push(turn);
            const rows = turnItemsForTurn(turn);
            for (let j = 0; j < rows.length; j += 1) cached.items.push(rows[j]!);
          }
        }
      }
      if (!cached.hasSwarm && cached.turns.length === prefixLen) {
        // Because `latestSwarmLink` is a monotonic fold from `undefined` to a board link,
        // having no swarm link in `turns[0..prefixLen-1]` guarantees the whole list's link
        // depends solely on `lastTurn`.
        const board = latestSwarmLink([lastTurn]);
        const out = cached.items.slice();
        appendTurnItems(out, lastTurn, board);
        return out;
      }
    }

    const board = latestSwarmLink(turns);
    const prefixHasSwarm = board !== undefined && board.turn !== lastTurn;
    const prefixItems: ConversationItem[] = [];
    for (let i = 0; i < prefixLen; i += 1) {
      appendTurnItems(prefixItems, turns[i]!, prefixHasSwarm ? board : undefined);
    }
    if (!prefixHasSwarm) {
      noNotesPrefixCache = {
        turns: turns.slice(0, prefixLen),
        items: prefixItems,
        hasSwarm: false,
      };
      const out = prefixItems.slice();
      appendTurnItems(out, lastTurn, board);
      return out;
    }
    appendTurnItems(prefixItems, lastTurn, board);
    return prefixItems;
  }

  const board = latestSwarmLink(turns);
  const unpromotedNotes = notes.filter((note) => !note.promotedTo?.some((promotion) => promotion.tabId === tabId));
  const visibleNotes = unpromotedNotes.length === 0
    ? []
    : (() => {
        const prompts = sentPrompts(turns);
        return unpromotedNotes.filter((note) => !matchesUnrecordedPromotion(note, prompts));
      })();

  if (visibleNotes.length === 0) {
    const out: ConversationItem[] = [];
    for (let i = 0; i < turns.length; i += 1) {
      appendTurnItems(out, turns[i]!, board);
    }
    return out;
  }

  // Precompute timestamps once in O(T + N) instead of calling `Date.parse` O((T + N) log (T + N)) times during sort.
  const groups: ({ kind: "turn"; turn: Turn; time: number } | { kind: "note"; note: ChatNote; time: number })[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    groups.push({ kind: "turn", turn, time: Date.parse(turn.ts) });
  }
  for (let i = 0; i < visibleNotes.length; i += 1) {
    const note = visibleNotes[i]!;
    groups.push({ kind: "note", note, time: note.createdAt });
  }
  groups.sort((left, right) => left.time - right.time);

  const out: ConversationItem[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i]!;
    if (group.kind === "note") {
      const chunks = textChunks(group.note.body);
      for (let index = 0; index < chunks.length; index += 1) {
        out.push({ key: `note-${group.note.id}:${index}`, kind: "note", note: { ...group.note, body: chunks[index]! }, first: index === 0 });
      }
    } else {
      appendTurnItems(out, group.turn, board);
    }
  }
  return out;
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

function matchesUnrecordedPromotion(note: ChatNote, prompts: SentPrompt[]): boolean {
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
  const out: SentPrompt[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.prompt) {
      out.push({ text: turn.prompt.text.trim(), at: Date.parse(turn.prompt.ts), author: turn.prompt.author });
    }
    for (let j = 0; j < turn.work.length; j += 1) {
      const item = turn.work[j]!;
      if (item.kind === "queued" || item.kind === "message") {
        out.push({ text: item.text.trim(), at: Date.parse(item.ts ?? ""), author: item.author });
      }
    }
  }
  return out;
}
