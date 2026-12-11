// @vitest-environment jsdom
import { act } from "react";
import { Alert } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CloudWorkspaceScreen from "../app/cloud/[workspaceId]";
import { BYPASS_NOT_FROM_PHONE } from "./cloud/agent-settings";
import { offlineAttachmentSizeGuidance } from "./cloud/outbox";
import { CloudControlsSheet } from "./ui/cloud/CloudControlsSheet";
import { CloudWakeSheet } from "./ui/cloud/CloudWakeSheet";
import { CloudWorkspaceSettingsSheet } from "./ui/cloud/CloudWorkspaceSettingsSheet";
import { workspaceActions } from "./ui/workspace-actions";
import { appearance, stage } from "./ui/testing/kit";

const mocks = vi.hoisted(() => ({
  params: { workspaceId: "ws-1", orgId: "org-1" } as Record<string, string>,
  catalog: null as any,
  push: vi.fn(),
  back: vi.fn(),
  speechListeners: new Map<string, (event: any) => void>(),
  speechStart: vi.fn(),
  speechStop: vi.fn(),
  speechAbort: vi.fn(),
  speechRequestPerms: vi.fn(async () => ({ granted: true })),
  launchImageLibraryAsync: vi.fn(),
  launchCameraAsync: vi.fn(),
  requestCameraPermissionsAsync: vi.fn(async () => ({ granted: true })),
  getDocumentAsync: vi.fn(),
  clipboardHasImage: vi.fn(async () => true),
  clipboardGetImage: vi.fn(async () => ({ data: "data:image/jpeg;base64,aGVsbG8=" })),
}));

vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  const Image = ({ source, accessibilityLabel, testID }: any) => (
    <img data-testid={testID} alt={accessibilityLabel} src={source?.uri ?? ""} />
  );
  const ActivityIndicator = () => <i data-busy="true" />;
  return { ...native, Image, ActivityIndicator };
});
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push, back: mocks.back, replace: vi.fn() }),
  useFocusEffect: () => undefined,
}));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.catalog,
  useCatalogSnapshot: (catalog: any) =>
    catalog?.getSnapshot() ?? { organizations: [], loading: false, error: null, refreshedAt: null, saved: false, titles: {} },
}));
vi.mock("expo-speech-recognition", () => ({
  ExpoSpeechRecognitionModule: {
    start: mocks.speechStart,
    stop: mocks.speechStop,
    abort: mocks.speechAbort,
    requestPermissionsAsync: mocks.speechRequestPerms,
    isRecognitionAvailable: () => true,
  },
  useSpeechRecognitionEvent: (name: string, handler: (event: any) => void) => {
    mocks.speechListeners.set(name, handler);
  },
}));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: mocks.launchImageLibraryAsync,
  launchCameraAsync: mocks.launchCameraAsync,
  requestCameraPermissionsAsync: mocks.requestCameraPermissionsAsync,
}));
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: mocks.getDocumentAsync,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    async base64() {
      return "aGVsbG8=";
    }
  },
}));
vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(),
  hasImageAsync: mocks.clipboardHasImage,
  getImageAsync: mocks.clipboardGetImage,
}));
vi.mock("@mobile/ui/CloudBotQuestions", () => ({ CloudBotQuestions: () => null }));
vi.mock("@mobile/ui/StartAgentSheet", () => ({ StartAgentSheet: () => null }));
vi.mock("@mobile/ui/LaunchProgress", () => ({ LaunchProgress: () => null }));
vi.mock("@mobile/components/SessionChangesModal", () => ({ SessionChangesModal: () => null }));

const page = stage();
const alert = vi.mocked(Alert.alert);
let wsCounter = 0;

