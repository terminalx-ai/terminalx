// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AgentLoginsScreen from "../app/agent-logins/index";
import AgentLoginScreen from "../app/agent-logins/[provider]";
import { GITHUB_RETURN_URL } from "./cloud/github";
import { account } from "./cloud/testing/account";
import { NORTHWIND, northwind } from "./cloud/testing/github";
import { credential } from "./cloud/testing/login-service";
import { stage } from "./ui/testing/kit";

const mocks = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  push: vi.fn(),
  back: vi.fn(),
  dismissTo: vi.fn(),
  catalog: null as unknown,
  sheets: [] as { url: string; returnUrl: string; options: unknown; end(result: { type: string; url?: string }): void; open: boolean }[],
  pages: [] as string[],
}));

vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return {
    Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; gestureEnabled?: boolean; headerTitle?: () => ReactNode } }) => <div data-testid="screen-header" data-title={options.title} data-header-shown={String(options.headerShown ?? "")} data-swipe={String(options.gestureEnabled ?? "")}>{options.headerTitle?.()}</div> },
    useLocalSearchParams: () => mocks.params,
    useRouter: () => ({ push: mocks.push, back: mocks.back, dismissTo: mocks.dismissTo }),
    useFocusEffect: (run: () => void) => { useEffect(() => run(), [run]); },
    usePreventRemove: () => undefined,
  };
});
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: (url: string, returnUrl: string, options: unknown) =>
    new Promise((resolve) => {
      const sheet = { url, returnUrl, options, open: true, end: (result: { type: string; url?: string }) => { if (sheet.open) { sheet.open = false; resolve(result); } } };
      mocks.sheets.push(sheet);
    }),
  dismissAuthSession: () => { mocks.sheets.at(-1)?.end({ type: "dismiss" }); },
  openBrowserAsync: async (url: string) => { mocks.pages.push(url); return { type: "cancel" }; },
}));
vi.mock("expo-clipboard", () => ({ getStringAsync: async () => "", setStringAsync: async () => true }));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({ session: { user: { userId: "user-1" } } }) }));
vi.mock("@mobile/cloud/CloudProvider", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useCloudCatalog: () => mocks.catalog,
    useCatalogSnapshot: (catalog: { subscribe: (listener: () => void) => () => void; getSnapshot: () => unknown }) => useSyncExternalStore(catalog.subscribe, catalog.getSnapshot),
  };
});
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  return {
    ...native,
    KeyboardAvoidingView: native.View,
    ActivityIndicator: () => <i data-busy="true" />,
    Keyboard: { addListener: () => ({ remove: () => undefined }), dismiss: () => undefined },
    Modal: ({ children }: { children?: unknown }) => <div role="dialog">{children as never}</div>,
  };
});

const page = stage();
type Account = ReturnType<typeof account>;
let held: Account | null = null;
const pass = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (id: string) => { expect(page.byId(id), id).not.toBeNull(); await page.press(page.byId(id)); await pass(); };
const endSheet = async (result: { type: string; url?: string }) => { await act(async () => { mocks.sheets.at(-1)!.end(result); }); await pass(); };

async function setup(change?: (service: Account) => void) {
  const service = account({ role: "owner" });
  change?.(service);
  held = service;
  mocks.catalog = service.catalog;
  await service.catalog.refresh();
  return service;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(Date.UTC(2026, 10, 25, 10, 0, 0));
  mocks.params = { orgId: "org-1", provider: "github" };
  mocks.push.mockReset();
  mocks.back.mockReset();
  mocks.dismissTo.mockReset();
  mocks.sheets = [];
  mocks.pages = [];
});

afterEach(() => {
  held?.catalog.close();
  held = null;
  vi.useRealTimers();
});

