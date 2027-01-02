import { describe, expect, it } from "vitest";
import type { AgentTabInfo, RuntimeSessionTab } from "@terminalx/portable/workspace";
import type { RemoteRepository } from "@terminalx/portable/workspaceGit";
import type { CloudAgentTab } from "@/lib/cloudAgents";
import { sessionPlace, shownRepository, tabEntry, terminalProcess } from "@/lib/cloudSession";

const ask = { requestId: "r1", toolName: "Bash", input: { command: "touch probe" }, options: [] };

function chat(info: Partial<AgentTabInfo>): CloudAgentTab {
  return {
    tabId: "t1",
    info: { sessionId: "s1", tabId: "t1", title: "Build", harness: "claude", transport: "structuredStdio", model: "opus", effort: null, permissionMode: "default", status: "idle", process: "running", pendingPermissions: [], followUps: [], lastSeq: 4, created: "2026-01-01T00:00:00Z", modified: "2026-01-01T00:00:00Z", ...info },
  } as unknown as CloudAgentTab;
}

describe("a cloud chat's status", () => {
  it("waits while the agent asks, so the chat shows the request and Stop", () => {
    expect(tabEntry(chat({ status: "waiting", pendingPermissions: [ask] }), false).status).toBe("waiting");
  });

  it("waits while the agent asks even when an older runtime says its process is gone", () => {
    expect(tabEntry(chat({ status: "waiting", process: "exited", pendingPermissions: [ask] }), false).status).toBe("waiting");
  });

  it("works while its agent runs a turn", () => {
    expect(tabEntry(chat({ status: "in_progress" }), false).status).toBe("in_progress");
  });

  it.each(["in_progress", "waiting"] as const)("is idle when its process ended mid-turn (%s) and nothing is asked", (status) => {
    expect(tabEntry(chat({ status, process: "exited" }), false).status).toBe("idle");
  });

  it("is idle in a stopped workspace, whatever was asked before it stopped", () => {
    expect(tabEntry(chat({ status: "waiting", pendingPermissions: [ask] }), true).status).toBe("idle");
  });
});

describe("when a chat on another computer goes on by itself", () => {
  const listed = { goesOnAt: 5_000 } as RuntimeSessionTab;

  it("is kept from its runtime's session list, also where the process has ended", () => {
    expect(tabEntry(chat({ status: "waiting" }), false, listed).goesOnAt).toBe(5_000);
    expect(tabEntry(chat({ status: "waiting", process: "exited" }), false, listed)).toMatchObject({ status: "idle", goesOnAt: 5_000 });
  });

  it("is not said of one at work, one that asks, one in a stopped workspace, or one whose runtime does not say", () => {
    expect(tabEntry(chat({ status: "in_progress" }), false, listed).goesOnAt).toBeUndefined();
    expect(tabEntry(chat({ status: "waiting", pendingPermissions: [ask] }), false, listed).goesOnAt).toBeUndefined();
    expect(tabEntry(chat({ status: "waiting" }), true, listed).goesOnAt).toBeUndefined();
    expect(tabEntry(chat({ status: "waiting" }), false).goesOnAt).toBeUndefined();
  });
});

describe("the process a tab's terminal view reads", () => {
  it("has no terminal to attach to while a chat agent runs", () => {
    expect(terminalProcess(chat({}).info)).toBe("exited");
  });

  it("is the runtime's word for an agent in a terminal", () => {
    expect(terminalProcess(chat({ transport: undefined }).info)).toBe("running");
    expect(terminalProcess(chat({ transport: undefined, process: "not-started" }).info)).toBe("not-started");
  });
});

describe("where a cloud session's Files and Changes look", () => {
  const repos = (...names: string[]) => names.map((repo) => ({ repo })) as RemoteRepository[];
  const own = ".raccoon/worktrees/fix-build";

  it("is the session's own worktree, not the workspace's folder", () => {
    const place = sessionPlace({ worktreeName: "fix-build", fileRepository: own });
    expect(place).toEqual({ kind: "worktree", repo: own });
    expect(shownRepository(repos(".", own), place, null)).toBe(own);
  });

  it("is the workspace's folder for a session that works in it", () => {
    const place = sessionPlace({ worktreeName: null });
    expect(place).toEqual({ kind: "workspace" });
    expect(shownRepository(repos(".", "docs"), place, null)).toBe(".");
  });

  it("is what the reader picked while that is still there", () => {
    const place = sessionPlace({ worktreeName: "fix-build", fileRepository: own });
    expect(shownRepository(repos(".", own), place, ".")).toBe(".");
    expect(shownRepository(repos(".", own), place, "docs")).toBe(own);
  });

  it("never falls back to the workspace's folder for a worktree that is not listed", () => {
    expect(shownRepository(repos("."), sessionPlace({ worktreeName: "fix-build", fileRepository: own }), null)).toBeNull();
    const gone = sessionPlace({ worktreeName: "fix-build", fileRepository: null });
    expect(gone).toEqual({ kind: "gone" });
    expect(shownRepository(repos("."), gone, null)).toBeNull();
  });

  it("says when an older runtime does not name the worktree", () => {
    expect(sessionPlace({ worktreeName: "fix-build" })).toEqual({ kind: "unnamed" });
  });
});
