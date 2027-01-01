import { invoke } from "@/lib/api";
import { getDraft, setDraft, subscribeDrafts } from "@/lib/drafts";

export type LineCommentSide = "before" | "after";
export interface ReviewAnchor { path: string; side: LineCommentSide; startLine: number; endLine: number; lineText: string; base?: string; originalPath?: string; contextBefore?: string[]; contextAfter?: string[] }
export interface CommentAuthor { kind: "user" | "agent" | "github"; sessionId?: string; tabId?: string; name?: string; login?: string; [key: string]: unknown }
/** The chat a comment was sent to. Only its agent may answer. */
export interface ReviewRecipient { sessionId: string; tabId: string }
/** What the agent wrote under a comment (`terminalx review answer`). It is only ever added to. */
export interface ReviewAnswer { id: string; text: string; author?: CommentAuthor; at?: string }
export interface ReviewComment extends ReviewAnchor { sentTo?: ReviewRecipient; answers?: ReviewAnswer[]; resolved?: boolean; author?: CommentAuthor; createdAt?: string; textHash?: string; anchorHash?: string; id: string; revision: number; note: string; sent: boolean; outdated: boolean }
export interface ReviewRevision { id: string; revision: number }
export type ReviewAction = { type: "list" }
  | { type: "save"; anchor: ReviewAnchor; note: string; expected: ReviewRevision | null }
  | { type: "delete"; expected: ReviewRevision }
  | { type: "sent"; comments: ReviewRevision[]; to?: ReviewRecipient }
  | { type: "resolve"; expected: ReviewRevision; resolved: boolean }
  | { type: "reconcile"; path: string; base: string; before: string | null; after: string | null; comments: ReviewRevision[] };

export function reviewComments(workspace: string, action: ReviewAction): Promise<ReviewComment[]> {
  return invoke<ReviewComment[]>("review_comments", { workspace, action }).then((comments) => {
    if (action.type !== "list" && action.type !== "reconcile") notifyReviewsChanged(workspace);
    return comments;
  });
}
export function reviewLocation(c: ReviewAnchor): string {
  return `${c.path}:${c.startLine}${c.endLine === c.startLine ? "" : `-${c.endLine}`}`;
}
export function reviewVersion(c: ReviewAnchor): string {
  return c.side === "before" ? `before${c.base ? ` at ${c.base.slice(0, 12)}` : "; original version unknown"}` : "after";
}
/** Limit both multi-line selections and single minified lines in chat drafts. */
export function quotedReviewText(text: string): string {
  const lines = text.split("\n");
  const preview = lines.slice(0, 20).join("\n");
  const clipped = preview.slice(0, 4000);
  const omitted = preview.length <= 4000 && lines.length > 20 ? `${lines.length - 20} more lines` : "remaining text";
  return clipped.split("\n").map((line) => `> ${line}`).join("\n")
    + (lines.length > 20 || preview.length > 4000 ? `\n> … (${omitted} omitted)` : "");
}
/** What an agent calls a comment by: the end of its id, as `terminalx review answer` looks it up. */
export const noteName = (c: Pick<ReviewComment, "id">): string => c.id.slice(-8);
/** One line after the comments, so that the agent answers under each and not only in the chat. */
export const ANSWER_HINT = "Answer each note where it stands: `terminalx review answer <note> --body \"…\"`";
/** Only the person's own comments take answers; one from a reviewer agent is not theirs to be answered to. */
const takesAnswers = (c: ReviewComment) => !c.author || c.author.kind === "user";

