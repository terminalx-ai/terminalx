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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CleanupCandidate, CleanupProgress, CleanupProject, CleanupRemoveItem, CleanupResult } from "@terminalx/portable/workspace";

const local = { scan: vi.fn(), size: vi.fn(), cancel: vi.fn(), remove: vi.fn(), stop: vi.fn() };
const cloud = { scan: vi.fn(), size: vi.fn(), cancel: vi.fn(), remove: vi.fn() };
const forgetWorkspaceSize = vi.fn();
/** The backend's progress events, as the removal that is listening hears them. */
const events = { run: null as string | null, listener: null as ((progress: CleanupProgress) => void) | null };
const emit = (progress: CleanupProgress) => act(() => void events.listener?.(progress));

vi.mock("@/lib/api", () => ({
  api: {
    worktreeCleanupScan: () => local.scan(),
    worktreeCleanupSize: (job: string, projectPath: string, path: string) => local.size(job, projectPath, path),
    worktreeCleanupCancelSizes: (prefix: string) => local.cancel(prefix),
    worktreeCleanupRemove: (items: CleanupRemoveItem[], run: string) => {
      events.run = run;
      return local.remove(items);
    },
    onWorktreeCleanupProgress: async (run: string, onProgress: (progress: CleanupProgress) => void) => {
      events.listener = (progress) => events.run === run && onProgress(progress);
      return () => (events.listener = null);
    },
    worktreeCleanupStop: async (run: string) => local.stop(run),
    setQuitWarning: async () => undefined,
  },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock("@/lib/workspaceSizes", () => ({
  forgetWorkspaceSize: (path: string) => forgetWorkspaceSize(path),
  formatSize: (bytes: number) => `${bytes} B`,
}));
vi.mock("@/lib/cloudCatalog", () => {
  const workspace = (id: string, name: string) => ({ workspace: { id, orgId: "org", name, state: "ready" }, latestOperation: null });
  const catalog = { owner: "a", revision: null, loaded: true, orgs: { org: { orgId: "org", workspaces: [workspace("box", "Build box"), workspace("asleep", "Night box")], sessions: {} } }, createMemory: {}, notices: [] };
  return { useCloudCatalog: () => catalog };
});
vi.mock("@/lib/cloudConnections", () => ({
  useCloudConnectionsVersion: () => 0,
  connectedCloudClient: (key: string) =>
    key === "cloud:org:box"
      ? {
          hasCapability: () => true,
          scanCleanup: () => cloud.scan(),
          cleanupSize: (job: string, projectPath: string, path: string) => cloud.size(job, projectPath, path),
          cancelCleanupSizes: () => cloud.cancel(),
          removeCleanup: (items: CleanupRemoveItem[]) => cloud.remove(items),
        }
      : null,
}));
vi.mock("@/lib/cloudSessions", () => ({ managesOf: () => true }));

import { getCleanupRun, resetCleanupRun } from "@/lib/cleanupRun";
import { closeWorktreeCleanup, openWorktreeCleanup } from "@/lib/dialogs";
import { STOPPED } from "@/lib/worktreeCleanup";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog";

function candidate(projectPath: string, name: string, patch: Partial<CleanupCandidate> = {}): CleanupCandidate {
  return {
    projectPath,
    path: `${projectPath}/.raccoon/worktrees/${name}`,
    name,
    branch: `raccoon/${name}`,
    head: "abc",
    managed: true,
    verdict: "eligible",
    reason: null,
    lastActivity: null,
    sessions: [],
    disposable: [],
    ignoredData: [],
    token: `token-${name}`,
    ...patch,
  };
}

const main = (path: string): CleanupCandidate => candidate(path, "main", { path, branch: "main", verdict: "protected", reason: "This is the repository's main directory. It is never removed." });
const removed = (item: CleanupRemoveItem, patch: Partial<CleanupResult> = {}): CleanupResult => ({ projectPath: item.projectPath, path: item.path, outcome: "removed", reason: null, freedBytes: 5_000, keptBranch: "raccoon/x", sessionsKept: [], sessionsDeleted: [], ...patch });

const alpha: CleanupProject = {
  path: "/Users/me/alpha",
  name: "alpha",
  note: null,
  candidates: [
    main("/Users/me/alpha"),
    candidate("/Users/me/alpha", "quiet-fox", { sessions: [{ id: "s1", title: "Fix login", modified: "2026-10-01T00:00:00Z", live: null }] }),
    candidate("/Users/me/alpha", "busy-owl", { verdict: "active", reason: "The session \"Deploy\" is live: an agent is running. Nothing is stopped to clean up." }),
    candidate("/Users/me/alpha", "wip-bee", { verdict: "dirty", reason: "It has 2 modified files." }),
    candidate("/Users/me/alpha", "local-ant", { verdict: "unpushed", reason: "1 commit is only on this machine: not on any remote, and not merged into origin/main." }),
    candidate("/Users/me/alpha", "env-cat", { verdict: "ignoredData", reason: "1 ignored file or folder may be local data: .env.", ignoredData: [".env"] }),
  ],
};
const beta: CleanupProject = { path: "/Users/me/beta", name: "beta", note: null, candidates: [main("/Users/me/beta"), candidate("/Users/me/beta", "calm-elk")] };
const remote: CleanupProject = { path: "/home/dev/repo", name: "repo", note: null, candidates: [main("/home/dev/repo"), candidate("/home/dev/repo", "far-yak")] };

const box = (name: RegExp | string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const quiet = "/Users/me/alpha/.raccoon/worktrees/quiet-fox";
const calm = "/Users/me/beta/.raccoon/worktrees/calm-elk";

async function opened() {
  openWorktreeCleanup();
  render(<WorktreeCleanupDialog />);
  await screen.findByText("quiet-fox");
}

/** Confirm the removal of this computer's two safe worktrees; the backend answers when `answer` is called. */
async function removing() {
  let answer!: (results: CleanupResult[]) => Promise<void>;
  local.remove.mockImplementation(
    () =>
      new Promise<CleanupResult[]>((resolve) => {
        answer = (results) =>
          act(async () => {
            resolve(results);
            await new Promise((settled) => setTimeout(settled, 0));
          });
      }),
  );
  await opened();
  // Every size is in, so the review's figures go with the removal.
  await waitFor(() => expect(screen.queryByText("Estimating sizes…")).toBeNull());
  fireEvent.click(box("Select all safe worktrees on This computer"));
  fireEvent.click(screen.getByRole("button", { name: /Review 2 worktrees/ }));
  fireEvent.click(screen.getByRole("button", { name: /Remove 2 worktrees/ }));
  await waitFor(() => expect(local.remove).toHaveBeenCalledTimes(1));
  return (results: CleanupResult[]) => answer(results);
}

const bar = () => screen.getByRole("progressbar", { name: "Worktrees cleaned up" });

describe("WorktreeCleanupDialog", () => {
  afterEach(() => {
    cleanup();
    act(() => {
      resetCleanupRun();
      closeWorktreeCleanup();
    });
  });
  beforeEach(() => {
    for (const mock of [...Object.values(local), ...Object.values(cloud), forgetWorkspaceSize]) mock.mockReset();
    events.run = events.listener = null;
    local.scan.mockResolvedValue([alpha, beta]);
    cloud.scan.mockResolvedValue([remote]);
    local.size.mockResolvedValue(1_000);
    cloud.size.mockResolvedValue(7_000);
    local.cancel.mockResolvedValue(undefined);
    cloud.cancel.mockResolvedValue(undefined);
  });

  it("groups worktrees by host and project, says why each is kept, and selects and removes nothing by opening", async () => {
    await opened();
    const here = within(screen.getByRole("region", { name: "This computer" }));
    expect(here.getByRole("group", { name: "This computer: alpha" })).toBeTruthy();
    expect(here.getByRole("group", { name: "This computer: beta" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Build box" })).getByText("far-yak")).toBeTruthy();
    // A workspace that is not connected is unverifiable, and offers nothing.
    const asleep = within(screen.getByRole("region", { name: "Night box" }));
    expect(asleep.getByText(/Unverifiable: Not connected/)).toBeTruthy();
    expect(asleep.queryAllByRole("checkbox")).toHaveLength(0);

    for (const reason of [/an agent is running/, /2 modified files/, /only on this machine/, /may be local data: \.env/]) expect(screen.getByText(reason)).toBeTruthy();
    expect(box(/busy-owl/).disabled && box(/wip-bee/).disabled && box(/local-ant/).disabled && box(/env-cat/).disabled).toBe(true);
    // Main directories are shown as protected and have no checkbox at all.
    expect(screen.getAllByLabelText("Protected")).toHaveLength(3);
    expect(screen.queryByRole("checkbox", { name: /^main/ })).toBeNull();
    for (const checkbox of screen.getAllByRole("checkbox")) expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("button", { name: /Review 0 worktrees/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/1 conversation kept, filed under the project/)).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("1000 B").length).toBeGreaterThan(0));
    expect(local.size).not.toHaveBeenCalledWith(expect.anything(), "/Users/me/alpha", "/Users/me/alpha");
    expect(local.remove).not.toHaveBeenCalled();
    expect(cloud.remove).not.toHaveBeenCalled();
  });

  it("cancelling from the review removes nothing", async () => {
    await opened();
    fireEvent.click(box(/quiet-fox/));
    fireEvent.click(screen.getByRole("button", { name: /Review 1 worktree/ }));
    const list = within(screen.getByRole("list", { name: "Worktrees to remove" }));
    expect(list.getByText("quiet-fox")).toBeTruthy();
    expect(list.getByText(/Branch raccoon\/quiet-fox is kept · 1 conversation kept/)).toBeTruthy();
    expect(list.getByText("Fix login")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(local.remove).not.toHaveBeenCalled();
    expect(cloud.remove).not.toHaveBeenCalled();
  });

  it("removes exactly what was reviewed, each on its own host, and reports every outcome", async () => {
    local.remove.mockImplementation(async (items: CleanupRemoveItem[]) => [
      removed(items[0]!, { sessionsKept: ["s1"] }),
      removed(items[1]!, { outcome: "skipped", reason: "It changed since it was reviewed, so it was left alone.", freedBytes: 0, keptBranch: null }),
    ]);
    cloud.remove.mockImplementation(async (items: CleanupRemoveItem[]) => [removed(items[0]!, { outcome: "failed", reason: "Could not remove the worktree", freedBytes: 0, keptBranch: null })]);
    await opened();
    await waitFor(() => expect(screen.queryByText("Estimating sizes…")).toBeNull());
    // Scope: everything safe on this computer, plus one on the cloud workspace.
    fireEvent.click(box("Select all safe worktrees on This computer"));
    fireEvent.click(box(/far-yak/));
    expect(box(/quiet-fox/).checked && box(/calm-elk/).checked).toBe(true);
    expect(box(/env-cat/).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Review 3 worktrees/ }));
    expect(within(screen.getByRole("list", { name: "Worktrees to remove" })).getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: /Remove 3 worktrees/ }));

    await screen.findByText(/Removed 1 and freed 5000 B\. 1 skipped, 1 failed\./);
    // Each goes with the size the review measured, so its host does not walk it again.
    expect(local.remove).toHaveBeenCalledWith([
      { projectPath: "/Users/me/alpha", path: quiet, token: "token-quiet-fox", deleteSessions: false, acceptIgnored: false, estimatedBytes: 1_000 },
      { projectPath: "/Users/me/beta", path: calm, token: "token-calm-elk", deleteSessions: false, acceptIgnored: false, estimatedBytes: 1_000 },
    ]);
    expect(cloud.remove).toHaveBeenCalledWith([{ projectPath: "/home/dev/repo", path: "/home/dev/repo/.raccoon/worktrees/far-yak", token: "token-far-yak", deleteSessions: false, acceptIgnored: false, estimatedBytes: 7_000 }]);
    const results = within(screen.getByRole("list", { name: "Results" }));
    expect(results.getByText(/changed since it was reviewed/)).toBeTruthy();
    expect(results.getByText("Could not remove the worktree")).toBeTruthy();
    expect(results.getByText(/1 conversation kept/)).toBeTruthy();
    expect(forgetWorkspaceSize).toHaveBeenCalledWith("/Users/me/alpha/.raccoon/worktrees/quiet-fox");
    expect(forgetWorkspaceSize).toHaveBeenCalledTimes(1);
  });

  it("ignored local files and conversation history each need their own switch", async () => {
    local.remove.mockImplementation(async (items: CleanupRemoveItem[]) => items.map((item) => removed(item, { sessionsDeleted: ["s1"] })));
    await opened();
    fireEvent.click(screen.getByRole("switch", { name: "Allow worktrees with ignored local files" }));
    expect(box(/env-cat/).disabled).toBe(false);
    fireEvent.click(box(/env-cat/));
    fireEvent.click(screen.getByRole("switch", { name: "Also delete conversation history" }));
    fireEvent.click(screen.getByRole("button", { name: /Review 1 worktree/ }));
    expect(screen.getByText("Ignored local files that will be deleted: .env")).toBeTruthy();
    expect(screen.getByText(/This cannot be undone: there is no Trash/)).toBeTruthy();
    expect(screen.getByText(/copies Claude Code and Codex keep of it go too/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Remove 1 worktree/ }));
    await screen.findByText(/Removed 1/);
    expect(local.remove).toHaveBeenCalledWith([expect.objectContaining({ path: "/Users/me/alpha/.raccoon/worktrees/env-cat", deleteSessions: true, acceptIgnored: true })]);
  });

  it("neither switch is remembered the next time the view is opened", async () => {
    await opened();
    fireEvent.click(screen.getByRole("switch", { name: "Allow worktrees with ignored local files" }));
    fireEvent.click(screen.getByRole("switch", { name: "Also delete conversation history" }));
    act(() => closeWorktreeCleanup());
    act(() => openWorktreeCleanup());
    await screen.findByText("quiet-fox");
    expect(screen.getByRole("switch", { name: "Allow worktrees with ignored local files" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("switch", { name: "Also delete conversation history" }).getAttribute("aria-checked")).toBe("false");
    expect(box(/env-cat/).disabled).toBe(true);
  });

  it("shows how far the removal is while it runs: the worktree, its step, the space freed and each outcome", async () => {
    const answer = await removing();
    expect(bar().getAttribute("aria-valuenow")).toBe("0");
    expect(bar().getAttribute("aria-valuemax")).toBe("2");
    expect(bar().getAttribute("aria-valuetext")).toBe("0 of 2 worktrees done");
    const now = within(screen.getByLabelText("Being cleaned up now"));
    expect(now.getByText("quiet-fox")).toBeTruthy();
    expect(now.getByText(/on This computer/)).toBeTruthy();
    // Nothing invites a new scan while worktrees are being removed, and the keyboard lands on Hide.
    expect(screen.queryByRole("button", { name: /Scan again/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Hide" }));

    emit({ kind: "step", index: 0, total: 2, path: quiet, step: "checking" });
    expect(now.getByText("Checking it again…")).toBeTruthy();
    emit({ kind: "step", index: 0, total: 2, path: quiet, step: "removing" });
    expect(now.getByText("Removing…")).toBeTruthy();
    emit({ kind: "finished", index: 0, total: 2, result: removed({ projectPath: "/Users/me/alpha", path: quiet, token: "" }, { freedBytes: 1_000, freedEstimated: true }) });
    emit({ kind: "started", index: 1, total: 2, projectPath: "/Users/me/beta", path: calm });

    // The counter and the space freed move after each worktree, not only at the end.
    expect(bar().getAttribute("aria-valuenow")).toBe("1");
    expect(screen.getByText("1 of 2 worktrees done")).toBeTruthy();
    expect(screen.getByText("1000 B of about 2000 B freed")).toBeTruthy();
    expect(screen.getByText("1 removed · 0 skipped · 0 failed")).toBeTruthy();
    expect(now.getByText("calm-elk")).toBeTruthy();
    const results = within(screen.getByRole("list", { name: "Results" }));
    expect(results.getAllByRole("listitem")).toHaveLength(1);
    expect(results.getByText("quiet-fox")).toBeTruthy();
    expect(results.getByText("about 1000 B")).toBeTruthy();

    await answer([
      removed({ projectPath: "/Users/me/alpha", path: quiet, token: "" }, { freedBytes: 1_000, freedEstimated: true }),
      removed({ projectPath: "/Users/me/beta", path: calm, token: "" }, { outcome: "skipped", reason: "It changed since it was reviewed, so it was left alone.", freedBytes: 0, keptBranch: null }),
    ]);
    // The same view is now the result, and says the figure is the review's.
    expect(screen.getByText("Removed 1 and freed about 1000 B. 1 skipped, 0 failed.")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(within(screen.getByRole("list", { name: "Results" })).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Scan again/ })).toBeTruthy();
  });

  it("can be hidden while it runs: the run carries on, and opening the clean-up again comes back to it", async () => {
    const answer = await removing();
    const scans = local.scan.mock.calls.length;
    emit({ kind: "finished", index: 0, total: 2, result: removed({ projectPath: "/Users/me/alpha", path: quiet, token: "" }, { freedBytes: 1_000 }) });

    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getCleanupRun()?.status).toBe("running");
    // It is still heard from while nothing shows it.
    emit({ kind: "step", index: 1, total: 2, path: calm, step: "removing" });

    act(() => openWorktreeCleanup());
    expect(bar().getAttribute("aria-valuenow")).toBe("1");
    expect(within(screen.getByLabelText("Being cleaned up now")).getByText("Removing…")).toBeTruthy();
    // The same run: nothing was scanned again and nothing was sent twice.
    expect(local.scan).toHaveBeenCalledTimes(scans);
    expect(local.remove).toHaveBeenCalledTimes(1);

    // Escape and the close button hide it the same way; neither stops anything.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => openWorktreeCleanup());
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(local.stop).not.toHaveBeenCalled();
    expect(getCleanupRun()?.status).toBe("running");

    // It finishes while hidden. Its result is kept until it is read.
    await answer([removed({ projectPath: "/Users/me/alpha", path: quiet, token: "" }, { freedBytes: 1_000 }), removed({ projectPath: "/Users/me/beta", path: calm, token: "" }, { outcome: "failed", reason: "Could not remove the worktree", freedBytes: 0, keptBranch: null })]);
    expect(getCleanupRun()?.status).toBe("done");
    act(() => openWorktreeCleanup());
    expect(screen.getByText("Removed 1 and freed 1000 B. 0 skipped, 1 failed.")).toBeTruthy();
    expect(screen.getByText("Could not remove the worktree")).toBeTruthy();
    expect(local.scan).toHaveBeenCalledTimes(scans);
    expect(forgetWorkspaceSize.mock.calls).toEqual([[quiet]]);

    // Read: the next opening is a new clean-up, and scans.
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(getCleanupRun()).toBeNull();
    act(() => openWorktreeCleanup());
    await waitFor(() => expect(local.scan).toHaveBeenCalledTimes(scans + 1));
    await screen.findByText("quiet-fox");
  });

  it("stop lets the worktree being removed finish and leaves the rest, reported as not attempted", async () => {
    const answer = await removing();
    emit({ kind: "step", index: 0, total: 2, path: quiet, step: "removing" });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(local.stop).toHaveBeenCalledWith(events.run);
    expect((screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/The worktree being removed is finished first/)).toBeTruthy();
    // Still running until the backend has finished the one it was on.
    expect(bar()).toBeTruthy();

    await answer([removed({ projectPath: "/Users/me/alpha", path: quiet, token: "" }), removed({ projectPath: "/Users/me/beta", path: calm, token: "" }, { outcome: "skipped", reason: STOPPED, freedBytes: 0, keptBranch: null })]);
    expect(screen.getByText("Removed 1 and freed 5000 B. 1 skipped, 0 failed.")).toBeTruthy();
    expect(screen.getByText("Not attempted: the clean-up was stopped.")).toBeTruthy();

    // From the result, "Scan again" starts a new clean-up.
    const scans = local.scan.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /Scan again/ }));
    expect(getCleanupRun()).toBeNull();
    await waitFor(() => expect(local.scan).toHaveBeenCalledTimes(scans + 1));
    await screen.findByText("quiet-fox");
  });

  it("size estimation can be stopped without closing the view", async () => {
    local.size.mockImplementation(() => new Promise(() => undefined));
    await opened();
    fireEvent.click(await screen.findByRole("button", { name: "Stop estimating" }));
    expect(local.cancel).toHaveBeenCalled();
    expect(screen.queryByText("Estimating sizes…")).toBeNull();
    // Still usable: a worktree with no known size can be reviewed.
    fireEvent.click(box(/quiet-fox/));
    fireEvent.click(screen.getByRole("button", { name: /Review 1 worktree \(at least 0 B\)/ }));
    expect(screen.getByText("size not known")).toBeTruthy();
    expect(local.remove).not.toHaveBeenCalled();
  });

  it("shows reclaimable and blocked disk totals, agent team labels, and one-click select all safe", async () => {
    local.scan.mockResolvedValue([
      {
        ...alpha,
        candidates: [
          ...alpha.candidates,
          candidate("/Users/me/alpha", "worker-1", {
            path: "/Users/me/.raccoon/swarms/swarm-12345678/worktrees/worker-1",
            branch: "swarm/12345678/worker-1",
            managed: false,
            swarmId: "swarm-12345678",
            swarmTitle: "Auth refactor",
          }),
        ],
      },
      beta,
    ]);
    await opened();
    await waitFor(() => expect(screen.queryByText("Estimating sizes…")).toBeNull());

    const summary = screen.getByTestId("cleanup-summary");
    expect(summary.textContent).toContain("10000 B reclaimable across 4 safe worktrees");
    expect(summary.textContent).toContain("4000 B held by 4 worktrees that cannot be removed automatically");
    expect(screen.getByText("Agent team · Auth refactor")).toBeTruthy();

    fireEvent.click(within(summary).getByRole("button", { name: "Select all safe (4)" }));
    expect(screen.getByRole("button", { name: /Review 4 worktrees/ })).toBeTruthy();

    // Confirmation screen accurately distinguishes deleted swarm branches from kept regular branches.
    fireEvent.click(screen.getByRole("button", { name: /Review 4 worktrees/ }));
    expect(screen.getByText(/Agent team branch swarm\/12345678\/worker-1 is also deleted/)).toBeTruthy();
    expect(screen.getByText(/Branch raccoon\/quiet-fox is kept/)).toBeTruthy();
    expect(screen.getByText(/Regular branches are kept; agent team branches are deleted with their worktrees\./)).toBeTruthy();
  });
});
