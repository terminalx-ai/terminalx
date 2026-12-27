import { cleanup, fireEvent, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CombinedDiffView } from "./CombinedDiffView";
import {
  createInlineDiffCommentStore,
  createReviewedFilesStore,
  type CombinedDiffFileInput,
} from "@/lib/diffReview";
import type { GitSource } from "@/lib/gitSource";
import type { ChangedFile } from "@/types/session";
import { getDraft, setDraft } from "@/lib/drafts";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

afterEach(cleanup);

const sampleFiles: CombinedDiffFileInput[] = [
  {
    path: "src/alpha.ts",
    status: "modified",
    before: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
    after: "const a = 1;\nconst b = 20;\nconst c = 30;\n",
  },
  {
    path: "src/beta.ts",
    status: "added",
    before: "",
    after: "export function greet() {\n  return 'hi';\n}\n",
  },
];

describe("CombinedDiffView", () => {
  it("renders multi-file diffs, toggles Unified/Split, and supports j/k keyboard navigation", () => {
    const reviewedStore = createReviewedFilesStore("ws-nav");
    const commentStore = createInlineDiffCommentStore();

    render(
      <CombinedDiffView
        workspaceKey="ws-nav"
        files={sampleFiles}
        reviewedStore={reviewedStore}
        commentStore={commentStore}
      />,
    );

    expect(screen.getByText("0 of 2 viewed")).toBeTruthy();
    expect(screen.getByTestId("unified-diff-src/alpha.ts")).toBeTruthy();
    expect(screen.getByTestId("unified-diff-src/beta.ts")).toBeTruthy();

    // First file active initially; press j -> second file; press k -> back to first.
    const view = screen.getByTestId("combined-diff-view");
    expect(screen.getByTestId("combined-file-src/alpha.ts").getAttribute("data-active")).toBe("true");
    fireEvent.keyDown(view, { key: "j" });
    expect(screen.getByTestId("combined-file-src/beta.ts").getAttribute("data-active")).toBe("true");
    fireEvent.keyDown(view, { key: "k" });
    expect(screen.getByTestId("combined-file-src/alpha.ts").getAttribute("data-active")).toBe("true");

    // Toggle to Split view.
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Side by side" }));
    expect(screen.getByTestId("split-diff-src/alpha.ts")).toBeTruthy();
    expect(screen.getByTestId("split-diff-src/beta.ts")).toBeTruthy();
  });

  it("tracks reviewed checkboxes and automatically resets with stale badge when a file changes", () => {
    const reviewedStore = createReviewedFilesStore("ws-stale");
    const commentStore = createInlineDiffCommentStore();

    const { rerender } = render(
      <CombinedDiffView
        workspaceKey="ws-stale"
        files={sampleFiles}
        reviewedStore={reviewedStore}
        commentStore={commentStore}
      />,
    );

    const alphaBox = screen.getByRole("checkbox", { name: "Mark src/alpha.ts as reviewed" });
    fireEvent.click(alphaBox);
    expect(alphaBox).toHaveProperty("checked", true);
    expect(screen.getByText("1 of 2 viewed")).toBeTruthy();

    // Agent edits src/alpha.ts again -> content hash changes -> auto-resets!
    const updatedFiles: CombinedDiffFileInput[] = [
      { ...sampleFiles[0], after: "const a = 1;\nconst b = 999;\nconst c = 30;\n" },
      sampleFiles[1],
    ];
    rerender(
      <CombinedDiffView
        workspaceKey="ws-stale"
        files={updatedFiles}
        reviewedStore={reviewedStore}
        commentStore={commentStore}
      />,
    );

    expect(screen.getByRole("checkbox", { name: "Mark src/alpha.ts as reviewed" })).toHaveProperty(
      "checked",
      false,
    );
    expect(screen.getByTestId("stale-badge-src/alpha.ts")).toBeTruthy();
    expect(screen.getByText("0 of 2 viewed")).toBeTruthy();
  });

  it("supports multi-line gutter range commenting and sends review comments into chat composer", () => {
    const reviewedStore = createReviewedFilesStore("ws-comments");
    const commentStore = createInlineDiffCommentStore();
    const onSend = vi.fn();
    setDraft("tab-combined-1", "");

    render(
      <CombinedDiffView
        workspaceKey="ws-comments"
        files={sampleFiles}
        reviewTabId="tab-combined-1"
        onSendCommentsToChat={onSend}
        reviewedStore={reviewedStore}
        commentStore={commentStore}
      />,
    );

    // Click line 2 then Shift-click line 3 in src/alpha.ts (new side).
    const line2Btn = screen.getByRole("button", { name: "Comment on src/alpha.ts line 2 (new)" });
    const line3Btn = screen.getByRole("button", { name: "Comment on src/alpha.ts line 3 (new)" });
    fireEvent.mouseDown(line2Btn, { button: 0 });
    fireEvent.mouseUp(line2Btn);
    fireEvent.mouseDown(line3Btn, { button: 0, shiftKey: true });
    fireEvent.mouseUp(line3Btn);

    const textarea = screen.getByRole("textbox", {
      name: "Review comment for src/alpha.ts L2-L3",
    });
    fireEvent.change(textarea, { target: { value: "Use named constants for 20 and 30." } });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));

    expect(screen.getByText("Use named constants for 20 and 30.")).toBeTruthy();
    expect(screen.getByText("1 pending review comment")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Send 1 review comment to Chat" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toContain("src/alpha.ts:L2-L3");
    expect(onSend.mock.calls[0][0]).toContain("Use named constants for 20 and 30.");

    // Also verify default reviewTabId draft injection when onSendCommentsToChat is omitted.
    cleanup();
    const commentStore2 = createInlineDiffCommentStore();
    commentStore2.addComment({
      filePath: "src/beta.ts",
      side: "new",
      startLine: 1,
      endLine: 2,
      body: "Add JSDoc comment.",
    });
    render(
      <CombinedDiffView
        workspaceKey="ws-comments-2"
        files={sampleFiles}
        reviewTabId="tab-combined-1"
        reviewedStore={createReviewedFilesStore("ws-comments-2")}
        commentStore={commentStore2}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send 1 review comment to Chat" }));
    expect(getDraft("tab-combined-1")).toContain("src/beta.ts:L1-L2");
    expect(getDraft("tab-combined-1")).toContain("Add JSDoc comment.");
  });

  it("loads live file contents from GitSource when wired to ChangedFile entries", async () => {
    const source = {
      key: "local:/repo",
      fileContentsAt: vi.fn(async (path: string) =>
        path === "src/live.ts"
          ? { before: "const x = 1;\n", after: "const x = 2;\n" }
          : { before: null, after: "new\n" },
      ),
      errorMessage: String,
    } as unknown as GitSource;
    const changedFiles: ChangedFile[] = [
      { path: "src/live.ts", status: "modified", additions: 1, deletions: 1, blobHash: "blob-1" },
    ];

    render(
      <CombinedDiffView
        workspaceKey="local:/repo"
        source={source}
        changedFiles={changedFiles}
        base="base-sha"
        head="head-sha"
        reviewedStore={createReviewedFilesStore("ws-live")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("const x = 2;")).toBeTruthy();
    });
    expect(source.fileContentsAt).toHaveBeenCalledWith("src/live.ts", "base-sha", "head-sha");
  });

  it("supports collapse-all/expand-all and filtering by unreviewed or stale files", () => {
    const reviewedStore = createReviewedFilesStore("ws-filter");
    const commentStore = createInlineDiffCommentStore();

    render(
      <CombinedDiffView
        workspaceKey="ws-filter"
        files={sampleFiles}
        reviewedStore={reviewedStore}
        commentStore={commentStore}
      />,
    );

    // Collapse all then expand all
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    expect(screen.getByTestId("combined-toggle-all").textContent).toBe("Collapse all files");
    fireEvent.click(screen.getByTestId("combined-toggle-all"));
    expect(screen.queryByTestId("unified-diff-src/alpha.ts")).toBeNull();
    expect(screen.queryByTestId("unified-diff-src/beta.ts")).toBeNull();
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    expect(screen.getByTestId("combined-toggle-all").textContent).toBe("Expand all files");
    fireEvent.click(screen.getByTestId("combined-toggle-all"));
    expect(screen.getByTestId("unified-diff-src/alpha.ts")).toBeTruthy();

    // Mark alpha reviewed, then filter to unreviewed -> only beta remains.
    fireEvent.click(screen.getByRole("checkbox", { name: "Mark src/alpha.ts as reviewed" }));
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByTestId("reviewed-filter-unreviewed"));
    // What narrows the list is said on the bar, where it can be taken off.
    expect(screen.getByRole("button", { name: "Remove filter: Not viewed yet" })).toBeTruthy();
    expect(screen.queryByTestId("combined-file-src/alpha.ts")).toBeNull();
    expect(screen.getByTestId("combined-file-src/beta.ts")).toBeTruthy();

    // Mark beta reviewed too -> shows calm empty filter state with Show all files button.
    fireEvent.click(screen.getByRole("checkbox", { name: "Mark src/beta.ts as reviewed" }));
    expect(screen.getByTestId("combined-filter-empty")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all files" }));
    expect(screen.getByTestId("combined-file-src/alpha.ts")).toBeTruthy();
    expect(screen.getByTestId("combined-file-src/beta.ts")).toBeTruthy();
  });

  it("renders turn-review layout with Agent Edits sidebar navigation and expandable context gaps", () => {
    const beforeLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const afterLines = [...beforeLines];
    afterLines[1] = "line 2 edited";
    afterLines[35] = "line 36 edited";

    const longFiles: CombinedDiffFileInput[] = [
      {
        path: "src-tauri/src/session.rs",
        status: "modified",
        before: `${beforeLines.join("\n")}\n`,
        after: `${afterLines.join("\n")}\n`,
      },
      {
        path: "src/components/chat/TurnBlock.tsx",
        status: "modified",
        before: "export const x = 1;\n",
        after: "export const x = 2;\n",
      },
    ];

    render(
      <CombinedDiffView
        workspaceKey="ws-turn-review"
        files={longFiles}
        turnReviewMode
        showAgentEditsRail
        reviewedStore={createReviewedFilesStore("ws-turn-review")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    // Compact turn-review layout hides the secondary toolbar and shows the Agent Edits rail.
    expect(screen.queryByTestId("combined-sticky-header")).toBeNull();
    const rail = screen.getByTestId("agent-edits-rail");
    expect(rail.textContent).toContain("Agent edits");
    expect(rail.textContent).toContain("session.rs");
    expect(rail.textContent).toContain("TurnBlock.tsx");

    // Clicking an item in the Agent Edits rail activates that file section.
    fireEvent.click(screen.getByTestId("agent-edit-item-src/components/chat/TurnBlock.tsx"));
    expect(
      screen.getByTestId("combined-file-src/components/chat/TurnBlock.tsx").getAttribute("data-active"),
    ).toBe("true");

    // Expandable context gap between hunk 1 (around line 2) and hunk 2 (around line 36).
    const gap = screen.getByTestId("diff-gap-src-tauri/src/session.rs-1");
    expect(gap.textContent).toContain("more lines");
    // Semantic type-scale only (no arbitrary text-[10px]).
    expect(gap.innerHTML).not.toContain("text-[10px]");
    fireEvent.click(
      within(gap).getByRole("button", { name: "Expand 10 lines down in src-tauri/src/session.rs" }),
    );
    expect(screen.getByText("line 6")).toBeTruthy();
  });

  it("floats forced Agent Edits rail as an overlay below 680px so narrow panels never crush diff code", () => {
    const files: CombinedDiffFileInput[] = [
      {
        path: "src/components/changes/very-long-component-filename-for-narrow-panel-truncation.tsx",
        status: "modified",
        before: "const a = 1;\n",
        after: "const a = 2;\n",
      },
    ];
    const onCloseRail = vi.fn();
    render(
      <CombinedDiffView
        workspaceKey="ws-narrow-rail"
        files={files}
        turnReviewMode
        showAgentEditsRail
        forceAgentEditsRail
        onCloseAgentEditsRail={onCloseRail}
        reviewedStore={createReviewedFilesStore("ws-narrow-rail")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    const rail = screen.getByTestId("agent-edits-rail");
    expect(rail.className).toContain("absolute");
    expect(rail.className).toContain("@[680px]:static");
    const item = screen.getByTestId(
      "agent-edit-item-src/components/changes/very-long-component-filename-for-narrow-panel-truncation.tsx",
    );
    expect(item.className).toContain("focus-visible:ring-inset");
    expect(item.className).toContain("min-w-0");

    // Backdrop click, Escape, and picking a file all request dismissing the narrow overlay.
    fireEvent.click(screen.getByTestId("agent-edits-rail-backdrop"));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(item);
    expect(onCloseRail).toHaveBeenCalledTimes(3);
  });

  it("uses opaque bg-popover on sticky headers over scrollers in both standard and turn-review modes", () => {
    const files: CombinedDiffFileInput[] = [
      {
        path: "src/app.ts",
        status: "modified",
        before: "const a = 1;\n",
        after: "const a = 2;\n",
      },
    ];
    const { rerender } = render(
      <CombinedDiffView
        workspaceKey="ws-opaque-headers"
        files={files}
        reviewedStore={createReviewedFilesStore("ws-opaque-headers")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );
    const stickyBar = screen.getByTestId("combined-sticky-header");
    expect(stickyBar.className).toContain("bg-popover");
    expect(stickyBar.className).not.toContain("bg-card");
    const fileHeader = screen.getByTestId("combined-file-src/app.ts").querySelector("header")!;
    expect(fileHeader.className).toContain("bg-popover");
    expect(fileHeader.className).not.toContain("bg-card");

    rerender(
      <CombinedDiffView
        workspaceKey="ws-opaque-headers"
        files={files}
        turnReviewMode
        reviewedStore={createReviewedFilesStore("ws-opaque-headers")}
        commentStore={createInlineDiffCommentStore()}
      />,
    );
    const turnHeader = screen.getByTestId("combined-file-src/app.ts").querySelector("header")!;
    expect(turnHeader.className).toContain("bg-popover");
    expect(turnHeader.className).not.toContain("bg-card");
  });
});