/** `answerable`: it goes to a chat on this computer, whose agent can answer under it. */
export function reviewEntry(c: ReviewComment, answerable = false): string {
  const author = c.author?.kind === "agent" && c.author.role === "reviewer" ? `Reviewer agent: ${c.author.name ?? "Reviewer"}\n` : "";
  return `${reviewLocation(c)} (${reviewVersion(c)}${c.outdated ? ", outdated" : ""})${answerable && takesAnswers(c) ? ` · note ${noteName(c)}` : ""}\n${author}${quotedReviewText(c.lineText)}\n\n${c.note}`;
}
export function orderedComments(comments: ReviewComment[]): ReviewComment[] {
  return [...comments].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    || a.startLine - b.startLine || a.endLine - b.endLine || a.side.localeCompare(b.side) || a.id.localeCompare(b.id));
}
export function reviewDraft(comments: ReviewComment[], answerable = false): string {
  const going = orderedComments(comments.filter((c) => !c.sent));
  return [...going.map((c) => reviewEntry(c, answerable)), ...(answerable && going.some(takesAnswers) ? [ANSWER_HINT] : [])].join("\n\n");
}

export interface DraftReview extends ReviewRevision { workspace: string; from: number; to: number; location?: string; recipient?: ReviewRecipient }
const pending = new Map<string, { text: string; entries: DraftReview[] }>();

