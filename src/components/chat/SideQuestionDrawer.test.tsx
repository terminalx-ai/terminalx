import { mouseClick } from "@/test/press";
import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import type { Turn } from "@/lib/transcript";
import type { TabEntry } from "@/types/session";
import { resetSideQuestionsForTest } from "@/lib/sideQuestions";
import { resetComposerDraftsForTest } from "@/lib/composerDrafts";
import { setPrefs } from "@/lib/prefs";
import { isMac } from "@/lib/shortcuts";
import { createSideQuestionResponder } from "@/lib/sideQuestion";
import { SideQuestionDrawer } from "./SideQuestionDrawer";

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
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, available: false, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/hotkeys", () => ({ keycaps: () => [], useHotkey: vi.fn(), useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: { low: "Low", medium: "Medium", high: "High" },
  PERMISSION_MODES: [{ id: "auto", label: "Auto", hint: "" }],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [],
  useModelsLoaded: () => true,
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));

const { Composer } = await import("./Composer");
const { resetComposerHistory } = await import("./useComposerHistory");

const sampleTurns: Turn[] = [
  {
    key: "turn-1",
    seq: 1,
    ts: "2026-12-03T00:00:00Z",
    prompt: { text: "Check why websocket reconnects twice", ts: "2026-12-03T00:00:00Z", seq: 1 },
    work: [{ kind: "text", key: "t-1", text: "Two listeners were attached on mount.", seq: 2 }],
    finalText: "Two listeners were attached on mount.",
    toolCount: 0,
    editedFiles: 0,
    live: false,
  },
];

const tab: TabEntry = {
  id: "tab-pro611",
  harness: "claude",
  model: "claude-opus-5-5",
  effort: "medium",
  permissionMode: "auto",
  status: "idle",
  created: "2026-12-03T00:00:00Z",
  modified: "2026-12-03T00:00:00Z",
};

beforeEach(() => {
  resetSideQuestionsForTest();
  resetComposerDraftsForTest(true);
  setPrefs({ favourites: [] });
  resetComposerHistory();
  dragDropListener.mockResolvedValue(vi.fn());
  invoke.mockReset();
  invoke.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  resetSideQuestionsForTest();
  resetComposerDraftsForTest(true);
  setPrefs({ favourites: [] });
});

describe("SideQuestionDrawer (PRO-611)", () => {
  it("inspects bounded snapshot, runs side question while main turn is busy, and inserts answer into draft", async () => {
    const onAsk = vi.fn(async () => "Guard reconnect with an AbortController in useEffect cleanup.");
    const onInsertIntoDraft = vi.fn();
    const onClose = vi.fn();

    render(
      <SideQuestionDrawer
        sessionId="sess-sq-1"
        open
        onClose={onClose}
        turns={sampleTurns}
        onAsk={onAsk}
        onInsertIntoDraft={onInsertIntoDraft}
        mainTurnBusy
      />,
    );

    expect(screen.getByTestId("side-question-drawer")).toBeTruthy();
    expect(screen.getByText("The agent keeps working")).toBeTruthy();

    // Toggle snapshot preview.
    fireEvent.click(screen.getByTestId("side-question-snapshot-toggle"));
    expect(screen.getByTestId("side-question-snapshot-preview").textContent).toContain(
      "Check why websocket reconnects twice",
    );

    // Ask a side question.
    const input = screen.getByTestId("side-question-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Best way to guard reconnect?" } });
    fireEvent.click(screen.getByTestId("side-question-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("side-question-msg-assistant").textContent).toContain(
        "Guard reconnect with an AbortController",
      ),
    );
    expect(onAsk).toHaveBeenCalledOnce();

    // Insert answer back into main draft.
    fireEvent.click(screen.getByText("Put in my message"));
    expect(onInsertIntoDraft).toHaveBeenCalledWith(
      "Guard reconnect with an AbortController in useEffect cleanup.",
    );

    // Escape closes the drawer.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not steal focus from the main composer when streaming turns tick while open", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const externalInput = document.createElement("textarea");
    document.body.appendChild(externalInput);
    try {
      const { rerender } = render(
        <SideQuestionDrawer
          sessionId="sess-focus-guard"
          open
          onClose={vi.fn()}
          turns={sampleTurns}
          onAsk={vi.fn(async () => "ok")}
          mainTurnBusy
        />,
      );
      // Initial open schedules one focus rAF.
      expect(rafCallbacks).toHaveLength(1);
      act(() => rafCallbacks.shift()?.(0));
      expect(document.activeElement).toBe(screen.getByTestId("side-question-input"));

      // User moves focus back to the main composer.
      externalInput.focus();
      expect(document.activeElement).toBe(externalInput);

      // Streaming turns update arrives: must NOT schedule another focus grab.
      const nextTurns: Turn[] = [
        ...sampleTurns,
        {
          key: "turn-2",
          seq: 5,
          ts: "2026-12-03T00:01:00Z",
          prompt: { text: "Streaming follow-up", ts: "2026-12-03T00:01:00Z", seq: 5 },
          work: [{ kind: "text", key: "t-2", text: "Streaming chunk...", seq: 6 }],
          toolCount: 0,
          editedFiles: 0,
          live: true,
        },
      ];
      rerender(
        <SideQuestionDrawer
          sessionId="sess-focus-guard"
          open
          onClose={vi.fn()}
          turns={nextTurns}
          onAsk={vi.fn(async () => "ok")}
          mainTurnBusy
        />,
      );
      expect(rafCallbacks).toHaveLength(0);
      expect(document.activeElement).toBe(externalInput);
    } finally {
      externalInput.remove();
      rafSpy.mockRestore();
    }
  });
});

