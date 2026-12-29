// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import AgentsScreen from "../app/cloud/grok-build/index";
import AgentScreen from "../app/cloud/grok-build/[agentId]";
import NewAgentScreen from "../app/cloud/grok-build-new";
import ProviderScreen from "../app/cloud/grok-build-provider";
import { CloudApiError } from "./cloud/api";
import { stage } from "./ui/testing/kit";

const mocks = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  push: vi.fn(),
  replace: vi.fn(),
  open: vi.fn(async (_url: string) => undefined),
  alert: vi.fn(),
  keys: 0,
  catalog: null as any,
  organizations: [{ organization: { orgId: "org-1", name: "Acme" } }] as any[],
}));
vi.mock("react-native", async () => ({ ...(await import("@mobile/ui/testing/native")), Alert: { alert: mocks.alert }, RefreshControl: () => null }));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("expo-router", () => ({
  Stack: { Screen: ({ options }: any) => <div data-testid="header" data-title={options.title} /> },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}));
vi.mock("expo-web-browser", () => ({ openBrowserAsync: mocks.open }));
vi.mock("expo-clipboard", () => ({ getStringAsync: async () => "" }));
vi.mock("expo-crypto", () => ({ randomUUID: () => `key-${++mocks.keys}` }));
vi.mock("@mobile/cloud/CloudProvider", () => ({ useCloudCatalog: () => mocks.catalog, useCatalogSnapshot: () => ({ organizations: mocks.organizations }) }));
vi.mock("@mobile/ui/primitives", async (actual) => ({ ...(await actual<typeof import("@mobile/ui/primitives")>()), Screen: ({ children, testID }: any) => <div data-testid={testID}>{children}</div> }));