/** Follow a text edit so editing a note keeps its receipt, while removing it does not. */
export function moveReviewRanges(before: string, after: string, entries: DraftReview[]): DraftReview[] {
  if (before === after) return entries;
  let from = 0;
  while (from < before.length && from < after.length && before[from] === after[from]) from++;
  let oldEnd = before.length, newEnd = after.length;
  while (oldEnd > from && newEnd > from && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  // A note cut out next to one that begins alike ("src/…") can be read as cut a few characters further on. Of the
  // readings that give the same text, take the one that takes a whole note away.
  if (newEnd === from) {
    for (let back = 0; ; back++) {
      if (entries.some((entry) => from - back <= entry.from && oldEnd - back >= entry.to)) { from -= back; oldEnd -= back; newEnd -= back; break; }
      if (from - back === 0 || before[from - back - 1] !== before[oldEnd - back - 1]) break;
    }
  }
  const delta = newEnd - oldEnd;
  return entries.flatMap((entry) => {
    if (oldEnd <= entry.from) return [{ ...entry, from: entry.from + delta, to: entry.to + delta }];
    if (from >= entry.to) return [entry];
    // A whole removed/replaced entry is no longer this comment. Edits within it are still its draft.
    if (from <= entry.from && oldEnd >= entry.to) return [];
    return [{ ...entry, from: Math.min(entry.from, from), to: Math.max(newEnd, entry.to + delta) }];
  });
}
subscribeDrafts((tabId, text) => {
  const held = pending.get(tabId);
  if (!held) return;
  const entries = moveReviewRanges(held.text, text, held.entries);
  if (entries.length) pending.set(tabId, { text, entries });
  else pending.delete(tabId);
});

/** Take `from` to `to` out of a draft, with the comments' places in what is left. */
function cutOut(text: string, entries: DraftReview[], from: number, to: number): { text: string; entries: DraftReview[] } {
  const gone = to - from;
  return { text: text.slice(0, from) + text.slice(to), entries: entries.map((e) => (e.from >= to ? { ...e, from: e.from - gone, to: e.to - gone } : e)) };
}
/** Without the line that says how to answer: it stands once, after the last comment. */
function withoutHint(text: string, entries: DraftReview[]): { text: string; entries: DraftReview[] } {
  const at = text.indexOf(ANSWER_HINT);
  if (at < 0) return { text, entries };
  const from = text.slice(0, at).endsWith("\n\n") ? at - 2 : at;
  return cutOut(text, entries, from, at + ANSWER_HINT.length);
}

/** `sessionId`: the chat is one on this computer, so its agent can answer under each comment. */
export function addReviewsToChat(workspace: string, tabId: string, comments: ReviewComment[], sessionId?: string) {
  const held = pending.get(tabId);
  const draft = getDraft(tabId);
  const answerable = !!sessionId && workspace.startsWith("local:");
  let { text, entries } = withoutHint(draft, held ? moveReviewRanges(held.text, draft, held.entries) : []);
  for (const comment of orderedComments(comments)) {
    if (entries.some((e) => e.workspace === workspace && e.id === comment.id && e.revision === comment.revision)) continue;
    text += text.trim() ? "\n\n" : "";
    const from = text.length;
    text += reviewEntry(comment, answerable);
    entries.push({ workspace, id: comment.id, revision: comment.revision, from, to: text.length, location: `${reviewLocation(comment)} (${comment.side}`, ...(answerable ? { recipient: { sessionId, tabId } } : {}) });
  }
  if (answerable && comments.some(takesAnswers)) text += `\n\n${ANSWER_HINT}`;
  setDraft(tabId, text);
  pending.set(tabId, { text, entries });
}

/** A note whose own first line is gone from the text is no longer that note. */
function stillHolds(text: string, e: DraftReview): boolean {
  const entry = text.slice(e.from, e.to);
  return !e.location || entry.startsWith(e.location) || entry.includes(`\n${e.location}`);
}

/** The review comments `text`, a tab's composer draft, still carries, in the order they stand there. */
export function pendingReviews(tabId: string, text: string): DraftReview[] {
  const held = pending.get(tabId);
  if (!held) return [];
  return moveReviewRanges(held.text, text, held.entries).filter((e) => stillHolds(text, e)).sort((a, b) => a.from - b.from);
}
export function pendingReviewCount(tabId: string, text: string): number {
  return pendingReviews(tabId, text).length;
}

/** Take one comment out of a tab's draft, with the empty line that set it apart. What was typed around it stays. */
export function removeReviewFromChat(tabId: string, review: ReviewRevision & { workspace: string }): void {
  const text = getDraft(tabId);
  const entries = pendingReviews(tabId, text);
  const gone = entries.find((e) => e.workspace === review.workspace && e.id === review.id && e.revision === review.revision);
  if (!gone) return;
  let { from, to } = gone;
  if (text.startsWith("\n\n", to)) to += 2;
  else if (to === text.length && text.slice(0, from).endsWith("\n\n")) from -= 2;
  let { text: next, entries: rest } = cutOut(text, entries.filter((e) => e !== gone), from, to);
  if (!rest.length) ({ text: next, entries: rest } = withoutHint(next, rest));
  // Said before the draft changes, so that nothing has to be worked out from the two texts.
  if (rest.length) pending.set(tabId, { text: next, entries: rest });
  else pending.delete(tabId);
  setDraft(tabId, next);
}

/** Capture before the composer clears the draft; failure leaves comments unsent. */
export function captureReviewSend(tabId: string, text: string): DraftReview[] {
  const held = pending.get(tabId);
  if (!held) return [];
  // Send trims the composer in one operation. Treat its two boundary edits
  // separately, otherwise their common replacement span would swallow every note.
  const leading = held.text.length - held.text.trimStart().length;
  const entries = held.text.trim() === text
    ? held.entries.map((e) => ({ ...e, from: Math.max(0, e.from - leading), to: Math.min(text.length, e.to - leading) }))
    : moveReviewRanges(held.text, text, held.entries);
  return entries.filter((e) => stillHolds(text, e));
}
const listeners = new Set<(workspace?: string) => void>();
export function onReviewsChanged(listener: (workspace?: string) => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function notifyReviewsChanged(workspace?: string) { for (const listener of listeners) listener(workspace); }
export async function markReviewsSent(entries: DraftReview[]): Promise<void> {
  for (const workspace of new Set(entries.map((e) => e.workspace))) {
    const sent = entries.filter((e) => e.workspace === workspace);
    // One message goes to one chat, so all of them have the same recipient.
    const to = sent.find((e) => e.recipient)?.recipient;
    await reviewComments(workspace, { type: "sent", comments: sent.map(({ id, revision }) => ({ id, revision })), ...(to ? { to } : {}) });
  }
}
export function restoreReviewSend(tabId: string, text: string, entries: DraftReview[]) {
  const draft = getDraft(tabId);
  const offset = draft.indexOf(text);
  if (offset < 0 || !entries.length) return;
  const existing = pending.get(tabId)?.entries ?? [];
  pending.set(tabId, { text: draft, entries: [...existing, ...entries.map((e) => ({ ...e, from: e.from + offset, to: e.to + offset }))] });
}
