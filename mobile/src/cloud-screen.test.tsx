// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CloudScreen from "../app/(tabs)/cloud";
import CloudWorkspaceScreen from "../app/cloud/[workspaceId]";
import CloudSharesScreen from "../app/cloud/shares";
import { CloudApiError } from "./cloud/api";
import { ResumeUnconfirmed } from "./cloud/resume";

const mocks = vi.hoisted(() => ({
  params: { workspaceId: "ws-1", orgId: "org-1" } as Record<string, string>,
  app: {} as any,
  catalog: null as any,
  listProps: {} as any,
  push: vi.fn(),
  alert: vi.fn(),
  focus: [] as (() => void | (() => void))[],
  sheet: null as any,
  screen: null as any,
}));
vi.mock("expo-router", () => ({
  // The header as the stack draws it: its title, or the screen's own title view, and what is on its right.
  Stack: { Screen: ({ options }: { options: { title: string; headerTitle?: () => ReactNode; headerRight?: () => ReactNode } }) => <div data-testid="screen-header"><div data-testid="screen-title">{options.title}</div>{options.headerTitle ? <div data-testid="header-title">{options.headerTitle()}</div> : null}{options.headerRight ? <div data-testid="header-right">{options.headerRight()}</div> : null}</div> },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push }),
  // The router's own list of pages, which the setup steps ask before opening one: only the organization step's here.
  useSitemap: () => ({ contextKey: "", filename: "", href: "/", isInternal: false, isGenerated: false, children: [{ contextKey: "./cloud/setup/organization.tsx", filename: "organization.tsx", href: "/cloud/setup/organization", isInternal: false, isGenerated: false, children: [] }] }),
  useFocusEffect: (run: () => void | (() => void)) => { mocks.focus.push(run); },
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }) }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("@mobile/cloud/CloudProvider", () => ({ useCloudCatalog: () => mocks.catalog, useCatalogSnapshot: (catalog: any) => catalog?.getSnapshot() ?? { organizations: [], loading: false, error: null, refreshedAt: null, saved: false, titles: {} } }));
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityRole, accessibilityLabel, testID, style }: { children?: ReactNode; accessibilityRole?: string; accessibilityLabel?: string; testID?: string; style?: unknown }) => <div role={accessibilityRole === "alert" ? "alert" : accessibilityRole === "progressbar" ? "progressbar" : accessibilityRole === "header" ? "heading" : undefined} aria-label={accessibilityLabel} data-testid={testID} data-style={JSON.stringify(Object.assign({}, ...([style].flat(3).filter(Boolean) as object[])))}>{children}</div>;
  return {
    useWindowDimensions: () => ({ width: 375, height: 667, scale: 2, fontScale: 1 }),
    View: Box, Text: Box, ScrollView: Box, KeyboardAvoidingView: Box, RefreshControl: () => null, Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: () => undefined },
    Animated: { View: Box, Value: class { constructor(public value: number) {} }, timing: () => ({ start: () => undefined, stop: () => undefined }) },
    Alert: { alert: mocks.alert },
    Switch: ({ value, onValueChange, disabled, accessibilityLabel }: any) => <input type="checkbox" aria-label={accessibilityLabel} checked={value} disabled={disabled} onChange={(event) => onValueChange(event.currentTarget.checked)} />,
    Platform: { OS: "web", select: ({ default: fallback }: any) => fallback }, AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityState, style, hitSlop }: any) => <button disabled={disabled} aria-label={accessibilityLabel} data-hitslop={hitSlop} aria-pressed={accessibilityState?.selected} aria-expanded={accessibilityState?.expanded} data-style={JSON.stringify([typeof style === "function" ? style({ pressed: false }) : style].flat(3).filter(Boolean).reduce((all: object, entry: object) => ({ ...all, ...entry }), {}))} onClick={onPress}>{typeof children === "function" ? children({ pressed: false }) : children}</button>,
    TextInput: ({ value, onChangeText, placeholder, editable, accessibilityLabel }: any) => <input type="text" aria-label={accessibilityLabel} value={value} disabled={editable === false} onInput={(event) => onChangeText(event.currentTarget.value)} placeholder={placeholder} />,
    FlatList: ({ data, renderItem, ListHeaderComponent, ListEmptyComponent, ListFooterComponent, ...rest }: any) => (mocks.listProps = { data, ...rest }) && <div>{ListHeaderComponent}{data.length ? data.map((item: unknown, index: number) => <div key={index}>{renderItem({ item })}</div>) : ListEmptyComponent}{ListFooterComponent}</div>,
    SectionList: ({ sections, renderItem, renderSectionHeader, renderSectionFooter, ListHeaderComponent, ListEmptyComponent, ListFooterComponent, contentContainerStyle }: any) => (mocks.listProps = { sections, contentContainerStyle }) && <div>{ListHeaderComponent}{sections.length ? sections.map((section: any) => <div key={section.key} data-testid="cloud-section">{renderSectionHeader({ section })}{section.data.map((item: any, index: number) => <div key={item.workspace.id}>{renderItem({ item, index, section })}</div>)}{renderSectionFooter?.({ section })}</div>) : ListEmptyComponent}{ListFooterComponent}</div>,
  };
});
// The start sheet has its own tests (StartAgentSheet.test.tsx); here, what the screen opens it with, and what it does with its answer.
vi.mock("@mobile/ui/StartAgentSheet", () => ({
  StartAgentSheet: (props: any) => (mocks.sheet = props) && <div data-testid="start-sheet">{`${props.kind}|${props.text}|${props.waking ? "waking" : ""}`}</div>,
}));
vi.mock("@mobile/ui/Notice", () => ({ Notice: ({ text, testID }: any) => <div data-testid={testID}>{text}</div> }));
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, accessibilityLabel }: any) => <button disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title} {detail}</div>, StatusDot: () => null,
  // The page that scrolls, under its title and over the tab bar (its own tests are in the primitives' layout).
  Screen: (props: any) => (mocks.screen = props) && <div data-testid="screen">{props.children}</div>, SectionTitle: ({ children }: any) => <h2>{children}</h2>,
}));

let root: Root;
let container: HTMLDivElement;
let counter = 0;

const event = (seq: number, payload: Record<string, unknown>) => ({ id: `e${seq}`, sessionId: "s1", tabId: "t1", harness: "claude", seq, ts: "2026-10-03T00:00:00Z", payload });
const item = (id: string, fields: Record<string, unknown> = {}) => ({ workspace: { id, orgId: "org-1", name: id, provider: "box", state: "ready", you: { role: "driver", canApprove: false }, ...fields }, latestOperation: null });

const NAMES: Record<string, string> = { "u-alice": "Alice", "u-bob": "Bob" };

function world(options: { state?: string | null; role?: string | null; canApprove?: boolean; hasKey?: boolean; events?: unknown[]; outbox?: unknown[]; followUps?: { clientCommandId: string; text: string }[]; connection?: string; noKey?: boolean; continuous?: boolean; tabs?: number; access?: string; problem?: unknown; collab?: Record<string, unknown>; interrupts?: boolean; startOffer?: string | null; gone?: boolean } = {}) {
  const state = options.state === undefined ? "ready" : options.state;
  const snapshot = {
    connection: { state: options.connection ?? (state === "ready" ? "connected" : "suspended") },
    problem: options.problem ?? null,
    collab: { available: false, userId: "u-me", participants: [], leases: {}, notes: {}, ...options.collab },
    role: options.role === undefined ? "driver" : options.role,
    canApprove: options.canApprove ?? false,
    hasKey: options.hasKey ?? true,
    interrupts: options.interrupts ?? false,
    startOffer: options.startOffer === undefined ? null : options.startOffer,
    tabs: Array.from({ length: options.tabs ?? 1 }, (_, index) => ({ tabId: index ? `t${index + 1}` : "t1", sessionId: "s1", title: index ? `Second ${index}` : "Fix login", status: "in_progress", source: "live", pendingPermissions: [], followUps: index ? [] : options.followUps ?? [], events: index ? [] : (options.events ?? [event(1, { type: "user_message", text: "run the tests", queued: false })]), truncated: false, noKey: options.noKey ?? false, continuous: options.continuous ?? false, gone: !index && !!options.gone })),
    outbox: options.outbox ?? [],
    error: null,
  };
  const session = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    view: vi.fn(() => () => undefined),
    send: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({})),
    interrupt: vi.fn(async () => true),
    decide: vi.fn(async () => ({})),
    cancel: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    typingIn: vi.fn(),
    postNote: vi.fn(async () => ({})),
    takeWheel: vi.fn(async () => undefined),
    releaseWheel: vi.fn(async () => undefined),
    takeOverWheel: vi.fn(async () => undefined),
    deliverHeld: vi.fn(async () => undefined),
    reconnect: vi.fn(),
    outbox: { isDeciding: () => false },
  };
  const release = vi.fn();
  const unwatch = vi.fn();
  const listed = state === null ? null : item(mocks.params.workspaceId, { name: "fix-login", state, ...(options.startOffer !== undefined ? { you: { role: options.role, canApprove: options.canApprove ?? false } } : {}) }).workspace;
  const organizations = [{ organization: { orgId: "org-1", name: "Acme", role: "member" }, workspaces: listed ? [{ workspace: listed, latestOperation: null }] : [], error: null, loaded: true }];
  mocks.catalog = {
    getSnapshot: () => ({ organizations, loading: false, error: null, refreshedAt: 1, saved: false, titles: {} }),
    start: vi.fn(async () => "started"),
    refresh: vi.fn(async () => undefined),
    watch: vi.fn(() => unwatch),
    workspace: () => listed,
    access: () => options.access ?? (listed ? (options.role === "none" ? "not-shared" : "ok") : "gone"),
    retain: vi.fn(() => release),
    opened: () => session,
    people: { subscribe: () => () => undefined, getVersion: () => 1, name: (userId: string | null | undefined) => NAMES[userId ?? ""] ?? "Someone", roster: vi.fn(async () => [{ userId: "u-me", email: "me@example.com", role: "admin" }, { userId: "u-alice", email: "alice@example.com", displayName: "Alice", role: "member" }, { userId: "u-bob", email: "bob@example.com", displayName: "Bob", role: "member" }]), remember: vi.fn() },
    api: { shares: vi.fn(), putShare: vi.fn(async () => ({})), revokeShare: vi.fn(async () => undefined), providers: vi.fn(async () => []), credentials: vi.fn(async () => []) },
  };
  return { session, release, snapshot };
}