describe("Composer PRO-611 end-to-end integration", () => {
  it("integrates paste-as-chip, Cmd+S stashed drafts, TurnTrackPill, the shared favourites picker, and SideQuestionDrawer", async () => {
    setPrefs({ favourites: [{ provider: "codex", model: "gpt-5.4", effort: "high", label: "GPT-5.4", fast: false }] });
    const onSend = vi.fn();
    const onSendWithTrack = vi.fn();
    const onSwitchModel = vi.fn();
    const onAskSideQuestion = vi.fn(async () => "Use exponential backoff capped at 30s.");

    function IntegratedHarness({ busy = false }: { busy?: boolean }) {
      const [draft, setDraft] = useState("");
      return (
        <Composer
          tab={tab}
          busy={busy}
          followUps="hold"
          turns={sampleTurns}
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onSendWithTrack={onSendWithTrack}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
          pasteAsChip
          onSwitchModel={onSwitchModel}
          onAskSideQuestion={onAskSideQuestion}
        />
      );
    }

    const { rerender } = render(<IntegratedHarness busy={false} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    // 1. Large paste converts to paste chip with preview & expand.
    const bigSnippet = Array.from({ length: 18 }, (_, i) => `log line ${i}`).join("\n");
    fireEvent.paste(box, {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? bigSnippet : ""),
      },
    });
    expect(screen.getByTestId("paste-chips-bar")).toBeTruthy();

    // 2. Cmd+S stashes draft + paste chip; Cmd+S on empty composer restores both.
    fireEvent.change(box, { target: { value: "Investigate logs", selectionStart: 16 } });
    fireEvent.keyDown(box, { key: "s", metaKey: true });
    expect(box.value).toBe("");
    expect(screen.queryByTestId("paste-chips-bar")).toBeNull();
    expect(screen.getByTestId("stashed-draft-banner")).toBeTruthy();

    fireEvent.keyDown(box, { key: "s", metaKey: true });
    expect(box.value).toBe("Investigate logs");
    expect(screen.getByTestId("paste-chips-bar")).toBeTruthy();

    // 3. Pick a saved model. The global keyboard shortcuts live in TabView.
    fireEvent.click(screen.getByTestId("model-picker"));
    fireEvent.click(await screen.findByTestId("model-picker-favorite-codex-gpt-5.4"));
    await waitFor(() => expect(screen.queryByTestId("model-picker-favourites")).toBeNull());
    expect(onSwitchModel).toHaveBeenCalledWith({
      provider: "codex", model: "gpt-5.4", effort: "high", fast: false, source: "favourite",
    });

    // 4. Side Question drawer opens while main turn is busy, answers, and inserts into main draft.
    rerender(<IntegratedHarness busy />);
    expect(screen.getByTestId("turn-track-chip")).toBeTruthy();
    fireEvent.click(screen.getByTestId("composer-options-menu"));
    fireEvent.click(await screen.findByTestId("composer-option-side-question"));
    const sqInput = screen.getByTestId("side-question-input");
    fireEvent.change(sqInput, { target: { value: "Backoff cap?" } });
    fireEvent.click(screen.getByTestId("side-question-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("side-question-msg-assistant").textContent).toContain("30s"),
    );
    fireEvent.click(screen.getByText("Put in my message"));
    expect(box.value).toContain("Use exponential backoff capped at 30s.");
    await waitFor(() => expect(document.activeElement).toBe(box));

    // 5. Switch TurnTrackPill to Interrupt from the bar and send: expands paste chip and invokes onSendWithTrack("interrupt", ...).
    mouseClick(screen.getByTestId("turn-track-chip"));
    fireEvent.click(await screen.findByTestId("turn-track-chip-interrupt"));
    expect(screen.getByTestId("turn-track-chip").getAttribute("aria-label")).toBe("Follow-up mode: Send right away");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSendWithTrack).toHaveBeenCalledWith(
      "interrupt",
      expect.stringContaining("log line 17"),
      [],
      undefined,
    );
  });

  it("toggles SideQuestionDrawer via composer.sideQuestion shortcut and runs live ask_side_question IPC without touching main send", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "ask_side_question") {
        return {
          answer: "Clean up the socket listener in the effect teardown.",
          harness: "claude",
          model: "haiku",
          durationMs: 120,
        };
      }
      return [];
    });

    const onSend = vi.fn();
    const responder = createSideQuestionResponder({
      sessionId: "sess-shortcut",
      tabId: tab.id,
      cwd: "/repo/demo",
      harness: tab.harness,
      model: tab.model,
    });

    function ShortcutHarness() {
      const [draft, setDraft] = useState("");
      return (
        <Composer
          tab={tab}
          busy
          turns={sampleTurns}
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
          onAskSideQuestion={responder}
        />
      );
    }

    render(<ShortcutHarness />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;

    // Open via mod+alt+s keyboard shortcut.
    fireEvent.keyDown(box, { key: "s", code: "KeyS", ctrlKey: !isMac, metaKey: isMac, altKey: true });
    const sqInput = await screen.findByTestId("side-question-input");
    fireEvent.change(sqInput, { target: { value: "Does this mutate main chat?" } });
    fireEvent.click(screen.getByTestId("side-question-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("side-question-msg-assistant").textContent).toContain(
        "Clean up the socket listener",
      ),
    );
    expect(invoke).toHaveBeenCalledWith("ask_side_question", {
      request: expect.objectContaining({
        question: "Does this mutate main chat?",
        cwd: "/repo/demo",
        harness: "claude",
        model: "claude-opus-5-5",
        contextSummary: expect.stringContaining("Check why websocket reconnects twice"),
      }),
    });
    expect(onSend).not.toHaveBeenCalled();

    // Toggle closed via the same shortcut from inside the side-question input.
    fireEvent.keyDown(sqInput, { key: "s", code: "KeyS", ctrlKey: !isMac, metaKey: isMac, altKey: true });
    await waitFor(() => expect(screen.queryByTestId("side-question-drawer")).toBeNull());
  });

  it("cancels an in-flight side question cleanly from the Cancel button and when closing the drawer", async () => {
    let rejectFirst!: (err: Error) => void;
    let rejectSecond!: (err: Error) => void;
    const onAsk = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((_, reject) => {
            rejectSecond = reject;
          }),
      );
    const onCancel = vi.fn();
    const onClose = vi.fn();

    render(
      <SideQuestionDrawer
        sessionId="sess-cancel-ui"
        open
        onClose={onClose}
        turns={sampleTurns}
        onAsk={onAsk}
        onCancel={onCancel}
      />,
    );

    const input = screen.getByTestId("side-question-input");
    fireEvent.change(input, { target: { value: "First slow question" } });
    fireEvent.click(screen.getByTestId("side-question-submit"));

    const cancelBtn = await screen.findByTestId("side-question-cancel");
    fireEvent.click(cancelBtn);

    expect(onCancel).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("side-question-thinking")).toBeNull());

    // Late rejection from cancelled backend call must not surface a stale error banner.
    rejectFirst(new Error("Side question cancelled."));
    await Promise.resolve();
    expect(screen.queryByTestId("side-question-error")).toBeNull();

    // Closing mid-request also invokes onCancel cleanly.
    fireEvent.change(input, { target: { value: "Second slow question" } });
    fireEvent.click(screen.getByTestId("side-question-submit"));
    await screen.findByTestId("side-question-thinking");
    fireEvent.click(screen.getByTestId("side-question-close"));

    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    rejectSecond(new Error("Side question cancelled."));
  });
});
