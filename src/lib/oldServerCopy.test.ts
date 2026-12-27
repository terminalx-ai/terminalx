import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSession, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { bringUpOldCopy, chatsAtWork, endedText, getOldCopy, hasMore, isNotNow, isOldCopy, lookForOldCopy, resetOldCopiesForTests, sayNotNow, wayText, workThereNow } from "./oldServerCopy";
import type { ServerBroughtUp, ServerLooked } from "./sshFleet";

const MACHINE = pairedMachine({ machineId: "m1", name: "dev-box", ssh: { target: "dev@10.0.0.4", sshPort: 2222, identityFile: "~/.ssh/k", remotePort: 6768 } });
const LOOKED: ServerLooked = {
  look: { copies: [{ path: "/home/dev/.terminalx/bin/terminalx-serve-0.2.82", version: "0.2.82", installed: "byTheApp", pid: 333, current: false }] },
  way: { way: "restartNeeded", pid: 333, from: "0.2.82" },
  newest: "0.2.83",
  noVersion: null,
};
const session = (title: string, status: string, patch: object = {}) => ({ id: title, title, archived: false, tabs: [{ id: "t", status }], ...patch }) as unknown as RuntimeSession;
const terminal = (number: number, patch: object = {}) => ({ ptyId: `p${number}`, number, cwd: "/home/dev/work", exited: false, ...patch });

beforeEach(() => {
  mocks.invoke.mockReset();
  resetOldCopiesForTests();
  localStorage.clear();
});

