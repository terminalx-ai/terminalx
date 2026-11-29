import { buildTranscript, serializeTranscriptMarkdown, type SerializedTranscript, type TranscriptMarkdownMode, type Turn } from "@terminalx/portable/transcript";
import type { AgentEvent } from "@/types/events";

export { serializeTranscriptMarkdown, type SerializedTranscript, type TranscriptMarkdownMode };

/** How "Copy transcript" writes a chat out: concise or full Markdown, or plain text. */
export type TranscriptFormat = "concise" | "full" | "markdown" | "text";

/** What the agent said in a turn: its replies in order, then a failed turn's last words. */
function replyOf(turn: Turn): string {
  const parts = turn.work.flatMap((item) => (item.kind === "text" || item.kind === "message" ? [item.kind === "message" ? `> ${item.text.trim().replace(/\n/g, "\n> ")}` : item.text.trim()] : []));
  if (turn.finalText?.trim() && parts.at(-1) !== turn.finalText.trim()) parts.push(turn.finalText.trim());
  if (turn.detail?.trim()) parts.push(turn.detail.trim());
  return parts.filter(Boolean).join("\n\n");
}

/**
 * The conversation a tab holds as text to paste elsewhere.
 * `concise` (or `markdown`) keeps each prompt and reply; `full` includes tool calls,
 * reasoning, shell runs, compactions and errors; `text` writes plain speaker blocks.
 */
export function transcriptText(events: AgentEvent[], format: TranscriptFormat, agent: string, conversation?: string | null): string {
  if (format === "concise" || format === "markdown") {
    return serializeTranscriptMarkdown(events, { mode: "concise", agent, conversationId: conversation ?? null }).markdown;
  }
  if (format === "full") {
    return serializeTranscriptMarkdown(events, { mode: "full", agent, conversationId: conversation ?? null }).markdown;
  }
  const { turns } = buildTranscript(events, false, { conversationId: conversation ?? null });
  const blocks: string[] = [];
  for (const turn of turns) {
    const prompt = turn.prompt?.text.trim();
    const reply = replyOf(turn);
    if (prompt) blocks.push(`${turn.prompt?.author?.displayName ?? "You"}:\n${prompt}`);
    if (reply) blocks.push(`${agent}:\n${reply}`);
  }
  return blocks.join("\n\n");
}
