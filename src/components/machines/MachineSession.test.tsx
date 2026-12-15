import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ reconnect: vi.fn(async () => undefined), select: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@/components/cloud/CloudTerminalPane", () => ({ CloudTerminalPane: () => <div data-testid="cloud-terminal" /> }));
const disconnected = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/machineConnections", () => ({
  reconnectMachine: calls.reconnect,
  refreshPairedMachines: vi.fn(async () => undefined),
  isMachineDisconnected: (machineId: string) => disconnected.has(machineId),
}));
vi.mock("@/lib/sessions", () => ({ selectCloudWorkspace: calls.select }));

const { MACHINE_LOCAL_ONLY, MachineConnectionNotice, MachineSessionStrips, MachineTerminalDock } = await import("./MachineSession");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { resetCloudTerminals, selectCloudTerminal } = await import("@/lib/cloudTerminals");
const { pairedMachine } = await import("./machineFixtures.test-utils");

afterEach(cleanup);

describe("a machine session while its machine is away (21.09, PRO-347)", () => {
  it("says it is reconnecting and that the agent keeps working there", () => {
    render(<MachineConnectionNotice machineId="m1" name="Mac mini" state={{ state: "reconnecting", lostAt: Date.now() - 12_000, attempt: 1, retryInMs: 2000, trying: ["lan", "relay"] }} />);
    const notice = screen.getByTestId("machine-session-reconnecting");
    expect(notice.textContent).toContain("Reconnecting to Mac mini");
    expect(notice.textContent).toContain("Trying this network, then Relay. The agent keeps working there.");
  });

  it("names the routes it is trying, in the order it tries them", () => {
    render(<MachineConnectionNotice machineId="m1" name="Mac mini" state={{ state: "reconnecting", lostAt: Date.now(), attempt: 2, retryInMs: 500, trying: ["relay"] }} />);
    expect(screen.getByTestId("machine-session-reconnecting").textContent).toContain("Trying Relay. The agent keeps working there.");
  });

  it("says an update brings it back", () => {
    render(<MachineConnectionNotice machineId="m1" name="dev-server" state={{ state: "updating", version: "0.2.34", since: Date.now() }} />);
    expect(screen.getByTestId("machine-session-reconnecting").textContent).toContain("dev-server is updating");
  });

  it("offers Try again when it can't be reached", () => {
    render(<MachineConnectionNotice machineId="m1" name="Mac mini" state={{ state: "offline", lastSeenAt: null, retryInMs: 30_000 }} />);
    expect(screen.getByTestId("machine-session-unreachable").textContent).toContain("Mac mini isn't reachable. Sessions there keep running.");
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(calls.reconnect).toHaveBeenCalledWith("m1");
  });

  it("offers to pair again with a machine that removed this Mac, and its settings", () => {
    render(<MachineConnectionNotice machineId="m1" name="Studio" state={{ state: "accessRemoved" }} />);
    const notice = screen.getByTestId("machine-session-unreachable");
    expect(notice.textContent).toContain("Studio no longer allows this computer. Pair again to reconnect.");
    expect(notice.querySelector('[data-testid="machine-message"]')?.getAttribute("data-kind")).toBe("accessRemoved");
    expect(screen.getByRole("button", { name: "Pair again" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Machine settings" }));
    expect(calls.select).toHaveBeenCalledWith("machine:m1");
  });

  it("says nothing for a machine not attached yet, and Not connected with Try again once this Mac disconnected it", () => {
    const first = render(<MachineConnectionNotice machineId="m1" name="Mac mini" state={{ state: "idle" }} />);
    expect(first.container.textContent).toBe("");
    first.unmount();
    disconnected.add("m1");
    render(<MachineConnectionNotice machineId="m1" name="Mac mini" state={{ state: "idle" }} />);
    expect(screen.getByTestId("machine-session-disconnected").textContent).toContain("Not connected to Mac mini. Sessions there keep running.");
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(calls.reconnect).toHaveBeenCalledWith("m1");
  });

  it("says nothing while it is connected", () => {
    const { container } = render(<MachineConnectionNotice machineId="m1" name="Mac mini" state={{ state: "direct", route: { kind: "lan", endpoint: null }, since: Date.now(), rttMs: 3 } as never} />);
    expect(container.textContent).toBe("");
  });

  it("keeps the local-only line as 21.09 words it", () => {
    expect(MACHINE_LOCAL_ONLY).toBe("Browser and computer use aren't available on another machine.");
  });
});

describe("MachineSessionStrips and MachineTerminalDock calm UX parity", () => {
  const makeCloud = (state: Record<string, unknown> = { state: "direct", route: { kind: "lan", endpoint: "ws://127.0.0.1:51234/machine/1" }, since: 1, rttMs: 9 }, terminals: unknown[] = []) => ({
    session: { id: "machine:m1:p1:s1" },
    workspaceKey: "machine:m1",
    connected: state.state === "direct" || state.state === "relay",
    manage: true,
    client: null,
    terminals,
    terminalBase: () => ({}),
    mayControlTerminals: true,
    openTerminal: vi.fn(async () => undefined),
    ports: { offered: true, connectionId: "conn-1", state: { state: "connected", capabilities: ["machine/1", "pty/1"] } },
    machine: {
      machineId: "m1",
      projectId: "p1",
      name: "Ubuntu-resolute",
      record: pairedMachine({ machineId: "m1", name: "Ubuntu-resolute" }),
      state,
    },
  }) as never;

  const makeSession = (tabCount: number) => ({
    id: "machine:m1:p1:s1",
    kind: "project",
    projectPath: "/root/projects/cloud-demo",
    cwd: "/root/projects/cloud-demo",
    worktreeName: null,
    branch: "main",
    baseRef: null,
    worktreeRemoved: false,
    title: "Remote work",
    created: "2026-12-06T00:00:00Z",
    modified: "2026-12-06T00:00:00Z",
    archived: false,
    pinned: false,
    activeTab: "t1",
    tabs: Array.from({ length: tabCount }, (_, idx) => ({
      id: `t${idx + 1}`,
      harness: "claude",
      model: "claude-opus-4-6",
      effort: null,
      permissionMode: "manual",
      status: "idle",
      title: `Tab ${idx + 1}`,
      created: "2026-12-06T00:00:00Z",
      modified: "2026-12-06T00:00:00Z",
    })),
  }) as never;

  it("hides the redundant tab strip and location banner when connected with a single agent tab", () => {
    render(
      <TooltipProvider>
        <MachineSessionStrips
          session={makeSession(1)}
          selected={{ kind: "agent", id: "t1" }}
          cloud={makeCloud()}
          newTab={<button type="button">+</button>}
          terminalView={{ on: false, disabled: false, toggle: vi.fn() }}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("machine-tab-strip")).toBeNull();
    expect(screen.queryByTestId("machine-location")).toBeNull();
  });

  it("shows the tab strip once there are 2+ agent tabs or terminal view is active, and keeps connection notices", () => {
    const first = render(
      <TooltipProvider>
        <MachineSessionStrips
          session={makeSession(2)}
          selected={{ kind: "agent", id: "t1" }}
          cloud={makeCloud()}
          newTab={<button type="button">+</button>}
          terminalView={{ on: false, disabled: false, toggle: vi.fn() }}
        />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("machine-tab-strip")).toBeTruthy();
    expect(screen.queryByTestId("machine-location")).toBeNull();
    first.unmount();

    const second = render(
      <TooltipProvider>
        <MachineSessionStrips
          session={makeSession(1)}
          selected={{ kind: "agent", id: "t1" }}
          cloud={makeCloud({ state: "offline", lastSeenAt: null, retryInMs: 10_000 })}
          newTab={<button type="button">+</button>}
          terminalView={{ on: true, disabled: false, toggle: vi.fn() }}
          showLocationBanner
        />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("machine-tab-strip")).toBeTruthy();
    expect(screen.getByTestId("machine-location")).toBeTruthy();
    expect(screen.getByTestId("machine-session-unreachable")).toBeTruthy();
    second.unmount();
  });

  it("marks a working or waiting tab with the status pinwheel in its agent mark's place, and pulses nothing", () => {
    // `makeSession` is typed `never` for the component's props; its tabs are read and rewritten here.
    const session = makeSession(3) as unknown as { tabs: { status: string }[] };
    const statuses = ["in_progress", "waiting", "completed"] as const;
    session.tabs = session.tabs.map((tab, index) => ({ ...tab, status: statuses[index] }));
    render(
      <TooltipProvider>
        <MachineSessionStrips
          session={session as never}
          selected={{ kind: "agent", id: "t1" }}
          cloud={makeCloud()}
          newTab={<button type="button">+</button>}
          terminalView={{ on: false, disabled: false, toggle: vi.fn() }}
        />
      </TooltipProvider>,
    );
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0].querySelector('[data-status-pinwheel="working"]')).toBeTruthy();
    expect(tabs[1].querySelector('[data-status-pinwheel="needs-you"]')).toBeTruthy();
    expect(tabs[2].querySelector("[data-status-pinwheel]")).toBeNull();
    expect(within(tabs[2]).getByRole("img", { name: "Completed" })).toBeTruthy();
    expect(screen.getByTestId("machine-tab-strip").querySelector("[class*='animate-pulse']")).toBeNull();
  });

  it("keeps MachineTerminalDock collapsed by default even when a terminal selection hydrates", () => {
    resetCloudTerminals();
    setPrefs({ panelTerminalOpen: false });
    const term = {
      id: "machine:m1:pty-1",
      ptyId: "pty-1",
      number: 1,
      title: "Terminal 1",
      epoch: "e1",
      pid: 1,
      exited: false,
      exitCode: null,
      control: "you",
      controllerId: null,
      cols: 100,
      rows: 30,
      gone: null,
      inputError: null,
      sessionId: "s1",
      tabId: null,
      live: false,
      run: null,
      createdAt: 1,
    };
    const { rerender } = render(
      <TooltipProvider>
        <MachineTerminalDock cloud={makeCloud(undefined, [term])} />
      </TooltipProvider>,
    );
    selectCloudTerminal("machine:m1", term.id);
    rerender(
      <TooltipProvider>
        <MachineTerminalDock cloud={makeCloud(undefined, [term])} />
      </TooltipProvider>,
    );
    expect(getPrefs().panelTerminalOpen).toBe(false);
    expect(screen.getByRole("button", { name: "Show terminal" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("matches local TerminalDock with a 40px pill tab strip and PanelBottomClose hide-dock control", () => {
    resetCloudTerminals();
    setPrefs({ panelTerminalDock: true, panelTerminalOpen: true });
    const onHideDock = vi.fn();
    const term = {
      id: "machine:m1:pty-1",
      ptyId: "pty-1",
      number: 1,
      title: "Terminal 1",
      epoch: "e1",
      pid: 1,
      exited: false,
      exitCode: null,
      control: "you",
      controllerId: null,
      cols: 100,
      rows: 30,
      gone: null,
      inputError: null,
      sessionId: "s1",
      tabId: null,
      live: true,
      run: null,
      createdAt: 1,
    };
    const { rerender } = render(
      <TooltipProvider>
        <MachineTerminalDock cloud={makeCloud(undefined, [term])} onHideDock={onHideDock} />
      </TooltipProvider>,
    );

    const dock = screen.getByTestId("machine-terminal-dock");
    expect(dock.className).toContain("bg-card");
    const tablist = screen.getByRole("tablist", { name: "Terminals" });
    expect(tablist.parentElement?.className).toContain("h-10");
    const tabBtn = screen.getByRole("tab", { name: "Ubuntu-resolute terminal 1" });
    expect(tabBtn.className).toContain("rounded-full");
    expect(tabBtn.className).not.toContain("border-b");
    expect(tabBtn.parentElement?.className).toContain("bg-selected");

    const hideBtn = screen.getByTestId("terminal-dock-hide");
    expect(hideBtn.getAttribute("aria-label")).toBe("Hide bottom terminal dock");
    fireEvent.click(hideBtn);
    expect(onHideDock).toHaveBeenCalledTimes(1);

    // Without custom onHideDock, clicking hide updates prefs directly.
    rerender(
      <TooltipProvider>
        <MachineTerminalDock cloud={makeCloud(undefined, [term])} />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByTestId("terminal-dock-hide"));
    expect(getPrefs().panelTerminalDock).toBe(false);
    expect(getPrefs().panelTerminalOpen).toBe(false);
  });
});
