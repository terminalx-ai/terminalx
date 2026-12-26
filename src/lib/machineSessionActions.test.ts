import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineSessionRow } from "@/lib/machineCatalog";

const m = vi.hoisted(() => ({
  update: vi.fn(async () => undefined), remove: vi.fn(async () => ({})), showError: vi.fn(), archived: false, undo: vi.fn(), confirm: vi.fn(async () => true), welcome: vi.fn(), select: vi.fn(),
  store: { selectedSessionId: null as string | null, navigationVersion: 1 }, client: null as null | Record<string, unknown>, tabs: [] as unknown[],
}));
vi.mock("@/lib/api", () => ({ errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)) }));
vi.mock("@/lib/archiveNotices", () => ({ offerCustomArchiveUndo: m.undo }));
vi.mock("@/lib/errorToasts", () => ({ showError: m.showError }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: m.confirm }));
vi.mock("@/lib/cloudAgents", () => ({ getCloudAgents: () => ({ tabs: m.tabs }) }));
vi.mock("@/lib/cloudSessions", () => ({ NEEDS_SECOND_CONFIRMATION: "This workspace needs a second confirmation before it is removed" }));
vi.mock("@/lib/machineConnections", () => ({ getMachineConnections: () => null, machineConnection: () => ({ machine: { name: "Mac mini" } }) }));
vi.mock("@/lib/machineCatalog", () => ({ findMachineSession: () => ({ ...ROW, archived: m.archived }), updateMachineSession: m.update, deleteMachineSession: m.remove, liveMachineClient: () => m.client, machineAgentScope: () => ({}) }));
vi.mock("@/lib/sessions", () => ({ getSessionStore: () => ({ ...m.store }), openWelcome: m.welcome, selectCloudSession: m.select }));

const KEY = "machine:m-mini:p:s";
const ROW = { key: KEY, machineId: "m-mini", projectId: "p", sessionId: "s", title: "Add read markers", worktreeName: "read-markers" } as unknown as MachineSessionRow;
const { askToDeleteMachineSession, forkMachineSession, setMachineSessionArchived } = await import("./machineSessionActions");

beforeEach(() => {
  vi.clearAllMocks();
  m.confirm.mockResolvedValue(true);
  m.store = { selectedSessionId: KEY, navigationVersion: 1 };
  m.tabs = [];
  m.archived = false;
  m.client = { listAgentTabs: vi.fn(async () => [{ tabId: "t", lastSeq: 7 }]), forkAgentTab: vi.fn(async () => ({ sessionId: "forked", tabId: "t2" })) };
});

describe("archiving", () => {
  it("leaves the open session and offers Undo, which brings it back on the machine", async () => {
    await setMachineSessionArchived(KEY, true);
    expect(m.update).toHaveBeenCalledWith(KEY, { archived: true });
    expect(m.welcome).toHaveBeenCalledOnce();
    const offered = m.undo.mock.calls[0]![0];
    expect(offered).toMatchObject({ sessionId: KEY, title: "Add read markers", project: "Mac mini" });
    await offered.restore();
    expect(m.update).toHaveBeenLastCalledWith(KEY, { archived: false });
  });

  it("does not take a person away who went elsewhere while the machine answered", async () => {
    m.update.mockImplementationOnce(async () => { m.store = { selectedSessionId: KEY, navigationVersion: 2 }; return undefined; });
    await setMachineSessionArchived(KEY, true);
    expect(m.welcome).not.toHaveBeenCalled();
  });

  it("offers no Undo when the machine refused, nor for bringing one back", async () => {
    m.update.mockRejectedValueOnce(new Error("The machine is not connected"));
    await expect(setMachineSessionArchived(KEY, true)).rejects.toThrow("not connected");
    m.archived = true;
    await setMachineSessionArchived(KEY, false);
    expect(m.update).toHaveBeenLastCalledWith(KEY, { archived: false });
    expect(m.undo).not.toHaveBeenCalled();
  });
});

