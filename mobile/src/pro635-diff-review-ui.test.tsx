// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { SessionChangesModal } from "./components/SessionChangesModal";
import type { HostApi } from "./data/host-api";
import type { ReviewComment, ReviewedFileEntry } from "./data/phase2-types";

const shareSpy = vi.hoisted(() => vi.fn(async () => ({ action: "sharedAction" })));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000002" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} role={accessibilityRole === "alert" ? "alert" : undefined}>
      {children}
    </div>
  );
  return {
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Share: { share: shareSpy },
    Image: ({ source, accessibilityLabel }: any) => <img src={source?.uri} alt={accessibilityLabel ?? ""} />,
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, editable = true }: any) => (
      <textarea
        aria-label={accessibilityLabel}
        value={value}
        disabled={!editable}
        placeholder={placeholder}
        onChange={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    Platform: { OS: "ios", select: ({ default: fallback }: Record<string, string>) => fallback },
    useColorScheme: () => "dark",
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
      visible ? <div role="dialog">{children}</div> : null,
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState }: any) => (
      <button
        type="button"
        role={
          accessibilityRole === "tab"
            ? "tab"
            : accessibilityRole === "checkbox"
              ? "checkbox"
              : "button"
        }
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityState?.selected}
        aria-checked={accessibilityState?.checked}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    FlatList: ({ data, renderItem }: any) => (
      <div>{(data ?? []).map((item: unknown, index: number) => <div key={index}>{renderItem({ item, index })}</div>)}</div>
    ),
  };
});

vi.mock("./ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette: {
      page: "#111113",
      card: "#1a1a1d",
      raised: "#212124",
      selected: "#2c2c30",
      ink: "#f2f2f3",
      muted: "#a0a0a6",
      faint: "#6b6b72",
      accent: "#e3b45e",
      accentInk: "#1a1204",
      success: "#55b979",
      warning: "#d6a744",
      info: "#5b8def",
      danger: "#db695f",
      border: "#333338",
      terminal: "#050506",
    },
  }),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  shareSpy.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === label || el.textContent === label,
  );

const textareaByLabel = (label: string) =>
  container.querySelector(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement | null;

const setTextareaValue = async (el: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

function makeWorkspaceClient(initialFileText = "export const version = 1;\n") {
  let fileText = initialFileText;
  const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "git.repositories") {
      return { repositories: [{ repo: ".", branch: "feat/diff-review", head: "abc1234", remote: "origin", defaultBranch: "main" }] };
    }
    if (method === "git.status") {
      return {
        repository: true,
        repo: ".",
        branch: "feat/diff-review",
        head: "abc1234",
        upstream: null,
        ahead: 0,
        behind: 0,
        defaultBranch: "main",
        aheadOfBase: 1,
        dirty: true,
        operation: null,
        conflicted: [],
        files: [
          { path: "src/app.ts", index: " ", worktree: "M" },
          { path: "src/helper.ts", index: " ", worktree: "M" },
        ],
      };
    }
    if (method === "git.workingChanges") {
      return {
        repo: ".",
        head: "abc1234",
        truncated: false,
        files: [
          { path: "src/app.ts", status: "modified", additions: 2, deletions: 1 },
          { path: "src/helper.ts", status: "modified", additions: 1, deletions: 0 },
        ],
      };
    }
    if (method === "git.fileContents") {
      return {
        before: "const a = 1;\nconst b = 2;\n",
        after: "const a = 1;\nconst b = 3;\nconst c = 4;\n",
      };
    }
    if (method === "fs.list") {
      return {
        path: params?.path ?? "",
        truncated: false,
        entries: [
          { name: "src", path: "src", kind: "directory", size: 0, modifiedMs: null },
          { name: "app.ts", path: "app.ts", kind: "file", size: Buffer.byteLength(fileText, "utf8"), modifiedMs: 1700000000000 },
        ],
      };
    }
    if (method === "fs.stat") {
      return {
        name: "app.ts",
        kind: "file",
        size: Buffer.byteLength(fileText, "utf8"),
        modifiedMs: 1700000000000,
      };
    }
    if (method === "fs.read") {
      return {
        path: String(params?.path ?? "app.ts"),
        size: Buffer.byteLength(fileText, "utf8"),
        version: "v1",
        offset: 0,
        eof: true,
        etag: "etag-1",
        binary: false,
        mediaType: null,
        dataB64: Buffer.from(fileText, "utf8").toString("base64"),
      };
    }
    return {};
  });

  const setFileText = (next: string) => {
    fileText = next;
  };
  return { client: { call, mutate: vi.fn() } as unknown as WorkspaceRpcClient, setFileText };
}

