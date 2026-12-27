import { cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesPanel } from "./ChangesPanel";
import { FileDiff } from "./FileDiff";
import { DiffEditorPane } from "@/components/editor/DiffEditorPane";
import { clearPendingComposerFilesForTest, subscribeComposerFiles } from "@/lib/browserAnnotations";
import { appendToDraftAndFocus, getDraft, onDraftInjected, setDraft, useDraft } from "@/lib/drafts";
import { activeChatTabIdForSession } from "@/lib/tabFront";
import type { FileInput } from "@/lib/api";
import type { GitSource } from "@/lib/gitSource";
import type { DiffEditorEntry } from "@/lib/editors";
import type { ChangedFile, SessionEntry } from "@/types/session";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const mockSessions = vi.hoisted(() => ({
  list: [
    {
      id: "sess-review-wire",
      cwd: "/repo/wired",
      activeTab: "tab-active-chat",
      tabs: [
        { id: "tab-active-chat", harness: "claude", title: "Main chat", status: "idle" as const },
      ],
    },
  ] as unknown as SessionEntry[],
  setActiveTab: vi.fn(async () => undefined),
  selectSessionTab: vi.fn(),
  localSourceOverride: null as GitSource | null,
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ sessions: mockSessions.list }),
  useSessionSelector: <T,>(selector: (state: { sessions: SessionEntry[] }) => T) =>
    selector({ sessions: mockSessions.list }),
  setActiveTab: mockSessions.setActiveTab,
  patchTab: vi.fn(),
}));

vi.mock("@/lib/terminal", async (original) => ({
  ...(await original<typeof import("@/lib/terminal")>()),
  selectSessionTab: mockSessions.selectSessionTab,
}));

vi.mock("@/lib/gitSource", async (original) => {
  const actual = await original<typeof import("@/lib/gitSource")>();
  return {
    ...actual,
    localGitSource: (root: string) => mockSessions.localSourceOverride ?? actual.localGitSource(root),
  };
});

afterEach(() => {
  cleanup();
  clearPendingComposerFilesForTest();
  setDraft("tab-active-chat", "");
  setDraft("tab-explicit-chat", "");
  mockSessions.setActiveTab.mockClear();
  mockSessions.selectSessionTab.mockClear();
  mockSessions.localSourceOverride = null;
  mockSessions.list = [
    {
      id: "sess-review-wire",
      cwd: "/repo/wired",
      activeTab: "tab-active-chat",
      tabs: [
        { id: "tab-active-chat", harness: "claude", title: "Main chat", status: "idle" as const },
      ],
    },
  ] as unknown as SessionEntry[];
});

function LiveComposerDraftMirror({ tabId }: { tabId: string }) {
  const draft = useDraft(tabId);
  return <textarea aria-label="Active session composer" readOnly value={draft} />;
}

function makeMockGitSource(): GitSource {
  const files: ChangedFile[] = [
    {
      path: "src/app.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      blobHash: "blob-app-1",
    },
  ];
  return {
    key: "local:/repo/wired",
    cloud: false,
    canWrite: false,
    branches: vi.fn(async () => [{ name: "main", current: true }]),
    reviewRange: vi.fn(async () => ({ base: "base-sha", head: "head-sha", target: "main" })),
    changesBetween: vi.fn(async () => files),
    fileContentsAt: vi.fn(async () => ({
      before: "export const n = 1;\nexport const m = 2;\n",
      after: "export const n = 10;\nexport const m = 20;\n",
    })),
    mediaContentAt: vi.fn(async () => ({
      mime: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU68AAAAASUVORK5CYII=",
    })),
    errorMessage: String,
  } as unknown as GitSource;
}

