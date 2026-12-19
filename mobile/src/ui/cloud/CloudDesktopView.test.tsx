// @vitest-environment jsdom
import { Buffer } from "buffer";
import { act, forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomWebViewProps, DomWebViewRef } from "@expo/dom-webview";
import type { WorkspaceConnectionState, WorkspaceNotification } from "@terminalx/portable/workspace";
import CloudWorkspaceScreen from "../../../app/cloud/[workspaceId]";
import type { CloudWorkspaceSession, CloudWorkspaceSnapshot } from "@mobile/cloud/workspace";
import { stage } from "@mobile/ui/testing/kit";
import {
  CloudDesktopView,
  nextZoomStep,
  resetDesktopHtmlCacheForTests,
  resolveAdaptiveQuality,
  setDomWebViewForTests,
} from "./CloudDesktopView";

const mocks = vi.hoisted(() => ({
  params: { workspaceId: "ws-desktop-1", orgId: "org-1" } as Record<string, string>,
  catalog: null as any,
  injected: [] as string[],
  onMessage: null as ((event: { nativeEvent: { data: string } }) => void) | null,
  clipboardText: "hello from phone",
  clipboardSet: vi.fn(async () => undefined),
}));

vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  const ActivityIndicator = () => <i data-busy="true" />;
  return { ...native, ActivityIndicator };
});
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useFocusEffect: () => undefined,
}));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.catalog,
  useCatalogSnapshot: (catalog: any) =>
    catalog?.getSnapshot() ?? { organizations: [], loading: false, error: null, refreshedAt: null, saved: false, titles: {} },
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  File: class {
    uri: string;
    constructor(_base: unknown, name: string) {
      this.uri = `file:///cache/${name}`;
    }
    async write(_content: string) {
      return undefined;
    }
  },
}));
vi.mock("expo-clipboard", () => ({
  getStringAsync: vi.fn(async () => mocks.clipboardText),
  setStringAsync: mocks.clipboardSet,
}));
vi.mock("@mobile/ui/CloudBotQuestions", () => ({ CloudBotQuestions: () => null }));
vi.mock("@mobile/ui/StartAgentSheet", () => ({ StartAgentSheet: () => null }));
vi.mock("@mobile/ui/LaunchProgress", () => ({ LaunchProgress: () => null }));
vi.mock("@mobile/components/SessionChangesModal", () => ({ SessionChangesModal: () => null }));

const FakeDomWebView = forwardRef<DomWebViewRef, DomWebViewProps>(function FakeDomWebView(props, ref) {
  mocks.onMessage = props.onMessage as ((event: { nativeEvent: { data: string } }) => void) | null;
  useImperativeHandle(
    ref,
    () => ({
      scrollTo: () => undefined,
      reload: () => undefined,
      injectJavaScript: (script: string) => {
        mocks.injected.push(script);
      },
    }),
    [],
  );
  return <div data-testid={props.testID} data-uri={props.source?.uri ?? ""} />;
});

const page = stage();

function makeSessionAndSnapshot(options: {
  role?: "manager" | "driver" | "viewer";
  hasDesktop?: boolean;
  hasTerminal?: boolean;
  openImpl?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
} = {}) {
  const connection: WorkspaceConnectionState = {
    state: "connected",
    runtimeGeneration: 1,
    runtimeEpoch: "ep-1",
    runtimeVersion: "0.3.0",
    capabilities: [
      ...(options.hasTerminal !== false ? ["pty/1"] : []),
      ...(options.hasDesktop !== false ? ["cloud-desktop/1"] : []),
    ],
    authority: "participate",
  };
  const notifyListeners = new Set<(event: WorkspaceNotification) => void>();
  const stateListeners = new Set<(state: WorkspaceConnectionState) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (options.openImpl) return options.openImpl(method, params);
    if (method === "desktop.open") {
      return { streamId: "desktop-1", window: 65536, maxWriteBytes: 32768 };
    }
    if (method === "desktop.takeControl") {
      return { browser: "on", driving: { agent: "Claude Code", tabTitle: "App", action: null, actions: 3, held: true } };
    }
    if (method === "desktop.handBack") {
      return { browser: "on", driving: { agent: "Claude Code", tabTitle: "App", action: "Navigating", actions: 3, held: false } };
    }
    return {};
  });

  const snapshot: CloudWorkspaceSnapshot = {
    connection,
    collab: { available: true, userId: "u-1", participants: [], leases: {}, notes: {} },
    problem: null,
    role: options.role ?? "manager",
    checkingAccess: false,
    canApprove: true,
    hasKey: true,
    interrupts: true,
    hasTerminal: options.hasTerminal !== false,
    hasDesktop: options.hasDesktop !== false,
    capabilities: {
      hasFiles: true,
      hasGit: true,
      hasTerminal: options.hasTerminal !== false,
      hasAgentTerminal: false,
      hasDesktop: options.hasDesktop !== false,
      hasSessionControls: true,
      hasAttachments: true,
      hasFileAttachments: true,
    },
    startOffer: "yes",
    tabs: [
      {
        tabId: "t1",
        sessionId: "s1",
        title: "Main",
        status: "idle",
        source: "live",
        pendingPermissions: [],
        followUps: [],
        events: [],
        truncated: false,
        noKey: false,
        continuous: true,
        gone: false,
        settings: null,
      },
    ],
    outbox: [],
    error: null,
  };

  const session = {
    client: {
      connection,
      call,
      onNotification: (listener: (event: WorkspaceNotification) => void) => {
        notifyListeners.add(listener);
        return () => notifyListeners.delete(listener);
      },
      onState: (listener: (state: WorkspaceConnectionState) => void) => {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
    },
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    view: () => () => undefined,
    reconnect: vi.fn(),
    canSignInAntigravity: () => false,
  } as unknown as CloudWorkspaceSession;

  return {
    session,
    snapshot,
    call,
    emit(event: WorkspaceNotification) {
      for (const listener of [...notifyListeners]) listener(event);
    },
  };
}

