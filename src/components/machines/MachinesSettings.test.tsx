import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import { ThisComputer } from "@/lib/platform";
import type { MachineActivityEntry, MachineConnectionView, MachineHostView, PairedMachine } from "@/types/machines";
import { computer, hostView, pairedMachine } from "./machineFixtures.test-utils";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  // The opener plugin calls the Tauri internals itself, not @tauri-apps/api/core.
  openUrl: vi.fn(async (_url: string) => undefined),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, listener: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, listener);
    return () => mocks.listeners.delete(name);
  }),
}));

type Settings = typeof import("./MachinesSettings");
let MachinesSettings: Settings["MachinesSettings"];
let sessions: typeof import("@/lib/sessions");
let view: MachineHostView;
let machines: PairedMachine[];
let connections: MachineConnectionView[];
let privacy: boolean;
let activity: MachineActivityEntry[];
const CODE = { code: "txm2.eyJ2IjoyfQ", expiresAt: Date.now() + 300_000 };
const MINI = "cs1uhCLEB_ttCYaQ";
const STUDIO = "dYd7tB05O1-4RVzm";
const CI = "AAECAwQFBgcICQoL";
const openMenu = (element: HTMLElement) => fireEvent.pointerDown(element, { button: 0, ctrlKey: false, pointerType: "mouse" });

beforeEach(async () => {
  vi.resetModules();
  mocks.listeners.clear();
  privacy = false;
  activity = [];
  mocks.openUrl.mockClear();
  view = hostView({ allowOperating: false }, { machineId: MINI, computers: [computer({ keyId: STUDIO, route: "lan" })] });
  machines = [
    pairedMachine(),
    pairedMachine({ machineId: STUDIO, name: "Studio", lastSeenAt: Date.now() - 86_400_000 }),
    pairedMachine({ machineId: CI, name: "ci-box", os: { family: "linux", version: "24.04" }, version: "0.2.27", hasWindow: false }),
  ];
  connections = [
    { machineId: MINI, state: { state: "direct", route: { kind: "tailscale", endpoint: "ws://100.64.0.2:6768/machine/1" }, since: Date.now(), rttMs: 9 } },
    { machineId: STUDIO, state: { state: "offline", lastSeenAt: Date.now() - 86_400_000, retryInMs: 10_000 } },
    { machineId: CI, state: { state: "needsUpdate", version: "0.2.27", side: "machine" } },
  ];
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "data_privacy_status") return { enabled: privacy, managed: false };
    if (command === "machines_host_status") return view;
    if (command === "machines_list") return machines;
    if (command === "machines_connections") return connections;
    if (command === "machine_name") return { name: "Paresh’s MacBook Pro", chosen: false, computerName: "Paresh’s MacBook Pro" };
    if (command === "set_machine_name") return { name: args.name, chosen: true, computerName: "Paresh’s MacBook Pro" };
    if (command === "machines_set_allow_operating") return (view = { ...view, allowOperating: args.enabled as boolean });
    if (command === "machines_set_listen") {
      const listen = args.listen as "relay" | "tailscale" | "lan" | "all";
      const allowPublic = args.allowPublic as boolean;
      return (view = { ...view, listen, allowPublic, status: { ...view.status!, listen: { choice: listen, chosen: true, addresses: listen === "relay" ? [] : ["192.168.1.20:6768"], allowPublic, askPublic: false, refusedPublicAt: null } } });
    }
    if (command === "machines_create_code") {
      view = { ...view, status: { ...view.status!, code: { expiresAt: CODE.expiresAt } } };
      return CODE;
    }
    if (command === "machines_revoke") {
      view = { ...view, status: { ...view.status!, computers: [] } };
      return null;
    }
    if (command === "machines_remove") {
      machines = machines.filter((machine) => machine.machineId !== args.machineId);
      return true;
    }
    if (command === "machines_account_list") return { signedIn: false };
    if (command === "machines_activity") return activity;
    if (command === "discover_ssh_hosts") return [];
    if (command === "list_remote_dev_proxies") return [];
    if (command === "machines_disconnect" || command === "machines_let_back") {
      const held = command === "machines_disconnect" ? Date.now() : null;
      view = { ...view, status: { ...view.status!, computers: view.status!.computers.map((one) => (one.id === args.id ? { ...one, connected: false, route: null, disconnectedAt: held } : one)) } };
      return view;
    }
    throw new Error(`unexpected ${command}`);
  });
  ({ MachinesSettings } = await import("./MachinesSettings"));
  sessions = await import("@/lib/sessions");
}, 60_000);
afterEach(cleanup);