describe("a server an earlier version of the app set up", () => {
  it("is one that ran already and lies where the app put it then", () => {
    const found = (binaryPath: string, status: "adopted" | "ready" = "adopted") => isOldCopy({ status, binaryPath });
    expect(found("/home/dev/.terminalx/bin/terminalx-serve-0.2.82")).toBe(true);
    // Just started from a file somebody brought.
    expect(found("/home/dev/.terminalx/bin/terminalx-serve-0.2.82", "ready")).toBe(false);
    expect(found("/home/dev/.terminalx/versions/0.2.83/terminalx-serve")).toBe(false);
    expect(found("/opt/tools/terminalx-serve-0.2.82")).toBe(false);
    expect(isOldCopy(null)).toBe(false);
  });

  it("is looked at once, and again only when that is asked for", async () => {
    mocks.invoke.mockResolvedValue(LOOKED);
    await Promise.all([lookForOldCopy(MACHINE), lookForOldCopy(MACHINE)]);
    await lookForOldCopy(MACHINE);
    expect(mocks.invoke.mock.calls).toEqual([["server_look", { server: { target: "dev@10.0.0.4", sshPort: 2222, identityFile: "~/.ssh/k", configPath: null } }]]);
    await lookForOldCopy(MACHINE, true);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it("goes on as the new version first, and nothing is told to stop", async () => {
    mocks.invoke.mockResolvedValue({ ended: "done", version: "0.2.83", said: "" });
    await bringUpOldCopy(MACHINE, LOOKED, false);
    expect(mocks.invoke).toHaveBeenCalledWith("server_bring_up", { server: expect.objectContaining({ target: "dev@10.0.0.4" }), stop: null });
    expect(getOldCopy("m1")).toMatchObject({ phase: "ended", good: true });
  });

  it("waits when something there cannot go along, and only then has the process stopped that was looked at", async () => {
    mocks.invoke.mockResolvedValueOnce({ ended: "waits", version: "0.2.83", said: "" });
    await bringUpOldCopy(MACHINE, LOOKED, false);
    expect(getOldCopy("m1")).toEqual({ phase: "waits", looked: LOOKED, version: "0.2.83" });
    mocks.invoke.mockResolvedValue({ ended: "done", version: "0.2.83", said: "" });
    await bringUpOldCopy(MACHINE, LOOKED, true);
    expect(mocks.invoke).toHaveBeenCalledWith("server_bring_up", { server: expect.objectContaining({ target: "dev@10.0.0.4" }), stop: 333 });
    expect(getOldCopy("m1")).toEqual({ phase: "ended", good: true, text: "dev-box runs TerminalX 0.2.83 now, and it is back by itself after a restart." });
  });

  it("is left alone when something else stands in the way", async () => {
    await bringUpOldCopy(MACHINE, { ...LOOKED, way: { way: "refused", reason: "somebodyElses", path: "/opt/t/terminalx-serve" } }, false);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(wayText("dev-box", { way: "refused", reason: "somebodyElses", path: "/opt/t/terminalx-serve" })).toContain("was not set up by this app: it runs from /opt/t/terminalx-serve");
  });

  it("tells a version that is not out from one that could not be looked up", () => {
    const way = { way: "refused", reason: "noVersion" } as const;
    expect(wayText("dev-box", way, "there is no signed TerminalX for servers from 0.2.52 to 0.2.83")).toBe("There is no version for servers yet that this app installs. Nothing was changed.");
    expect(wayText("dev-box", way, "list releases from https://api.github.com: timed out")).toContain("could not look up the newest version for servers: list releases");
  });

  it.each([
    ["unchanged", "goes on as before"],
    ["back", "The earlier one runs again on dev-box, with its chats"],
    ["stopping", "has not ended yet"],
    ["nothingRuns", "TerminalX does not run on dev-box now. Its chats are still there"],
    ["unknown", "Look again"],
  ] as const)("says what runs there after a failure that left %s", (left, words) => {
    const text = endedText("dev-box", { ended: "failed", why: "service_does_not_stay_up", left } satisfies ServerBroughtUp);
    expect(text).toContain(words);
    expect(text).toContain("(service_does_not_stay_up)");
  });

  it("says that nothing was touched when the new version does not run there at all", () => {
    expect(endedText("dev-box", { ended: "failed", why: "does_not_run_here", left: "unchanged" })).toBe("The new version does not run on dev-box. Nothing was changed there: TerminalX goes on as before.");
    expect(endedText("dev-box", { ended: "failed", why: "nothing_runs", left: "nothingRuns" })).toBe("TerminalX does not run on dev-box at the moment. Connect to it again to start it.");
  });

  it("names chats at work, open terminals and who else is connected", async () => {
    const client = {
      listSessions: async () => [session("Herons", "in_progress"), session("Asks something", "waiting"), session("At rest", "completed"), session("Put away", "in_progress", { archived: true })],
      listPtys: async () => ({ epoch: "e", terminals: [terminal(1), terminal(2, { exited: true }), terminal(3, { tabId: "an-agents-own" })] }),
      machineUpdateStatus: async () => ({ otherComputers: [{ id: "c2", label: "Another laptop" }] }),
    } as unknown as WorkspaceRpcClient;
    expect(await workThereNow(client)).toEqual({ chats: ["Herons", "Asks something"], terminals: ["Terminal 1 in /home/dev/work"], others: [{ id: "c2", label: "Another laptop" }] });
    expect(chatsAtWork([session("  ", "in_progress")])).toEqual(["A chat without a title"]);
  });

  it("does not call a server quiet that did not answer everything", async () => {
    const client = { listSessions: async () => [], listPtys: async () => Promise.reject(new Error("gone")), machineUpdateStatus: async () => ({ otherComputers: [] }) } as unknown as WorkspaceRpcClient;
    expect(await workThereNow(client)).toBeNull();
    expect(await workThereNow(null)).toBeNull();
  });

  it("notices what began since the question, also under a title that was there", () => {
    const named = { chats: ["Herons"], terminals: [], others: [] };
    expect(hasMore(named, named)).toBe(false);
    expect(hasMore({ ...named, chats: [] }, named)).toBe(false);
    expect(hasMore({ ...named, chats: ["Herons", "Herons"] }, named)).toBe(true);
    expect(hasMore({ ...named, others: [{ id: "c2", label: "x" }] }, named)).toBe(true);
    expect(hasMore(named, null)).toBe(true);
  });

  it("keeps a Not now for its server only", () => {
    sayNotNow("m1");
    sayNotNow("m1");
    expect([isNotNow("m1"), isNotNow("m2")]).toEqual([true, false]);
  });
});