function sendFromWebView(payload: unknown) {
  mocks.onMessage?.({ nativeEvent: { data: JSON.stringify(payload) } });
}

describe("CloudDesktopView & workspace Desktop icon", () => {
  beforeEach(() => {
    mocks.injected = [];
    mocks.onMessage = null;
    mocks.clipboardSet.mockClear();
    resetDesktopHtmlCacheForTests();
    setDomWebViewForTests(FakeDomWebView);
  });

  afterEach(() => {
    setDomWebViewForTests(undefined);
  });

  it("computes adaptive quality and zoom steps accurately", () => {
    expect(resolveAdaptiveQuality("auto", null)).toBe("balanced");
    expect(resolveAdaptiveQuality("auto", 45)).toBe("sharp");
    expect(resolveAdaptiveQuality("auto", 120)).toBe("balanced");
    expect(resolveAdaptiveQuality("auto", 260)).toBe("low");
    expect(resolveAdaptiveQuality("sharp", 300)).toBe("sharp");

    expect(nextZoomStep(1, "in")).toBe(1.25);
    expect(nextZoomStep(1.25, "in")).toBe(1.5);
    expect(nextZoomStep(1.5, "out")).toBe(1.25);
    expect(nextZoomStep(1, "out")).toBe(1);
  });

  it("streams RFB frames, supports zoom, quality, hotkeys (Esc, Win/Cmd, sticky modifiers, Fn), and agent handoff", async () => {
    const { session, snapshot, call, emit } = makeSessionAndSnapshot({ role: "manager" });
    await page.show(<CloudDesktopView session={session} snapshot={snapshot} live workspaceName="Demo VM" />);

    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("desktop.open", { control: true }));
    await vi.waitFor(() => expect(page.byId("cloud-desktop-webview")).toBeTruthy());

    // WebView reports ready -> triggers RFB start
    await act(async () => {
      sendFromWebView({ t: "ready" });
      sendFromWebView({ t: "connect" });
    });
    expect(mocks.injected.some((s) => s.includes('"cmd":"start"'))).toBe(true);

    // Inbound desktop.data frame gets batched into __txDesktopIn
    const frameB64 = Buffer.from("RFB 003.008\n").toString("base64");
    await act(async () => {
      emit({ event: "desktop.data", params: { streamId: "desktop-1", data: frameB64 } });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mocks.injected.some((s) => s.includes("__txDesktopIn") && s.includes(frameB64))).toBe(true);

    // Outbound message from WebView writes through desktop.write
    const outB64 = Buffer.from("client-rfb").toString("base64");
    await act(async () => {
      sendFromWebView({ t: "w", d: outB64 });
    });
    expect(call).toHaveBeenCalledWith("desktop.write", { streamId: "desktop-1", data: outB64 });

    // Zoom in -> 125% and reveals Pan button; reset returns to Fit
    const zoomIn = page.byId("cloud-desktop-zoom-in")!;
    await act(async () => { zoomIn.click(); });
    expect(page.byId("cloud-desktop-zoom-reset")?.textContent).toBe("125%");
    expect(page.byId("cloud-desktop-pan")).toBeTruthy();
    expect(mocks.injected.some((s) => s.includes('"zoom":1.25'))).toBe(true);

    // Quality menu -> pick Sharp
    const qualityBtn = page.byId("cloud-desktop-quality")!;
    await act(async () => { qualityBtn.click(); });
    const sharpBtn = page.byId("cloud-desktop-quality-sharp")!;
    expect(sharpBtn).toBeTruthy();
    await act(async () => { sharpBtn.click(); });
    expect(mocks.injected.some((s) => s.includes('"quality":"sharp"'))).toBe(true);

    // Hotkeys: Escape, Windows/Command (super), sticky Ctrl modifier, Paste, and expanded drawer F1-F12
    await act(async () => {
      page.byId("cloud-desktop-key-escape")!.click();
      page.byId("cloud-desktop-key-super")!.click();
      page.byId("cloud-desktop-mod-ctrl")!.click();
    });
    expect(mocks.injected.some((s) => s.includes('"key":"escape"'))).toBe(true);
    expect(mocks.injected.some((s) => s.includes('"key":"super"'))).toBe(true);
    expect(mocks.injected.some((s) => s.includes('"cmd":"setModifier","key":"ctrl","down":true'))).toBe(true);
    expect(page.byId("cloud-desktop-release-mods")).toBeTruthy();

    await act(async () => {
      page.byId("cloud-desktop-paste")!.click();
      await Promise.resolve();
    });
    expect(mocks.injected.some((s) => s.includes('"cmd":"pasteText","text":"hello from phone"'))).toBe(true);

    // Expand keyboard drawer and open F1-F12 row
    await act(async () => {
      page.byId("cloud-desktop-drawer-toggle")!.click();
    });
    expect(page.byId("cloud-desktop-keyboard-drawer")).toBeTruthy();
    await act(async () => {
      page.byId("cloud-desktop-fn-toggle")!.click();
    });
    expect(page.byId("cloud-desktop-key-f5")).toBeTruthy();
    await act(async () => {
      page.byId("cloud-desktop-key-f5")!.click();
    });
    expect(mocks.injected.some((s) => s.includes('"key":"f5"'))).toBe(true);

    // Agent driving notification + Take control / Hand back
    await act(async () => {
      emit({
        event: "desktop.agent",
        params: {
          browser: "on",
          driving: { agent: "Claude Code", tabTitle: "App", action: "Clicking button", actions: 3, held: false },
        },
      });
    });
    expect(page.byId("cloud-desktop-agent-banner")?.textContent).toContain("Claude Code is driving");
    const handoffBtn = page.byId("cloud-desktop-agent-handoff")!;
    await act(async () => { handoffBtn.click(); });
    expect(call).toHaveBeenCalledWith("desktop.takeControl", {});
    expect(page.byId("cloud-desktop-agent-banner")?.textContent).toContain("You have control");
  });

  it("falls back to watch-only when desktop.open with control is forbidden", async () => {
    const { session, snapshot, call } = makeSessionAndSnapshot({
      role: "driver",
      openImpl: async (method, params) => {
        if (method === "desktop.open" && params.control === true) {
          throw Object.assign(new Error("forbidden"), { code: "forbidden" });
        }
        if (method === "desktop.open") {
          return { streamId: "desktop-watch", window: 65536, maxWriteBytes: 32768 };
        }
        return {};
      },
    });

    await page.show(<CloudDesktopView session={session} snapshot={snapshot} live />);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("desktop.open", { control: false }));
    expect(page.byId("cloud-desktop-watch-banner")).toBeTruthy();
  });

  it("renders Desktop icon tab beside Term on CloudWorkspaceScreen when cloud-desktop/1 is granted", async () => {
    const { session, snapshot } = makeSessionAndSnapshot({ role: "manager", hasDesktop: true, hasTerminal: true });
    const listed = {
      id: "ws-desktop-1",
      name: "Demo Cloud",
      state: "ready",
      you: { role: "manager" },
    };
    mocks.catalog = {
      getSnapshot: () => ({
        organizations: [{ organization: { orgId: "org-1", name: "Org" }, workspaces: [{ workspace: listed, latestOperation: null }] }],
        loading: false,
        error: null,
        refreshedAt: Date.now(),
        saved: false,
        titles: {},
      }),
      access: () => "ok",
      retain: () => () => undefined,
      watch: () => () => undefined,
      opened: () => session,
      workspace: () => listed,
      refresh: vi.fn(async () => undefined),
      people: {
        subscribe: () => () => undefined,
        getVersion: () => 0,
        name: () => "User",
        roster: vi.fn(async () => undefined),
      },
    };
    // Ensure snapshot is returned from session
    expect(snapshot.hasDesktop).toBe(true);

    await page.show(<CloudWorkspaceScreen />);
    const termTab = page.byId("cloud-view-terminal")!;
    const desktopTab = page.byId("cloud-view-desktop")!;
    expect(termTab).toBeTruthy();
    expect(desktopTab).toBeTruthy();

    await act(async () => {
      desktopTab.click();
    });
    expect(page.byId("cloud-desktop-view")).toBeTruthy();
  });
});
