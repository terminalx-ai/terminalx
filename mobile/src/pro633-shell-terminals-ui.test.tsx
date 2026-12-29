// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SessionScreen from "../app/session/[sessionId]";
import { TerminalWidthBar } from "./ui/terminal/TerminalWidthBar";
import { clearTranscriptCaches } from "./data/transcript-cache";
import { forgetConversationState } from "./state/conversation-state";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  params: { sessionId: "s1", tabId: "t1", hostId: "mac-1" },
  storage: new Map<string, string>(),
  app: {} as any,
  terminalListeners: new Map<string, (packet: any) => void>(),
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
  const Box = ({ children, testID, accessibilityLabel, onLayout }: { children?: ReactNode; testID?: string; accessibilityLabel?: string; onLayout?: (e: any) => void }) => (
    <div
      data-testid={testID}
      aria-label={accessibilityLabel}
      data-has-layout={onLayout ? "true" : undefined}
      onClick={onLayout ? () => onLayout({ nativeEvent: { layout: { width: 390, height: 500 } } }) : undefined}
    >
      {children}
    </div>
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
    Image: () => null,
    Platform: { OS: "ios", select: ({ ios, default: d }: any) => ios ?? d },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, onLongPress, disabled, accessibilityLabel, accessibilityState, testID }: any) => (
      <button
        type="button"
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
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
  Button: ({ label, onPress, disabled }: any) => <button type="button" disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title}{detail}</div>,
  StatusDot: () => <span data-testid="status-dot" />,
}));

let root: Root;
let container: HTMLDivElement;
let hostSeq = 0;