function makeProviderSetup() {
  return {
    provider: "box",
    credentialFingerprint: "fp-1",
    currency: "USD",
    pricing: "provider-rate",
    pricingObservedAt: Date.now(),
    sources: [{ id: "ubuntu", kind: "image", label: "Ubuntu" }],
    locations: [{ id: "us-east", label: "US East", placement: "region" }],
    machineClasses: [
      { id: "small", label: "Small", vcpu: 2, memoryMiB: 8192, diskGiB: 40, activeHourlyMicros: 90_000 },
      { id: "medium", label: "Medium", vcpu: 4, memoryMiB: 16384, diskGiB: 80, activeHourlyMicros: 180_000 },
      { id: "large", label: "Large", vcpu: 8, memoryMiB: 32768, diskGiB: 160, activeHourlyMicros: 360_000 },
    ],
    defaults: {
      sourceId: "ubuntu",
      locationId: "us-east",
      machineClassId: "medium",
      idleSuspendMinutes: 30,
      retentionDays: 7,
      networkPolicy: "relay-only" as const,
    },
    allowedIdleSuspendMinutes: [15, 30, 60, 120, 240],
    allowedRetentionDays: [7, 30],
    maxIdleSuspendMinutes: 240,
  };
}

function makeWorld(options: {
  state?: string;
  connection?: string;
  role?: "manager" | "driver" | "viewer" | "none";
  hasTerminal?: boolean;
  hasAgentTerminal?: boolean;
  hasSessionControls?: boolean;
  hasAttachments?: boolean;
  hasFileAttachments?: boolean;
  archivesWorkspaces?: boolean;
  updatesWorkspaceSettings?: boolean;
  listsWorkspaceSnapshots?: boolean;
  tabMode?: string;
  collab?: Record<string, unknown>;
} = {}) {
  const workspaceId = `ws-p632-${++wsCounter}`;
  mocks.params = { workspaceId, orgId: "org-1" };
  const state = options.state ?? "ready";
  const role = options.role ?? "manager";
  const connected = (options.connection ?? (state === "ready" ? "connected" : "suspended")) === "connected";

  const ptyHandlers: { current: any } = { current: null };
  const detachPty = vi.fn();

  const snapshot = {
    connection: { state: options.connection ?? (state === "ready" ? "connected" : "suspended") },
    problem: null,
    collab: {
      available: true,
      userId: "u-me",
      participants: [],
      leases: {
        t1: { tabId: "t1", holderId: "u-me", acquiredAt: Date.now() - 10_000, expiresAt: Date.now() + 240_000 },
      },
      notes: {},
      ...options.collab,
    },
    role,
    checkingAccess: false,
    canApprove: role === "manager",
    hasKey: true,
    interrupts: true,
    hasTerminal: options.hasTerminal ?? connected,
    capabilities: {
      hasFiles: connected,
      hasGit: connected,
      hasTerminal: options.hasTerminal ?? connected,
      hasAgentTerminal: options.hasAgentTerminal ?? connected,
      hasSessionControls: options.hasSessionControls ?? connected,
      hasAttachments: options.hasAttachments ?? connected,
      hasFileAttachments: options.hasFileAttachments ?? false,
    },
    startOffer: "yes" as const,
    tabs: [
      {
        tabId: "t1",
        sessionId: "s1",
        title: "Main",
        status: "idle",
        source: "live" as const,
        pendingPermissions: [],
        followUps: [],
        events: [],
        truncated: false,
        noKey: false,
        continuous: true,
        gone: false,
        settings: {
          agent: "claude",
          model: "claude-opus-4-5",
          effort: "high",
          mode: options.tabMode ?? "auto",
        },
      },
    ],
    outbox: [],
    error: null,
  };

  const session = {
    client: { call: vi.fn(), mutate: vi.fn() },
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
    validateOfflineAttachments: vi.fn((text: string, images: readonly { data: string }[]) =>
      offlineAttachmentSizeGuidance(text, images),
    ),
    startAgents: vi.fn(async () => [
      {
        id: "claude",
        name: "Claude Code",
        models: [
          { id: "claude-opus-4-5", label: "Opus 4.5", efforts: ["low", "medium", "high", "max"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null, alias: true },
          { id: "claude-sonnet-4-5", label: "Sonnet 4.5", efforts: ["low", "medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: false, upgrade: null, description: null },
        ],
        modes: ["plan", "manual", "auto", "acceptEdits"] as const,
        blocked: null,
        detail: "Signed in",
      },
    ]),
    setModel: vi.fn(async () => null),
    setEffort: vi.fn(async () => null),
    setMode: vi.fn(async () => null),
    listTerminals: vi.fn(async () => ({
      epoch: "ep-1",
      terminals: [{ ptyId: "pty-1", number: 1, epoch: "ep-1", pid: 42, cwd: "/workspace", cols: 80, rows: 24, createdAt: 1, offset: 0, exited: false, exitCode: null, control: "you" as const }],
    })),
    subscribeTerminal: vi.fn(async (_target: unknown, handlers: any) => {
      ptyHandlers.current = handlers;
      return { cursor: () => undefined, detach: detachPty };
    }),
    openTerminal: vi.fn(async () => ({
      ptyId: "tab:t1",
      number: 1,
      epoch: "ep-1",
      pid: 42,
      cwd: "/workspace",
      cols: 80,
      rows: 24,
      createdAt: 1,
      offset: 0,
      exited: false,
      exitCode: null,
      control: "you" as const,
      controllerId: "u-me",
    })),
    sendTerminalInput: vi.fn(async () => undefined),
    resizeTerminal: vi.fn(async () => ({ cols: 80, rows: 24 })),
    releaseTerminal: vi.fn(async () => undefined),
    outbox: { isDeciding: () => false },
  };

  const workspace = {
    id: workspaceId,
    orgId: "org-1",
    name: "api-gateway-prod",
    provider: "box",
    state,
    idleSuspendMinutes: 30,
    machineClassId: "medium",
    you: { role, canApprove: role === "manager", canManageShares: role === "manager" },
    repositories: [
      { fullName: "acme/api-gateway", primary: true },
      { fullName: "acme/shared-proto", primary: false },
    ],
    launch: { workBranch: "feat/billing-v2" },
  };

  const api = {
    archivesWorkspaces: vi.fn(() => options.archivesWorkspaces ?? false),
    updatesWorkspaceSettings: vi.fn(() => options.updatesWorkspaceSettings ?? false),
    listsWorkspaceSnapshots: vi.fn(() => options.listsWorkspaceSnapshots ?? false),
    providerSetup: vi.fn(async () => makeProviderSetup()),
    idleSuspend: vi.fn(async () => ({
      workspaceId,
      idleSuspendMinutes: 30,
      allowedIdleSuspendMinutes: [15, 30, 60, 120, 240],
      maxIdleSuspendMinutes: 240,
    })),
    patchWorkspaceSettings: vi.fn(async (_orgId: string, _wsId: string, patch: any) => ({
      workspace: { ...workspace, ...patch },
      operation: null,
    })),
    snapshots: vi.fn(async () => [
      { id: "snap-1", workspaceId, label: "pre-migration-v4", state: "ready", kind: "manual", sizeBytes: 4_509_715_660, createdAt: Date.now() - 2 * 3_600_000 },
      { id: "snap-2", workspaceId, label: "auto-suspend-0814", state: "ready", kind: "auto", sizeBytes: 4_402_341_478, createdAt: Date.now() - 5 * 3_600_000 },
    ]),
    archiveWorkspace: vi.fn(async () => ({
      workspace: { ...workspace, state: "archived" },
      operation: { id: "op-arch", workspaceId, type: "lifecycle", action: "archive", state: "queued", stage: "queued", cancelable: false, createdAt: 1, updatedAt: 1 },
    })),
    unarchiveWorkspace: vi.fn(async () => ({
      workspace: { ...workspace, state: "suspended" },
      operation: { id: "op-unarch", workspaceId, type: "lifecycle", action: "unarchive", state: "queued", stage: "queued", cancelable: false, createdAt: 1, updatedAt: 1 },
    })),
    providers: vi.fn(async () => []),
  };

  const item = { workspace, latestOperation: null };
  mocks.catalog = {
    api,
    getSnapshot: () => ({
      organizations: [{ organization: { orgId: "org-1", name: "Acme Engineering", role: "admin" }, workspaces: [item], error: null, loaded: true }],
      loading: false,
      error: null,
      refreshedAt: 1,
      saved: false,
      titles: {},
    }),
    access: () => (role === "none" ? "not-shared" : "ok"),
    retain: vi.fn(() => () => undefined),
    watch: vi.fn(() => () => undefined),
    opened: () => session,
    workspace: () => workspace,
    start: vi.fn(async () => "started"),
    stop: vi.fn(async () => undefined),
    adopt: vi.fn(),
    refresh: vi.fn(async () => undefined),
    people: {
      subscribe: () => () => undefined,
      getVersion: () => 1,
      name: (id: string | null | undefined) => (id === "u-alice" ? "Alice" : "Me"),
      roster: vi.fn(async () => []),
    },
  };

  return { session, snapshot, workspace, item, api, ptyHandlers, detachPty };
}

beforeEach(() => {
  appearance.scheme = "dark";
  alert.mockReset();
  mocks.push.mockReset();
  mocks.back.mockReset();
  mocks.speechListeners.clear();
  mocks.speechStart.mockReset();
  mocks.speechStop.mockReset();
  mocks.speechAbort.mockReset();
  mocks.speechRequestPerms.mockReset().mockResolvedValue({ granted: true });
  mocks.launchImageLibraryAsync.mockReset();
  mocks.launchCameraAsync.mockReset();
  mocks.requestCameraPermissionsAsync.mockReset().mockResolvedValue({ granted: true });
  mocks.getDocumentAsync.mockReset();
  mocks.clipboardHasImage.mockReset().mockResolvedValue(true);
  mocks.clipboardGetImage.mockReset().mockResolvedValue({ data: "data:image/jpeg;base64,aGVsbG8=" });
});

afterEach(() => {
  appearance.scheme = "dark";
});

describe("PRO-632 Cloud Composer Parity (32.01)", () => {
  it("supports Photo Library, Take Photo (launchCameraAsync), Choose File, and Paste Image attachments and sends them live", async () => {
    const { session } = makeWorld({ hasAttachments: true });
    mocks.launchImageLibraryAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [{ assetId: "lib-1", uri: "file:///lib.jpg", fileName: "trace.png", mimeType: "image/png", base64: "cGhvdG8=" }],
    });
    mocks.launchCameraAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: "file:///cam.jpg", fileName: "snap.jpg", mimeType: "image/jpeg", base64: "Y2FtZXJh" }],
    });
    mocks.getDocumentAsync.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: "file:///diagram.png", name: "diagram.png", mimeType: "image/png", size: 8, base64: "ZGlhZ3JhbQ==" }],
    });

    await page.show(<CloudWorkspaceScreen />);
    await page.press(page.byId("cloud-attach-button"));
    expect(page.byId("cloud-attachment-sources")).not.toBeNull();

    // Photo Library
    await page.press(page.byId("cloud-attach-photos"));
    expect(mocks.launchImageLibraryAsync).toHaveBeenCalledTimes(1);
    expect(page.byId("cloud-attachments-preview")!.textContent).toContain("1 / 8 attached");

    // Take Photo via launchCameraAsync
    await page.press(page.byId("cloud-attach-button"));
    await page.press(page.byId("cloud-attach-camera"));
    expect(mocks.launchCameraAsync).toHaveBeenCalledTimes(1);
    expect(page.byId("cloud-attachments-preview")!.textContent).toContain("2 / 8 attached");

    // Choose File
    await page.press(page.byId("cloud-attach-button"));
    await page.press(page.byId("cloud-attach-files"));
    expect(mocks.getDocumentAsync).toHaveBeenCalledTimes(1);
    expect(page.byId("cloud-attachments-preview")!.textContent).toContain("3 / 8 attached");

    // Paste Image
    await page.press(page.byId("cloud-attach-button"));
    await page.press(page.byId("cloud-attach-paste"));
    expect(mocks.clipboardGetImage).toHaveBeenCalledTimes(1);
    expect(page.byId("cloud-attachments-preview")!.textContent).toContain("4 / 8 attached");

    // Send live with attachments
    const input = page.container.querySelector("input")!;
    await page.type(input, "Check these screenshots");
    await page.press(page.byLabel("Send"));
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledWith(
      "t1",
      "Check these screenshots",
      expect.objectContaining({
        images: expect.arrayContaining([
          expect.objectContaining({ mediaType: "image/jpeg", data: "cGhvdG8=" }),
          expect.objectContaining({ mediaType: "image/jpeg", data: "Y2FtZXJh" }),
          expect.objectContaining({ mediaType: "image/png", data: "ZGlhZ3JhbQ==" }),
          expect.objectContaining({ mediaType: "image/jpeg", data: "aGVsbG8=" }),
        ]),
      }),
    );
  });

  it("validates attachments when stopped via validateOfflineAttachments and shows 64 KB offline mailbox guidance without passively waking", async () => {
    const { session } = makeWorld({ state: "suspended", connection: "suspended", role: "driver" });
    await page.show(<CloudWorkspaceScreen />);
    await page.press(page.byId("cloud-attach-button"));
    await page.press(page.byId("cloud-attach-paste"));

    expect(session.validateOfflineAttachments).toHaveBeenCalled();
    const banner = page.byId("cloud-offline-mailbox-guidance");
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain("64 KB");
    expect(mocks.catalog.start).not.toHaveBeenCalled();

    // Trying to send while stopped with attachments does not passively wake or send
    await page.press(page.byLabel("Send"));
    expect(session.send).not.toHaveBeenCalled();
    expect(mocks.catalog.start).not.toHaveBeenCalled();
    expect(page.byId("cloud-attachment-error")!.textContent).toContain("64 KB");

    // Tapping "Start workspace…" opens CloudWakeSheet explicitly
    await page.press(page.byId("cloud-offline-wake-action"));
    expect(page.byId("cloud-wake-sheet")).not.toBeNull();
    expect(mocks.catalog.start).not.toHaveBeenCalled();
  });

  it("wires OS Speech-to-Text Dictation (useDictation + Waveform) with keep and cancel flows", async () => {
    makeWorld();
    await page.show(<CloudWorkspaceScreen />);

    const input = page.container.querySelector("input") as HTMLInputElement;
    await page.type(input, "Existing");
    await page.press(page.byId("cloud-dictate-button"));
    expect(mocks.speechRequestPerms).toHaveBeenCalledTimes(1);
    expect(mocks.speechStart).toHaveBeenCalledTimes(1);
    expect(page.byId("cloud-dictation-bar")).not.toBeNull();
    expect(page.byLabel("Listening")).not.toBeNull();

    // Receive speech recognition transcript
    await act(async () => {
      mocks.speechListeners.get("result")?.({ results: [{ transcript: "check the index" }], isFinal: true });
    });
    expect((page.container.querySelector("input") as HTMLInputElement).value).toBe("Existing check the index");

    // Cancel dictation restores prior draft
    await page.press(page.byId("cloud-dictation-cancel"));
    expect(mocks.speechAbort).toHaveBeenCalled();
    expect((page.container.querySelector("input") as HTMLInputElement).value).toBe("Existing");

    // Dictate again and Stop keeps dictated text
    await page.press(page.byId("cloud-dictate-button"));
    await act(async () => {
      mocks.speechListeners.get("result")?.({ results: [{ transcript: "run tests" }], isFinal: true });
    });
    await page.press(page.byId("cloud-dictation-stop"));
    expect(mocks.speechStop).toHaveBeenCalled();
    expect((page.container.querySelector("input") as HTMLInputElement).value).toBe("Existing run tests");
  });

  it("gates Model/Effort/Permission Mode controls on hasSessionControls + driver/manager and enforces non-Bypass policy", async () => {
    const { session } = makeWorld({ hasSessionControls: true, role: "manager" });
    await page.show(<CloudWorkspaceScreen />);

    expect(page.byId("cloud-controls-model-chip")).not.toBeNull();
    expect(page.byId("cloud-controls-mode-chip")).not.toBeNull();

    await page.press(page.byId("cloud-controls-model-chip"));
    expect(page.byId("cloud-controls-sheet")).not.toBeNull();
    expect(page.byId("cloud-bypass-disabled-callout")!.textContent).toContain(BYPASS_NOT_FROM_PHONE);
    expect(page.byId("cloud-bypass-disabled-callout")!.textContent).toContain("Desktop only");
    expect(page.byId("cloud-mode-bypassPermissions")).toBeNull();

    // Switch model, effort, and non-Bypass mode
    await page.press(page.byId("cloud-model-claude-sonnet-4-5"));
    expect(session.setModel).toHaveBeenCalledWith("t1", "claude-sonnet-4-5");

    await page.press(page.byId("cloud-effort-medium"));
    expect(session.setEffort).toHaveBeenCalledWith("t1", "medium");

    await page.press(page.byId("cloud-mode-plan"));
    expect(session.setMode).toHaveBeenCalledWith("t1", "plan");

    // Older runtime without session/4 hides controls
    makeWorld({ hasSessionControls: false, role: "manager" });
    await page.show(<CloudWorkspaceScreen />);
    expect(page.byId("cloud-controls-model-chip")).toBeNull();

    // Viewer never sees controls even if capability exists
    makeWorld({ hasSessionControls: true, role: "viewer" });
    await page.show(<CloudWorkspaceScreen />);
    expect(page.byId("cloud-controls-model-chip")).toBeNull();
  });
});

