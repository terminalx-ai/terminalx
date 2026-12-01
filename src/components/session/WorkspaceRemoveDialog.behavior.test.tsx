import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeWorkspaceRemove, openWorkspaceRemove } from "@/lib/dialogs";
import type { WorkspaceDisposition } from "@/types/session";
import { WorkspaceRemoveDialog } from "./WorkspaceRemoveDialog";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  confirmRiskyRemoval: vi.fn(),
  reportBranchOutcome: vi.fn(),
}));

vi.mock("@/lib/configuration", () => ({
  configuration: {
    resolve: (...args: unknown[]) => mocks.resolve(...args),
  },
}));

vi.mock("@/lib/worktreeConfirm", () => ({
  confirmRiskyRemoval: (...args: unknown[]) => mocks.confirmRiskyRemoval(...args),
  reportBranchOutcome: (...args: unknown[]) => mocks.reportBranchOutcome(...args),
}));

vi.mock("@/lib/archiveScript", () => ({
  archiveFailure: () => null,
  archiveFailureDetail: () => "",
  archiveFailureTitle: () => "",
  useArchiveTerminal: () => null,
}));

function makeHost(disposition: WorkspaceDisposition) {
  return {
    key: "test-host",
    turnRunning: () => false,
    disposition: vi.fn(async () => disposition),
    remove: vi.fn(async () => ({ sessions: [], keptBranch: null, rescuedBranch: null })),
  };
}

const cleanMerged: WorkspaceDisposition = {
  exists: true,
  checked: true,
  isMain: false,
  branch: "raccoon/feature",
  uncommitted: 0,
  unpushed: 0,
  pr: null,
  prChecked: true,
  sessions: 1,
  sessionTitles: ["Test"],
  sessionIds: ["s1"],
  landed: {
    checked: true,
    branch: "raccoon/feature",
    head: "abc123",
    base: "origin/main",
    uncommitted: 0,
    stashes: 0,
    clean: true,
    merged: "ancestor",
    unmergedCommits: 0,
    pushed: true,
    fresh: true,
    notVerified: null,
    safe: true,
    losses: [],
    digest: "d1",
  },
};

const unpushedDirty: WorkspaceDisposition = {
  exists: true,
  checked: true,
  isMain: false,
  branch: "raccoon/wip",
  uncommitted: 0,
  unpushed: 2,
  pr: null,
  prChecked: true,
  sessions: 1,
  sessionTitles: ["WIP"],
  sessionIds: ["s2"],
  landed: {
    checked: true,
    branch: "raccoon/wip",
    head: "def456",
    base: "origin/main",
    uncommitted: 0,
    stashes: 0,
    clean: true,
    merged: null,
    unmergedCommits: 2,
    pushed: false,
    fresh: true,
    notVerified: null,
    safe: false,
    losses: ["2 unpushed commits on raccoon/wip"],
    digest: "d2",
  },
};

beforeEach(() => {
  mocks.resolve.mockReset();
  mocks.confirmRiskyRemoval.mockReset().mockResolvedValue(false);
  mocks.reportBranchOutcome.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  closeWorkspaceRemove();
  cleanup();
});

describe("WorkspaceRemoveDialog branch-removal default (PRO-202)", () => {
  it("preselects Keep branch when default is 'keep' even for a safe merged workspace", async () => {
    mocks.resolve.mockResolvedValue({ values: { removeWorkspaceBehavior: { value: "keep" } } });
    const host = makeHost(cleanMerged);
    openWorkspaceRemove({ projectPath: "/repo", path: "/repo/.raccoon/worktrees/wt", name: "wt", mode: "settle", host });
    render(<WorkspaceRemoveDialog />);
    const toggle = await screen.findByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("preselects Delete branch when default is 'delete' but still blocks on unpushed commits", async () => {
    mocks.resolve.mockResolvedValue({ values: { removeWorkspaceBehavior: { value: "delete" } } });
    const host = makeHost(unpushedDirty);
    openWorkspaceRemove({ projectPath: "/repo", path: "/repo/.raccoon/worktrees/wip", name: "wip", mode: "settle", host });
    render(<WorkspaceRemoveDialog />);
    const toggle = await screen.findByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));

    // Clicking Remove anyway still invokes the risky-removal confirmation guard; refusing it aborts removal.
    fireEvent.click(screen.getByRole("button", { name: /Remove anyway/ }));
    await waitFor(() => expect(mocks.confirmRiskyRemoval).toHaveBeenCalledWith(
      "/repo/.raccoon/worktrees/wip",
      ["2 unpushed commits on raccoon/wip"],
    ));
    expect(host.remove).not.toHaveBeenCalled();
  });

  it("follows clean-and-merged heuristic when default is 'ask'", async () => {
    mocks.resolve.mockResolvedValue({ values: { removeWorkspaceBehavior: { value: "ask" } } });
    const host = makeHost(unpushedDirty);
    openWorkspaceRemove({ projectPath: "/repo", path: "/repo/.raccoon/worktrees/wip", name: "wip", mode: "settle", host });
    render(<WorkspaceRemoveDialog />);
    const toggle = await screen.findByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });
});
