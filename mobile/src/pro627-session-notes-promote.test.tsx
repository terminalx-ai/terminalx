// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SessionScreen from "../app/session/[sessionId]";
import type { ChatNote, DeviceScope } from "./data/host-api";

const mocks = vi.hoisted(() => ({
  params: { sessionId: "worktree-1", tabId: "claude", hostId: "mac-1" },
  scope: "driver" as DeviceScope | null,
  notes: [] as ChatNote[],
  modalProps: null as any,
  app: {} as any,
  promoteNotes: vi.fn(),
  listNotes: vi.fn(),
  postNote: vi.fn(),
}));

vi.mock("../modules/paste-image", () => ({ addPasteImageListener: () => () => undefined }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), setParams: vi.fn() }),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid-1" }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(), hasImageAsync: async () => false, getImageAsync: async () => null }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("expo-file-system", () => ({ File: class {} }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock("@mobile/ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette: {
      page: "#111113",
      card: "#1a1a1d",
      raised: "#212124",
      selected: "#2c2c30",
      ink: "#f2f2f3",
      muted: "#a0a0a6",
      faint: "#6b6b72",
      accent: "#e3b45e",
      accentInk: "#1a1204",
      success: "#55b979",
      warning: "#d6a744",
      info: "#5b8def",
      danger: "#db695f",
      border: "#ffffff1a",
      terminal: "#050506",
    },
  }),
}));
vi.mock("@mobile/components/SessionChangesModal", () => ({
  hostWorkspaceRpcClient: vi.fn((conn, opts) => ({ __conn: conn, __opts: opts, call: vi.fn(), mutate: vi.fn() })),
  SessionChangesModal: (props: any) => {
    mocks.modalProps = props;
    return <div data-testid="changes-modal" data-can-drive={String(props.canDrive)} data-scope={props.deviceScope ?? ""} />;
  },
}));
vi.mock("@mobile/state/AppProvider", () => ({
  useApp: () => mocks.app,
}));
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} role={accessibilityRole === "alert" ? "alert" : undefined}>{children}</div>
  );
  return {
    useWindowDimensions: () => ({ width: 375, height: 812, scale: 2, fontScale: 1 }),
    AppState: { currentState: "active" },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Animated: { View: Box, Value: class { setValue() {} interpolate() { return "0deg"; } }, loop: () => ({ start: () => undefined, stop: () => undefined }), timing: () => ({}) },
    Easing: { linear: (v: number) => v },
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Image: () => null,
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: vi.fn() },
    Modal: ({ visible, children }: any) => (visible ? <div role="dialog">{children}</div> : null),
    Platform: { OS: "ios", select: ({ ios, default: fallback }: any) => ios ?? fallback },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel }: any) => (
      <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel }: any) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    FlatList: ({ data, renderItem, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: any) => (
      <div>
        {ListHeaderComponent}
        {(data ?? []).length ? data.map((item: unknown, idx: number) => <div key={idx}>{renderItem({ item, index: idx })}</div>) : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
  };
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.modalProps = null;
  mocks.scope = "driver";
  mocks.notes = [
    {
      id: "note-1",
      body: "Verify image diff oversized fallback",
      createdAt: Date.now() - 60_000,
      author: { userId: "u1", displayName: "Paresh" },
    },
  ];
  mocks.listNotes.mockReset().mockImplementation(async () => mocks.notes);
  mocks.promoteNotes.mockReset().mockResolvedValue({ sent: true, queued: false });
  mocks.postNote.mockReset();
  mocks.app = {
    logs: [],
    hosts: [],
    activeHost: { id: "mac-1", label: "Mac", endpoint: "localhost" },
    connectionStage: "connected",
    connectionEpoch: 1,
    sessions: [
      {
        id: "worktree-1",
        title: "PRO-627",
        project: "TerminalX",
        worktree: "mobile",
        modified: "today",
        tabs: [{ id: "claude", harness: "claude", status: "idle" }],
      },
    ],
    connection: {
      request: vi.fn(),
      onEvent: () => () => undefined,
      reportError: vi.fn(),
      note: vi.fn(),
      retryNow: vi.fn(),
    },
    api: {
      features: async () => ({}),
      onFeaturesChanged: () => () => undefined,
      deviceScope: async () => mocks.scope,
      transport: () => "direct" as const,
      reassemblesFragments: async () => false,
      sessionControls: async () => false,
      tail: vi.fn(async () => ({ events: [], hasMore: false })),
      markRead: vi.fn(async () => undefined),
      subscribeSession: vi.fn(() => () => undefined),
      listNotes: mocks.listNotes,
      postNote: mocks.postNote,
      promoteNotes: mocks.promoteNotes,
      sendSession: vi.fn(async () => ({ sent: true, queued: false })),
    },
  };

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const buttonByLabel = (label: string) =>
  container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

describe("SessionScreen PRO-627 Driver/Viewer gating & Promote to agent", () => {
  it("passes canDrive=true to SessionChangesModal and promotes notes on Driver scope", async () => {
    mocks.scope = "driver";

    await act(async () => {
      root.render(<SessionScreen />);
    });

    await vi.waitFor(() => {
      expect(mocks.modalProps?.canDrive).toBe(true);
      expect(mocks.modalProps?.deviceScope).toBe("driver");
      expect(buttonByLabel("Promote to agent")).not.toBeNull();
      expect(buttonByLabel("Open session notes")).not.toBeNull();
    });

    // Open SessionNotesDrawer and promote note-1
    await act(async () => buttonByLabel("Open session notes")!.click());
    await vi.waitFor(() => {
      expect(buttonByLabel("Promote note to agent")).not.toBeNull();
    });

    await act(async () => buttonByLabel("Promote note to agent")!.click());
    expect(mocks.promoteNotes).toHaveBeenCalledWith("worktree-1", "claude", ["note-1"]);
  });

  it("passes canDrive=false to SessionChangesModal and hides Promote to agent on Viewer scope", async () => {
    mocks.scope = "viewer";

    await act(async () => {
      root.render(<SessionScreen />);
    });

    await vi.waitFor(() => {
      expect(mocks.modalProps?.canDrive).toBe(false);
      expect(mocks.modalProps?.deviceScope).toBe("viewer");
      expect(buttonByLabel("Open session notes")).not.toBeNull();
    });

    // Inline promote hidden
    expect(buttonByLabel("Promote to agent")).toBeNull();

    // Drawer promote hidden
    await act(async () => buttonByLabel("Open session notes")!.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("view-only mode");
    });
    expect(buttonByLabel("Promote note to agent")).toBeNull();
    expect(mocks.promoteNotes).not.toHaveBeenCalled();
  });
});
