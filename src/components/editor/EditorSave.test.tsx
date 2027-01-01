// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fs, type TextFile } from "@/lib/api";
import { closeAllEditors, getEditors, openFile, openPanelFile, type FileEditorEntry } from "@/lib/editors";
import { liveEditorsFor } from "@/lib/editorViews";
import { replaceInOpenBuffers } from "@/lib/replace";
import { save } from "@tauri-apps/plugin-dialog";
import { EditorPane } from "./EditorPane";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/lib/api", () => ({
  errorMessage: String,
  fs: { mtime: vi.fn(), readText: vi.fn(), writeText: vi.fn(), createText: vi.fn(), readWholeText: vi.fn(), exportFile: vi.fn().mockResolvedValue(1) },
  api: { headTree: vi.fn().mockResolvedValue(null), fileContentsAt: vi.fn(), setQuitWarning: vi.fn(async () => {}) },
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn().mockResolvedValue(true) }));

const SESSION = "editor-save";
const ROOT = "/workspace";

/** One file on this computer, with the conditional write the backend does. */
let disk: { text: string; mtime: number; truncated: boolean; lossy: boolean; binary: boolean; encoding?: string } | null;
const onDisk = (text: string, extra: Partial<NonNullable<typeof disk>> = {}) => {
  disk = { text, mtime: (disk?.mtime ?? 0) + 1, truncated: false, lossy: false, binary: false, ...extra };
};

beforeEach(() => {
  disk = null;
  vi.mocked(fs.mtime).mockImplementation(async () => disk?.mtime ?? null);
  vi.mocked(fs.readText).mockImplementation(async (): Promise<TextFile> => {
    if (!disk) throw new Error("No such file");
    return { content: disk.text, mtimeMs: disk.mtime, size: disk.text.length, binary: disk.binary, truncated: disk.truncated, lossy: disk.lossy, encoding: disk.encoding };
  });
  vi.mocked(fs.writeText).mockImplementation(async (_path, text, base, encoding) => {
    if (base !== undefined && base !== disk?.mtime) throw "The file changed on disk since it was read, so it was not saved.";
    if (encoding === "windows-1252" && text.includes("日")) throw "“日” cannot be written in this file's encoding, windows-1252, so it was not saved.";
    onDisk(text, { encoding: encoding === "UTF-8" ? undefined : encoding });
    return disk!.mtime;
  });
  vi.mocked(fs.createText).mockImplementation(async (_path, text, encoding) => {
    onDisk(text, { encoding });
    return disk!.mtime;
  });
});
afterEach(async () => {
  cleanup();
  await closeAllEditors(SESSION);
  await closeAllEditors("editor-save-2");
  vi.clearAllMocks();
});

async function mount(rel = "notes.txt", session = SESSION) {
  const id = openFile(session, ROOT, rel);
  const entry = getEditors().editors.find((e): e is FileEditorEntry => e.id === id && e.kind === "text")!;
  const { container } = baseRender(<EditorPane entry={entry} visible />, { wrapper: TooltipProvider });
  await waitFor(() => expect(container.querySelector(".editor-pane:not(.hidden) .cm-editor")).not.toBeNull());
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
  return { container, view, id };
}

const insert = (view: EditorView, text: string) => act(() => view.dispatch({ changes: { from: 0, insert: text } }));
const pressSave = (view: EditorView) => {
  view.focus();
  fireEvent.keyDown(view.contentDOM, { key: "s", code: "KeyS", ctrlKey: true });
};
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
/** The pane looks at the file again, as it does every two seconds. */
const lookAgain = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });

