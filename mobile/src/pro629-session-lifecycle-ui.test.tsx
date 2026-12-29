// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import type { NewSessionOptions, SessionDeletePreflight, SessionSummary } from "@mobile/data/host-api";
import { themePalette } from "@mobile/ui/theme";

const mocks = vi.hoisted(() => ({
  app: {} as any,
  theme: { name: "Den" as const, palette: {} as any },
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
  alert: vi.fn(),
  uuids: 0,
  clipboardImage: null as string | null,
  speechListeners: new Map<string, Set<(event: any) => void>>(),
  speechStart: vi.fn(),
  speechStop: vi.fn(),
  speechAbort: vi.fn(),
  speechPermissionGranted: true,
}));

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => null,
  useCatalogSnapshot: () => ({ organizations: [], loading: false, error: null, refreshedAt: null, saved: false, titles: {}, deletesOrganizations: false }),
}));
vi.mock("@mobile/ui/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mobile/ui/theme")>();
  return {
    ...actual,
    useTheme: () => ({ palette: mocks.theme.palette, name: mocks.theme.name, setName: vi.fn() }),
  };
});
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
  useRouter: () => ({ push: mocks.push, replace: mocks.replace, navigate: mocks.navigate, dismissTo: vi.fn() }),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => `draft-${++mocks.uuids}` }));
vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(),
  hasImageAsync: async () => mocks.clipboardImage !== null,
  getImageAsync: async () =>
    mocks.clipboardImage === null
      ? null
      : { data: `data:image/jpeg;base64,${mocks.clipboardImage}`, size: { width: 100, height: 100 } },
}));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: vi.fn(),
  launchCameraAsync: vi.fn(),
  requestCameraPermissionsAsync: vi.fn(async () => ({ granted: true })),
}));
vi.mock("expo-file-system", () => ({ File: class { async base64() { return "Zm9v"; } } }));
vi.mock("expo-speech-recognition", () => ({
  ExpoSpeechRecognitionModule: {
    start: (...args: unknown[]) => mocks.speechStart(...args),
    stop: () => mocks.speechStop(),
    abort: () => mocks.speechAbort(),
    requestPermissionsAsync: async () => ({ granted: mocks.speechPermissionGranted }),
    isRecognitionAvailable: () => true,
  },
  useSpeechRecognitionEvent: (name: string, listener: (event: any) => void) => {
    useEffect(() => {
      let set = mocks.speechListeners.get(name);
      if (!set) {
        set = new Set();
        mocks.speechListeners.set(name, set);
      }
      set.add(listener);
      return () => { set?.delete(listener); };
    }, [name, listener]);
  },
}));
vi.mock("@mobile/pairing/account", () => ({ accountHostIdentityMatches: () => true }));
vi.mock("@terminalx/portable/dashboard", () => ({}));
vi.mock("@mobile/ui/glass", () => ({
  GlassIconButton: ({ label, onPress, testID }: any) => <button data-testid={testID} aria-label={label} onClick={onPress} />,
  LargeTitle: ({ title }: any) => <h1>{title}</h1>,
}));
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, accessibilityLabel, testID }: any) => <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
  Screen: ({ children }: any) => <div>{children}</div>,
  SectionTitle: ({ children }: any) => <h2>{children}</h2>,
  EmptyState: ({ title, detail }: any) => <div>{title} {detail}</div>,
  StatusDot: () => null,
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: any) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    AppState: { currentState: "active" },
    Linking: { openURL: vi.fn(async () => undefined) },
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    ActivityIndicator: () => <span data-testid="spinner" />,
    RefreshControl: () => null,
    Platform: { OS: "ios", select: (obj: any) => obj.ios ?? obj.default },
    Alert: { alert: (...args: unknown[]) => mocks.alert(...args) },
    ActionSheetIOS: { showActionSheetWithOptions: vi.fn() },
    useColorScheme: () => "dark",
    Image: ({ source, accessibilityLabel }: any) => <img src={source?.uri} alt={accessibilityLabel ?? ""} />,
    Modal: ({ visible, children }: any) => (visible ? <div data-modal="true">{children}</div> : null),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Pressable: ({ children, onPress, onLongPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID }: any) => (
      <button
        type="button"
        data-testid={testID}
        disabled={disabled}
        aria-label={accessibilityLabel}
        role={accessibilityRole}
        aria-checked={accessibilityState?.checked}
        aria-pressed={accessibilityState?.selected}
        aria-expanded={accessibilityState?.expanded}
        onClick={(event) => {
          event.stopPropagation();
          onPress?.({ stopPropagation: () => event.stopPropagation() });
        }}
        onContextMenu={
          onLongPress
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
                onLongPress();
              }
            : undefined
        }
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    TextInput: ({ value, onChangeText, onFocus, onBlur, accessibilityLabel, placeholder, maxLength }: any) => (
      <input
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        maxLength={maxLength}
        value={value}
        onFocus={onFocus}
        onBlur={onBlur}
        onInput={(event) => onChangeText?.(event.currentTarget.value)}
      />
    ),
    Switch: ({ value, onValueChange, accessibilityLabel, testID, disabled }: any) => (
      <input
        type="checkbox"
        role="switch"
        data-testid={testID}
        aria-label={accessibilityLabel}
        disabled={disabled}
        checked={!!value}
        onChange={(event) => onValueChange?.(event.currentTarget.checked)}
      />
    ),
    SectionList: ({ sections, renderItem, renderSectionHeader, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: any) => (
      <div>
        {ListHeaderComponent}
        {sections.length
          ? sections.map((section: any) => (
              <div key={section.key} data-section={section.key}>
                {renderSectionHeader?.({ section })}
                {section.data.map((item: any, index: number) => (
                  <div key={item.key}>{renderItem({ item, index, section })}</div>
                ))}
              </div>
            ))
          : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
  };
});