function makeReviewHostApi(options: {
  diffReview?: boolean;
  fsWrite?: boolean;
  canDrive?: boolean;
  initialComments?: ReviewComment[];
  initialReviewed?: ReviewedFileEntry[];
  conflictOnFirstWrite?: boolean;
} = {}) {
  const {
    diffReview = true,
    fsWrite = true,
    canDrive = true,
    conflictOnFirstWrite = false,
  } = options;

  let comments: ReviewComment[] = [...(options.initialComments ?? [])];
  let reviewedFiles: ReviewedFileEntry[] = [...(options.initialReviewed ?? [])];
  let writeAttempts = 0;

  const pendingCount = () => comments.filter((c) => !c.sent).length;

  const api = {
    hasGitNetworkPr: vi.fn(async () => false),
    hasDiffReview: vi.fn(async () => diffReview),
    hasFsWrite: vi.fn(async () => fsWrite),
    canDrive: vi.fn(async () => canDrive),
    onFeaturesChanged: vi.fn(() => () => undefined),
    reviewListComments: vi.fn(async () => ({
      sessionId: "sess-1",
      comments: [...comments],
      pendingCount: pendingCount(),
    })),
    reviewReviewedFiles: vi.fn(async () => ({
      sessionId: "sess-1",
      files: [...reviewedFiles],
    })),
    reviewAddComment: vi.fn(async (params: any) => {
      const created: ReviewComment = {
        id: `rc-${comments.length + 1}`,
        revision: 1,
        path: params.path,
        side: params.side,
        startLine: params.startLine,
        endLine: params.endLine,
        lineText: params.lineText,
        contextBefore: params.contextBefore ?? [],
        contextAfter: params.contextAfter ?? [],
        textHash: "th",
        anchorHash: "ah",
        author: { kind: "user", name: "Paresh" },
        createdAt: "2026-12-11T10:00:00Z",
        note: params.note,
        sent: false,
        outdated: false,
      };
      comments = [...comments, created];
      return {
        ok: true as const,
        value: { sessionId: "sess-1", comment: created, comments: [...comments], pendingCount: pendingCount() },
      };
    }),
    reviewUpdateComment: vi.fn(async (params: any) => {
      comments = comments.map((c) =>
        c.id === params.id ? { ...c, note: params.note, revision: c.revision + 1 } : c,
      );
      const updated = comments.find((c) => c.id === params.id)!;
      return {
        ok: true as const,
        value: { sessionId: "sess-1", comment: updated, comments: [...comments], pendingCount: pendingCount() },
      };
    }),
    reviewDeleteComment: vi.fn(async (params: any) => {
      comments = comments.filter((c) => c.id !== params.id);
      return {
        ok: true as const,
        value: { sessionId: "sess-1", deletedId: params.id, comments: [...comments], pendingCount: pendingCount() },
      };
    }),
    reviewSetFileReviewed: vi.fn(async (params: any) => {
      const others = reviewedFiles.filter((f) => f.path !== params.path);
      reviewedFiles = [
        ...others,
        { path: params.path, reviewed: params.reviewed, reviewedAt: "2026-12-11T10:05:00Z" },
      ];
      return {
        ok: true as const,
        value: { sessionId: "sess-1", path: params.path, reviewed: params.reviewed, files: [...reviewedFiles] },
      };
    }),
    reviewSubmitToAgent: vi.fn(async (params: any) => {
      const submittedIds = comments.filter((c) => !c.sent).map((c) => c.id);
      comments = comments.map((c) => ({ ...c, sent: true }));
      return {
        ok: true as const,
        value: {
          sessionId: "sess-1",
          tabId: params.tabId,
          submittedCount: submittedIds.length,
          submittedIds,
          queued: false,
          comments: [...comments],
          pendingCount: 0,
        },
      };
    }),
    fsWrite: vi.fn(async (params: any) => {
      writeAttempts += 1;
      if (conflictOnFirstWrite && writeAttempts === 1 && (params.expectedEtag || params.expectedMtimeMs)) {
        return {
          ok: false as const,
          code: "conflict",
          message: "app.ts was modified externally on disk.",
        };
      }
      return {
        ok: true as const,
        value: {
          path: params.path,
          etag: `etag-${writeAttempts + 1}`,
          size: Buffer.byteLength(params.text ?? "", "utf8"),
          mtimeMs: 1700000099000,
          version: `v${writeAttempts + 1}`,
        },
      };
    }),
    fsMkdir: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { path: params.path, created: true },
    })),
    fsRename: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { from: params.from, to: params.to },
    })),
    fsDelete: vi.fn(async (params: any) => ({
      ok: true as const,
      value: { path: params.path, deleted: true as const },
    })),
  };

  return api as unknown as HostApi & typeof api;
}

