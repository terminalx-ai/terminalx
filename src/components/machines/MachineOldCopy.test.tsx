import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { ServerBroughtUp, ServerLooked } from "@/lib/sshFleet";
import { pairedMachine } from "./machineFixtures.test-utils";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { isNotNow, resetOldCopiesForTests } from "@/lib/oldServerCopy";
import { OldServerCopy, asksAtConnect } from "./MachineOldCopy";

const MACHINE = pairedMachine({ machineId: "m1", name: "dev-box", ssh: { target: "dev@10.0.0.4", remotePort: 6768 } });
const LOOKED: ServerLooked = {
  look: { copies: [{ path: "/home/dev/.terminalx/bin/terminalx-serve-0.2.82", version: "0.2.82", installed: "byTheApp", pid: 333, current: false }] },
  way: { way: "restartNeeded", pid: 333, from: "0.2.82" },
  newest: "0.2.83",
  noVersion: null,
};

let looked: ServerLooked;
/** What the server answers to a try that ends nothing, and to one that may stop the old copy. */
let goesOn: ServerBroughtUp;
let ended: ServerBroughtUp;
let chats: { title: string; status: string }[];
let terminals: { number: number }[];
let others: { id: string; label: string }[];

const client = {
  listSessions: async () => chats.map(({ title, status }) => ({ id: title, title, archived: false, tabs: [{ id: "t", status }] })),
  listPtys: async () => ({ epoch: "e", terminals: terminals.map(({ number }) => ({ ptyId: `p${number}`, number, cwd: "/home/dev/work", exited: false })) }),
  machineUpdateStatus: async () => ({ otherComputers: others }),
} as unknown as WorkspaceRpcClient;

beforeEach(() => {
  looked = LOOKED;
  goesOn = { ended: "waits", version: "0.2.83", said: "" };
  ended = { ended: "done", version: "0.2.83", said: "" };
  chats = [{ title: "Count the herons", status: "in_progress" }, { title: "At rest", status: "completed" }];
  terminals = [{ number: 1 }];
  others = [{ id: "c2", label: "Another laptop" }];
  resetOldCopiesForTests();
  localStorage.clear();
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: { stop?: number | null } = {}) => {
    if (command === "server_look") return looked;
    if (command === "server_bring_up") return args.stop == null ? goesOn : ended;
    throw new Error(`unexpected ${command}`);
  });
});
afterEach(cleanup);

const tried = () => mocks.invoke.mock.calls.filter(([command, args]) => command === "server_bring_up" && args.stop === null);
const stopped = () => mocks.invoke.mock.calls.filter(([command, args]) => command === "server_bring_up" && args.stop !== null);
const ask = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Bring it up to date" }));
  fireEvent.click(await screen.findByRole("button", { name: "End it now…" }));
  return screen.findByTestId("old-copy-confirm");
};

