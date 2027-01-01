import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPasteSnippetChip } from "./composerChips";
import {
  clearSessionDraftSnapshot,
  clearSessionStashes,
  COMPOSER_DRAFTS_STORAGE_KEY,
  deleteSessionStash,
  getSessionStash,
  listSessionStashes,
  loadSessionDraftSnapshot,
  MAX_STASHES_PER_SESSION,
  popSessionStash,
  reloadComposerDraftsFromStorage,
  resetComposerDraftsForTest,
  forgetComposerDrafts,
  saveSessionDraftSnapshot,
  stashSessionDraft,
  useSessionDraftSnapshot,
  useSessionStashes,
} from "./composerDrafts";

beforeEach(() => {
  resetComposerDraftsForTest(true);
});

afterEach(() => {
  cleanup();
  resetComposerDraftsForTest(true);
  vi.restoreAllMocks();
});

describe("composerDrafts (PRO-611)", () => {
  it("stashes, lists, pops, and deletes per-session drafts independently", () => {
    const chip = createPasteSnippetChip("line1\nline2\nline3", { id: "p-1" });
    const first = stashSessionDraft("sess-a", "First draft for A", [chip]);
    const second = stashSessionDraft("sess-a", "Second draft for A");
    const other = stashSessionDraft("sess-b", "Draft for B");

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(other.ok).toBe(true);

    // Newest first per session.
    expect(listSessionStashes("sess-a").map((s) => s.text)).toEqual([
      "Second draft for A",
      "First draft for A",
    ]);
    expect(listSessionStashes("sess-b").map((s) => s.text)).toEqual(["Draft for B"]);

    if (first.ok) {
      expect(getSessionStash("sess-a", first.entry.id)?.pasteChips).toHaveLength(1);
    }

    // Pop newest from session A without affecting session B.
    const popped = popSessionStash("sess-a");
    expect(popped?.text).toBe("Second draft for A");
    expect(listSessionStashes("sess-a")).toHaveLength(1);
    expect(listSessionStashes("sess-b")).toHaveLength(1);

    // Delete remaining stash in session A.
    const remaining = listSessionStashes("sess-a")[0];
    expect(deleteSessionStash("sess-a", remaining.id)).toBe(true);
    expect(deleteSessionStash("sess-a", "nonexistent")).toBe(false);
    expect(listSessionStashes("sess-a")).toEqual([]);
  });

  it("persists stashed drafts and active draft snapshots cleanly across reloads", () => {
    const chip = createPasteSnippetChip("const x = 42;\n".repeat(20), { id: "p-reload" });
    stashSessionDraft("sess-1", "Hold this prompt", [chip], { id: "stash-fixed" });
    saveSessionDraftSnapshot("sess-1", "Active work in progress", [chip]);

    // Simulate reload by clearing in-memory state (leaving localStorage intact) and re-hydrating.
    resetComposerDraftsForTest(false);
    reloadComposerDraftsFromStorage(false);

    const stashes = listSessionStashes("sess-1");
    expect(stashes).toHaveLength(1);
    expect(stashes[0].id).toBe("stash-fixed");
    expect(stashes[0].text).toBe("Hold this prompt");
    expect(stashes[0].pasteChips[0].content).toBe(chip.content);

    const snap = loadSessionDraftSnapshot("sess-1");
    expect(snap?.text).toBe("Active work in progress");
    expect(snap?.pasteChips).toHaveLength(1);

    clearSessionDraftSnapshot("sess-1");
    clearSessionStashes("sess-1");
    reloadComposerDraftsFromStorage(false);
    expect(loadSessionDraftSnapshot("sess-1")).toBeNull();
    expect(listSessionStashes("sess-1")).toEqual([]);
  });

  it("rejects empty drafts, enforces per-session capacity, and handles storage quota failure safely", () => {
    expect(stashSessionDraft("sess-empty", "   ")).toEqual({
      ok: false,
      reason: "empty",
      durable: false,
    });

    for (let i = 0; i < MAX_STASHES_PER_SESSION; i++) {
      expect(stashSessionDraft("sess-cap", `Draft ${i}`).ok).toBe(true);
    }
    expect(stashSessionDraft("sess-cap", "Overflow")).toEqual({
      ok: false,
      reason: "full",
      durable: false,
    });

    // Storage write failure does not corrupt in-memory stashes.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const failed = stashSessionDraft("sess-quota", "Will fail to persist");
    expect(failed).toEqual({ ok: false, reason: "storage-error", durable: false });
    expect(listSessionStashes("sess-quota")).toEqual([]);
  });

  it("recovers gracefully from corrupt storage JSON and updates React hooks reactively", () => {
    localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, "{not-valid-json");
    reloadComposerDraftsFromStorage(false);
    expect(listSessionStashes("sess-1")).toEqual([]);

    const { result: stashesHook } = renderHook(() => useSessionStashes("sess-hook"));
    const { result: snapHook } = renderHook(() => useSessionDraftSnapshot("sess-hook"));
    expect(stashesHook.current).toEqual([]);
    expect(snapHook.current).toBeNull();

    act(() => {
      stashSessionDraft("sess-hook", "Hooked stash");
      saveSessionDraftSnapshot("sess-hook", "Hooked draft");
    });
    expect(stashesHook.current).toHaveLength(1);
    expect(stashesHook.current[0].text).toBe("Hooked stash");
    expect(snapHook.current?.text).toBe("Hooked draft");
  });
});

