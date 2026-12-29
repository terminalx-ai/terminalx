// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";
import SessionScreen from "../app/session/[sessionId]";
import { clearTranscriptCaches } from "./data/transcript-cache";
import { forgetConversationState } from "./state/conversation-state";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  params: { sessionId: "s1", tabId: "t1", hostId: "mac-1" },
  storage: new Map<string, string>(),
  app: {} as any,
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
  push: vi.fn(),
  setParams: vi.fn(),
}));

vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push, back: vi.fn(), setParams: mocks.setParams }),
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("@mobile/ui/choices", () => ({ showChoices: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true), hasImageAsync: async () => false, getImageAsync: async () => null }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => mocks.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { mocks.storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { mocks.storage.delete(key); }),
    getAllKeys: vi.fn(async () => [...mocks.storage.keys()]),
    multiGet: vi.fn(async (keys: string[]) => keys.map((key) => [key, mocks.storage.get(key) ?? null])),
    multiSet: vi.fn(async (pairs: [string, string][]) => { for (const [k, v] of pairs) mocks.storage.set(k, v); }),
    multiRemove: vi.fn(async (keys: string[]) => { for (const k of keys) mocks.storage.delete(k); }),
  },
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    AppState: { currentState: "active" },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Animated: { View: Box, Value: class { setValue() {} interpolate() { return "0deg"; } }, loop: () => ({ start: () => undefined, stop: () => undefined }), timing: () => ({}) },
    Easing: { linear: (v: number) => v },
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: () => undefined },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Modal: ({ visible, children }: any) => (visible ? <div role="dialog">{children}</div> : null),
    Image: ({ source, accessibilityLabel }: any) => <img alt={accessibilityLabel} src={source?.uri} />,
    Platform: { OS: "ios", select: ({ ios, default: d }: any) => ios ?? d },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState, testID }: any) => (
      <button
        type="button"
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
        aria-checked={accessibilityState?.checked}
        onClick={onPress}
      >
        {children}
      </button>
    ),
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, editable = true }: any) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        disabled={!editable}
        placeholder={placeholder}
        onInput={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    FlatList: (props: any) => {
      useImperativeHandle(props.ref, () => ({ scrollToOffset: mocks.scrollToOffset, scrollToIndex: mocks.scrollToIndex }));
      const { data = [], renderItem, ListHeaderComponent, ListEmptyComponent, ListFooterComponent } = props;
      return (
        <div>
          {ListHeaderComponent}
          {data.length ? data.map((item: unknown, i: number) => <div key={i}>{renderItem({ item })}</div>) : ListEmptyComponent}
          {ListFooterComponent}
        </div>
      );
    },
  };
});
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled }: any) => <button type="button" disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title}{detail}</div>,
  StatusDot: () => null,
}));

let root: Root;
let container: HTMLDivElement;
let hostSeq = 0;

const sampleEvents: AgentEvent[] = [
  { id: "e1", sessionId: "s1", tabId: "t1", harness: "claude", seq: 1, ts: "2026-12-11T10:00:00Z", payload: { type: "user_message", text: "Add deletePreflight RPC", queued: false } },
  { id: "e2", sessionId: "s1", tabId: "t1", harness: "claude", seq: 2, ts: "2026-12-11T10:01:00Z", payload: { type: "assistant_text", text: "Added deletePreflight in host-api.ts" } },
  { id: "e3", sessionId: "s1", tabId: "t1", harness: "claude", seq: 3, ts: "2026-12-11T10:02:00Z", payload: { type: "turn_completed", status: "ok", authFailed: false } },
  { id: "e4", sessionId: "s1", tabId: "t1", harness: "claude", seq: 4, ts: "2026-12-11T10:05:00Z", payload: { type: "user_message", text: "Render diff screenshot and check deletePreflight", queued: false } },
  { id: "e5", sessionId: "s1", tabId: "t1", harness: "claude", seq: 5, ts: "2026-12-11T10:05:30Z", payload: { type: "tool_call_started", callId: "c-img", name: "generate_image", title: "Generate preview" } as any },
  { id: "e6", sessionId: "s1", tabId: "t1", harness: "claude", seq: 6, ts: "2026-12-11T10:06:00Z", payload: { type: "tool_call_completed", callId: "c-img", result: { isError: false, text: "Saved images", images: [{ url: "docs/diff.png" }, { url: "docs/huge.png" }] } } as any },
];

