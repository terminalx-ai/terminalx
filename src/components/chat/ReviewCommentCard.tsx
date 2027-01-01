import { Fold } from "@/components/ui/Fold";
import { MessageSquare } from "@/icons";
import type { ToolCall } from "@/lib/transcript";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { reviewLocation, type CommentAuthor, type ReviewComment } from "@/lib/reviewComments";
import { LinkedText } from "./LinkedText";
import { firstLine, ToolStep, toolStepState } from "./tools/ToolStep";

type ReviewerComment = Pick<ReviewComment, "path" | "startLine" | "endLine" | "note" | "lineText" | "side"> & { author: CommentAuthor & { kind: "agent"; name: string; sessionId: string; tabId: string; role: "reviewer" }; quoteTruncated?: boolean };

/** These are structured control events, never guesses from shell text. */
export function reviewComment(call: ToolCall): ReviewerComment | null {
  if (call.name !== "terminalx.review.comment" || !call.input || typeof call.input !== "object") return null;
  const value = call.input as Partial<ReviewerComment>;
  if (typeof value.path !== "string" || !value.path || typeof value.note !== "string" || typeof value.lineText !== "string"
    || typeof value.startLine !== "number" || !Number.isSafeInteger(value.startLine) || value.startLine < 1
    || typeof value.endLine !== "number" || !Number.isSafeInteger(value.endLine) || value.endLine < value.startLine
    || value.side !== "after" || value.author?.kind !== "agent" || value.author.role !== "reviewer" || typeof value.author.name !== "string"
    || typeof value.author.sessionId !== "string" || typeof value.author.tabId !== "string") return null;
  return value as ReviewerComment;
}

interface ReviewAnswerCall { path: string; startLine: number; endLine: number; text: string }

/** An agent's answer under one of the person's comments. It stands in the review too; here it is one quiet line. */
export function reviewAnswer(call: ToolCall): ReviewAnswerCall | null {
  if (call.name !== "terminalx.review.answer" || !call.input || typeof call.input !== "object") return null;
  const { path, startLine, endLine, text } = call.input as Partial<ReviewAnswerCall>;
  if (typeof path !== "string" || !path || typeof text !== "string" || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine! < 1 || endLine! < startLine!) return null;
  return { path, startLine: startLine!, endLine: endLine!, text };
}

export function ReviewAnswerCard({ call, answer, linkContext }: { call: ToolCall; answer: ReviewAnswerCall; linkContext?: ChatLinkContext }) {
  const state = toolStepState(call);
  const location = `${answer.path}:${answer.startLine}${answer.endLine === answer.startLine ? "" : `-${answer.endLine}`}`;
  return (
    <ToolStep
      testId="review-answer-card"
      state={state}
      icon={MessageSquare}
      tone="text-muted-foreground"
      verb={state === "failed" ? "Couldn't answer your comment on" : call.result ? "Answered your comment on" : call.abandoned ? "Answer interrupted on" : "Answering your comment on"}
      target={<> <span className="font-mono"><LinkedText text={location} context={linkContext} /></span></>}
      targetTitle={location}
      fact={state === "failed" ? firstLine(call.result?.text) : undefined}
    >
      {state !== "failed" && <p className="max-w-[70ch] text-body whitespace-pre-wrap text-foreground wrap-anywhere select-text">{answer.text}</p>}
    </ToolStep>
  );
}

export function ReviewCommentCard({ call, comment, linkContext }: { call: ToolCall; comment: ReviewerComment; linkContext?: ChatLinkContext }) {
  const state = toolStepState(call);
  const label = state === "failed" ? "Couldn't comment on" : call.result ? "Commented on" : call.abandoned ? "Comment interrupted on" : "Commenting on";
  const location = reviewLocation(comment);
  // Bound legacy transcript events too, and mount the quote only when opened.
  const quote = comment.lineText.split("\n").slice(0, 20).join("\n").slice(0, 4096);
  const count = comment.endLine - comment.startLine + 1;
  const truncated = comment.quoteTruncated === true || count > 20 || quote.length < comment.lineText.length;
  return (
    <ToolStep
      testId="review-comment-card"
      state={state}
      icon={MessageSquare}
      tone="text-muted-foreground"
      verb={label}
      target={<> <span className="font-mono"><LinkedText text={location} context={linkContext} /></span></>}
      targetTitle={location}
      fact={state === "failed" ? firstLine(call.result?.text) : comment.author.name}
    >
      {/* A comment that was not saved is not shown as if it were. */}
      {state !== "failed" && <p className="max-w-[70ch] text-body whitespace-pre-wrap text-foreground wrap-anywhere select-text">{comment.note}</p>}
      {comment.lineText && (
        <Fold label={`Quoted lines${truncated ? ` (preview of ${count} ${count === 1 ? "line" : "lines"})` : ""}`} lazy className="mt-1">
          <pre className="tx-quiet max-h-48 overflow-auto scrollbar-thin rounded-lg px-3 py-2 font-mono text-code whitespace-pre-wrap text-muted-foreground wrap-anywhere select-text">{quote}</pre>
        </Fold>
      )}
    </ToolStep>
  );
}
