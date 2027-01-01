// @vitest-environment jsdom
import { act, useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import NewSessionScreen from "../app/session/new";
import { stage } from "@mobile/ui/testing/kit";

// Where a new session starts when this phone is paired with more than one machine.
const mocks = vi.hoisted(() => ({ app: {} as any, replace: vi.fn() }));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("react-native", async () => await import("@mobile/ui/testing/native"));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("expo-router", () => ({ Stack: { Screen: () => null }, useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]), useLocalSearchParams: () => ({}), useRouter: () => ({ push: vi.fn(), replace: mocks.replace, navigate: vi.fn(), dismissTo: vi.fn() }) }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "draft-1" }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(), hasImageAsync: async () => false, getImageAsync: async () => null }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn(), launchCameraAsync: vi.fn(), requestCameraPermissionsAsync: vi.fn(async () => ({ granted: true })) }));
vi.mock("expo-file-system", () => ({ File: class { async base64() { return ""; } } }));
vi.mock("@mobile/pairing/account", () => ({ accountHostIdentityMatches: () => true }));

const page = stage();
const host = (id: string, name: string) => ({ id, label: name, hostName: name, publicKeyB64: id, lastConnectedAt: id === "here" ? 9 : 1, provenance: { kind: "explicit" } });
const HERE = host("here", "Studio");
const THERE = host("there", "Build server");
const machineApi = (at: string, cpuPercent: number, availableMemoryMb: number) => ({
  features: vi.fn(async () => ({ sessionCreate: 1 })), onFeaturesChanged: () => () => {}, onSettingsChanged: () => () => {},
  hasStatsResources: vi.fn(async () => true),
  statusResources: vi.fn(async () => ({ host: { totalMemoryMb: 32_000, availableMemoryMb, cores: 8, cpuPercent } })),
  newSessionOptions: vi.fn(async (): Promise<unknown> => ({
    projects: [{ id: `api-${at}`, name: "api", git: true, repository: "repo-api", lastUsed: true }],
    agents: [{ id: "claude", name: "Claude Code", available: true, installHint: "", effort: false, permissionModes: false, models: [{ id: "opus", label: "Opus", isDefault: true, efforts: [], defaultEffort: null }] }],
    modes: [{ id: "manual", label: "Ask every time" }], defaultMode: "manual", nativeCodex: false,
  })),
  createSession: vi.fn(async () => ({ created: true, sessionId: "s-1", tabId: "t-1", title: "Fix", native: false, queued: false })),
});
let here: ReturnType<typeof machineApi>;
let there: ReturnType<typeof machineApi>;

beforeEach(() => {
  mocks.replace.mockReset();
  here = machineApi("here", 96, 1_000);
  there = machineApi("there", 3, 31_000);
  const snapshot = { hosts: { here: { stage: "connected", sessions: [], listed: true, transport: "direct" }, there: { stage: "connected", sessions: [], listed: true, transport: "direct" } } };
  mocks.app = {
    ready: true, session: null, hosts: [HERE, THERE], accountHosts: [], accountMachinePrefs: {}, activeHost: HERE, connectionStage: "connected", sessions: [], sessionsRead: true, online: true, logs: [],
    connectHost: vi.fn(async () => true), refreshSessions: vi.fn(async () => undefined), watchMachines: vi.fn(() => () => undefined), api: here,
    hostPool: { subscribe: () => () => undefined, getSnapshot: () => snapshot, getApi: (id: string) => (id === "there" ? there : here) },
  };
});
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
const machine = () => page.byId("new-session-machine");
const write = async (label: string, value: string) => {
  const field = page.container.querySelector(`[aria-label='${label}']`) as HTMLInputElement;
  expect(field, label).not.toBeNull();
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
};
/** A press on what says just this, in the sheet where one is open. */
const press = async (label: string) => {
  const within = page.container.querySelector("[data-modal]") ?? page.container;
  const found = [...within.querySelectorAll<HTMLElement>("*")].filter((item) => item.textContent === label || item.getAttribute("aria-label") === label).pop();
  expect(found, label).toBeDefined();
  await act(async () => { found!.click(); });
};

it("suggests the machine with the most free, starts the session there and goes to that machine", async () => {
  await page.show(<NewSessionScreen />);
  await settle();
  expect(machine()!.textContent).toContain("Build server · suggested");
  await write("First message", "Fix the login redirect");
  await press("Start session");
  await settle();
  expect(here.createSession).not.toHaveBeenCalled();
  expect(there.createSession).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId: "api-there", useWorktree: true }, text: "Fix the login redirect" }), "draft-1");
  expect(mocks.app.connectHost).toHaveBeenCalledExactlyOnceWith(THERE);
});

it("lets the person choose another machine and keeps what they wrote", async () => {
  await page.show(<NewSessionScreen />);
  await settle();
  await write("First message", "Fix the login redirect");
  await page.press(machine());
  await press("Studio");
  await settle();
  expect(machine()!.textContent).toContain("Studio");
  expect(machine()!.textContent).not.toContain("suggested");
  await press("Start session");
  await settle();
  expect(here.createSession).toHaveBeenCalledWith(expect.objectContaining({ text: "Fix the login redirect" }), "draft-1");
  expect(there.createSession).not.toHaveBeenCalled();
  expect(mocks.app.connectHost).not.toHaveBeenCalled();
});

it("goes back to the machine before when the chosen one cannot start sessions, and says why", async () => {
  here = machineApi("here", 3, 31_000); mocks.app.api = here;
  there.newSessionOptions.mockResolvedValue(null);
  await page.show(<NewSessionScreen />);
  await settle();
  await page.press(machine());
  await press("Build server");
  await settle();
  expect(machine()!.textContent).toContain("Studio");
  expect(page.container.textContent).toContain("Build server does not start sessions for this phone yet.");
});

it("does not offer to start the same session twice when the phone cannot switch to its machine", async () => {
  mocks.app.connectHost.mockResolvedValue(false);
  await page.show(<NewSessionScreen />);
  await settle();
  await write("First message", "Fix the login redirect");
  await press("Start session");
  await settle();
  expect(page.container.textContent).toContain("The session started on Build server, but the phone could not switch to it.");
  await press("Start session");
  await settle();
  expect(there.createSession).toHaveBeenCalledTimes(1);
});

it("has no machine to choose where there is only one", async () => {
  mocks.app.hosts = [HERE];
  await page.show(<NewSessionScreen />);
  await settle();
  expect(machine()).toBeNull();
  expect(there.newSessionOptions).not.toHaveBeenCalled();
});
