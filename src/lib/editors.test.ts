import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { confirmInApp as ask } from "@/lib/confirm";
import { getTerminalState, selectSessionTab } from "@/lib/terminal";
import { conflictTabName, openConflict, setConflictCount, pruneReviewTabs, closeAllEditors, closeEditor, editorLinkContext, fileKind, flushReviewTabsPersistence, getEditors, isExcalidraw, openDiff, openPr, openReviewStack, setDiffMode, serializeReviewTabs, restoreReviewTabs, openAttachment, openFile, openPanelFile, openPanelImage, setEditorDirty, setPaneCollapsed, setViewMode, toggleViewMode, isFileTab, isPanelEditor, isTabEditor, unsavedAnywhere, unsavedFiles } from "./editors";
const quit = vi.hoisted(() => ({ warnings: [] as string[] }));
vi.mock("@/lib/quitWarning", () => ({
  holdQuit: (warning: string) => {
    quit.warnings.push(warning);
    return () => { quit.warnings.splice(quit.warnings.indexOf(warning), 1); };
  },
}));
// Unsaved changes are asked about in the app's own dialog (PRO-400), not a system alert.
vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn() }));

afterEach(async () => {
  vi.mocked(ask).mockResolvedValue(true);
  for (const e of getEditors().editors) await closeAllEditors(e.sessionId);
  vi.clearAllMocks();
});

describe("file opening boundary", () => {
  it.each([
    ["src/app.constructor", "text"], ["src/app.ts", "text"], ["src/app.mts", "text"], ["logo.SVG", "text"], ["README.md", "text"],
    ["images/透明 logo.PNG", "image"], ["photo.heic", "image"], ["design.psd", "image"],
    ["voice.MP3", "audio"], ["voice.wav", "audio"], ["voice.flac", "audio"],
    ["movie.mp4", "video"], ["movie.webm", "video"], ["movie.avi", "video"],
  ])("opens %s as %s even when requested with a line target", (rel, kind) => {
    const id = openFile("session", "/workspace", rel, { line: 7 });
    const entry = getEditors().editors.find((e) => e.id === id)!;
    expect(fileKind(rel)).toBe(kind);
    expect(entry.kind).toBe(kind);
    expect(entry.jump?.line).toBe(kind === "text" ? 7 : undefined);
  });

  it("focuses the existing panel asset and distinguishes project roots without creating center tabs", () => {
    const id = openFile("session", "/one", "logo.png");
    openFile("session", "/one", "other.ts");
    expect(openFile("session", "/one", "logo.png")).toBe(id);
    expect(isPanelEditor(getEditors().editors.find((e) => e.id === id)!)).toBe(true);
    expect(openFile("session", "/two", "logo.png")).not.toBe(id);
    expect(getEditors().editors).toHaveLength(3);
  });

  it("cannot mark media dirty or force it into a source editor", async () => {
    const id = openFile("session", "/workspace", "corrupt.mp4");
    setEditorDirty(id, true);
    setViewMode(id, "preview");
    toggleViewMode(id);
    openFile("session", "/workspace", "corrupt.mp4", { line: 1 });
    expect(getEditors().editors[0]).toMatchObject({ kind: "video", dirty: false, viewMode: "source", jump: undefined });
    await closeEditor(id);
    expect(ask).not.toHaveBeenCalled();
  });

  it("preserves Markdown preview/source, SVG editing, and unsaved-buffer protection", async () => {
    const md = openFile("session", "/workspace", "README.md");
    expect(getEditors().editors[0].viewMode).toBe("preview");
    toggleViewMode(md);
    expect(getEditors().editors[0].viewMode).toBe("source");
    const svg = openFile("session", "/workspace", "logo.svg");
    setEditorDirty(svg, true);
    vi.mocked(ask).mockResolvedValue(false);
    await closeEditor(svg);
    expect(getEditors().editors.find((e) => e.id === svg)?.dirty).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
  });

  it("opens .excalidraw files in preview mode by default and toggles between preview and source", () => {
    expect(isExcalidraw("diagrams/arch.excalidraw")).toBe(true);
    expect(isExcalidraw("diagrams/ARCH.EXCALIDRAW")).toBe(true);
    expect(isExcalidraw("diagrams/arch.json")).toBe(false);

    const id = openFile("session", "/workspace", "diagrams/arch.excalidraw");
    expect(getEditors().editors.find((e) => e.id === id)).toMatchObject({
      kind: "text",
      rel: "diagrams/arch.excalidraw",
      viewMode: "preview",
    });

    toggleViewMode(id);
    expect(getEditors().editors.find((e) => e.id === id)?.viewMode).toBe("source");
    toggleViewMode(id);
    expect(getEditors().editors.find((e) => e.id === id)?.viewMode).toBe("preview");

    // Opening with a jump forces source mode
    openFile("session", "/workspace", "diagrams/arch.excalidraw", { line: 4 });
    expect(getEditors().editors.find((e) => e.id === id)?.viewMode).toBe("source");
  });

  it("stores the originating workspace separately from an outside file root", () => {
    const id = openFile("session", "/tmp", "Outside.md", undefined, "/workspace");
    const entry = getEditors().editors.find((candidate) => candidate.id === id)!;
    expect(entry).toMatchObject({ root: "/tmp", rel: "Outside.md", workspaceRoot: "/workspace" });
    expect(editorLinkContext(entry)).toEqual({ sessionId: "session", cwd: "/workspace", basePath: "/tmp" });
  });
});