const card = async (name: string) => {
  const list = await screen.findByRole("list", { name: "Your machines" });
  return within(list).getByRole("button", { name: `Open ${name}` }).closest("li") as HTMLElement;
};

describe("Settings → Machines with no machine paired (PRO-360)", () => {
  it("says how to start in three steps and links the guide, in place of an empty list", async () => {
    machines = [];
    connections = [];
    render(<MachinesSettings />);
    const firstRun = await screen.findByTestId("machines-first-run");
    expect(screen.queryByRole("list", { name: "Your machines" })).toBeNull();
    expect(within(firstRun).getByText("No machines yet")).toBeTruthy();
    const steps = within(within(firstRun).getByRole("list", { name: "How to add a machine" })).getAllByRole("listitem");
    expect(steps.map((step) => step.querySelector(".font-medium")?.textContent)).toEqual(["Get the other computer ready", "Add it here", "Start a session there"]);
    expect(steps[0].textContent).toContain("On a Mac or a Windows PC, open Settings → Updates and devices → Machines and SSH there and turn on letting other computers operate it.");
    expect(steps[0].textContent).toContain("terminalx-serve pair");
    // Add a machine stays the page's one primary button.
    expect(screen.getAllByRole("button", { name: "Add a machine" })).toHaveLength(1);
    fireEvent.click(within(firstRun).getByRole("button", { name: "Machines guide" }));
    const { MACHINES_GUIDE_URL } = await import("./MachinesSettings");
    await waitFor(() => expect(mocks.openUrl.mock.calls).toEqual([[MACHINES_GUIDE_URL]]));
    expect(MACHINES_GUIDE_URL).toMatch(/\/blob\/main\/docs\/MACHINES-GUIDE\.md$/);
  });

  it("keeps the guide linked under the page's lead once machines are paired", async () => {
    render(<MachinesSettings />);
    await card("Mac mini");
    expect(screen.queryByTestId("machines-first-run")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Machines guide" }));
    const { MACHINES_GUIDE_URL } = await import("./MachinesSettings");
    await waitFor(() => expect(mocks.openUrl.mock.calls).toEqual([[MACHINES_GUIDE_URL]]));
  });
});

describe("Settings → Machines (screen 21.02)", () => {
  it("shows the switch, This Mac with its name and key label, your machines and the computers that can operate this Mac", async () => {
    render(<MachinesSettings />);
    const operate = await screen.findByRole("switch", { name: "Let other computers operate this computer" });
    await waitFor(() => expect(operate.hasAttribute("disabled")).toBe(false));
    expect(operate.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Connections are end-to-end encrypted; the relay only passes sealed messages\./)).toBeTruthy();
    const thisMac = await screen.findByTestId("this-mac");
    await waitFor(() => expect(thisMac.textContent).toBe("Shown to other computers as Paresh’s MacBook Pro · fingerprint 72CD·6E84"));
    expect(screen.getByRole("button", { name: "Rename" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /pairing code/ })).toBeNull();
    expect(screen.getByText("Where work can run besides this computer. Each one is a section in the sidebar.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a machine" })).toBeTruthy();
    const computers = screen.getByRole("list", { name: "Computers that can operate this computer" });
    expect(computers.textContent).toContain("Paresh’s MacBook Air");
    expect(computers.textContent).toContain("Connected now");
    expect(computers.textContent).toMatch(/macOS · Direct on this network · approved (Nov 3|3 Nov)/);
    expect(computers.textContent).toContain("7587·7BB4");
    // A Mac has the icon the sidebar and the machine's view give it, and Add a machine is the page's primary button (PRO-398).
    expect(computers.querySelector("[data-icon]")!.getAttribute("data-icon")).toBe("monitor");
    expect(screen.getByRole("button", { name: "Add a machine" }).className).toContain("bg-primary");
  });

  it("gives each machine a card with its state, system, version, route and key label", async () => {
    render(<MachinesSettings />);
    const mini = await card("Mac mini");
    await waitFor(() => expect(mini.getAttribute("data-state")).toBe("direct"));
    expect(mini.textContent).toContain("Connected");
    expect(mini.textContent).toContain("macOS 26.1 · TerminalX 0.2.33 · Direct over Tailscale");
    expect(mini.textContent).toContain("72CD·6E84");
    const studio = await card("Studio");
    expect(studio.textContent).toContain("Offline");
    expect(studio.textContent).toMatch(/macOS 26\.1 · last seen yesterday at/);
    const ci = await card("ci-box");
    expect(ci.textContent).toContain("Needs update");
    expect(ci.textContent).toContain("TerminalX 0.2.27 · some features are hidden until it is updated");
  });

  it("opens a machine's page from its card, leaving Settings", async () => {
    render(<MachinesSettings />);
    const before = sessions.getSessionStore().navigationVersion;
    fireEvent.click(within(await card("Mac mini")).getByRole("button", { name: "Open Mac mini" }));
    expect(sessions.getSessionStore().selectedCloudWorkspace).toBe(`machine:${MINI}`);
    expect(sessions.getSessionStore().navigationVersion).toBe(before + 1);
  });

  it("removes a machine after a confirmation that says its sessions stay there", async () => {
    render(<MachinesSettings />);
    const studio = await card("Studio");
    openMenu(within(studio).getByRole("button", { name: "More for Studio" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from this computer…" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Studio?" });
    expect(dialog.textContent).toContain("Its sessions stay there and keep running. Nothing on it is changed or deleted.");
    expect(mocks.invoke).not.toHaveBeenCalledWith("machines_remove", expect.anything());
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_remove", { machineId: STUDIO }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Open Studio" })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "Remove Studio?" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open Mac mini" })).toBeTruthy();
  });

  it("renames This Mac with the same setting as Account → This Mac’s name", async () => {
    render(<MachinesSettings />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Rename" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByLabelText("This computer’s name"), { target: { value: "Studio desk" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("set_machine_name", { name: "Studio desk" }));
    expect((await screen.findByTestId("this-mac")).textContent).toContain("Shown to other computers as Studio desk");
  });

  it("shows where this Mac listens with the switch off, with its phone listener's addresses (PRO-487)", async () => {
    view = { ...view, allowOperating: false, listen: "lan", allowPublic: false, phoneListening: ["192.168.1.20:6768"], status: { ...view.status!, listen: { choice: "lan", chosen: true, addresses: [], allowPublic: false, askPublic: false, refusedPublicAt: null } } };
    render(<MachinesSettings />);
    const choices = await screen.findByRole("radiogroup", { name: `Where ${ThisComputer} listens` });
    expect(within(choices).getByRole("radio", { name: "Local network" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("machine-hosting-listening").textContent).toContain("Listening on 192.168.1.20:6768.");
    fireEvent.click(within(choices).getByRole("radio", { name: "Relay only" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_set_listen", { listen: "relay", allowPublic: false }));
  });

  it("chooses where this Mac listens while it can be operated, and says who it runs as (PRO-487)", async () => {
    view = { ...view, allowOperating: true, status: { ...view.status!, listen: { choice: "relay", chosen: true, addresses: [], allowPublic: false, askPublic: false, refusedPublicAt: null }, runsAs: { user: "paresh", root: false, passwordlessSudo: false } } };
    render(<MachinesSettings />);
    const choices = await screen.findByRole("radiogroup", { name: `Where ${ThisComputer} listens` });
    expect(screen.getByTestId("machine-hosting-listening").textContent).toContain("No port is open.");
    expect(screen.getByTestId("machine-hosting-runs-as").textContent).toBe("Runs as paresh · No passwordless sudo.");
    fireEvent.click(within(choices).getByRole("radio", { name: "Local network" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_set_listen", { listen: "lan", allowPublic: false }));
    await waitFor(() => expect(screen.getByTestId("machine-hosting-listening").textContent).toContain("Listening on 192.168.1.20:6768."));
  });

  it("turns operating on, then makes a pairing code that shows with its expiry", async () => {
    render(<MachinesSettings />);
    const operate = await screen.findByRole("switch", { name: "Let other computers operate this computer" });
    await waitFor(() => expect(operate.hasAttribute("disabled")).toBe(false));
    fireEvent.click(operate);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_set_allow_operating", { enabled: true }));
    const create = await screen.findByRole("button", { name: "Create pairing code" });
    // The code is made with the computers that can operate this Mac: nothing sits between This Mac and Your machines (PRO-398).
    const yours = screen.getByRole("heading", { name: "Your machines" });
    expect(yours.compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Computers that can operate this computer" }).compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(create);
    const code = await screen.findByTestId("machine-pairing-code");
    expect(code.textContent).toContain(CODE.code);
    expect(code.textContent).toMatch(/Expires in [45]:\d\d · works once/);
    expect(screen.getByRole("button", { name: "Create a new code" })).toBeTruthy();
  });

  it("offers Restart runtime when the runtime running cannot verify this window, then makes the code (PRO-486)", async () => {
    const EPOCH = "6f1c2f6e-8d0a-4c55-9a43-0c3f1d2b7e11";
    const unverified = `runtime_restart_required:${EPOCH}: The TerminalX runtime that is running was not started by this window, so it cannot confirm that you asked. Restart runtime starts a new one that can. Restarting stops what it runs: Claude in api. Each agent picks up its conversation again when its tab next starts.`;
    let restarted = false;
    view = { ...view, allowOperating: true };
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "machines_create_code" && !restarted) throw unverified;
      if (command === "local_runtime_restart_for_window") {
        restarted = true;
        return null;
      }
      return answer(command, args);
    });
    render(<MachinesSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Create pairing code" }));
    const alert = await screen.findByText(/was not started by this window/);
    expect(alert.textContent).not.toContain("runtime_restart_required");
    expect(alert.textContent).not.toContain(EPOCH);
    expect(alert.textContent).toContain("Restarting stops what it runs: Claude in api. Each agent picks up its conversation again when its tab next starts.");
    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("local_runtime_restart_for_window", { epoch: EPOCH, shown: unverified }));
    // Once the fresh runtime is attached, the code is made again by itself.
    expect((await screen.findByTestId("machine-pairing-code")).textContent).toContain(CODE.code);
    expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "machines_create_code")).toHaveLength(2);
  });

  it("offers the restart a pairing grant could not make by itself, and reads the host again after it (PRO-486)", async () => {
    const EPOCH = "0b5f8a2e-4c1d-4e7a-9f3b-2d6c8e1a7b90";
    const offered = `runtime_restart_required:${EPOCH}: The TerminalX runtime that is running was not started by this window, so it cannot confirm that you asked. Restart runtime starts a new one that can. Restarting stops what it runs: the connection of MacBook. Each agent picks up its conversation again when its tab next starts.`;
    view = { ...view, allowOperating: true, restartRequired: offered };
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "local_runtime_restart_for_window") {
        view = { ...view, restartRequired: null };
        return null;
      }
      return answer(command, args);
    });
    render(<MachinesSettings />);
    const alert = await screen.findByText(/was not started by this window/);
    expect(alert.textContent).toContain("the connection of MacBook");
    expect(alert.textContent).not.toContain(EPOCH);
    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("local_runtime_restart_for_window", { epoch: EPOCH, shown: offered }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull());
  });

  const grantOffer = (epoch: string, stops: string) =>
    `runtime_restart_required:${epoch}: The TerminalX runtime that is running was not started by this window, so it cannot confirm that you asked. Restart runtime starts a new one that can. Restarting stops what it runs: ${stops}. Each agent picks up its conversation again when its tab next starts.`;

  it("shows a restart offered while Machines was closed when it opens again (PRO-486 follow-up)", async () => {
    view = { ...view, allowOperating: true, restartRequired: null };
    const first = render(<MachinesSettings />);
    await screen.findByTestId("machines-settings");
    await waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "machines_host_status")).toBe(true));
    first.unmount();
    // An account grant, with no window looking: the offer is made in the backend only.
    view = { ...view, restartRequired: grantOffer("3d2e1f00-aaaa-4bbb-8ccc-000000000001", "the connection of MacBook") };
    render(<MachinesSettings />);
    expect((await screen.findByText(/was not started by this window/)).textContent).toContain("the connection of MacBook");
    expect(screen.getByRole("button", { name: "Restart runtime" })).toBeTruthy();
  });

  it("shows a restart offered while Machines is open, as the backend announces it", async () => {
    view = { ...view, allowOperating: true, restartRequired: null };
    render(<MachinesSettings />);
    await screen.findByTestId("machines-settings");
    await waitFor(() => expect(mocks.listeners.has("machines_host_changed")).toBe(true));
    expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull();
    act(() => mocks.listeners.get("machines_host_changed")!({ payload: { ...view, restartRequired: grantOffer("3d2e1f00-aaaa-4bbb-8ccc-000000000002", "Claude in api") } }));
    expect(await screen.findByRole("button", { name: "Restart runtime" })).toBeTruthy();
    // Withdrawn, as after a fresh runtime attached: it goes.
    act(() => mocks.listeners.get("machines_host_changed")!({ payload: { ...view, restartRequired: null } }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull());
  });

  it("asks again when Restart runtime would now stop more than was shown", async () => {
    const EPOCH = "3d2e1f00-aaaa-4bbb-8ccc-000000000003";
    view = { ...view, allowOperating: true, restartRequired: grantOffer(EPOCH, "Claude in api") };
    let asked = 0;
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "local_runtime_restart_for_window") {
        asked += 1;
        if (asked === 1) throw grantOffer(EPOCH, "Claude in api; a terminal in web");
        view = { ...view, restartRequired: null };
        return null;
      }
      return answer(command, args);
    });
    render(<MachinesSettings />);
    await screen.findByText(/Restarting stops what it runs: Claude in api\./);
    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    expect((await screen.findByText(/a terminal in web/)).textContent).toContain("Restarting stops what it runs: Claude in api; a terminal in web.");
    expect(screen.queryByText(/runtime_restart_required/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    await waitFor(() => expect(asked).toBe(2));
    // The second click sends back the list it showed then, not the first (PRO-489).
    const sent = mocks.invoke.mock.calls.filter(([command]) => command === "local_runtime_restart_for_window").map(([, args]) => (args as { shown: string }).shown);
    expect(sent).toEqual([grantOffer(EPOCH, "Claude in api"), grantOffer(EPOCH, "Claude in api; a terminal in web")]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull());
  });

  it("keeps Restart runtime's failure shown when the offer it answered is withdrawn, as on a handover (PRO-489)", async () => {
    const EPOCH = "3d2e1f00-aaaa-4bbb-8ccc-000000000004";
    const handedOver = "The TerminalX runtime was updated while it was being restarted, so it was not restarted. Try again in a moment.";
    view = { ...view, allowOperating: true, restartRequired: grantOffer(EPOCH, "the connection of MacBook") };
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "local_runtime_restart_for_window") {
        // The backend withdraws the offer, and says so, before the failure returns.
        view = { ...view, restartRequired: null };
        act(() => mocks.listeners.get("machines_host_changed")!({ payload: view }));
        throw handedOver;
      }
      return answer(command, args);
    });
    render(<MachinesSettings />);
    await screen.findByText(/the connection of MacBook/);
    await waitFor(() => expect(mocks.listeners.has("machines_host_changed")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Restart runtime" }));
    expect((await screen.findByRole("alert")).textContent).toBe(handedOver);
    expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull();
  });

  it("shows any other pairing-code failure as it is, with no restart offered", async () => {
    const denied = "TerminalX couldn’t access the window consent key in Keychain. Unlock your login Keychain, allow TerminalX access if prompted, then try again.";
    view = { ...view, allowOperating: true };
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "machines_create_code") throw denied;
      return answer(command, args);
    });
    render(<MachinesSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Create pairing code" }));
    expect((await screen.findByRole("alert")).textContent).toBe(denied);
    expect(screen.queryByRole("button", { name: "Restart runtime" })).toBeNull();
  });

  it("says pairing is paused and does not offer a code then", async () => {
    view = hostView({}, { pausedUntil: Date.now() + 42_000 });
    render(<MachinesSettings />);
    expect(await screen.findByText(/Pairing is paused after too many wrong codes\. Try again in 0:4\d\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create pairing code" }).matches(":disabled")).toBe(true);
  });

  it("Revoke asks once, says it ends the credential and closes the connection without claiming more, then revokes by id", async () => {
    render(<MachinesSettings />);
    const computers = await screen.findByRole("list", { name: "Computers that can operate this computer" });
    fireEvent.click(within(computers).getByRole("button", { name: "Revoke" }));
    const confirm = within(computers).getByRole("group", { name: "Revoke Paresh’s MacBook Air" });
    expect(confirm.textContent).toContain("Ends Paresh’s MacBook Air’s credential and closes its connection. It does not undo what it already did on this computer.");
    expect(screen.getByTestId("machines-settings").textContent).not.toMatch(/removes all access|all of its access/);
    expect(mocks.invoke).not.toHaveBeenCalledWith("machines_revoke", expect.anything());
    fireEvent.click(within(confirm).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_revoke", { id: "computer-1" }));
    expect(await screen.findByText("No computer can operate this computer.")).toBeTruthy();
  });

  it("opens Add a machine on the account tab and lists a machine paired there", async () => {
    render(<MachinesSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a machine" }));
    const dialog = screen.getByRole("dialog", { name: "Add a machine" });
    expect(within(dialog).getByRole("tab", { name: "On your account" }).getAttribute("aria-selected")).toBe("true");
    expect(await within(dialog).findByTestId("account-sign-in")).toBeTruthy();
  });

  it("says data privacy mode turns off both operating and being operated", async () => {
    privacy = true;
    const { privacyBlocksCommand, refreshDataPrivacy } = await import("@/lib/dataPrivacy");
    await act(async () => refreshDataPrivacy());
    render(<MachinesSettings />);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Turned off by data privacy mode");
    expect(status.textContent).toContain("This computer neither operates other computers nor lets them operate it.");
    expect(status.textContent).toContain("no connection to a machine is made");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("machines_host_status");
    for (const command of ["machines_pair", "machines_create_code", "machines_approve", "machines_let_back", "machines_reconnect", "machine_remote_attach"]) {
      expect(privacyBlocksCommand(command), command).toBe(true);
    }
    for (const command of ["machines_list", "machines_host_status", "machines_connections", "machines_activity", "machines_set_allow_operating", "machine_name", "set_machine_name"]) {
      expect(privacyBlocksCommand(command), command).toBe(false);
    }
  });

  it("Disconnect closes a connected computer at once and holds it off until Let back (PRO-357)", async () => {
    render(<MachinesSettings />);
    const computers = await screen.findByRole("list", { name: "Computers that can operate this computer" });
    expect(within(computers).getByTestId("computer-connected").textContent).toBe("Connected now");
    fireEvent.click(within(computers).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_disconnect", { id: "computer-1" }));
    expect((await within(computers).findByTestId("computer-disconnected")).textContent).toBe("Disconnected");
    expect(within(computers).queryByTestId("computer-connected")).toBeNull();
    expect(within(computers).getByText(/until you let it back/)).toBeTruthy();
    expect(within(computers).queryByRole("button", { name: "Disconnect" })).toBeNull();
    fireEvent.click(within(computers).getByRole("button", { name: "Let back" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_let_back", { id: "computer-1" }));
    await waitFor(() => expect(within(computers).queryByTestId("computer-disconnected")).toBeNull());
  });

  it("shows no Disconnect for a computer that is not connected", async () => {
    view = hostView({ allowOperating: true }, { machineId: MINI, computers: [computer({ connected: false, route: null })] });
    render(<MachinesSettings />);
    const computers = await screen.findByRole("list", { name: "Computers that can operate this computer" });
    expect(within(computers).getByRole("button", { name: "Revoke" })).toBeTruthy();
    expect(within(computers).queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("lists the activity log under the computers, newest first, with the computer and the time", async () => {
    const at = Date.now() - 60_000;
    activity = [
      { at: at + 3, kind: "terminalOpened", computerId: "computer-1", computer: "Paresh’s MacBook Air", detail: "raccoon" },
      { at: at + 2, kind: "sessionCreated", computerId: "computer-1", computer: "Paresh’s MacBook Air", detail: "raccoon" },
      { at: at + 1, kind: "connected", computerId: "computer-1", computer: "Paresh’s MacBook Air", detail: "relay" },
      { at, kind: "paired", computerId: "computer-1", computer: "Paresh’s MacBook Air" },
    ];
    render(<MachinesSettings />);
    const list = await screen.findByRole("list", { name: "Activity on this computer" });
    const rows = within(list).getAllByRole("listitem").map((row) => row.textContent);
    expect(rows[0]).toContain("Paresh’s MacBook Air opened a terminal in raccoon");
    expect(rows[1]).toContain("Paresh’s MacBook Air started a session in raccoon");
    expect(rows[2]).toContain("Paresh’s MacBook Air connected through Relay");
    expect(rows[3]).toContain("Paresh’s MacBook Air was allowed to operate this computer");
    expect(rows[0]).toMatch(/today at \d\d:\d\d/);
    // It sits in the computers' own section (21.02).
    const section = screen.getByRole("list", { name: "Computers that can operate this computer" }).closest("section")!;
    expect(section.contains(list)).toBe(true);
  });

  it("words every kind of activity without anything but names, projects, routes and versions", async () => {
    const { activityText } = await import("./MachinesSettings");
    const one = (kind: MachineActivityEntry["kind"], detail?: string) => activityText({ at: 1, kind, computer: "Air", detail });
    expect(one("connected", "lan")).toBe("Air connected on this network");
    expect(one("connected", "tailscale")).toBe("Air connected over Tailscale");
    expect(one("disconnected")).toBe("Air disconnected");
    expect(one("update", "0.2.34")).toBe("Air asked to update TerminalX to 0.2.34");
    expect(one("revoked")).toBe("Air’s access was revoked");
    expect(one("expired")).toBe("Air’s access expired after 90 days unused");
    expect(one("held")).toBe("Air was disconnected until let back");
    expect(one("letBack")).toBe("Air was let back");
    expect(activityText({ at: 1, kind: "projectAdded", detail: "site" })).toBe("Project site was added while a computer was connected");
    expect(activityText({ at: 1, kind: "projectRemoved" })).toBe("A project was removed while a computer was connected");
    expect(one("other")).toBe("Air: an event from a newer TerminalX");
  });

  it("says when there is no activity yet", async () => {
    render(<MachinesSettings />);
    expect(await within(await screen.findByTestId("machine-activity")).findByText("Nothing yet.")).toBeTruthy();
  });
});

describe("running sessions on a machine's card", () => {
  it("counts sessions whose agent works or waits, not archived or idle ones", async () => {
    const { runningSessionCount, runningText } = await import("./useRunningSessions");
    const tab = (status: "idle" | "in_progress" | "waiting" | "completed") => ({ id: status, harness: "claude", model: "m", permissionMode: "default", status, created: "", modified: "" });
    const session = (id: string, statuses: ("idle" | "in_progress" | "waiting" | "completed")[], archived = false) => ({ id, projectPath: "/p", cwd: "/p", title: id, created: "", modified: "", archived, pinned: false, tabs: statuses.map(tab) });
    expect(runningSessionCount([session("a", ["in_progress"]), session("b", ["idle", "waiting"]), session("c", ["completed"]), session("d", ["in_progress"], true)])).toBe(2);
    expect(runningText(0)).toBe("no sessions running");
    expect(runningText(1)).toBe("1 session running");
    expect(runningText(3)).toBe("3 sessions running");
  });
});


it("retains the complete introduction when Machines is rendered standalone", async () => {
  render(<MachinesSettings />);
  await card("Mac mini");
  const { SETTINGS_SECTIONS } = await import("../settings/settingsRegistry");
  expect(screen.getByText(SETTINGS_SECTIONS.machines.subtitle, { exact: false })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Your machines" })).toBeTruthy();
});
