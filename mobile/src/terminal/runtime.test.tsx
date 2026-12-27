// @vitest-environment jsdom
import { act, forwardRef, useEffect, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTerminalRuntimeSession,
  encodeTerminalBufferedInput,
  encodeTerminalKeyInput,
  encodeTerminalTypedInput,
  type TxTerminalViewHandle,
} from "./runtime";
import {
  resolveNativeTerminalSurface,
  setNativeTerminalSurfaceForTests,
  type NativeTerminalSurfaceProps,
} from "./NativeTerminalSurface";
import SessionScreen from "../../app/session/[sessionId]";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  params: { sessionId: "worktree", tabId: "claude", hostId: "mac-native" },
  terminalListeners: new Map<string, (packet: unknown) => void>(),
  app: {} as any,
  nativeProps: null as NativeTerminalSurfaceProps | null,
  nativeWrites: [] as { data: string; reset: boolean }[],
  nativeWriteError: null as Error | null,
  nativeMountCount: 0,
  flatListMountCount: 0,
}));

vi.mock("../../modules/paste-image", () => ({ addPasteImageListener: () => () => undefined }));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: vi.fn(), setParams: vi.fn(), back: vi.fn() }),
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: { terminal: "#171719", page: "#000", ink: "#fff", muted: "#999", faint: "#666", border: "#333", raised: "#222", selected: "#444", success: "#0f0", warning: "#ff0", danger: "#f00" } }) }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(), hasImageAsync: async () => false, getImageAsync: async () => null }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
    multiGet: vi.fn(async () => []),
    multiSet: vi.fn(async () => undefined),
    multiRemove: vi.fn(async () => undefined),
  },
}));
vi.mock("@mobile/ui/choices", () => ({ showChoices: vi.fn() }));
vi.mock("react-native", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    useWindowDimensions: () => ({ width: 375, height: 667, scale: 2, fontScale: 1 }),
    AppState: { currentState: "active" },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Animated: { View: Box, Value: class { setValue() {} interpolate() { return "0deg"; } }, loop: () => ({ start: () => undefined, stop: () => undefined }), timing: () => ({}) },
    Easing: { linear: (value: number) => value },
    View: Box,
    Text: Box,
    KeyboardAvoidingView: Box,
    ScrollView: ({ children }: any) => <div>{children}</div>,
    Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: vi.fn() },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Modal: ({ visible, children }: any) => (visible ? <div>{children}</div> : null),
    Image: () => null,
    RefreshControl: () => null,
    Platform: { OS: "ios", select: ({ ios, default: fallback }: any) => ios ?? fallback },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState }: any) => (
      <button disabled={disabled} aria-label={accessibilityLabel} aria-pressed={accessibilityState?.selected} onClick={onPress}>
        {children}
      </button>
    ),
    TextInput: ({ value, onChangeText, placeholder }: any) => (
      <input value={value} placeholder={placeholder} onInput={(e) => onChangeText(e.currentTarget.value)} />
    ),
    FlatList: ({ data, renderItem }: any) => {
      mocks.flatListMountCount++;
      return (
        <div data-testid="terminal-flatlist">
          {data.map((item: unknown, index: number) => (
            <div key={index}>{renderItem({ item })}</div>
          ))}
        </div>
      );
    },
  };
});
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled }: any) => <button disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title}{detail}</div>,
  StatusDot: () => null,
}));

const MockNativeTerminalView = forwardRef<TxTerminalViewHandle, NativeTerminalSurfaceProps>(
  function MockNativeTerminalView(props, ref) {
    mocks.nativeProps = props;
    mocks.nativeMountCount++;
    useImperativeHandle(ref, () => ({
      writeOutput: async (data: string, reset: boolean) => {
        if (mocks.nativeWriteError) throw mocks.nativeWriteError;
        mocks.nativeWrites.push({ data, reset });
      },
      resetInput: async () => undefined,
      captureVisible: async () => mocks.nativeWrites.map((w) => w.data).join(""),
    }));
    return <div data-testid="tx-native-terminal" data-key={props.terminalKey} />;
  },
);

