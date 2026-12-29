import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineSessionRow } from "@/lib/machineCatalog";

const m = vi.hoisted(() => ({
  update: vi.fn(async () => undefined), remove: vi.fn(async () => ({})), showError: vi.fn(), archived: false, working: [] as { status: string }[], noWorktree: false, undo: vi.fn(), confirm: vi.fn(async () => true), welcome: vi.fn(), select: vi.fn(),
  store: { selectedSessionId: null as string | null, navigationVersion: 1 }, client: null as null | Record<string, unknown>, tabs: [] as unknown[], events: [] as unknown[], dropped: false, stop: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)) }));
vi.mock("@/lib/archiveNotices", () => ({ offerCustomArchiveUndo: m.undo }));
vi.mock("@/lib/errorToasts", () => ({ showError: m.showError }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn() }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: m.confirm }));
vi.mock("@/lib/cloudAgents", () => ({ getCloudAgents: () => ({ tabs: m.tabs }) }));
vi.mock("@/lib/cloudSessions", () => ({ NEEDS_SECOND_CONFIRMATION: "This workspace needs a second confirmation before it is removed" }));
vi.mock("@/lib/machineConnections", () => ({ getMachineConnections: () => null, machineConnection: () => ({ machine: { name: "Mac mini" } }) }));
vi.mock("@/lib/machineCatalog", () => ({ findMachineSession: () => ({ ...ROW, archived: m.archived, tabs: m.working, ...(m.noWorktree ? { worktreeName: null } : {}) }), updateMachineSession: m.update, deleteMachineSession: m.remove, liveMachineClient: () => m.client, machineAgentScope: () => ({}) }));
vi.mock("@/lib/sessions", () => ({ getSessionStore: () => ({ ...m.store }), openWelcome: m.welcome, selectCloudSession: m.select }));

const KEY = "machine:m-mini:p:s";
const ROW = { key: KEY, machineId: "m-mini", projectId: "p", sessionId: "s", title: "Add read markers", worktreeName: "read-markers", tabs: [] } as unknown as MachineSessionRow;
const { askToDeleteMachineSession, forkMachineSession, setMachineSessionArchived } = await import("./machineSessionActions");

const turn = (seq: number, status = "ok", more: object = {}) => ({ seq, payload: { type: "turn_completed", status }, ...more });

beforeEach(() => {
  vi.clearAllMocks();
  m.confirm.mockResolvedValue(true);
  m.store = { selectedSessionId: KEY, navigationVersion: 1 };
  m.tabs = [];
  m.archived = false;
  m.dropped = false;
  m.working = [];
  m.noWorktree = false;
  // As a runtime writes a chat: after each turn comes its checkpoint.
  m.events = [turn(6), { seq: 7, payload: { type: "turn_checkpoint" } }];
  m.client = { subscribeSession: vi.fn(async (_session: string, _tab: string, onEvent: (event: unknown) => void, options: { onReplayed: () => void }) => { m.events.forEach(onEvent); if (!m.dropped) options.onReplayed(); return m.stop; }), forkAgentTab: vi.fn(async () => ({ sessionId: "forked", tabId: "t2" })) };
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
    expect(m.confirm.mock.calls[1]).toEqual([expect.objectContaining({ title: 'Delete “Add read markers” and its worktree anyway?', body: `${REASON}\n\nNothing was deleted.` })]);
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

  const LOST = "An agent is working there. It is stopped, and what it has not committed is lost.";
  const bodies = () => m.confirm.mock.calls.map((call) => (call as unknown as [{ body: string }])[0].body);

  it.each(["in_progress", "waiting"])("says in both questions that an agent is at work (%s)", async (status) => {
    m.working = [{ status: "completed" }, { status }];
    m.remove.mockRejectedValueOnce(new Error(REASON));
    await askToDeleteMachineSession(ROW);
    expect(bodies()).toEqual([expect.stringMatching(new RegExp(`^${LOST.replaceAll(".", "\\.")}`)), `${REASON}\n\n${LOST}\n\nNothing was deleted.`]);
  });

  it("says it of one that began while the first question stood open", async () => {
    m.confirm.mockImplementationOnce(async () => { m.working = [{ status: "in_progress" }]; return true; });
    m.remove.mockRejectedValueOnce(new Error(REASON));
    await askToDeleteMachineSession(ROW);
    expect(bodies()[0]).not.toContain("An agent is working there");
    expect(bodies()[1]).toContain(LOST);
  });

  it("does not speak of lost work where the agent writes in the project's own folder, which stays", async () => {
    m.working = [{ status: "in_progress" }];
    m.confirm.mockResolvedValueOnce(false);
    m.noWorktree = true;
    await askToDeleteMachineSession({ ...ROW, worktreeName: null } as MachineSessionRow);
    expect(bodies()[0]).toMatch(/^An agent is working there\. It is stopped\.\n\n/);
    expect(bodies()[0]).not.toContain("lost");
  });

  it("says what stayed there, and nothing where all of it went", async () => {
    await askToDeleteMachineSession(ROW);
    expect(m.showError).not.toHaveBeenCalled();
    m.remove.mockResolvedValueOnce({ worktreeKept: true });
    await askToDeleteMachineSession(ROW);
    expect(m.showError).toHaveBeenLastCalledWith("Deleted “Add read markers”.", "The worktree stayed: other sessions still use it.", { title: "Session deleted", tone: "success", stays: true });
    m.remove.mockResolvedValueOnce({ keptBranch: "read-markers" });
    await askToDeleteMachineSession(ROW);
    expect(m.showError.mock.calls.at(-1)![1]).toContain("The branch read-markers was kept");
  });
});

describe("forking", () => {
  it("copies the chat up to its last finished turn, not to what the runtime wrote after it, and opens the copy", async () => {
    await forkMachineSession(ROW, "t");
    expect(m.client!.forkAgentTab).toHaveBeenCalledWith({ sessionId: "s", tabId: "t", endSeq: 6, into: "session" });
    expect(m.select).toHaveBeenCalledWith("machine:m-mini:p:forked");
    expect(m.stop).toHaveBeenCalledOnce();
  });

  it("leaves out a turn that failed, one that still runs, and a subagent's", async () => {
    m.events = [turn(6), turn(12, "error"), turn(15, "ok", { subagent: { id: "a" } }), { seq: 20, payload: { type: "turn_started" } }];
    await forkMachineSession(ROW, "t");
    expect(m.client!.forkAgentTab).toHaveBeenCalledWith(expect.objectContaining({ endSeq: 6 }));
  });

  it("does not call a chat empty when the connection drops while it is read", async () => {
    m.dropped = true;
    m.events = [];
    await expect(forkMachineSession(ROW, "t")).rejects.toThrow("The connection dropped while the chat was read. Try again.");
    expect(m.client!.forkAgentTab).not.toHaveBeenCalled();
  });

  it("says so where there is nothing to copy, or no machine to ask", async () => {
    m.events = [];
    await expect(forkMachineSession(ROW, "t")).rejects.toThrow("Nothing to fork in this chat yet.");
    m.client = null;
    await expect(forkMachineSession(ROW, "t")).rejects.toThrow("The machine is not connected");
  });
});
