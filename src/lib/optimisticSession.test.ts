import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const optimistic = await import("./optimisticSession");
const sessions = await import("./sessions");
const drafts = await import("./drafts");
const { localSessionBackend } = await import("./sessionBackend");
const { mcp } = await import("./mcpServers");
const { subscribeMcpStatusInvalidation } = await import("./startupCache");

const rollback = (over: Partial<import("./optimisticSession").OptimisticRollback> = {}) => ({
  text: "draft",
  error: "failed",
  images: [],
  files: [],
  projectPath: "/repos/a" as string | null,
  quick: false,
  modal: false,
  ...over,
});

function session(id: string, tabId: string): SessionEntry {
  const now = "2026-12-05T00:00:00Z";
  return {
    id,
    kind: "project",
    projectPath: "/repos/a",
    cwd: "/repos/a",
    worktreeName: null,
    branch: "main",
    baseRef: null,
    worktreeRemoved: false,
    title: "t",
    created: now,
    modified: now,
    archived: false,
    pinned: false,
    activeTab: tabId,
    tabs: [{ id: tabId, harness: "claude", model: "sonnet", effort: null, permissionMode: "default", status: "in_progress", created: now, modified: now }],
  } as SessionEntry;
}

beforeEach(() => {
  optimistic.resetOptimisticSessionsForTests();
  invoke.mockReset();
  invoke.mockResolvedValue(null);
});

describe("failed optimistic starts go back to their own form", () => {
  it("is taken only by the same project's form, or the same kind of chat's", () => {
    optimistic.saveOptimisticRollback(rollback({ projectPath: "/repos/a", text: "for a" }));
    optimistic.saveOptimisticRollback(rollback({ projectPath: null, quick: true, text: "quick chat" }));

    expect(optimistic.takeOptimisticRollback({ kind: "project", projectPath: "/repos/b" })).toBeNull();
    expect(optimistic.takeOptimisticRollback({ kind: "chat", quick: false })).toBeNull();
    expect(optimistic.takeOptimisticRollback(null)).toBeNull();

    expect(optimistic.peekOptimisticRollback({ kind: "project", projectPath: "/repos/a" })?.text).toBe("for a");
    expect(optimistic.takeOptimisticRollback({ kind: "project", projectPath: "/repos/a" })?.text).toBe("for a");
    expect(optimistic.takeOptimisticRollback({ kind: "project", projectPath: "/repos/a" })).toBeNull();
    expect(optimistic.takeOptimisticRollback({ kind: "chat", quick: true })?.text).toBe("quick chat");
  });

  it("keeps several failed starts apart, oldest first", () => {
    optimistic.saveOptimisticRollback(rollback({ text: "one" }));
    optimistic.saveOptimisticRollback(rollback({ projectPath: "/repos/b", text: "other" }));
    optimistic.saveOptimisticRollback(rollback({ text: "two" }));
    const here = { kind: "project", projectPath: "/repos/a" } as const;
    expect(optimistic.takeOptimisticRollback(here)?.text).toBe("one");
    expect(optimistic.takeOptimisticRollback(here)?.text).toBe("two");
    expect(optimistic.peekOptimisticRollback({ kind: "project", projectPath: "/repos/b" })?.text).toBe("other");
  });
});

describe("a session that is still being created", () => {
  it("sends nothing to the backend under its window-only id, and holds the composer with a reason", async () => {
    const backend = localSessionBackend("optimistic:held-1");
    expect(backend.sendHeldReason).toBe(optimistic.SESSION_STARTING_REASON);
    await expect(backend.send("optimistic-tab:1", "hello", [])).rejects.toThrow(optimistic.SESSION_STARTING_REASON);
    await expect(backend.changeHeldQueue!("optimistic-tab:1", { type: "enqueue", text: "later", images: [], sendNow: false })).rejects.toThrow(optimistic.SESSION_STARTING_REASON);
    await expect(backend.setModel("optimistic-tab:1", "opus")).rejects.toThrow(optimistic.SESSION_STARTING_REASON);
    await expect(backend.setEffort("optimistic-tab:1", "high")).rejects.toThrow(optimistic.SESSION_STARTING_REASON);
    await expect(backend.setPermissionMode("optimistic-tab:1", "plan")).rejects.toThrow(optimistic.SESSION_STARTING_REASON);
    expect(invoke).not.toHaveBeenCalled();

    const real = localSessionBackend("real-held-1");
    expect(real.sendHeldReason).toBeUndefined();
    invoke.mockResolvedValueOnce({ events: [], queued: false });
    await real.send("tab-1", "hello", []);
    expect(invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({ sessionId: "real-held-1", tabId: "tab-1" }));
  });

  it("moves what was typed meanwhile to the real tab once the session exists", () => {
    const opt = session("optimistic:typed-1", "optimistic-tab:typed-1");
    sessions.beginOptimisticSession(opt);
    drafts.setDraft("optimistic-tab:typed-1", "a follow-up typed while starting");
    sessions.reconcileOptimisticSession(opt.id, session("real-typed-1", "real-tab-typed-1"));
    expect(drafts.getDraft("real-tab-typed-1")).toBe("a follow-up typed while starting");
    expect(drafts.getDraft("optimistic-tab:typed-1")).toBe("");
  });

  it("gives what was typed meanwhile back with the first prompt when the start fails", () => {
    const opt = session("optimistic:typed-2", "optimistic-tab:typed-2");
    sessions.beginOptimisticSession(opt);
    drafts.setDraft("optimistic-tab:typed-2", "and also this");
    sessions.rollbackOptimisticSession(opt.id, rollback({ text: "first prompt" }));
    expect(optimistic.takeOptimisticRollback({ kind: "project", projectPath: "/repos/a" })?.text).toBe("first prompt\n\nand also this");
    expect(drafts.getDraft("optimistic-tab:typed-2")).toBe("");
  });
});

describe("MCP servers changed in Settings", () => {
  it("marks the composer's cached status stale after each change lands", async () => {
    const stale = vi.fn();
    const stop = subscribeMcpStatusInvalidation(stale);
    invoke.mockResolvedValue({ servers: [] });
    await mcp.save({} as Parameters<typeof mcp.save>[0]);
    await mcp.remove("local/a");
    await mcp.setOff("local/a", true);
    expect(stale).toHaveBeenCalledTimes(3);
    await mcp.list();
    await mcp.check("local/a");
    expect(stale).toHaveBeenCalledTimes(3);
    invoke.mockRejectedValueOnce(new Error("refused"));
    await expect(mcp.remove("local/b")).rejects.toThrow("refused");
    expect(stale).toHaveBeenCalledTimes(3);
    stop();
  });
});