describe("quitting with unsaved files", () => {
  it("asks while a file is unsaved, names it, and stops once it is saved", () => {
    const notes = openFile("session", "/workspace", "docs/notes.txt");
    expect(quit.warnings).toEqual([]);
    setEditorDirty(notes, true);
    expect(quit.warnings).toEqual(["notes.txt has unsaved changes. They are lost unless you save first."]);
    setEditorDirty(notes, false);
    expect(quit.warnings).toEqual([]);
  });

  it("names every unsaved file, a file open twice once, and the first three of many", async () => {
    const open = (rel: string, session = "session") => setEditorDirty(openFile(session, "/workspace", rel), true);
    open("a.ts");
    open("a.ts", "other");
    expect(quit.warnings).toEqual(["a.ts has unsaved changes. They are lost unless you save first."]);
    open("b.ts");
    expect(quit.warnings).toEqual(["2 files have unsaved changes: a.ts, b.ts. They are lost unless you save first."]);
    open("c.ts");
    open("d.ts");
    expect(quit.warnings).toEqual(["4 files have unsaved changes: a.ts, b.ts, c.ts and 1 more. They are lost unless you save first."]);
    vi.mocked(ask).mockResolvedValue(true);
    await closeAllEditors("session");
    expect(quit.warnings).toEqual(["a.ts has unsaved changes. They are lost unless you save first."]);
    pruneReviewTabs([]);
    expect(quit.warnings).toEqual([]);
  });

  it("lists the unsaved files of one session, or of all", () => {
    setEditorDirty(openFile("session", "/workspace", "a.ts"), true);
    setEditorDirty(openFile("other", "/workspace", "b.ts"), true);
    openFile("other", "/workspace", "saved.ts");
    expect(unsavedFiles("other")).toEqual(["b.ts"]);
    expect(unsavedFiles()).toEqual(["a.ts", "b.ts"]);
    expect(unsavedFiles("nobody")).toEqual([]);
  });

  it("says what a restart would lose in any window, and falls back to this one", async () => {
    const asked = vi.spyOn(api, "quitWarning").mockResolvedValue(null);
    expect(await unsavedAnywhere()).toBeNull();
    asked.mockResolvedValue("b.ts has unsaved changes. They are lost unless you save first.");
    expect(await unsavedAnywhere()).toMatch(/^b.ts/);
    setEditorDirty(openFile("session", "/workspace", "a.ts"), true);
    asked.mockRejectedValue(new Error("not reachable"));
    expect(await unsavedAnywhere()).toMatch(/^a.ts/);
    asked.mockRestore();
  });

  it("names the file of an unsaved diff tab", () => {
    const id = openDiff("session", "/workspace", "src/app.ts", { scope: "all", range: { base: "b", head: "h" } });
    setEditorDirty(id, true);
    expect(quit.warnings).toEqual(["app.ts has unsaved changes. They are lost unless you save first."]);
  });
});