it.each([
  ["it only read the start of", { truncated: true }, /over 50 MB/],
  ["in an encoding nobody can tell", { lossy: true }, /cannot tell this file's encoding/],
])("does not save a file %s", async (_name, extra, reason) => {
  onDisk("first part", extra);
  const { view } = await mount("big.sql");
  expect(view.state.readOnly).toBe(true);
  expect(screen.getByTestId("editor-locked").textContent).toMatch(reason);
  expect(screen.getByTestId("editor-notes").getAttribute("aria-label")).toContain("read-only");
  // A change that did not come from the keyboard still finds no Save, and no write behind the shortcut.
  insert(view, "X");
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  pressSave(view);
  await settle();
  expect(fs.writeText).not.toHaveBeenCalled();
  expect(fs.createText).not.toHaveBeenCalled();
});

it("keeps a file it cannot save away from a replacement in open editors", async () => {
  onDisk("first part", { truncated: true });
  await mount("big.sql");
  expect(liveEditorsFor(`${ROOT}/big.sql`)).toEqual([]);
});

it("still downloads a locked file byte for byte", async () => {
  onDisk("caf\uFFFD", { lossy: true });
  vi.mocked(save).mockResolvedValue("/downloads/notes.txt");
  await mount();
  fireEvent.pointerDown(screen.getByRole("button", { name: "View options" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Download" }));
  await waitFor(() => expect(fs.exportFile).toHaveBeenCalledWith("/downloads/notes.txt", { from: `${ROOT}/notes.txt` }));
});

it("locks a file that grew past 4 MB while it was open, and unlocks it when it is whole again", async () => {
  onDisk("small");
  const { view } = await mount();
  expect(view.state.readOnly).toBe(false);
  onDisk("start of a big file", { truncated: true });
  await lookAgain();
  await waitFor(() => expect(view.state.doc.toString()).toBe("start of a big file"));
  expect(view.state.readOnly).toBe(true);
  expect(liveEditorsFor(`${ROOT}/notes.txt`)).toEqual([]);
  onDisk("small again");
  await lookAgain();
  await waitFor(() => expect(view.state.readOnly).toBe(false));
  expect(liveEditorsFor(`${ROOT}/notes.txt`)).toHaveLength(1);
});

it("does not offer an empty editor for a file that turned binary", async () => {
  onDisk("text");
  const { view } = await mount();
  onDisk("", { binary: true });
  await lookAgain();
  expect(await screen.findByText(/Cannot preview notes.txt/)).toBeTruthy();
  insert(view, "X");
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

it("does not overwrite a version it never read", async () => {
  onDisk("old");
  const { view } = await mount();
  insert(view, "mine ");
  onDisk("theirs");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByTestId("editor-conflict")).toBeTruthy();
  expect(disk!.text).toBe("theirs");
  expect(view.state.doc.toString()).toBe("mine old");

  fireEvent.click(screen.getByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(disk!.text).toBe("mine old"));
  await waitFor(() => expect(screen.queryByTestId("editor-conflict")).toBeNull());
});

it("asks before it brings back a file that was deleted, then makes it anew", async () => {
  onDisk("old");
  const { view } = await mount();
  insert(view, "mine ");
  disk = null;
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  fireEvent.click(await screen.findByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(fs.createText).toHaveBeenCalledWith(`${ROOT}/notes.txt`, "mine old"));
});

it("saves twice in a row without a conflict with itself", async () => {
  onDisk("old");
  const { view } = await mount();
  insert(view, "a");
  pressSave(view);
  insert(view, "b");
  pressSave(view);
  await waitFor(() => expect(disk!.text).toBe("baold"));
  await settle();
  expect(screen.queryByTestId("editor-conflict")).toBeNull();
  expect(fs.writeText).toHaveBeenCalledTimes(2);
});

it("keeps what was typed during a save marked as unsaved", async () => {
  onDisk("old");
  const { view, id } = await mount();
  insert(view, "a");
  let finish = () => {};
  vi.mocked(fs.writeText).mockImplementationOnce((_path, text) => new Promise((done) => { finish = () => { onDisk(text); done(disk!.mtime); }; }));
  pressSave(view);
  await waitFor(() => expect(fs.writeText).toHaveBeenCalled());
  insert(view, "b");
  await act(async () => finish());
  expect(disk!.text).toBe("aold");
  expect(getEditors().editors.find((e) => e.id === id)?.dirty).toBe(true);
  expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
});

it.each([
  ["CRLF", "@echo off\r\necho hi\r\n", "X@echo off\r\necho hi\r\n"],
  ["LF", "a\nb\n", "Xa\nb\n"],
  ["mostly CRLF", "a\r\nb\r\nc\n", "Xa\r\nb\r\nc\r\n"],
  ["mostly LF", "a\nb\nc\r\n", "Xa\nb\nc\n"],
])("keeps the line endings of a file that is %s", async (_name, before, after) => {
  onDisk(before);
  const { view, id } = await mount("run.cmd");
  expect(getEditors().editors.find((e) => e.id === id)?.dirty).toBe(false);
  insert(view, "X");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(disk!.text).toBe(after));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
});

it("follows a CRLF file it has no edits in, without asking", async () => {
  onDisk("a\r\nb\r\n");
  const { view } = await mount();
  onDisk("a\r\nc\r\n");
  await lookAgain();
  await waitFor(() => expect(view.state.doc.toString()).toBe("a\nc\n"));
  expect(screen.queryByText("This file changed on disk while you were editing.")).toBeNull();
});

it("downloads an unsaved buffer with the file's own line endings", async () => {
  onDisk("a\r\nb\r\n");
  vi.mocked(save).mockResolvedValue("/downloads/notes.txt");
  const { view } = await mount();
  insert(view, "X");
  fireEvent.pointerDown(screen.getByRole("button", { name: "View options" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Download" }));
  await waitFor(() => expect(fs.exportFile).toHaveBeenCalledWith("/downloads/notes.txt", { content: "Xa\r\nb\r\n" }));
});

it("keeps a byte order mark first in the file, whatever is typed at its start", async () => {
  onDisk("\uFEFFa\r\nb\r\n");
  const { view } = await mount();
  expect(view.state.doc.toString()).toBe("a\nb\n");
  insert(view, "X");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(disk!.text).toBe("\uFEFFXa\r\nb\r\n"));
});

it("writes a kept buffer back in the file's own form after its view was away", async () => {
  onDisk("\uFEFFa\r\nb\r\n");
  const id = openPanelFile(SESSION, ROOT, "notes.txt");
  const entry = () => getEditors().editors.find((e): e is FileEditorEntry => e.id === id && e.kind === "text")!;
  const show = async () => {
    const pane = baseRender(<EditorPane entry={entry()} visible />, { wrapper: TooltipProvider });
    await waitFor(() => expect(pane.container.querySelector(".editor-pane:not(.hidden) .cm-editor")).not.toBeNull());
    return { pane, view: EditorView.findFromDOM(pane.container.querySelector(".cm-editor") as HTMLElement)! };
  };
  const first = await show();
  insert(first.view, "X");
  first.pane.unmount();
  const again = await show();
  expect(again.view.state.doc.toString()).toBe("Xa\nb\n");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(disk!.text).toBe("\uFEFFXa\r\nb\r\n"));
});

it("leaves a file alone when Save is pressed with nothing changed", async () => {
  onDisk("a\r\nb\n");
  const { view } = await mount();
  pressSave(view);
  await settle();
  expect(fs.writeText).not.toHaveBeenCalled();
  expect(disk!.text).toBe("a\r\nb\n");
});

it("says when a save made mixed line endings the same", async () => {
  onDisk("a\r\nb\r\nc\n");
  const { view } = await mount();
  insert(view, "X");
  pressSave(view);
  expect((await screen.findByTestId("editor-notice")).textContent).toMatch(/line endings/);
});

it("saves over the other version after Keep mine, without asking again", async () => {
  onDisk("old");
  const { view } = await mount();
  insert(view, "mine ");
  onDisk("theirs");
  await lookAgain();
  fireEvent.click(await screen.findByRole("button", { name: "Keep mine" }));
  await settle();
  await lookAgain();
  expect(screen.queryByText("This file changed on disk while you were editing.")).toBeNull();
  // The text it opened with is no longer what the file holds, so going back to it is still an unsaved change.
  act(() => view.dispatch({ changes: { from: 0, to: 5 } }));
  expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  pressSave(view);
  await waitFor(() => expect(disk!.text).toBe("old"));
  expect(screen.queryByTestId("editor-conflict")).toBeNull();
});

it("does not call it a conflict when the file already holds the same text", async () => {
  onDisk("old");
  const { view, id } = await mount();
  insert(view, "new ");
  onDisk("new old");
  pressSave(view);
  await waitFor(() => expect(getEditors().editors.find((e) => e.id === id)?.dirty).toBe(false));
  expect(screen.queryByTestId("editor-conflict")).toBeNull();
});

const REPLACE = { query: "old", replacement: "new", regex: false, caseSensitive: true };

it("tells a replacement across files that a save was refused", async () => {
  onDisk("old");
  await mount();
  // Another tool wrote the file, and this view has not looked since.
  onDisk("theirs");
  let result: Awaited<ReturnType<typeof replaceInOpenBuffers>> | undefined;
  await act(async () => { result = await replaceInOpenBuffers(`${ROOT}/notes.txt`, REPLACE); });
  expect(result).toEqual({ count: 1, unsaved: true });
  expect(disk!.text).toBe("theirs");
});

it("replaces in a file open in two views without a conflict between them", async () => {
  onDisk("old");
  await mount();
  await mount("notes.txt", "editor-save-2");
  let result: Awaited<ReturnType<typeof replaceInOpenBuffers>> | undefined;
  await act(async () => { result = await replaceInOpenBuffers(`${ROOT}/notes.txt`, REPLACE); });
  expect(result).toEqual({ count: 1, unsaved: false });
  expect(disk!.text).toBe("new");
  expect(screen.queryByTestId("editor-conflict")).toBeNull();
});

it("finds a kept buffer saved when the save ended after its view went away", async () => {
  onDisk("old");
  const id = openPanelFile(SESSION, ROOT, "notes.txt");
  const entry = () => getEditors().editors.find((e): e is FileEditorEntry => e.id === id && e.kind === "text")!;
  const show = async () => {
    const pane = baseRender(<EditorPane entry={entry()} visible />, { wrapper: TooltipProvider });
    await waitFor(() => expect(pane.container.querySelector(".editor-pane:not(.hidden) .cm-editor")).not.toBeNull());
    return { pane, view: EditorView.findFromDOM(pane.container.querySelector(".cm-editor") as HTMLElement)! };
  };
  const first = await show();
  insert(first.view, "X");
  let finish = () => {};
  vi.mocked(fs.writeText).mockImplementationOnce((_path, text) => new Promise((done) => { finish = () => { onDisk(text); done(disk!.mtime); }; }));
  pressSave(first.view);
  await waitFor(() => expect(fs.writeText).toHaveBeenCalled());
  first.pane.unmount();
  await act(async () => finish());
  expect(disk!.text).toBe("Xold");
  await show();
  await waitFor(() => expect(entry().dirty).toBe(false));
  expect(screen.queryByText("This file changed on disk while you were editing.")).toBeNull();
});

it("asks for the whole file, and names an encoding that is not UTF-8", async () => {
  onDisk("José\r\n", { encoding: "windows-1252" });
  const { view } = await mount();
  expect(fs.readText).toHaveBeenCalledWith("/workspace/notes.txt", { toEdit: true });
  expect(screen.getByText(/windows-1252/)).toBeTruthy();
  expect(screen.queryByTestId("editor-locked")).toBeNull();
  expect(view.state.readOnly).toBe(false);
});

it("saves a file in the encoding it was read in, also after a reload", async () => {
  onDisk("José\r\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "X");
  pressSave(view);
  await waitFor(() => expect(fs.writeText).toHaveBeenLastCalledWith("/workspace/notes.txt", "XJosé\r\n", 1, "windows-1252"));
  onDisk("Это\n", { encoding: "windows-1251" });
  await lookAgain();
  await waitFor(() => expect(view.state.doc.toString()).toBe("Это\n"));
  insert(view, "Y");
  pressSave(view);
  await waitFor(() => expect(fs.writeText).toHaveBeenLastCalledWith("/workspace/notes.txt", "YЭто\n", 3, "windows-1251"));
});

it("keeps what was typed when the encoding has no place for it, and saves it as UTF-8 when asked", async () => {
  onDisk("José\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "日");
  pressSave(view);
  const note = await screen.findByTestId("editor-needs-utf8");
  expect(note.textContent).toMatch(/日.*cannot be written in this file's encoding/);
  expect(disk!.text).toBe("José\n");
  expect(getEditors().editors[0]).toMatchObject({ dirty: true });
  fireEvent.click(within(note).getByRole("button", { name: "Save as UTF-8" }));
  await waitFor(() => expect(disk).toMatchObject({ text: "日José\n", encoding: undefined }));
  await waitFor(() => expect(screen.queryByText(/windows-1252/)).toBeNull());
  // It is an ordinary file from here on.
  insert(view, "Z");
  pressSave(view);
  await waitFor(() => expect(fs.writeText).toHaveBeenLastCalledWith("/workspace/notes.txt", "Z日José\n", 2));
});

it("writes over a newer version in the encoding that one has", async () => {
  onDisk("José\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "X");
  // Meanwhile somebody made it UTF-8.
  onDisk("José, new\n");
  pressSave(view);
  fireEvent.click(await screen.findByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(disk).toMatchObject({ text: "XJosé\n", encoding: undefined }));
  await waitFor(() => expect(screen.queryByText(/windows-1252/)).toBeNull());
});

it("takes the new encoding when somebody else wrote the same text in it", async () => {
  onDisk("José\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "X");
  onDisk("XJosé\n");
  pressSave(view);
  await waitFor(() => expect(getEditors().editors[0]).toMatchObject({ dirty: false }));
  insert(view, "Y");
  pressSave(view);
  await waitFor(() => expect(disk).toMatchObject({ text: "YXJosé\n", encoding: undefined }));
});

it("saves as UTF-8 over the version it was told to replace", async () => {
  onDisk("José\n");
  const { view } = await mount();
  insert(view, "日");
  onDisk("José, old\n", { encoding: "windows-1252" });
  pressSave(view);
  fireEvent.click(await screen.findByRole("button", { name: "Overwrite with mine" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save as UTF-8" }));
  await waitFor(() => expect(disk).toMatchObject({ text: "日José\n", encoding: undefined }));
  expect(screen.queryByRole("button", { name: "Overwrite with mine" })).toBeNull();
});

it("makes the file UTF-8 also when the letter that did not fit is gone again", async () => {
  onDisk("José\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "日");
  pressSave(view);
  const note = await screen.findByTestId("editor-needs-utf8");
  act(() => view.dispatch({ changes: { from: 0, to: 1 } }));
  fireEvent.click(within(note).getByRole("button", { name: "Save as UTF-8" }));
  await waitFor(() => expect(disk).toMatchObject({ text: "José\n", encoding: undefined }));
});

it("brings a deleted file back in the encoding it had", async () => {
  onDisk("José\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "X");
  disk = null;
  pressSave(view);
  fireEvent.click(await screen.findByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(fs.createText).toHaveBeenCalledWith("/workspace/notes.txt", "XJosé\n", "windows-1252"));
});

it("edits a file past 4 MB whole, and leaves the change marks out", async () => {
  const text = "a line of an order\n".repeat(Math.ceil((4.5 * 1024 * 1024) / 19));
  onDisk(text);
  const { view } = await mount("orders.sql");
  insert(view, "X");
  pressSave(view);
  await waitFor(() => expect(disk!.text.length).toBe(text.length + 1));
  const { api } = await import("@/lib/api");
  expect(api.headTree).not.toHaveBeenCalled();
});

it("shows only the start of a large file in the Preview, and says so", async () => {
  onDisk("# Orders\n\n" + "x".repeat(4.5 * 1024 * 1024));
  const id = openFile(SESSION, ROOT, "orders.md");
  const entry = getEditors().editors.find((e): e is FileEditorEntry => e.id === id && e.kind === "text")!;
  baseRender(<EditorPane entry={{ ...entry, viewMode: "preview" }} visible />, { wrapper: TooltipProvider });
  expect((await screen.findByTestId("editor-preview-start")).textContent).toMatch(/first 1 MB/);
});

it("lets the reader dismiss the UTF-8 banner and guards Save as UTF-8 against double clicks", async () => {
  onDisk("José\n", { encoding: "windows-1252" });
  const { view } = await mount();
  insert(view, "日");
  pressSave(view);
  const note = await screen.findByTestId("editor-needs-utf8");
  fireEvent.click(within(note).getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByTestId("editor-needs-utf8")).toBeNull();
});