import SessionsScreen from "../app/(tabs)/sessions";
import NewSessionScreen from "../app/session/new";
import { GuardedDeleteModal } from "@mobile/ui/lifecycle/GuardedDeleteModal";

function emitSpeech(name: string, payload: unknown) {
  for (const listener of mocks.speechListeners.get(name) ?? []) {
    listener(payload);
  }
}

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    project: "raccoon",
    worktree: `wt-${id}`,
    branch: `feat/${id}`,
    modified: "2026-12-11T10:00:00Z",
    tabs: [{ id: `${id}-t1`, harness: "claude", status: "idle" }],
    ...overrides,
  };
}

function mergedPrRowStatus(prNumber: number) {
  return {
    tabs: [{ status: "idle" as const }],
    branch: `feat/pr-${prNumber}`,
    branchStatus: {
      branch: `feat/pr-${prNumber}`,
      checked: true,
      headMatches: true,
      pr: {
        number: prNumber,
        state: "MERGED" as const,
        draft: false,
        mergeable: "MERGEABLE" as const,
        mergeStateStatus: "CLEAN" as const,
        checks: "SUCCESS" as const,
        inMergeQueue: false,
      },
    },
  };
}

const baseNewSessionOptions: NewSessionOptions = {
  projects: [
    {
      id: "p-raccoon",
      name: "raccoon",
      git: true,
      lastUsed: true,
      defaultBranch: "main",
    },
    { id: "p-notes", name: "notes", git: false, lastUsed: false },
  ],
  agents: [
    {
      id: "claude",
      name: "Claude Code",
      available: true,
      installHint: "",
      effort: true,
      permissionModes: true,
      models: [{ id: "opus", label: "Opus 4.6", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" }],
    },
  ],
  modes: [
    { id: "manual", label: "Ask every time" },
    { id: "plan", label: "Plan" },
  ],
  defaultMode: "manual",
  nativeCodex: false,
};

const detailedProjectOptions: NewSessionOptions = {
  ...baseNewSessionOptions,
  projects: [
    {
      ...baseNewSessionOptions.projects[0],
      defaultBranch: "main",
      branches: [
        { name: "main", current: true, remote: false, author: "paresh" },
        { name: "origin/release-2.0", current: false, remote: true, author: "maya" },
        { name: "feat/auth-v2", current: false, remote: false, author: "paresh" },
      ],
      openPrs: [
        {
          number: 1422,
          title: "feat(mobile): session lifecycle RPC",
          head: "feat/session-lifecycle",
          base: "main",
          headLabel: "feat/session-lifecycle",
          author: "paresh",
          isDraft: false,
          url: "https://github.com/org/raccoon/pull/1422",
        },
        {
          number: 1419,
          title: "fix(relay): 10 MiB fragmented frames",
          head: "fix/relay-chunks",
          base: "main",
          headLabel: "fix/relay-chunks",
          author: "maya",
          isDraft: true,
          url: "https://github.com/org/raccoon/pull/1419",
        },
      ],
    },
    baseNewSessionOptions.projects[1],
  ],
};

let root: Root;
let container: HTMLDivElement;

const render = (node: ReactNode) => act(async () => { root.render(node); });
const byTestId = (id: string) => container.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
const byLabel = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === label || el.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;

const clickTestId = async (id: string) => {
  const el = byTestId(id);
  expect(el, `missing testID ${id}`).not.toBeNull();
  await act(async () => { el!.click(); });
};

/** An item of the Sessions header's menu, which is opened first unless it is already. */
const pick = async (id: string) => { if (!byTestId("sessions-menu-sheet")) await clickTestId("sessions-menu"); await clickTestId(id); };

const clickLabel = async (label: string) => {
  const el = byLabel(label);
  expect(el, `missing button "${label}"`).toBeDefined();
  await act(async () => { el!.click(); });
};

const longPressTestId = async (id: string) => {
  const el = byTestId(id);
  expect(el, `missing testID ${id}`).not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
};

const typeInput = async (ariaLabel: string, value: string) => {
  const input = container.querySelector(`input[aria-label='${ariaLabel}']`) as HTMLInputElement | null;
  expect(input, `missing input "${ariaLabel}"`).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

function setupAppMock(opts: {
  sessionLifecycle?: boolean;
  canDrive?: boolean;
  canPin?: boolean;
  sessions?: SessionSummary[];
  archivedSessions?: SessionSummary[];
  preflight?: SessionDeletePreflight;
} = {}) {
  const {
    sessionLifecycle = true,
    canDrive = true,
    canPin = true,
    sessions = [],
    archivedSessions = [],
    preflight = {
      sessionId: "s-1",
      unpushedCommits: 0,
      openPrUrl: null,
      dirtyFiles: 0,
      isWorktree: true,
    },
  } = opts;

  const host = {
    id: "mac-1",
    label: "MacBook Pro",
    hostName: "MacBook Pro",
    publicKeyB64: "pk",
    endpoint: "ws://localhost:6768",
    lastConnectedAt: 1,
    provenance: { kind: "explicit" as const },
  };

  mocks.app = {
    ready: true,
    session: null,
    hosts: [host],
    availableHosts: [],
    accountHosts: [],
    accountMachinePrefs: {},
    installationState: "ready",
    activeHost: host,
    connectionStage: "connected",
    connectionAttempt: 0,
    connectionWaiting: false,
    online: true,
    loadingSessions: false,
    loadingMachines: false,
    sessions,
    logs: [],
    error: null,
    connection: { restart: vi.fn() },
    retryConnection: vi.fn(),
    refreshSessions: vi.fn(async () => undefined),
    disconnectHost: vi.fn(),
    connectHost: vi.fn(async () => true),
    forgetHost: vi.fn(),
    renameHost: vi.fn(),
    reconnectHost: vi.fn(),
    api: {
      features: vi.fn(async () => ({
        sessionCreate: 1,
        ...(sessionLifecycle ? { sessionLifecycle: 1 } : {}),
        ...(canPin ? { pin: 1 } : {}),
      })),
      onFeaturesChanged: () => () => {},
      hasSessionLifecycle: vi.fn(async () => sessionLifecycle),
      canDrive: vi.fn(async () => canDrive),
      pins: vi.fn(async () => canPin),
      cloudPins: vi.fn(async () => ({})),
      setPinned: vi.fn(async () => ({ done: true })),
      summaries: vi.fn(async (params?: { includeArchived?: boolean }) =>
        params?.includeArchived ? [...sessions, ...archivedSessions] : sessions,
      ),
      renameSession: vi.fn(async (sessionId: string, title: string) => ({ done: true, sessionId, title })),
      setSessionStatus: vi.fn(async (sessionId: string, manualStatus: any) => ({ done: true, sessionId, manualStatus })),
      setSessionArchived: vi.fn(async (sessionId: string, archived: boolean) => ({ done: true, sessionId, archived })),
      deleteSessionPreflight: vi.fn(async () => ({ ok: true, preflight })),
      deleteSession: vi.fn(async (sessionId: string) => ({ done: true, sessionId, deleted: true })),
      newSessionOptions: vi.fn(async (projectId?: string) =>
        projectId ? detailedProjectOptions : baseNewSessionOptions,
      ),
      createSession: vi.fn(async () => ({
        created: true,
        sessionId: "new-s1",
        tabId: "new-t1",
        title: "Started session",
        native: false,
        queued: false,
      })),
    },
  };
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.theme = { name: "Den", palette: themePalette("Den", "dark") };
  mocks.push.mockReset();
  mocks.replace.mockReset();
  mocks.navigate.mockReset();
  mocks.alert.mockReset();
  mocks.uuids = 0;
  mocks.clipboardImage = null;
  mocks.speechListeners.clear();
  mocks.speechStart.mockReset();
  mocks.speechStop.mockReset();
  mocks.speechAbort.mockReset();
  mocks.speechPermissionGranted = true;
  vi.mocked(DocumentPicker.getDocumentAsync).mockReset();
  vi.mocked(ImagePicker.launchImageLibraryAsync).mockReset();
  vi.mocked(ImagePicker.launchCameraAsync).mockReset();
  vi.mocked(ImagePicker.requestCameraPermissionsAsync).mockResolvedValue({ granted: true } as any);

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PRO-629 Sessions Tab lifecycle UI", () => {
  it("offers explicit selection, checkbox rows and bulk archive without opening sessions", async () => {
    setupAppMock({ sessions: [makeSession("bulk-1"), makeSession("bulk-2")] });
    await render(<SessionsScreen />);
    await pick("select-sessions");
    expect((byTestId("bulk-archive-sessions") as HTMLButtonElement).disabled).toBe(true);
    await clickTestId("session-row-bulk-1");
    expect(byTestId("session-row-bulk-1")?.getAttribute("role")).toBe("checkbox");
    expect(byTestId("session-row-bulk-1")?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("selected-session-count")?.textContent).toBe("1 selected");
    await clickTestId("session-row-bulk-1");
    expect(byTestId("selected-session-count")?.textContent).toBe("0 selected");
    await clickLabel("Select all shown");
    expect(mocks.push).not.toHaveBeenCalled();
    await clickTestId("bulk-archive-sessions");
    expect(mocks.app.api.setSessionArchived.mock.calls).toEqual([["bulk-1", true], ["bulk-2", true]]);
    expect(byTestId("bulk-session-result")?.textContent).toContain("Archived 2 sessions");
    expect(byTestId("selected-session-count")?.textContent).toBe("0 selected");
    expect(mocks.app.refreshSessions).toHaveBeenCalled();
    await clickLabel("Done selecting sessions");
    await clickTestId("sessions-menu");
    expect(byTestId("select-sessions")).not.toBeNull();
  });

  it("bulk restores archived sessions and leaves failures selected for retry", async () => {
    setupAppMock({ archivedSessions: [makeSession("restore-1", { archived: true }), makeSession("restore-2", { archived: true })] });
    mocks.app.api.setSessionArchived.mockResolvedValueOnce({ done: false, message: "Host refused" });
    await render(<SessionsScreen />);
    await pick("filter-archived");
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-restore-sessions");
    expect(mocks.app.api.setSessionArchived.mock.calls).toEqual([["restore-1", false], ["restore-2", false]]);
    expect(byTestId("bulk-session-result")?.textContent).toContain("Restored 1 session. 1 failed.");
    expect(byTestId("bulk-session-result")?.textContent).toContain("Host refused");
    expect(byTestId("selected-session-count")?.textContent).toBe("1 selected");
    await clickTestId("bulk-restore-sessions");
    expect(mocks.app.api.setSessionArchived).toHaveBeenLastCalledWith("restore-1", false);
    expect(byTestId("selected-session-count")?.textContent).toBe("0 selected");
    // The filter the list is narrowed to is said over it, and taken off there.
    await clickTestId("sessions-narrowed");
    await clickTestId("sessions-menu");
    expect(byTestId("select-sessions")).not.toBeNull();
    expect(byTestId("bulk-restore-sessions")).toBeNull();
  });

  it("warns before deleting a single quick chat even on a host without scratch counts", async () => {
    setupAppMock({
      sessions: [makeSession("quick", { project: "Quick chats", branch: null })],
      preflight: { sessionId: "quick", isWorktree: false, dirtyFiles: 0, unpushedCommits: 0, openPrUrl: null },
    });
    await render(<SessionsScreen />);
    await longPressTestId("session-row-quick");
    await clickTestId("action-delete");
    expect(byTestId("delete-scratch-warning")?.textContent).toContain("permanently deletes the scratch folder");
    expect(byTestId("confirm-delete-button")?.textContent).toContain("Delete session and scratch files");
    expect(mocks.app.api.deleteSession).not.toHaveBeenCalled();
    await clickTestId("guarded-delete-backdrop");
    expect(mocks.app.api.deleteSession).not.toHaveBeenCalled();
  });

  it("discloses scratch files only on the affected row in a mixed deletion", async () => {
    setupAppMock({ sessions: [makeSession("project"), makeSession("quick", { kind: "quick", project: "Quick chats", branch: null })] });
    mocks.app.api.deleteSessionPreflight.mockImplementation(async (sessionId: string) => ({
      ok: true, preflight: { sessionId, isWorktree: false, dirtyFiles: 0, unpushedCommits: 0, openPrUrl: null,
        scratchFiles: sessionId === "quick" ? 2 : undefined },
    }));
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-delete-sessions");
    expect(byTestId("delete-scratch-warning")).toBeNull();
    expect(byTestId("guarded-delete-modal")?.textContent).toContain("Project workspaces and their files are kept");
    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenCalledExactlyOnceWith("project", { confirmDirty: false });
    expect(byTestId("delete-scratch-warning")?.textContent).toContain("at least 2 files");
    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenLastCalledWith("quick", { confirmDirty: false });
  });

  it("reviews each selected delete with its own preflight and dirty confirmation", async () => {
    setupAppMock({ sessions: [makeSession("delete-1"), makeSession("delete-2")] });
    mocks.app.api.deleteSessionPreflight.mockImplementation(async (sessionId: string) => ({
      ok: true, preflight: { sessionId, isWorktree: true, dirtyFiles: 1, unpushedCommits: 0, openPrUrl: null },
    }));
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-delete-sessions");
    expect(mocks.app.api.deleteSessionPreflight.mock.calls).toEqual([["delete-1"]]);
    expect(mocks.app.api.deleteSession).not.toHaveBeenCalled();
    expect((byTestId("confirm-delete-button") as HTMLButtonElement).disabled).toBe(true);
    expect(byTestId("guarded-delete-modal")?.textContent).toContain("workspace, files and commits are kept");
    await clickTestId("confirm-dirty-switch");
    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenCalledExactlyOnceWith("delete-1", { confirmDirty: true });
    expect(mocks.app.api.deleteSessionPreflight.mock.calls).toEqual([["delete-1"], ["delete-2"]]);
    expect((byTestId("confirm-delete-button") as HTMLButtonElement).disabled).toBe(true);
    expect((byTestId("confirm-dirty-switch") as HTMLInputElement).checked).toBe(false);
    await clickTestId("confirm-dirty-switch");
    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenLastCalledWith("delete-2", { confirmDirty: true });
    expect(byTestId("guarded-delete-modal")).toBeNull();
    expect(byTestId("bulk-session-result")?.textContent).toContain("Deleted 2 sessions");
    expect(byTestId("selected-session-count")?.textContent).toBe("0 selected");
  });

  it("cancels bulk delete without deleting or preflighting remaining sessions", async () => {
    setupAppMock({ sessions: [makeSession("cancel-1"), makeSession("cancel-2")] });
    mocks.app.api.deleteSessionPreflight.mockImplementation(async (sessionId: string) => ({
      ok: true, preflight: { sessionId, isWorktree: false, dirtyFiles: 0, unpushedCommits: 0, openPrUrl: null },
    }));
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-delete-sessions");
    await clickLabel("Cancel");
    expect(byTestId("guarded-delete-modal")).toBeNull();
    expect(mocks.app.api.deleteSession).not.toHaveBeenCalled();
    expect(mocks.app.api.deleteSessionPreflight).toHaveBeenCalledTimes(1);
    expect(byTestId("selected-session-count")?.textContent).toBe("2 selected");
  });

  it("handles refused preflights and partial delete failures without automatic confirmation", async () => {
    setupAppMock({ sessions: [makeSession("failure-1"), makeSession("failure-2"), makeSession("failure-3")] });
    mocks.app.api.deleteSessionPreflight.mockImplementation(async (sessionId: string) => sessionId === "failure-1"
      ? { ok: false, message: "Safety unavailable" }
      : { ok: true, preflight: { sessionId, isWorktree: false, dirtyFiles: 0, unpushedCommits: 0, openPrUrl: null } });
    mocks.app.api.deleteSession.mockResolvedValueOnce({ done: false, message: "Session busy" });
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-delete-sessions");
    expect((byTestId("confirm-delete-button") as HTMLButtonElement).disabled).toBe(true);
    expect(byTestId("delete-preflight-error")?.textContent).toContain("Safety unavailable");
    await clickLabel("Skip this session");
    await clickTestId("confirm-delete-button");
    expect(byTestId("guarded-delete-modal")?.textContent).toContain("Session busy");
    await clickLabel("Skip this session");
    expect(mocks.app.api.deleteSession).toHaveBeenCalledTimes(1);
    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenLastCalledWith("failure-3", { confirmDirty: false });
    expect(byTestId("bulk-session-result")?.textContent).toContain("Deleted 1 session. Skipped 2.");
    expect(byTestId("selected-session-count")?.textContent).toBe("2 selected");
  });

  it("clears selection and stops an in-flight batch when the active host changes", async () => {
    setupAppMock({ sessions: [makeSession("same-id"), makeSession("second")] });
    const oldApi = mocks.app.api;
    let finish!: (result: unknown) => void;
    oldApi.setSessionArchived.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-archive-sessions");
    expect(oldApi.setSessionArchived).toHaveBeenCalledTimes(1);
    setupAppMock({ sessions: [makeSession("same-id")] });
    mocks.app.activeHost = { ...mocks.app.activeHost, id: "different-host" };
    await render(<SessionsScreen />);
    expect(byTestId("bulk-archive-sessions")).toBeNull();
    await act(async () => { finish({ done: true, sessionId: "same-id", archived: true }); });
    expect(oldApi.setSessionArchived).toHaveBeenCalledTimes(1);
    expect(mocks.app.api.setSessionArchived).not.toHaveBeenCalled();
    expect(byTestId("bulk-session-result")).toBeNull();
  });

  it("ignores a late safety check after cancellation and rejects a mismatched session check", async () => {
    setupAppMock({ sessions: [makeSession("late")] });
    let finish!: (result: unknown) => void;
    mocks.app.api.deleteSessionPreflight.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-delete-sessions");
    expect(byTestId("delete-preflight-loading")).not.toBeNull();
    await clickLabel("Cancel");
    await act(async () => { finish({ ok: true, preflight: { sessionId: "late", isWorktree: false, dirtyFiles: 0, unpushedCommits: 0, openPrUrl: null } }); });
    expect(byTestId("guarded-delete-modal")).toBeNull();
    expect(mocks.app.api.deleteSession).not.toHaveBeenCalled();
    mocks.app.api.deleteSessionPreflight.mockResolvedValueOnce({ ok: true, preflight: { sessionId: "wrong-session", isWorktree: false, dirtyFiles: 0, unpushedCommits: 0, openPrUrl: null } });
    await clickTestId("bulk-delete-sessions");
    expect(byTestId("delete-preflight-error")?.textContent).toContain("another session");
    expect((byTestId("confirm-delete-button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("reports a refresh failure after applying bulk changes without retrying the mutation", async () => {
    setupAppMock({ sessions: [makeSession("refresh-failure")] });
    mocks.app.refreshSessions.mockRejectedValue(new Error("Offline"));
    await render(<SessionsScreen />);
    await pick("select-sessions");
    await clickLabel("Select all shown");
    await clickTestId("bulk-archive-sessions");
    expect(byTestId("bulk-session-result")?.textContent).toContain("Archived 1 session. Could not refresh");
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledTimes(1);
  });

  it("loads archived sessions, displays Archived filter & Restore button, and supports undo toast", async () => {
    const active = makeSession("s-active", { title: "Mobile Parity Phase 1", manualStatus: "in_review" });
    const archived = makeSession("s-arch", { title: "Legacy Relay Cleanup", archived: true, manualStatus: "done" });
    setupAppMock({ sessions: [active], archivedSessions: [archived] });

    await render(<SessionsScreen />);
    expect(mocks.app.api.summaries).toHaveBeenCalledWith({ includeArchived: true });
    await clickTestId("sessions-menu");
    expect(byTestId("filter-archived")?.textContent).toContain("Archived");
    expect(byTestId("filter-archived")?.textContent).toContain("1");
    expect(byTestId("live-status-filter-idle")?.textContent).toContain("Idle");

    // Switch to Archived filter and restore the archived row.
    await pick("filter-archived");
    expect(byTestId("session-row-s-arch")).not.toBeNull();
    expect(byTestId("archived-badge-s-arch")?.textContent).toBe("Archived");
    expect(byTestId("restore-session-s-arch")).not.toBeNull();

    await clickTestId("restore-session-s-arch");
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledWith("s-arch", false);
    expect(byTestId("archive-undo-toast")?.textContent).toContain("Restored “Legacy Relay Cleanup”");

    // Undo reverts back to archived=true.
    await clickTestId("archive-undo-button");
    expect(mocks.app.api.setSessionArchived).toHaveBeenLastCalledWith("s-arch", true);

    // Switch filter back to "all" so module-scoped chosen.filter doesn't leak to subsequent tests.
    await pick("filter-all");
  });

  it("filters and groups sessions using live runtime status chips and By status toggle", async () => {
    const running = makeSession("s-run", {
      title: "Build Picker",
      tabs: [{ id: "t-run", harness: "claude", status: "in_progress" }],
    });
    const unread = makeSession("s-unread", {
      title: "Review RPC",
      tabs: [{ id: "t-unread", harness: "claude", status: "completed", markedUnread: true }],
    });
    const idle = makeSession("s-idle", {
      title: "Ship Wave 1",
      tabs: [{ id: "t-idle", harness: "claude", status: "idle" }],
    });
    setupAppMock({ sessions: [running, unread, idle] });

    await render(<SessionsScreen />);
    expect(byTestId("session-row-s-run")).not.toBeNull();
    expect(byTestId("session-row-s-unread")).not.toBeNull();
    expect(byTestId("session-row-s-idle")).not.toBeNull();

    await pick("live-status-filter-unread");
    expect(byTestId("session-row-s-unread")).not.toBeNull();
    expect(byTestId("session-row-s-run")).toBeNull();
    expect(byTestId("session-row-s-idle")).toBeNull();

    await pick("filter-all");
    expect(byTestId("session-row-s-run")).not.toBeNull();
    expect(byTestId("session-row-s-idle")).not.toBeNull();

    await pick("sessions-group-by-status");
    expect(byTestId("status-group-header-running")).not.toBeNull();
    expect(byTestId("status-group-header-unread")).not.toBeNull();
    expect(byTestId("status-group-header-idle")).not.toBeNull();
    await pick("sessions-group-by-project");

    // Collapsing and expanding a project header hides/shows its rows.
    const projectHeader = byTestId("project-group-header-project:raccoon");
    expect(projectHeader).not.toBeNull();
    await clickTestId("project-group-header-project:raccoon");
    expect(byTestId("session-row-s-run")).toBeNull();
    expect(byTestId("session-row-s-unread")).toBeNull();
    expect(byTestId("session-row-s-idle")).toBeNull();
    await clickTestId("project-group-header-project:raccoon");
    expect(byTestId("session-row-s-run")).not.toBeNull();
    expect(byTestId("session-row-s-unread")).not.toBeNull();
    expect(byTestId("session-row-s-idle")).not.toBeNull();
  });

  it("opens long-press action sheet for Drivers and handles Rename, Pin, and Archive with Undo", async () => {
    const row = makeSession("s-1", { title: "Stripe Webhooks", pinned: false });
    setupAppMock({ sessions: [row] });

    await render(<SessionsScreen />);
    await longPressTestId("session-row-s-1");
    expect(byTestId("session-lifecycle-sheet")).not.toBeNull();

    // 1. Rename sheet
    await clickTestId("action-rename");
    expect(byTestId("rename-session-sheet")).not.toBeNull();
    await typeInput("Session name", "Stripe Webhook Retries");
    await clickLabel("Save");
    expect(mocks.app.api.renameSession).toHaveBeenCalledWith("s-1", "Stripe Webhook Retries");

    // 2. Pin action
    await longPressTestId("session-row-s-1");
    await clickTestId("action-pin");
    expect(mocks.app.api.setPinned).toHaveBeenCalledWith("s-1", true);

    // 3. Archive + Undo toast
    await longPressTestId("session-row-s-1");
    await clickTestId("action-archive");
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledWith("s-1", true);
    expect(byTestId("archive-undo-toast")?.textContent).toContain("Archived “Stripe Webhooks”");
    await clickTestId("archive-undo-button");
    expect(mocks.app.api.setSessionArchived).toHaveBeenLastCalledWith("s-1", false);
  });

  it("runs deletePreflight and enforces explicit dirty worktree confirmation in GuardedDeleteModal (29.02)", async () => {
    const row = makeSession("s-dirty", { title: "Stripe Webhook Idempotency", branch: "feat/payment-webhooks" });
    setupAppMock({
      sessions: [row],
      preflight: {
        sessionId: "s-dirty",
        unpushedCommits: 3,
        openPrUrl: "https://github.com/org/payments/pull/418",
        dirtyFiles: 4,
        isWorktree: true,
      },
    });

    await render(<SessionsScreen />);
    await longPressTestId("session-row-s-dirty");
    await clickTestId("action-delete");

    expect(mocks.app.api.deleteSessionPreflight).toHaveBeenCalledWith("s-dirty");
    expect(byTestId("guarded-delete-modal")).not.toBeNull();
    expect(byTestId("delete-safety-card")?.textContent).toContain("3 unpushed commits");
    expect(byTestId("delete-safety-card")?.textContent).toContain("4 uncommitted files");
    expect(byTestId("delete-open-pr-badge")?.textContent).toBe("PR #418 · Open");

    // Delete button MUST be disabled until explicit dirty switch is toggled ON.
    const confirmBtn = byTestId("confirm-delete-button") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(mocks.app.api.deleteSession).not.toHaveBeenCalled();

    const dirtySwitch = byTestId("confirm-dirty-switch") as HTMLInputElement;
    await act(async () => { dirtySwitch.click(); });
    expect((byTestId("confirm-delete-button") as HTMLButtonElement).disabled).toBe(false);

    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenCalledWith("s-dirty", { confirmDirty: true });
    expect(byTestId("guarded-delete-modal")).toBeNull();
  });

  it("allows immediate deletion for clean worktrees with confirmDirty: false", async () => {
    const row = makeSession("s-clean", { title: "Clean Session" });
    setupAppMock({
      sessions: [row],
      preflight: { sessionId: "s-clean", unpushedCommits: 0, openPrUrl: null, dirtyFiles: 0, isWorktree: true },
    });

    await render(<SessionsScreen />);
    await longPressTestId("session-row-s-clean");
    await clickTestId("action-delete");

    expect(byTestId("delete-safety-clean")).not.toBeNull();
    expect(byTestId("confirm-dirty-switch")).toBeNull();
    expect((byTestId("confirm-delete-button") as HTMLButtonElement).disabled).toBe(false);

    await clickTestId("confirm-delete-button");
    expect(mocks.app.api.deleteSession).toHaveBeenCalledWith("s-clean", { confirmDirty: false });
  });

  it("renders read-only badges for Viewers without write controls, and degrades gracefully on older hosts", async () => {
    const active = makeSession("s-v1", { title: "Viewer Session", manualStatus: "in_review", rowStatus: mergedPrRowStatus(101) });
    const active2 = makeSession("s-v2", { title: "Viewer Session 2", rowStatus: mergedPrRowStatus(102) });
    const archived = makeSession("s-v3", { title: "Archived Read Only", archived: true });
    setupAppMock({ sessions: [active, active2], archivedSessions: [archived], sessionLifecycle: true, canDrive: false });

    await render(<SessionsScreen />);
    // Viewer sees live status filter & Archived filter without write controls
    await clickTestId("sessions-menu");
    expect(byTestId("live-status-filter-idle")).not.toBeNull();
    expect(byTestId("filter-archived")).not.toBeNull();
    // Viewer sees NO merged cleanup banner
    expect(byTestId("merged-cleanup-banner")).toBeNull();
    expect(byTestId("select-sessions")).toBeNull();
    // Long press does NOT open lifecycle write sheet
    await longPressTestId("session-row-s-v1");
    expect(byTestId("session-lifecycle-sheet")).toBeNull();
    // Archived filter shows archived row WITHOUT Restore button
    await pick("filter-archived");
    expect(byTestId("session-row-s-v3")).not.toBeNull();
    expect(byTestId("restore-session-s-v3")).toBeNull();
    await pick("filter-all");

    // Older host without sessionLifecycle hides Archived filter and banner, while keeping live status chips
    setupAppMock({ sessions: [active, active2], sessionLifecycle: false, canDrive: true });
    await render(<SessionsScreen key="older-host" />);
    await clickTestId("sessions-menu");
    expect(byTestId("filter-archived")).toBeNull();
    expect(byTestId("select-sessions")).toBeNull();
    expect(byTestId("live-status-filter-idle")).not.toBeNull();
    expect(byTestId("merged-cleanup-banner")).toBeNull();
  });

  it("shows MergedCleanupBanner for Drivers when 2+ merged sessions pile up and batch-archives with Undo", async () => {
    const m1 = makeSession("m-1", { title: "PR 1", rowStatus: mergedPrRowStatus(11) });
    const m2 = makeSession("m-2", { title: "PR 2", rowStatus: mergedPrRowStatus(12) });
    setupAppMock({ sessions: [m1, m2] });

    await render(<SessionsScreen />);
    expect(byTestId("merged-cleanup-banner")?.textContent).toContain("2 merged sessions ready to archive");

    await clickLabel("Archive 2 merged");
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledWith("m-1", true);
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledWith("m-2", true);
    expect(byTestId("archive-undo-toast")?.textContent).toContain("Archived 2 merged sessions");

    await clickTestId("archive-undo-button");
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledWith("m-1", false);
    expect(mocks.app.api.setSessionArchived).toHaveBeenCalledWith("m-2", false);
  });

  it("renders GuardedDeleteModal cleanly under both Dark and Light Den themes", async () => {
    const preflight: SessionDeletePreflight = {
      sessionId: "s-theme",
      unpushedCommits: 1,
      openPrUrl: "https://github.com/org/repo/pull/77",
      dirtyFiles: 2,
      isWorktree: true,
    };

    for (const mode of ["dark", "light"] as const) {
      mocks.theme = { name: "Den", palette: themePalette("Den", mode) };
      await render(
        <GuardedDeleteModal
          visible
          sessionTitle="Theme Check"
          quickChat={false}
          branch="feat/theme"
          project="raccoon"
          hostName="MacBook Pro"
          loadingPreflight={false}
          preflight={preflight}
          preflightError={null}
          deleting={false}
          deleteError={null}
          onConfirm={vi.fn()}
          onRetryPreflight={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(byTestId("guarded-delete-modal")).not.toBeNull();
      expect(byTestId("delete-safety-card")?.textContent).toContain("1 unpushed commit");
    }
  });
});

describe("PRO-629 Enhanced New Session Screen (29.04)", () => {
  it("supports the Starts from row for baseRef, existing branch, and open PR (mutually exclusive)", async () => {
    setupAppMock({ sessionLifecycle: true });
    await render(<NewSessionScreen />);

    // Fetches project-scoped branches & open PRs on sessionLifecycle host.
    expect(mocks.app.api.newSessionOptions).toHaveBeenCalledWith("p-raccoon");
    expect(byTestId("start-target-toggle")).not.toBeNull();
    expect(byTestId("pick-base-ref")).toBeNull();

    // The row opens its choices.
    await clickTestId("start-target-toggle");

    // 1. Choose Base ref
    await clickTestId("pick-base-ref");
    expect(byTestId("branch-pr-picker-sheet")).not.toBeNull();
    await clickTestId("base-ref-option-origin/release-2.0");
    expect(byTestId("start-target-toggle")?.textContent).toContain("origin/release-2.0");

    // 2. Switch to Existing branch (mutually exclusive)
    await clickTestId("start-target-toggle");
    await clickTestId("pick-existing-branch");
    await clickTestId("branch-option-feat/auth-v2");
    expect(byTestId("start-target-toggle")?.textContent).toContain("feat/auth-v2");

    // 3. Switch to Checkout PR #1422
    await clickTestId("start-target-toggle");
    await clickTestId("pick-checkout-pr");
    await clickTestId("pr-option-1422");
    expect(byTestId("start-target-toggle")?.textContent).toContain("PR #1422");

    await typeInput("First message", "Review PR delete preflight");
    await clickLabel("Start session on PR #1422");
    expect(mocks.app.api.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { projectId: "p-raccoon", useWorktree: true },
        checkoutPr: 1422,
        text: "Review PR delete preflight",
      }),
      "draft-1",
    );
    const sentReq = mocks.app.api.createSession.mock.calls[0][0];
    expect(sentReq.baseRef).toBeUndefined();
    expect(sentReq.checkoutBranch).toBeUndefined();

    // Switching to On the checkout clears start target and hides picker
    await clickTestId("new-session-workspace");
    await clickLabel("On the checkout");
    expect(byTestId("start-target-toggle")).toBeNull();
  });

  it("attaches initial photos, camera shots, files, and pasted images with validateInitialImages enforcement", async () => {
    setupAppMock({ sessionLifecycle: true });
    mocks.clipboardImage = "Y2xpcA=="; // "clip"
    vi.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ assetId: "a1", uri: "file:///spec.jpg", fileName: "delete-spec.jpg", mimeType: "image/jpeg", base64: "anBn" }],
    } as any);
    vi.mocked(ImagePicker.launchCameraAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ assetId: "c1", uri: "file:///cam.jpg", fileName: "whiteboard.jpg", mimeType: "image/jpeg", base64: "Y2Ft" }],
    } as any);
    vi.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: "file:///schema.json", name: "rpc-schema.json", mimeType: "application/json", size: 12, base64: "e30=" }],
    } as any);

    await render(<NewSessionScreen />);
    await clickTestId("attach-photo-library");
    await clickTestId("attach-take-photo");
    await clickTestId("attach-choose-file");
    await clickTestId("attach-paste-image");

    const strip = byTestId("initial-attachments-strip");
    expect(strip?.textContent).toContain("delete-spec.jpg");
    expect(strip?.textContent).toContain("whiteboard.jpg");
    expect(strip?.textContent).toContain("rpc-schema.json");
    expect(strip?.textContent).toContain("Pasted image.jpg");

    // Attempting to attach an image exceeding 5 MiB is rejected cleanly by validateInitialImages.
    const hugeBase64 = "A".repeat(7_000_000);
    vi.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce({
      canceled: false,
      assets: [{ assetId: "big", uri: "file:///big.jpg", fileName: "huge.jpg", mimeType: "image/jpeg", base64: hugeBase64 }],
    } as any);
    await clickTestId("attach-photo-library");
    expect(container.textContent).toContain("5 MB total limit");

    await typeInput("First message", "Check attached spec and schema");
    await clickLabel("Start session");
    expect(mocks.app.api.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        images: [
          { mediaType: "image/jpeg", data: "anBn", name: "delete-spec.jpg" },
          { mediaType: "image/jpeg", data: "Y2Ft", name: "whiteboard.jpg" },
          { mediaType: "image/jpeg", data: "Y2xpcA==", name: "Pasted image.jpg" },
        ],
        attachments: [{ mediaType: "application/json", data: "e30=", name: "rpc-schema.json" }],
      }),
      "draft-1",
    );
  });

  it("supports OS Dictation with Waveform directly on the New Session form (keep on stop, restore on cancel)", async () => {
    setupAppMock({ sessionLifecycle: true });
    await render(<NewSessionScreen />);

    await typeInput("First message", "Please");
    await clickTestId("new-session-dictate");
    expect(mocks.speechStart).toHaveBeenCalledTimes(1);
    expect(byTestId("new-session-dictation-bar")).not.toBeNull();
    expect(container.querySelector("[aria-label='Listening']")).not.toBeNull();

    await act(async () => {
      emitSpeech("volumechange", { value: 7 });
      emitSpeech("result", { results: [{ transcript: "audit the preflight flow" }], isFinal: true });
    });
    const field = container.querySelector("input[aria-label='First message']") as HTMLInputElement;
    expect(field.value).toBe("Please audit the preflight flow");

    // Stop dictation keeps what was said.
    await clickLabel("Stop dictation");
    expect(mocks.speechStop).toHaveBeenCalledTimes(1);
    expect(field.value).toBe("Please audit the preflight flow");

    // Cancel dictation restores text from before dictation began.
    await clickTestId("new-session-dictate");
    await act(async () => {
      emitSpeech("result", { results: [{ transcript: "extra words" }], isFinal: false });
    });
    expect(field.value).toBe("Please audit the preflight flow extra words");
    await clickLabel("Cancel dictation");
    expect(mocks.speechAbort).toHaveBeenCalledTimes(1);
    expect(field.value).toBe("Please audit the preflight flow");
  });

  it("enforces max 8 initial attachments and supports removing attachments and custom PR numbers", async () => {
    setupAppMock({ sessionLifecycle: true });
    vi.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce({
      canceled: false,
      assets: Array.from({ length: 9 }, (_, i) => ({
        assetId: `img-${i}`,
        uri: `file:///img-${i}.jpg`,
        fileName: `shot-${i + 1}.jpg`,
        mimeType: "image/jpeg",
        base64: "anBn",
      })),
    } as any);

    await render(<NewSessionScreen />);
    await clickTestId("attach-photo-library");
    expect(container.textContent).toContain("at most 8 images or files");
    // First 8 were accepted; remove shot-1.jpg
    await clickLabel("Remove shot-1.jpg");
    expect(byTestId("initial-attachments-strip")?.textContent).not.toContain("shot-1.jpg");
    expect(byTestId("initial-attachments-strip")?.textContent).toContain("shot-8.jpg");

    // Enter a custom PR number not in the openPrs list
    await clickTestId("start-target-toggle");
    await clickTestId("pick-checkout-pr");
    await typeInput("Filter git starting points", "#999");
    await clickTestId("start-target-custom-pr");
    expect(byTestId("start-target-toggle")?.textContent).toContain("PR #999");
  });
});