it("leaves one alone that was put away already: no Undo would bring back what somebody archived long ago", async () => {
  m.archived = true;
  await setMachineSessionArchived(KEY, true);
  expect(m.update).not.toHaveBeenCalled();
  expect(m.undo).not.toHaveBeenCalled();
});

describe("deleting", () => {
  const REASON = "This workspace needs a second confirmation before it is removed: 2 files are not committed.";

  it("asks once where nothing would be lost, and nothing at all happens on No", async () => {
    m.confirm.mockResolvedValueOnce(false);
    await askToDeleteMachineSession(ROW);
    expect(m.remove).not.toHaveBeenCalled();
    await askToDeleteMachineSession(ROW);
    expect(m.confirm).toHaveBeenCalledTimes(2);
    expect(m.confirm.mock.calls[1]).toEqual([expect.objectContaining({ body: expect.stringContaining("the chat history on Mac mini. Its worktree and branch are also removed if no other session uses them.") })]);
    expect(m.remove.mock.calls).toEqual([[ROW]]);
    expect(m.welcome).toHaveBeenCalledOnce();
  });

  it("asks a second time with the machine's own reason, and only then deletes what is not safe elsewhere", async () => {
    m.remove.mockRejectedValueOnce(new Error(REASON));
    await askToDeleteMachineSession(ROW);
    expect(m.confirm.mock.calls[1]).toEqual([expect.objectContaining({ title: 'Delete "Add read markers" and its worktree anyway?', body: `${REASON}\n\nNothing was deleted.` })]);
    expect(m.remove.mock.calls).toEqual([[ROW], [ROW, { confirmedUnsafe: true }]]);
  });

  it("keeps everything when the second answer is No, and passes on any other refusal", async () => {
    m.remove.mockRejectedValueOnce(new Error(REASON));
    m.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await askToDeleteMachineSession(ROW);
    expect(m.remove).toHaveBeenCalledOnce();
    expect(m.welcome).not.toHaveBeenCalled();
    m.remove.mockRejectedValueOnce(new Error("An agent is working here."));
    m.confirm.mockClear();
    await expect(askToDeleteMachineSession(ROW)).rejects.toThrow("An agent is working here.");
    // No second question on another kind of refusal.
    expect(m.confirm).toHaveBeenCalledOnce();
  });

  it("deletes nothing when the machine goes away between the two questions", async () => {
    m.remove.mockRejectedValueOnce(new Error(REASON)).mockRejectedValueOnce(new Error("The machine is not connected"));
    await expect(askToDeleteMachineSession(ROW)).rejects.toThrow("The machine is not connected");
    expect(m.welcome).not.toHaveBeenCalled();
    expect(m.showError).not.toHaveBeenCalled();
  });

  it("says what stayed there, and nothing where all of it went", async () => {
    await askToDeleteMachineSession(ROW);
    expect(m.showError).not.toHaveBeenCalled();
    m.remove.mockResolvedValueOnce({ worktreeKept: true });
    await askToDeleteMachineSession(ROW);
    expect(m.showError).toHaveBeenLastCalledWith("Deleted “Add read markers”.", "The worktree stayed: other sessions still use it.", { title: "Session deleted", tone: "success" });
    m.remove.mockResolvedValueOnce({ keptBranch: "read-markers" });
    await askToDeleteMachineSession(ROW);
    expect(m.showError.mock.calls.at(-1)![1]).toContain("The branch read-markers was kept");
  });
});

describe("forking", () => {
  it("copies the chat as far as it goes and opens the copy", async () => {
    await forkMachineSession(ROW, "t");
    expect(m.client!.forkAgentTab).toHaveBeenCalledWith({ sessionId: "s", tabId: "t", endSeq: 7, into: "session" });
    expect(m.select).toHaveBeenCalledWith("machine:m-mini:p:forked");
  });

  it("says so where there is nothing to copy, or no machine to ask", async () => {
    m.client!.listAgentTabs = vi.fn(async () => []);
    await expect(forkMachineSession(ROW, "t")).rejects.toThrow("Nothing to fork in this chat yet.");
    m.client = null;
    await expect(forkMachineSession(ROW, "t")).rejects.toThrow("The machine is not connected");
  });
});
