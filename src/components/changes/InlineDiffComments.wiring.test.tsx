import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesPanel } from "./ChangesPanel";
import { FileDiff } from "./FileDiff";
import { appendToDraftAndFocus, getDraft, onDraftInjected, setDraft, useDraft } from "@/lib/drafts";
import type { GitSource } from "@/lib/gitSource";
import type { ChangedFile } from "@/types/session";

const mockSessions = [
  {
    id: "sess-review-wire",
    cwd: "/repo/wired",
    activeTab: "tab-active-chat",
    tabs: [
      { id: "tab-active-chat", harness: "claude", title: "Main chat", status: "idle" as const },
    ],
  },
];

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ sessions: mockSessions }),
  patchTab: vi.fn(),
}));

afterEach(() => {
  cleanup();
  setDraft("tab-active-chat", "");
  setDraft("tab-explicit-chat", "");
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
      const combinedRadio = await screen.findByRole("radio", { name: "Combined" });
      fireEvent.click(combinedRadio);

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

    const combinedRadio = await screen.findByRole("radio", { name: "Combined" });
    fireEvent.click(combinedRadio);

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
});
