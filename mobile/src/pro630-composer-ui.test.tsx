// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ImagePicker from "expo-image-picker";
import appConfigJson from "../app.json";
import SessionScreen from "../app/session/[sessionId]";
import { SessionControls } from "./ui/SessionControls";
import { HeldQueueTray } from "./ui/composer/HeldQueueTray";
import { clearTranscriptCaches } from "./data/transcript-cache";
import { forgetConversationState } from "./state/conversation-state";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  params: { sessionId: "s1", tabId: "t1", hostId: "mac-1" },
  storage: new Map<string, string>(),
  app: {} as any,
  offered: [] as string[],
  sheetChoice: "Take photo",
  push: vi.fn(),
  setParams: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push, back: vi.fn(), setParams: mocks.setParams }),
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("@mobile/ui/choices", () => ({
  showChoices: (_title: string, choices: readonly string[], choose: (choice: string) => void) => {
    mocks.offered = [...choices];
    if (choices.includes(mocks.sheetChoice)) choose(mocks.sheetChoice);
  },
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true), hasImageAsync: async () => false, getImageAsync: async () => null }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: vi.fn(),
  launchCameraAsync: vi.fn(),
  requestCameraPermissionsAsync: vi.fn(),
}));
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
    Alert: { alert: (...args: unknown[]) => mocks.alert(...args) },
    Modal: ({ visible, children }: any) => (visible ? <div role="dialog">{children}</div> : null),
    Image: ({ accessibilityLabel }: any) => <img alt={accessibilityLabel} />,
    Platform: { OS: "ios", select: ({ ios, default: d }: any) => ios ?? d },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, onLongPress, disabled, accessibilityLabel, accessibilityState, testID }: any) => (
      <button
        type="button"
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
        aria-checked={accessibilityState?.checked}
        onClick={onPress}
        onContextMenu={onLongPress ? (e) => { e.preventDefault(); onLongPress(); } : undefined}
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
      useImperativeHandle(props.ref, () => ({ scrollToOffset: vi.fn(), scrollToIndex: vi.fn() }));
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
  Button: ({ label, onPress, disabled, accessibilityLabel }: any) => <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title}{detail}</div>,
  StatusDot: () => null,
}));

let root: Root;
let container: HTMLDivElement;
let hostSeq = 0;

