import { cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InlineCommentComposer,
  InlineCommentThreadCard,
  PendingReviewCommentsBar,
} from "./InlineDiffComments";
import type { InlineDiffComment } from "@/lib/diffReview";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

afterEach(cleanup);

const sampleComment: InlineDiffComment = {
  id: "c1",
  filePath: "src/auth.ts",
  side: "new",
  startLine: 10,
  endLine: 14,
  body: "Validate token expiry before trusting claims.",
  codeExcerpt: "+const claims = decode(token);",
  resolved: false,
  createdAt: 1000,
  updatedAt: 1000,
};

describe("InlineDiffComments UI components", () => {
  it("submits and cancels in InlineCommentComposer via button and keyboard shortcuts", () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();

    render(
      <InlineCommentComposer
        range={{ filePath: "src/auth.ts", side: "new", startLine: 10, endLine: 14 }}
        codeExcerpt="+const claims = decode(token);"
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );

    const textarea = screen.getByRole("textbox", {
      name: "Review comment for src/auth.ts L10-L14",
    });
    const addButton = screen.getByRole("button", { name: "Add comment" });
    expect(addButton).toHaveProperty("disabled", true);

    fireEvent.change(textarea, { target: { value: "Check signature too." } });
    expect(addButton).toHaveProperty("disabled", false);

    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledWith("Check signature too.");

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("supports inline edit, resolve toggle, and delete in InlineCommentThreadCard", () => {
    const onUpdate = vi.fn();
    const onDelete = vi.fn();
    const onToggleResolve = vi.fn();

    render(
      <InlineCommentThreadCard
        comment={sampleComment}
        onUpdate={onUpdate}
        onDelete={onDelete}
        onToggleResolve={onToggleResolve}
      />,
    );

    expect(screen.getByText("L10-L14")).toBeTruthy();
    expect(screen.getByText("Validate token expiry before trusting claims.")).toBeTruthy();

    // Edit inline
    fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
    const editBox = screen.getByRole("textbox");
    fireEvent.change(editBox, { target: { value: "Verify exp and nbf claims." } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onUpdate).toHaveBeenCalledWith("c1", "Verify exp and nbf claims.");

    // Resolve and delete
    fireEvent.click(screen.getByRole("button", { name: "Resolve comment" }));
    expect(onToggleResolve).toHaveBeenCalledWith("c1");

    fireEvent.click(screen.getByRole("button", { name: "Delete comment" }));
    expect(onDelete).toHaveBeenCalledWith("c1");
  });

  it("renders PendingReviewCommentsBar with Send N review comments to Chat action", () => {
    const onSendToChat = vi.fn();
    const onCopyPrompt = vi.fn();
    const comments: InlineDiffComment[] = [
      sampleComment,
      {
        ...sampleComment,
        id: "c2",
        filePath: "src/db.ts",
        startLine: 4,
        endLine: 4,
        body: "Use parameterized query.",
      },
      {
        ...sampleComment,
        id: "c3",
        resolved: true,
        body: "Already resolved",
      },
    ];

    render(
      <PendingReviewCommentsBar
        comments={comments}
        onSendToChat={onSendToChat}
        onCopyPrompt={onCopyPrompt}
      />,
    );

    expect(screen.getByText("2 pending review comments")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send 2 review comments to Chat" }));
    expect(onSendToChat).toHaveBeenCalledTimes(1);
    const [prompt, sent] = onSendToChat.mock.calls[0];
    expect(prompt).toContain("src/auth.ts:L10-L14");
    expect(prompt).toContain("src/db.ts:L4");
    expect(prompt).not.toContain("Already resolved");
    expect(sent).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(onCopyPrompt).toHaveBeenCalledWith(prompt);
  });

  it("shows multi-file count and supports Clear discard action in PendingReviewCommentsBar", () => {
    const onClearAll = vi.fn();
    const comments: InlineDiffComment[] = [
      sampleComment,
      {
        ...sampleComment,
        id: "c2",
        filePath: "src/db.ts",
        startLine: 4,
        endLine: 4,
        body: "Use parameterized query.",
      },
    ];

    render(
      <PendingReviewCommentsBar
        comments={comments}
        onSendToChat={() => {}}
        onClearAll={onClearAll}
      />,
    );

    expect(screen.getByText("across 2 files")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClearAll).toHaveBeenCalledTimes(1);
  });
});