describe("terminal runtime helpers (native + xterm-headless fallback)", () => {
  it("uses libghostty-vt when native module and view handle are linked, and degrades cleanly on write failure", async () => {
    let shouldFail = false;
    const writes: { data: string; reset: boolean }[] = [];
    const onNativeError = vi.fn();
    const nativeView: TxTerminalViewHandle = {
      writeOutput: vi.fn(async (data, reset) => {
        if (shouldFail) throw new Error("native surface detached");
        writes.push({ data, reset });
      }),
      resetInput: vi.fn(async () => undefined),
      captureVisible: vi.fn(async () => "native-captured"),
    };

    const session = createTerminalRuntimeSession({
      cols: 40,
      rows: 10,
      nativeModule: { engine: "libghostty-vt", hardwareKeyRevision: 1, outputRevision: 1 },
      nativeView,
      onNativeError,
    });
    expect(session.backend).toBe("libghostty-vt");
    await session.writeOutput("hello native\r\n", true);
    expect(writes).toEqual([{ data: "hello native\r\n", reset: true }]);
    expect(await session.captureVisibleOutput()).toBe("native-captured");

    // Simulate runtime native failure: degrades to xterm-headless without losing output.
    shouldFail = true;
    await session.writeOutput("after fallback");
    expect(onNativeError).toHaveBeenCalledTimes(1);
    expect(session.nativeDegraded).toBe(true);
    expect(session.backend).toBe("xterm-headless");
    const fallbackVisible = await session.captureVisibleOutput();
    expect(fallbackVisible).toContain("hello native");
    expect(fallbackVisible).toContain("after fallback");
    session.dispose();
  });

  it("falls back to xterm-headless when native module is absent and tracks scrollback history", async () => {
    const session = createTerminalRuntimeSession({ cols: 20, rows: 3, nativeModule: null });
    expect(session.backend).toBe("xterm-headless");
    await session.writeOutput("line1\r\nline2\r\nline3\r\nline4\r\nline5");
    expect(session.hasHistory()).toBe(true);
    expect(session.lines().length).toBeGreaterThan(session.viewport().length);
    session.dispose();
  });

  it("encodes sticky Ctrl/Alt modifiers, application cursor keys, and sanitized bracketed pastes", () => {
    expect(encodeTerminalTypedInput("c", { ctrl: true })).toEqual({ data: "\x03", consumedModifiers: true });
    expect(encodeTerminalTypedInput(" ", { ctrl: true })).toEqual({ data: "\x00", consumedModifiers: true });
    expect(encodeTerminalTypedInput("b", { alt: true })).toEqual({ data: "\x1bb", consumedModifiers: true });
    expect(encodeTerminalTypedInput("c", { ctrl: true, alt: true })).toEqual({ data: "\x1b\x03", consumedModifiers: true });
    expect(encodeTerminalTypedInput("hello", { ctrl: true })).toEqual({ data: "hello", consumedModifiers: false });

    expect(encodeTerminalKeyInput("up", { applicationCursorKeys: true })).toBe("\x1bOA");
    expect(encodeTerminalKeyInput("left", { applicationCursorKeys: false }, { ctrl: true })).toBe("\x1b[1;5D");
    expect(encodeTerminalKeyInput("up", { applicationCursorKeys: true }, { alt: true })).toBe("\x1b[1;3A");

    expect(encodeTerminalBufferedInput("git status\n\x07ok", { bracketedPaste: true })).toBe(
      "\x1b[200~git status\rok\x1b[201~",
    );
  });
});

