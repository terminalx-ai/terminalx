import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ProjectOverview as Overview } from "@/lib/api";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));

const { ProjectOverview } = await import("./ProjectOverview");
const store = await import("@/lib/sessions");
const { onProjectSettingsRequest } = await import("@/lib/projectAdded");

const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const overview: Overview = {
  defaultBranch: "main",
  recentCommits: 91,
  branches: [
    { name: "feat/login", committedAt: at(1), author: "Ada", subject: "Add login", ahead: 3, behind: 2 },
    { name: "main", committedAt: at(2), author: "Bo", subject: "Release", ahead: 0, behind: 0 },
  ],
  contributors: [{ name: "Ada Lovelace", email: "ada@x.dev", login: null, commits: 59, days: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 3] }],
  latest: [{ sha: "abc1234", author: "Bo", email: "bo@x.dev", at: at(2), subject: "Release" }],
  pullRequests: { open: 4, merged: 12, recent: [{ number: 102, title: "Privacy options", url: "https://github.com/a/b/pull/102", state: "OPEN", isDraft: false, author: "janedoe", at: at(0) }] },
  pullRequestNote: null,
};

beforeEach(async () => {
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: "/repos/web", name: "web", kind: "git" }], lastSelected: null };
    if (command === "list_sessions") return [];
    if (command === "project_overview") return overview;
    if (command === "github_identity") return { login: null, source: null, email: null, repo: "acme/web" };
    return undefined;
  });
  await act(async () => { await store.bootSessions(); });
});
afterEach(cleanup);

const show = () => render(<TooltipProvider><ProjectOverview path="/repos/web" /></TooltipProvider>);
const unfold = async (name: RegExp) => fireEvent.click(await screen.findByRole("button", { name }));

describe("a project's page", () => {
  it("shows its open pull requests, and folds its branches and the last 30 days, saying what they came to", async () => {
    show();
    expect(await screen.findByRole("button", { name: "Privacy options" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "web" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New session on feat/login" })).toBeNull();
    await unfold(/^Branches/);
    const branches = within(screen.getByRole("list", { name: "Branches" }));
    expect(branches.getByText("↑3 ↓2")).toBeTruthy();
    expect(branches.getByRole("button", { name: "New session on feat/login" })).toBeTruthy();
    await unfold(/^Last 30 days/);
    expect(screen.getByRole("button", { name: /^Last 30 days/ }).textContent).toContain("91 commits on all branches, 12 pull requests merged");
    expect(screen.getByText("59 commits")).toBeTruthy();
    expect(screen.getByLabelText("4 commits in the last two weeks")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Latest commits" })).getByText("abc1234")).toBeTruthy();
  });

  it("says that a session did not start, not that the project could not be read", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "add_project") throw new Error("The folder is not there any more.");
      return base(command, args);
    });
    // Its page can outlive its place in the sidebar; a session there adds it again first.
    render(<TooltipProvider><ProjectOverview path="/repos/gone" /></TooltipProvider>);
    await unfold(/^Branches/);
    fireEvent.click(await screen.findByRole("button", { name: "New session on feat/login" }));
    expect(await screen.findByText("The session could not be started")).toBeTruthy();
    expect(screen.getByText(/not there any more/)).toBeTruthy();
    expect(screen.queryByText("This project could not be read")).toBeNull();
  });

  it("has one main action, its settings one press away, and the other ways in its menu", async () => {
    show();
    const asked = vi.fn();
    const stop = onProjectSettingsRequest(asked);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(asked).toHaveBeenCalledWith("/repos/web", "general");
    stop();
    expect(screen.getByRole("button", { name: "New session" })).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button", { name: "More for web" }), { button: 0, ctrlKey: false });
    expect(await screen.findByRole("menuitem", { name: "New session on a new branch" })).toBeTruthy();
  });

  it("puts what waits for the reader first, without naming the project on every row", async () => {
    const session = (id: string, status: string) => ({ id, title: id, projectPath: "/repos/web", cwd: "/repos/web", worktreeRemoved: false, created: at(0), modified: at(0), lastMessageAt: at(0), hasMessages: true, archived: false, pinned: false,
      tabs: [{ id: `${id}-t`, harness: "claude", status, created: at(0), modified: at(0), model: "", permissionMode: "default" }] });
    const before = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) => (command === "list_sessions" ? [session("Working one", "in_progress"), session("Asks", "waiting"), { ...session("Elsewhere", "waiting"), projectPath: "/other" }] : command === "session_summaries" ? [] : before(command, ...rest)));
    await act(async () => { await store.refreshSessions(); });
    show();
    const needs = within(screen.getByRole("region", { name: "Needs you" }));
    expect(needs.getAllByRole("listitem")).toHaveLength(1);
    expect(needs.getByRole("listitem").textContent).toContain("Asks");
    expect(needs.getByRole("listitem").textContent).not.toContain("web");
    expect(screen.getByRole("list", { name: "Working" }).textContent).toContain("Working one");
  });

  it("says why there are no pull requests", async () => {
    mocks.invoke.mockImplementation(async (command: string) => (command === "project_overview" ? { ...overview, pullRequests: null, pullRequestNote: "Install the GitHub CLI (gh) to see pull requests." } : undefined));
    show();
    expect(await screen.findByText("Install the GitHub CLI (gh) to see pull requests.")).toBeTruthy();
  });
});
