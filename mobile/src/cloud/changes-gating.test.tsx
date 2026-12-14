// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CloudWorkspaceScreen from "../../app/cloud/[workspaceId]";

const mocks = vi.hoisted(() => ({
  params: { workspaceId: "ws-1", orgId: "org-1" } as Record<string, string>,
  catalog: null as any,
  modalProps: null as any,
  push: vi.fn(),
  back: vi.fn(),
}));

vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push, back: mocks.back, replace: vi.fn() }),
  useFocusEffect: () => undefined,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: { ink: "#fff", muted: "#888", page: "#000", card: "#111", border: "#222", raised: "#222", selected: "#333", accent: "#0af", warning: "#fa0", danger: "#f44", faint: "#666" } }) }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.catalog,
  useCatalogSnapshot: (catalog: any) => catalog?.getSnapshot() ?? { organizations: [], loading: false, error: null, refreshedAt: null, saved: false, titles: {} },
}));
vi.mock("@mobile/components/SessionChangesModal", () => ({
  SessionChangesModal: (props: any) => {
    mocks.modalProps = props;
    return <div data-testid="changes-modal" data-visible={String(props.visible)} data-initial-tab={props.initialTab ?? ""} />;
  },
}));
vi.mock("@mobile/ui/CloudBotQuestions", () => ({ CloudBotQuestions: () => null }));
vi.mock("@mobile/ui/StartAgentSheet", () => ({ StartAgentSheet: () => null }));
vi.mock("@mobile/ui/LaunchProgress", () => ({ LaunchProgress: () => null }));
vi.mock("@mobile/ui/Notice", () => ({ Notice: () => null }));
vi.mock("@mobile/ui/WorkspaceActionsButton", () => ({ WorkspaceActionsButton: () => null }));
vi.mock("@mobile/ui/TranscriptList", () => ({ TranscriptList: () => <div data-testid="transcript" /> }));
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress }: any) => <button onClick={onPress}>{label}</button>,
  EmptyState: ({ title }: any) => <div>{title}</div>,
  StatusDot: () => null,
}));
vi.mock("@mobile/ui/glass", () => ({
  GlassIconButton: ({ label, onPress }: any) => <button aria-label={label} onClick={onPress}>{label}</button>,
}));
vi.mock("@mobile/ui/SessionChrome", () => ({
  HeaderLine: ({ text }: any) => <span>{text}</span>,
  ScreenHeader: ({ title, trailing }: any) => <div><h1>{title}</h1>{trailing}</div>,
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID }: { children?: ReactNode; testID?: string }) => <div data-testid={testID}>{children}</div>;
  return {
    useWindowDimensions: () => ({ width: 375, height: 667, scale: 2, fontScale: 1 }),
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Alert: { alert: vi.fn() },
    Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: () => undefined },
    Platform: { OS: "ios", select: ({ ios, default: fallback }: any) => ios ?? fallback },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, accessibilityLabel }: any) => <button aria-label={accessibilityLabel} onClick={onPress}>{typeof children === "function" ? children({ pressed: false }) : children}</button>,
    TextInput: ({ value, onChangeText }: any) => <input value={value} onChange={(e) => onChangeText(e.currentTarget.value)} />,
  };
});

let root: Root;
let container: HTMLDivElement;

function setup(options: {
  state?: string;
  connection?: string;
  role?: string;
  checkingAccess?: boolean;
  capabilities?: { hasFiles: boolean; hasGit: boolean };
} = {}) {
  const state = options.state ?? "ready";
  const client = { call: vi.fn() };
  const snapshot = {
    connection: { state: options.connection ?? (state === "ready" ? "connected" : "suspended") },
    problem: null,
    collab: { available: false, userId: "u-me", participants: [], leases: {}, notes: {} },
    role: options.role ?? "driver",
    checkingAccess: options.checkingAccess ?? false,
    canApprove: false,
    hasKey: true,
    interrupts: false,
    capabilities: options.capabilities ?? { hasFiles: true, hasGit: true },
    startOffer: null,
    tabs: [{ tabId: "t1", sessionId: "s1", title: "Main", status: "idle", source: "live", pendingPermissions: [], followUps: [], events: [], truncated: false, noKey: false, continuous: true, gone: false, settings: null }],
    outbox: [],
    error: null,
  };
  const session = {
    client,
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    view: vi.fn(() => () => undefined),
    outbox: { isDeciding: () => false },
  };
  const workspace = { id: "ws-1", orgId: "org-1", name: "demo-ws", provider: "box", state, you: { role: options.role ?? "driver", canApprove: false } };
  mocks.catalog = {
    getSnapshot: () => ({
      organizations: [{ organization: { orgId: "org-1", name: "Acme", role: "member" }, workspaces: [{ workspace, latestOperation: null }], error: null, loaded: true }],
      loading: false,
      error: null,
      refreshedAt: 1,
      saved: false,
      titles: {},
    }),
    access: () => (options.role === "none" ? "not-shared" : "ok"),
    retain: vi.fn(() => () => undefined),
    watch: vi.fn(() => () => undefined),
    opened: () => session,
    workspace: () => workspace,
    refresh: vi.fn(async () => undefined),
    people: { subscribe: () => () => undefined, getVersion: () => 1, name: () => "Me", roster: vi.fn(async () => []) },
  };
  return { client };
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.modalProps = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const renderScreen = async () => {
  await act(async () => {
    root.render(<CloudWorkspaceScreen />);
  });
};

const changesButton = () => container.querySelector('button[aria-label="Changes / Files"]') as HTMLButtonElement | null;

describe("CloudWorkspaceScreen Changes / Files capability gating (PRO-626)", () => {
  it("shows Changes / Files and opens SessionChangesModal when fs/1 and git/1 are granted", async () => {
    const { client } = setup({ capabilities: { hasFiles: true, hasGit: true } });
    await renderScreen();
    const btn = changesButton();
    expect(btn).not.toBeNull();
    expect(mocks.modalProps).toMatchObject({ visible: false, client, initialTab: "changes" });

    await act(async () => {
      btn!.click();
    });
    expect(mocks.modalProps).toMatchObject({ visible: true, client, initialTab: "changes" });
  });

  it("hides Changes / Files and does not mount SessionChangesModal on older runtimes without fs/1 or git/1", async () => {
    setup({ capabilities: { hasFiles: false, hasGit: false } });
    await renderScreen();
    expect(changesButton()).toBeNull();
    expect(container.querySelector('[data-testid="changes-modal"]')).toBeNull();
    expect(mocks.modalProps).toBeNull();
  });

  it("opens on the Files tab when only fs/1 is granted", async () => {
    const { client } = setup({ capabilities: { hasFiles: true, hasGit: false } });
    await renderScreen();
    expect(changesButton()).not.toBeNull();
    expect(mocks.modalProps).toMatchObject({ visible: false, client, initialTab: "files" });
  });

  it("hides Changes / Files when workspace is suspended, unshared, or checking access", async () => {
    setup({ state: "suspended", connection: "suspended", capabilities: { hasFiles: true, hasGit: true } });
    await renderScreen();
    expect(changesButton()).toBeNull();
    expect(mocks.modalProps).toBeNull();

    setup({ checkingAccess: true, capabilities: { hasFiles: true, hasGit: true } });
    await renderScreen();
    expect(changesButton()).toBeNull();
    expect(mocks.modalProps).toBeNull();

    setup({ role: "none", capabilities: { hasFiles: true, hasGit: true } });
    await renderScreen();
    expect(changesButton()).toBeNull();
    expect(mocks.modalProps).toBeNull();
  });
});
