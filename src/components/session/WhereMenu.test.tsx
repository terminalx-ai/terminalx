import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PairedMachine } from "@/types/machines";

const connections = vi.hoisted(() => ({ machines: [] as PairedMachine[] }));
const { here, startCloud, startMachine } = vi.hoisted(() => ({ here: vi.fn(), startCloud: vi.fn(), startMachine: vi.fn() }));

vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/lib/machineConnections", () => ({
  useMachineConnections: () => ({ machines: connections.machines, connections: {} }),
  machineConnection: () => ({ state: { state: "direct" }, connection: null }),
}));
vi.mock("@/lib/machineCatalog", () => ({ useMachineCatalog: () => ({ machines: {} }) }));
vi.mock("@/lib/cloudModels", () => ({ useRuntimeModels: () => null }));
vi.mock("@/components/machines/useRunningSessions", () => ({ runningSessionCount: () => 0, useFreeMemory: () => null }));
vi.mock("@/lib/machineNewSession", async (original) => ({
  ...(await original<typeof import("@/lib/machineNewSession")>()),
  machineWhereRow: () => ({ enabled: true, detail: "Reachable" }),
}));
vi.mock("@/lib/sessions", async (original) => ({
  ...(await original<typeof import("@/lib/sessions")>()),
  runNewSessionHere: here,
  startCloudSessionIn: startCloud,
  startMachineSessionIn: startMachine,
}));

const { WhereMenu } = await import("./MachineNewSession");
const { accessibilityPress } = await import("@/test/press");

afterEach(() => {
  cleanup();
  connections.machines = [];
  vi.clearAllMocks();
});

const local = { kind: "local" } as const;
const project = { name: "raccoon", path: "/repos/raccoon" };

async function openMenu() {
  await accessibilityPress(screen.getByTestId("where-it-runs"));
  return screen.findByTestId("where-menu");
}

describe("WhereMenu", () => {
  it("lists This Computer (chosen), a disabled Remote with a reason when there is no cloud, and an SSH Host submenu", async () => {
    const onAddMachine = vi.fn();
    render(<WhereMenu lead current={local} localProject={project} localWorktree cloud={[]} onAddMachine={onAddMachine} />);
    const menu = await openMenu();

    const computer = within(menu).getByTestId("where-this-mac");
    expect(computer.textContent).toContain("Runs on this machine");
    expect(computer.getAttribute("aria-checked")).toBe("true");

    const remote = within(menu).getByTestId("where-remote");
    expect(remote.textContent).toContain("Remote");
    expect(remote.getAttribute("aria-disabled")).toBe("true");
    expect(remote.textContent).toMatch(/No cloud organization/);

    const ssh = within(menu).getByTestId("where-ssh-host");
    expect(ssh.textContent).toContain("SSH Host");
    expect(ssh.getAttribute("aria-haspopup")).toBe("menu");
    // Rows come in this order: This Computer, Remote, then SSH Host.
    const order = [computer, remote, ssh].map((el) => Array.from(menu.querySelectorAll("[role^=menuitem]")).indexOf(el));
    expect(order).toEqual([...order].sort((a, b) => a - b));

    fireEvent.keyDown(ssh, { key: "ArrowRight" });
    const add = await screen.findByTestId("where-add-machine");
    expect(add.textContent).toContain("Add SSH host…");
    fireEvent.click(add);
    expect(onAddMachine).toHaveBeenCalledTimes(1);
  });

  it("lists paired machines inside the SSH Host submenu and starts one when picked", async () => {
    connections.machines = [{ machineId: "m-1", name: "dev-server", os: { family: "linux" } } as unknown as PairedMachine];
    render(<WhereMenu lead current={local} localProject={project} localWorktree={false} cloud={[]} onAddMachine={vi.fn()} />);
    const menu = await openMenu();
    expect(within(menu).queryByTestId("where-machine-m-1")).toBeNull();
    fireEvent.keyDown(within(menu).getByTestId("where-ssh-host"), { key: "ArrowRight" });
    const machine = await screen.findByTestId("where-machine-m-1");
    expect(machine.textContent).toContain("dev-server");
    fireEvent.click(machine);
    expect(startMachine).toHaveBeenCalledWith("m-1", null);
  });

  it("offers a cloud organization as Remote through the existing cloud handler", async () => {
    const onCloud = vi.fn();
    const row = { orgId: "org-a", orgName: "Acme", startKey: "cloud:org-a:x", projectCount: 2, locked: null };
    render(<WhereMenu lead current={local} localProject={project} localWorktree cloud={[row]} onCloud={onCloud} onAddMachine={vi.fn()} />);
    const menu = await openMenu();
    expect(within(menu).queryByTestId("where-remote")).toBeNull();
    const remote = within(menu).getByTestId("where-cloud-org-a");
    expect(remote.textContent).toContain("Remote");
    expect(remote.textContent).toContain("Runs in a cloud environment");
    expect(remote.textContent).toContain("Acme");
    fireEvent.click(remote);
    await waitFor(() => expect(onCloud).toHaveBeenCalledWith(row));
  });

  it("keeps Recheck cloud placement when offered", async () => {
    const onRecheck = vi.fn();
    render(<WhereMenu lead current={local} localProject={project} localWorktree cloud={[]} onRecheckCloud={onRecheck} onAddMachine={vi.fn()} />);
    const menu = await openMenu();
    fireEvent.click(within(menu).getByText("Recheck cloud placement"));
    expect(onRecheck).toHaveBeenCalled();
  });
});
