import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolCall } from "@/lib/transcript";
import type { ReviewComment } from "@/lib/reviewComments";
import { ToolCallRow } from "./ToolCallRow";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(cleanup);

const comment: ReviewComment = {
  id: "comment-1", path: "src/foo.ts", side: "after", startLine: 40, endLine: 40,
  note: "High: validate the request before writing.", lineText: "save(request);",
  author: { kind: "agent", role: "reviewer", name: "Reviewer", sessionId: "session-1", tabId: "tab-1" }, revision: 1, sent: false, outdated: false,
};
const call: ToolCall = {
  callId: "review-comment:comment-1", name: "terminalx.review.comment", toolType: "other",
  input: comment, seq: 4, result: { text: "Commented on src/foo.ts:40", isError: false },
};

it("shows a saved comment's location, agent name, note and quoted source", () => {
  render(<ToolCallRow call={call} />);
  const card = screen.getByTestId("review-comment-card");
  expect(card.textContent).toContain("Commented on src/foo.ts:40");
  expect(screen.getByText("Reviewer")).toBeDefined();
  expect(screen.getByText(comment.note)).toBeDefined();
  expect(screen.queryByText(comment.lineText)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Quoted lines" }));
  expect(screen.getByText(comment.lineText)).toBeDefined();
});

it("keeps an inclusive range and renders body and source as plain text", () => {
  const value = { ...comment, path: "src/file with spaces.ts", endLine: 43, note: "<img src=x onerror=alert(1)>\nSecond line", lineText: "<script>alert(1)</script>" };
  const { container } = render(<ToolCallRow call={{ ...call, input: value }} />);
  expect(screen.getByTestId("review-comment-card").textContent).toContain("src/file with spaces.ts:40-43");
  expect(container.textContent).toContain(value.note);
  expect(container.querySelector("img, script")).toBeNull();
});

it("never claims a pending, interrupted or failed call was saved", () => {
  const { rerender } = render(<ToolCallRow call={{ ...call, result: undefined }} />);
  expect(screen.getByText("Commenting on")).toBeDefined();
  expect(screen.queryByText("Commented on")).toBeNull();
  rerender(<ToolCallRow call={{ ...call, result: undefined, abandoned: true }} />);
  expect(screen.getByText("Comment interrupted on")).toBeDefined();
  rerender(<ToolCallRow call={{ ...call, result: { text: "Line is past the end of the file.", isError: true } }} />);
  expect(screen.getByText("Couldn't comment on")).toBeDefined();
  expect(screen.getByText("Line is past the end of the file.")).toBeDefined();
  expect(screen.queryByText(comment.note)).toBeNull();
});

it("leaves shell calls and malformed control events in the ordinary tool row", () => {
  const { rerender } = render(<ToolCallRow call={{ ...call, name: "Bash", toolType: "shell", input: { command: 'echo "Commented on foo.ts:40"' } }} />);
  expect(screen.queryByTestId("review-comment-card")).toBeNull();
  for (const input of [null, { ...comment, startLine: 0 }, { ...comment, endLine: 39 }, { ...comment, author: null }]) {
    rerender(<ToolCallRow call={{ ...call, input }} />);
    expect(screen.queryByTestId("review-comment-card")).toBeNull();
  }
});

it("mounts only a bounded preview of large or legacy quotes when expanded", () => {
  const quote = Array.from({ length: 1000 }, (_, i) => `quoted ${i}`).join("\n");
  const { container } = render(<ToolCallRow call={{ ...call, input: { ...comment, startLine: 1, endLine: 1000, lineText: quote } }} />);
  expect(container.querySelector("pre")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Quoted lines (preview of 1000 lines)" }));
  const preview = container.querySelector("pre")!;
  expect(preview.textContent?.split("\n")).toHaveLength(20);
  expect(preview.textContent).toContain("quoted 19");
  expect(preview.textContent).not.toContain("quoted 20");
});

it("shows an agent's answer to a comment, and says it was given only once it was", () => {
  const answered: ToolCall = { ...call, callId: "review-answer:1", name: "terminalx.review.answer", input: { noteId: "comment-1", path: "src/foo.ts", startLine: 40, endLine: 41, text: "Done, and there is a test." } };
  const { rerender } = render(<ToolCallRow call={answered} />);
  expect(screen.getByTestId("review-answer-card").textContent).toContain("Answered your comment on src/foo.ts:40-41");
  expect(screen.getByText("Done, and there is a test.")).toBeDefined();
  rerender(<ToolCallRow call={{ ...answered, result: { text: "This comment was not sent to this chat.", isError: true } }} />);
  expect(screen.getByText("Couldn't answer your comment on")).toBeDefined();
});