function makeApp(overrides: {
  features?: Record<string, number>;
  deviceScope?: "driver" | "viewer";
} = {}) {
  const features = overrides.features ?? { transcriptTools: 1 };
  const scope = overrides.deviceScope ?? "driver";
  const hostId = `mac-pro631-${++hostSeq}`;
  mocks.params = { sessionId: "s1", tabId: "t1", hostId };
  return {
    hosts: [],
    activeHost: { id: hostId, label: "Mac", endpoint: "localhost" },
    connectionStage: "connected",
    connectionEpoch: 1,
    sessions: [
      {
        id: "s1",
        title: "Transcript Tools",
        project: "TerminalX",
        worktree: "feat/pro631",
        modified: "2026-12-11T10:06:00Z",
        tabs: [{ id: "t1", harness: "claude", status: "idle" }],
      },
    ],
    refreshSessions: vi.fn(async () => {}),
    retryConnection: vi.fn(),
    connection: { onEvent: () => () => {}, reportError: vi.fn(), note: vi.fn(), retryNow: vi.fn() },
    api: {
      features: vi.fn(async () => features),
      onFeaturesChanged: () => () => {},
      deviceScope: vi.fn(async () => scope),
      canDrive: vi.fn(async () => scope === "driver"),
      hasTranscriptTools: vi.fn(async () => features.transcriptTools === 1),
      transport: () => "lan",
      reassemblesFragments: async () => false,
      tail: vi.fn(async () => ({ events: sampleEvents, hasMore: false })),
      listNotes: vi.fn(async () => []),
      markRead: vi.fn(async () => {}),
      subscribeSession: vi.fn(() => () => {}),
      sendSession: vi.fn(async () => ({ sent: true, queued: false })),
      turnCheckpoints: vi.fn(async () => [
        {
          seq: 1,
          number: 1,
          reviewed: false,
          undone: false,
          restored: false,
          canRestoreUndo: false,
          fileCount: 2,
          files: [
            { path: "mobile/src/data/host-api.ts", status: "modified", additions: 42, deletions: 4 },
            { path: "src-tauri/src/phone/rpc.rs", status: "modified", additions: 88, deletions: 10 },
          ],
          expiresIn: null,
          unavailableReason: null,
        },
      ]),
      undoTurn: vi.fn(async (_s: string, _t: string, _seq: number, confirmed?: string | null) => {
        if (!confirmed) {
          return { ok: true, overlap: ["mobile/src/data/host-api.ts"], token: "tok-overlap-1", undone: false, canRestoreUndo: false };
        }
        return { ok: true, overlap: [], token: "", undone: true, canRestoreUndo: true };
      }),
      keepTurn: vi.fn(async () => ({ done: true })),
      restoreUndo: vi.fn(async () => ({ ok: true, overlap: [], token: "", restored: true })),
      previewResetChat: vi.fn(async () => ({
        ok: true,
        preview: {
          canRevertFiles: true,
          unavailableReason: null,
          files: [{ path: "mobile/src/data/host-api.ts", status: "modified", additions: 42, deletions: 4 }],
          overlap: ["mobile/src/data/host-api.ts"],
          overlapToken: "reset-tok-9",
          isRunning: false,
          rewindStrategy: "nativeJsonl" as const,
        },
      })),
      resetChat: vi.fn(async () => ({ done: true, reset: true, warning: null })),
      forkSession: vi.fn(async (_s: string, _t: string, into: "tab" | "session") => ({
        done: true,
        sessionId: into === "session" ? "s2" : "s1",
        tabId: "t-forked",
        title: "Forked branch",
        into,
        note: null,
      })),
      askSideQuestion: vi.fn(async (input: any) => ({
        ok: true,
        response: {
          requestId: input.requestId,
          answer: "Yes, deviceScope caches status.get per connection.",
          harness: "claude",
          model: "sonnet",
          durationMs: 1200,
        },
      })),
      cancelSideQuestion: vi.fn(async () => ({ done: true })),
      mediaPreview: vi.fn(async (_s: string, path: string) => {
        if (path.includes("huge")) {
          return { ok: false, code: "too_large", message: "Exceeds 5 MB wire limit. View on your computer." };
        }
        return {
          ok: true,
          path,
          mediaType: "image/png",
          sizeBytes: 142 * 1024,
          data: "cG5n",
          uri: "data:image/png;base64,cG5n",
        };
      }),
    },
  };
}

function getButton(label: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label || b.getAttribute("aria-label")?.startsWith(`${label}, `),
  );
  if (!btn) throw new Error(`Button not found: ${label}`);
  return btn;
}

