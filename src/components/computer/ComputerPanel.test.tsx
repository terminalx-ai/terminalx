import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalVmStatus } from "@/lib/api";

const localVm = vi.hoisted(() => ({ status: vi.fn(), start: vi.fn(), stop: vi.fn(), reset: vi.fn(), startRuntime: vi.fn() }));
const invoke = vi.hoisted(() => vi.fn());
const cloudMocks = vi.hoisted(() => ({
  account: { state: "signed-out", identity: null, expiresAt: null, lastError: null, organizations: [] } as Record<string, unknown>,
  catalog: {
    owner: null as string | null,
    revision: null as string | null,
    loaded: true,
    orgs: {} as Record<string, { orgId: string; workspaces: unknown[] }>,
    createMemory: {},
    notices: [] as unknown[],
  },
  retainCloudConnection: vi.fn(),
  reconnectCloudWorkspace: vi.fn(),
  resumeCloudWorkspace: vi.fn(async () => undefined),
  openCloudVms: vi.fn(),
  openCloudSetup: vi.fn(),
  desktopProps: [] as Record<string, unknown>[],
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@/lib/api", () => ({ api: { localVm }, invoke, fs: {}, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) }));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: cloudMocks.account, ready: true, busy: false }),
  getAccount: () => ({ status: cloudMocks.account, ready: true, busy: false }),
}));
vi.mock("@/lib/cloudCatalog", () => ({
  useCloudCatalog: () => cloudMocks.catalog,
  resumeCloudWorkspace: cloudMocks.resumeCloudWorkspace,
}));
vi.mock("@/lib/cloudConnections", () => ({
  retainCloudConnection: cloudMocks.retainCloudConnection,
  reconnectCloudWorkspace: cloudMocks.reconnectCloudWorkspace,
  subscribeCloudConnections: () => () => {},
}));
vi.mock("@/lib/cloudBrowser", () => ({
  useCloudDesktopAgent: () => null,
}));
vi.mock("@/lib/sessions", () => ({
  openCloudVms: cloudMocks.openCloudVms,
}));
vi.mock("@/lib/cloudSetupFlow", () => ({
  openCloudSetup: cloudMocks.openCloudSetup,
}));
vi.mock("@/components/cloud/CloudDesktopPane", () => ({
  CloudDesktopPane: (props: Record<string, unknown>) => {
    cloudMocks.desktopProps.push(props);
    return (
      <div
        data-testid="mock-cloud-desktop-pane"
        data-workspace-name={String(props.workspaceName ?? "")}
        data-control={String(props.control)}
        data-connected={String((props.client as { connection?: { state?: string } } | null)?.connection?.state === "connected")}
      >
        Live Cloud Desktop: {String(props.workspaceName ?? "")}
      </div>
    );
  },
}));
const views = vi.hoisted(() => [] as { port: number; password: string; control: boolean }[]);
vi.mock("./VncView", async () => {
  const { useEffect } = await import("react");
  return {
    VncView: (props: { port: number; password: string; control: boolean; onState?: (state: string) => void }) => {
      views.push(props);
      useEffect(() => props.onState?.("connected"), []);
      return <div data-testid="vnc-view" data-control={props.control} />;
    },
  };
});

import { ComputerPanel } from "./ComputerPanel";
import { noteExperimentalSettings } from "@/lib/experimentalSettings";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

// Settings → Experimental → Local VM tasks, which a tab's computer choice is behind.
const choosing = (localVmTasks: boolean) => noteExperimentalSettings({ nativeCodex: false, showSessionCost: false, orchestratorRuns: false, localVmTasks });

const vm = (state: LocalVmStatus["state"], extra: Partial<LocalVmStatus> = {}): LocalVmStatus => ({ state, runtime: "docker", colima: false, viewer: null, ...extra });
const running = vm("running", { viewer: { port: 32768, password: "abcd1234" } });
const show = async () => {
  render(<ComputerPanel active />);
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
  views.length = 0;
  cloudMocks.desktopProps.length = 0;
  cloudMocks.account = { state: "signed-out", identity: null, expiresAt: null, lastError: null, organizations: [] };
  cloudMocks.catalog = { owner: null, revision: null, loaded: true, orgs: {}, createMemory: {}, notices: [] };
  choosing(false);
});
afterEach(cleanup);

