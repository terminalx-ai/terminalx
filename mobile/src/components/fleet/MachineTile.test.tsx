// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { stage } from "@mobile/ui/testing/kit";
import { Glance } from "@mobile/components/desk/Glance";
import type { TightestLimit } from "@mobile/data/usage-limits";
import type { FleetMachine } from "@mobile/state/fleet";
import { MachinesHeadline, MachineTile } from "./MachineTile";

vi.mock("react-native", async () => await import("@mobile/ui/testing/native"));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());

vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@mobile/pairing/account", () => ({ accountHostIdentityMatches: () => true }));
vi.mock("expo-router", () => ({ useFocusEffect: () => undefined, useRouter: () => ({ push: () => undefined }) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const page = stage();
const entry = (over: object = {}, machine: object = {}): FleetMachine => ({
  machine: { kind: "paired", id: "m", name: "Build server", icon: "server", active: false, state: "Offline · last seen 2 hours ago", tone: "offline", connectBlocked: null, ...machine },
  connected: true, working: 3, waiting: 0, vitals: { cpu: 72.4, memory: 91, cores: 8, totalMemoryMb: 1, availableMemoryMb: 1, heardAt: 0 }, ...over,
}) as unknown as FleetMachine;
const draw = (value: FleetMachine, marked = true) => page.show(<MachineTile entry={value} connection="connected" marked={marked} onPress={() => undefined} onMenu={() => undefined} />);
const limit = { left: 18, name: "5 hours", agentName: "Claude", agent: "claude" } as TightestLimit;

it("says what the agents do and how much of the machine is in use, to the eye and to VoiceOver", async () => {
  await draw(entry());
  expect(page.byId("machine-vitals-m")!.textContent).toBe("CPU72%Memory91%");
  expect(page.byId("machine-row-m")!.getAttribute("aria-label")).toBe("Build server, 3 agents working, memory nearly full, CPU 72%, memory 91%");
});

it("says why a machine is away and shows no old figures for it", async () => {
  await draw(entry({ connected: false, working: null, vitals: null }));
  expect(page.container.textContent).toContain("Offline · last seen 2 hours ago");
  expect(page.byId("machine-vitals-m")).toBeNull();
});

it("says that an agent waits for the person instead of calling the machine idle", async () => {
  await draw(entry({ working: 0, waiting: 1 }));
  expect(page.container.textContent).toContain("1 agent needs you");
  expect(page.container.textContent).not.toContain("Idle");
});

it("leaves out what an older computer does not measure", async () => {
  await draw(entry({ working: 0, vitals: { ...entry().vitals!, cpu: null, memory: 40 } }));
  expect(page.byId("machine-vitals-m")!.textContent).toBe("Memory40%");
  expect(page.container.textContent).toContain("Idle");
});

it("marks the machine in use where there is another to tell it from", async () => {
  await draw(entry({}, { active: true }));
  expect(page.container.textContent).toContain("In use");
  await draw(entry({}, { active: true }), false);
  expect(page.container.textContent).not.toContain("In use");
});

it("opens with how many machines are connected and the limit that ends first, and says no zero", async () => {
  const onUsage = vi.fn();
  await page.show(<MachinesHeadline connected={3} total={4} limit={limit} onUsage={onUsage} />);
  expect(page.byId("machines-headline")!.textContent).toBe("3 of 4machines connected18% leftClaude, 5 hours");
  await page.press(page.byId("machines-usage"));
  expect(onUsage).toHaveBeenCalledTimes(1);
  await page.show(<MachinesHeadline connected={1} total={1} limit={null} onUsage={onUsage} />);
  expect(page.byId("machines-headline")!.textContent).toBe("1machine connected");
  await page.show(<MachinesHeadline connected={0} total={4} limit={null} onUsage={onUsage} />);
  expect(page.byId("machines-headline")).toBeNull();
});

it("shows on Sessions only what is known and switched on", async () => {
  const onMachines = vi.fn();
  await page.show(<Glance machines={{ connected: 3, total: 4 }} limit={limit} onMachines={onMachines} onUsage={() => undefined} />);
  expect(page.byId("sessions-glance")!.textContent).toBe("3 of 4Machines connected18% leftClaude, 5 hours");
  await page.press(page.byId("glance-machines"));
  expect(onMachines).toHaveBeenCalledTimes(1);
  await page.show(<Glance machines={null} limit={null} />);
  expect(page.byId("sessions-glance")).toBeNull();
});