function makeApp(overrides: {
  features?: Record<string, number>;
  deviceScope?: "driver" | "viewer";
} = {}) {
  const features = overrides.features ?? { sessionLifecycle: 1, shellTerminals: 1, terminal: 1, closeTab: 1, sessionControls: 1 };
  const scope = overrides.deviceScope ?? "driver";
  const hostId = `mac-pro633-${++hostSeq}`;
  mocks.params = { sessionId: "s1", tabId: "t1", hostId };
  return {
    hosts: [],
    activeHost: { id: hostId, label: "Mac", endpoint: "localhost" },
    connectionStage: "connected",
    connectionEpoch: 1,
    sessions: [
      {
        id: "s1",
        title: "Shell & Lifecycle",
        project: "TerminalX",
        worktree: "feat/pro633",
        modified: "2026-12-11T10:00:00Z",
        tabs: [
          { id: "t1", title: "Main Claude", harness: "claude", status: "idle" },
          { id: "t2", title: "Codex Check", harness: "codex", status: "idle" },
        ],
        closedTabs: [
          { id: "closed-1", title: "Schema Audit", harness: "claude", closedAt: "2026-12-11T09:50:00Z" },
        ],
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
      hasSessionLifecycle: vi.fn(async () => features.sessionLifecycle === 1),
      hasShellTerminals: vi.fn(async () => features.shellTerminals === 1),
      transport: () => "lan",
      reassemblesFragments: async () => false,
      tail: vi.fn(async () => ({ events: [], hasMore: false })),
      listNotes: vi.fn(async () => []),
      markRead: vi.fn(async () => {}),
      subscribeSession: vi.fn(() => () => {}),
      models: vi.fn(async () => [
        { id: "opus", label: "Opus", harness: "claude", efforts: ["high"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null },
        { id: "gpt-5.4", label: "GPT-5.4", harness: "codex", efforts: ["medium"], defaultEffort: "medium", acceptsImages: true, isDefault: true, upgrade: null, description: null },
      ]),
      tabControls: vi.fn(async () => ({ harness: "claude", model: "opus", effort: "high", permissionMode: "auto", status: "idle" })),
      renameTab: vi.fn(async (_s: string, tabId: string, title: string | null) => ({ done: true, sessionId: "s1", tabId, title })),
      reopenTab: vi.fn(async (_s: string, tabId?: string | null) => ({
        done: true,
        sessionId: "s1",
        tab: { id: tabId ?? "closed-1", title: "Schema Audit", harness: "claude", model: "opus", effort: "high", permissionMode: "auto", status: "idle", modified: "2026-12-11T10:00:00Z" },
      })),
      addTab: vi.fn(async (_s: string, input: any) => ({
        done: true,
        sessionId: "s1",
        tab: { id: "t-added", title: null, harness: input.harness, model: input.model ?? "gpt-5.4", effort: input.effort ?? null, permissionMode: input.permissionMode ?? "auto", status: "idle", modified: "2026-12-11T10:00:00Z" },
      })),
      listShellTerminals: vi.fn(async () => [
        { tabId: "sh-1", title: "zsh · tests", shell: "zsh", cols: 80, rows: 24, running: true, exitCode: null },
        { tabId: "sh-2", title: "build", shell: "zsh", cols: 120, rows: 32, running: false, exitCode: 1 },
      ]),
      spawnShellTerminal: vi.fn(async () => ({
        done: true,
        sessionId: "s1",
        tab: { tabId: "sh-3", title: "zsh · 3", shell: "zsh", cols: 80, rows: 24, running: true, exitCode: null },
      })),
      renameShellTerminal: vi.fn(async (_s: string, tabId: string, title: string) => ({ done: true, sessionId: "s1", tabId, title })),
      killShellTerminal: vi.fn(async () => ({ done: true })),
      resizeShellTerminal: vi.fn(async (_s: string, tabId: string, cols: number, rows: number) => ({ done: true, sessionId: "s1", tabId, cols, rows })),
      openTerminal: vi.fn(async () => ({ opened: true })),
      subscribeTerminal: vi.fn((_s: string, tabId: string, listener: (p: any) => void) => {
        mocks.terminalListeners.set(tabId, listener);
        return () => { mocks.terminalListeners.delete(tabId); };
      }),
      queueInput: vi.fn(async () => ({ accepted: true })),
      releaseInput: vi.fn(async () => {}),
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
  mocks.terminalListeners.clear();
  mocks.push.mockClear();
  mocks.setParams.mockClear();
  mocks.alert.mockClear();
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

describe("PRO-629 Tab Lifecycle & PRO-633 Standalone Shell Terminals UI", () => {
  it("supports tab rename, reopen closed tab, and add new agent tab via PRO-629 sheets", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(container.querySelector('button[aria-label="Tab options for Main Claude"]')).not.toBeNull());

    // Open tab long-press menu -> Rename tab
    await click("Tab options for Main Claude");
    await click("Rename tab");
    const titleInput = container.querySelector('input[aria-label="Tab title"]') as HTMLInputElement;
    await typeInto(titleInput, "Phone RPC Refactor");
    await click("Save");
    await waitFor(() => expect(mocks.app.api.renameTab).toHaveBeenCalledWith("s1", "t1", "Phone RPC Refactor"));

    // Reopen closed tab
    await click("Session menu");
    await click("Reopen closed tab");
    await waitFor(() => expect(container.textContent).toContain("Schema Audit"));
    await click("Reopen Schema Audit");
    await waitFor(() => expect(mocks.app.api.reopenTab).toHaveBeenCalledWith("s1", "closed-1"));

    // Add new agent tab
    await click("New chat in this branch");
    await waitFor(() => expect(container.textContent).toContain("Add new agent tab"));
    await click("Codex");
    await click("Add agent tab");
    await waitFor(() => expect(mocks.app.api.addTab).toHaveBeenCalledWith("s1", expect.objectContaining({ harness: "codex" })));
  });

  it("renders shell tab chips with running dot & exit-code badge, spawns + Terminal, and renames/kills shells", async () => {
    mocks.app = makeApp();
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.listShellTerminals).toHaveBeenCalledWith("s1"));

    expect(container.textContent).toContain("zsh · tests");
    expect(container.textContent).toContain("build");
    expect(container.textContent).toContain("exit 1");

    // Spawn new shell terminal
    await click("Session menu");
    await click("New shell terminal");
    await waitFor(() => expect(mocks.app.api.spawnShellTerminal).toHaveBeenCalledWith("s1", {}));
    // Standalone shell subscribes directly without calling openTerminal
    await waitFor(() => expect(mocks.app.api.subscribeTerminal).toHaveBeenCalledWith("s1", "sh-3", expect.any(Function)));
    expect(mocks.app.api.openTerminal).not.toHaveBeenCalled();

    // TerminalWidthBar is visible with live dimensions & Fit to phone / Desktop toggle
    expect(container.querySelector('[data-testid="terminal-dimensions"]')?.textContent).toBe("80 × 24");
    await click("Desktop width");
    await waitFor(() => expect(mocks.app.api.resizeShellTerminal).toHaveBeenCalledWith("s1", "sh-3", 120, 24, { allowSharedResize: false }));

    // Open ShellTabMenu -> Rename & Kill
    await click("Terminal options for zsh · 3");
    const shellInput = container.querySelector('input[aria-label="Shell terminal title"]') as HTMLInputElement;
    await typeInto(shellInput, "vitest watch");
    await click("Save");
    await waitFor(() => expect(mocks.app.api.renameShellTerminal).toHaveBeenCalledWith("s1", "sh-3", "vitest watch"));

    await click("Terminal options for vitest watch");
    await click("Kill terminal");
    // Confirm kill inside sheet
    const killConfirmBtns = [...container.querySelectorAll('[role="dialog"] button')].filter((b) => b.textContent === "Kill terminal");
    await act(async () => { (killConfirmBtns[0] as HTMLButtonElement).click(); });
    await waitFor(() => expect(mocks.app.api.killShellTerminal).toHaveBeenCalledWith("s1", "sh-3"));
  });

  it("enforces strictly read-only shell terminal view and disables resize/spawn/rename/kill for Viewers", async () => {
    mocks.app = makeApp({ deviceScope: "viewer" });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(mocks.app.api.listShellTerminals).toHaveBeenCalled());

    // Viewer cannot see + Terminal or Reopen closed tab
    expect(container.querySelector('button[aria-label="New shell terminal"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Reopen closed tab (1)"]')).toBeNull();

    // Viewer can still inspect existing shell tab output read-only
    await click("zsh · tests, shell terminal, Running");
    await waitFor(() => expect(mocks.app.api.subscribeTerminal).toHaveBeenCalledWith("s1", "sh-1", expect.any(Function)));
    expect(container.querySelector('[data-testid="terminal-viewer-badge"]')).not.toBeNull();
    expect(getButton("Fit to phone width").disabled).toBe(true);
    expect(getButton("Desktop width").disabled).toBe(true);
    // Input bar and keycaps are hidden for Viewers
    expect(container.querySelector('input[placeholder="Type to the terminal"]')).toBeNull();
    expect(mocks.app.api.queueInput).not.toHaveBeenCalled();
    expect(mocks.app.api.resizeShellTerminal).not.toHaveBeenCalled();

    // Opening shell tab menu as Viewer shows read-only notice without Rename/Kill
    await click("Terminal options for zsh · tests");
    expect(container.textContent).toContain("view-only");
    expect(container.querySelector('input[aria-label="Shell terminal title"]')).toBeNull();
  });

  it("renders TerminalWidthBar shared-PTY opt-in toggle for Drivers when viewing an agent PTY", async () => {
    const onModeChange = vi.fn();
    const onToggleAllow = vi.fn();
    await act(async () => {
      root.render(
        <TerminalWidthBar
          mode="desktop-width"
          onModeChange={onModeChange}
          size={{ cols: 120, rows: 34 }}
          canDrive
          canResize={false}
          isStandaloneShell={false}
          allowSharedResize={false}
          onToggleAllowSharedResize={onToggleAllow}
        />,
      );
    });
    expect(container.querySelector('[data-testid="terminal-dimensions"]')?.textContent).toBe("120 × 34");
    expect(getButton("Fit to phone width").disabled).toBe(true);
    await click("Allow shared PTY resize");
    expect(onToggleAllow).toHaveBeenCalledTimes(1);
  });
});
