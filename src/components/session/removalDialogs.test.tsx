import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { Landed, SessionEntry, WorkspaceDisposition } from "@/types/session";

const mocks = vi.hoisted(() => ({
  ask: vi.fn(),
  message: vi.fn(),
  workspaceDisposition: vi.fn(),
  removeWorkspace: vi.fn(),
  relocateSession: vi.fn(),
}));

vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ id }: { id: string }) => <div data-testid="archive-log">{id}</div> }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: mocks.message }));
// The second confirmation is the app's own dialog (PRO-400): one request object, answered true or false.
vi.mock("@/lib/confirm", () => ({ confirmInApp: mocks.ask }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/api", () => ({
  api: { workspaceDisposition: mocks.workspaceDisposition },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock("@/lib/sessions", () => ({ removeWorkspace: mocks.removeWorkspace, relocateSession: mocks.relocateSession }));

import { closeWorkspaceRemove, openSettle, openWorkspaceDelete } from "@/lib/dialogs";
import { getEditors, openFile, setEditorDirty } from "@/lib/editors";
import { resetWorkspaceRemovals } from "@/lib/workspaceRemoveRun";
import { WorkspaceRemoveDialog } from "./WorkspaceRemoveDialog";

const path = "/p/.raccoon/worktrees/quiet-amber-fox";
const session = { id: "s1", title: "Fix login", projectPath: "/p", cwd: path, worktreeName: "quiet-amber-fox" } as SessionEntry;
const safe: Landed = {
  checked: true,
  branch: "raccoon/quiet-amber-fox",
  head: "0123abcd",
  base: "origin/main",
  uncommitted: 0,
  stashes: 0,
  clean: true,
  merged: "squash",
  unmergedCommits: 0,
  pushed: true,
  fresh: true,
  notVerified: null,
  safe: true,
  losses: [],
  digest: "safe-digest",
};
const workspace = (landed: Landed, extra: Partial<WorkspaceDisposition> = {}): WorkspaceDisposition => ({
  exists: true,
  checked: landed.checked,
  isMain: false,
  branch: landed.branch,
  uncommitted: landed.uncommitted,
  unpushed: 0,
  aheadOfBase: 0,
  pr: null,
  prChecked: true,
  sessions: 2,
  sessionTitles: ["Fix login", "Review the fix"],
  sessionIds: ["s1", "s9"],
  landed,
  ...extra,
});
const dirty: Landed = { ...safe, digest: "dirty-digest", uncommitted: 2, clean: false, safe: false, losses: ["2 uncommitted files would be lost."] };
const unmerged: Landed = { ...safe, digest: "unmerged-digest", merged: null, unmergedCommits: 3, safe: false, losses: ["3 commits are not in origin/main. The branch is pushed, but not merged."] };
const unverified: Landed = { ...safe, digest: "unverified-digest", merged: "ancestor", notVerified: "origin/main could not be fetched (timed out).", safe: false, losses: ["Not verified: origin/main could not be fetched (timed out)."] };
const unchecked: Landed = { ...safe, digest: "unchecked-digest", checked: false, clean: false, merged: null, safe: false, losses: ["This folder is not a working git checkout of this project, so it cannot be checked for uncommitted or unmerged work."] };

const removeButton = () => screen.getByRole("button", { name: /^(Remove workspace|Remove anyway…|Delete anyway…|Delete conversations and workspace)$/ }) as HTMLButtonElement;
const openDelete = () => act(() => openWorkspaceDelete("/p", path, "quiet-amber-fox"));

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.message.mockResolvedValue(undefined);
  mocks.removeWorkspace.mockResolvedValue({ sessions: [], keptBranch: null, rescuedBranch: null });
});
afterEach(() => {
  act(() => {
    closeWorkspaceRemove();
    resetWorkspaceRemovals();
  });
  cleanup();
});

