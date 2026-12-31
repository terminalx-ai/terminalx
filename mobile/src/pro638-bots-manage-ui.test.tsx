// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "@mobile/transport/connection";
import { HostApi } from "@mobile/data/host-api";
import { themePalette } from "@mobile/ui/theme";

const mocks = vi.hoisted(() => ({
  app: {} as any,
  overview: {} as any,
  home: {} as any,
  params: {} as Record<string, string>,
  theme: { name: "Den" as const, palette: {} as any },
  push: vi.fn(),
  replace: vi.fn(),
  navigate: vi.fn(),
  back: vi.fn(),
  alert: vi.fn(),
  setStringAsync: vi.fn(async () => undefined),
}));

vi.mock("expo-crypto", () => ({ randomUUID: () => "pro638-ui-test" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));
vi.mock("expo-clipboard", () => ({
  setStringAsync: mocks.setStringAsync,
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/state/bots", () => ({
  useBotsOverview: () => mocks.overview,
  useBotHome: () => mocks.home,
  useNow: () => Date.parse("2026-12-11T10:25:00Z"),
}));
vi.mock("@mobile/state/connection-view", () => ({
  useConnectionState: () => "connected",
  connectionUsable: () => true,
}));
vi.mock("@mobile/ui/theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mobile/ui/theme")>();
  return {
    ...actual,
    useTheme: () => ({ palette: mocks.theme.palette, name: mocks.theme.name, setName: vi.fn() }),
  };
});
vi.mock("@mobile/ui/pull-refresh", () => ({
  usePullRefresh: () => ({ refreshing: false, onRefresh: () => undefined }),
}));
vi.mock("@mobile/ui/glass", () => ({
  GlassIconButton: ({ label, onPress, disabled, testID }: any) => (
    <button type="button" data-testid={testID} aria-label={label} disabled={disabled} onClick={onPress} />
  ),
}));
vi.mock("@mobile/ui/Spinner", () => ({
  Spinner: () => <span data-testid="spinner" />,
}));
vi.mock("@mobile/ui/Markdown", () => ({
  Markdown: ({ text }: { text: string }) => <div data-testid="markdown-preview">{text}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({
    push: mocks.push,
    replace: mocks.replace,
    navigate: mocks.navigate,
    back: mocks.back,
  }),
}));
vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel, accessibilityRole }: any) => (
    <div data-testid={testID} aria-label={accessibilityLabel} role={accessibilityRole}>
      {children}
    </div>
  );
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    View: Box,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
      <span data-testid={testID}>{children}</span>
    ),
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Modal: ({ children, visible }: { children?: ReactNode; visible: boolean }) =>
      visible ? <div data-testid="modal">{children}</div> : null,
    TextInput: ({ testID, accessibilityLabel, value, onChangeText, placeholder, editable }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        disabled={editable === false}
        value={value ?? ""}
        onChange={(event) => onChangeText?.(event.currentTarget.value)}
      />
    ),
    RefreshControl: () => null,
    Platform: { OS: "ios", select: (obj: any) => obj.ios ?? obj.default },
    Alert: { alert: mocks.alert },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      accessibilityRole,
      accessibilityState,
      disabled,
      testID,
    }: any) => (
      <button
        type="button"
        data-testid={testID}
        role={accessibilityRole}
        aria-label={accessibilityLabel}
        aria-checked={accessibilityState?.checked}
        aria-selected={accessibilityState?.selected}
        disabled={disabled}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled, testID }: any) => (
    <button type="button" data-testid={testID} onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
  Card: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
  Screen: ({ children, title, titleActions }: any) => (
    <main>
      <h1>{title}</h1>
      {titleActions}
      {children}
    </main>
  ),
  EmptyState: ({ action, title, detail }: any) => (
    <section>
      <h2>{title}</h2>
      <p>{detail}</p>
      {action}
    </section>
  ),
}));

import BotsScreen from "../app/(tabs)/bots";
import BotScreen from "../app/bot/[botId]";
import HireBotScreen from "../app/bot/new";
import BotDutyScreen from "../app/bot/duty";

type RpcHandler = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>;

