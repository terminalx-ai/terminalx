// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BAR_TITLE_MAX_SCALE } from "./text-size";
import SessionsScreen from "../../app/(tabs)/sessions";

const mocks = vi.hoisted(() => ({
  app: {} as any,
  fontScale: 2,
  width: 360,
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/pairing/account", () => ({ accountHostIdentityMatches: () => true }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("@mobile/ui/Spinner", () => ({ useReduceMotion: () => false, Spinner: () => null }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => null,
  useCatalogSnapshot: () => ({ organizations: [], loading: false, error: null, refreshedAt: null }),
}));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
  useRouter: () => ({ navigate: vi.fn(), push: vi.fn() }),
}));
vi.mock("@mobile/ui/glass", () => ({
  GlassIconButton: ({ label, testID, onPress }: any) => (
    <button data-testid={testID} aria-label={label} onClick={onPress} />
  ),
}));
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, testID }: any) => (
    <button data-testid={testID} disabled={disabled} onClick={onPress}>{label}</button>
  ),
  Card: ({ children }: any) => <div>{children}</div>,
  CenteredReadingColumn: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title} {detail}</div>,
  StatusDot: () => <span data-dot="" />,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native", () => {
  const flatten = (style: any): Record<string, unknown> => {
    if (!style) return {};
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    return typeof style === "object" ? style : {};
  };
  const View = ({ children, testID, style }: any) => (
    <div data-testid={testID} data-style={JSON.stringify(flatten(style))}>{children}</div>
  );
  const Text = ({ children, testID, maxFontSizeMultiplier, style }: any) => (
    <span
      data-testid={testID}
      data-max-font-scale={maxFontSizeMultiplier == null ? "" : String(maxFontSizeMultiplier)}
      data-style={JSON.stringify(flatten(style))}
    >
      {children}
    </span>
  );
  const Animated = {
    View,
    Value: class { constructor(public value: number) {} },
    timing: () => ({ start: () => undefined, stop: () => undefined }),
  };
  return {
    useWindowDimensions: () => ({ width: mocks.width, height: 780, scale: 2, fontScale: mocks.fontScale }),
    Animated,
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    Alert: { alert: vi.fn() },
    View,
    Text,
    ScrollView: View,
    KeyboardAvoidingView: View,
    Platform: { OS: "android", select: ({ default: fallback }: any) => fallback },
    RefreshControl: () => null,
    Modal: ({ visible, children }: any) => (visible ? <div>{children}</div> : null),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel, testID }: any) => (
      <button data-testid={testID} disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    TextInput: () => null,
    SectionList: ({ ListHeaderComponent, ListEmptyComponent }: any) => <div>{ListHeaderComponent}{ListEmptyComponent}</div>,
  };
});

const host = {
  id: "host-1",
  label: "Studio MacBook",
  hostName: "Studio MacBook",
  publicKeyB64: "k",
  endpoint: "ws://192.0.2.4:6768",
  lastConnectedAt: 1,
  provenance: { kind: "explicit" },
};

let root: Root;
let container: HTMLDivElement;

const render = (node: ReactNode) => act(async () => { root.render(node); });

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.fontScale = 2;
  mocks.width = 360;
  mocks.app = {
    ready: true,
    session: { user: { userId: "u", email: "a@b.c" } },
    hosts: [host],
    availableHosts: [],
    installationState: "ready",
    activeHost: host,
    connectionStage: "connected",
    connectionAttempt: 0,
    connectionWaiting: false,
    online: true,
    loadingSessions: false,
    sessions: [
      {
        id: "s1",
        title: "Need answer",
        project: "storefront",
        worktree: "main",
        modified: "2027-01-01T12:00:00Z",
        tabs: [{ id: "t1", harness: "claude", status: "waiting", title: "Need answer" }],
      },
    ],
    logs: [],
    loadingMachines: false,
    error: null,
    connection: { restart: vi.fn() },
    retryConnection: vi.fn(),
    clearError: vi.fn(),
    refreshMachines: vi.fn(async () => undefined),
    refreshSessions: vi.fn(async () => undefined),
    connectHost: vi.fn(async () => true),
    renameHost: vi.fn(),
    reconnectHost: vi.fn(),
    forgetHost: vi.fn(),
    api: { features: async () => ({}), onFeaturesChanged: () => () => {} },
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("Sessions header at large text sizes", () => {
  it("groups trailing header action buttons into one right-aligned cluster so they wrap together", async () => {
    await render(<SessionsScreen />);
    const actions = container.querySelector<HTMLElement>('[data-testid="sessions-top-bar-actions"]');
    expect(actions).not.toBeNull();
    const style = JSON.parse(actions!.dataset.style ?? "{}");
    expect(style.flexDirection).toBe("row");
    expect(style.marginLeft).toBe("auto");
    expect(actions!.querySelector('[data-testid="new-session"]')).not.toBeNull();
    expect(actions!.querySelector('[aria-label="Search sessions"]')).not.toBeNull();
    expect(actions!.querySelector('[data-testid="sessions-menu"]')).not.toBeNull();
  });

  it("caps the sticky header machine name and connection line with BAR_TITLE_MAX_SCALE so they stay smaller than the page heading", async () => {
    await render(<SessionsScreen />);
    const texts = [...container.querySelectorAll<HTMLElement>("span")];
    const hostTitle = texts.find((el) => el.textContent === "Studio MacBook");
    const statusLine = texts.find((el) => el.textContent === "Connected");
    expect(hostTitle).toBeDefined();
    expect(statusLine).toBeDefined();
    expect(Number(hostTitle!.dataset.maxFontScale)).toBe(BAR_TITLE_MAX_SCALE);
    expect(Number(statusLine!.dataset.maxFontScale)).toBe(BAR_TITLE_MAX_SCALE);
  });
});