describe("TerminalPane runtime wiring (native TxTerminalSurface + FlatList fallback)", () => {
  let container: HTMLDivElement;
  let root: Root;

  const button = (label: string) => {
    const found = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === label || item.getAttribute("aria-label") === label,
    );
    if (!found) throw new Error(`Button not found: ${label}`);
    return found;
  };
  const click = async (label: string) => { await act(async () => { button(label).click(); }); };
  const input = () => container.querySelector("input")!;
  const type = async (value: string) => {
    await act(async () => {
      const field = input();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const show = async (packet: unknown) => {
    await act(async () => { mocks.terminalListeners.get("claude")!(packet); });
  };
  const sent = () => mocks.app.api.queueInput.mock.calls.map(([, , text]: string[]) => text);

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.terminalListeners.clear();
    mocks.nativeProps = null;
    mocks.nativeWrites = [];
    mocks.nativeWriteError = null;
    mocks.nativeMountCount = 0;
    mocks.flatListMountCount = 0;
    setNativeTerminalSurfaceForTests(null);

    mocks.app = {
      logs: [],
      hosts: [],
      activeHost: { id: "mac-native", label: "Mac", endpoint: "localhost" },
      connectionStage: "connected",
      connectionAttempt: 0,
      sessions: [{
        id: "worktree",
        title: "Terminal test",
        project: "TerminalX",
        worktree: "main",
        modified: "today",
        tabs: [{ id: "claude", harness: "claude", status: "waiting" }],
      }],
      connection: { onEvent: () => () => {}, reportError: vi.fn(), note: vi.fn(), retryNow: vi.fn() },
      retryConnection: vi.fn(),
      api: {
        features: async () => ({ terminal: 1 }),
        onFeaturesChanged: () => () => {},
        sessionControls: async () => false,
        transport: () => "relay",
        reassemblesFragments: async () => false,
        tail: vi.fn(async () => ({ events: [], hasMore: false })),
        listNotes: vi.fn(async () => []),
        markRead: vi.fn(async () => {}),
        subscribeSession: vi.fn(() => () => {}),
        openTerminal: vi.fn(async () => ({ opened: true })),
        subscribeTerminal: vi.fn((_session, tab, listener) => {
          mocks.terminalListeners.set(tab, listener);
          return () => { mocks.terminalListeners.delete(tab); };
        }),
        queueInput: vi.fn(async () => ({ accepted: true })),
        releaseInput: vi.fn(async () => {}),
      },
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    setNativeTerminalSurfaceForTests(null);
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it("mounts native TxTerminalSurface when linked with rendersGlyphs: true, streams output imperatively, preserves steerLease & modifiers, and degrades cleanly on error", async () => {
    setNativeTerminalSurfaceForTests({
      module: { engine: "libghostty-vt", hardwareKeyRevision: 1, outputRevision: 1, rendersGlyphs: true },
      component: MockNativeTerminalView,
    });
    expect(resolveNativeTerminalSurface()).toBe(MockNativeTerminalView);

    await act(async () => { root.render(<SessionScreen />); });
    await click("Session menu");
    await click("Terminal");
    await waitFor(() => expect(mocks.terminalListeners.has("claude")).toBe(true));

    expect(container.querySelector('[data-testid="tx-native-terminal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="terminal-flatlist"]')).toBeNull();

    await show({ type: "scrollback", serialized: "$ ready\r\n", cols: 80, rows: 24 });
    await show({ type: "data", chunk: "hello libghostty\r\n" });
    await waitFor(() => expect(mocks.nativeWrites).toEqual([
      { data: "$ ready\r\n", reset: true },
      { data: "hello libghostty\r\n", reset: false },
    ]));

    // Sticky Ctrl + arrow key and sticky Alt + character route through steerLease.queueInput.
    await click("Control");
    await click("Left");
    await click("Alt");
    await type("b");
    // Direct native surface input and paste events also route through steerLease.queueInput.
    await act(async () => {
      mocks.nativeProps?.onInput?.({ nativeEvent: { data: "ls" } });
      mocks.nativeProps?.onPaste?.({ nativeEvent: { text: "echo 1\necho 2" } });
    });
    expect(sent()).toEqual(["\x1b[1;5D", "\x1bb", "ls", "echo 1\recho 2"]);

    // Buffered mode preserves input without sending until Enter/Send is tapped.
    await click("Buffered");
    await act(async () => {
      mocks.nativeProps?.onInput?.({ nativeEvent: { data: "pwd" } });
    });
    expect(sent()).toHaveLength(4);
    await click("Send terminal input");
    expect(sent().at(-1)).toBe("pwd\r");

    // Runtime native write error degrades cleanly to FlatList fallback with existing buffer intact.
    mocks.nativeWriteError = new Error("GPU context lost");
    await show({ type: "data", chunk: "recovered on fallback\r\n" });
    await waitFor(() => expect(container.querySelector('[data-testid="terminal-flatlist"]')).not.toBeNull());
    await waitFor(() => expect(container.textContent).toContain("recovered on fallback"));
    expect(container.textContent).toContain("hello libghostty");

    // Leaving Terminal releases the driver lease.
    await click("Chat");
    expect(mocks.app.api.releaseInput).toHaveBeenCalledWith("worktree", "claude");
  });

  it("falls back to xterm-headless FlatList when native TxTerminalSurface is a buffer-only stub without rendersGlyphs: true", async () => {
    setNativeTerminalSurfaceForTests({
      module: { engine: "libghostty-vt", hardwareKeyRevision: 1, outputRevision: 1 },
      component: MockNativeTerminalView,
    });
    expect(resolveNativeTerminalSurface()).toBeNull();

    await act(async () => { root.render(<SessionScreen />); });
    await click("Session menu");
    await click("Terminal");
    await waitFor(() => expect(mocks.terminalListeners.has("claude")).toBe(true));

    expect(container.querySelector('[data-testid="tx-native-terminal"]')).toBeNull();
    expect(container.querySelector('[data-testid="terminal-flatlist"]')).not.toBeNull();

    await show({ type: "scrollback", serialized: "\x1b[32mstub fallback ok\x1b[0m\r\n", cols: 40, rows: 8 });
    await waitFor(() => expect(container.textContent).toContain("stub fallback ok"));
    expect(mocks.nativeWrites).toEqual([]);

    await click("Chat");
    expect(mocks.app.api.releaseInput).toHaveBeenCalledWith("worktree", "claude");
  });

  it("falls back to xterm-headless FlatList when native TxTerminalSurface is unavailable", async () => {
    setNativeTerminalSurfaceForTests({ module: null, component: null });

    await act(async () => { root.render(<SessionScreen />); });
    await click("Session menu");
    await click("Terminal");
    await waitFor(() => expect(mocks.terminalListeners.has("claude")).toBe(true));

    expect(container.querySelector('[data-testid="tx-native-terminal"]')).toBeNull();
    expect(container.querySelector('[data-testid="terminal-flatlist"]')).not.toBeNull();

    await show({ type: "scrollback", serialized: "\x1b[32mfallback ok\x1b[0m\r\n", cols: 40, rows: 8 });
    await waitFor(() => expect(container.textContent).toContain("fallback ok"));

    await click("Alt");
    await click("Up");
    expect(sent()).toEqual(["\x1b[1;3A"]);

    await click("Chat");
    expect(mocks.app.api.releaseInput).toHaveBeenCalledWith("worktree", "claude");
  });
});