describe("GitHub App authentication flow in Agent logins", () => {
  it("leads with the GitHub App connect flow instead of forcing a personal access token, completes OAuth callback, and chooses repositories", async () => {
    const service = await setup();
    await page.show(<AgentLoginScreen />);
    await pass();

    // Primary flow is GitHub App install/connect — NOT a personal access token input.
    expect(page.byId("github-app-login")).not.toBeNull();
    expect(page.byId("github-connect")).not.toBeNull();
    expect(page.byLabel("GitHub personal access token")).toBeNull();

    // Start GitHub App install flow in system auth session.
    await press("connect-github");
    expect(mocks.sheets).toHaveLength(1);
    expect(mocks.sheets[0]!.url).toContain("https://github.com/apps/terminalx-cloud/installations/new?state=");
    expect(mocks.sheets[0]!.returnUrl).toBe(GITHUB_RETURN_URL);

    // Server confirms installation and browser redirects back via terminalx://github-app/connect.
    service.github.finish("ghattempt_1", { connected: northwind });
    await endSheet({ type: "success", url: `${GITHUB_RETURN_URL}?attemptId=ghattempt_1` });

    expect(page.byId("github-outcome")!.textContent).toContain("Connected northwind-labs");
    expect(page.byId("github-installations")).not.toBeNull();

    // Choose repositories right from the same screen and save them.
    await press("choose-repositories");
    expect(page.byId("screen-header")!.dataset.headerShown).toBe("false");
    expect(page.byId("screen-header")!.dataset.swipe).toBe("false");
    await press("grant-northwind-labs/checkout");
    await press("grant-northwind-labs/api");
    await press("save-repositories");

    // Native header and swipe gesture are restored after closing ChooseRepositories.
    expect(page.byId("screen-header")!.dataset.headerShown).toBe("true");
    expect(page.byId("screen-header")!.dataset.swipe).toBe("true");
    expect(page.byId("github-installation-" + NORTHWIND)!.textContent).toContain("2 repositories chosen");
  });

  it("supports connecting an already-installed GitHub App via resumeUrl callback", async () => {
    const service = await setup();
    await page.show(<AgentLoginScreen />);
    await pass();

    await press("connect-installed");
    expect(mocks.sheets).toHaveLength(1);
    expect(mocks.sheets[0]!.url).toContain("https://github.com/login/oauth/authorize?");
    expect(mocks.sheets[0]!.returnUrl).toBe(GITHUB_RETURN_URL);

    service.github.finish("ghattempt_1", { connected: northwind });
    await endSheet({ type: "success", url: `${GITHUB_RETURN_URL}?attemptId=ghattempt_1` });

    expect(page.byId("github-outcome")!.textContent).toContain("Connected northwind-labs");
  });

  it("keeps personal access token available only as an optional secondary fallback and can switch back to GitHub App", async () => {
    await setup();
    await page.show(<AgentLoginScreen />);
    await pass();

    await press("use-github-token");
    expect(page.byLabel("GitHub personal access token")).not.toBeNull();
    expect(page.byId("switch-to-github-app")).not.toBeNull();

    await press("switch-to-github-app");
    expect(page.byId("github-app-login")).not.toBeNull();
    expect(page.byLabel("GitHub personal access token")).toBeNull();
  });

  it("shows a legacy stored personal access token under optional fallback without blocking GitHub App", async () => {
    await setup((service) => {
      service.state.credentials = [credential("github")];
    });
    await page.show(<AgentLoginScreen />);
    await pass();

    expect(page.byId("github-app-login")).not.toBeNull();
    expect(page.byId("github-connect")).not.toBeNull();
    expect(page.byId("github-saved-token-row")).not.toBeNull();

    await press("github-saved-token-row");
    expect(page.byId("saved-login")).not.toBeNull();
  });

  it("shows GitHub App status on the Agent logins list screen", async () => {
    const service = await setup();
    mocks.params = { orgId: "org-1" };
    await page.show(<AgentLoginsScreen />);
    await pass();
    expect(page.byId("agent-login-github")!.getAttribute("aria-label")).toBe("GitHub, Not connected, GitHub App, for private repositories");

    service.github.connectInstallation();
    service.github.choose(["checkout", "api"]);
    await page.show(<AgentLoginsScreen key="connected" />);
    await pass();
    expect(page.byId("agent-login-github")!.getAttribute("aria-label")).toBe("GitHub, Connected, GitHub App · northwind-labs · 2 repositories");
  });

  it("shows a retryable error instead of silently forcing PAT when /github-app fails transiently", async () => {
    const service = await setup((made) => {
      made.state.answer = (call) => (call.path === "/github-app" ? "offline" : undefined);
    });
    await page.show(<AgentLoginScreen />);
    await pass();
    expect(page.byId("github-app-failed")).not.toBeNull();
    expect(page.byLabel("GitHub personal access token")).toBeNull();

    service.state.answer = null;
    await press("github-retry");
    expect(page.byId("github-app-login")).not.toBeNull();
    expect(page.byId("github-connect")).not.toBeNull();
  });

  it("does not render duplicate connect-installed buttons when a follow-up connect attempt fails", async () => {
    const service = await setup((made) => {
      made.github.connectInstallation();
    });
    await page.show(<AgentLoginScreen />);
    await pass();
    await press("connect-another-github");
    service.github.finish("ghattempt_1", { canceled: "confirmation_page" });
    await endSheet({ type: "success", url: `${GITHUB_RETURN_URL}?attemptId=ghattempt_1` });
    expect(page.container.querySelectorAll('[data-testid="connect-installed"]')).toHaveLength(1);
  });
});