describe("what is kept, and how often it is written", () => {
  const chip = createPasteSnippetChip("line\n".repeat(40), { id: "p-long" });
  const stored = () => localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY) ?? "";

  it("keeps a new paste at once, and what is typed beside it once the typing rests or the window is left", () => {
    vi.useFakeTimers();
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      saveSessionDraftSnapshot("tab-1", "", [chip]);
      expect(write).toHaveBeenCalledTimes(1);
      for (const text of ["l", "lo", "loo", "look"]) saveSessionDraftSnapshot("tab-1", text, [chip]);
      expect(write).toHaveBeenCalledTimes(1);
      expect(loadSessionDraftSnapshot("tab-1")?.text).toBe("look");
      // Another window's change is read meanwhile: what is typed here still wins.
      reloadComposerDraftsFromStorage();
      expect(loadSessionDraftSnapshot("tab-1")?.text).toBe("look");
      vi.advanceTimersByTime(1_000);
      expect(write).toHaveBeenCalledTimes(2);
      expect(stored()).toContain('"look"');
      saveSessionDraftSnapshot("tab-1", "look here", [chip]);
      window.dispatchEvent(new Event("pagehide"));
      expect(stored()).toContain('"look here"');
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps what could not be written when another window has written its own", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    const chip = createPasteSnippetChip("line1\nline2\nline3", { id: "p-kept" });
    expect(saveSessionDraftSnapshot("sess-kept", "Only here", [chip])).toBe(false);
    write.mockRestore();
    localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify({ version: 1, stashes: {}, snapshots: {} }));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: COMPOSER_DRAFTS_STORAGE_KEY })); });
    expect(loadSessionDraftSnapshot("sess-kept")?.text).toBe("Only here");
  });

  it("forgets what belongs to deleted chats, and nothing else", () => {
    for (const tab of ["gone", "stays"]) {
      stashSessionDraft(tab, `Put aside in ${tab}`, [chip]);
      saveSessionDraftSnapshot(tab, `Typed in ${tab}`, [chip]);
    }
    forgetComposerDrafts(["gone", "never-had-any"]);
    expect(stored()).not.toContain("in gone");
    reloadComposerDraftsFromStorage(false);
    expect(listSessionStashes("gone")).toEqual([]);
    expect(listSessionStashes("stays")).toHaveLength(1);
    expect(loadSessionDraftSnapshot("stays")?.text).toBe("Typed in stays");
  });
});
