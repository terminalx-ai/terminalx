import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileInput } from "@/lib/api";

const storeAttachments = vi.fn(async (_sessionId: string, files: FileInput[]) =>
  files.map((f) => ({ path: `/tmp/session-attachments/${f.name}`, name: f.name, mediaType: f.mediaType })),
);
const selectSessionTab = vi.fn();
const sessionState = {
  sessions: [
    {
      id: "sess-1",
      activeTab: "tab-agent-1",
      tabs: [{ id: "tab-agent-1", name: "Claude", provider: "claude" }],
    },
  ],
};

vi.mock("@/lib/api", () => ({
  attachments: {
    store: (sessionId: string, files: FileInput[]) => storeAttachments(sessionId, files),
  },
}));
vi.mock("@/lib/sessions", () => ({
  getSessionStore: () => sessionState,
}));
vi.mock("@/lib/terminal", () => ({
  selectSessionTab: (...args: unknown[]) => selectSessionTab(...args),
}));

import {
  addAnnotation,
  clearPendingComposerFilesForTest,
  enqueueComposerFiles,
  formatBrowserNotesPrompt,
  removeAnnotation,
  sendBrowserNotesToComposer,
  subscribeComposerFiles,
  updateAnnotationNote,
} from "./browserAnnotations";
import { getDraft, setDraft } from "./drafts";

describe("browserAnnotations (PRO-250)", () => {
  beforeEach(() => {
    storeAttachments.mockClear();
    selectSessionTab.mockClear();
    clearPendingComposerFilesForTest();
    setDraft("tab-agent-1", "");
  });

  afterEach(() => {
    clearPendingComposerFilesForTest();
  });

  it("adds, updates, removes, and renumbers annotations with normalized bounds", () => {
    let list = addAnnotation([], {
      tool: "box",
      start: { x: -0.2, y: 0.25 },
      end: { x: 1.4, y: 0.75 },
      note: "  Fix spacing here  ",
      selector: "button.primary",
    });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      number: 1,
      tool: "box",
      start: { x: 0, y: 0.25 },
      end: { x: 1, y: 0.75 },
      note: "Fix spacing here",
      selector: "button.primary",
    });

    // Empty notes are ignored.
    expect(addAnnotation(list, { tool: "pin", start: { x: 0.5, y: 0.5 }, end: { x: 0.5, y: 0.5 }, note: "   " })).toHaveLength(1);

    // Pin collapses end to start.
    list = addAnnotation(list, {
      tool: "pin",
      start: { x: 0.4, y: 0.6 },
      end: { x: 0.9, y: 0.9 },
      note: "Align icon",
      selector: null,
    });
    expect(list[1]).toMatchObject({ number: 2, tool: "pin", start: { x: 0.4, y: 0.6 }, end: { x: 0.4, y: 0.6 } });

    list = updateAnnotationNote(list, list[0].id, "Increase padding to 16px");
    expect(list[0].note).toBe("Increase padding to 16px");
    expect(list[0].selector).toBe("button.primary");

    list = removeAnnotation(list, list[0].id);
    expect(list).toHaveLength(1);
    expect(list[0].number).toBe(1);
    expect(list[0].note).toBe("Align icon");
  });

  it("formats structured notes with page URL, title, selectors, and attachment path", () => {
    const first = addAnnotation([], {
      tool: "box",
      start: { x: 0.1, y: 0.1 },
      end: { x: 0.4, y: 0.3 },
      note: "Button overflows on narrow screens",
      selector: "button#cta",
    });
    const list = addAnnotation(first, {
      tool: "arrow",
      start: { x: 0.2, y: 0.5 },
      end: { x: 0.6, y: 0.5 },
      note: "Move this label left",
    });

    const text = formatBrowserNotesPrompt({
      url: "http://localhost:5173/checkout",
      title: "Checkout",
      notes: list,
      attachmentPath: "/tmp/session-attachments/browser-notes.png",
    });

    expect(text).toContain("Browser notes for http://localhost:5173/checkout (Checkout):");
    expect(text).toContain("1. [Box · button#cta] Button overflows on narrow screens");
    expect(text).toContain("2. [Arrow] Move this label left");
    expect(text).toContain("Annotated screenshot: /tmp/session-attachments/browser-notes.png");
  });

  it("buffers queued composer files until a subscriber attaches and delivers live updates", () => {
    const file: FileInput = { name: "note.png", data: "AAAA", mediaType: "image/png" };
    enqueueComposerFiles("tab-queued", [file]);

    const received: FileInput[][] = [];
    const unsub = subscribeComposerFiles("tab-queued", (files) => received.push(files));
    expect(received).toEqual([[file]]);

    const file2: FileInput = { name: "note-2.png", data: "BBBB", mediaType: "image/png" };
    enqueueComposerFiles("tab-queued", [file2]);
    expect(received).toEqual([[file], [file2]]);
    unsub();
  });

  it("saves the annotated screenshot to session attachments and populates the composer draft and file queue", async () => {
    const notes = addAnnotation([], {
      tool: "pin",
      start: { x: 0.3, y: 0.4 },
      end: { x: 0.3, y: 0.4 },
      note: "Fix hero contrast",
      selector: "h1.hero",
    });
    const queued: FileInput[][] = [];
    const unsub = subscribeComposerFiles("tab-agent-1", (files) => queued.push(files));

    const result = await sendBrowserNotesToComposer({
      sessionId: "sess-1",
      pageUrl: "http://localhost:3000/dashboard",
      pageTitle: "Dashboard",
      imageSrc: "data:image/png;base64,iVBORw0KGgo=",
      annotations: notes,
    });

    expect(storeAttachments).toHaveBeenCalledTimes(1);
    expect(storeAttachments.mock.calls[0][0]).toBe("sess-1");
    expect(storeAttachments.mock.calls[0][1][0]).toMatchObject({
      mediaType: "image/png",
      data: expect.any(String),
    });
    expect(result.tabId).toBe("tab-agent-1");
    expect(result.storedPath).toMatch(/^\/tmp\/session-attachments\/browser-notes-.*\.png$/);
    expect(getDraft("tab-agent-1")).toContain("Browser notes for http://localhost:3000/dashboard (Dashboard):");
    expect(getDraft("tab-agent-1")).toContain("1. [Pin · h1.hero] Fix hero contrast");
    expect(getDraft("tab-agent-1")).toContain(`Annotated screenshot: ${result.storedPath}`);
    expect(queued).toHaveLength(1);
    expect(queued[0][0].mediaType).toBe("image/png");
    expect(selectSessionTab).toHaveBeenCalledWith("sess-1", { kind: "agent", id: "tab-agent-1" });
    unsub();
  });
});