describe("PRO-632 Cloud Chat <-> Terminal & Wake Confirmation (32.02)", () => {
  it("gates Chat <-> Terminal toggle on live && !unshared && snapshot.hasTerminal and mounts CloudTerminalPane with sticky keys + Release", async () => {
    const { session, ptyHandlers } = makeWorld({ hasTerminal: true, hasAgentTerminal: true, role: "manager" });
    await page.show(<CloudWorkspaceScreen />);

    expect(page.byId("cloud-view-toggle")).not.toBeNull();
    await page.press(page.byId("cloud-view-terminal"));

    expect(page.byId("cloud-terminal-pane")).not.toBeNull();
    expect(session.subscribeTerminal).toHaveBeenCalledTimes(1);
    expect(session.openTerminal).toHaveBeenCalledTimes(1);
    expect(page.byId("cloud-terminal-lease-bar")!.textContent).toContain("Cloud");
    expect(page.byId("cloud-terminal-lease-bar")!.textContent).toContain("You are driving");

    // Feed live PTY output
    await act(async () => {
      ptyHandlers.current?.onData(new TextEncoder().encode("cargo test ok\r\n"), 0, false, { cols: 80, rows: 24 });
    });

    // Sticky Ctrl + 'c' sends ETX (\x03)
    await page.press(page.byLabel("Control"));
    const termInput = page.byId("cloud-terminal-input") as HTMLInputElement;
    await page.type(termInput, "c");
    expect(session.sendTerminalInput).toHaveBeenCalledWith({ tabId: "t1" }, "\x03");

    // Release button releases The Wheel via session.releaseTerminal(target, null)
    await page.press(page.byId("cloud-terminal-release"));
    expect(session.releaseTerminal).toHaveBeenCalledWith({ tabId: "t1" }, null);

    // Hidden when runtime lacks pty/1
    makeWorld({ hasTerminal: false });
    await page.show(<CloudWorkspaceScreen />);
    expect(page.byId("cloud-view-toggle")).toBeNull();
  });

  it("keeps CloudTerminalPane read-only for viewers without calling openTerminal or sendTerminalInput", async () => {
    const { session } = makeWorld({ hasTerminal: true, hasAgentTerminal: true, role: "viewer" });
    await page.show(<CloudWorkspaceScreen />);
    await page.press(page.byId("cloud-view-terminal"));

    expect(page.byId("cloud-terminal-pane")).not.toBeNull();
    expect(session.subscribeTerminal).toHaveBeenCalledTimes(1);
    expect(session.openTerminal).not.toHaveBeenCalled();
    expect(page.byId("cloud-terminal-lease-bar")!.textContent).toContain("View only");
    expect(page.byId("cloud-terminal-release")).toBeNull();
  });

  it("opens CloudWakeSheet with hourly rate & auto-stop confirmation when tapping Terminal on a stopped workspace without passive wake", async () => {
    const { session } = makeWorld({ state: "suspended", connection: "suspended", role: "manager" });
    await page.show(<CloudWorkspaceScreen />);

    expect(page.byId("cloud-view-toggle")).toBeNull();
    expect(page.byId("cloud-stopped-terminal-button")).not.toBeNull();
    expect(mocks.catalog.start).not.toHaveBeenCalled();

    await page.press(page.byId("cloud-stopped-terminal-button"));
    const sheet = page.byId("cloud-wake-sheet");
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain("Start this workspace?");
    expect(sheet!.textContent).toContain("Acme Engineering");
    expect(page.byId("cloud-wake-hourly-rate")!.textContent).toContain("$0.180 / hr");
    expect(page.byId("cloud-wake-autostop")!.textContent).toContain("30 minutes");
    expect(mocks.catalog.start).not.toHaveBeenCalled();
    expect(session.openTerminal).not.toHaveBeenCalled();

    // Stay offline closes without waking
    await page.press(page.byId("cloud-wake-cancel"));
    expect(page.byId("cloud-wake-sheet")).toBeNull();
    expect(mocks.catalog.start).not.toHaveBeenCalled();

    // Re-open and confirm wake
    await page.press(page.byId("cloud-stopped-terminal-button"));
    await page.press(page.byId("cloud-wake-confirm"));
    expect(mocks.catalog.start).toHaveBeenCalledWith("org-1", mocks.params.workspaceId);
  });
});