const text = () => container.textContent ?? "";
const button = (label: string) => {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent === label || entry.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
};
const stateLine = () => container.querySelector('[data-testid="workspace-state-line"]')!;
const startBar = () => container.querySelector('[data-testid="start-bar"]')!;
const click = async (label: string) => { await act(async () => { button(label).click(); }); };
const type = async (value: string, placeholder?: string) => { await act(async () => { const field = (placeholder ? container.querySelector(`input[placeholder="${placeholder}"]`) : container.querySelector('input[type="text"]')) as HTMLInputElement; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); }); };
const show = async (node: ReactNode) => { await act(async () => { root.render(node); }); };

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  // Drafts are kept per tab for the life of the app; each test gets its own workspace.
  mocks.params = { workspaceId: `ws-${++counter}`, orgId: "org-1" };
  mocks.app = { session: { user: { userId: "u-me" } }, signIn: vi.fn() };
  mocks.push.mockClear();
  mocks.alert.mockClear();
  mocks.focus.length = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("the Cloud tab", () => {
  const listing = (organizations: unknown[], fields: Record<string, unknown> = {}) => { mocks.catalog.getSnapshot = () => ({ loading: false, error: null, refreshedAt: 1, saved: false, titles: {}, organizations, ...fields }); };
  const organization = (orgId: string, name: string, workspaces: unknown[], error: string | null = null) => ({ organization: { orgId, name, role: "member" }, error, loaded: true, workspaces });

  it("lists each workspace with its status, provider, repository and branch, and only reads", async () => {
    world();
    const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
    listing([
      organization("org-1", "Acme", [
        item("fix-login", { provider: "new-compute", providerDescriptor: { label: "New Compute" }, runtimeActivity: { pendingApprovals: 1 }, lastActivityAt: minutesAgo(6), repositories: [{ fullName: "acme/web", primary: true }], launch: { workBranch: "tx/fix-login" } }),
        item("old-work", { provider: "unlabelled-compute", providerDescriptor: { label: 42 }, state: "suspended", you: { role: "viewer", canApprove: false }, sharedWith: 3 }),
        item("warm-up", { state: "suspended", lastActivityAt: minutesAgo(2 * 24 * 60 + 5) }),
      ]),
      organization("org-2", "Beta", [], "cloud_provider_unavailable"),
    ]);
    await show(<CloudScreen />);
    expect(text()).toContain("Acme");
    const row = button("fix-login, Needs your answer, Can send, New Compute");
    expect(row.textContent).toBe("fix-loginNeeds your answer · 6mNew Compute · acme/web · tx/fix-login");
    expect(button("old-work, Stopped, View only, Shared with 3, unlabelled-compute").textContent).toBe("old-workStoppedunlabelled-compute");
    // Days, where the status has room for them, as 22.06 says them.
    expect(button("warm-up, Stopped, Can send, box").textContent).toBe("warm-upStopped · 2 days agobox");
    expect(text()).toContain("The cloud provider is not answering right now.");
    // Coming to the tab reads the list, and keeps reading it now and then until the tab is left; nothing else is asked for.
    const leave = mocks.focus.at(-1)!();
    expect(mocks.catalog.refresh).toHaveBeenCalled();
    expect(mocks.catalog.watch).toHaveBeenCalledTimes(1);
    expect(leave).toBe(mocks.catalog.watch.mock.results[0].value);
    expect(mocks.catalog.retain).not.toHaveBeenCalled();
    expect(mocks.catalog.start).not.toHaveBeenCalled();
    await click("old-work, Stopped, View only, Shared with 3, unlabelled-compute");
    expect(mocks.push).toHaveBeenCalledWith({ pathname: "/cloud/[workspaceId]", params: { workspaceId: "old-work", orgId: "org-1", title: "old-work" } });
  });

  it("puts organizations with workspaces first and folds the empty ones into one row that opens their names (#988)", async () => {
    world();
    listing([
      organization("personal", "Personal", []),
      organization("org-1", "Acme", [item("a1")]),
      organization("e1", "E2E Box", []),
      organization("org-2", "Northwind", [item("n1", { orgId: "org-2" })]),
      organization("e2", "E2E Video", []),
      organization("e3", "E2E Isolated", []),
      organization("e4", "Sandbox", []),
    ]);
    await show(<CloudScreen />);
    const sections = [...container.querySelectorAll('[data-testid="cloud-section"]')].map((section) => section.textContent!.split(/a1|n1/)[0]);
    expect(sections).toEqual(["Acme", "Northwind"]);
    expect(text()).not.toContain("No cloud VMs you can see.");
    expect(text()).not.toContain("E2E Box");
    const folded = button("5 organizations with no VMs");
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    // One row in total for the five, at the end of the list (the top bar, #984, is drawn after it).
    const list = container.querySelector('[data-testid="top-bar"]')!.previousElementSibling!;
    expect(list.textContent!.endsWith("5 organizations with no VMs")).toBe(true);
    await click("5 organizations with no VMs");
    expect(button("5 organizations with no VMs").getAttribute("aria-expanded")).toBe("true");
    expect(text()).toContain("PersonalE2E BoxE2E VideoE2E IsolatedSandbox");
    // PRO-561: each name opens that organization's setup steps.
    await click("E2E Video, set up cloud VMs");
    expect(mocks.push).toHaveBeenLastCalledWith({ pathname: "/cloud/setup", params: { orgId: "e2" } });
  });

  it("never shows a blank page: placeholder rows under the title on a first load, the kept list on a later one (#988)", async () => {
    world();
    // Nothing read yet and nothing kept on the phone.
    listing([], { loading: true, refreshedAt: null });
    await show(<CloudScreen />);
    expect(text().startsWith("Cloud")).toBe(true);
    const placeholders = container.querySelector('[data-testid="cloud-placeholders"]')!;
    expect(placeholders.getAttribute("aria-label")).toBe("Loading cloud VMs");
    // A heading bar, then a card of three rows in the list's shape.
    expect(placeholders.children).toHaveLength(2);
    expect(placeholders.children[1].children).toHaveLength(3);
    // The title is placed under the status bar by the list itself, not by a later inset adjustment.
    expect(mocks.listProps.contentContainerStyle).toContainEqual(expect.objectContaining({ paddingTop: 47 + 6 }));

    // Before the catalog exists (just signed in): the same placeholders, not a blank page.
    mocks.catalog = null;
    await show(<CloudScreen />);
    expect(container.querySelector('[data-testid="cloud-placeholders"]')).not.toBeNull();

    // A list kept from before is shown while it is read again, with the titles learned for it.
    world();
    listing([organization("org-1", "Acme", [item("ws-9", { state: "suspended" })])], { loading: true, refreshedAt: null, saved: true, titles: { "org-1/ws-9": "Checkout redesign" } });
    await show(<CloudScreen />);
    expect(container.querySelector('[data-testid="cloud-placeholders"]')).toBeNull();
    expect(button("Checkout redesign, Stopped, Can send, box")).toBeTruthy();
    expect(text()).not.toContain("ws-9");
    await click("Checkout redesign, Stopped, Can send, box");
    expect(mocks.push).toHaveBeenCalledWith({ pathname: "/cloud/[workspaceId]", params: { workspaceId: "ws-9", orgId: "org-1", title: "Checkout redesign" } });
  });

  it("shows the setup steps when there is nothing to see, and asks a signed-out person to sign in", async () => {
    world({ state: null });
    await show(<CloudScreen />);
    // An account with nothing set up is told what is missing (25.01; its states are in cloud-setup-screen.test.tsx).
    expect(text()).not.toContain("No cloud VMs you can see.");
    expect(text()).toContain("Four steps set one up.");
    expect(text()).not.toContain("1 organization with no VMs");
    mocks.app = { session: null, signIn: vi.fn() };
    await show(<CloudScreen />);
    await click("Sign in");
    expect(mocks.app.signIn).toHaveBeenCalled();
  });

  it("signed out, scrolls like Machines and gives its heading the page's width (PRO-599)", async () => {
    mocks.screen = null;
    mocks.app = { session: null, signIn: vi.fn() };
    await show(<CloudScreen />);
    // At Accessibility XL on an iPhone SE, Sign in is lower than the tab bar: only a page that scrolls brings it up.
    expect(mocks.screen?.title).toBe("Cloud");
    const page = container.querySelector('[data-testid="screen"]')!;
    expect(page.querySelector('[data-testid="cloud-signed-out"]')).not.toBeNull();
    expect([...page.querySelectorAll("button")].map((entry) => entry.textContent)).toContain("Sign in");
    expect(page.querySelector('[role="heading"]')?.textContent).toBe("Sign in for cloud VMs");
    // At the largest size "workspaces" alone is about 322 of the SE's 375 points; with the page's own 16 at each side it
    // fits, but any more taken at the sides breaks it inside the word ("workspac / es"). Nothing inside narrows it.
    const sides = ["padding", "paddingHorizontal", "paddingLeft", "paddingRight", "paddingStart", "paddingEnd", "margin", "marginHorizontal", "marginLeft", "marginRight", "marginStart", "marginEnd"];
    for (const node of [page.querySelector('[data-testid="cloud-signed-out"]')!, ...page.querySelector('[data-testid="cloud-signed-out"]')!.querySelectorAll("[data-style]")]) {
      const style = JSON.parse(node.getAttribute("data-style") ?? "{}");
      expect(sides.filter((key) => style[key])).toEqual([]);
    }
    expect(sides.filter((key) => [mocks.screen.contentContainerStyle].flat().some((style: any) => style?.[key]))).toEqual([]);
  });

  it("says why sign-in failed, under the button", async () => {
    mocks.app = { session: null, signIn: vi.fn(), error: "The sign-in page could not open: error 2." };
    await show(<CloudScreen />);
    expect(text()).toContain("The sign-in page could not open: error 2.");
  });
});

