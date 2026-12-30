import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { cloneElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import type { ModelInfo } from "@/lib/api";
import type { TabEntry } from "@/types/session";
import { mouseClick } from "@/test/press";

const { dragDropListener, invoke, openDialog, chooseMode } = vi.hoisted(() => ({
  dragDropListener: vi.fn(),
  invoke: vi.fn(),
  openDialog: vi.fn(),
  chooseMode: vi.fn((_harness: string, mode: string, onSetMode: (m: string) => void) => onSetMode(mode)),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/components/ui/tooltip", () => ({ Kbd: ({ children }: { children: React.ReactNode }) => <kbd>{children}</kbd>, WithTooltip: ({ children, label }: { children: React.ReactElement<Record<string, unknown>>; label?: string }) => cloneElement(children, label ? { "data-tooltip": label } : {}) }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: ({ disabled }: { disabled?: boolean }) => <button aria-label="Dictate" disabled={disabled} />,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, available: true, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/hotkeys", () => ({
  keycaps: () => [],
  useHotkey: vi.fn(),
  useShortcut: vi.fn(),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => (id: string) =>
    id === "composer.openModelPicker"
      ? ["⌘", "/"]
      : id === "composer.cycleEffort"
        ? ["⇧", "⌘", "/"]
        : id === "composer.snippets"
          ? ["⌘", ";"]
          : [],
}));
const listed = vi.hoisted(() => ({ models: [] as ModelInfo[], loaded: true }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: { low: "Low", medium: "Medium", high: "High" },
  PERMISSION_MODES: [
    { id: "auto", label: "Auto", hint: "" },
    { id: "manual", label: "Ask every time", hint: "" },
    { id: "plan", label: "Plan mode", hint: "" },
  ],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => listed.models,
  useModelsLoaded: () => listed.loaded,
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode }));

const { Composer } = await import("./Composer");
const {
  composerPlaceholder,
  IDLE_PLACEHOLDER,
  PLAN_OPEN_PLACEHOLDER,
  VIEW_ONLY_PLACEHOLDER,
  WAKING_PLACEHOLDER,
  WORKING_HOLD_PLACEHOLDER,
  WORKING_STEER_PLACEHOLDER,
} = await import("./composerPlaceholder");
const { sendShortcut } = await import("@/lib/shortcuts");
const { setPrefs } = await import("@/lib/prefs");
const { notifyDraftInjected } = await import("@/lib/drafts");
const { resetSnippetsCache, saveSnippet } = await import("@/lib/snippets");
const { resetModelLoadoutsForTest } = await import("@/lib/modelLoadouts");

const baseTab: TabEntry = {
  id: "tab-208",
  harness: "claude",
  model: "claude-opus-5-5",
  effort: "low",
  permissionMode: "auto",
  status: "idle",
  created: "2026-09-04T00:00:00Z",
  modified: "2026-09-04T00:00:00Z",
};

const modelEntry = (id: string, label: string, description: string | null = null): ModelInfo => ({
  id,
  label,
  harness: "claude",
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  acceptsImages: true,
  isDefault: id === "claude-opus-5-5",
  upgrade: null,
  description,
});

beforeEach(() => {
  resetSnippetsCache();
  resetModelLoadoutsForTest(true);
  setPrefs({ promptSnippets: [] });
  listed.models = [
    modelEntry("claude-opus-5-5", "Opus 5.5", "Most capable"),
    modelEntry("claude-sonnet-5-5", "Sonnet 5.5", "Fast coding model"),
    modelEntry("claude-haiku-4-5", "Haiku 4.5", "Lightweight"),
  ];
  dragDropListener.mockResolvedValue(vi.fn());
  invoke.mockReset();
  invoke.mockResolvedValue([]);
  chooseMode.mockClear();
});

afterEach(() => {
  cleanup();
  setPrefs({ promptSnippets: [] });
  resetSnippetsCache();
  resetModelLoadoutsForTest(true);
  listed.models = [];
});

describe("PRO-208 state placeholders", () => {
  it("resolves every composer state placeholder accurately", () => {
    expect(composerPlaceholder({ busy: false })).toBe(IDLE_PLACEHOLDER);
    expect(composerPlaceholder({ busy: true, followUps: "now" })).toBe(WORKING_STEER_PLACEHOLDER);
    expect(composerPlaceholder({ busy: true, followUps: "hold" })).toBe(WORKING_HOLD_PLACEHOLDER);
    expect(composerPlaceholder({ busy: false, planOpen: true })).toBe(PLAN_OPEN_PLACEHOLDER);
    expect(composerPlaceholder({ busy: true, editingHeldIndex: 2 })).toBe("Editing held message 2 · esc cancels");
    expect(composerPlaceholder({ busy: false, disabled: true })).toBe(VIEW_ONLY_PLACEHOLDER);
    expect(composerPlaceholder({ busy: false, waking: true })).toBe(WAKING_PLACEHOLDER);
  });

  it("renders the matching placeholder in Composer across states", () => {
    const props = {
      tab: baseTab,
      busy: false,
      draft: "",
      onDraftChange: vi.fn(),
      onSend: vi.fn(),
      onStop: vi.fn(),
      onSetModel: vi.fn(),
      onSetEffort: vi.fn(),
      onSetMode: vi.fn(),
    };
    const view = render(<Composer {...props} />);
    const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;

    expect(box().placeholder).toBe(IDLE_PLACEHOLDER);

    view.rerender(<Composer {...props} busy followUps="hold" />);
    expect(box().placeholder).toBe(WORKING_HOLD_PLACEHOLDER);

    view.rerender(<Composer {...props} planOpen />);
    expect(box().placeholder).toBe(PLAN_OPEN_PLACEHOLDER);

    view.rerender(<Composer {...props} editingHeldIndex={2} />);
    expect(box().placeholder).toBe("Editing held message 2 · esc cancels");

    view.rerender(<Composer {...props} disabled />);
    expect(box().placeholder).toBe(VIEW_ONLY_PLACEHOLDER);

    view.rerender(<Composer {...props} disabled disabledPlaceholder="This chat was continued on another device" />);
    expect(box().placeholder).toBe("This chat was continued on another device");

    view.rerender(<Composer {...props} waking />);
    expect(box().placeholder).toBe(WAKING_PLACEHOLDER);
  });
});

describe("PRO-208 composer options menu & narrow overflow", () => {
  it("exposes Link issue, Plan mode toggle, and Add snippet from a narrow composer", async () => {
    await saveSnippet({ name: "Review", keyword: "review", body: "Review the diff carefully." });
    const onLinkIssue = vi.fn();
    const onSetMode = vi.fn();

    function NarrowComposer() {
      const [draft, setDraft] = useState("");
      const [mode, setMode] = useState("auto");
      return (
        <Composer
          tab={{ ...baseTab, permissionMode: mode }}
          narrow
          files={{ key: "repo", search: async () => [] }}
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={vi.fn()}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={(next) => {
            setMode(next);
            onSetMode(next);
          }}
          onLinkIssue={onLinkIssue}
        />
      );
    }

    render(<NarrowComposer />);
    // In narrow mode, secondary buttons (including inline Dictate) fold out of the inline bar into More composer actions.
    expect(screen.queryByRole("button", { name: "Mention a file" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();

    const trigger = screen.getByTestId("composer-options-menu");
    mouseClick(trigger);
    expect(await screen.findByTestId("composer-option-link-issue")).toBeTruthy();
    expect(screen.getByTestId("composer-option-plan-mode")).toBeTruthy();
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    expect(screen.getByTestId("composer-option-add-snippet")).toBeTruthy();
    expect(screen.getByTestId("composer-overflow-mention")).toBeTruthy();
    expect(screen.getByTestId("composer-overflow-attach")).toBeTruthy();
    expect(screen.getByTestId("composer-overflow-dictate")).toBeTruthy();

    // Link issue works
    fireEvent.click(screen.getByTestId("composer-option-link-issue"));
    expect(onLinkIssue).toHaveBeenCalledOnce();

    // Plan mode toggles on and off
    mouseClick(trigger);
    fireEvent.click(await screen.findByTestId("composer-option-plan-mode"));
    expect(onSetMode).toHaveBeenLastCalledWith("plan");

    mouseClick(trigger);
    fireEvent.click(await screen.findByTestId("composer-option-plan-mode"));
    expect(onSetMode).toHaveBeenLastCalledWith("auto");

    // Add snippet opens the snippet picker
    mouseClick(trigger);
    fireEvent.click(await screen.findByTestId("composer-plus-more"));
    fireEvent.click(await screen.findByTestId("composer-option-add-snippet"));
    expect(await screen.findByTestId("snippet-picker-dialog")).toBeTruthy();
  });

  it("keeps AI Editor popover and hidden file input usable from the narrow overflow menu", async () => {
    const aiEditor = { run: vi.fn(async () => "Improved"), cancel: vi.fn() };
    function NarrowAiComposer() {
      const [draft, setDraft] = useState("fix teh draft");
      return (
        <Composer
          tab={baseTab}
          narrow
          aiEditor={aiEditor}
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

    const { container } = render(<NarrowAiComposer />);
    // Inline buttons are hidden in narrow mode, but the hidden file input stays mounted for fallback picking.
    expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();
    expect(screen.queryByTestId("ai-editor")).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeTruthy();

    mouseClick(screen.getByTestId("composer-options-menu"));
    fireEvent.click(await screen.findByTestId("composer-plus-more"));
    fireEvent.click(await screen.findByTestId("composer-overflow-ai-editor"));
    expect(await screen.findByTestId("ai-editor-panel")).toBeTruthy();
    // The + menu closing must not hand focus back to its button: focus outside the AI Editor would dismiss it.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.getByTestId("ai-editor-panel")).toBeTruthy();
    expect(document.activeElement).not.toBe(screen.getByTestId("composer-options-menu"));
  });

  it("hides Add snippet when no snippets exist", async () => {
    render(
      <Composer
        tab={baseTab}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
        onLinkIssue={vi.fn()}
      />,
    );
    mouseClick(screen.getByTestId("composer-options-menu"));
    expect(await screen.findByTestId("composer-option-link-issue")).toBeTruthy();
    expect(screen.queryByTestId("composer-option-add-snippet")).toBeNull();
  });
});

describe("PRO-208 model picker search & shortcuts", () => {
  it("opens the model picker on Cmd+/, filters models, shows no-match state, and cycles effort on Cmd+Shift+/", async () => {
    const onSetModel = vi.fn();
    const onSetEffort = vi.fn();
    render(
      <Composer
        tab={baseTab}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={onSetModel}
        onSetEffort={onSetEffort}
        onSetMode={vi.fn()}
      />,
    );
    const box = screen.getByRole("textbox");

    // Cycle effort via Cmd+Shift+/
    act(() => sendShortcut("composer.cycleEffort", box));
    expect(onSetEffort).toHaveBeenCalledWith("medium");

    // Open model picker via Cmd+/
    act(() => sendShortcut("composer.openModelPicker", box));
    const search = await screen.findByTestId("model-picker-search");

    // No-match state (screen 04.03)
    fireEvent.change(search, { target: { value: "gemini" } });
    expect(screen.getByTestId("model-picker-no-match").textContent).toBe("No models match “gemini”");

    // Matching filter selects a model
    fireEvent.change(search, { target: { value: "sonnet" } });
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitemradio");
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain("Sonnet 5.5");
    fireEvent.click(items[0]);
    expect(onSetModel).toHaveBeenCalledWith("claude-sonnet-5-5");
  });
});

describe("PRO-617 VoiceModeBar mounted in Composer", () => {
  const baseProps = {
    tab: baseTab,
    busy: false,
    draft: "",
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onSetMode: vi.fn(),
  };

  it("keeps VoiceModeBar collapsed when inactive, opens via + menu, wires mute/PTT, and closes cleanly", async () => {
    render(<Composer {...baseProps} />);

    // Collapsed by default: VoiceModeBar is hidden and the toolbar stays minimal.
    expect(screen.queryByTestId("voice-mode-bar")).toBeNull();
    expect(screen.queryByTestId("composer-voice-mode-toggle")).toBeNull();

    // Clicking Voice mode inside the + popover opens VoiceModeBar, starts listening,
    // and never bounces focus back to the + trigger button (which would re-open its tooltip).
    const trigger = screen.getByTestId("composer-options-menu");
    mouseClick(trigger);
    await act(async () => {
      fireEvent.click(await screen.findByTestId("composer-plus-more"));
      fireEvent.click(await screen.findByTestId("composer-option-voice-mode"));
    });
    expect(screen.getByTestId("voice-mode-bar")).toBeTruthy();
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Listening");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(document.activeElement).not.toBe(trigger);

    // Mute/unmute and switch to Push-to-Talk mode inside the mounted VoiceModeBar.
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    expect(screen.getByRole("button", { name: "Unmute microphone" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Switch to push-to-talk mode" }));
    expect(screen.getByRole("button", { name: "Hold to talk" })).toBeTruthy();

    // Closing the voice bar stops the active voice session and collapses cleanly.
    fireEvent.click(screen.getByTestId("voice-mode-close"));
    expect(screen.queryByTestId("voice-mode-bar")).toBeNull();
  });

  it("folds voice mode toggle into More composer actions when narrow", async () => {
    render(<Composer {...baseProps} narrow />);

    expect(screen.queryByTestId("composer-voice-mode-toggle")).toBeNull();
    expect(screen.queryByTestId("voice-mode-bar")).toBeNull();

    mouseClick(screen.getByTestId("composer-options-menu"));
    await act(async () => {
      fireEvent.click(await screen.findByTestId("composer-plus-more"));
      fireEvent.click(await screen.findByTestId("composer-option-voice-mode"));
    });
    expect(screen.getByTestId("voice-mode-bar")).toBeTruthy();
    expect(screen.getByTestId("voice-state-badge").textContent).toContain("Listening");

    fireEvent.click(screen.getByTestId("voice-mode-close"));
    expect(screen.queryByTestId("voice-mode-bar")).toBeNull();
  });

  it("says the follow-up mode once, as a chip in the bar", async () => {
    const { container } = render(<Composer {...baseProps} busy followUps="now" />);

    const toolbar = container.querySelector("[data-composer-toolbar]") as HTMLElement;
    expect(within(toolbar).queryByTestId("turn-track-pill")).toBeNull();
    expect(within(toolbar).getByTestId("model-picker")).toBeTruthy();
    expect(within(toolbar).getByTestId("composer-options-menu")).toBeTruthy();
    // No noisy follow-up shortcut caption line underneath the rounded composer card.
    expect(screen.queryByTestId("follow-up-hint")).toBeNull();

    // The bar says it in one chip, so the + menu does not say it again.
    expect(within(toolbar).getByTestId("turn-track-chip")).toBeTruthy();
    mouseClick(screen.getByTestId("composer-options-menu"));
    expect(screen.queryByTestId("turn-track-bar")).toBeNull();
  });

  it("keeps the follow-up mode visible in the composer row while busy, and changes it from there", async () => {
    const onTurnTrackChange = vi.fn();
    const { container, rerender } = render(<Composer {...baseProps} busy followUps="hold" onTurnTrackChange={onTurnTrackChange} />);
    const toolbar = container.querySelector("[data-composer-toolbar]") as HTMLElement;
    const chip = within(toolbar).getByTestId("turn-track-chip");
    expect(chip.getAttribute("aria-label")).toBe("Follow-up mode: Send after this turn");

    mouseClick(chip);
    fireEvent.click(await screen.findByTestId("turn-track-chip-interrupt"));
    expect(onTurnTrackChange).toHaveBeenLastCalledWith("interrupt");
    expect(within(toolbar).getByTestId("turn-track-chip").getAttribute("aria-label")).toBe("Follow-up mode: Send right away");

    // Idle, a follow-up mode means nothing, so it is not shown.
    rerender(<Composer {...baseProps} busy={false} followUps="hold" onTurnTrackChange={onTurnTrackChange} />);
    expect(within(toolbar).queryByTestId("turn-track-chip")).toBeNull();
  });

  it.each([
    ["plan", "Plan"],
    ["acceptEdits", "Accept edits"],
    ["auto", "Auto"],
  ])("shows a %s permission mode in the composer row, and its chip opens the mode menu", async (mode, label) => {
    const onSetMode = vi.fn();
    const { container } = render(<Composer {...baseProps} tab={{ ...baseTab, permissionMode: mode }} onSetMode={onSetMode} />);
    const toolbar = container.querySelector("[data-composer-toolbar]") as HTMLElement;
    const chip = within(toolbar).getByTestId("permission-mode");
    expect(chip.getAttribute("aria-label")).toBe(`Permission mode: ${label}`);
    mouseClick(chip);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Ask every time/ }));
    expect(onSetMode).toHaveBeenLastCalledWith("manual");
  });

  it("shows the unified permission dropdown for every mode (default, Auto, and Bypass)", async () => {
    const { container, rerender } = render(<Composer {...baseProps} tab={{ ...baseTab, permissionMode: "manual" }} />);
    const toolbar = container.querySelector("[data-composer-toolbar]") as HTMLElement;
    const chip = within(toolbar).getByTestId("permission-mode");
    expect(chip.getAttribute("data-bypass-active")).toBe("false");
    expect(within(chip).getByTestId("permission-mode-label").textContent).toBe("Ask every time");

    rerender(<Composer {...baseProps} tab={{ ...baseTab, permissionMode: "bypassPermissions" }} />);
    const bypassChip = within(toolbar).getByTestId("permission-mode");
    expect(bypassChip.getAttribute("data-bypass-active")).toBe("true");
    expect(within(bypassChip).getByTestId("permission-mode-label").textContent).toBe("Full access");
    expect(bypassChip.getAttribute("aria-label")).toBe("Permission mode: Full access");
  });

  it("routes Queue, Steer, and Interrupt seamlessly via onSendWithTrack and allows consecutive queued messages", async () => {
    const onSend = vi.fn();
    const onSendWithTrack = vi.fn(async () => undefined);

    function BusyHarness() {
      const [draft, setDraft] = useState("");
      return (
        <Composer
          {...baseProps}
          busy
          followUps="now"
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onSendWithTrack={onSendWithTrack}
        />
      );
    }

    render(<BusyHarness />);
    const box = screen.getByRole("textbox");

    // Open + popover, select Queue in TurnTrackPill, and send two consecutive queued follow-ups.
    mouseClick(screen.getByTestId("turn-track-chip"));
    fireEvent.click(await screen.findByTestId("turn-track-chip-queue"));
    fireEvent.change(box, { target: { value: "First queued follow-up" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSendWithTrack).toHaveBeenNthCalledWith(1, "queue", "First queued follow-up", [], undefined);

    fireEvent.change(box, { target: { value: "Second queued follow-up" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSendWithTrack).toHaveBeenNthCalledWith(2, "queue", "Second queued follow-up", [], undefined);

    // Switch to Steer and Interrupt inside the + popover and confirm each routes cleanly.
    if (!screen.queryByTestId("turn-track-steer")) mouseClick(screen.getByTestId("turn-track-chip"));
    fireEvent.click(await screen.findByTestId("turn-track-chip-steer"));
    fireEvent.change(box, { target: { value: "Steer live" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSendWithTrack).toHaveBeenNthCalledWith(3, "steer", "Steer live", [], undefined);

    if (!screen.queryByTestId("turn-track-interrupt")) mouseClick(screen.getByTestId("turn-track-chip"));
    fireEvent.click(await screen.findByTestId("turn-track-chip-interrupt"));
    fireEvent.change(box, { target: { value: "Interrupt now" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSendWithTrack).toHaveBeenNthCalledWith(4, "interrupt", "Interrupt now", [], undefined);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps default followUps=now direct send when canSteer is false until Queue is explicitly chosen", async () => {
    const onSend = vi.fn(async () => undefined);
    const onSendWithTrack = vi.fn(async () => undefined);

    function NonSteerBusyHarness() {
      const [draft, setDraft] = useState("");
      return (
        <Composer
          {...baseProps}
          busy
          followUps="now"
          canSteer={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onSendWithTrack={onSendWithTrack}
        />
      );
    }

    render(<NonSteerBusyHarness />);
    const box = screen.getByRole("textbox");

    // Without touching TurnTrackPill, default followUps="now" routes through onSend directly.
    fireEvent.change(box, { target: { value: "Direct follow-up" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSend).toHaveBeenCalledWith("Direct follow-up", []);
    expect(onSendWithTrack).not.toHaveBeenCalled();

    // Explicitly clicking Queue inside the + popover routes through onSendWithTrack("queue", ...).
    mouseClick(screen.getByTestId("turn-track-chip"));
    fireEvent.click(await screen.findByTestId("turn-track-chip-queue"));
    fireEvent.change(box, { target: { value: "Explicitly queued" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(onSendWithTrack).toHaveBeenCalledWith("queue", "Explicitly queued", [], undefined);
  });

  it("does not focus a disabled RichComposerEditor or textarea when external draft text is injected", async () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    try {
      render(<Composer {...baseProps} disabled richEditor draft="Injected text" />);
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.focus();
      expect(document.activeElement).toBe(outside);

      act(() => {
        notifyDraftInjected(baseTab.id);
      });

      expect(document.activeElement).toBe(outside);
      outside.remove();
    } finally {
      rafSpy.mockRestore();
    }
  });
});

describe("Composer Plan Mode view, Quick Slots compact menu, and Microphone relocation", () => {
  const baseTab: TabEntry = {
    id: "tab-plan-ux",
    harness: "codex",
    model: "gpt-5.4",
    permissionMode: "plan",
    status: "idle",
    created: "2026-12-09T00:00:00Z",
    modified: "2026-12-09T00:00:00Z",
  };

  it("renders calm Plan Mode banner, tint, context placeholder, and restores lastNonPlanMode on Exit button and Shift+Tab across Claude and non-Claude tabs", () => {
    const onSetMode = vi.fn();
    const onCycleMode = vi.fn();

    // 1. Local Claude tab starts in "manual" (Ask every time), switches to "plan",
    //    and exits via button & Shift+Tab without escalating to "auto" or calling onCycleMode.
    const claudeManualTab: TabEntry = {
      ...baseTab,
      id: "tab-claude-plan",
      harness: "claude",
      model: "claude-opus-5-5",
      permissionMode: "manual",
    };
    const { rerender } = render(
      <Composer
        tab={claudeManualTab}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
        onCycleMode={onCycleMode}
      />,
    );

    rerender(
      <Composer
        tab={{ ...claudeManualTab, permissionMode: "plan" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
        onCycleMode={onCycleMode}
      />,
    );

    const composerBox = document.querySelector("[data-composer-box]") as HTMLElement;
    expect(composerBox.getAttribute("data-plan-mode")).toBe("true");
    expect(composerBox.className).toContain("border-info/45");

    const banner = screen.getByTestId("composer-plan-mode-banner");
    expect(banner.textContent).toContain("Plan mode · Read-only — no edits or commands");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).placeholder).toBe("Describe what you want to plan…");

    fireEvent.click(screen.getByTestId("composer-exit-plan-mode"));
    expect(onSetMode).toHaveBeenLastCalledWith("manual");
    expect(onCycleMode).not.toHaveBeenCalled();

    onSetMode.mockClear();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Tab", shiftKey: true });
    expect(onSetMode).toHaveBeenLastCalledWith("manual");
    expect(onCycleMode).not.toHaveBeenCalled();

    // 2. Non-Claude tab starting in "auto" -> "plan" restores "auto" on BOTH Exit button and Shift+Tab.
    onSetMode.mockClear();
    rerender(
      <Composer
        tab={{ ...baseTab, id: "tab-codex-auto", permissionMode: "auto" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
      />,
    );
    rerender(
      <Composer
        tab={{ ...baseTab, id: "tab-codex-auto", permissionMode: "plan" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-exit-plan-mode"));
    expect(onSetMode).toHaveBeenLastCalledWith("auto");

    onSetMode.mockClear();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Tab", shiftKey: true });
    expect(onSetMode).toHaveBeenLastCalledWith("auto");

    // 3. Tab opened directly in "plan" (no prior non-plan mode) falls back safely to "manual".
    onSetMode.mockClear();
    rerender(
      <Composer
        tab={{ ...baseTab, id: "tab-fresh-plan", permissionMode: "plan" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-exit-plan-mode"));
    expect(onSetMode).toHaveBeenLastCalledWith("manual");

    // 4. Disabled or locked keeps the read-only Plan Mode banner visible while disabling Exit plan mode.
    rerender(
      <Composer
        tab={{ ...baseTab, id: "tab-fresh-plan", permissionMode: "plan" }}
        busy={false}
        disabled
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
      />,
    );
    expect(screen.getByTestId("composer-plan-mode-banner")).toBeTruthy();
    expect((screen.getByTestId("composer-exit-plan-mode") as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <Composer
        tab={{ ...baseTab, id: "tab-fresh-plan", permissionMode: "plan" }}
        busy={false}
        modeLockedReason="Permission mode locked"
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
      />,
    );
    expect(screen.getByTestId("composer-plan-mode-banner")).toBeTruthy();
    expect((screen.getByTestId("composer-exit-plan-mode") as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers Shift+Tab Plan and the Read-only banner only for an agent that enforces Plan (G23)", () => {
    const onSetMode = vi.fn();
    const props = { busy: false, draft: "", onDraftChange: vi.fn(), onSend: vi.fn(), onStop: vi.fn(), onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetMode };
    const { rerender } = render(<Composer {...props} tab={{ ...baseTab, id: "tab-no-plan", permissionMode: "manual" }} planMode={false} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Tab", shiftKey: true });
    expect(onSetMode).not.toHaveBeenCalled();
    // A mode reported as "plan" by an agent with no Plan enforcement is not called read-only.
    rerender(<Composer {...props} tab={{ ...baseTab, id: "tab-no-plan", permissionMode: "plan" }} planMode={false} />);
    expect(screen.queryByTestId("composer-plan-mode-banner")).toBeNull();
    // An agent that has Plan keeps both.
    rerender(<Composer {...props} tab={{ ...baseTab, id: "tab-no-plan", permissionMode: "manual" }} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Tab", shiftKey: true });
    expect(onSetMode).toHaveBeenCalledWith("plan");
  });

  it("opens Quick Slots (1–5) in compact mode without duplicate model search and supports nested Microphone selection inside + menu", async () => {
    let selectedDevice: string | null = null;
    invoke.mockImplementation(async (command: string, args?: { device?: string | null }) => {
      if (command === "transcription_preferences") {
        return { model: "apple", inputDevice: selectedDevice, muteWhileRecording: false };
      }
      if (command === "transcription_inputs") {
        return [
          { id: "Built-in Mic", name: "Built-in Mic", isDefault: true },
          { id: "USB Studio Mic", name: "USB Studio Mic", isDefault: false },
        ];
      }
      if (command === "transcription_set_input") {
        selectedDevice = args?.device ?? null;
        return undefined;
      }
      return [];
    });

    listed.models = [
      { id: "gpt-5.4", label: "GPT-5.4", harness: "codex", efforts: ["medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: true, upgrade: null, description: null },
    ];
    render(
      <Composer
        tab={{ ...baseTab, permissionMode: "auto" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
      />,
    );

    // Local Permissions menu no longer includes Microphone.
    mouseClick(screen.getByTestId("permission-mode"));
    const permMenu = await screen.findByRole("menu");
    expect(permMenu.textContent).not.toContain("Microphone");
    fireEvent.keyDown(permMenu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // Let Radix DropdownMenu's deferred close-focus tick settle before opening the + popover.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // + popover includes Microphone picker right alongside Dictate / Voice mode, and selecting a device works.
    mouseClick(screen.getByTestId("composer-options-menu"));
    const plusPopover = await screen.findByTestId("composer-plus-popover");
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    const micRow = within(plusPopover).getByTestId("composer-option-microphone");
    const micTrigger = within(micRow).getByRole("button", { name: /^Transcription audio input:/ });
    mouseClick(micTrigger);

    const usbMicItem = await screen.findByRole("menuitemradio", { name: /USB Studio Mic/ });
    fireEvent.click(usbMicItem);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("transcription_set_input", { device: "USB Studio Mic" });
    });
    expect(selectedDevice).toBe("USB Studio Mic");
    await waitFor(() => {
      expect(micTrigger.getAttribute("aria-label")).toBe("Transcription audio input: USB Studio Mic");
    });
    fireEvent.keyDown(plusPopover, { key: "Escape" });

    // Favourites hold the quick slots (P7); with none starred the section is not there.
    mouseClick(screen.getByTestId("model-picker"));
    expect(await screen.findByTestId("model-picker-search")).toBeTruthy();
    expect(screen.queryByTestId("model-picker-favourites")).toBeNull();
    expect(screen.queryByTestId("model-picker-loadouts")).toBeNull();
  });

  it("surfaces unified Favourites and search-activated cross-provider models in the main Model picker (P7/P8)", async () => {
    const onSetModel = vi.fn();
    const onApplyModelLoadout = vi.fn();
    listed.models = [
      { id: "gpt-5.4", label: "GPT-5.4", harness: "codex", efforts: ["medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: true, upgrade: null, description: null },
    ];

    render(
      <Composer
        tab={{ ...baseTab, permissionMode: "auto" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={onSetModel}
        onSetEffort={vi.fn()}
        onSetMode={vi.fn()}
        onApplyModelLoadout={onApplyModelLoadout}
        unifiedModels={[
          { provider: "codex", model: "gpt-5.4", label: "GPT-5.4", efforts: ["medium", "high"], defaultEffort: "medium" },
          { provider: "claude", model: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
          { provider: "antigravity", model: "gemini-4-neon", label: "Gemini 4 Neon", efforts: [], defaultEffort: null },
        ]}
      />,
    );

    // Open main Model picker: no All providers expander, and no Favourites until there is one.
    mouseClick(screen.getByTestId("model-picker"));
    const searchInput = await screen.findByTestId("model-picker-search");
    expect(screen.queryByTestId("model-picker-favourites")).toBeNull();
    expect(screen.queryByTestId("model-picker-all-providers-toggle")).toBeNull();

    // Search for a cross-provider model and star it -> appears in Favourites when search clears.
    fireEvent.change(searchInput, { target: { value: "opus" } });
    fireEvent.click(await screen.findByTestId("favorite-toggle-claude-claude-opus-5-5"));
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(within(screen.getByTestId("model-picker-favourites")).getByTestId("model-picker-favorite-claude-claude-opus-5-5")).toBeTruthy();

    // Unstarring the last one takes the section away again.
    fireEvent.click(screen.getByTestId("model-picker-favorite-unstar-claude-claude-opus-5-5"));
    expect(screen.queryByTestId("model-picker-favourites")).toBeNull();

    // Search for Gemini 4 Neon, star it, clear search, and click it from Favourites -> applies cross-provider switch.
    fireEvent.change(searchInput, { target: { value: "neon" } });
    fireEvent.click(await screen.findByTestId("favorite-toggle-antigravity-gemini-4-neon"));
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("model-picker-favorite-antigravity-gemini-4-neon"));
    expect(onApplyModelLoadout).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "antigravity", model: "gemini-4-neon" }),
      1,
    );

    // Re-open picker and search for a cross-provider model -> clicking applies it directly.
    onApplyModelLoadout.mockClear();
    mouseClick(screen.getByTestId("model-picker"));
    const searchInput2 = await screen.findByTestId("model-picker-search");
    fireEvent.change(searchInput2, { target: { value: "opus" } });
    const opusChoice = await screen.findByTestId("unified-model-claude-claude-opus-5-5");
    fireEvent.click(opusChoice);
    expect(onApplyModelLoadout).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "claude", model: "claude-opus-5-5", effort: "high" }),
      1,
    );
  });
});

describe("hidden composer tools within reach", () => {
  function ToolsComposer({ narrow = false, initial = "", aiEditor = { run: vi.fn(async () => "Improved"), cancel: vi.fn() } as { run: () => Promise<string>; cancel: () => void } | null }) {
    const [draft, setDraft] = useState(initial);
    return <Composer tab={baseTab} narrow={narrow} aiEditor={aiEditor} history={["deploy the api", "fix the parser"]} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
  }

  it("opens the AI Editor from the + menu, off with a reason while the draft is empty", async () => {
    const { unmount } = render(<ToolsComposer />);
    expect(screen.queryByTestId("ai-editor")).toBeNull();
    const openRow = async () => {
      mouseClick(screen.getByTestId("composer-options-menu"));
      fireEvent.click(await screen.findByTestId("composer-plus-more"));
      return screen.getByTestId("composer-overflow-ai-editor") as HTMLButtonElement;
    };
    const row = await openRow();
    expect(row.disabled).toBe(true);
    expect(row.title).toBe("Type something to edit");
    unmount();
    render(<ToolsComposer initial="fix teh draft" />);
    fireEvent.click(await openRow());
    expect(await screen.findByTestId("ai-editor-panel")).toBeTruthy();
  });

  it("toggles Spell check while typing (formerly Autocorrect) from the + menu", async () => {
    act(() => setPrefs({ autocorrect: false }));
    try {
      render(<ToolsComposer />);
      // Off turns the system's correction off on the field; on leaves the system's defaults.
      expect(screen.getByRole("textbox").getAttribute("autocorrect")).toBe("off");
      mouseClick(screen.getByTestId("composer-options-menu"));
      fireEvent.click(await screen.findByTestId("composer-plus-more"));
      fireEvent.click(await screen.findByTestId("composer-option-autocorrect"));
      expect(screen.getByRole("textbox").getAttribute("autocorrect")).toBeNull();
    } finally {
      act(() => setPrefs({ autocorrect: false }));
    }
  });

  it("opens history search from the + menu", async () => {
    render(<ToolsComposer />);
    mouseClick(screen.getByTestId("composer-options-menu"));
    fireEvent.click(await screen.findByTestId("composer-plus-more"));
    fireEvent.click(await screen.findByTestId("composer-option-search-history"));
    expect(await screen.findByRole("combobox", { name: "Search messages" })).toBeTruthy();
  });

  it("offers Create snippet… when there are none, opening the snippet editor", async () => {
    render(<ToolsComposer />);
    mouseClick(screen.getByTestId("composer-options-menu"));
    fireEvent.click(await screen.findByTestId("composer-plus-more"));
    fireEvent.click(await screen.findByTestId("composer-option-create-snippet"));
    expect(await screen.findByRole("dialog", { name: "New snippet" })).toBeTruthy();
  });
});