describe("PRO-632 Workspace Settings, Snapshots & Archive/Unarchive (32.03)", () => {
  it("gates Workspace settings and Archive/Unarchive in workspaceActions by manager role and server capabilities", () => {
    const { item, api } = makeWorld({
      role: "manager",
      archivesWorkspaces: true,
      updatesWorkspaceSettings: true,
      listsWorkspaceSnapshots: true,
    });
    const openDelete = vi.fn();
    const openSettings = vi.fn();
    const actions = workspaceActions({ catalog: mocks.catalog, item, openDelete, openSettings });
    expect(actions.map((a) => a.label)).toEqual([
      "Workspace settings",
      "Stop workspace",
      "Archive workspace",
      "Delete workspace…",
    ]);

    // Triggering Archive confirms via Alert before calling API
    actions.find((a) => a.name === "archive")!.run();
    expect(api.archiveWorkspace).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
    const buttons = alert.mock.calls[0][2]!;
    buttons.find((b) => b.text === "Archive")!.onPress?.();
    expect(api.archiveWorkspace).toHaveBeenCalledWith("org-1", item.workspace.id);

    // Archived workspace offers Unarchive workspace instead of Archive
    const archivedItem = { ...item, workspace: { ...item.workspace, state: "archived" } };
    const archivedActions = workspaceActions({ catalog: mocks.catalog, item: archivedItem, openDelete, openSettings });
    expect(archivedActions.map((a) => a.label)).toContain("Unarchive workspace");
    expect(archivedActions.map((a) => a.label)).not.toContain("Archive workspace");

    // Non-managers get no actions
    const driverItem = { ...item, workspace: { ...item.workspace, you: { role: "driver" as const, canApprove: false } } };
    expect(workspaceActions({ catalog: mocks.catalog, item: driverItem, openDelete, openSettings })).toEqual([]);

    // Older server without capability flags omits settings and archive
    api.archivesWorkspaces.mockReturnValue(false);
    api.updatesWorkspaceSettings.mockReturnValue(false);
    api.listsWorkspaceSnapshots.mockReturnValue(false);
    const legacyActions = workspaceActions({ catalog: mocks.catalog, item, openDelete, openSettings });
    expect(legacyActions.map((a) => a.label)).toEqual(["Stop workspace", "Delete workspace…"]);
  });

  it("renders CloudWorkspaceSettingsSheet with idle timeout, machine size price impact preview, repos, snapshots, and archive confirmation", async () => {
    const { workspace, api } = makeWorld({
      role: "manager",
      archivesWorkspaces: true,
      updatesWorkspaceSettings: true,
      listsWorkspaceSnapshots: true,
    });

    await page.show(
      <CloudWorkspaceSettingsSheet
        visible
        catalog={mocks.catalog}
        workspace={workspace}
        organizationName="Acme Engineering"
        onClose={vi.fn()}
      />,
    );

    expect(page.byId("cloud-settings-sheet")).not.toBeNull();
    expect(page.byId("settings-idle-value")!.textContent).toBe("30 min");
    expect(page.byId("settings-repos-section")!.textContent).toContain("acme/api-gateway");
    expect(page.byId("settings-repos-section")!.textContent).toContain("acme/shared-proto");
    expect(page.byId("settings-snapshots-section")!.textContent).toContain("pre-migration-v4");
    expect(page.byId("settings-snapshots-section")!.textContent).toContain("auto-suspend-0814");

    // Pick 1h idle timeout and Large machine class -> live price impact preview (+$0.180/hr)
    await page.press(page.byId("settings-idle-60"));
    await page.press(page.byId("settings-size-large"));
    expect(page.byId("settings-price-impact")).not.toBeNull();
    expect(page.byId("settings-price-delta")!.textContent).toBe("+$0.180/hr");

    // Save settings calls patchWorkspaceSettings with confirmProviderSpend
    await page.press(page.byId("settings-save-button"));
    expect(api.patchWorkspaceSettings).toHaveBeenCalledWith("org-1", workspace.id, {
      idleSuspendMinutes: 60,
      machineClassId: "large",
      confirmProviderSpend: true,
    });

    // Archive button confirms before calling archiveWorkspace
    await page.press(page.byId("settings-archive-button"));
    expect(alert).toHaveBeenCalledTimes(1);
    expect(api.archiveWorkspace).not.toHaveBeenCalled();
    await act(async () => {
      alert.mock.calls[0][2]!.find((b) => b.text === "Archive")!.onPress?.();
    });
    expect(api.archiveWorkspace).toHaveBeenCalledWith("org-1", workspace.id);
  });

  it("adapts CloudControlsSheet, CloudWakeSheet, and CloudWorkspaceSettingsSheet across Dark and Light Den themes", async () => {
    const { session, snapshot, workspace } = makeWorld({
      archivesWorkspaces: true,
      updatesWorkspaceSettings: true,
      listsWorkspaceSnapshots: true,
    });

    appearance.scheme = "dark";
    await page.show(
      <CloudControlsSheet visible session={session as any} tab={snapshot.tabs[0] as any} connected canEdit onClose={vi.fn()} />,
    );
    const controlsDarkBg = page.styleOf(page.byId("cloud-controls-sheet")).backgroundColor;
    appearance.scheme = "light";
    await page.show(
      <CloudControlsSheet visible session={session as any} tab={snapshot.tabs[0] as any} connected canEdit onClose={vi.fn()} />,
    );
    expect(page.styleOf(page.byId("cloud-controls-sheet")).backgroundColor).not.toBe(controlsDarkBg);

    appearance.scheme = "dark";
    await page.show(
      <CloudWakeSheet
        visible
        catalog={mocks.catalog}
        workspace={workspace}
        organizationName="Acme Engineering"
        actionLabel="Open live terminal"
        confirmLabel="Start workspace & open terminal"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const wakeDarkBg = page.styleOf(page.byId("cloud-wake-sheet")).backgroundColor;
    appearance.scheme = "light";
    await page.show(
      <CloudWakeSheet
        visible
        catalog={mocks.catalog}
        workspace={workspace}
        organizationName="Acme Engineering"
        actionLabel="Open live terminal"
        confirmLabel="Start workspace & open terminal"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(page.styleOf(page.byId("cloud-wake-sheet")).backgroundColor).not.toBe(wakeDarkBg);

    appearance.scheme = "dark";
    await page.show(
      <CloudWorkspaceSettingsSheet
        visible
        catalog={mocks.catalog}
        workspace={workspace}
        organizationName="Acme Engineering"
        onClose={vi.fn()}
      />,
    );
    const settingsDarkBg = page.styleOf(page.byId("cloud-settings-sheet")).backgroundColor;
    appearance.scheme = "light";
    await page.show(
      <CloudWorkspaceSettingsSheet
        visible
        catalog={mocks.catalog}
        workspace={workspace}
        organizationName="Acme Engineering"
        onClose={vi.fn()}
      />,
    );
    expect(page.styleOf(page.byId("cloud-settings-sheet")).backgroundColor).not.toBe(settingsDarkBg);
  });
});
