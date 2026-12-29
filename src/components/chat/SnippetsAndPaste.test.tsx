import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import type { TabEntry } from "@/types/session";

const { dragDropListener, invoke, openDialog } = vi.hoisted(() => ({
  dragDropListener: vi.fn(),
  invoke: vi.fn(),
  openDialog: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/components/ui/tooltip", () => ({ Kbd: ({ children }: { children: React.ReactNode }) => <kbd>{children}</kbd>, WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/hotkeys", () => ({ keycaps: () => [], useHotkey: vi.fn(), useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  PERMISSION_MODES: [{ id: "auto", label: "Auto", hint: "" }, { id: "plan", label: "Plan", hint: "" }],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [],
  useModelsLoaded: () => true,
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));

const { Composer } = await import("./Composer");
const { SnippetPickerDialog } = await import("./SnippetPickerDialog");
const { SnippetEditorDialog } = await import("./SnippetEditorDialog");
const { setPrefs } = await import("@/lib/prefs");
const { resetSnippetsCache, saveSnippet } = await import("@/lib/snippets");
const { sendShortcut } = await import("@/lib/shortcuts");
const { resetComposerHistory } = await import("./useComposerHistory");

const tab: TabEntry = {
  id: "tab-snippets",
  harness: "claude",
  model: "default",
  permissionMode: "auto",
  status: "idle",
  created: "2026-09-04T00:00:00Z",
  modified: "2026-09-04T00:00:00Z",
};

function HarnessComposer({
  history = [],
  onSend = vi.fn(),
}: {
  history?: string[];
  onSend?: (text: string, images: unknown[], alternate?: boolean, files?: unknown[]) => void;
}) {
  const [draft, setDraft] = useState("");
  return (
    <Composer
      tab={tab}
      busy={false}
      draft={draft}
      onDraftChange={setDraft}
      onSend={onSend}
      history={history}
      onStop={vi.fn()}
      onSetModel={vi.fn()}
      onSetEffort={vi.fn()}
      onSetMode={vi.fn()}
    />
  );
}

beforeEach(() => {
  resetComposerHistory();
  resetSnippetsCache();
  setPrefs({ promptSnippets: [], longPasteAsAttachment: true });
  dragDropListener.mockResolvedValue(vi.fn());
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "list_snippets") return [];
    if (command === "save_snippet") {
      const s = (args?.snippet ?? {}) as { id?: string; name: string; keyword: string; body: string };
      return { id: s.id ?? "disk-1", name: s.name, keyword: s.keyword, body: s.body, createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T00:00:00Z" };
    }
    if (command === "delete_snippet") return undefined;
    if (command === "read_clipboard_file_paths") return [];
    return [];
  });
  vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() });
});

afterEach(() => {
  cleanup();
  setPrefs({ promptSnippets: [], longPasteAsAttachment: true });
  resetSnippetsCache();
  vi.unstubAllGlobals();
});