describe("PRO-635 Inline Diff Comments, Reviewed-Files Tracking & Worktree File Editor UI", () => {
  it("adds, edits, deletes inline diff comments via line gutter and submits batch to agent", async () => {
    const { client } = makeWorkspaceClient();
    const hostApi = makeReviewHostApi();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feat/diff-review"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          activeTabId="tab-1"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Inspect diff for src/app.ts")).toBeDefined();
    });
    await act(async () => button("Inspect diff for src/app.ts")!.click());

    await vi.waitFor(() => {
      expect(button("Comment on line 2")).toBeDefined();
    });

    // Tap line 2 gutter -> opens InlineCommentComposer
    await act(async () => button("Comment on line 2")!.click());
    await setTextareaValue(textareaByLabel("Inline review comment note")!, "Use a descriptive constant name");
    await act(async () => button("Add inline comment")!.click());

    await vi.waitFor(() => {
      expect(hostApi.reviewAddComment).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          path: "src/app.ts",
          startLine: 2,
          note: "Use a descriptive constant name",
        }),
      );
      expect(container.textContent).toContain("Use a descriptive constant name");
      expect(container.textContent).toContain("Review Comments (1)");
    });

    // Edit inline comment
    await act(async () => button("Edit comment rc-1")!.click());
    await setTextareaValue(textareaByLabel("Edit note for comment rc-1")!, "Rename b to timeoutMs");
    await act(async () => button("Save edited comment")!.click());
    await vi.waitFor(() => {
      expect(hostApi.reviewUpdateComment).toHaveBeenCalledWith(
        expect.objectContaining({ id: "rc-1", revision: 1, note: "Rename b to timeoutMs" }),
      );
      expect(container.textContent).toContain("Rename b to timeoutMs");
    });

    // Submit batch via floating ReviewBatchBar
    await act(async () => button("Send all 1 review comments to agent")!.click());
    await vi.waitFor(() => {
      expect(hostApi.reviewSubmitToAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "sess-1", tabId: "tab-1" }),
      );
    });

    // Delete comment
    await act(async () => button("Delete comment rc-1")!.click());
    await vi.waitFor(() => {
      expect(hostApi.reviewDeleteComment).toHaveBeenCalledWith(
        expect.objectContaining({ id: "rc-1" }),
      );
    });
  });

  it("tracks reviewed files progress, toggles reviewed checkboxes, and filters with Hide reviewed files", async () => {
    const { client } = makeWorkspaceClient();
    const hostApi = makeReviewHostApi({
      initialReviewed: [{ path: "src/app.ts", reviewed: true, reviewedAt: "2026-12-11T09:00:00Z" }],
    });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="feat/diff-review"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("1 / 2 reviewed");
      expect(container.textContent).toContain("(50%)");
    });

    // Hide reviewed files removes src/app.ts from visible list
    await act(async () => button("Hide reviewed files")!.click());
    expect(button("Inspect diff for src/app.ts")).toBeUndefined();
    expect(button("Inspect diff for src/helper.ts")).toBeDefined();

    // Open src/helper.ts and toggle Reviewed checkbox in DiffViewer header
    await act(async () => button("Inspect diff for src/helper.ts")!.click());
    await vi.waitFor(() => {
      expect(button("Mark src/helper.ts as reviewed")).toBeDefined();
    });
    await act(async () => button("Mark src/helper.ts as reviewed")!.click());
    await vi.waitFor(() => {
      expect(hostApi.reviewSetFileReviewed).toHaveBeenCalledWith(
        expect.objectContaining({ path: "src/helper.ts", reviewed: true }),
      );
      expect(container.textContent).toContain("2 / 2 reviewed");
    });
  });

  it("supports CodeView Read|Edit mode, unsaved guard, and external-edit conflict Reload / Overwrite", async () => {
    const { client, setFileText } = makeWorkspaceClient("export const version = 1;\n");
    const hostApi = makeReviewHostApi({ conflictOnFirstWrite: true });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="editor"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          initialTab="files"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("Open file app.ts")).toBeDefined();
    });
    await act(async () => button("Open file app.ts")!.click());

    await vi.waitFor(() => {
      expect(button("Edit mode")).toBeDefined();
    });

    // Switch to Edit mode and modify file
    await act(async () => button("Edit mode")!.click());
    await setTextareaValue(textareaByLabel("Edit app.ts")!, "export const version = 2;\n");
    expect(container.textContent).toContain("Unsaved");

    // Trying to switch back to Read mode triggers unsaved guard
    await act(async () => button("Read mode")!.click());
    expect(container.textContent).toContain("Discard unsaved changes?");
    await act(async () => button("Keep editing")!.click());

    // Saving hits optimistic concurrency conflict -> shows External edit conflict alert
    await act(async () => button("Save file")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("External edit conflict");
      expect(button("Reload file from disk")).toBeDefined();
      expect(button("Overwrite file on disk")).toBeDefined();
    });

    // Overwrite succeeds without expectedMtimeMs/expectedEtag
    await act(async () => button("Overwrite file on disk")!.click());
    await vi.waitFor(() => {
      expect(hostApi.fsWrite).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("export const version = 2;");
    });

    // Reload path test
    setFileText("export const version = 99;\n");
    await act(async () => button("Edit mode")!.click());
    await setTextareaValue(textareaByLabel("Edit app.ts")!, "export const version = 3;\n");
    // Cancel + Discard returns to Read mode without calling fsWrite again
    await act(async () => button("Cancel editing file")!.click());
    await act(async () => button("Discard unsaved edits")!.click());
    expect(hostApi.fsWrite).toHaveBeenCalledTimes(2);
  });

  it("supports Worktree Files + menu (New File / New Folder) and row actions (Rename, Share, Delete)", async () => {
    const { client } = makeWorkspaceClient();
    const hostApi = makeReviewHostApi();

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="files-mgmt"
          client={client}
          hostApi={hostApi}
          sessionId="sess-1"
          initialTab="files"
          deviceScope="driver"
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(button("New file or folder")).toBeDefined();
      expect(button("Actions for app.ts")).toBeDefined();
    });

    // Create New File via + menu (rejects traversal first)
    await act(async () => button("New file or folder")!.click());
    await setTextareaValue(textareaByLabel("New file path")!, "../escape.ts");
    await act(async () => button("Create file")!.click());
    expect(container.textContent).toContain("cannot use absolute paths or parent traversal");
    expect(hostApi.fsWrite).not.toHaveBeenCalled();

    await setTextareaValue(textareaByLabel("New file path")!, "notes.ts");
    await setTextareaValue(textareaByLabel("New file content")!, "export const n = 1;\n");
    await act(async () => button("Create file")!.click());
    expect(hostApi.fsWrite).toHaveBeenCalledWith(
      expect.objectContaining({ path: "notes.ts", expectedMtimeMs: null }),
    );

    // Create New Folder via + menu
    await act(async () => button("New file or folder")!.click());
    await act(async () => button("New Folder")!.click());
    await setTextareaValue(textareaByLabel("New folder path")!, "utils");
    await act(async () => button("Create folder")!.click());
    expect(hostApi.fsMkdir).toHaveBeenCalledWith(expect.objectContaining({ path: "utils", recursive: true }));

    // Row actions: Rename, Share, Delete with confirmation
    await act(async () => button("Actions for app.ts")!.click());
    await act(async () => button("Rename app.ts")!.click());
    await setTextareaValue(textareaByLabel("Rename target path")!, "app-v2.ts");
    await act(async () => button("Save rename")!.click());
    expect(hostApi.fsRename).toHaveBeenCalledWith(expect.objectContaining({ from: "app.ts", to: "app-v2.ts" }));

    await act(async () => button("Actions for app.ts")!.click());
    await act(async () => button("Share app.ts")!.click());
    await vi.waitFor(() => {
      expect(shareSpy).toHaveBeenCalledWith(expect.objectContaining({ title: "app.ts" }));
    });

    await act(async () => button("Actions for app.ts")!.click());
    await act(async () => button("Delete app.ts")!.click());
    expect(container.textContent).toContain("Delete “app.ts”?");
    await act(async () => button("Confirm delete app.ts")!.click());
    expect(hostApi.fsDelete).toHaveBeenCalledWith(expect.objectContaining({ path: "app.ts", recursive: false }));
  });

  it("hides mutation controls in Viewer mode for both diff review and file editing", async () => {
    const { client } = makeWorkspaceClient();
    const viewerHost = makeReviewHostApi({
      canDrive: false,
      initialComments: [
        {
          id: "rc-existing",
          revision: 1,
          path: "src/app.ts",
          side: "after",
          startLine: 2,
          endLine: 2,
          lineText: "const b = 3;",
          contextBefore: [],
          contextAfter: [],
          textHash: "t",
          anchorHash: "a",
          author: { kind: "user", name: "Desktop" },
          createdAt: "2026-12-11T09:00:00Z",
          note: "Desktop synced comment",
          sent: false,
          outdated: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SessionChangesModal
          visible
          title="viewer-review"
          client={client}
          hostApi={viewerHost}
          sessionId="sess-1"
          deviceScope="viewer"
          canDrive={false}
          onClose={vi.fn()}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Review Comments (1)");
      expect(container.textContent).toContain("View only");
    });

    await act(async () => button("Inspect diff for src/app.ts")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Desktop synced comment");
    });
    expect(button("Comment on line 2")).toBeUndefined();
    expect(button("Edit comment rc-existing")).toBeUndefined();
    expect(button("Delete comment rc-existing")).toBeUndefined();

    await act(async () => button("Files")!.click());
    await vi.waitFor(() => {
      expect(button("Open file app.ts")).toBeDefined();
    });
    expect(button("New file or folder")).toBeUndefined();

    await act(async () => button("Open file app.ts")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("export const version = 1;");
    });
    expect(button("Edit mode")).toBeUndefined();
  });
});