describe("InlineDiffComments & ImageRegionAnnotator → Active Session Composer wiring", () => {
  it("routes inline diff comments from ChangesPanel (Combined mode) into the active session composer draft and notifies focus", async () => {
    const source = makeMockGitSource();
    const injectedSpy = vi.fn();
    const off = onDraftInjected("tab-active-chat", injectedSpy);
    setDraft("tab-active-chat", "Existing user note");

    try {
      render(
        <div>
          <ChangesPanel
            sessionId="sess-review-wire"
            cwd="/repo/wired"
            source={source}
            events={[]}
            version={1}
            active
            live={false}
          />
          <LiveComposerDraftMirror tabId="tab-active-chat" />
        </div>,
      );

      // Switch ChangesPanel to Combined diff mode once files load.
      fireEvent.pointerDown(await screen.findByRole("button", { name: "Changes view" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Every diff, one after another" }));

      // Wait for diff lines to load and select lines 1..2 on src/app.ts.
      const line1Btn = await screen.findByRole("button", {
        name: "Comment on src/app.ts line 1 (new)",
      });
      const line2Btn = screen.getByRole("button", {
        name: "Comment on src/app.ts line 2 (new)",
      });
      fireEvent.mouseDown(line1Btn, { button: 0 });
      fireEvent.mouseUp(line1Btn);
      fireEvent.mouseDown(line2Btn, { button: 0, shiftKey: true });
      fireEvent.mouseUp(line2Btn);

      const commentBox = screen.getByRole("textbox", {
        name: "Review comment for src/app.ts L1-L2",
      });
      fireEvent.change(commentBox, { target: { value: "Rename n and m to descriptive names." } });
      fireEvent.click(screen.getByRole("button", { name: "Add comment" }));

      // Send review comment to the active session composer.
      fireEvent.click(screen.getByRole("button", { name: "Send 1 review comment to Chat" }));

      const composer = screen.getByRole("textbox", {
        name: "Active session composer",
      }) as HTMLTextAreaElement;
      expect(composer.value).toContain("Existing user note");
      expect(composer.value).toContain("src/app.ts:L1-L2");
      expect(composer.value).toContain("Rename n and m to descriptive names.");
      expect(injectedSpy).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("respects explicit read-only reviewTabId={null} by disabling Send to Chat", async () => {
    const source = makeMockGitSource();
    render(
      <ChangesPanel
        sessionId="sess-review-wire"
        reviewTabId={null}
        cwd="/repo/wired"
        source={source}
        events={[]}
        version={1}
        active
        live={false}
      />,
    );

    fireEvent.pointerDown(await screen.findByRole("button", { name: "Changes view" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Every diff, one after another" }));

    const line1Btn = await screen.findByRole("button", {
      name: "Comment on src/app.ts line 1 (new)",
    });
    fireEvent.mouseDown(line1Btn, { button: 0 });
    fireEvent.mouseUp(line1Btn);

    fireEvent.change(screen.getByRole("textbox", { name: "Review comment for src/app.ts L1" }), {
      target: { value: "Read-only check." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));

    const sendButton = screen.getByRole("button", { name: "Send 1 review comment to Chat" });
    expect((sendButton as HTMLButtonElement).disabled).toBe(true);
    expect(getDraft("tab-active-chat")).toBe("");
  });

  it("routes ImageRegionAnnotator annotations from FileDiff into the active session composer draft", async () => {
    const source = makeMockGitSource();
    const injectedSpy = vi.fn();
    const off = onDraftInjected("tab-explicit-chat", injectedSpy);

    try {
      render(
        <div>
          <FileDiff
            source={source}
            path="assets/mockup.png"
            base="base-sha"
            head="head-sha"
            reviewTabId="tab-explicit-chat"
          />
          <LiveComposerDraftMirror tabId="tab-explicit-chat" />
        </div>,
      );

      // Open the Annotate mode on the image diff.
      const annotateBtn = await screen.findByRole("button", { name: "Annotate" });
      fireEvent.click(annotateBtn);

      const overlay = await screen.findByTestId("image-region-overlay");
      vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        right: 200,
        bottom: 100,
        width: 200,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      fireEvent.mouseDown(overlay, { button: 0, clientX: 20, clientY: 10 });
      fireEvent.mouseMove(overlay, { clientX: 120, clientY: 60 });
      fireEvent.mouseUp(overlay, { clientX: 120, clientY: 60 });

      const noteInput = await screen.findByRole("textbox", { name: "Note for region #1" });
      fireEvent.change(noteInput, { target: { value: "Tighten hero padding." } });

      fireEvent.click(screen.getByRole("button", { name: "Send 1 annotation to Chat" }));

      await waitFor(() => {
        const composer = screen.getByRole("textbox", {
          name: "Active session composer",
        }) as HTMLTextAreaElement;
        expect(composer.value).toContain("assets/mockup.png");
        expect(composer.value).toContain("Tighten hero padding.");
      });
      expect(injectedSpy).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("routes ImageRegionAnnotator annotations from ChangesPanel through onSendImageAnnotationsToChat into the active composer draft", async () => {
    const imageFiles: ChangedFile[] = [
      {
        path: "assets/hero.png",
        status: "modified",
        additions: 0,
        deletions: 0,
        blobHash: "blob-hero-1",
      },
    ];
    const source = {
      ...makeMockGitSource(),
      key: "cloud:org:ws:/repo/wired",
      cloud: true,
      changesBetween: vi.fn(async () => imageFiles),
    } as unknown as GitSource;
    const injectedSpy = vi.fn();
    const off = onDraftInjected("tab-active-chat", injectedSpy);
    setDraft("tab-active-chat", "Check the header alignment");

    try {
      render(
        <div>
          <ChangesPanel
            sessionId="sess-review-wire"
            source={source}
            events={[]}
            version={1}
            active
            live={false}
            reviewTabId="tab-active-chat"
            onSendImageAnnotationsToChat={(prompt) => {
              appendToDraftAndFocus("tab-active-chat", prompt);
            }}
          />
          <LiveComposerDraftMirror tabId="tab-active-chat" />
        </div>,
      );

      const fileRow = await screen.findByText("hero.png");
      fireEvent.click(fileRow);

      const annotateBtn = await screen.findByRole("button", { name: "Annotate" });
      fireEvent.click(annotateBtn);

      const overlay = await screen.findByTestId("image-region-overlay");
      vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        right: 200,
        bottom: 100,
        width: 200,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      fireEvent.mouseDown(overlay, { button: 0, clientX: 30, clientY: 20 });
      fireEvent.mouseMove(overlay, { clientX: 150, clientY: 80 });
      fireEvent.mouseUp(overlay, { clientX: 150, clientY: 80 });

      const noteInput = await screen.findByRole("textbox", { name: "Note for region #1" });
      fireEvent.change(noteInput, { target: { value: "Increase badge contrast." } });
      fireEvent.click(screen.getByRole("button", { name: "Send 1 annotation to Chat" }));

      await waitFor(() => {
        const composer = screen.getByRole("textbox", {
          name: "Active session composer",
        }) as HTMLTextAreaElement;
        expect(composer.value).toContain("Check the header alignment");
        expect(composer.value).toContain("assets/hero.png");
        expect(composer.value).toContain("Increase badge contrast.");
      });
      expect(injectedSpy).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("wires local DiffEditorPane image annotations end-to-end: switches back from review/shell tab to chat, injects prompt, and enqueues image attachment", async () => {
    const localImageSource = {
      ...makeMockGitSource(),
      key: "local:/repo/wired",
      cloud: false,
      changesBetween: vi.fn(async () => [
        {
          path: "assets/local-banner.png",
          status: "modified" as const,
          additions: 0,
          deletions: 0,
          blobHash: "blob-local-1",
        },
      ]),
    } as unknown as GitSource;
    mockSessions.localSourceOverride = localImageSource;

    const entry: DiffEditorEntry = {
      id: "diff-entry-local-img",
      kind: "diff",
      sessionId: "sess-review-wire",
      root: "/repo/wired",
      workspaceRoot: "/repo/wired",
      rel: "assets/local-banner.png",
      name: "local-banner.png",
      dirty: false,
      viewMode: "source",
      diff: {
        scope: "all",
        mode: "diff",
        range: { base: "base-sha", head: "head-sha" },
      },
    };

    const queuedFiles: FileInput[] = [];
    const offFiles = subscribeComposerFiles("tab-active-chat", (files) => {
      queuedFiles.push(...files);
    });
    const injectedSpy = vi.fn();
    const offDraft = onDraftInjected("tab-active-chat", injectedSpy);

    try {
      render(
        <div>
          <DiffEditorPane entry={entry} visible />
          <LiveComposerDraftMirror tabId="tab-active-chat" />
        </div>,
      );

      const annotateBtn = await screen.findByTestId("file-diff-annotate-toggle");
      fireEvent.click(annotateBtn);

      const overlay = await screen.findByTestId("image-region-overlay");
      vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        right: 200,
        bottom: 100,
        width: 200,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      fireEvent.mouseDown(overlay, { button: 0, clientX: 20, clientY: 10 });
      fireEvent.mouseMove(overlay, { clientX: 120, clientY: 60 });
      fireEvent.mouseUp(overlay, { clientX: 120, clientY: 60 });

      const noteInput = await screen.findByRole("textbox", { name: "Note for region #1" });
      fireEvent.change(noteInput, { target: { value: "Fix banner kerning." } });
      fireEvent.click(screen.getByRole("button", { name: "Send 1 annotation to Chat" }));

      await waitFor(() => {
        const composer = screen.getByRole("textbox", {
          name: "Active session composer",
        }) as HTMLTextAreaElement;
        expect(composer.value).toContain("assets/local-banner.png");
        expect(composer.value).toContain("Fix banner kerning.");
      });
      // Always calls selectSessionTab even when session.activeTab already equals chatTabId
      // (so triggering from a review/shell/browser tab switches back to chat).
      expect(mockSessions.selectSessionTab).toHaveBeenCalledWith("sess-review-wire", {
        kind: "agent",
        id: "tab-active-chat",
      });
      expect(mockSessions.setActiveTab).not.toHaveBeenCalled();
      expect(injectedSpy).toHaveBeenCalledTimes(1);
      // Real image attachment enqueued for Composer's subscribeComposerFiles pipeline.
      expect(queuedFiles).toHaveLength(1);
      expect(queuedFiles[0]?.mediaType).toBe("image/png");
      expect(queuedFiles[0]?.data).toBeTruthy();
    } finally {
      offFiles();
      offDraft();
    }
  });

  it("rejects non-allowlisted image MIME types in FileDiff and preserves commit SHA imageLabel", async () => {
    const unsafeSource = {
      ...makeMockGitSource(),
      mediaContentAt: vi.fn(async () => ({
        mime: "image/svg+xml",
        data: "PHN2Zy8+",
      })),
    } as unknown as GitSource;

    const { rerender } = render(
      <FileDiff
        source={unsafeSource}
        path="assets/evil.png"
        base="base-sha"
        head="head-sha"
        reviewTabId="tab-explicit-chat"
      />,
    );

    await waitFor(() => {
      expect(unsafeSource.mediaContentAt).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("file-diff-annotate-toggle")).toBeNull();

    // Historical commit diff with allowed MIME includes commit short SHA in imageLabel.
    const commitSource = makeMockGitSource();
    const sentPrompts: string[] = [];
    rerender(
      <FileDiff
        source={commitSource}
        path="assets/hero.png"
        base="base-sha"
        head="tree-sha"
        imageLabel="assets/hero.png@abc1234"
        reviewTabId="tab-explicit-chat"
        onSendImageAnnotationsToChat={(prompt) => sentPrompts.push(prompt)}
      />,
    );

    const annotateBtn = await screen.findByTestId("file-diff-annotate-toggle");
    fireEvent.click(annotateBtn);
    const overlay = await screen.findByTestId("image-region-overlay");
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 100,
      width: 200,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.mouseDown(overlay, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(overlay, { clientX: 100, clientY: 60 });
    fireEvent.mouseUp(overlay, { clientX: 100, clientY: 60 });
    fireEvent.click(screen.getByRole("button", { name: "Send 1 annotation to Chat" }));

    expect(sentPrompts[0]).toContain("assets/hero.png@abc1234");
  });

  it("never targets a read-only terminal tab in activeChatTabIdForSession", () => {
    expect(
      activeChatTabIdForSession({
        activeTab: "term-1",
        tabs: [
          { id: "term-1", harness: "claude", model: "", permissionMode: "manual", status: "idle", created: "", modified: "", front: "terminal" },
        ],
      }),
    ).toBeNull();

    expect(
      activeChatTabIdForSession({
        activeTab: "term-1",
        tabs: [
          { id: "term-1", harness: "claude", model: "", permissionMode: "manual", status: "idle", created: "", modified: "", front: "terminal" },
          { id: "agent-2", harness: "claude", model: "", permissionMode: "manual", status: "idle", created: "", modified: "" },
        ],
      }),
    ).toBe("agent-2");
  });
});