function makeBaseApp(overrides: {
  features?: Record<string, number>;
  deviceScope?: "driver" | "viewer";
} = {}) {
  const features = overrides.features ?? { sessionControls: 1, composerExtras: 1, messageQueue: 1 };
  const scope = overrides.deviceScope ?? "driver";
  const hostId = `mac-pro630-${++hostSeq}`;
  mocks.params = { sessionId: "s1", tabId: "t1", hostId };
  return {
    hosts: [],
    activeHost: { id: hostId, label: "Mac Studio", endpoint: "localhost" },
    connectionStage: "connected",
    connectionEpoch: 1,
    sessions: [
      {
        id: "s1",
        title: "Rich Composer",
        project: "TerminalX",
        worktree: "feat/pro630",
        modified: "2026-12-11T10:00:00Z",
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
      hasComposerExtras: vi.fn(async () => features.composerExtras === 1),
      transport: () => "lan",
      reassemblesFragments: async () => false,
      tail: vi.fn(async () => ({ events: [], hasMore: false })),
      listNotes: vi.fn(async () => []),
      markRead: vi.fn(async () => {}),
      subscribeSession: vi.fn(() => () => {}),
      sendSession: vi.fn(async () => ({ sent: true, queued: false })),
      postNote: vi.fn(async () => ({ sent: true, note: { id: "n1", body: "x", createdAt: 1, author: { userId: "u" } } })),
      tabControls: vi.fn(async () => ({ harness: "claude", model: "opus", effort: "high", permissionMode: "auto", fastMode: false, status: "idle" })),
      models: vi.fn(async () => [
        { id: "opus", label: "Opus", harness: "claude", efforts: ["low", "high"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null, alias: true },
        { id: "sonnet", label: "Sonnet", harness: "claude", efforts: ["low", "high"], defaultEffort: "high", acceptsImages: true, isDefault: false, upgrade: null, description: null, alias: true },
      ]),
      setModel: vi.fn(async () => ({ done: true })),
      setEffort: vi.fn(async () => ({ done: true })),
      setMode: vi.fn(async () => ({ done: true })),
      setFastMode: vi.fn(async (_s: string, _t: string, enabled: boolean) => ({ done: true, sessionId: "s1", tabId: "t1", enabled, fastMode: enabled, requestedFastMode: null })),
      modelLoadouts: vi.fn(async () => [
        { slot: 1, agent: "claude", model: "sonnet", effort: "low", fast: true },
        { slot: 2, agent: "codex", model: "gpt-5.4", effort: "medium", fast: false },
        null,
        null,
        null,
      ]),
      sessionFiles: vi.fn(async () => [
        { path: "src-tauri/src/phone/rpc.rs", name: "rpc.rs", score: 100 },
      ]),
      sessionCommands: vi.fn(async () => ({
        harness: "claude",
        commands: [{ name: "plan", description: "Switch to plan mode", source: "builtin" }],
        subagents: [{ name: "reviewer", description: "Code review agent", source: "claude" }],
      })),
      listSnippets: vi.fn(async () => [
        { id: "sn-1", name: "PR Security Audit", keyword: "pr-audit", body: "Audit {{branch}} focusing on {{scope}}", scope: "personal" as const, readOnly: false, createdAt: "2026-12-01", updatedAt: "2026-12-01" },
        { id: "sn-2", name: "Org Checklist", keyword: "org-check", body: "Run security checklist", scope: "organization" as const, readOnly: true, createdAt: "2026-12-01", updatedAt: "2026-12-01" },
      ]),
      saveSnippet: vi.fn(async (input: any) => ({
        saved: true,
        snippet: { id: "sn-new", name: input.name, keyword: input.keyword ?? "custom", body: input.body, scope: "personal", readOnly: false, createdAt: "2026-12-11", updatedAt: "2026-12-11" },
      })),
      deleteSnippet: vi.fn(async () => ({ done: true })),
      messageQueue: vi.fn(async () => ({
        seq: 5,
        held: {
          items: [
            { id: "q1", text: "Run unit tests", images: [] },
            { id: "q2", text: "Summarize failures", images: [] },
          ],
          sending: null,
          next: null,
          paused: false,
          error: null,
        },
        phone: [],
      })),
      cancelQueuedMessage: vi.fn(async () => ({
        done: true,
        queue: { seq: 6, held: { items: [{ id: "q2", text: "Summarize failures", images: [] }], sending: null, next: null, paused: false, error: null }, phone: [] },
      })),
      editQueuedMessage: vi.fn(async (_s: string, _t: string, itemId: string, text: string) => ({
        done: true,
        queue: {
          seq: 6,
          held: {
            items: [
              { id: "q1", text: itemId === "q1" ? text : "Run unit tests", images: [] },
              { id: "q2", text: itemId === "q2" ? text : "Summarize failures", images: [] },
            ],
            sending: null,
            next: null,
            paused: false,
            error: null,
          },
          phone: [],
        },
      })),
      sendQueuedMessageNow: vi.fn(async () => ({
        done: true,
        queued: false,
        queue: { seq: 7, held: { items: [{ id: "q2", text: "Summarize failures", images: [] }], sending: null, next: null, paused: false, error: null }, phone: [] },
      })),
      interrupt: vi.fn(async () => ({ done: true })),
      stop: vi.fn(async () => ({ done: true })),
    },
  };
}

function getButton(label: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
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
  mocks.offered = [];
  mocks.sheetChoice = "Take photo";
  mocks.push.mockClear();
  mocks.setParams.mockClear();
  mocks.alert.mockClear();
  vi.mocked(ImagePicker.launchCameraAsync).mockReset();
  vi.mocked(ImagePicker.requestCameraPermissionsAsync).mockReset();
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

describe("PRO-630 Rich Composer UI", () => {
  it("shows @ mention popover for files & subagents and inserts formatted mentions", async () => {
    mocks.app = makeBaseApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.listSnippets).toHaveBeenCalled());

    const composer = container.querySelector('input[placeholder="Message Claude Code"]') as HTMLInputElement;
    await typeInto(composer, "Audit @rpc");

    await waitFor(() => expect(container.querySelector('[data-testid="mention-popover"]')).not.toBeNull());
    await waitFor(() => expect(container.textContent).toContain("src-tauri/src/phone/rpc.rs"));

    await click("Mention file src-tauri/src/phone/rpc.rs");
    expect(composer.value).toBe("Audit @src-tauri/src/phone/rpc.rs ");
  });

  it("shows / slash command & snippet popover and interpolates {{var}} placeholders", async () => {
    mocks.app = makeBaseApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.listSnippets).toHaveBeenCalled());

    const composer = container.querySelector('input[placeholder="Message Claude Code"]') as HTMLInputElement;
    await typeInto(composer, "/pr");

    await waitFor(() => expect(container.textContent).toContain("PR Security Audit"));
    await click("Insert snippet PR Security Audit");

    await waitFor(() => expect(container.textContent).toContain("Fill template variables"));
    const branchInput = container.querySelector('input[aria-label="Value for branch"]') as HTMLInputElement;
    const scopeInput = container.querySelector('input[aria-label="Value for scope"]') as HTMLInputElement;
    await typeInto(branchInput, "feat/pro630");
    await typeInto(scopeInput, "auth");
    expect(container.textContent).toContain("Audit feat/pro630 focusing on auth");

    await click("Insert into composer");
    expect(composer.value).toBe("Audit feat/pro630 focusing on auth");
  });

  it("opens Prompt snippets sheet, saves a new snippet, and protects read-only org snippets", async () => {
    mocks.app = makeBaseApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.listSnippets).toHaveBeenCalled());

    mocks.sheetChoice = "Prompt snippets";
    await click("Add attachment");
    await waitFor(() => expect(container.textContent).toContain("Prompt snippets"));
    expect(container.textContent).toContain("Org Checklist");
    expect(container.querySelector('button[aria-label="Delete snippet Org Checklist"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Delete snippet PR Security Audit"]')).not.toBeNull();

    await click("New snippet");
    await typeInto(container.querySelector('input[aria-label="Snippet name"]') as HTMLInputElement, "Deploy Check");
    await typeInto(container.querySelector('input[aria-label="Snippet body"]') as HTMLInputElement, "Check CI green");
    await click("Save snippet");

    await waitFor(() => expect(mocks.app.api.saveSnippet).toHaveBeenCalledWith({
      name: "Deploy Check",
      body: "Check CI green",
    }));
  });

  it("says that queued messages wait for the plan's limit", async () => {
    const act1 = vi.fn(async () => ({ done: true }));
    const held = { items: [{ id: "q1", text: "Then the tests", images: [] }], sending: null, next: null, paused: true, error: null, waitsForLimit: {} };
    await act(async () => { root.render(<HeldQueueTray held={held} canEdit pendingItemId={null} onEdit={act1} onCancel={act1} onSendNow={act1} />); });
    expect(container.textContent).toContain("Paused by the usage limit");
    await act(async () => { root.render(<HeldQueueTray held={{ ...held, paused: false, waitsForLimit: { until: Date.now() + 3_600_000 } }} canEdit pendingItemId={null} onEdit={act1} onCancel={act1} onSendNow={act1} />); });
    expect(container.textContent).toMatch(/Goes out at .+, when the limit resets/);
    expect(container.textContent).not.toContain("Sends after this turn");
  });

  it("renders interactive HeldQueueTray for Drivers (edit, send now, cancel, reorder) and read-only for Viewers", async () => {
    const onEdit = vi.fn(async () => ({ done: true }));
    const onCancel = vi.fn(async () => ({ done: true }));
    const onSendNow = vi.fn(async () => ({ done: true }));
    const held = {
      items: [
        { id: "q1", text: "First follow-up", images: [] },
        { id: "q2", text: "Second follow-up", images: [] },
      ],
      sending: null,
      next: null,
      paused: false,
      error: null,
    };

    await act(async () => {
      root.render(
        <HeldQueueTray
          held={held}
          canEdit
          pendingItemId={null}
          onEdit={onEdit}
          onCancel={onCancel}
          onSendNow={onSendNow}
        />,
      );
    });

    expect(container.textContent).toContain("Sends after this turn");
    await click("Send queued message #1 right away");
    expect(onSendNow).toHaveBeenCalledWith("q1");

    await click("Options for queued message #2");
    await click("Edit");
    const editInput = container.querySelector('input[aria-label="Edit queued message #2"]') as HTMLInputElement;
    await typeInto(editInput, "Updated second follow-up");
    await click("Save edit");
    expect(onEdit).toHaveBeenCalledWith("q2", "Updated second follow-up");

    await click("Options for queued message #2");
    await click("Move up");
    expect(onEdit).toHaveBeenCalledWith("q2", "First follow-up");

    await click("Options for queued message #1");
    await click("Remove");
    expect(onCancel).toHaveBeenCalledWith("q1");

    // The queue moves while a menu is open: the menu stays with its message, and closes once that message is gone.
    const tray = (items: typeof held.items) => act(async () => {
      root.render(<HeldQueueTray held={{ ...held, items }} canEdit pendingItemId={null} onEdit={onEdit} onCancel={onCancel} onSendNow={onSendNow} />);
    });
    onCancel.mockClear();
    await click("Options for queued message #2");
    await tray([held.items[1]]);
    await click("Remove");
    expect(onCancel.mock.calls).toEqual([["q2"]]);
    await tray(held.items);
    await click("Options for queued message #1");
    await tray([held.items[1]]);
    expect(container.querySelector('[aria-label="Remove"]')).toBeNull();
    expect(onCancel).toHaveBeenCalledTimes(1);
    await tray(held.items);
    expect(container.querySelector('[aria-label="Remove"]')).toBeNull();

    // Viewer mode: read-only, no mutating controls
    await act(async () => {
      root.render(
        <HeldQueueTray
          held={held}
          canEdit={false}
          pendingItemId={null}
          onEdit={onEdit}
          onCancel={onCancel}
          onSendNow={onSendNow}
        />,
      );
    });
    expect(container.textContent).toContain("View-only");
    expect(container.querySelector('button[aria-label="Send queued message #1 right away"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Options for queued message #1"]')).toBeNull();

    // Paused queue with runtime error (e.g. 20s terminal prompt fallback) surfaces paused label and reason
    await act(async () => {
      root.render(
        <HeldQueueTray
          held={{ ...held, paused: true, error: "The agent waited on a terminal prompt for 20s, so this message was moved to the held queue." }}
          canEdit
          pendingItemId={null}
          onEdit={onEdit}
          onCancel={onCancel}
          onSendNow={onSendNow}
        />,
      );
    });
    expect(container.textContent).toContain("Queue paused");
    expect(container.textContent).toContain("waited on a terminal prompt for 20s");
  });

  it("wires Fast mode toggle and 5 Favourite Model Loadouts in SessionControls, gated on composerExtras and Driver scope", async () => {
    mocks.app = makeBaseApp();
    await act(async () => {
      root.render(
        <SessionControls
          sessionId="s1"
          tabId="t1"
          events={[]}
          asks={0}
          connected
          deviceScope="driver"
          onOpenTab={vi.fn()}
        />,
      );
    });
    await waitFor(() => expect(container.textContent).toContain("Opus"));
    await waitFor(() => expect(mocks.app.api.modelLoadouts).toHaveBeenCalled());

    await click("Opus");
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Fast mode");
    expect(dialog.textContent).toContain("Favourite loadouts");

    await click("Fast mode");
    await waitFor(() => expect(mocks.app.api.setFastMode).toHaveBeenCalledWith("s1", "t1", true));

    // Reopen and apply Slot #1 (claude sonnet low fast)
    await click("Opus");
    await click("Loadout 1: sonnet low fast");
    await waitFor(() => expect(mocks.app.api.setModel).toHaveBeenCalledWith("s1", "t1", "sonnet"));
    expect(mocks.app.api.setEffort).toHaveBeenCalledWith("s1", "t1", "low");
    expect(mocks.app.api.setFastMode).toHaveBeenCalledWith("s1", "t1", true);

    // Mismatched harness slot #2 (codex) must be disabled on a claude tab
    await click("Opus");
    const codexSlot = getButton("Loadout 2: gpt-5.4 medium");
    expect(codexSlot.disabled).toBe(true);
  });

  it("supports Take photo via launchCameraAsync in composer + sheet and declares NSCameraUsageDescription in app.json", async () => {
    // Verify app.json covers both QR pairing and attaching photos to chats
    expect(appConfigJson.expo.ios.infoPlist.NSCameraUsageDescription).toMatch(/QR|pairing/i);
    expect(appConfigJson.expo.ios.infoPlist.NSCameraUsageDescription).toMatch(/photo/i);

    mocks.app = makeBaseApp();
    vi.mocked(ImagePicker.requestCameraPermissionsAsync).mockResolvedValueOnce({ granted: true } as any);
    vi.mocked(ImagePicker.launchCameraAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: "file:///cam.jpg", fileName: "IMG_99.HEIC", mimeType: "image/heic", base64: "Y2Ft", assetId: "c1", width: 100, height: 100 }],
    } as any);

    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.deviceScope).toHaveBeenCalled());

    await click("Add attachment");
    expect(mocks.offered).toContain("Take photo");
    await waitFor(() => expect(ImagePicker.launchCameraAsync).toHaveBeenCalled());

    await click("Send");
    await waitFor(() => expect(mocks.app.api.sendSession).toHaveBeenCalledWith(
      "t1",
      "",
      [{ mediaType: "image/jpeg", data: "Y2Ft", name: "IMG_99.jpg" }],
      expect.any(String),
    ));
  });

  it("keeps composer strictly read-only for Viewers and hides composerExtras on older hosts", async () => {
    mocks.app = makeBaseApp({ deviceScope: "viewer" });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.deviceScope).toHaveBeenCalled());

    const input = container.querySelector('input[placeholder*="View-only"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(true);
    expect(getButton("Send").disabled).toBe(true);

    // Older host without composerExtras
    mocks.app = makeBaseApp({ features: { sessionControls: 1 }, deviceScope: "driver" });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.features).toHaveBeenCalled());
    expect(container.querySelector('button[aria-label="Prompt snippets"]')).toBeNull();
    expect(container.querySelector('[data-testid="held-queue-tray"]')).toBeNull();
  });
});
