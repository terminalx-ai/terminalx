import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { beginOptimisticSession, reconcileOptimisticSession, rollbackOptimisticSession } from "@/lib/sessions";
import { takeOptimisticRollback, type OptimisticRollback } from "@/lib/optimisticSession";
import type { SessionEntry } from "@/types/session";
import { useAttachmentDraft, type Attachment } from "./useImageAttachments";

afterEach(cleanup);

const starting = (id: string, tabId: string) => ({
  id, kind: "quick", projectPath: "/chats", cwd: "/chats", title: "New chat", created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z",
  pinned: false, archived: false, activeTab: tabId, tabs: [{ id: tabId, harness: "claude", model: "", status: "idle", created: "2026-01-01T00:00:00Z" }],
}) as unknown as SessionEntry;

const picture = { data: "aGk=", mediaType: "image/png", name: "shot.png" };
const image: Attachment = { id: "a1", name: "shot.png", image: picture };
const notes: Attachment = { id: "a2", name: "notes.txt", file: { name: "notes.txt", path: "/tmp/notes.txt" } };

it("keeps the files attached while a session is starting, once it is ready", () => {
  beginOptimisticSession(starting("optimistic:1", "optimistic-tab:1"));
  const first = renderHook(() => useAttachmentDraft(false, "optimistic-tab:1"));
  act(() => first.result.current.setAttachments(() => [image, notes]));
  act(() => reconcileOptimisticSession("optimistic:1", starting("ready", "ready-tab")));
  first.unmount();
  const ready = renderHook(() => useAttachmentDraft(false, "ready-tab"));
  expect(ready.result.current.attachments.map((file) => file.name)).toEqual(["shot.png", "notes.txt"]);
  // Handed over once: another view of the tab does not get them again.
  ready.unmount();
  expect(renderHook(() => useAttachmentDraft(false, "ready-tab")).result.current.attachments).toEqual([]);
});

it("gives the files attached while a session was starting back to the form when the start fails", () => {
  beginOptimisticSession(starting("optimistic:2", "optimistic-tab:2"));
  const first = renderHook(() => useAttachmentDraft(false, "optimistic-tab:2"));
  act(() => first.result.current.setAttachments(() => [image, notes]));
  const rollback: OptimisticRollback = { text: "first prompt", error: "Could not start.", images: [], files: [], projectPath: null, quick: true, modal: false };
  act(() => rollbackOptimisticSession("optimistic:2", rollback));
  expect(takeOptimisticRollback({ kind: "chat", quick: true })).toMatchObject({ text: "first prompt", images: [picture], files: [notes.file] });
});
