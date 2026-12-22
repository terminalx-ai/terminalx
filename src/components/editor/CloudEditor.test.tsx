// @vitest-environment jsdom
import { revealInFileManager } from "@/lib/platform";
import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { SearchQuery, openSearchPanel, searchPanelOpen, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAllEditors, getEditors, openFile, type FileEditorEntry } from "@/lib/editors";
import { setPrefs } from "@/lib/prefs";
import { registerShortcut } from "@/lib/hotkeys";
import { registerFileSource, type FileSource, type FileState } from "@/lib/workspaceFiles";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditorPane } from "./EditorPane";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

vi.mock("@/lib/api", () => ({ api: { headTree: vi.fn(), fileContentsAt: vi.fn() }, fs: {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn() }));

const SESSION = "cloud:org-1:ws-1";
const KEY = SESSION;

/** A cloud workspace's files in memory, with the runtime's conditional writes and change notifications. */
class FakeCloud implements FileSource {
  readonly key = KEY;
  readonly kind = "cloud" as const;
  files = new Map<string, { text: string; version: number }>();
  listeners = new Set<(paths: string[] | null) => void>();
  writes: { rel: string; text: string; base: string | null | undefined }[] = [];
  constructor(readonly readOnly = false) {}

  private state(rel: string): FileState | null {
    const file = this.files.get(rel);
    return file ? { version: `v${file.version}`, etag: `etag:${file.text}` } : null;
  }
  listDir = async () => [];
  readText = async (rel: string) => {
    const file = this.files.get(rel);
    if (!file) throw Object.assign(new Error("not_found"), { code: "not_found" });
    return { content: file.text, size: file.text.length, binary: false, truncated: false, ...this.state(rel)! };
  };
  writeText = async (rel: string, text: string, base: string | null | undefined) => {
    this.writes.push({ rel, text, base });
    const current = this.state(rel);
    if (base !== undefined && (current?.etag ?? null) !== base) throw Object.assign(new Error("conflict"), { code: "conflict" });
    this.files.set(rel, { text, version: (this.files.get(rel)?.version ?? 0) + 1 });
    return this.state(rel)!;
  };
  stat = async (rel: string) => this.state(rel);
  watch = (listener: (paths: string[] | null) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  /** Someone else (an agent in the workspace) edits the file. */
  agentWrites(rel: string, text: string) {
    this.files.set(rel, { text, version: (this.files.get(rel)?.version ?? 0) + 1 });
    for (const listener of this.listeners) listener([rel]);
  }
  reconnected() {
    for (const listener of this.listeners) listener(null);
  }
}

let cloud: FakeCloud;
let unregister: () => void;

beforeEach(() => {
  cloud = new FakeCloud();
  cloud.files.set("src/main.rs", { text: "fn main() {}\n", version: 1 });
  unregister = registerFileSource(cloud);
});

afterEach(async () => {
  cleanup();
  unregister();
  const { confirmInApp } = await import("@/lib/confirm");
  vi.mocked(confirmInApp).mockResolvedValue(true);
  await closeAllEditors(SESSION);
});

function open(rel = "src/main.rs") {
  const id = openFile(SESSION, `cloud://${KEY}`, rel, undefined, `cloud://${KEY}`, KEY);
  return getEditors().editors.find((entry): entry is FileEditorEntry => entry.id === id && entry.kind !== "diff" && entry.kind !== "pr")!;
}

function view(container: HTMLElement): EditorView {
  const dom = container.querySelector(".cm-editor") as HTMLElement;
  return EditorView.findFromDOM(dom)!;
}

async function mount(rel = "src/main.rs") {
  const entry = open(rel);
  const rendered = render(<EditorPane entry={entry} visible />);
  await ready(rendered.container);
  return { ...rendered, entry };
}

/**
 * The editor is shown once it is ready, and follows the file once it has
 * subscribed to changes. The subscription is made in an effect that runs
 * after the pane appears, so a test that makes "the agent" write must wait
 * for both, or its notification can arrive before anyone is listening.
 */
async function ready(container: HTMLElement) {
  await waitFor(() => {
    expect(container.querySelector(".editor-pane:not(.hidden) .cm-editor")).not.toBeNull();
    expect(cloud.listeners.size).toBeGreaterThan(0);
  });
}

function type(container: HTMLElement, text: string) {
  const editor = view(container);
  act(() => editor.dispatch({ changes: { from: editor.state.doc.length, insert: text } }));
}

describe("a cloud workspace file in the editor", () => {
  it("saves conditionally on the content it was read at", async () => {
    const { container } = await mount();
    expect(screen.getByTestId("editor-cloud-file")).toBeTruthy();
    expect(screen.queryByLabelText(revealInFileManager)).toBeNull();
    type(container, "// mine\n");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(cloud.files.get("src/main.rs")!.text).toBe("fn main() {}\n// mine\n"));
    expect(cloud.writes[0]!.base).toBe("etag:fn main() {}\n");
    await waitFor(() => expect(getEditors().editors[0]!.dirty).toBe(false));
  });

  it("follows an agent's edit while clean, and asks while dirty", async () => {
    const { container } = await mount();
    act(() => cloud.agentWrites("src/main.rs", "fn main() { agent(); }\n"));
    await waitFor(() => expect(view(container).state.doc.toString()).toBe("fn main() { agent(); }\n"));

    type(container, "// mine\n");
    act(() => cloud.agentWrites("src/main.rs", "fn main() { agent2(); }\n"));
    await screen.findByText("This file changed on disk while you were editing.");
    expect(view(container).state.doc.toString()).toBe("fn main() { agent(); }\n// mine\n");
  });

  it("catches up on a change that landed before it began watching", async () => {
    // The agent's edit lands after the file was read and before the editor
    // has subscribed to changes, so its notification reaches no one.
    const watch = cloud.watch;
    let subscriptions = 0;
    cloud.watch = (listener) => {
      subscriptions += 1;
      cloud.files.set("src/main.rs", { text: "fn main() { agent(); }\n", version: 2 });
      return watch(listener);
    };
    const { container } = await mount();
    // It was read as it was before the edit: the edit is not what was loaded.
    expect(subscriptions).toBe(1);
    await waitFor(() => expect(view(container).state.doc.toString()).toBe("fn main() { agent(); }\n"));
    expect(screen.queryByText("This file changed on disk while you were editing.")).toBeNull();
  });

  it("never overwrites a concurrent edit without an explicit choice", async () => {
    const { container } = await mount();
    type(container, "// mine\n");
    // The agent's change lands without a notification reaching us first.
    cloud.files.set("src/main.rs", { text: "fn main() { agent(); }\n", version: 9 });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByTestId("editor-conflict");
    expect(cloud.files.get("src/main.rs")!.text).toBe("fn main() { agent(); }\n");
    expect(getEditors().editors[0]!.dirty).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Overwrite with mine" }));
    await waitFor(() => expect(cloud.files.get("src/main.rs")!.text).toBe("fn main() {}\n// mine\n"));
    // The overwrite was still conditional, on the version it chose to replace.
    expect(cloud.writes.at(-1)!.base).toBe("etag:fn main() { agent(); }\n");
    await waitFor(() => expect(screen.queryByTestId("editor-conflict")).toBeNull());
  });

  it("can take theirs instead", async () => {
    const { container } = await mount();
    type(container, "// mine\n");
    cloud.files.set("src/main.rs", { text: "theirs\n", version: 9 });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard mine and reload" }));
    await waitFor(() => expect(view(container).state.doc.toString()).toBe("theirs\n"));
    expect(getEditors().editors[0]!.dirty).toBe(false);
  });

  it("keeps an unsaved buffer across a reconnect and while the workspace is closed", async () => {
    const { container, entry, unmount } = await mount();
    type(container, "// unsaved\n");
    // Reconnected: nothing changed on the runtime, so nothing is reloaded.
    act(() => cloud.reconnected());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view(container).state.doc.toString()).toBe("fn main() {}\n// unsaved\n");
    expect(screen.queryByText("This file changed on disk while you were editing.")).toBeNull();

    // The workspace page closes: the source goes away, the text is kept.
    act(() => unregister());
    expect(await screen.findByText(/Open the cloud workspace to read main.rs/)).toBeTruthy();
    unmount();
    expect(getEditors().editors[0]!.dirty).toBe(true);

    // Reopened, after an agent changed the file meanwhile.
    cloud.files.set("src/main.rs", { text: "fn main() { agent(); }\n", version: 5 });
    unregister = registerFileSource(cloud);
    const again = render(<EditorPane entry={getEditors().editors.find((e): e is FileEditorEntry => e.id === entry.id && e.kind !== "diff" && e.kind !== "pr")!} visible />);
    await ready(again.container);
    expect(view(again.container).state.doc.toString()).toBe("fn main() {}\n// unsaved\n");
    await screen.findByText("This file changed on disk while you were editing.");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByTestId("editor-conflict");
    expect(cloud.files.get("src/main.rs")!.text).toBe("fn main() { agent(); }\n");
  });

  it("saves and finds on the reader's shortcuts, in the editor that has the focus", async () => {
    // `mod` is Ctrl in jsdom, which is not a Mac. The find bar has tooltips, so they get their provider.
    const { container } = render(
      <TooltipProvider>
        <EditorPane entry={open()} visible />
      </TooltipProvider>,
    );
    await ready(container);
    const content = view(container).contentDOM;
    type(container, "// mine\n");

    // The pane focuses its editor a frame after it is shown. Let that
    // happen, then move the focus away, so "elsewhere" does not depend on
    // whether the frame has run yet.
    await waitFor(() => expect(content.contains(document.activeElement)).toBe(true));
    act(() => (document.activeElement as HTMLElement | null)?.blur());

    // Not this editor's keys while the focus is elsewhere.
    expect(fireEvent.keyDown(document.body, { key: "s", code: "KeyS", ctrlKey: true })).toBe(true);
    expect(cloud.writes).toHaveLength(0);

    act(() => content.focus());
    expect(fireEvent.keyDown(content, { key: "s", code: "KeyS", ctrlKey: true })).toBe(false);
    await waitFor(() => expect(cloud.files.get("src/main.rs")!.text).toBe("fn main() {}\n// mine\n"));

    // Moved in Settings: the old key no longer saves, the new one does.
    act(() => setPrefs({ shortcuts: { "files.save": ["mod+alt+s"], "files.find": ["mod+shift+y"] } }));
    expect(screen.getByRole("button", { name: "Save" }).textContent).toContain("Ctrl+Alt+S");
    type(container, "// more\n");
    act(() => content.focus());
    fireEvent.keyDown(content, { key: "s", code: "KeyS", ctrlKey: true });
    fireEvent.keyDown(content, { key: "f", code: "KeyF", ctrlKey: true });
    await act(async () => {});
    expect(cloud.writes).toHaveLength(1);
    expect(searchPanelOpen(view(container).state)).toBe(false);

    fireEvent.keyDown(content, { key: "ß", code: "KeyS", ctrlKey: true, altKey: true });
    await waitFor(() => expect(cloud.writes).toHaveLength(2));
    act(() => content.focus());
    act(() => void fireEvent.keyDown(content, { key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true }));
    expect(searchPanelOpen(view(container).state)).toBe(true);
    act(() => setPrefs({ shortcuts: {} }));
  });

  it.each(["editor", "search panel"])("preserves Previous match with %s focus while Home has a default shortcut", async (focus) => {
    setPrefs({ shortcuts: {} });
    cloud.files.set("src/main.rs", { text: "match match match", version: 1 });
    const home = vi.fn();
    const unregisterHome = registerShortcut("app.home", home);
    try {
      const { container } = render(<TooltipProvider><EditorPane entry={open()} visible /></TooltipProvider>);
      await ready(container);
      const editor = view(container);
      act(() => {
        editor.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "match" })), selection: { anchor: 12, head: 17 } });
        if (focus === "search panel") openSearchPanel(editor);
      });
      const target = focus === "editor" ? editor.contentDOM : screen.getByRole("textbox", { name: "Find" });
      act(() => target.focus());
      expect(document.activeElement).toBe(target);

      fireEvent.keyDown(target, { key: "G", code: "KeyG", keyCode: 71, ctrlKey: true, shiftKey: true });
      expect(home).not.toHaveBeenCalled();
      expect(editor.state.selection.main.from).toBe(6);
      expect(editor.state.selection.main.to).toBe(11);

      act(() => target.focus());
      fireEvent.keyDown(target, { key: "0", code: "Digit0", ctrlKey: true, altKey: true });
      expect(home).toHaveBeenCalledTimes(1);
    } finally {
      unregisterHome();
    }
  });

  it("is read-only for a participant", async () => {
    unregister();
    cloud = new FakeCloud(true);
    cloud.files.set("src/main.rs", { text: "fn main() {}\n", version: 1 });
    unregister = registerFileSource(cloud);
    const { container } = await mount();
    expect(screen.getByText("read-only")).toBeTruthy();
    expect(view(container).state.readOnly).toBe(true);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