function makeHostApi(handler: RpcHandler) {
  const listeners = new Set<(event: { method: string; params?: unknown }) => void>();
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    return handler(method, params);
  });
  const api = new HostApi({
    request,
    onEvent: (listener: (event: { method: string; params?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  return { api, calls };
}

function defaultRpcHandler(overrides: Partial<Record<string, RpcHandler>> = {}): RpcHandler {
  return async (method, params) => {
    if (overrides[method]) return overrides[method]!(method, params);
    switch (method) {
      case "sync.capabilities":
        return { ok: true, value: { bots: 1, botsManage: 1 } };
      case "status.get":
        return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      case "bots.templates":
        return {
          ok: true,
          value: {
            templates: [
              {
                id: "security-auditor",
                title: "Security Auditor",
                description: "Diff review, CVEs & auth boundaries",
                role: "# Security Auditor\nCheck auth boundaries.",
                skills: ["audit"],
                duties: [],
              },
              {
                id: "cto",
                title: "CTO",
                description: "Architecture, PR triage & tech debt",
                role: "# CTO\nOversee architecture.",
                skills: [],
                duties: [],
              },
            ],
          },
        };
      case "bots.brief":
        return {
          ok: true,
          value: {
            text: "## Phase 3 Goals\nShip bots authoring.",
            hash: "brief-h1",
            mtimeMs: 100,
            lines: 2,
            modified: "2026-12-11T10:00:00Z",
            outside: false,
            cut: false,
            unreadable: null,
            limit: 8192,
          },
        };
      case "bots.handoffs":
        return {
          ok: true,
          value: {
            revision: 1,
            handoffs: [
              {
                number: 14,
                from: "b1",
                to: "b2",
                by: "b1",
                title: "Verify OAuth scopes on Slack bridge",
                scope: "read & report",
                note: "Confirm zero token exposure",
                state: "waiting",
                depth: 1,
                created: "2026-12-11T10:00:00Z",
                modified: "2026-12-11T10:15:00Z",
                waitingMessages: 1,
              },
            ],
            waitingMessages: 1,
            undelivered: [
              {
                id: "msg-99",
                at: "2026-12-11T10:20:00Z",
                from: "b1",
                to: "b2",
                kind: "handoff",
                tries: 2,
                error: "Home chat offline",
                held: true,
              },
            ],
            unreadable: 0,
            unreadableHandoffs: 0,
            unreadableMessages: 0,
            maxDepth: 3,
          },
        };
      case "bots.spend":
        return {
          ok: true,
          value: {
            day: "2026-12-11",
            totalUsd: 6.25,
            bots: [{ botId: "b1", name: "Atlas", usd: 4.82 }],
          },
        };
      case "bots.suggestions":
        return { ok: true, value: { botId: "b1", suggestions: [], unreadable: 0 } };
      case "bots.memory":
        return {
          ok: true,
          value: {
            botId: "b1",
            role: {
              path: "ROLE.md",
              text: "# Atlas — CTO\nGuard Phone RPC.",
              limit: 8192,
              shownLimit: 8192,
              cut: 0,
              hash: "role-h1",
              mtimeMs: 200,
              editable: true,
              bytes: 34,
              overLimit: false,
              problem: null,
              templateTitle: "CTO",
              versions: [],
            },
            memory: {
              off: false,
              budget: 80,
              readLimit: 4096,
              workingPlace: "bot",
              read: 2,
              places: [
                {
                  key: "bot",
                  path: "MEMORY.md",
                  hash: "mem-h1",
                  mtimeMs: 300,
                  text: "- Always run vitest",
                  lines: ["- Always run vitest"],
                  read: true,
                  readLines: 1,
                  notRead: 0,
                  archiveLines: 0,
                  bytes: 19,
                  overLimit: false,
                },
              ],
              topics: [],
            },
            changes: [],
            totalChanges: 0,
            unreadableChanges: 0,
            secrets: [],
          },
        };
      case "bots.chatApps":
        return {
          ok: true,
          value: {
            botId: "b1",
            services: [
              {
                service: "slack",
                connected: true,
                state: "connected",
                why: null,
                account: { name: "Procyon" },
                links: [{ chat: "C123", name: "#eng-bots", direct: false, linked: "2026-12-11T09:00:00Z" }],
                code: null,
              },
              {
                service: "telegram",
                connected: true,
                state: "connected",
                why: null,
                account: { name: "@atlas_tx_bot" },
                links: [],
                code: { expires: "2026-12-11T10:33:00Z" },
              },
            ],
            alsoSendsTo: ["slack"],
            activity: [],
          },
        };
      case "bots.quietHours":
        return { ok: true, value: { botId: "b1", quietHours: { from: "22:00", to: "07:30" } } };
      case "bots.resumeAll":
        return { ok: true, value: { revision: 2, bots: [], unreadable: 0 } };
      case "bots.create":
        return {
          ok: true,
          value: {
            bot: makeBot("b-new", String(params?.name ?? "Sentinel"), {
              roleTemplateId: String(params?.roleTemplateId ?? "security-auditor"),
              roleTitle: String(params?.roleTitle ?? "Security Auditor"),
            }),
            quietHours: (params?.quietHours as any) ?? null,
          },
        };
      case "bots.update":
        return { ok: true, value: { bot: makeBot(String(params?.id ?? "b1"), "Atlas") } };
      case "bots.move":
        return {
          ok: true,
          value: {
            bot: makeBot(String(params?.id ?? "b1"), "Atlas"),
            destination: String(params?.destination ?? "machine:studio"),
          },
        };
      case "bots.delete":
        return { ok: true, value: { id: String(params?.id ?? "b1"), deleted: true } };
      case "bots.writeRole":
        return {
          ok: true,
          value: { bot: makeBot("b1", "Atlas"), hash: "role-h2", mtimeMs: 250 },
        };
      case "bots.writeMemory":
        return {
          ok: true,
          value: {
            botId: "b1",
            place: "bot",
            hash: "mem-h2",
            mtimeMs: 350,
            text: String(params?.text ?? "- Always run vitest\n- Note"),
            changes: [],
          },
        };
      case "bots.writeBrief":
        return {
          ok: true,
          value: {
            text: String(params?.text ?? ""),
            hash: "brief-h2",
            mtimeMs: 150,
            lines: 2,
            modified: "2026-12-11T10:25:00Z",
            outside: false,
            cut: false,
            unreadable: null,
            limit: 8192,
          },
        };
      case "bots.dutyCreate":
      case "bots.dutyUpdate":
      case "bots.dutyToggle":
        return {
          ok: true,
          value: {
            duty: {
              id: String(params?.dutyId ?? "d-new"),
              name: (params?.input as any)?.name ?? "Duty",
              enabled: true,
              prompt: (params?.input as any)?.prompt ?? "Run",
              schedule: (params?.input as any)?.schedule ?? {
                kind: "preset",
                preset: "weekdays",
                hour: 9,
                minute: 0,
                weekdays: [],
                timezone: "UTC",
                dtstart: "2026-12-11T09:00:00Z",
              },
              nextRunAt: "2026-12-11T14:00:00Z",
            },
          },
        };
      case "bots.dutyDelete":
        return { ok: true, value: { id: "b1", dutyId: String(params?.dutyId ?? "d1"), deleted: true } };
      case "bots.dutyRunNow":
        return {
          ok: true,
          value: {
            run: {
              runId: "run-7",
              runNumber: 7,
              automationId: String(params?.dutyId ?? "d1"),
              trigger: "manual",
              status: "running",
              repeatCount: 0,
            },
          },
        };
      case "bots.itemGive":
      case "bots.itemComment":
      case "bots.itemResend":
      case "bots.itemReopen":
        return { ok: true, value: { item: null, delivery: { sent: true } } };
      case "bots.itemStop":
        return { ok: true, value: { item: null, stopped: ["s1"] } };
      case "bots.handoffAction":
        return { ok: true, value: { action: String(params?.action ?? "stop") } };
      case "bots.chatAppUpdate":
        return {
          ok: true,
          value: {
            botId: "b1",
            services: [
              {
                service: "slack",
                connected: true,
                state: "connected",
                why: null,
                account: { name: "Procyon" },
                links: [],
                code: null,
              },
              {
                service: "telegram",
                connected: true,
                state: "connected",
                why: null,
                account: { name: "@atlas_tx_bot" },
                links: [],
                code: { expires: "2026-12-11T10:33:00Z" },
              },
            ],
            alsoSendsTo:
              params?.action === "alsoSends"
                ? ((params.services as string[]) ?? [])
                : ["slack"],
            activity: [],
            ...(params?.action === "link"
              ? {
                  made: {
                    service: String(params.service),
                    code: "/link TX-8492-K7",
                    expires: "2026-12-11T10:33:00Z",
                    link: null,
                  },
                }
              : {}),
          },
        };
      case "bots.setQuietHours":
        return { ok: true, value: { botId: "b1", quietHours: (params?.quietHours as any) ?? null } };
      default:
        return { ok: true, value: {} };
    }
  };
}

const makeBot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  slug: name.toLowerCase(),
  name,
  roleTitle: "CTO",
  roleTemplateId: "cto",
  harness: "claude",
  model: "claude-sonnet-4-6",
  access: "askOutward",
  runsOn: "thisMac",
  reportsTo: "owner",
  worksIn: ["personal"],
  created: "2026-12-01T00:00:00Z",
  modified: "2026-12-11T10:00:00Z",
  ...extra,
});

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("PRO-638 Mobile Bots Authoring & Management UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  const byTestId = (id: string) => container.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
  const clickTestId = async (id: string) => {
    const el = byTestId(id);
    expect(el, `Expected element with testID="${id}"`).toBeTruthy();
    await act(async () => {
      el!.click();
    });
  };
  const typeTestId = async (id: string, value: string) => {
    const el = byTestId(id) as HTMLInputElement | null;
    expect(el, `Expected input with testID="${id}"`).toBeTruthy();
    await act(async () => {
      setInputValue(el!, value);
    });
  };

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.theme.palette = themePalette("Den", "dark");
    mocks.push.mockReset();
    mocks.replace.mockReset();
    mocks.navigate.mockReset();
    mocks.back.mockReset();
    mocks.alert.mockReset();
    mocks.setStringAsync.mockClear();
    mocks.params = { botId: "b1", name: "Atlas" };

    const { api } = makeHostApi(defaultRpcHandler());
    mocks.app = {
      activeHost: { id: "mac-1", hostName: "MacBook Pro", label: "MacBook Pro" },
      hosts: [
        { id: "mac-1", hostName: "MacBook Pro", label: "MacBook Pro" },
        { id: "studio-2", hostName: "Mac Studio", label: "Mac Studio" },
      ],
      connectionEpoch: 1,
      sessions: [],
      api,
    };

    mocks.overview = {
      offered: true,
      error: null,
      refresh: vi.fn(async () => undefined),
      value: {
        bots: {
          revision: 1,
          unreadable: 0,
          bots: [
            makeBot("b1", "Atlas"),
            makeBot("b2", "Vera", {
              roleTitle: "Security Auditor",
              roleTemplateId: "security-auditor",
              paused: { at: "2026-12-11T08:00:00Z", by: "owner" },
            }),
          ],
        },
        needsYou: { entries: [], counts: [] },
        team: [{ botId: "b1", working: "Reviewing PR #418" }],
      },
    };

    mocks.home = {
      offered: true,
      error: null,
      refresh: vi.fn(async () => undefined),
      value: {
        bot: makeBot("b1", "Atlas"),
        items: {
          botId: "b1",
          revision: 1,
          unreadable: 0,
          items: [
            {
              number: 42,
              title: "Refactor offline SQLite cache sealing",
              state: "inProgress",
              askedBy: "owner",
              addedBy: "owner",
              created: "2026-12-11T09:00:00Z",
              modified: "2026-12-11T10:07:00Z",
              spentUsd: 1.42,
              undelivered: [
                {
                  id: "u1",
                  at: "2026-12-11T10:10:00Z",
                  kind: "comment",
                  text: "Ping",
                  error: "Offline",
                },
              ],
            },
            {
              number: 39,
              title: "Update Expo SDK 53 config plugins",
              state: "done",
              askedBy: "owner",
              addedBy: "owner",
              created: "2026-12-10T09:00:00Z",
              modified: "2026-12-11T09:00:00Z",
              closed: "2026-12-11T09:15:00Z",
              spentUsd: 0.25,
            },
          ],
        },
        chats: [],
        duties: [
          {
            id: "d1",
            name: "PR Security & Triage Sweep",
            enabled: true,
            schedule: { kind: "preset", preset: "weekdays", hour: 9, minute: 0 },
            events: false,
            nextRunAt: "2026-12-11T14:00:00Z",
            lastOutcome: "completed",
          },
          {
            id: "d2",
            name: "Nightly Flaky Test Audit",
            enabled: true,
            schedule: { kind: "preset", preset: "daily", hour: 23, minute: 0 },
            events: false,
            nextRunAt: "2026-12-11T23:00:00Z",
            lastOutcome: "completed",
          },
        ],
        role: { text: "# Atlas — CTO\nGuard Phone RPC.", cut: false },
      },
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("shows New bot, Resume all, fleet status strip, and quick manage sheet on Bots tab for Driver hosts", async () => {
    const { api, calls } = makeHostApi(defaultRpcHandler());
    mocks.app.api = api;

    await act(async () => {
      root.render(<BotsScreen />);
    });

    expect(byTestId("hire-bot-button")).toBeTruthy();
    expect(byTestId("fleet-status-strip")?.textContent).toContain("1 active · 1 paused");
    expect(byTestId("fleet-status-strip")?.textContent).toContain("$6.25");

    await clickTestId("hire-bot-button");
    expect(mocks.push).toHaveBeenCalledWith("/bot/new");

    await clickTestId("bots-menu");
    await clickTestId("resume-all-bots");
    expect(calls.some((c) => c.method === "bots.resumeAll")).toBe(true);

    // Quick manage sheet -> Delete confirmation
    await clickTestId("manage-bot-b2");
    expect(byTestId("bot-manage-sheet")).toBeTruthy();
    // Where it runs, in words: the record's own value is an id.
    expect(byTestId("bot-manage-sheet")!.textContent).toContain("Runs on ");
    expect(byTestId("bot-manage-sheet")!.textContent).not.toContain("thisMac");
    await clickTestId("sheet-delete-trigger");
    await clickTestId("sheet-delete-confirm");
    expect(calls.some((c) => c.method === "bots.delete" && c.params?.id === "b2")).toBe(true);
  });

  it("removes desktop-only empty copy when botsManage is supported, and falls back gracefully on older hosts", async () => {
    mocks.overview.value.bots.bots = [];
    const { api } = makeHostApi(defaultRpcHandler());
    mocks.app.api = api;

    await act(async () => {
      root.render(<BotsScreen />);
    });
    expect(container.textContent).not.toContain("Add one on your");
    expect(byTestId("empty-hire-bot-button")).toBeTruthy();

    // Older host without botsManage
    const legacy = makeHostApi(
      defaultRpcHandler({
        "sync.capabilities": async () => ({ ok: true, value: { bots: 1 } }),
      }),
    );
    mocks.app.api = legacy.api;
    await act(async () => {
      root.render(<BotsScreen />);
    });
    expect(byTestId("hire-bot-button")).toBeNull();
    expect(container.textContent).toContain("Add one on your");
  });

  it("supports editable Role, Team Brief, and Memory editors with Edit/Preview toggle and conflict Reload/Overwrite", async () => {
    let roleAttempts = 0;
    const { api, calls } = makeHostApi(
      defaultRpcHandler({
        "bots.writeRole": async (_m, params) => {
          roleAttempts += 1;
          if (roleAttempts === 1) {
            return { ok: false, refusal: { code: "conflict", message: "Changed on desktop" } };
          }
          expect(params?.expectedHash).toBeUndefined();
          return { ok: true, value: { bot: makeBot("b1", "Atlas"), hash: "role-h3", mtimeMs: 400 } };
        },
      }),
    );
    mocks.app.api = api;

    await act(async () => {
      root.render(<BotScreen />);
    });

    // Open Inspector -> Setup -> Role subsection — desktop-only notice must be gone.
    await clickTestId("quick-open-setup");
    await clickTestId("setup-section-role");
    expect(container.textContent).not.toContain("The role is edited on");
    expect(byTestId("role-editor")).toBeTruthy();
    expect(byTestId("brief-editor")).toBeTruthy();

    // Toggle Role to Preview and back to Edit
    await clickTestId("role-tab-preview");
    expect(byTestId("role-preview")?.textContent).toContain("Atlas — CTO");
    await clickTestId("role-tab-edit");

    // Edit Role -> triggers conflict -> click Overwrite -> forces writeRole
    await typeTestId("role-input", "# Atlas — Updated");
    await clickTestId("role-save");
    expect(byTestId("role-conflict")).toBeTruthy();
    await clickTestId("role-conflict-overwrite");
    expect(roleAttempts).toBe(2);
    expect(byTestId("role-conflict")).toBeNull();

    // Edit Team Brief and save
    await typeTestId("brief-input", "## Updated Team Brief");
    await clickTestId("brief-save");
    expect(calls.some((c) => c.method === "bots.writeBrief")).toBe(true);

    // Memory subsection: quick add note
    await clickTestId("setup-section-memory");
    expect(byTestId("memory-editor")).toBeTruthy();
    await typeTestId("memory-quick-note-input", "Never expose chat tokens");
    await clickTestId("memory-quick-note-add");
    expect(
      calls.some(
        (c) => c.method === "bots.writeMemory" && c.params?.addNote === "Never expose chat tokens",
      ),
    ).toBe(true);
  });

  it("manages Duties CRUD, inline toggle, Run now feedback, Delete confirmation, and Upcoming Schedule timeline", async () => {
    const { api, calls } = makeHostApi(defaultRpcHandler());
    mocks.app.api = api;

    await act(async () => {
      root.render(<BotScreen />);
    });

    await clickTestId("quick-open-duties");
    expect(container.textContent).not.toContain("Duties are added and changed on");

    // + New duty -> /bot/duty
    await clickTestId("new-duty-button");
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/bot/duty",
      params: { botId: "b1", botName: "Atlas" },
    });

    // Inline toggle
    await clickTestId("duty-toggle-d1");
    expect(
      calls.some(
        (c) => c.method === "bots.dutyToggle" && c.params?.dutyId === "d1" && c.params?.enabled === false,
      ),
    ).toBe(true);

    // Run now -> active running feedback
    await clickTestId("duty-run-now-d1");
    expect(calls.some((c) => c.method === "bots.dutyRunNow" && c.params?.dutyId === "d1")).toBe(true);
    expect(byTestId("duty-running-d1")?.textContent).toContain("Running #7");

    // Delete with confirmation
    await clickTestId("duty-delete-d2");
    expect(byTestId("duty-delete-confirm-d2")).toBeTruthy();
    await clickTestId("duty-delete-confirm-btn-d2");
    expect(calls.some((c) => c.method === "bots.dutyDelete" && c.params?.dutyId === "d2")).toBe(true);

    // Upcoming Schedule timeline view
    await clickTestId("duties-view-schedule");
    expect(byTestId("duties-schedule-timeline")).toBeTruthy();
    expect(byTestId("timeline-entry-d1")).toBeTruthy();
    expect(byTestId("duties-schedule-timeline")?.textContent).toContain("Quiet 22:00–07:30");
  });

  it("handles Give work, Backlog actions (Comment/Resend/Stop/Reopen), Handoffs, Spend, Quiet Hours, Chat Apps (no tokens), and Edit/Move/Delete", async () => {
    const { api, calls } = makeHostApi(defaultRpcHandler());
    mocks.app.api = api;
    // Also exercise Light Den theme
    mocks.theme.palette = themePalette("Den", "light");

    await act(async () => {
      root.render(<BotScreen />);
    });

    // Slim persistent header shows Name · Role, active session, live spend, and Inspector toggle
    expect(byTestId("bot-detail-header")?.textContent).toContain("Atlas · CTO");
    expect(byTestId("bot-header-spend")?.textContent).toContain("$4.82");

    // Open Inspector -> Work tab (default)
    await clickTestId("quick-open-work");
    expect(byTestId("bot-inspector-sheet")).toBeTruthy();

    // Give work item
    await typeTestId("give-work-title", "Audit Relay 1 MiB frame chunking");
    await typeTestId("give-work-summary", "Add Vitest regression");
    await clickTestId("give-work-submit");
    expect(
      calls.some(
        (c) =>
          c.method === "bots.itemGive" &&
          c.params?.title === "Audit Relay 1 MiB frame chunking",
      ),
    ).toBe(true);

    // Backlog Comment, Resend, Stop, Reopen
    await typeTestId("item-comment-input-42", "Check iOS keychain");
    await clickTestId("item-comment-send-42");
    expect(
      calls.some(
        (c) => c.method === "bots.itemComment" && c.params?.number === 42 && c.params?.text === "Check iOS keychain",
      ),
    ).toBe(true);

    await clickTestId("item-resend-42");
    expect(calls.some((c) => c.method === "bots.itemResend" && c.params?.number === 42)).toBe(true);

    await clickTestId("item-stop-42");
    expect(calls.some((c) => c.method === "bots.itemStop" && c.params?.number === 42)).toBe(true);

    await clickTestId("item-reopen-39");
    expect(calls.some((c) => c.method === "bots.itemReopen" && c.params?.number === 39)).toBe(true);

    // Handoff inspect, stop & undelivered resend
    await clickTestId("handoff-inspect-14");
    expect(byTestId("handoff-detail-14")?.textContent).toContain("Confirm zero token exposure");
    await clickTestId("handoff-stop-14");
    expect(
      calls.some((c) => c.method === "bots.handoffAction" && c.params?.action === "stop" && c.params?.number === 14),
    ).toBe(true);
    await clickTestId("handoff-resend-msg-99");
    expect(
      calls.some((c) => c.method === "bots.handoffAction" && c.params?.action === "resend" && c.params?.message === "msg-99"),
    ).toBe(true);

    // Settings tab: Spend, Quiet Hours, Chat Apps, Edit/Move/Delete
    await clickTestId("inspector-tab-setup");
    await clickTestId("setup-section-settings");

    // Spend summary
    expect(byTestId("bot-spend-today")?.textContent).toBe("$4.82");

    // Quiet hours validation + save
    await typeTestId("quiet-hours-from", "99:99");
    await clickTestId("quiet-hours-save");
    expect(byTestId("quiet-hours-error")?.textContent).toMatch(/HH:MM/i);
    await typeTestId("quiet-hours-from", "21:30");
    await clickTestId("quiet-hours-save");
    expect(calls.some((c) => c.method === "bots.setQuietHours")).toBe(true);

    // Chat apps: toggle alsoSends & generate one-time link code (no tokens exposed)
    await clickTestId("chat-app-also-sends-telegram");
    expect(
      calls.some((c) => c.method === "bots.chatAppUpdate" && c.params?.action === "alsoSends"),
    ).toBe(true);
    await clickTestId("chat-app-link-telegram");
    expect(byTestId("chat-app-code-telegram")?.textContent).toContain("/link TX-8492-K7");
    expect(byTestId("bot-chat-apps-card")?.textContent).not.toMatch(/xoxb-|botToken|appToken/i);

    // Edit bot settings, Move bot, Delete bot
    await typeTestId("edit-bot-name", "Atlas Prime");
    await clickTestId("edit-bot-save");
    expect(calls.some((c) => c.method === "bots.update")).toBe(true);

    await clickTestId("move-bot-toggle");
    await clickTestId("move-target-machine:studio-2");
    expect(
      calls.some((c) => c.method === "bots.move" && c.params?.destination === "machine:studio-2"),
    ).toBe(true);

    await clickTestId("delete-bot-trigger");
    await clickTestId("delete-bot-confirm");
    expect(calls.some((c) => c.method === "bots.delete" && c.params?.id === "b1")).toBe(true);
    expect(mocks.back).toHaveBeenCalled();
  });

  it("hires a new bot through the 3-step wizard (/bot/new)", async () => {
    const { api, calls } = makeHostApi(defaultRpcHandler());
    mocks.app.api = api;

    await act(async () => {
      root.render(<HireBotScreen />);
    });

    // Step 1: pick Security Auditor template
    await clickTestId("bot-template-security-auditor");
    await clickTestId("wizard-next-identity");

    // Step 2: enter name and role summary
    await typeTestId("hire-bot-name", "Sentinel");
    await typeTestId("hire-bot-role-text", "Audit auth boundaries.");
    await clickTestId("wizard-next-runtime");

    // Step 3: configure access + quiet hours + hire
    // The computer asks about an edit too, not only about messages and pull requests.
    expect(byTestId("hire-access-askOutward")?.textContent).toContain("Asks before anything but a read, an edit too");
    await clickTestId("hire-access-readReport");
    await clickTestId("hire-quiet-toggle");
    await typeTestId("hire-quiet-from", "22:00");
    await typeTestId("hire-quiet-to", "07:00");
    await clickTestId("hire-bot-submit");

    const createCall = calls.find((c) => c.method === "bots.create");
    expect(createCall?.params).toMatchObject({
      roleTemplateId: "security-auditor",
      name: "Sentinel",
      access: "readReport",
      quietHours: { from: "22:00", to: "07:00" },
    });
    expect(mocks.replace).toHaveBeenCalledWith({
      pathname: "/bot/[botId]",
      params: { botId: "b-new", name: "Sentinel" },
    });
  });

  it("creates and updates duties with Preset, Custom cron, and GitHub/Linear Event triggers (/bot/duty)", async () => {
    const { api, calls } = makeHostApi(defaultRpcHandler());
    mocks.app.api = api;
    mocks.params = { botId: "b1", botName: "Atlas" };

    await act(async () => {
      root.render(<BotDutyScreen />);
    });

    // Switch to Events mode -> GitHub PR trigger -> create
    await typeTestId("duty-name-input", "PR Security Sweep");
    await typeTestId("duty-prompt-input", "Review auth diffs.");
    await clickTestId("duty-mode-events");
    await typeTestId("duty-event-repo", "terminalx/app");
    await clickTestId("duty-save-button");

    const createCall = calls.find((c) => c.method === "bots.dutyCreate");
    expect(createCall?.params?.id).toBe("b1");
    expect((createCall?.params?.input as any)?.wake?.source).toMatchObject({
      kind: "githubPullRequest",
      repo: "terminalx/app",
    });
    expect(mocks.back).toHaveBeenCalled();

    // Edit existing duty with Custom cron -> update
    mocks.back.mockReset();
    mocks.params = {
      botId: "b1",
      botName: "Atlas",
      dutyId: "d1",
      name: "Hourly Sweep",
      scheduleKind: "cron",
      cron: "*/15 * * * *",
    };
    await act(async () => {
      root.render(<BotDutyScreen />);
    });
    await typeTestId("duty-prompt-input", "Check build queue.");
    await clickTestId("duty-save-button");
    expect(calls.some((c) => c.method === "bots.dutyUpdate" && c.params?.dutyId === "d1")).toBe(true);
    expect(mocks.back).toHaveBeenCalled();
  });

  it("enforces read-only Viewer scope on Bots tab and Bot Detail, and reloads cleanly on Role conflict", async () => {
    const viewer = makeHostApi(
      defaultRpcHandler({
        "status.get": async () => ({
          ok: true,
          value: { protocolVersion: 1, product: "terminalx", deviceScope: "viewer" },
        }),
      }),
    );
    mocks.app.api = viewer.api;

    await act(async () => {
      root.render(<BotsScreen />);
    });
    expect(byTestId("hire-bot-button")).toBeNull();
    await clickTestId("bots-menu");
    expect(byTestId("bots-group-by-status")).toBeTruthy();
    expect(byTestId("resume-all-bots")).toBeNull();
    expect(byTestId("pause-all-bots")).toBeNull();
    expect(byTestId("manage-bot-b1")).toBeNull();

    // Conflict reload flow on Driver device
    let memoryReads = 0;
    const conflictHost = makeHostApi(
      defaultRpcHandler({
        "bots.memory": async () => {
          memoryReads += 1;
          return {
            ok: true,
            value: {
              botId: "b1",
              role: {
                path: "ROLE.md",
                text: `# Atlas v${memoryReads}`,
                limit: 8192,
                shownLimit: 8192,
                cut: 0,
                hash: `role-h${memoryReads}`,
                mtimeMs: 200 * memoryReads,
                editable: true,
                bytes: 12,
                overLimit: false,
                problem: null,
                templateTitle: "CTO",
                versions: [],
              },
              memory: {
                off: false,
                budget: 80,
                readLimit: 4096,
                workingPlace: "bot",
                read: 1,
                places: [],
                topics: [],
              },
              changes: [],
              totalChanges: 0,
              unreadableChanges: 0,
              secrets: [],
            },
          };
        },
        "bots.writeRole": async () => ({
          ok: false,
          refusal: { code: "conflict", message: "External edit detected" },
        }),
      }),
    );
    mocks.app.api = conflictHost.api;
    await act(async () => {
      root.render(<BotScreen />);
    });
    await clickTestId("quick-open-setup");
    await clickTestId("setup-section-role");
    await typeTestId("role-input", "# Atlas local edit");
    await clickTestId("role-save");
    expect(byTestId("role-conflict")).toBeTruthy();
    await clickTestId("role-conflict-reload");
    expect(byTestId("role-conflict")).toBeNull();
    expect((byTestId("role-input") as HTMLInputElement).value).toBe("# Atlas v2");
  });

  it("defaults Bot Detail to Chat-first with inline Needs you card and Look around Suggestions Start/Dismiss in Inspector Work", async () => {
    const { api, calls } = makeHostApi(
      defaultRpcHandler({
        "bots.suggestions": async () => ({
          ok: true,
          value: {
            botId: "b1",
            unreadable: 0,
            suggestions: [
              {
                number: 1,
                title: "Add retry backoff to relay reconnects",
                why: "Observed 3 reconnect bursts during cellular handoff",
                state: "open",
                created: "2026-12-11T10:15:00Z",
                from: { kind: "lookAround" },
              },
              {
                number: 2,
                title: "Prune stale E2E fixtures",
                why: "4 unused snapshot fixtures remain from v0.1",
                state: "open",
                created: "2026-12-11T09:40:00Z",
                from: { kind: "lookAround" },
              },
            ],
          },
        }),
      }),
    );
    mocks.app.api = api;
    mocks.home.value.chats = [
      {
        sessionId: "s-home",
        tabId: "t-home",
        title: "Home chat",
        modified: "2026-12-11T10:20:00Z",
        home: true,
        duty: false,
        running: true,
      },
    ];
    mocks.home.value.items.items.unshift({
      number: 51,
      title: "Roll out relay chunking",
      state: "needsYou",
      askedBy: "owner",
      addedBy: "b1",
      created: "2026-12-11T10:18:00Z",
      modified: "2026-12-11T10:22:00Z",
      spentUsd: 0.35,
      question: {
        id: "q51",
        text: "Enable chunking for all paired phones?",
        answers: ["Wait", "Enable now"],
        recommended: 1,
        asked: "2026-12-11T10:22:00Z",
      },
    });

    await act(async () => {
      root.render(<BotScreen />);
    });

    // Default view is Chat-first with inline Needs you card and Inspector closed
    expect(byTestId("bot-chat-first-view")).toBeTruthy();
    expect(byTestId("bot-inspector-sheet")).toBeNull();
    expect(byTestId("bot-inline-needs-you")?.textContent).toContain(
      "Enable chunking for all paired phones?",
    );
    expect(byTestId("bot-header-session")?.textContent).toContain("Needs you");
    expect(byTestId("bot-conversations")?.textContent).toContain("Home chat");
    expect(byTestId("bot-header-spend")?.textContent).toContain("$4.82");
    expect(byTestId("bot-suggestions-teaser")?.textContent).toContain("2 to review");

    // Open Inspector via the Look around teaser -> surfaces Suggestions with 1-tap Start and Dismiss
    await clickTestId("bot-suggestions-teaser");
    expect(byTestId("bot-inspector-sheet")).toBeTruthy();
    expect(byTestId("suggestion-card-1")?.textContent).toContain(
      "Add retry backoff to relay reconnects",
    );
    expect(byTestId("suggestion-card-2")?.textContent).toContain("Prune stale E2E fixtures");

    // 1-tap Start invokes bots.itemGive and removes started suggestion
    await clickTestId("suggestion-start-1");
    expect(
      calls.some(
        (c) =>
          c.method === "bots.itemGive" &&
          c.params?.title === "Add retry backoff to relay reconnects" &&
          c.params?.start === true,
      ),
    ).toBe(true);
    expect(byTestId("suggestion-card-1")).toBeNull();

    // 1-tap Dismiss removes suggestion #2 cleanly
    await clickTestId("suggestion-dismiss-2");
    expect(byTestId("suggestion-card-2")).toBeNull();
  });
});