const page = stage();
const text = () => page.container.textContent ?? "";
const labelled = (label: string) => page.container.querySelector(`[aria-label="${label}"]`);
const button = (label: string) => labelled(label) ?? [...page.container.querySelectorAll('[role="button"]')].find((item) => item.textContent === label) ?? null;
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const type = async (label: string, value: string) => {
  const input = page.container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const provider = (over: Record<string, unknown> = {}) => ({
  availability: "available", canManage: true, credentialFields: [], platforms: [],
  connection: { keyName: "Team key", keyOwner: "service-account", credentialFingerprint: "sha256:9c41e07a" }, ...over,
});
const agent = (over: Record<string, unknown> = {}) => ({
  id: "a1", name: "Record the checkout", status: "finished", repository: "https://github.com/acme/shop", branch: null, pushedBranch: "agent/checkout",
  platform: "ubuntu", model: null, prUrl: "https://example.com/pr/1", webUrl: "https://example.com/desktop", canManage: true, ...over,
});
const run = (over: Record<string, unknown> = {}) => ({ id: "r1", status: "finished", result: "All checks pass.", ...over });
const offline = () => new CloudApiError("cloud_workspace_unavailable", null as any);
const serve = (api: Record<string, unknown>) => { mocks.catalog = { api: { grokBuildModels: async () => [], ...api } }; };

beforeEach(() => {
  mocks.params = { orgId: "org-1", agentId: "a1" };
  mocks.push.mockClear(); mocks.replace.mockClear(); mocks.open.mockClear(); mocks.alert.mockClear();
});

it("lists the agents with how each stands, and opens one", async () => {
  serve({ grokBuildProvider: async () => provider(), grokBuildAgents: async () => ({ agents: [agent(), agent({ id: "a2", name: "Fix the build", status: "error" })] }) });
  await page.show(<AgentsScreen />);
  await settle();
  expect(page.byId("header")!.getAttribute("data-title")).toBe("Grok Build agents");
  expect(page.byId("grok-build-mobile-agent-a1")!.textContent).toBe("Record the checkoutFinishedUbuntu · acme/shop · agent/checkout");
  expect(page.byId("grok-build-mobile-agent-a2")!.textContent).toContain("Failed");
  await page.press(page.byId("grok-build-mobile-agent-a1"));
  expect(mocks.push).toHaveBeenLastCalledWith({ pathname: "/cloud/grok-build/[agentId]", params: { orgId: "org-1", agentId: "a1" } });
  await page.press(page.byId("grok-build-list-launch-btn"));
  expect(mocks.push).toHaveBeenLastCalledWith({ pathname: "/cloud/grok-build-new", params: { orgId: "org-1" } });
});

it("says only that loading failed, not that no key is connected, and tries again", async () => {
  const read = vi.fn(async () => provider() as unknown).mockRejectedValueOnce(offline());
  serve({ grokBuildProvider: read, grokBuildAgents: async () => ({ agents: [agent()] }) });
  await page.show(<AgentsScreen />);
  await settle();
  expect(page.container.querySelector('[role="alert"]')!.textContent).toContain("Could not reach the TerminalX cloud service");
  expect(text()).not.toMatch(/connect a|connect grok build|not connected/i);
  await page.press(button("Try again"));
  await settle();
  expect(page.byId("grok-build-mobile-agent-a1")).not.toBeNull();
  expect(page.container.querySelector('[role="alert"]')).toBeNull();
});

it.each([
  ["not-connected", "Connect Grok Build"],
  ["attention-required", "Fix the key"],
])("leads to the key when it is %s", async (availability, label) => {
  serve({ grokBuildProvider: async () => provider({ availability, connection: null }) });
  await page.show(<AgentsScreen />);
  await settle();
  expect(page.byId("grok-build-list-provider-btn")!.textContent).toBe(label);
  expect(page.byId("grok-build-list-launch-btn")).toBeNull();
  await page.press(page.byId("grok-build-list-provider-btn"));
  expect(mocks.push).toHaveBeenCalledExactlyOnceWith({ pathname: "/cloud/grok-build-provider", params: { orgId: "org-1" } });
});

it("shows an agent's result and artifacts, opens its pages, and sends a follow-up", async () => {
  const send = vi.fn(async () => ({ agent: agent({ status: "running" }), run: run({ status: "running", result: null }) }));
  serve({ grokBuildAgent: async () => ({ agent: agent(), latestRun: run() }), grokBuildArtifacts: async () => [{ path: "videos/checkout.mp4", sizeBytes: 1536 }], grokBuildSendFollowUp: send, grokBuildArtifactDownload: async () => ({ url: "https://example.com/file" }) });
  await page.show(<AgentScreen />);
  await settle();
  expect(text()).toContain("All checks pass.");
  await page.press(button("Open desktop"));
  expect(mocks.open).toHaveBeenLastCalledWith("https://example.com/desktop");
  await page.press(button("Open pull request"));
  expect(mocks.open).toHaveBeenLastCalledWith("https://example.com/pr/1");
  await page.press(labelled("Open videos/checkout.mp4"));
  await settle();
  expect(mocks.open).toHaveBeenLastCalledWith("https://example.com/file");
  await type("Follow-up", "Also check the cart");
  await page.press(button("Send follow-up"));
  await settle();
  expect(send).toHaveBeenCalledExactlyOnceWith("org-1", "a1", { prompt: "Also check the cart" });
  expect(text()).toContain("You can send a follow-up when this run has finished.");
  expect(button("Cancel run")).not.toBeNull();
});

it("archives only after a yes", async () => {
  const archive = vi.fn(async () => ({ agent: agent({ status: "archived" }) }));
  serve({ grokBuildAgent: async () => ({ agent: agent(), latestRun: run() }), grokBuildArtifacts: async () => [], grokBuildArchiveAgent: archive });
  await page.show(<AgentScreen />);
  await settle();
  await page.press(button("Archive…"));
  expect(archive).not.toHaveBeenCalled();
  const [, , choices] = mocks.alert.mock.calls[0];
  await act(async () => { choices.find((choice: any) => choice.style === "destructive").onPress(); });
  await settle();
  expect(archive).toHaveBeenCalledExactlyOnceWith("org-1", "a1");
  expect(text()).toContain("Archived");
  expect(button("Archive…")).toBeNull();
});

it("tries an agent again that could not be read", async () => {
  const read = vi.fn(async () => ({ agent: agent(), latestRun: run() }) as unknown).mockRejectedValueOnce(offline());
  serve({ grokBuildAgent: read, grokBuildArtifacts: async () => [] });
  await page.show(<AgentScreen />);
  await settle();
  expect(text()).toContain("The agent could not be opened");
  await page.press(button("Try again"));
  await settle();
  expect(text()).toContain("Record the checkout");
});

it("starts an agent, and asks again under the same key when no answer came", async () => {
  const start = vi.fn(async (..._args: unknown[]) => ({ agent: agent() }) as unknown).mockRejectedValueOnce(offline());
  serve({ grokBuildLaunchAgent: start });
  await page.show(<NewAgentScreen />);
  await settle();
  await type("Task", "Run the tests");
  await type("GitHub repository", "shop");
  expect(text()).toContain("Enter a GitHub repository URL");
  await type("GitHub repository", "https://github.com/acme/shop");
  await page.press(page.byId("grok-build-mobile-os-windows"));
  expect(text()).toContain("Windows VMs always start from the default branch.");
  expect(page.byId("grok-build-mobile-launch-btn")!.textContent).toBe("Start on Windows");
  await page.press(page.byId("grok-build-mobile-launch-btn"));
  await settle();
  expect(text()).toContain("It is not certain that the agent started");
  expect(page.byId("grok-build-mobile-launch-btn")!.textContent).toBe("Try again");
  await page.press(page.byId("grok-build-mobile-launch-btn"));
  await settle();
  expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  expect(start.mock.calls[0][2]).toEqual({ repository: "https://github.com/acme/shop", platform: "windows", prompt: "Run the tests", branch: null, model: null, autoCreatePr: true });
  expect(mocks.replace).toHaveBeenCalledExactlyOnceWith({ pathname: "/cloud/grok-build/[agentId]", params: { orgId: "org-1", agentId: "a1" } });
});

it("says whose key it is, and checks it", async () => {
  const check = vi.fn(async () => provider());
  serve({ grokBuildProvider: async () => provider(), grokBuildRevalidate: check });
  await page.show(<ProviderScreen />);
  await settle();
  expect(text()).toContain("Connected");
  expect(text()).toContain("Team key");
  expect(text()).toContain("A service account");
  await page.press(button("Check key"));
  await settle();
  expect(check).toHaveBeenCalledExactlyOnceWith("org-1");
  expect(text()).toContain("The key works.");
});

it("does not say who may connect when the key could not be read", async () => {
  const read = vi.fn(async () => provider({ availability: "not-connected", canManage: false, connection: null }) as unknown).mockRejectedValueOnce(offline());
  serve({ grokBuildProvider: read });
  await page.show(<ProviderScreen />);
  await settle();
  expect(text()).not.toContain("Ask an owner or admin");
  await page.press(button("Try again"));
  await settle();
  expect(text()).toContain("Ask an owner or admin of the organization to connect a Grok Build key.");
});