describe("a cloud workspace screen", () => {
  it("interrupts with Stop, and ends the agent's process only when that went unanswered", async () => {
    const { session, snapshot } = world({ interrupts: true });
    await show(<CloudWorkspaceScreen />);
    await click("Stop the agent");
    expect(session.interrupt).toHaveBeenCalledWith("t1");
    expect(session.stop).not.toHaveBeenCalled();
    // The turn it was sent to is still running: the same button now ends the process, and says so.
    expect(() => button("Stop the agent")).toThrow();
    await click("Stop the session");
    expect(session.stop).toHaveBeenCalledWith("t1");
    expect(session.interrupt).toHaveBeenCalledTimes(1);

    // The agent answered and a later turn runs: Stop is an interrupt again.
    snapshot.tabs[0].events = [...snapshot.tabs[0].events, event(2, { type: "turn_completed", status: "aborted" }), event(3, { type: "user_message", text: "again", queued: false })];
    await show(<CloudWorkspaceScreen />);
    expect(() => button("Stop the session")).toThrow();
    await click("Stop the agent");
    expect(session.interrupt).toHaveBeenCalledTimes(2);
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps Stop as the stop that ends the process on a runtime that cannot take an interrupt", async () => {
    const { session } = world({ interrupts: false });
    await show(<CloudWorkspaceScreen />);
    await click("Stop the agent");
    expect(session.stop).toHaveBeenCalledWith("t1");
    expect(session.interrupt).not.toHaveBeenCalled();
  });

  it("shows a compaction as running only while the tab's live feed has caught up, and as compacted only once it ended (#644)", async () => {
    const scope = { sessionId: "s1", tabId: "t1", conversationId: null, provider: "claude", threadId: "thread", subagentId: null };
    const lifecycle = (seq: number, evidence: Record<string, unknown>) => event(seq, { type: "context_compaction_lifecycle", persisted: true, confirmedStart: true, evidence: { scope, generation: 1, ...evidence } });
    const started = [event(1, { type: "user_message", text: "/compact", queued: false }), lifecycle(2, { type: "connection_opened" }), lifecycle(3, { type: "item_started", turnId: "turn", itemId: "item" })];
    world({ events: started, continuous: true });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Compacting context…");
    expect(text()).not.toContain("Context compacted");
    // Not caught up (reconnecting, a checkpoint, not followed): how it ended may not have been heard.
    world({ events: started, continuous: false });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Compaction status unknown");
    expect(text()).not.toContain("Compacting context…");
    expect(text()).not.toContain("Context compacted");
    // It ended: compacted, caught up or not.
    world({ events: [...started, lifecycle(4, { type: "item_completed", turnId: "turn", itemId: "item" })], continuous: false });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Context compacted");
    expect(text()).not.toContain("Compacting context…");
  });

  it("shows a running workspace live and sends without asking", async () => {
    const { session, release } = world();
    await show(<CloudWorkspaceScreen />);
    expect(stateLine().textContent).toBe("Live · You can send");
    expect(stateLine().getAttribute("aria-label")).toBe("Live · end-to-end encrypted, You can send");
    expect(text()).toContain("run the tests");
    expect(container.querySelector('[data-testid="screen-title"]')!.textContent).toBe("fix-login");
    expect(session.view).toHaveBeenCalledWith("t1");
    await type("now the linter");
    await click("Send");
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(session.send).toHaveBeenCalledWith("t1", "now the linter");
    await click("Stop the agent");
    expect(session.stop).toHaveBeenCalledWith("t1");
    // Leaving the screen lets go of the connection.
    await show(null);
    expect(release).toHaveBeenCalled();
  });

  it("shows a stopped workspace's saved conversation with Start in place of the composer, and starts it only after a manager confirms (#988)", async () => {
    const { session } = world({ state: "suspended", role: "manager" });
    await show(<CloudWorkspaceScreen />);
    // The state and the role are one line of words under the title; nothing in it is a button.
    expect(stateLine().textContent).toBe("Stopped · You are a manager");
    expect(container.querySelector('[data-testid="header-title"] button')).toBeNull();
    expect(text()).toContain("run the tests");
    expect(text()).not.toMatch(/Nothing saved|Showing the saved conversation/);
    // No composer: the bar says why, with Start.
    expect(container.querySelector("input")).toBeNull();
    expect(startBar().textContent).toBe("This VM is stoppedWake it to send a message.Wake");
    await click("Wake");
    // Asked first; nothing started yet.
    expect(mocks.catalog.start).not.toHaveBeenCalled();
    const [title, message, buttons] = mocks.alert.mock.calls[0];
    expect(title).toBe("Wake this VM?");
    expect(message).toContain("billed");
    expect(buttons.map((entry: { text: string }) => entry.text)).toEqual(["Cancel", "Wake"]);
    buttons[0].onPress?.();
    expect(mocks.catalog.start).not.toHaveBeenCalled();
    await act(async () => buttons[1].onPress());
    expect(mocks.catalog.start).toHaveBeenCalledWith("org-1", mocks.params.workspaceId);
    // Nothing was sent to wake it: Start is its own request.
    expect(session.send).not.toHaveBeenCalled();
  });

  it("says no conversation was had in a stopped workspace with nothing saved, with the same Start, and nothing that contradicts it (#988)", async () => {
    world({ state: "suspended", role: "manager", tabs: 0 });
    await show(<CloudWorkspaceScreen />);
    expect(stateLine().textContent).toBe("Stopped · You are a manager");
    // A manager is offered a conversation there too (25.10), over the same Start.
    expect(text()).toContain("No conversation yet Start one with an agent.");
    expect(text()).not.toMatch(/saved conversation|Nothing saved/);
    expect(startBar().textContent).toBe("This VM is stoppedWake it to send a message.Wake");
    await click("Wake");
    await act(async () => mocks.alert.mock.calls[0][2][1].onPress());
    expect(mocks.catalog.start).toHaveBeenCalledTimes(1);
  });

  it("offers managers retry and tells others who can retry when setup failed", async () => {
    for (const role of ["manager", "driver", "viewer"]) {
      await show(null);
      world({ state: "attention-required", role });
      mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = { state: "failed", action: "resume", errorCode: "cloud_workspace_runtime_bootstrap_failed" };
      await show(<CloudWorkspaceScreen />);
      expect(stateLine().textContent).toContain("Needs attention");
      expect(container.querySelector("input")).toBeNull();
      expect(startBar().textContent).toContain("runtime could not be set up");
      if (role === "manager") {
        await click("Retry wake");
        expect(mocks.alert.mock.calls.at(-1)![0]).toBe("Try waking it again?");
        await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
        expect(mocks.catalog.start).toHaveBeenCalled();
      } else {
        expect(startBar().textContent).toContain("can try waking it again");
        expect(() => button("Retry wake")).toThrow();
      }
    }
  });

  it("allows a manager to retry a transient failed resume", async () => {
    world({ state: "attention-required", role: "manager" });
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = { state: "failed", action: "resume", errorCode: "cloud_provider_unavailable" };
    await show(<CloudWorkspaceScreen />);
    expect(startBar().textContent).toContain("provider did not answer");
    await click("Retry wake");
  });

  it("offers Continue where the agent ended with steps open, to whoever may write, and not on a stopped VM", async () => {
    const events = [
      event(1, { type: "user_message", text: "Mend it", queued: false }),
      event(2, { type: "tool_call_started", callId: "c", name: "TodoWrite", toolType: "plan", input: { todos: [{ content: "Find the fault", status: "completed" }, { content: "Mend it", status: "pending" }] } }),
      event(3, { type: "tool_call_completed", callId: "c", result: { text: "ok", isError: false } }),
      event(4, { type: "turn_completed", status: "ok" }),
    ];
    const { session } = world({ events });
    session.getSnapshot().tabs[0].status = "completed";
    await show(<CloudWorkspaceScreen />);
    await click("Continue");
    expect(session.send).toHaveBeenCalledExactlyOnceWith("t1", "continue");
    for (const without of [{ role: "viewer" }, { state: "suspended" }, { followUps: [{ clientCommandId: "f", text: "Then this" }] }]) {
      const other = world({ events, ...without });
      other.session.getSnapshot().tabs[0].status = "completed";
      await show(<CloudWorkspaceScreen />);
      expect(text(), JSON.stringify(without)).toContain("1 of 2 done, 1 open");
      expect(() => button("Continue"), JSON.stringify(without)).toThrow();
    }
  });

  it("keeps the composer for an online workspace needing attention", async () => {
    const { session } = world({ state: "attention-required", role: "manager", connection: "connected" });
    await show(<CloudWorkspaceScreen />);
    expect(container.querySelector('[data-testid="start-bar"]')).toBeNull();
    await type("continue");
    await click("Send");
    expect(session.send).toHaveBeenCalledWith("t1", "continue");
  });

  it.each([null, { state: "failed", action: "delete", errorCode: "cloud_provider_unavailable" }])("uses desktop recovery for other attention causes: %s", async (operation) => {
    world({ state: "attention-required", role: "manager" });
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = operation;
    await show(<CloudWorkspaceScreen />);
    expect(startBar().textContent).toContain("desktop");
    expect(startBar().textContent).not.toContain("runtime could not be set up");
    expect(() => button("Retry wake")).toThrow();
    expect(container.querySelector("input")).toBeNull();
  });

  it("shows a running workspace's composer, with or without a conversation, and no Start (#988)", async () => {
    world({ role: "manager" });
    await show(<CloudWorkspaceScreen />);
    expect(stateLine().textContent).toBe("Live · You are a manager");
    expect(text()).toContain("run the tests");
    expect(container.querySelector('[data-testid="start-bar"]')).toBeNull();
    expect(container.querySelector("input")!.placeholder).toBe("Message the agent");

    world({ role: "manager", events: [] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("No conversation yet This tab has not published any turns.");
    expect(container.querySelector('[data-testid="start-bar"]')).toBeNull();
    expect(container.querySelector("input")).not.toBeNull();
  });

  it("tells a viewer of a stopped workspace who can start it, instead of the button (#988)", async () => {
    const { snapshot } = world({ state: "suspended", role: "viewer" });
    // Its creator is someone this phone knows by name.
    const listed = mocks.catalog.workspace();
    listed.createdBy = "u-alice";
    await show(<CloudWorkspaceScreen />);
    expect(stateLine().textContent).toBe("Stopped · You can view");
    expect(startBar().textContent).toBe("This VM is stoppedAlice, its creator, or an organization owner or admin can start it. Anyone who can send to it starts it by sending a message.");
    expect(() => button("Wake")).toThrow();
    expect(container.querySelector("input")).toBeNull();
    // A workspace whose creator is not known by name.
    listed.createdBy = null;
    snapshot.role = "viewer";
    await show(<CloudWorkspaceScreen />);
    expect(startBar().textContent).toBe("This VM is stoppedIts creator or an organization owner or admin can start it. Anyone who can send to it starts it by sending a message.");
  });

  it("lets a driver start a stopped workspace by sending, only after they confirm, with no Start bar (contract §11.2)", async () => {
    const { session } = world({ state: "suspended", role: "driver" });
    await show(<CloudWorkspaceScreen />);
    expect(stateLine().textContent).toBe("Stopped · You can send");
    expect(text()).toContain("run the tests");
    // /resume is for managers: no Start and no "who can start it" for someone who can start it by sending.
    expect(container.querySelector('[data-testid="start-bar"]')).toBeNull();
    expect(() => button("Wake")).toThrow();
    expect(text()).not.toContain("can start it");
    expect(container.querySelector("input")!.placeholder).toBe("Message (wakes the VM)");
    expect(container.querySelector("input")!.getAttribute("aria-label")).toBe("Message for the agent. Sending wakes the VM.");
    await type("continue");
    await click("Send");
    // Asked first; nothing sent yet.
    expect(session.send).not.toHaveBeenCalled();
    const [title, message, buttons] = mocks.alert.mock.calls[0];
    expect(title).toBe("Wake this VM?");
    expect(message).toContain("billed");
    expect(buttons.map((entry: { text: string }) => entry.text)).toEqual(["Cancel", "Wake and send"]);
    buttons[0].onPress?.();
    expect(session.send).not.toHaveBeenCalled();
    await act(async () => buttons[1].onPress());
    expect(session.send).toHaveBeenCalledWith("t1", "continue", { allowWake: true });
  });

  it("says a workspace is starting once Start was pressed, and the server's word when it would not start it (#988)", async () => {
    world({ state: "suspended", role: "manager" });
    mocks.catalog.start.mockRejectedValueOnce(new CloudApiError("cloud_workspace_manager_required", 403));
    await show(<CloudWorkspaceScreen />);
    await click("Wake");
    await act(async () => mocks.alert.mock.calls[0][2][1].onPress());
    expect(container.querySelector('[data-testid="start-bar"] [role="alert"]')!.textContent).toBe("Only this VM's creator or an organization owner or admin can start it.");
    // Asking again cannot help: no button that would only be refused again.
    expect(() => button("Wake")).toThrow();
    expect(() => button("Try again")).toThrow();

    // The list says it is starting: the bar says so, and the composer is not back yet.
    world({ state: "resuming", role: "manager", connection: "waitingForRuntime" });
    await show(<CloudWorkspaceScreen />);
    expect(stateLine().textContent).toBe("Waking… · You are a manager");
    expect(startBar().textContent).toBe("Waking the VM…The composer appears when it is running.Waking…");
    expect(button("Waking…").disabled).toBe(true);
    expect(container.querySelector("input")).toBeNull();
  });

  it("says each way a resume fails in plain words, with Try again where asking again can help (#1290)", async () => {
    const failures: [unknown, string, boolean][] = [
      [new CloudApiError("cloud_workspace_unavailable", null, "network"), "This phone could not reach the service. Check its connection, then try again.", true],
      [new ResumeUnconfirmed(new CloudApiError("cloud_workspace_unavailable", null, "timeout"), true), "The service did not answer in time, and the list does not show the VM starting. Try again.", true],
      [new ResumeUnconfirmed(new CloudApiError("cloud_workspace_unavailable", null, "timeout"), false), "The service did not answer in time, and the list could not be read to check whether the VM is starting. If it stays stopped, try again.", true],
      [new CloudApiError("cloud_workspace_unavailable", 502, "unreadable"), "The service had a problem and did not wake the VM. Try again in a moment.", true],
      [new CloudApiError("cloud_workspace_invalid_response", 200), "The service answered in a way this version of the app cannot read. The VM may be starting anyway; update the app to follow it here.", false],
      [new CloudApiError("cloud_brand_new_code", 409), "The service would not wake this VM. Try again; if it keeps failing, open it on the desktop to see why.", true],
      [new Error("no code at all"), "This phone could not send the request to wake the VM. Try again.", true],
    ];
    for (const [error, said, retry] of failures) {
      await show(null);
      mocks.alert.mockClear();
      world({ state: "suspended", role: "manager" });
      mocks.catalog.start.mockRejectedValueOnce(error);
      await show(<CloudWorkspaceScreen />);
      await click("Wake");
      await act(async () => mocks.alert.mock.calls[0][2][1].onPress());
      expect(container.querySelector('[data-testid="start-bar"] [role="alert"]')!.textContent).toBe(said);
      expect(startBar().textContent).toContain("The VM did not start");
      expect(startBar().textContent).not.toContain("That did not work");
      if (retry) {
        await click("Try again");
        expect(mocks.alert.mock.calls.at(-1)![0]).toBe("Try waking it again?");
        await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
        expect(mocks.catalog.start).toHaveBeenCalledTimes(2);
        mocks.catalog.start.mockClear();
      } else {
        expect(() => button("Try again")).toThrow();
        mocks.catalog.start.mockClear();
      }
    }
  });

  it("shows a resume that got no answer but is starting as under way, not as a failure (#1290)", async () => {
    world({ state: "suspended", role: "manager" });
    let finish!: (outcome: string) => void;
    mocks.catalog.start.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await show(<CloudWorkspaceScreen />);
    await click("Wake");
    await act(async () => mocks.alert.mock.calls[0][2][1].onPress());
    // Asked once however often the button would be pressed meanwhile: it is disabled while asking.
    expect(button("Waking…").disabled).toBe(true);
    const start = mocks.catalog.start;
    await act(async () => finish("in-progress"));
    expect(start).toHaveBeenCalledTimes(1);
    // The list, read again, shows it resuming: said as starting, with no failure.
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].workspace.state = "resuming";
    mocks.catalog.workspace().state = "resuming";
    await show(<CloudWorkspaceScreen />);
    expect(container.querySelector('[data-testid="start-bar"] [role="alert"]')).toBeNull();
    expect(startBar().textContent).toContain("Waking the VM…The service has not confirmed yet, but the VM is starting.");
  });

  it.each(["cloud_provider_state_conflict", "cloud_provider_credential_invalid", null, "cloud_brand_new_code"])("offers Retry resume after any failed resume, with what failed: %s (#1290)", async (errorCode) => {
    world({ state: "attention-required", role: "manager" });
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = { state: "failed", action: "resume", errorCode };
    await show(<CloudWorkspaceScreen />);
    const said = startBar().textContent!;
    expect(said).toContain(errorCode === "cloud_provider_state_conflict" ? "does not allow resuming yet" : errorCode === "cloud_provider_credential_invalid" ? "An admin can repair it" : "The last resume did not finish.");
    expect(said).toContain("Try waking it again, or open it on the desktop to see more.");
    expect(said).not.toContain("This VM needs attention.This VM needs attention.");
    await click("Retry wake");
    expect(mocks.alert.mock.calls.at(-1)![0]).toBe("Try waking it again?");
  });

  it("says a workspace's machine is gone and offers delete and a new workspace, never Retry resume (#1581)", async () => {
    world({ state: "attention-required", role: "manager" });
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = { state: "failed", action: "resume", errorCode: "cloud_provider_not_found" };
    mocks.catalog.workspace().repositories = [{ fullName: "acme/web", primary: true }];
    await show(<CloudWorkspaceScreen />);
    const bar = container.querySelector('[data-testid="machine-gone-bar"]')!;
    expect(bar.textContent).toContain("This VM's machine no longer exists at the provider. It may have been deleted outside TerminalX.");
    expect(bar.textContent).toContain("Conversations saved before it stopped can still be read here until the VM is deleted.");
    expect(container.querySelector('[data-testid="start-bar"]')).toBeNull();
    expect(() => button("Retry wake")).toThrow();
    await click("Delete VM…");
    expect(mocks.push).toHaveBeenLastCalledWith({ pathname: "/cloud/delete", params: { orgId: "org-1", workspaceId: mocks.params.workspaceId } });
    await click("New VM");
    expect(mocks.push).toHaveBeenLastCalledWith({ pathname: "/cloud/new", params: { orgId: "org-1", repository: "https://github.com/acme/web" } });
  });

  it("says the machine is gone when the server marked the workspace, with no failed operation (#1589)", async () => {
    world({ state: "attention-required", role: "manager" });
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = { state: "succeeded", action: "suspend" };
    mocks.catalog.workspace().machineMissingAt = 1_795_305_607_000;
    await show(<CloudWorkspaceScreen />);
    expect(container.querySelector('[data-testid="machine-gone-bar"]')!.textContent).toContain("This VM's machine no longer exists at the provider.");
    expect(container.querySelector('[data-testid="start-bar"]')).toBeNull();
    expect(() => button("Retry wake")).toThrow();
  });

  it("tells a viewer who can delete a workspace whose machine is gone (#1581)", async () => {
    world({ state: "attention-required", role: "viewer" });
    mocks.catalog.getSnapshot().organizations[0].workspaces[0].latestOperation = { state: "failed", action: "resume", errorCode: "cloud_provider_not_found" };
    await show(<CloudWorkspaceScreen />);
    expect(container.querySelector('[data-testid="machine-gone-bar"]')!.textContent).toContain("can delete it.");
    expect(() => button("Delete VM…")).toThrow();
    expect(() => button("New VM")).toThrow();
  });

  it("says why the service refused to connect this phone to a running workspace, with Reconnect (#1290)", async () => {
    world({ role: "manager", connection: "stopped", problem: { kind: "api", code: "cloud_brand_new_code", unreachable: false } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("The service would not connect this phone to the VM.");
    expect(text()).not.toContain("Not connected.");
    expect(button("Reconnect")).toBeTruthy();
  });

  it("puts Sharing in the session's own bar as a glass icon button with a 44 pt target, and the role as plain text (#988, 22.06)", async () => {
    world({ role: "manager" });
    await show(<CloudWorkspaceScreen />);
    // The screen draws its own bar, as a session does: nothing is left to the navigator's.
    expect(container.querySelector('[data-testid="header-right"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Back"]')).not.toBeNull();
    const sharing = container.querySelector('button[aria-label="Sharing"]')!;
    expect(sharing.textContent).toBe("");
    // A 40 pt glass circle with 6 pt more to tap on each side: 52 pt.
    expect(Number(sharing.getAttribute("data-hitslop"))).toBeGreaterThanOrEqual(2);
    expect([...container.querySelectorAll("button")].some((entry) => /manager/i.test(entry.textContent ?? ""))).toBe(false);
  });

  it("gives a viewer the conversation and no way to send", async () => {
    world({ role: "viewer" });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("run the tests");
    expect(stateLine().textContent).toBe("Live · You can view");
    expect(text()).toContain("You can view this VM but not send to it.");
    expect(container.querySelector("input")).toBeNull();
    expect(() => button("Send")).toThrow();
  });

  it("shows a permission request to everyone but lets only an approver answer it", async () => {
    const ask = [event(1, { type: "user_message", text: "deploy", queued: false }), event(2, { type: "permission_requested", requestId: "r1", toolUseId: "tool", toolName: "shell", input: {}, options: [{ id: "allow", label: "Allow", kind: "allow_once" }] })];
    world({ events: ask, canApprove: false });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Waiting for someone who can approve.");
    expect(() => button("Allow")).toThrow();

    const { session } = world({ events: ask, canApprove: true });
    await show(<CloudWorkspaceScreen />);
    await click("Allow");
    expect(session.decide).toHaveBeenCalledWith("t1", { requestId: "r1", optionId: "allow" });
  });

  it("shows an agent's question in a cloud tab, answered through the decision command by whoever may approve (#979)", async () => {
    const questions = [
      { question: "Which checks should run?", multiSelect: true, freeText: false, options: [{ label: "Lint, format", description: "Both" }, { label: "Tests" }] },
      { question: "Which branch?", multiSelect: false, freeText: true, options: [{ label: "main" }, { label: "next" }] },
    ];
    const ask = [event(1, { type: "user_message", text: "deploy", queued: false }), event(2, { type: "questions_asked", requestId: "q1", toolUseId: "", questions })];
    // Someone who may not approve reads the question and its options, and is told why there is nothing to press.
    world({ events: ask, canApprove: false });
    await show(<CloudWorkspaceScreen />);
    for (const shown of ["2 questions", "Which checks should run?", "Lint, format", "Both", "Tests", "Which branch?", "next"]) expect(text()).toContain(shown);
    expect(text()).toContain("Only someone allowed to approve can answer this question.");
    expect(text()).not.toContain("waiting for a permission");
    expect(() => button("Answer")).toThrow();

    const { session } = world({ events: ask, canApprove: true });
    await show(<CloudWorkspaceScreen />);
    await click("Tests"); await click("Lint, format. Both"); await click("next");
    await click("Answer");
    // What the desktop sends for a cloud tab: `session.decide` with the answers.
    expect(session.decide).toHaveBeenCalledWith("t1", { requestId: "q1", answers: { "Which checks should run?": "Tests, Lint, format", "Which branch?": "next" } });
    await click("Skip");
    expect(session.decide).toHaveBeenLastCalledWith("t1", { requestId: "q1", answers: {} });
    // A double tap sends one answer.
    session.decide.mockClear();
    await act(async () => { button("Answer").click(); button("Answer").click(); });
    expect(session.decide).toHaveBeenCalledTimes(1);

    // The runtime would not take this phone's answer: someone had answered first.
    const refused = { clientCommandId: "c1", tabId: "t1", kind: "permission-decision", text: null, requestId: "q1", state: "rejected", wake: null, category: "request-not-pending", receipt: null, createdAt: 1, updatedAt: 1, error: null };
    world({ events: ask, canApprove: true, outbox: [refused] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("That request was already answered.");
  });

  it("shows the runtime's waiting cloud follow-ups in order and shows a matching outbox message once (#1686)", async () => {
    const followUps = [{ clientCommandId: "desktop", text: "From the desktop" }, { clientCommandId: "phone", text: "From the phone" }];
    const { snapshot } = world({ followUps, outbox: [{ ...followUps[1], kind: "send", state: "queued", tabId: "t1" }] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("From the desktopQueuedFrom the phoneQueued");
    expect(text().match(/From the phone/g)).toHaveLength(1);
    snapshot.tabs[0].followUps = followUps.slice(1);
    await show(<CloudWorkspaceScreen />);
    expect(text()).not.toContain("From the desktop");
    expect(text()).toContain("From the phoneQueued");
  });

  it("says what became of a message: waiting, starting the workspace, not delivered, refused", async () => {
    const entry = (id: string, fields: Record<string, unknown>) => ({ clientCommandId: id, tabId: "t1", kind: "send", text: `message ${id}`, requestId: null, wake: null, category: null, receipt: null, createdAt: 1, updatedAt: 1, error: null, ...fields });
    const { session } = world({ outbox: [entry("a", { state: "applied" }), entry("b", { state: "unsent" }), entry("c", { state: "queued", wake: "queued" }), entry("d", { state: "rejected", category: "cloud_workspace_collaboration_forbidden" }), entry("e", { state: "queued", tabId: "t2" })] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).not.toContain("message a");
    expect(text()).not.toContain("message e");
    expect(text()).toContain("Not delivered yet. It is sent when the phone is back online.");
    expect(text()).toContain("Waking the VM…");
    expect(text()).toContain("Your role in this VM does not allow that.");
    await click("Cancel the message: message b");
    expect(session.cancel).toHaveBeenCalledWith("b");
  });

  it("explains a phone that holds no key, a refusal, an archived workspace and one taken away", async () => {
    world({ hasKey: false, noKey: true, events: [], connection: "waitingForRuntime" });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Not readable on this phone yet");
    expect(button("Send").disabled).toBe(true);
    expect(container.querySelector("input")!.disabled).toBe(true);

    const refused = world();
    refused.session.send.mockRejectedValueOnce(Object.assign(new Error("read-only"), { code: "cloud_workspace_collaboration_forbidden" }));
    mocks.params = { workspaceId: `ws-${++counter}`, orgId: "org-1" };
    await show(<CloudWorkspaceScreen />);
    await type("hello");
    await click("Send");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("Your role in this VM does not allow that.");
    // The draft is kept when it was not sent.
    expect(container.querySelector("input")!.value).toBe("hello");

    world({ state: "archived" });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("This VM is archived. Its conversation can be read.");
    expect(container.querySelector("input")).toBeNull();

  });

  it("says why a workspace cannot be shown, opens nothing for it, and clears the conversation when access ends while open", async () => {
    const first = world();
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("run the tests");
    // The list now says access was taken away: the same screen, re-rendered.
    mocks.catalog.access = () => "gone";
    mocks.catalog.opened = () => null;
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("This VM is no longer shared with you");
    expect(text()).not.toContain("run the tests");
    expect(text()).not.toContain("Sign in");
    expect(container.querySelector("input")).toBeNull();
    expect(first.release).toHaveBeenCalled();

    for (const [access, words] of [["not-shared", "This VM has not been shared with you"], ["deleted", "This VM was deleted"], ["gone", "This VM is no longer shared with you"]] as const) {
      world({ access });
      mocks.params = { workspaceId: `ws-${++counter}`, orgId: "org-1" };
      await show(<CloudWorkspaceScreen />);
      expect(text()).toContain(words);
      // Nothing is opened for a workspace this person may not open: no session, no connection.
      expect(mocks.catalog.retain).not.toHaveBeenCalled();
      expect(text()).not.toContain("Fix login");
    }

    world({ access: "unknown" });
    mocks.catalog.opened = () => null;
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Checking access…");
  });

  it("holds a message that never left the phone for a workspace that is stopped now, and sends it only after the person confirms", async () => {
    const entry = { clientCommandId: "a", tabId: "t1", kind: "send", text: "written offline", requestId: null, wake: null, category: null, receipt: null, createdAt: 1, updatedAt: 1, error: null, state: "unsent" };
    const { session } = world({ state: "suspended", outbox: [entry] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("written offline");
    expect(text()).toContain("Not sent. This VM is stopped, and sending wakes it.");
    expect(session.deliverHeld).not.toHaveBeenCalled();
    await click("Send it and wake the VM");
    expect(session.deliverHeld).not.toHaveBeenCalled();
    const [title, message, buttons] = mocks.alert.mock.calls[0];
    expect(title).toBe("Wake this VM?");
    expect(message).toContain("billed");
    await act(async () => buttons[1].onPress());
    expect(session.deliverHeld).toHaveBeenCalledWith({ allowWake: true });
    // It can also just be dropped.
    await click("Cancel the message: written offline");
    expect(session.cancel).toHaveBeenCalledWith("a");
  });

  it("asks before starting when the workspace turns out to have stopped since the screen last heard", async () => {
    const { session } = world();
    session.send.mockRejectedValueOnce(Object.assign(new Error("would-wake"), { code: "would-wake" }));
    await show(<CloudWorkspaceScreen />);
    await type("still there?");
    await click("Send");
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenLastCalledWith("t1", "still there?");
    const [title, , buttons] = mocks.alert.mock.calls[0];
    expect(title).toBe("Wake this VM?");
    // The draft waits for the answer.
    expect(container.querySelector("input")!.value).toBe("still there?");
    await act(async () => buttons[1].onPress());
    expect(session.send).toHaveBeenLastCalledWith("t1", "still there?", { allowWake: true });
  });

  it("says a workspace is starting once it was asked to, offers Reconnect when the link stopped trying, and never shows a raw code", async () => {
    const entry = { clientCommandId: "a", tabId: "t1", kind: "send", text: "go", requestId: null, wake: "queued", category: null, receipt: null, createdAt: 1, updatedAt: 1, error: null, state: "queued" };
    world({ state: "suspended", outbox: [entry] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Waking the VM…");
    expect(text()).not.toContain("Stopped. Showing");

    const stuck = world({ connection: "stopped", problem: { kind: "gave-up" } });
    mocks.params = { workspaceId: `ws-${++counter}`, orgId: "org-1" };
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Could not connect to this VM.");
    await click("Reconnect");
    expect(stuck.session.reconnect).toHaveBeenCalled();
    expect(mocks.catalog.refresh).toHaveBeenCalled();

    const odd = world({ outbox: [{ ...entry, state: "rejected", wake: null, category: "some_new_refusal_code" }], connection: "updateRequired" });
    mocks.params = { workspaceId: `ws-${++counter}`, orgId: "org-1" };
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Update the app to connect to this VM.");
    expect(text()).toContain("That did not work. Try again in a moment.");
    expect(text()).not.toContain("some_new_refusal_code");
    expect(text()).not.toContain("some new refusal code");
    expect(odd.session.reconnect).not.toHaveBeenCalled();
  });

  it("switches between a workspace's agent tabs", async () => {
    const { session } = world({ tabs: 2 });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("run the tests");
    await click("Second 1");
    expect(session.view).toHaveBeenLastCalledWith("t2");
    expect(text()).not.toContain("run the tests");
  });
});

describe("a shared cloud workspace on the phone", () => {
  const alice = { userId: "u-alice", role: "driver", canApprove: false, surfaces: 1, tabId: "t1", activity: "typing", since: 1 };
  const lease = (holderId: string) => ({ tabId: "t1", holderId, acquiredAt: 0, expiresAt: Date.now() + 120_000 });

  it("shows who else is here and who drives, and keeps the composer off while someone else does", async () => {
    const { session } = world({ collab: { available: true, participants: [{ ...alice, userId: "u-me", activity: "viewing" }, alice], leases: { t1: lease("u-alice") } } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Also here: Alice · typing · on Fix login");
    expect(text()).toContain("Driving: Alice");
    expect(text()).toContain("Alice is driving this tab. You can send when they release it.");
    expect((container.querySelector('input[placeholder="Message the agent"]') as HTMLInputElement).disabled).toBe(true);
    expect(button("Send").disabled).toBe(true);
    // A driver cannot take it from her, and cannot stop her turn.
    expect(() => button("Take over")).toThrow();
    expect(() => button("Take the wheel")).toThrow();
    expect(() => button("Stop the agent")).toThrow();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("lets a manager take over, a driver take a free wheel, and the holder release it", async () => {
    const manager = world({ role: "manager", collab: { available: true, leases: { t1: lease("u-alice") } } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Take over to send.");
    await click("Take over");
    expect(manager.session.takeOverWheel).toHaveBeenCalledWith("t1");
    expect(button("Stop the agent")).toBeTruthy();

    const free = world({ collab: { available: true } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("No one is driving");
    await click("Take the wheel");
    expect(free.session.takeWheel).toHaveBeenCalledWith("t1");

    const mine = world({ collab: { available: true, leases: { t1: lease("u-me") } } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("You are driving");
    expect(button("Send")).toBeTruthy();
    await click("Release");
    expect(mine.session.releaseWheel).toHaveBeenCalledWith("t1");

    // A viewer sees who drives and gets no wheel.
    world({ role: "viewer", collab: { available: true } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("No one is driving");
    expect(() => button("Take the wheel")).toThrow();
  });

  it("keeps notes apart from the composer: a note goes to the people, never to the agent", async () => {
    const { session } = world({ collab: { available: true, userId: "u-me", notes: { t1: [{ id: "n1", tabId: "t1", authorId: "u-alice", text: "look at the auth test", createdAt: 1 }, { id: "n2", tabId: "t1", authorId: "u-me", text: "on it", createdAt: 2 }] } } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).not.toContain("look at the auth test");
    await click("Notes (2)");
    expect(text()).toContain("Notes are for the people here. They are not sent to the agent.");
    expect(text()).toContain("Alice  look at the auth test");
    expect(text()).toContain("You  on it");
    await type("deploying at 5", "Add a note for people here");
    await click("Add note");
    expect(session.postNote).toHaveBeenCalledWith("t1", "deploying at 5");
    expect(session.send).not.toHaveBeenCalled();
    // The message draft is its own field.
    expect((container.querySelector('input[placeholder="Message the agent"]') as HTMLInputElement).value).toBe("");
    // Typing a message tells the others; typing a note does not.
    expect(session.typingIn).not.toHaveBeenCalled();
    await type("hello", "Message the agent");
    expect(session.typingIn).toHaveBeenCalledWith("t1");
  });

  it("hides presence, the wheel and notes on a runtime without sharing, and when not connected", async () => {
    world();
    await show(<CloudWorkspaceScreen />);
    expect(text()).not.toContain("driving");
    expect(() => button("Notes")).toThrow();
  });

  it("reads the list once more before telling someone a workspace is not shared with them (they may just have been added)", async () => {
    world({ role: "none", access: "not-shared" });
    let finish!: () => void;
    mocks.catalog.refresh = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Checking access…");
    expect(text()).not.toContain("has not been shared");
    // Nothing is opened, and no agent tab is named, for someone with no role.
    expect(mocks.catalog.retain).not.toHaveBeenCalled();
    expect(text()).not.toContain("Fix login");
    await act(async () => finish());
    expect(text()).toContain("This VM has not been shared with you");
    expect(mocks.catalog.refresh).toHaveBeenCalledTimes(1);
  });

  it("reads the driver once to a screen reader, and says why the wheel was refused", async () => {
    const { session } = world({ collab: { available: true, leases: { t1: lease("u-alice") } }, role: "manager" });
    await show(<CloudWorkspaceScreen />);
    expect(container.innerHTML).not.toContain("Driver: Driving");
    const free = world({ collab: { available: true } });
    free.session.takeWheel.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "lease_cooldown" }));
    mocks.params = { workspaceId: `ws-${++counter}`, orgId: "org-1" };
    await show(<CloudWorkspaceScreen />);
    await click("Take the wheel");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("You drove this tab moments ago; others get the first chance. Try again in two minutes.");
    expect(session.takeWheel).not.toHaveBeenCalled();
  });

  it("shows nothing of the workspace when the runtime says there is no role while the list still says there is one", async () => {
    // The list has not caught up (or cannot be read): access is "ok" there, the session is open, and the runtime says none.
    const { session } = world({ role: "none", access: "ok", tabs: 2, collab: { available: true, participants: [alice], notes: {} } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("This VM has not been shared with you");
    // No agent tab titles, no presence, no conversation, no composer, no way into sharing.
    expect(text()).not.toContain("Fix login");
    expect(text()).not.toContain("Second 1");
    expect(text()).not.toContain("Also here");
    expect(text()).not.toContain("Alice");
    expect(text()).not.toContain("run the tests");
    expect(container.querySelector('input[type="text"]')).toBeNull();
    expect(() => button("Sharing")).toThrow();
    expect(session.view).not.toHaveBeenCalled();
  });

  it("says a workspace has not been shared with this person instead of an empty conversation", async () => {
    world({ role: "none", collab: { available: true } });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("This VM has not been shared with you");
    expect(text()).toContain("Ask an organization admin or its creator to share it.");
    expect(text()).not.toContain("run the tests");
    expect(container.querySelector('input[type="text"]')).toBeNull();
  });

  it("puts a message refused because of sharing in words, and tells a non-approver who must answer", async () => {
    const entry = (id: string, fields: Record<string, unknown>) => ({ clientCommandId: id, tabId: "t1", kind: "send", text: `message ${id}`, requestId: null, wake: null, receipt: null, createdAt: 1, updatedAt: 1, error: null, state: "rejected", ...fields });
    world({ outbox: [entry("a", { category: "lease-held", receipt: { outcome: "rejected", holderId: "u-alice" } }), entry("b", { category: "access-revoked" })], events: [event(1, { type: "permission_requested", requestId: "r1", toolUseId: "tool", toolName: "shell", input: {}, options: [{ id: "allow", label: "Allow", kind: "allow_once" }] })] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Alice is driving. Your message was not sent.");
    expect(text()).toContain("Not sent: your access changed.");
    expect(text()).toContain("Waiting for someone who can approve.");
    expect(() => button("Allow")).toThrow();
  });

  it("opens the sharing screen from the workspace", async () => {
    world();
    await show(<CloudWorkspaceScreen />);
    await click("Sharing");
    expect(mocks.push).toHaveBeenCalledWith({ pathname: "/cloud/shares", params: { orgId: "org-1", workspaceId: mocks.params.workspaceId } });
  });

  it("has the list read now and then only while the workspace is in front, and keeps it open under another screen", async () => {
    const { release } = world();
    await show(<CloudWorkspaceScreen />);
    expect(mocks.catalog.retain).toHaveBeenCalledTimes(1);
    // In front: watching. Another screen pushed over it ends the watch; the workspace stays open.
    const leave = mocks.focus.at(-1)!();
    expect(mocks.catalog.watch).toHaveBeenCalledTimes(1);
    expect(leave).toBe(mocks.catalog.watch.mock.results[0].value);
    expect(release).not.toHaveBeenCalled();
  });
});

describe("the workspace conversation", () => {
  it("opens at the newest turn, not the oldest", async () => {
    world({ events: [event(1, { type: "user_message", text: "first ask", queued: false }), event(2, { type: "turn_completed", status: "completed" }), event(3, { type: "user_message", text: "newest ask", queued: false })] });
    await show(<CloudWorkspaceScreen />);
    // The native list is inverted: offset zero, where it opens, is its first item.
    expect(mocks.listProps.inverted).toBe(true);
    expect(JSON.stringify(mocks.listProps.data[0])).toContain("newest ask");
    expect(JSON.stringify(mocks.listProps.data.at(-1))).toContain("first ask");
  });

  it("goes back to the Cloud tab by name, not the route group", async () => {
    const layout = (await import("../app/_layout.tsx?raw")).default;
    expect(layout).toMatch(/name="cloud\/\[workspaceId\]" options=\{\{[^}]*headerBackTitle: "Cloud"/);
  });
});

describe("the sharing screen", () => {
  const share = (userId: string, fields: Record<string, unknown> = {}) => ({ userId, email: `${userId.slice(2)}@example.com`, name: NAMES[userId], role: "driver", canApprove: false, createdBy: "u-me", createdAt: 1, updatedAt: 1, ...fields });

  it("shows the list read-only to someone who may not manage it", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [share("u-alice", { canApprove: true }), share("u-bob", { role: "viewer" })], you: { role: "driver", canApprove: false, canManageShares: false } });
    await show(<CloudSharesScreen />);
    expect(text()).toContain("Alice");
    expect(text()).toContain("Can send · can approve permissions");
    expect(text()).toContain("View only");
    expect(text()).toContain("Only managers and the VM's creator can change who it is shared with.");
    expect(() => button("Remove")).toThrow();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    // The roster is not read for someone who cannot add anyone.
    expect(mocks.catalog.people.roster).not.toHaveBeenCalled();
  });

  it("lets a manager change a role, the right to approve, remove someone after confirming, and add a member", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [share("u-alice")], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    // Bob is a member without access; the person themself is not offered.
    expect(text()).toContain("bob@example.com");
    expect(text()).not.toContain("me@example.com");

    await click("Alice: View only");
    expect(mocks.catalog.api.putShare).toHaveBeenLastCalledWith("org-1", mocks.params.workspaceId, "u-alice", { role: "viewer", canApprove: false });
    await act(async () => { (container.querySelector('input[aria-label="Alice: can approve permissions"]') as HTMLInputElement).click(); });
    expect(mocks.catalog.api.putShare).toHaveBeenLastCalledWith("org-1", mocks.params.workspaceId, "u-alice", { role: "driver", canApprove: true });
    // The server's list is read again after each change.
    expect(mocks.catalog.api.shares).toHaveBeenCalledTimes(3);

    await click("Remove");
    expect(mocks.catalog.api.revokeShare).not.toHaveBeenCalled();
    const [title, , buttons] = mocks.alert.mock.calls[0];
    expect(title).toBe("Remove Alice?");
    await act(async () => buttons[1].onPress());
    expect(mocks.catalog.api.revokeShare).toHaveBeenCalledWith("org-1", mocks.params.workspaceId, "u-alice");

    await click("Add Bob as view only");
    expect(mocks.catalog.api.putShare).toHaveBeenLastCalledWith("org-1", mocks.params.workspaceId, "u-bob", { role: "viewer", canApprove: false });
  });

  it("lets someone who only views approve, and keeps that right when their role is changed", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [share("u-bob", { role: "viewer" }), share("u-alice", { canApprove: true })], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    const bob = container.querySelector('input[aria-label="Bob: can approve permissions"]') as HTMLInputElement;
    expect(bob.disabled).toBe(false);
    expect(text()).not.toContain("cannot approve");
    await act(async () => { bob.click(); });
    expect(mocks.catalog.api.putShare).toHaveBeenLastCalledWith("org-1", mocks.params.workspaceId, "u-bob", { role: "viewer", canApprove: true });
    // Making an approver view-only does not take the approval right away without being asked.
    await click("Alice: View only");
    expect(mocks.catalog.api.putShare).toHaveBeenLastCalledWith("org-1", mocks.params.workspaceId, "u-alice", { role: "viewer", canApprove: true });
  });

  it("says in words why a change was refused, naming the person, and never shows a code", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [share("u-bob", { role: "viewer" })], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    const alert = () => container.querySelector('[role="alert"]')!.textContent;
    const refuse = (code: string) => mocks.catalog.api.putShare.mockRejectedValueOnce(Object.assign(new Error("x"), { code }));
    refuse("cloud_workspace_share_redundant");
    await click("Bob: Can send");
    expect(alert()).toBe("Bob already has access as owner, admin or creator.");
    refuse("organization_member_not_found");
    await click("Bob: Can send");
    expect(alert()).toBe("Bob is no longer a member of this organization.");
    refuse("cloud_workspace_share_limit");
    await click("Add Alice as view only");
    expect(alert()).toBe("This VM is already shared with the maximum number of people (64). Remove someone first.");
    refuse("cloud_workspace_share_requires_organization_access");
    await click("Add Alice, can send");
    expect(alert()).toBe("Make the VM visible to the organization first.");
    refuse("cloud_workspace_share_forbidden");
    await click("Bob: Can send");
    expect(alert()).toBe("Only organization admins and the VM's creator can change who it is shared with.");
    refuse("something_new_entirely");
    await click("Bob: Can send");
    expect(alert()).toBe("That did not work. Try again in a moment.");
  });

  it("reads the organization's members afresh on opening, so someone removed since is not offered (#501)", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    expect(mocks.catalog.people.roster).toHaveBeenCalledWith("org-1", { fresh: true });
  });

  it("reads the share list and members again when the server says the person left the organization (#501)", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [share("u-bob")], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    expect(button("Bob: Can send")).toBeTruthy();
    // Bob is removed from the organization while the screen is open: the server revoked his share with it.
    mocks.catalog.api.shares.mockResolvedValue({ shares: [], you: { role: "manager", canApprove: true, canManageShares: true } });
    mocks.catalog.people.roster.mockResolvedValue([{ userId: "u-me", email: "me@example.com", role: "admin" }, { userId: "u-alice", email: "alice@example.com", displayName: "Alice", role: "member" }]);
    mocks.catalog.api.putShare.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "organization_member_not_found" }));
    await click("Bob: View only");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("Bob is no longer a member of this organization.");
    expect(() => button("Bob: View only")).toThrow();
    expect(() => button("Add Bob as view only")).toThrow();
    expect(text()).not.toContain("bob@example.com");
    expect(button("Add Alice as view only")).toBeTruthy();
  });

  it("does not offer owners, admins or the creator, who already have access", async () => {
    world();
    mocks.catalog.workspace = () => item("ws-1", { createdBy: "u-carol" }).workspace;
    mocks.catalog.people.roster.mockResolvedValue([
      { userId: "u-bob", email: "bob@example.com", displayName: "Bob", role: "member" },
      { userId: "u-erin", email: "erin@example.com", displayName: "Erin", role: "admin" },
      { userId: "u-olga", email: "olga@example.com", displayName: "Olga", role: "owner" },
      { userId: "u-carol", email: "carol@example.com", displayName: "Carol", role: "member" },
    ]);
    mocks.catalog.api.shares.mockResolvedValue({ shares: [], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    expect(text()).toContain("bob@example.com");
    for (const email of ["erin@example.com", "olga@example.com", "carol@example.com"]) expect(text()).not.toContain(email);
  });

  it("says why a driver share is refused while a managers-only agent login exists", async () => {
    world();
    mocks.catalog.api.shares.mockResolvedValue({ shares: [share("u-bob", { role: "viewer" })], you: { role: "manager", canApprove: true, canManageShares: true } });
    await show(<CloudSharesScreen />);
    mocks.catalog.api.putShare.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "cloud_workspace_share_credential_restricted" }));
    await click("Bob: Can send");
    const alert = container.querySelector('[role="alert"]')!.textContent;
    expect(alert).toMatch(/agent login that only owners and admins may use/);
    expect(alert).not.toMatch(/Try again in a moment/);
  });

  it("says when the list cannot be read and offers to try again", async () => {
    world();
    mocks.catalog.api.shares.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "cloud_workspace_forbidden" }));
    await show(<CloudSharesScreen />);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("You do not have access to this VM.");
    mocks.catalog.api.shares.mockResolvedValue({ shares: [], you: { role: "viewer", canApprove: false, canManageShares: false } });
    await click("Try again");
    expect(text()).toContain("This VM is not shared with anyone yet.");
  });
});

describe("starting a conversation from the phone (25.10)", () => {
  const sheet = () => container.querySelector('[data-testid="start-sheet"]')?.textContent ?? null;
  const offered = () => (mocks.alert.mock.calls.at(-1)?.[2] as { text: string }[]).map((entry) => entry.text);

  it("an empty running workspace: a manager gets Start a conversation, and New conversation in the •••", async () => {
    world({ role: "manager", tabs: 0, startOffer: "yes" });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("No conversation yet Start one with an agent.");
    await click("Start a conversation");
    expect(sheet()).toBe("conversation||");
    await act(async () => mocks.sheet.onClose());
    await click("VM actions");
    // No tab to add one beside: Add agent tab is not offered.
    expect(offered()).toEqual(["New conversation", "Stop VM", "Delete VM…", "Cancel"]);
  });

  it("closing the sheet keeps what was typed for the next time it opens; starting with it clears it", async () => {
    world({ role: "manager", tabs: 0, startOffer: "yes" });
    await show(<CloudWorkspaceScreen />);
    await click("Start a conversation");
    await act(async () => mocks.sheet.onText("Update the changelog"));
    await act(async () => mocks.sheet.onClose());
    await click("Start a conversation");
    expect(sheet()).toBe("conversation|Update the changelog|");
    await act(async () => mocks.sheet.onStarted({ tabId: "t1", promptNotSent: false, text: "Update the changelog" }));
    await click("VM actions");
    await act(async () => mocks.alert.mock.calls.at(-1)![2][0].onPress());
    expect(sheet()).toBe("conversation||");
  });

  it("a running workspace with a tab offers both, above Stop and Delete", async () => {
    world({ role: "manager", startOffer: "yes" });
    await show(<CloudWorkspaceScreen />);
    await click("VM actions");
    expect(offered()).toEqual(["New conversation", "Add agent tab", "Stop VM", "Delete VM…", "Cancel"]);
    mocks.alert.mock.calls.at(-1)![2][1].onPress();
    await act(async () => undefined);
    expect(sheet()).toBe("tab||");
  });

  it("someone who may not start one is told who can, with no button and nothing new in the •••", async () => {
    world({ role: "driver", tabs: 0, startOffer: "no" });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("No conversation yet Only this VM's creator or an organization owner or admin can start one.");
    expect(() => button("Start a conversation")).toThrow();
    expect(() => button("VM actions")).toThrow();
  });

  it("a runtime too old: the sentence to restart it, no Stop workspace under it until the live check, and the same line in the •••", async () => {
    world({ role: "manager", tabs: 0, startOffer: "old" });
    await show(<CloudWorkspaceScreen />);
    const old = "This VM needs a newer runtime before a phone can start a conversation. Stop it and start it again.";
    expect(text()).toContain(`No conversation yet ${old}`);
    expect(() => button("Start a conversation")).toThrow();
    expect(() => button("Stop VM")).toThrow();
    await click("VM actions");
    expect(mocks.alert.mock.calls.at(-1)![1]).toBe(old);
    expect(offered()).toEqual(["Stop VM", "Delete VM…", "Cancel"]);
  });

  it("a stopped empty workspace: the same sentence and button over the Start bar; it asks first, starts the workspace, and opens the sheet at once", async () => {
    world({ state: "suspended", role: "manager", tabs: 0 });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("No conversation yet Start one with an agent.");
    expect(startBar().textContent).toContain("This VM is stopped");
    await click("Start a conversation");
    expect(mocks.alert).toHaveBeenLastCalledWith("Wake this VM?", "It is stopped. A new conversation starts it, and it is billed to the organization while it runs.", expect.any(Array));
    expect(mocks.catalog.start).not.toHaveBeenCalled();
    await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
    expect(mocks.catalog.start).toHaveBeenCalledWith("org-1", mocks.params.workspaceId);
    expect(sheet()).toBe("conversation||waking");
  });

  it("someone else's stopped empty workspace keeps today's sentence", async () => {
    world({ state: "suspended", role: "viewer", tabs: 0 });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Nothing was said in this VM before it stopped.");
    expect(() => button("Start a conversation")).toThrow();
  });

  it("a tab that is gone: its message not sent, and for a manager New conversation with that message", async () => {
    const { session } = world({ role: "manager", startOffer: "yes", gone: true, events: [], outbox: [{ clientCommandId: "c1", tabId: "t1", kind: "send", text: "Run the tests", state: "rejected", category: "tab-unknown" }] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Not sent: this agent tab is no longer in the VM.");
    await click("New conversation");
    expect(sheet()).toBe("conversation|Run the tests|");
    await act(async () => mocks.sheet.onStarted({ tabId: "t1", promptNotSent: false, text: "Run the tests" }));
    expect(session.cancel).toHaveBeenCalledWith("c1");
    await vi.waitFor(() => expect(session.dismiss).toHaveBeenCalledWith("c1"));
  });

  it("a tab that is gone, for someone who cannot start one, says who can", async () => {
    world({ role: "driver", startOffer: "no", gone: true, events: [], outbox: [{ clientCommandId: "c1", tabId: "t1", kind: "send", text: "Run the tests", state: "rejected", category: "tab-unknown" }] });
    await show(<CloudWorkspaceScreen />);
    expect(text()).toContain("Ask the VM's creator or an organization owner or admin to start a new one.");
    expect(() => button("New conversation")).toThrow();
  });

  it("opens the new tab, and when its first message may not have reached the agent, says so with the message back in the composer", async () => {
    world({ role: "manager", startOffer: "yes", tabs: 2 });
    await show(<CloudWorkspaceScreen />);
    await click("VM actions");
    await act(async () => mocks.alert.mock.calls.at(-1)![2][0].onPress());
    await act(async () => mocks.sheet.onStarted({ tabId: "t2", promptNotSent: true, text: "Fix the login bug" }));
    expect(sheet()).toBeNull();
    expect((container.querySelector("input[placeholder='Message the agent']") as HTMLInputElement).value).toBe("Fix the login bug");
    expect(container.querySelector('[data-testid="prompt-not-sent"]')!.textContent).toBe("The agent started, but the first message may not have reached it.");
  });
});