describe("review tabs", () => {
  it("keeps files, different snapshots, scopes and repositories distinct; reopening focuses without resetting Edit", async () => {
    const file = openFile("s", "/repo", "a.ts");
    const diff = openDiff("s", "/repo", "a.ts", { scope: "turn", range: { base: "base", head: "head" } });
    await setDiffMode(diff, "edit");
    setEditorDirty(diff, true);
    setPaneCollapsed("s", true);
    expect(openDiff("s", "/repo", "a.ts", { scope: "turn", range: { base: "base", head: "head" } })).toBe(diff);
    expect(getEditors().editors.find((e) => e.id === diff)).toMatchObject({ kind: "diff", dirty: true, name: "a.ts · Latest turn", diff: { mode: "edit" } });
    // Opened again, it is on screen again, also where the session's editors are in a pane that was hidden.
    expect(getEditors().collapsed.s).toBe(false);
    expect(openDiff("s", "/repo", "a.ts", { scope: "turn", range: { base: "next", head: "later" } })).not.toBe(diff);
    expect(openDiff("s", "/repo", "a.ts", { scope: "all", range: { base: "base", head: "head" } })).not.toBe(diff);
    expect(openFile("s", "/repo", "a.ts")).toBe(file);
    const pr = { url: "https://github.com/org/repo/pull/12", number: 12, head: "branch", scope: { kind: "local" as const, cwd: "/repo" } };
    const tab = openPr("s", "/repo", pr);
    expect(openPr("s", "/repo", pr)).toBe(tab);
    expect(openPr("s", "/repo", { ...pr, url: "https://github.com/org/other/pull/12" })).not.toBe(tab);
    expect(getEditors().editors.find((e) => e.id === tab)?.name).toBe("PR #12");
  });

  it("guards leaving Edit and closing a dirty diff, retaining the buffer's dirty state after switching", async () => {
    const id = openDiff("s", "/repo", "a.ts", { scope: "all", range: { base: "base", head: null } });
    await setDiffMode(id, "edit");
    setEditorDirty(id, true);
    vi.mocked(ask).mockResolvedValue(false);
    await setDiffMode(id, "diff");
    expect(getEditors().editors[0]).toMatchObject({ dirty: true, diff: { mode: "edit" } });
    await closeAllEditors("s");
    expect(getEditors().editors).toHaveLength(1);
    vi.mocked(ask).mockResolvedValue(true);
    await setDiffMode(id, "diff");
    expect(getEditors().editors[0]).toMatchObject({ dirty: true, diff: { mode: "diff" } });
    await closeEditor(id);
    expect(getEditors().editors).toHaveLength(0);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it("restores review locators, selected tab and collapsed state without restoring stale dirty buffers", async () => {
    const plain = openFile("s", "/repo", "plain.ts");
    openPr("s", "/repo", { url: "https://github.com/org/repo/pull/12", number: 12, head: "branch", scope: { kind: "local", cwd: "/repo" } });
    const id = openDiff("s", "/repo", "new.ts", { scope: "turn", oldPath: "old.ts", range: { base: "before", head: "after" } });
    await setDiffMode(id, "edit");
    setEditorDirty(id, true);
    setPaneCollapsed("s", true);
    flushReviewTabsPersistence();
    const saved = serializeReviewTabs(getEditors());
    expect(localStorage.getItem("terminalx:review-tabs:v1")).toBe(saved);
    const restored = restoreReviewTabs(saved);
    // Panel files live in the Right Sidebar and are not persisted as center review tabs; PR and diff reviews restore cleanly.
    expect(restored.editors.map((e) => e.kind)).toEqual(["pr", "diff"]);
    expect(restored.editors[1]).toMatchObject({ dirty: false, diff: { mode: "diff", oldPath: "old.ts", range: { base: "before", head: "after" } } });
    expect(restored.active.s).toBe(id);
    expect(restored.collapsed.s).toBe(true);
    expect(restoreReviewTabs("bad JSON").editors).toEqual([]);
    expect(restoreReviewTabs(JSON.stringify({ editors: [null, { kind: "diff" }, { ...restored.editors[1], diff: { mode: "edit", scope: "turn", range: 12 } }] })).editors).toEqual([]);
    expect(plain).toBeTruthy();
  });
});


it("does not select a saved review when the active editor was a panel file", () => {
  openDiff("s", "/repo", "a.ts", { scope: "all", range: { base: "base", head: null } });
  const file = openFile("s", "/repo", "another.ts");
  expect(isPanelEditor(getEditors().editors.find((e) => e.id === file)!)).toBe(true);
  expect(restoreReviewTabs(serializeReviewTabs(getEditors())).active.s).toBeNull();
});

describe("unified Right Sidebar files", () => {
  it("opens a local session's file in the Right Sidebar without hijacking center chat selection", () => {
    selectSessionTab("s", { kind: "agent", id: "chat" });
    const id = openFile("s", "/repo", "docs/scripts.md");
    expect(getEditors().editors.find((e) => e.id === id)).toMatchObject({ kind: "text", rel: "docs/scripts.md", viewMode: "preview", placement: "panel" });
    expect(isPanelEditor(getEditors().editors[0])).toBe(true);
    expect(isFileTab(getEditors().editors[0])).toBe(false);
    expect(isTabEditor(getEditors().editors[0])).toBe(false);
    expect(getTerminalState().selected.s).toEqual({ kind: "agent", id: "chat" });
    // Opening it again focuses the existing panel entry without duplicating it.
    expect(openFile("s", "/repo", "docs/scripts.md")).toBe(id);
    expect(getEditors().editors).toHaveLength(1);
    expect(getTerminalState().selected.s).toEqual({ kind: "agent", id: "chat" });
  });

  it("keeps a cloud workspace's file and a checkout's out of center tabs", () => {
    selectSessionTab("s", { kind: "agent", id: "chat" });
    const cloud = openFile("s", "/repo", "a.ts", undefined, "/repo", "cloud:ws");
    const checkout = openFile("checkout:/repo", "/repo", "a.ts");
    const cloudSession = openFile("cloud:org:ws:one", "/repo", "a.ts");
    const machineSession = openFile("machine:cs1uhCLEB_ttCYaQ:1_xp39fWQj0RTKD0:5b4c4c1e", "/repo", "a.ts");
    for (const id of [cloud, checkout, cloudSession, machineSession]) expect(isTabEditor(getEditors().editors.find((e) => e.id === id)!)).toBe(false);
    expect(getTerminalState().selected.s).toEqual({ kind: "agent", id: "chat" });
    expect(getTerminalState().selected["checkout:/repo"]).toBeUndefined();
    expect(getTerminalState().selected["cloud:org:ws:one"]).toBeUndefined();
    expect(restoreReviewTabs(serializeReviewTabs(getEditors())).editors).toEqual([]);
  });

  it("closes every file editor and leaves the session's reviews intact", async () => {
    selectSessionTab("s", { kind: "agent", id: "chat" });
    const diff = openDiff("s", "/repo", "a.ts", { scope: "all", range: { base: "base", head: null } });
    openFile("s", "/repo", "one.ts");
    openFile("s", "/repo", "two.png");
    await closeAllEditors("s", true);
    expect(getEditors().editors.map((e) => e.id)).toEqual([diff]);
  });

  it("does not restore legacy center file tabs that point outside their root or at a sent attachment", () => {
    const legacy = {
      editors: [{ id: "f1", sessionId: "s", workspaceRoot: "/repo", root: "/repo", rel: "docs/scripts.md", name: "scripts.md", kind: "text", viewMode: "preview", dirty: false }],
      active: {},
      collapsed: {},
    };
    for (const bad of [{ rel: "../secret" }, { rel: "/etc/passwd" }, { attachment: { path: "/repo/docs/scripts.md" } }, { sessionId: "checkout:/repo" }, { kind: "binary" }, {}]) {
      expect(restoreReviewTabs(JSON.stringify({ ...legacy, editors: [{ ...legacy.editors[0], ...bad }] })).editors).toEqual([]);
    }
  });
});

it("prunes restored review tabs for deleted sessions and removed worktrees after sessions load", () => {
  for (const session of ["kept", "deleted", "removed"]) openDiff(session, "/repo", "a.ts", { scope: "all", range: { base: "base", head: null } });
  pruneReviewTabs([{ id: "kept" }, { id: "removed", worktreeRemoved: true }]);
  flushReviewTabsPersistence();
  expect(getEditors().editors.map((e) => e.sessionId)).toEqual(["kept"]);
  expect(restoreReviewTabs(localStorage.getItem("terminalx:review-tabs:v1")).editors.map((e) => e.sessionId)).toEqual(["kept"]);
});

it("labels uncommitted diffs accurately and rejects missing snapshot ranges", () => {
  openDiff("s", "/repo", "a.ts", { scope: "all", uncommitted: true, range: { base: "base", head: null } });
  expect(getEditors().editors[0].name).toBe("a.ts · Uncommitted changes");
  expect(() => openDiff("s", "/repo", "missing.ts", { scope: "turn", range: null })).toThrow("No snapshots");
  expect(getEditors().editors).toHaveLength(1);
});


it("keeps Right Sidebar file editors independent from workspace reviews", async () => {
  const file = openFile("s", "/repo", "a.ts");
  const review = openDiff("s", "/repo", "b.ts", { scope: "all", range: { base: "base", head: null } });
  expect(isPanelEditor(getEditors().editors.find((e) => e.id === file)!)).toBe(true);
  await closeAllEditors("s", true);
  expect(getEditors().editors.map((e) => e.id)).toEqual([review]);
});

describe("conflict tabs (PRO-293)", () => {
  const merge = { head: "1".repeat(40), mergeHead: "5".repeat(40) };

  it("opens one tab per conflicted file, titled with what is left, and points it at a newer merge on reopen", () => {
    const id = openConflict("s", "/repo", "/repo/apps/api/seats.ts", merge, 2);
    const entry = getEditors().editors.find((e) => e.id === id);
    expect(entry).toMatchObject({ kind: "conflict", rel: "apps/api/seats.ts", name: "seats.ts · 2 conflicts", conflict: { ...merge, conflicts: 2 } });
    setConflictCount(id, 1);
    expect(getEditors().editors.find((e) => e.id === id)?.name).toBe("seats.ts · 1 conflict");
    const next = { head: "2".repeat(40), mergeHead: "6".repeat(40) };
    expect(openConflict("s", "/repo", "apps/api/seats.ts", next, 3)).toBe(id);
    expect(getEditors().editors.filter((e) => e.kind === "conflict")).toHaveLength(1);
    expect(getEditors().editors.find((e) => e.id === id)).toMatchObject({ name: "seats.ts · 3 conflicts", conflict: { ...next, conflicts: 3 } });
    expect(() => openConflict("s", "/repo", "../outside.ts", merge, 1)).toThrow("outside the repository");
    expect(conflictTabName("a/b.ts", 0)).toBe("b.ts · 0 conflicts");
  });

  it("restores a conflict tab's locator with its count, and drops one that is malformed", () => {
    const id = openConflict("s", "/repo", "seats.ts", merge, 2);
    const saved = JSON.parse(serializeReviewTabs(getEditors()));
    const restored = restoreReviewTabs(JSON.stringify(saved));
    expect(restored.editors.find((e) => e.id === id)).toMatchObject({ kind: "conflict", name: "seats.ts · 2 conflicts", conflict: { ...merge, conflicts: 2 } });
    for (const conflict of [undefined, { ...merge, head: "not a commit", conflicts: 1 }, { ...merge, conflicts: -1 }]) {
      const bad = { ...saved, editors: saved.editors.map((e: { id: string }) => e.id === id ? { ...e, conflict } : e) };
      expect(restoreReviewTabs(JSON.stringify(bad)).editors.some((e) => e.id === id)).toBe(false);
    }
    const escaped = { ...saved, editors: saved.editors.map((e: { id: string }) => e.id === id ? { ...e, rel: "../x.ts" } : e) };
    expect(restoreReviewTabs(JSON.stringify(escaped)).editors.some((e) => e.id === id)).toBe(false);
  });
});

describe("attachment tabs (PRO-290)", () => {
  const folder = "/Users/me/.terminalx/attachments/s1";
  it("open in a centre tab of the session, hung off its attachments folder as <folder>/<name>, read-only, markdown in Preview", () => {
    const id = openAttachment("s1", { path: `${folder}/k3f9qa/notes.md`, name: "notes.md" }, "2026-11-13T14:31:00Z", "/repo");
    expect(getEditors().editors.find((e) => e.id === id)).toMatchObject({
      root: folder, rel: "k3f9qa/notes.md", name: "notes.md", kind: "attachment", media: "text", viewMode: "preview", workspaceRoot: "/repo",
      attachment: { path: `${folder}/k3f9qa/notes.md`, sentAt: "2026-11-13T14:31:00Z" },
    });
    setEditorDirty(id, true);
    expect(getEditors().editors.find((e) => e.id === id)?.dirty).toBe(false);
    expect(getTerminalState().selected.s1).toEqual({ kind: "review", id });
    toggleViewMode(id);
    expect(getEditors().editors.find((e) => e.id === id)?.viewMode).toBe("source");
  });

  it("come back after a restart, and a forged one does not", () => {
    const id = openAttachment("s1", { path: `${folder}/k3f9qa/notes.md`, name: "notes.md" }, "2026-11-13T14:31:00Z");
    const saved = JSON.parse(serializeReviewTabs(getEditors()));
    expect(restoreReviewTabs(JSON.stringify(saved)).editors).toMatchObject([{ id, kind: "attachment", media: "text", attachment: { path: `${folder}/k3f9qa/notes.md` } }]);
    saved.editors[0].attachment.path = "/etc/passwd";
    expect(restoreReviewTabs(JSON.stringify(saved)).editors).toEqual([]);
  });

  it("focus the tab they already have; two folders' files of one name are two tabs; media keeps its kind", () => {
    const first = openAttachment("s1", { path: `${folder}/aaaaaa/plan.md`, name: "plan.md" });
    const second = openAttachment("s1", { path: `${folder}/bbbbbb/plan.md`, name: "plan.md" });
    const image = openAttachment("s1", { path: `${folder}/bbbbbb/shot.png`, name: "shot.png" });
    expect(new Set([first, second, image]).size).toBe(3);
    expect(getEditors().editors.find((e) => e.id === image)).toMatchObject({ kind: "attachment", media: "image" });
    expect(openAttachment("s1", { path: `${folder}/aaaaaa/plan.md`, name: "plan.md" })).toBe(first);
    expect(getEditors().editors).toHaveLength(3);
    expect(getTerminalState().selected.s1).toEqual({ kind: "review", id: first });
  });

  it("stay apart from an ordinary file tab of the same path", () => {
    const attachment = openAttachment("s1", { path: `${folder}/aaaaaa/plan.md`, name: "plan.md" });
    const plain = openFile("s1", folder, "aaaaaa/plan.md");
    expect(plain).not.toBe(attachment);
    expect(getEditors().editors.find((e) => e.id === plain)).not.toHaveProperty("attachment");
  });

  it("refuse a path that is not a stored file", () => {
    expect(() => openAttachment("s1", { path: "notes.md", name: "notes.md" })).toThrow();
    expect(() => openAttachment("s1", { path: `${folder}/../x/notes.md`, name: "notes.md" })).toThrow();
    expect(getEditors().editors).toHaveLength(0);
  });
});

describe("review stack (PRO-392)", () => {
  it("opens one Review tab per scope for every file, focused on the file opened, and restores it", () => {
    const first = openReviewStack("s", "/repo", "src/slug.js", { scope: "turn", range: { base: "base", head: "head" } });
    const again = openReviewStack("s", "/repo", "test/slug.test.js", { scope: "turn", range: { base: "base", head: "head" } });
    expect(again).toBe(first);
    const tabs = getEditors().editors.filter((e) => e.sessionId === "s");
    expect(tabs).toHaveLength(1);
    const entry = tabs[0]!;
    expect(entry).toMatchObject({ name: "Review · Latest turn", rel: "test/slug.test.js", kind: "diff", diff: { stack: true, focus: 1 } });
    expect(openReviewStack("s", "/repo", "a.ts", { scope: "all", range: { base: "b", head: null }, target: null, uncommitted: false })).not.toBe(first);
    expect(getEditors().editors.find((e) => e.id !== first && e.sessionId === "s")?.name).toBe("Review · All changes");
    const restored = restoreReviewTabs(serializeReviewTabs(getEditors())).editors.find((e) => e.id === first);
    expect(restored).toMatchObject({ kind: "diff", diff: { stack: true } });
  });
});

describe("right-panel file editors (placement: panel)", () => {
  it("keeps panel files out of center tabs and center selection while supporting dirty/viewMode and close", async () => {
    selectSessionTab("s1", { kind: "agent", id: "chat-1" });
    const panel = openPanelFile("s1", "/repo", "docs/readme.md");
    const panelEntry = getEditors().editors.find((e) => e.id === panel)!;

    expect(isPanelEditor(panelEntry)).toBe(true);
    expect(isFileTab(panelEntry)).toBe(false);
    expect(isTabEditor(panelEntry)).toBe(false);
    expect(panelEntry).toMatchObject({ rel: "docs/readme.md", viewMode: "preview", placement: "panel" });
    // Center selection remains untouched on the active chat tab.
    expect(getTerminalState().selected.s1).toEqual({ kind: "agent", id: "chat-1" });
    expect(JSON.parse(serializeReviewTabs(getEditors())).editors.some((e: { id: string }) => e.id === panel)).toBe(false);

    // Reopening focuses/updates the existing panel entry without duplicating.
    expect(openPanelFile("s1", "/repo", "docs/readme.md", { line: 12 })).toBe(panel);
    expect(getEditors().editors.filter(isPanelEditor)).toHaveLength(1);
    expect(getEditors().editors.find((e) => e.id === panel)).toMatchObject({ viewMode: "source", jump: { line: 12 } });

    setEditorDirty(panel, true);
    expect(getEditors().editors.find((e) => e.id === panel)?.dirty).toBe(true);
    setEditorDirty(panel, false);
    setViewMode(panel, "preview");
    expect(getEditors().editors.find((e) => e.id === panel)?.viewMode).toBe("preview");

    // Closing the panel file leaves center selection untouched.
    expect(await closeEditor(panel)).toBe(true);
    expect(getEditors().editors.some((e) => e.id === panel)).toBe(false);
    expect(getTerminalState().selected.s1).toEqual({ kind: "agent", id: "chat-1" });
  });

  it("prunes right-panel file editors for deleted or worktree-removed sessions", () => {
    const kept = openPanelFile("kept", "/repo", "a.ts");
    const gone = openPanelFile("gone", "/repo", "b.ts");
    const removed = openPanelFile("removed", "/repo", "c.ts");
    pruneReviewTabs([{ id: "kept" }, { id: "removed", worktreeRemoved: true }]);
    expect(getEditors().editors.map((e) => e.id)).toEqual([kept]);
    expect(getEditors().editors.some((e) => e.id === gone || e.id === removed)).toBe(false);
  });

  it("hashes long data-URI preview srcs and disambiguates duplicate panel image names", () => {
    const srcA = `data:image/png;base64,${"A".repeat(4000)}`;
    const srcB = `data:image/png;base64,${"B".repeat(4000)}`;
    const idA = openPanelImage("s-img", { src: srcA, name: "Image" });
    const idB = openPanelImage("s-img", { src: srcB, name: "Image" });
    expect(idA).not.toBe(idB);
    expect(idA.length).toBeLessThan(120);
    expect(idB.length).toBeLessThan(120);
    // Reopening same data URI focuses existing entry without duplicating.
    expect(openPanelImage("s-img", { src: srcA, name: "Image" })).toBe(idA);
    const entries = getEditors().editors.filter((e) => e.sessionId === "s-img");
    expect(entries.map((e) => e.rel)).toEqual(["Image", "Image (2)"]);
    expect(entries.map((e) => e.name)).toEqual(["Image", "Image (2)"]);
  });
});
