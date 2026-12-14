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
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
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
  PERMISSION_MODES: [{ id: "auto", label: "Auto", hint: "" }],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [],
  useModelsLoaded: () => true,
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));

const { Composer } = await import("./Composer");
const { setPrefs } = await import("@/lib/prefs");
const { resetComposerHistory } = await import("./useComposerHistory");

const tab: TabEntry = {
  id: "tab-rich-1",
  harness: "claude",
  model: "default",
  permissionMode: "auto",
  status: "idle",
  created: "2026-09-04T00:00:00Z",
  modified: "2026-09-04T00:00:00Z",
};

beforeEach(() => {
  resetComposerHistory();
  setPrefs({ richComposer: true, autocorrect: false, promptSnippets: [] });
  dragDropListener.mockResolvedValue(vi.fn());
  invoke.mockReset();
  invoke.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  setPrefs({ richComposer: false, autocorrect: false, promptSnippets: [] });
});

describe("PRO-205 rich inline-chip composer", () => {
  it("toggles between the rich CodeMirror editor and plain textarea via the richComposer flag", () => {
    const view = render(
      <Composer
        tab={tab}
        busy={false}
        draft="Check @src/components/chat/Composer.tsx "
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
      />,
    );

    expect(screen.getByTestId("rich-composer-editor")).toBeTruthy();
    expect(view.container.querySelector("textarea")).toBeNull();
    // Renders the file mention as an inline atom chip whose title shows the full path.
    const chip = view.container.querySelector('[data-composer-chip="file"]') as HTMLElement;
    expect(chip).toBeTruthy();
    expect(chip.getAttribute("title")).toBe("src/components/chat/Composer.tsx");
    expect(chip.getAttribute("data-chip-raw")).toBe("@src/components/chat/Composer.tsx");

    // Turning the flag off switches back to the plain textarea.
    act(() => setPrefs({ richComposer: false }));
    expect(screen.queryByTestId("rich-composer-editor")).toBeNull();
    expect(view.container.querySelector("textarea")).toBeTruthy();
  });

  it("serializes sent text byte-identically to plain text for @file, /cmd, skill and linked dir chips", async () => {
    const onSend = vi.fn();
    const raw = "/review Inspect @src/components/chat/Composer.tsx with $tdd in @~/code/server/ ";

    function RichHarness() {
      const [draft, setDraft] = useState(raw);
      return (
        <Composer
          tab={tab}
          commands={{
            key: "rich-cmds",
            known: () => ({
              commands: [
                { name: "review", description: "Review code", source: "builtin" },
                { name: "tdd", description: "Test-driven dev", source: "user" },
              ],
              note: null,
            }),
            load: async () => ({ commands: [], note: null }),
          }}
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
        />
      );
    }

    const { container } = render(<RichHarness />);
    const commandChip = container.querySelector('[data-composer-chip="command"]');
    expect(commandChip?.getAttribute("data-chip-raw")).toBe("/review");
    // G9: the command chip shows its icon, as the plain composer's CommandChip does (a static SVG, hidden from readers).
    const icon = commandChip?.querySelector("svg");
    expect(icon).toBeTruthy();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(commandChip?.textContent).toBe("/review");
    expect(container.querySelector('[data-composer-chip="file"]')?.getAttribute("title")).toBe("src/components/chat/Composer.tsx");
    expect(container.querySelector('[data-composer-chip="skill"]')?.getAttribute("data-chip-raw")).toBe("$tdd");
    expect(container.querySelector('[data-composer-chip="dir"]')?.getAttribute("title")).toBe("~/code/server/");
    // Inline chips keep their fill and draw no outline.
    for (const chip of container.querySelectorAll(".tx-composer-chip")) {
      expect([...chip.classList].filter((c) => /^(border|ring)(-|$)/.test(c))).toEqual([]);
      expect([...chip.classList].some((c) => c.startsWith("bg-"))).toBe(true);
    }

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSend).toHaveBeenCalledWith(raw.trim(), []);
  });

  it("deletes an inline chip as one unit on Backspace and supports linked-dir chips with Backspace removal", async () => {
    const removed: string[] = [];
    function ChipDeleteHarness() {
      const [draft, setDraft] = useState("Fix @src/lib/shortcuts.ts");
      const [dirs, setDirs] = useState(["~/code/terminalx/terminalx-server"]);
      return (
        <Composer
          tab={tab}
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={vi.fn()}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
          linkedDirs={dirs}
          onRemoveLinkedDir={(dir) => {
            removed.push(dir);
            setDirs((prev) => prev.filter((d) => d !== dir));
          }}
        />
      );
    }

    const { container } = render(<ChipDeleteHarness />);
    expect(screen.getByTestId("linked-dir-chip").textContent).toContain("Linked ~/code/terminalx/terminalx-server");
    const content = container.querySelector(".cm-content") as HTMLElement;
    expect(content).toBeTruthy();
    expect(container.querySelector('[data-composer-chip="file"]')).toBeTruthy();

    // Move caret to the end of the line (immediately after the @src/lib/shortcuts.ts chip)
    // and press Backspace once: the entire chip must be deleted as one atomic unit.
    const cmView = (await import("@codemirror/view")).EditorView.findFromDOM(content);
    expect(cmView).toBeTruthy();
    act(() => {
      cmView!.dispatch({ selection: { anchor: cmView!.state.doc.length } });
    });
    fireEvent.keyDown(content, { key: "Backspace" });
    await waitFor(() => expect(cmView!.state.doc.toString()).toBe("Fix "));
    expect(container.querySelector('[data-composer-chip="file"]')).toBeNull();

    // Deleting the linked-dir chip when draft is empty via Backspace (screen 03.17).
    const emptyHarness = render(
      <Composer
        tab={{ ...tab, id: "tab-rich-empty" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
        linkedDirs={["~/code/terminalx/terminalx-server"]}
        onRemoveLinkedDir={(dir) => removed.push(dir)}
      />,
    );
    const emptyContent = emptyHarness.container.querySelector(".cm-content") as HTMLElement;
    fireEvent.keyDown(emptyContent, { key: "Backspace" });
    expect(removed).toEqual(["~/code/terminalx/terminalx-server"]);
  });

  it("preserves history recall, IME composition guard, autocorrect props, and failed-send draft restore", async () => {
    const onSend = vi.fn().mockRejectedValueOnce(new Error("network failed"));
    function FullHarness() {
      const [draft, setDraft] = useState("");
      return (
        <Composer
          tab={{ ...tab, id: "tab-rich-full" }}
          busy={false}
          draft={draft}
          history={["earlier prompt", "latest prompt"]}
          onDraftChange={setDraft}
          onSend={onSend}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
        />
      );
    }

    const { container } = render(<FullHarness />);
    const content = container.querySelector(".cm-content") as HTMLElement;

    // Autocorrect attributes follow prefs.autocorrect.
    expect(content.getAttribute("spellcheck")).toBe("false");
    expect(content.getAttribute("autocorrect")).toBe("off");
    act(() => setPrefs({ autocorrect: true }));
    await waitFor(() => expect(content.getAttribute("spellcheck")).toBe("true"));
    expect(content.getAttribute("autocorrect")).toBe("on");

    // History recall with ArrowUp recalls the last sent message.
    fireEvent.keyDown(content, { key: "ArrowUp" });
    await waitFor(() => expect(content.textContent).toBe("latest prompt"));

    // IME composition Enter does not send.
    const imeEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(imeEvent, "isComposing", { value: true });
    content.dispatchEvent(imeEvent);
    expect(onSend).not.toHaveBeenCalled();

    // Failed send restores the draft (send-outlives-composer #727).
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("latest prompt", []));
    await waitFor(() => expect(content.textContent).toBe("latest prompt"));
  });

  it("handles smart paste once without duplicating attachments or TSV text", async () => {
    setPrefs({ richComposer: true, longPasteAsAttachment: true });
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() });
    try {
      let latestDraft = "";
      function PasteHarness() {
        const [draft, setDraft] = useState("");
        latestDraft = draft;
        return (
          <Composer
            tab={{ ...tab, id: "tab-rich-paste" }}
            busy={false}
            draft={draft}
            onDraftChange={setDraft}
            onSend={vi.fn()}
            onStop={vi.fn()}
            onSetModel={vi.fn()}
            onSetEffort={vi.fn()}
            onSetMode={vi.fn()}
          />
        );
      }

      const { container } = render(<PasteHarness />);
      const content = container.querySelector(".cm-content") as HTMLElement;

      // 1. Long text paste (>5,000 chars) attaches exactly once and inserts one @pasted-text.txt mention.
      fireEvent.paste(content, {
        clipboardData: {
          files: [],
          getData: (type: string) => (type === "text/plain" ? "x".repeat(6_000) : ""),
        },
      });
      await waitFor(() => expect(latestDraft).toBe("@pasted-text.txt "));
      expect(await screen.findAllByTestId("attachment-preview")).toHaveLength(1);

      // 2. HTML table paste inserts TSV exactly once (not duplicated by parent dropZone onPaste).
      const tableHarness = render(
        <Composer
          tab={{ ...tab, id: "tab-rich-table" }}
          busy={false}
          draft=""
          onDraftChange={(next) => {
            latestDraft = next;
          }}
          onSend={vi.fn()}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
        />,
      );
      const tableContent = tableHarness.container.querySelector(".cm-content") as HTMLElement;
      fireEvent.paste(tableContent, {
        clipboardData: {
          files: [],
          getData: (type: string) =>
            type === "text/html" ? "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>" : "A B 1 2",
        },
      });
      expect(latestDraft).toBe("A\tB\n1\t2");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