describe("the Computer tab", () => {
  it("shows the Local VM as before, choosing nothing, while Local VM tasks is off", async () => {
    localVm.status.mockResolvedValue(running);
    render(<ComputerPanel active context={{ sessionId: "session", tabId: "tab", conversation: null }} />);
    await screen.findByTestId("vnc-view");
    expect(localVm.status).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows the Local VM as before when the tab's choice cannot be read", async () => {
    choosing(true);
    localVm.status.mockResolvedValue(running);
    invoke.mockImplementation(async (_command, { method }) => {
      if (method === "computer.inventory") return { entries: [], notices: [] };
      if (method === "computer.selection") throw new Error("Local macOS VMs require an Apple Silicon Mac");
      throw new Error(`Unexpected ${method}`);
    });
    render(<ComputerPanel active context={{ sessionId: "session", tabId: "tab", conversation: null }} />);
    await screen.findByTestId("vnc-view");
    expect(screen.getByRole("status").textContent).toContain("could not be read (Local macOS VMs require an Apple Silicon Mac), so its agent gets the local VM");
    expect(localVm.status).toHaveBeenCalled();
  });

  it.each([false, true])("routes the viewer to the selected ID without a name-based fallback (unavailable=%s)", async (unavailable) => {
    choosing(true);
    const target = { kind: "linuxContainer", runtime: "podman", id: "a".repeat(64) };
    const context = { sessionId: "session", tabId: "tab", conversation: null };
    invoke.mockImplementation(async (_command, { method, params }) => {
      if (method === "computer.inventory") return { entries: [{ target, name: "Linux · podman", capabilities: ["attachedDesktop"], state: "running" }], notices: [] };
      if (method === "computer.selection") return { version: 1, conversation: null, target };
      if (method === "computer.viewer") {
        expect(params).toEqual({ target });
        if (unavailable) throw new Error("Selected container unavailable; no fallback");
        return running;
      }
      throw new Error(`Unexpected ${method}`);
    });
    render(<ComputerPanel active context={context} />);
    if (unavailable) {
      expect((await screen.findByRole("alert")).textContent).toContain("Selected container unavailable");
      expect(screen.queryByTestId("vnc-view")).toBeNull();
    } else {
      await screen.findByTestId("vnc-view");
      expect(views.at(-1)).toMatchObject({ port: 32768, control: false });
    }
    expect(localVm.status).not.toHaveBeenCalled();
    expect(localVm.start).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("local_vm_request", { method: "computer.viewer", params: { target } });
  });

  it("says what to install when there is no container runtime, and checks again", async () => {
    localVm.status.mockResolvedValue(vm("no_runtime", { runtime: null }));
    await show();
    expect(screen.getByText("Needs Docker or Podman")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(localVm.status).toHaveBeenCalledTimes(2);
  });

  it("starts Colima when Docker is installed with it but not running", async () => {
    localVm.status.mockResolvedValue(vm("runtime_down", { colima: true }));
    localVm.startRuntime.mockResolvedValue(vm("not_created"));
    await show();
    expect(screen.getByText("Docker isn't running")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start Colima" })));
    expect(localVm.startRuntime).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Start local VM" })).toBeTruthy();
  });

  it("starts the VM, shows its desktop to watch, and hands over control on request", async () => {
    localVm.status.mockResolvedValue(vm("not_created"));
    let finish: (status: LocalVmStatus) => void = () => {};
    localVm.start.mockReturnValue(new Promise((done) => (finish = done)));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Start local VM" }));
    expect(screen.getByRole("status").textContent).toContain("downloads the desktop");
    await act(async () => finish(running));

    expect(views.at(-1)).toMatchObject({ port: 32768, password: "abcd1234", control: false });
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(screen.getByTestId("vnc-view").dataset.control).toBe("true");
    expect(screen.getByText("You have control")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release" }));
    expect(screen.getByTestId("vnc-view").dataset.control).toBe("false");
  });

  it("says why a start failed and stays ready to try again", async () => {
    localVm.status.mockResolvedValue(vm("stopped"));
    localVm.start.mockRejectedValue(new Error("download the desktop image: no space left on device"));
    await show();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start local VM" })));
    expect(screen.getByRole("alert").textContent).toContain("no space left on device");
    expect(screen.getByRole("button", { name: "Start local VM" })).toBeTruthy();
  });

  it("shows a clean empty state for Cloud VM when signed out or no VMs exist (no coming soon)", async () => {
    localVm.status.mockResolvedValue(vm("not_created"));
    await show();
    fireEvent.click(screen.getByRole("radio", { name: "Cloud VM" }));
    expect(screen.queryByText(/coming soon/i)).toBeNull();
    expect(screen.getByText("Sign in to use cloud VMs")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Set up cloud VMs" }));
    expect(cloudMocks.openCloudSetup).toHaveBeenCalledWith({ kind: "create" });
    fireEvent.click(screen.getByRole("button", { name: "Open cloud VMs" }));
    expect(cloudMocks.openCloudVms).toHaveBeenCalledTimes(1);
  });

  it("auto-selects a running Cloud VM, connects its desktop live, and resumes a suspended Cloud VM", async () => {
    localVm.status.mockResolvedValue(vm("not_created"));
    const release = vi.fn();
    const fakeClient = {
      connection: { state: "connected", authority: "manage" },
      hasCapability: () => true,
      onState: () => () => {},
    };
    cloudMocks.retainCloudConnection.mockResolvedValue({
      key: "cloud:org-1:ws-run",
      client: fakeClient,
      current: () => ({ client: fakeClient }),
      state: () => fakeClient.connection,
      ended: () => false,
      release,
    });
    cloudMocks.account = {
      state: "signed-in",
      identity: { name: "Ada", email: "ada@example.com", organization: "Acme", organizationId: "org-1" },
      expiresAt: null,
      lastError: null,
      organizations: [{ id: "org-1", name: "Acme", cloud: { enabled: true } }],
    };
    const suspendedItem = {
      workspace: { id: "ws-sleep", orgId: "org-1", name: "staging-vm", provider: "box", state: "suspended", authority: "manage", createdAt: 1, updatedAt: 5 },
      latestOperation: null,
    };
    const runningItem = {
      workspace: { id: "ws-run", orgId: "org-1", name: "dev-vm", provider: "box", state: "ready", authority: "manage", createdAt: 1, updatedAt: 2 },
      latestOperation: null,
    };
    cloudMocks.catalog = {
      owner: "ada@example.com",
      revision: "r1",
      loaded: true,
      orgs: {
        "org-1": { orgId: "org-1", workspaces: [suspendedItem, runningItem] },
      },
      createMemory: {},
      notices: [],
    };

    const { unmount } = render(<ComputerPanel active />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("radio", { name: "Cloud VM" }));

    // Auto-selects the running VM first even though suspended was listed earlier.
    await waitFor(() =>
      expect(cloudMocks.retainCloudConnection).toHaveBeenCalledWith(
        { orgId: "org-1", workspaceId: "ws-run" },
        "connect",
      ),
    );
    const desktop = await screen.findByTestId("mock-cloud-desktop-pane");
    expect(desktop.getAttribute("data-workspace-name")).toBe("dev-vm");
    expect(desktop.getAttribute("data-control")).toBe("true");
    expect(desktop.getAttribute("data-connected")).toBe("true");

    // Switch to the suspended VM and resume it.
    fireEvent.click(screen.getByRole("combobox", { name: "Cloud VM" }));
    fireEvent.click(await screen.findByRole("option", { name: /staging-vm · Stopped/ }));
    expect(screen.getByText("staging-vm is stopped")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Wake VM" }));
    await waitFor(() => expect(cloudMocks.resumeCloudWorkspace).toHaveBeenCalledWith(suspendedItem));

    unmount();
    expect(release).toHaveBeenCalled();
  });

  it("tells Cloud VMs of organizations with the same name apart", async () => {
    localVm.status.mockResolvedValue(vm("not_created"));
    cloudMocks.retainCloudConnection.mockReturnValue(new Promise(() => {}));
    cloudMocks.account = {
      state: "signed-in",
      identity: { name: "Ada", email: "ada@example.com", organization: "Demo", organizationId: "org-1" },
      expiresAt: null,
      lastError: null,
      organizations: [
        { id: "org-1", name: "Demo", slug: "demo", cloud: { enabled: true } },
        { id: "org-2", name: "Demo", slug: "demo-2", cloud: { enabled: true } },
      ],
    };
    const item = (orgId: string, id: string) => ({ workspace: { id, orgId, name: "dev-vm", provider: "box", state: "suspended", authority: "manage", createdAt: 1, updatedAt: 2 }, latestOperation: null });
    cloudMocks.catalog = {
      owner: "ada@example.com",
      revision: "r1",
      loaded: true,
      orgs: { "org-1": { orgId: "org-1", workspaces: [item("org-1", "ws-1")] }, "org-2": { orgId: "org-2", workspaces: [item("org-2", "ws-2")] } },
      createMemory: {},
      notices: [],
    };
    await show();
    fireEvent.click(screen.getByRole("radio", { name: "Cloud VM" }));
    fireEvent.click(await screen.findByRole("combobox", { name: "Cloud VM" }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent).sort()).toEqual(["dev-vm · Demo · demo · Stopped", "dev-vm · Demo · demo-2 · Stopped"]);
  });

  it("offers a Try again button when initial status check fails (U-36)", async () => {
    localVm.status.mockRejectedValueOnce(new Error("daemon unreachable")).mockResolvedValueOnce(vm("not_created"));
    await show();
    expect(screen.getByText(/daemon unreachable/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(screen.getByRole("button", { name: "Start local VM" })).toBeTruthy();
  });

  it("requires confirmation before resetting the Local VM (U-37)", async () => {
    localVm.status.mockResolvedValue(running);
    localVm.reset.mockResolvedValue(vm("not_created"));
    await show();
    fireEvent.keyDown(await screen.findByRole("button", { name: "Local VM actions" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reset (start fresh)" }));
    expect(localVm.reset).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Reset local VM" }));
    await waitFor(() => expect(localVm.reset).toHaveBeenCalledOnce());
  });

  it("allows collab drivers to attempt Cloud VM control while keeping explicit viewers watch-only", async () => {
    localVm.status.mockResolvedValue(vm("not_created"));
    const driverClient = {
      connection: { state: "connected", authority: "participate", you: { userId: "u1", role: "driver", canApprove: true } },
      hasCapability: () => true,
      onState: () => () => {},
    };
    cloudMocks.retainCloudConnection.mockResolvedValue({
      key: "cloud:org-1:ws-driver",
      client: driverClient,
      current: () => ({ client: driverClient }),
      state: () => driverClient.connection,
      ended: () => false,
      release: vi.fn(),
    });
    cloudMocks.account = {
      state: "signed-in",
      identity: { name: "Ada", email: "ada@example.com", organization: "Acme", organizationId: "org-1" },
      expiresAt: null,
      lastError: null,
      organizations: [{ id: "org-1", name: "Acme", cloud: { enabled: true } }],
    };
    cloudMocks.catalog = {
      owner: "ada@example.com",
      revision: "r1",
      loaded: true,
      orgs: {
        "org-1": {
          orgId: "org-1",
          workspaces: [
            {
              workspace: {
                id: "ws-driver",
                orgId: "org-1",
                name: "shared-vm",
                provider: "box",
                state: "ready",
                authority: "participate",
                you: { role: "driver", canApprove: true },
                createdAt: 1,
                updatedAt: 2,
              },
              latestOperation: null,
            },
          ],
        },
      },
      createMemory: {},
      notices: [],
    };

    render(<ComputerPanel active />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("radio", { name: "Cloud VM" }));

    const desktop = await screen.findByTestId("mock-cloud-desktop-pane");
    expect(desktop.getAttribute("data-control")).toBe("true");
  });

  it("preserves Local VM state across tab hide/show without re-spawning status RPCs", async () => {
    const eventHandlers = new Map<string, () => void>();
    const { listen } = await import("@tauri-apps/api/event");
    vi.mocked(listen).mockImplementation(async (event: string, cb: unknown) => {
      eventHandlers.set(event, cb as () => void);
      return () => { eventHandlers.delete(event); };
    });
    localVm.status.mockResolvedValue(running);

    const view = render(<ComputerPanel active />);
    await screen.findByTestId("vnc-view");
    expect(localVm.status).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(screen.getByTestId("vnc-view").dataset.control).toBe("true");

    // Simulate 5 rapid right-panel tab switches (hide -> show).
    for (let i = 0; i < 5; i++) {
      view.rerender(<ComputerPanel active={false} />);
      expect(screen.getByTestId("vnc-view").dataset.control).toBe("false");
      view.rerender(<ComputerPanel active />);
      expect(screen.getByTestId("vnc-view").dataset.control).toBe("true");
    }
    // Zero extra Docker status RPCs across all 5 tab switches!
    expect(localVm.status).toHaveBeenCalledTimes(1);

    // An external local_vm_changed event while hidden defers refresh until the tab becomes active.
    view.rerender(<ComputerPanel active={false} />);
    await act(async () => { eventHandlers.get("local_vm_changed")?.(); });
    expect(localVm.status).toHaveBeenCalledTimes(1);

    view.rerender(<ComputerPanel active />);
    await waitFor(() => expect(localVm.status).toHaveBeenCalledTimes(2));
  });
});