describe("WorkspaceRemoveDialog", () => {
  it("keeps the button disabled until the check has answered", async () => {
    let resolve!: (d: WorkspaceDisposition) => void;
    mocks.workspaceDisposition.mockReturnValue(new Promise<WorkspaceDisposition>((r) => (resolve = r)));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    expect(removeButton().disabled).toBe(true);
    await act(async () => resolve(workspace(safe)));
    expect(removeButton().disabled).toBe(false);
  });

  it.each([
    { projectKey: "cloud:org-1:ws-1", bulkCleanupAvailable: true },
    { projectKey: "machine:mini:project", bulkCleanupAvailable: false },
  ])("reads and removes worktrees on $projectKey and offers bulk cleanup only when it reaches the host", async ({ projectKey, bulkCleanupAvailable }) => {
    const host = {
      key: `${projectKey}|s1`,
      keepConversationsUnavailable: "This action cannot keep conversations.",
      bulkCleanupAvailable,
      disposition: vi.fn(async () => workspace(dirty)),
      remove: vi.fn(async () => ({ keptBranch: null, rescuedBranch: null })),
      turnRunning: () => false,
    };
    mocks.ask.mockResolvedValue(true);
    render(<WorkspaceRemoveDialog />);
    act(() => openWorkspaceDelete(projectKey, "/home/user/app/.raccoon/worktrees/quiet-amber-fox", "quiet-amber-fox", host));
    await screen.findByText("Removing it now needs a second confirmation.");
    expect(host.disposition).toHaveBeenCalledWith({ fetch: true });
    expect(within(screen.getByRole("list", { name: "Sessions in this workspace" })).getByText("Review the fix")).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: "Clean up worktrees…" })).toBe(bulkCleanupAvailable);

    expect(removeButton().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Permanently delete conversations too"));
    fireEvent.click(removeButton());
    await waitFor(() => expect(host.remove).toHaveBeenCalledWith({ keepSessions: false, deleteBranch: false, confirmedDigest: "dirty-digest", expectedSessions: ["s1", "s9"] }));
    // Nothing of it is read or removed on this computer.
    expect(mocks.workspaceDisposition).not.toHaveBeenCalled();
    expect(mocks.removeWorkspace).not.toHaveBeenCalled();
  });

  it("keeps conversations by default when removing a clean, merged workspace", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");
    expect(screen.getByText("Merged: the branch was squash-merged into origin/main.")).toBeTruthy();
    expect(screen.getByText("2 sessions are kept and move to the project:")).toBeTruthy();
    const sessions = within(screen.getByRole("list", { name: "Sessions in this workspace" }));
    expect(sessions.getByText("Fix login")).toBeTruthy();
    expect(sessions.getByText("Review the fix")).toBeTruthy();
    expect(removeButton().textContent).toContain("Remove workspace");
    // This dialog is the caller that asks for the fetch.
    expect(mocks.workspaceDisposition).toHaveBeenCalledWith("/p", path, { fetch: true });

    fireEvent.click(removeButton());
    // The sessions it named are the ones the removal is told to expect.
    await waitFor(() =>
      expect(mocks.removeWorkspace).toHaveBeenCalledWith("/p", path, { keepSessions: true, deleteBranch: true, confirmedDigest: null, expectedSessions: ["s1", "s9"] }),
    );
    expect(mocks.ask).not.toHaveBeenCalled();
  });

  it("names the ignored files that go with a merged workspace, and says that it showed them", async () => {
    const line = "1 file or folder is ignored by Git and only here: .env.local.";
    mocks.workspaceDisposition.mockResolvedValue(workspace({ ...safe, losses: [line], digest: "ignored-digest" }));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged, but files Git ignores go with it.");
    expect(within(screen.getByRole("list", { name: "What would be lost" })).getByText(line)).toBeTruthy();
    fireEvent.click(removeButton());
    // One confirmation is enough: the work itself is safe.
    await waitFor(() =>
      expect(mocks.removeWorkspace).toHaveBeenCalledWith("/p", path, { keepSessions: true, deleteBranch: true, confirmedDigest: "ignored-digest", expectedSessions: ["s1", "s9"] }),
    );
    expect(mocks.ask).not.toHaveBeenCalled();
  });

  for (const [name, landed, line] of [
    ["uncommitted changes", dirty, "2 uncommitted files would be lost."],
    ["unmerged commits", unmerged, "3 commits are not in origin/main. The branch is pushed, but not merged."],
    ["a check that could not be verified", unverified, "Not verified: origin/main could not be fetched (timed out)."],
    ["a folder that cannot be checked", unchecked, "This folder is not a working git checkout of this project, so it cannot be checked for uncommitted or unmerged work."],
  ] as const) {
    it(`shows what would be lost and asks a second time for ${name}`, async () => {
      mocks.workspaceDisposition.mockResolvedValue(workspace(landed));
      mocks.ask.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      render(<WorkspaceRemoveDialog />);
      openDelete();
      await screen.findByText("Removing it now needs a second confirmation.");
      expect(within(screen.getByRole("list", { name: "What would be lost" })).getByText(line)).toBeTruthy();
      expect(removeButton().textContent).toContain("Remove anyway…");

      // Declining the second confirmation removes nothing.
      fireEvent.click(removeButton());
      await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
      expect(mocks.ask.mock.calls[0][0].body).toContain(path);
      expect(mocks.ask.mock.calls[0][0].body).toContain(line);
      expect(mocks.removeWorkspace).not.toHaveBeenCalled();

      // The branch is not deleted by default with a workspace that is not
      // safe, and the confirmation says what really happens to it.
      expect(mocks.ask.mock.calls[0][0].body).toContain("Its branch is kept if it holds commits that no other branch, remote or tag has");
      expect((screen.getByRole("switch") as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");

      fireEvent.click(removeButton());
      // The second confirmation is sent as the digest of what was shown.
      await waitFor(() =>
        expect(mocks.removeWorkspace).toHaveBeenCalledWith("/p", path, { keepSessions: true, deleteBranch: false, confirmedDigest: landed.digest, expectedSessions: ["s1", "s9"] }),
      );
    });
  }

  it("deletes conversations only after the separate destructive choice, and resets it on reopening", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");
    fireEvent.click(screen.getByLabelText("Permanently delete conversations too"));
    expect(screen.getByText(/copies Claude Code and Codex keep of it go too/)).toBeTruthy();
    expect(screen.getByText(/cannot be undone: there is no Trash and no copy is saved/)).toBeTruthy();
    expect(screen.getByText(/usage already spent on your plan does not come back/)).toBeTruthy();
    fireEvent.click(removeButton());
    await waitFor(() => expect(mocks.removeWorkspace).toHaveBeenCalledWith("/p", path, {
      keepSessions: false, deleteBranch: true, confirmedDigest: null, expectedSessions: ["s1", "s9"],
    }));
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");
    expect((screen.getByRole("radio", { name: "Remove workspace, keep conversations" }) as HTMLInputElement).checked).toBe(true);
  });

  it("never enables removal of the main directory for either conversation choice", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe, { isMain: true }));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");
    expect(removeButton().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Permanently delete conversations too"));
    expect(removeButton().disabled).toBe(true);
    expect(mocks.removeWorkspace).not.toHaveBeenCalled();
  });

  it("removes nothing when the check fails outright: there is nothing to confirm against", async () => {
    mocks.workspaceDisposition.mockRejectedValue(new Error("git exploded"));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText(/could not be checked, so it cannot be removed from here/);
    expect(removeButton().disabled).toBe(true);
    expect(mocks.removeWorkspace).not.toHaveBeenCalled();
  });

  it("names the sessions of a folder that is not on disk and asks the second time", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(unchecked, { exists: false, branch: null }));
    mocks.ask.mockResolvedValue(false);
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText(/The workspace folder is not on disk/);
    expect(within(screen.getByRole("list", { name: "Sessions in this workspace" })).getByText("Review the fix")).toBeTruthy();
    expect(removeButton().textContent).toContain("Remove anyway…");
    fireEvent.click(removeButton());
    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    expect(mocks.removeWorkspace).not.toHaveBeenCalled();
  });

  it("settles through the same check, keeping the sessions and saying how that differs from deleting", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
    mocks.removeWorkspace.mockResolvedValue({ sessions: [session], keptBranch: "raccoon/quiet-amber-fox", rescuedBranch: null });
    render(<WorkspaceRemoveDialog />);
    act(() => openSettle(session));
    await screen.findByText("Clean and merged: safe to remove.");
    expect(screen.getByText(/Conversations and their original workspace context stay readable/)).toBeTruthy();
    expect(screen.getByText(/resume in the project folder/)).toBeTruthy();
    expect(screen.getByText("2 sessions are kept and move to the project:")).toBeTruthy();
    expect(removeButton().textContent).toContain("Remove workspace");

    fireEvent.click(removeButton());
    await waitFor(() =>
      expect(mocks.removeWorkspace).toHaveBeenCalledWith("/p", path, { keepSessions: true, deleteBranch: true, confirmedDigest: null, expectedSessions: ["s1", "s9"] }),
    );
    // A kept branch is said, not just logged.
    await waitFor(() => expect(mocks.message).toHaveBeenCalled());
    expect(mocks.message.mock.calls[0][0]).toContain("raccoon/quiet-amber-fox was kept");
  });

  it("settling an unmerged workspace asks the same second confirmation", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(unmerged));
    mocks.ask.mockResolvedValue(false);
    render(<WorkspaceRemoveDialog />);
    act(() => openSettle(session));
    await screen.findByText("Removing it now needs a second confirmation.");
    expect(removeButton().textContent).toContain("Remove anyway…");
    fireEvent.click(removeButton());
    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    expect(mocks.removeWorkspace).not.toHaveBeenCalled();
  });

  it("can move the session to the project and leave the workspace on disk", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(unmerged));
    mocks.relocateSession.mockResolvedValue(session);
    render(<WorkspaceRemoveDialog />);
    act(() => openSettle(session));
    await screen.findByText("Removing it now needs a second confirmation.");
    fireEvent.click(screen.getByRole("button", { name: /Move session to project/ }));
    await waitFor(() => expect(mocks.relocateSession).toHaveBeenCalledWith("s1"));
    expect(mocks.removeWorkspace).not.toHaveBeenCalled();
  });

  it("offers no move for a plain workspace delete", async () => {
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe, { sessions: 0, sessionTitles: [] }));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("No sessions run here.");
    expect(screen.queryByRole("button", { name: /Move session to project/ })).toBeNull();
  });

  it("shows the reason and reads the state again when the removal is refused", async () => {
    mocks.workspaceDisposition.mockResolvedValueOnce(workspace(safe)).mockResolvedValueOnce(workspace(dirty));
    mocks.removeWorkspace.mockRejectedValue(new Error("This workspace needs a second confirmation before it is removed:\n• 2 uncommitted files would be lost."));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");
    fireEvent.click(removeButton());
    await screen.findByText(/needs a second confirmation before it is removed/);
    expect(mocks.workspaceDisposition).toHaveBeenCalledTimes(2);
    expect(removeButton().textContent).toContain("Remove anyway…");
  });

  it("closes the dialog immediately on delete and lets the close button dismiss a running removal", async () => {
    let finishRemoval!: (value: { sessions: SessionEntry[]; keptBranch: string | null; rescuedBranch: string | null }) => void;
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
    mocks.removeWorkspace.mockReturnValue(new Promise((resolve) => (finishRemoval = resolve)));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");

    // Clicking Remove starts the deletion in the background and closes the modal immediately so the app stays clickable.
    fireEvent.click(removeButton());
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(mocks.removeWorkspace).toHaveBeenCalledTimes(1));

    // Reopening the dialog for the same worktree while it is still removing shows progress with working close controls.
    openDelete();
    await screen.findByText(/is being removed in the background/);
    const closeBtn = screen.getByRole("button", { name: "Close" }) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(false);
    fireEvent.click(closeBtn);
    expect(screen.queryByRole("dialog")).toBeNull();

    // Opening again and using Hide also dismisses cleanly while removal continues.
    openDelete();
    await screen.findByText(/is being removed in the background/);
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      finishRemoval({ sessions: [], keptBranch: null, rescuedBranch: null });
      await Promise.resolve();
    });
  });

  it("keeps the close button usable while moving a session to the project", async () => {
    let finishRelocate!: (value: SessionEntry) => void;
    mocks.workspaceDisposition.mockResolvedValue(workspace(unmerged));
    mocks.relocateSession.mockReturnValue(new Promise((resolve) => (finishRelocate = resolve)));
    render(<WorkspaceRemoveDialog />);
    act(() => openSettle(session));
    await screen.findByText("Removing it now needs a second confirmation.");
    fireEvent.click(screen.getByRole("button", { name: /Move session to project/ }));
    const closeBtn = screen.getByRole("button", { name: "Close" }) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(false);
    fireEvent.click(closeBtn);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      finishRelocate(session);
      await Promise.resolve();
    });
  });

  it("closes on completion and surfaces failures when reopened from the workspace menu while running", async () => {
    let finishRemoval!: (value: { sessions: SessionEntry[]; keptBranch: string | null; rescuedBranch: string | null }) => void;
    mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
    mocks.removeWorkspace.mockReturnValueOnce(new Promise((resolve) => (finishRemoval = resolve)));
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");

    fireEvent.click(removeButton());
    expect(screen.queryByRole("dialog")).toBeNull();
    // Reopening from the workspace menu (without removalJobId) attaches to the running job.
    openDelete();
    await screen.findByText(/is being removed in the background/);

    // When it succeeds, the reopened dialog closes instead of re-checking the deleted path.
    await act(async () => {
      finishRemoval({ sessions: [], keptBranch: null, rescuedBranch: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.workspaceDisposition).toHaveBeenCalledTimes(1);

    // Same reopening path when the running removal fails with an archive-script failure:
    // the dialog transitions directly to the archive-failure prompt instead of swallowing it.
    let rejectRemoval!: (reason: unknown) => void;
    mocks.removeWorkspace.mockReturnValueOnce(new Promise((_, reject) => (rejectRemoval = reject)));
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");
    fireEvent.click(removeButton());
    openDelete();
    await screen.findByText(/is being removed in the background/);
    await act(async () => {
      rejectRemoval(`ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "menu-receipt", pane: "archive:menu", code: 9, timedOut: false })}`);
      await Promise.resolve();
      await Promise.resolve();
    });
    await screen.findByRole("heading", { name: "Archive script failed (exit 9). Remove anyway?" });
  });

  it("rechecks the workspace after an archive script fails so Remove anyway uses the updated disposition", async () => {
    const postScriptDirty = workspace(dirty, { sessionIds: ["s1", "s9", "s10"], sessions: 3, sessionTitles: ["Fix login", "Review the fix", "New tab"] });
    mocks.workspaceDisposition.mockResolvedValueOnce(workspace(safe)).mockResolvedValueOnce(postScriptDirty);
    mocks.removeWorkspace
      .mockRejectedValueOnce(`ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "dirty-receipt", pane: "archive:dirty", code: 2, timedOut: false })}`)
      .mockResolvedValueOnce({ sessions: [], keptBranch: null, rescuedBranch: null });
    mocks.ask.mockResolvedValue(true);
    render(<WorkspaceRemoveDialog />);
    openDelete();
    await screen.findByText("Clean and merged: safe to remove.");

    fireEvent.click(removeButton());
    await screen.findByRole("heading", { name: "Archive script failed (exit 2). Remove anyway?" });
    // Disposition was re-read after the archive script failed so Remove anyway sees the newly dirtied files.
    expect(mocks.workspaceDisposition).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "Remove anyway" }));
    await waitFor(() => expect(mocks.ask).toHaveBeenCalledTimes(1));
    expect(mocks.ask.mock.calls[0][0].body).toContain("2 uncommitted files would be lost.");
    await waitFor(() => expect(mocks.removeWorkspace).toHaveBeenCalledTimes(2));
    expect(mocks.removeWorkspace.mock.calls[1][2]).toMatchObject({
      archiveFailure: "dirty-receipt",
      confirmedDigest: "dirty-digest",
      expectedSessions: ["s1", "s9", "s10"],
    });
  });
});