describe("PRO-238 prompt snippets", () => {
  it("inserts a snippet via ;keyword trigger and via Cmd+; picker", async () => {
    await saveSnippet({ name: "Review diff", keyword: "review", body: "Review this diff and list regressions." });
    render(<HarnessComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    fireEvent.change(box, { target: { value: "Please ;rev", selectionStart: 11 } });
    const option = await screen.findByRole("option", { name: /;review/ });
    fireEvent.mouseDown(option);
    await waitFor(() => expect(box.value).toBe("Please Review this diff and list regressions."));

    // Clear and insert from Cmd+; picker
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    act(() => sendShortcut("composer.snippets", box));
    const search = await screen.findByRole("combobox", { name: "Search snippets" });
    fireEvent.change(search, { target: { value: "review" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("Review this diff and list regressions."));
  });

  it("shows empty state with New snippet and Save the last prompt, and no-match creation", async () => {
    const onInsert = vi.fn();
    const view = render(<SnippetPickerDialog lastPrompt="Write unit tests first" onInsert={onInsert} onClose={vi.fn()} />);
    expect(screen.getByTestId("snippets-empty-state")).toBeTruthy();
    expect(screen.getByText("No snippets yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New snippet" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save the last prompt" }));
    expect(await screen.findByTestId("snippet-editor-dialog")).toBeTruthy();
    expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("Write unit tests first");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Reopen picker and search for an unknown keyword
    view.rerender(<SnippetPickerDialog lastPrompt="Write unit tests first" onInsert={onInsert} onClose={vi.fn()} />);
    const search = await screen.findByRole("combobox", { name: "Search snippets" });
    fireEvent.change(search, { target: { value: "relnotes" } });
    expect(await screen.findByText("No snippets match ;relnotes")).toBeTruthy();
    expect(screen.getByRole("button", { name: /New snippet “relnotes”/ })).toBeTruthy();
  });

  it("prompts to discard unsaved edits in SnippetEditorDialog", () => {
    const onClose = vi.fn();
    render(<SnippetEditorDialog onClose={onClose} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Triage" } });
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Check logs" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Discard changes to this snippet?")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("PRO-238 smart paste handling", () => {
  it("turns a 20,000-character paste into a Pasted text card with preview dialog and Insert as text", async () => {
    const onSend = vi.fn();
    render(<HarnessComposer onSend={onSend} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    const huge = Array.from({ length: 10 }, () => "a".repeat(2_000)).join("\n");

    fireEvent.paste(box, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? huge : ""),
      },
    });

    expect(await screen.findByText("Pasted text")).toBeTruthy();
    expect(await screen.findByText("20,009 chars · 10 lines")).toBeTruthy();
    expect(box.value).toBe("");

    // Clicking the card opens the preview dialog with Copy, Insert as text, and Close.
    fireEvent.click(screen.getByRole("button", { name: "Open Pasted text" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("20,009 chars · 10 lines");
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Insert as text" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByTestId("attachment-preview")).toBeNull();
    expect(box.value).toBe(huge);

    // Re-paste and send: sent text is "" and one pasted-text.txt file is attached.
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.paste(box, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? huge : ""),
      },
    });
    expect(await screen.findByText("Pasted text")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const [text, _images, _alt, files] = onSend.mock.calls[0] as [string, unknown[], boolean, { name: string }[]];
    expect(text).toBe("");
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe("pasted-text.txt");
  });

  it("resets pasted-text numbering based on current composer attachments and leaves a clean draft when removed", async () => {
    const onSend = vi.fn();
    render(<HarnessComposer onSend={onSend} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    const pasteLong = (ch: string) =>
      fireEvent.paste(box, {
        clipboardData: {
          files: [],
          getData: (type: string) => (type === "text/plain" ? ch.repeat(6_000) : ""),
        },
      });

    // First paste -> Pasted text, second in same draft -> Pasted text 2
    pasteLong("a");
    await waitFor(() => expect(screen.getAllByTestId("attachment-name").map((el) => el.textContent)).toEqual(["Pasted text"]));
    pasteLong("b");
    await waitFor(() => expect(screen.getAllByTestId("attachment-name").map((el) => el.textContent)).toEqual(["Pasted text", "Pasted text 2"]));

    // Removing the first card leaves a clean draft (no leftover @mention) and frees slot 1.
    fireEvent.click(screen.getByRole("button", { name: "Remove Pasted text" }));
    await waitFor(() => expect(screen.getAllByTestId("attachment-name").map((el) => el.textContent)).toEqual(["Pasted text 2"]));
    expect(box.value).toBe("");

    // Removing the remaining card leaves zero attachments and a clean draft.
    fireEvent.click(screen.getByRole("button", { name: "Remove Pasted text 2" }));
    await waitFor(() => expect(screen.queryByTestId("attachment-preview")).toBeNull());
    expect(box.value).toBe("");

    // After sending (or clearing), a fresh single paste is named Pasted text again (not Pasted text 3).
    pasteLong("c");
    await waitFor(() => expect(screen.getAllByTestId("attachment-name").map((el) => el.textContent)).toEqual(["Pasted text"]));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());

    pasteLong("d");
    await waitFor(() => expect(screen.getAllByTestId("attachment-name").map((el) => el.textContent)).toEqual(["Pasted text"]));
  });

  it("keeps long pastes inline when Long pastes become attachments is turned off", () => {
    setPrefs({ longPasteAsAttachment: false });
    render(<HarnessComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? "b".repeat(8_000) : ""),
      },
    });
    box.dispatchEvent(pasteEvent);
    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("attachment-preview")).toBeNull();
  });

  it("pastes HTML tables as tab-separated text", async () => {
    render(<HarnessComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.paste(box, {
      clipboardData: {
        files: [],
        getData: (type: string) =>
          type === "text/html"
            ? "<table><tr><th>Col A</th><th>Col B</th></tr><tr><td>1</td><td>2</td></tr></table>"
            : "Col A Col B 1 2",
      },
    });
    await waitFor(() => expect(box.value).toBe("Col A\tCol B\n1\t2"));
  });

  it("pastes copied OS files as @paths on Cmd+Shift+V", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "read_clipboard_file_paths") return ["/Users/me/repo/src/app.ts", "/Users/me/My Docs/spec.md"];
      return [];
    });
    render(<HarnessComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    act(() => sendShortcut("composer.pastePaths", box));
    await waitFor(() => expect(box.value).toBe('@/Users/me/repo/src/app.ts @"/Users/me/My Docs/spec.md" '));
  });
});