async function click(label: string) {
  await act(async () => { getButton(label).click(); });
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.storage.clear();
  mocks.scrollToIndex.mockClear();
  mocks.scrollToOffset.mockClear();
  mocks.push.mockClear();
  mocks.setParams.mockClear();
  forgetConversationState("");
  await clearTranscriptCaches();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** An item of the session's own menu, the "…" in its header. */
const pick = async (label: string) => { await click("Session menu"); await click(label); };

describe("PRO-631 Transcript Tools & Checkpoints UI", () => {
  it("supports ChatFind search bar with match counter, prev/next navigation, and scroll-to-match", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.turnCheckpoints).toHaveBeenCalled());

    await pick("Find in chat");
    const searchInput = container.querySelector('input[aria-label="Find in chat"]') as HTMLInputElement;
    await typeInto(searchInput, "deletePreflight");

    await waitFor(() => expect(container.querySelector('[data-testid="chat-find-counter"]')?.textContent).toBe("1 / 3"));
    expect(mocks.scrollToIndex).toHaveBeenCalled();

    await click("Next match");
    expect(container.querySelector('[data-testid="chat-find-counter"]')?.textContent).toBe("2 / 3");
    await click("Previous match");
    expect(container.querySelector('[data-testid="chat-find-counter"]')?.textContent).toBe("1 / 3");

    await typeInto(searchInput, "no-such-phrase");
    expect(container.querySelector('[data-testid="chat-find-counter"]')?.textContent).toBe("No matches");
  });

  it("opens PromptMapSheet showing turns & checkpoints and jumps to selected turn", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.turnCheckpoints).toHaveBeenCalled());

    await pick("Jump to a turn");
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Prompt map");
    expect(dialog.textContent).toContain("2 turns");
    expect(dialog.textContent).toContain("cp #1 · 2 files");

    await click("Jump to turn 2: Render diff screenshot and check deletePreflight");
    expect(mocks.scrollToIndex).toHaveBeenCalled();
  });

  it("runs ephemeral SideQuestion without mutating main thread and blocks Viewers", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.turnCheckpoints).toHaveBeenCalled());

    await pick("Ask a side question");
    await waitFor(() => expect(container.querySelector('[data-testid="side-question-sheet"]')).not.toBeNull());
    const sqInput = container.querySelector('input[aria-label="Ask a side question"]') as HTMLInputElement;
    await typeInto(sqInput, "Does deviceScope cache status.get?");
    await click("Send side question");

    await waitFor(() => expect(container.textContent).toContain("Yes, deviceScope caches status.get per connection."));
    expect(mocks.app.api.askSideQuestion).toHaveBeenCalledTimes(1);
    expect(mocks.app.api.sendSession).not.toHaveBeenCalled();

    // Viewer cannot ask side questions
    mocks.app = makeApp({ deviceScope: "viewer" });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.deviceScope).toHaveBeenCalled());
    await pick("Ask a side question");
    expect(container.querySelector('input[aria-label="Ask a side question"]')).toBeNull();
    expect(container.textContent).toContain("view-only");
  });

  it("renders per-turn checkpoint badge, handles overlap-confirmed Undo, Reset Chat preview, and Fork", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(container.querySelector('[data-testid="checkpoint-badge-1"]')).not.toBeNull());

    // Open checkpoint sheet and run Undo with overlap confirmation
    await act(async () => {
      (container.querySelector('[data-testid="checkpoint-badge-1"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="checkpoint-action-sheet"]')).not.toBeNull();
    await click("Undo");
    await waitFor(() => expect(container.textContent).toContain("Overlapping edits detected"));
    await click("Confirm undo");
    await waitFor(() => expect(mocks.app.api.undoTurn).toHaveBeenCalledWith("s1", "t1", 1, "tok-overlap-1"));

    // Reset Chat preview dialog with worktree file revert toggle + overlap token
    await pick("Reset chat");
    await waitFor(() => expect(mocks.app.api.previewResetChat).toHaveBeenCalled());
    await waitFor(() => expect(container.querySelector('[data-testid="reset-chat-dialog"]')).not.toBeNull());
    await click("Also revert worktree files");
    expect(container.textContent).toContain("Overlap warning");
    // Click the destructive confirm button inside dialog
    const resetConfirmButtons = [...container.querySelectorAll('[data-testid="reset-chat-dialog"] button')].filter(
      (b) => b.textContent === "Reset chat",
    );
    await act(async () => { (resetConfirmButtons[0] as HTMLButtonElement).click(); });
    await waitFor(() => expect(mocks.app.api.resetChat).toHaveBeenCalledWith("s1", "t1", {
      endSeq: 4,
      boundary: "afterTurn",
      resetFiles: true,
      confirm: "reset-tok-9",
    }));

    // Fork into new session
    await pick("Fork conversation");
    await waitFor(() => expect(container.querySelector('[data-testid="fork-sheet"]')).not.toBeNull());
    await click("New session");
    await click("Fork into session");
    await waitFor(() => expect(mocks.app.api.forkSession).toHaveBeenCalledWith("s1", "t1", "session", null));
    expect(mocks.push).toHaveBeenCalledWith(expect.objectContaining({
      pathname: "/session/[sessionId]",
      params: expect.objectContaining({ sessionId: "s2", tabId: "t-forked" }),
    }));
  });

  it("loads inline host media thumbnails and displays oversized fallback when > 5 MB", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });

    await waitFor(() => expect(container.querySelector('[data-testid="media-preview-row"]')).not.toBeNull());
    await waitFor(() => expect(container.querySelector('img[alt="diff.png"]')).not.toBeNull());
    expect(container.textContent).toContain("142 KB");
    expect(container.querySelector('[data-testid="media-oversized-huge.png"]')).not.toBeNull();
    expect(container.textContent).toContain("Exceeds 5 MB wire limit");
  });

  it("hides transcript tools and falls back to plain media filenames on older hosts without transcriptTools", async () => {
    mocks.app = makeApp({ features: {} });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(container.textContent).toContain("Add deletePreflight RPC"));

    expect(container.querySelector('[data-testid="transcript-tools-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="media-preview-row"]')).toBeNull();
    expect(container.textContent).toContain("Made diff.png, huge.png");
  });
});