it.each(["", "internal: "])("holds removal after an archive timeout (%s), opens its terminal and requires separate consent", async (prefix) => {
  mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
  mocks.removeWorkspace.mockRejectedValueOnce(`${prefix}ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "receipt", pane: "archive:run", code: 124, timedOut: true })}`);
  render(<WorkspaceRemoveDialog />);
  openDelete();
  await screen.findByText("Clean and merged: safe to remove.");
  fireEvent.click(removeButton());
  await screen.findByText(/Archive script failed \(exit 124\). Remove anyway/);
  expect(mocks.removeWorkspace).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Open log" }));
  expect(screen.getByTestId("archive-log").textContent).toBe("archive:run");
  fireEvent.click(screen.getByRole("button", { name: "Remove anyway" }));
  await waitFor(() => expect(mocks.removeWorkspace).toHaveBeenCalledTimes(2));
  expect(mocks.removeWorkspace.mock.calls[1][2]).toMatchObject({ archiveFailure: "receipt", keepSessions: true, expectedSessions: ["s1", "s9"] });
});

it("keeps the workspace when archive-failure consent is declined", async () => {
  mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
  mocks.removeWorkspace.mockRejectedValueOnce(`ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "receipt", pane: "archive:run", code: 7, timedOut: false })}`);
  render(<WorkspaceRemoveDialog />);
  openDelete();
  await screen.findByText("Clean and merged: safe to remove.");
  fireEvent.click(removeButton());
  expect((await screen.findByRole("heading", { name: "Archive script failed (exit 7). Remove anyway?" }))).toBeTruthy();
  expect(screen.getByText("The workspace is still there.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open log" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove anyway" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep workspace" }));
  expect(mocks.removeWorkspace).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each([
  [{ code: 1, timedOut: false, detail: "no such project" }, "Archive script failed (exit 1). Remove anyway?", "It printed “no such project”. The workspace is still there."],
  [{ code: 124, timedOut: true, detail: "waiting…", timeoutMinutes: 2 }, "Archive script failed (exit 124). Remove anyway?", "The script timed out after 2 minutes. The workspace is still there."],
  [{ code: null, timedOut: true }, "Archive script failed (exit unknown). Remove anyway?", "The script timed out after 5 minutes. The workspace is still there."],
])("asks about a failed archive script with what it printed or how long it ran: %j", async (fields, title, detail) => {
  mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
  mocks.removeWorkspace.mockRejectedValueOnce(`ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "receipt", pane: "archive:run", ...fields })}`);
  render(<WorkspaceRemoveDialog />);
  openDelete();
  await screen.findByText("Clean and merged: safe to remove.");
  fireEvent.click(removeButton());
  expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
  expect(screen.getByText(detail)).toBeTruthy();
  // The question replaces the removal form: nothing else to choose there.
  expect(screen.queryByText("Clean and merged: safe to remove.")).toBeNull();
});

it("offers consent for a recorded unattended failure and shows its saved log", async () => {
  mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
  mocks.removeWorkspace.mockRejectedValueOnce(`internal: ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "saved-receipt", pane: "archive:closed", code: 17, timedOut: false, log: "saved output", sessionsStopped: true })}`);
  render(<WorkspaceRemoveDialog />);
  openDelete();
  await screen.findByText("Clean and merged: safe to remove.");
  fireEvent.click(removeButton());
  await screen.findByText(/Its sessions are stopped/);
  fireEvent.click(screen.getByRole("button", { name: "Open log" }));
  expect(screen.getByTestId("archive-log").textContent).toBe("log:archive:closed");
  fireEvent.click(screen.getByRole("button", { name: "Remove anyway" }));
  await waitFor(() => expect(mocks.removeWorkspace).toHaveBeenCalledTimes(2));
  expect(mocks.removeWorkspace.mock.calls[1][2].archiveFailure).toBe("saved-receipt");
});

it("explicitly retries a saved failure and requires new consent if the retry fails", async () => {
  mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
  mocks.removeWorkspace
    .mockRejectedValueOnce(`ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "saved", pane: "archive:old", code: 17, timedOut: false, log: "saved output" })}`)
    .mockRejectedValueOnce(`ARCHIVE_SCRIPT_FAILED:${JSON.stringify({ token: "new", pane: "archive:retry", code: 9, timedOut: false })}`);
  render(<WorkspaceRemoveDialog />);
  openDelete();
  await screen.findByText("Clean and merged: safe to remove.");
  fireEvent.click(removeButton());
  fireEvent.click(await screen.findByRole("button", { name: "Run archive script again" }));
  await screen.findByText(/Archive script failed \(exit 9\)/);
  expect(mocks.removeWorkspace.mock.calls[1][2]).toMatchObject({ archiveRetry: "saved" });
  expect(mocks.removeWorkspace.mock.calls[1][2]).not.toHaveProperty("archiveFailure");
  fireEvent.click(screen.getByRole("button", { name: "Open log" }));
  expect(screen.getByTestId("archive-log").textContent).toBe("archive:retry");
  fireEvent.click(screen.getByRole("button", { name: "Remove anyway" }));
  await waitFor(() => expect(mocks.removeWorkspace).toHaveBeenCalledTimes(3));
  expect(mocks.removeWorkspace.mock.calls[2][2].archiveFailure).toBe("new");
});

it("names the unsaved files of the sessions in the workspace before it is removed", async () => {
  mocks.workspaceDisposition.mockResolvedValue(workspace(safe));
  openFile("s9", path, "docs/notes.md");
  const file = getEditors().editors.find((entry) => entry.rel === "docs/notes.md")!;
  setEditorDirty(file.id, true);
  render(<WorkspaceRemoveDialog />);
  openDelete();
  expect(await screen.findByText("notes.md has unsaved changes. They are lost unless you save first.")).toBeTruthy();
  expect(screen.getByText("Clean and merged, but unsaved changes in open files would be lost.")).toBeTruthy();
  expect(screen.queryByText("Clean and merged: safe to remove.")).toBeNull();
  act(() => setEditorDirty(file.id, false));
});