describe("the question about a server an earlier version set up", () => {
  it("goes on as the new version at the first press, and asks nothing where nothing ends", async () => {
    goesOn = { ended: "done", version: "0.2.83", said: "" };
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Bring it up to date" }));
    expect(await screen.findByText("dev-box runs TerminalX 0.2.83 now, and it is back by itself after a restart.")).toBeTruthy();
    expect([tried().length, stopped()]).toEqual([1, []]);
    expect(screen.queryByTestId("old-copy-confirm")).toBeNull();
  });

  it("says that nothing was ended when something cannot go along, and tries again on a press", async () => {
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Bring it up to date" }));
    expect(await screen.findByText("TerminalX 0.2.83 is ready on dev-box, and nothing was ended.")).toBeTruthy();
    goesOn = { ended: "done", version: "0.2.83", said: "" };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/dev-box runs TerminalX 0\.2\.83 now/)).toBeTruthy();
    expect([tried().length, stopped()]).toEqual([2, []]);
  });

  it("names what ends and who loses it, and the quiet answer is the one at hand", async () => {
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    expect(await screen.findByText("dev-box was set up by an earlier version of this app.")).toBeTruthy();
    const dialog = await ask();
    expect(within(dialog).getByRole("region", { name: "What this ends" }).textContent).toBe("This ends 1 chat at work and 1 terminalCount the heronsTerminal 1 in /home/dev/work");
    expect(within(dialog).getByRole("region", { name: "Also connected" }).textContent).toContain("Another laptop");
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Not now" })));
    fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
    expect(screen.queryByTestId("old-copy-confirm")).toBeNull();
    expect(stopped()).toEqual([]);
  });

  it("stops just the process it looked at after a yes, and says what runs then", async () => {
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    fireEvent.click(within(await ask()).getByRole("button", { name: "End them and update" }));
    expect(await screen.findByText("dev-box runs TerminalX 0.2.83 now, and it is back by itself after a restart.")).toBeTruthy();
    expect(stopped()).toEqual([["server_bring_up", { server: { target: "dev@10.0.0.4", sshPort: null, identityFile: null, configPath: null }, stop: 333 }]]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("asks again when more has begun since the question", async () => {
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    const dialog = await ask();
    chats = [...chats, { title: "Begun a moment ago", status: "in_progress" }];
    fireEvent.click(within(dialog).getByRole("button", { name: "End them and update" }));
    expect(await screen.findByText("Begun a moment ago")).toBeTruthy();
    expect(stopped()).toEqual([]);
    fireEvent.click(within(screen.getByTestId("old-copy-confirm")).getByRole("button", { name: "End them and update" }));
    await waitFor(() => expect(stopped()).toHaveLength(1));
  });

  it("does not go by an old answer when the server no longer says what runs", async () => {
    let answers = true;
    render(<OldServerCopy machine={MACHINE} client={async () => (answers ? client : null)} />);
    const dialog = await ask();
    answers = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "End them and update" }));
    expect(await screen.findByText(/did not say what runs there now/)).toBeTruthy();
    expect(stopped()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Update all the same" }));
    await waitFor(() => expect(stopped()).toHaveLength(1));
  });

  it("says plainly that nothing runs, or that it could not tell", async () => {
    chats = [];
    terminals = [];
    const { unmount } = render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    const quiet = await ask();
    expect(quiet.textContent).toContain("Nothing: no chat is at work, and no terminal is open.");
    expect(within(quiet).getByRole("button", { name: "Update" })).toBeTruthy();
    unmount();
    resetOldCopiesForTests();
    render(<OldServerCopy machine={MACHINE} client={async () => null} />);
    const silent = await ask();
    expect(silent.textContent).toContain("dev-box did not say what runs there now.");
    expect(within(silent).getByRole("button", { name: "Update all the same" })).toBeTruthy();
  });

  it("tells that the earlier one runs again when the new one did not come up", async () => {
    ended = { ended: "failed", why: "service_does_not_stay_up", left: "back" };
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    fireEvent.click(within(await ask()).getByRole("button", { name: "End them and update" }));
    expect(await screen.findByText(/The earlier one runs again on dev-box, with its chats/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Look again" })).toBeTruthy();
  });

  it("offers nothing for a copy somebody else set up", async () => {
    looked = { ...LOOKED, way: { way: "refused", reason: "somebodyElses", path: "/opt/tools/terminalx-serve" } };
    render(<OldServerCopy machine={MACHINE} client={async () => client} />);
    expect(await screen.findByText(/was not set up by this app: it runs from \/opt\/tools\/terminalx-serve/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Bring it up to date" })).toBeNull();
  });

  it("goes on after a Not now, and Connect does not ask about that server again", async () => {
    const goOn = vi.fn();
    render(<OldServerCopy machine={MACHINE} client={async () => client} onNotNow={goOn} />);
    expect(asksAtConnect(MACHINE, true)).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(goOn).toHaveBeenCalledTimes(1);
    expect([isNotNow("m1"), asksAtConnect(MACHINE, true), stopped()]).toEqual([true, false, []]);
    expect(asksAtConnect({ ...MACHINE, machineId: "m2" }, true)).toBe(true);
    expect(asksAtConnect({ ...MACHINE, machineId: "m2" }, false)).toBe(false);
  });
});
