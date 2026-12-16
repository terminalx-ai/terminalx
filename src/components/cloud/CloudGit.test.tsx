// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcWireRequest } from "@terminalx/portable/rpc";
import { WorkspaceRpcClient, type WorkspaceConnectionState, type WorkspaceTransport } from "@terminalx/portable/workspace";
import { WorkspaceRpcClient as UnifiedWorkspaceRpcClient } from "@/lib/unifiedWorkspace";
import { TooltipProvider } from "@/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const { CloudGitView } = await import("./CloudGit");

type Handler = (params: Record<string, unknown>) => unknown;

const manage: WorkspaceConnectionState = {
  state: "connected",
  runtimeGeneration: 1,
  runtimeEpoch: "e1",
  runtimeVersion: "0.3.0",
  capabilities: ["git/1", "lifecycle/1"],
  authority: "manage",
};

class FakeRuntime implements WorkspaceTransport {
  sent: RpcWireRequest[] = [];
  private messages = new Set<(message: unknown) => void>();
  private states = new Set<(state: WorkspaceConnectionState) => void>();
  constructor(public handlers: Record<string, Handler>) {}
  send(frame: RpcWireRequest): boolean {
    this.sent.push(frame);
    queueMicrotask(() => {
      try {
        const handler = this.handlers[frame.method];
        if (!handler) throw Object.assign(new Error(`no ${frame.method}`), { code: "method_not_found" });
        this.deliver({ id: frame.id, ok: true, result: handler((frame.params ?? {}) as Record<string, unknown>) ?? {} });
      } catch (error) {
        this.deliver({ id: frame.id, ok: false, error: { code: (error as { code?: string }).code ?? "internal", message: (error as Error).message } });
      }
    });
    return true;
  }
  onMessage(listener: (message: unknown) => void) {
    this.messages.add(listener);
    return () => this.messages.delete(listener);
  }
  onState(listener: (state: WorkspaceConnectionState) => void) {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }
  close() {}
  setState(state: WorkspaceConnectionState) {
    for (const listener of this.states) listener(state);
  }
  deliver(message: unknown) {
    for (const listener of this.messages) listener(message);
  }
  calls(method: string) {
    return this.sent.filter((frame) => frame.method === method).map((frame) => frame.params as Record<string, unknown>);
  }
}

const refusal = (code: string, message = code) => Object.assign(new Error(message), { code });

const status = (repo: string, branch = "feature/x") => ({
  repository: true,
  repo,
  branch,
  head: "abc1234def",
  upstream: null,
  ahead: 0,
  behind: 0,
  defaultBranch: "main",
  aheadOfBase: 1,
  dirty: true,
  operation: null,
  conflicted: [],
  files: [],
});

function runtime(overrides: Record<string, Handler> = {}) {
  return new FakeRuntime({
    "git.repositories": () => ({
      repositories: [
        { repo: "app", branch: "feature/x", head: "abc", remote: "https://github.com/o/app.git", defaultBranch: "main" },
        { repo: "libs/core", branch: "main", head: "def", remote: "https://github.com/o/core.git", defaultBranch: "main" },
      ],
    }),
    "git.status": (params) => status(String(params.repo)),
    "git.workingChanges": (params) => ({ repo: params.repo, head: "tree1234", files: [{ path: `${String(params.repo).split("/").pop()}.txt`, status: "modified", additions: 1, deletions: 0 }] }),
    "git.fileContents": () => ({ before: "a\n", after: "b\n" }),
    "git.commit": () => ({ commit: "new", branch: "feature/x" }),
    "git.push": () => ({ repo: "app", branch: "feature/x", head: "abc1234def", pushed: false, reconciled: true }),
    "git.prs": () => ({ branch: "feature/x", prs: [] }),
    "git.branches": () => ({
      branches: [
        { name: "feature/x", current: true, remote: false },
        { name: "origin/main", current: false, remote: true },
        { name: "origin/develop", current: false, remote: true },
      ],
    }),
    "lifecycle.dispositionFacts": () => ({
      v: 1,
      repositories: [
        { path: "app", branch: "feature/x", dirtyFiles: 2, untrackedFiles: 1, unpushedCommits: 1, hasUpstream: true, localOnlyCommits: 1, openPullRequests: [{ number: 4, url: "u", state: "open" }] },
        { path: "libs/core", branch: "main", dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 0, hasUpstream: true, localOnlyCommits: 0, openPullRequests: [] },
      ],
      activeTasks: [{ sessionId: "s", kind: "agent-turn", startedAt: "t" }],
      runningProcesses: 1,
      observedAt: 1,
    }),
    ...overrides,
  });
}

function mount(fake: FakeRuntime, state: WorkspaceConnectionState = manage) {
  const client = new WorkspaceRpcClient(fake);
  fake.setState(state);
  render(
    <TooltipProvider>
      <CloudGitView workspaceKey="cloud:org-1:ws-1" client={client} state={state} active />
    </TooltipProvider>,
  );
  return client;
}

beforeEach(() => {
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "git_identity") return { name: "Ada Lovelace", email: "ada@example.com" };
    throw new Error(`unexpected ${command}`);
  });
});

afterEach(() => {
  cleanup();
  mocks.invoke.mockReset();
});

describe("Git in a cloud workspace", () => {
  it("never picks one of several repositories by itself, then commits as the person", async () => {
    const fake = runtime();
    mount(fake);
    await screen.findByTestId("cloud-git-choose");
    expect(fake.calls("git.status")).toEqual([]);
    expect(fake.calls("git.workingChanges")).toEqual([]);

    fireEvent.click(screen.getByRole("combobox", { name: "Repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "libs/core" }));
    await screen.findByText("core.txt");
    expect(fake.calls("git.workingChanges").every((params) => params.repo === "libs/core")).toBe(true);
    await screen.findByText("Committing as Ada Lovelace <ada@example.com>");

    fireEvent.change(screen.getByPlaceholderText("Commit message (Ctrl+⏎ to commit)"), { target: { value: "Fix core" } });
    fireEvent.click(screen.getByRole("button", { name: /Commit/ }));
    await waitFor(() => expect(fake.calls("git.commit")).toHaveLength(1));
    expect(fake.calls("git.commit")[0]).toMatchObject({ repo: "libs/core", message: "Fix core", author: { name: "Ada Lovelace", email: "ada@example.com" } });
  });

  it("says what a reconciled push found, and why a refused one failed", async () => {
    const fake = runtime({ "git.repositories": () => ({ repositories: [{ repo: "app", branch: "feature/x" }] }) });
    mount(fake);
    await screen.findByText("app.txt");
    fireEvent.click(screen.getByRole("button", { name: /Push/ }));
    await screen.findByText(/GitHub already has feature\/x at abc1234; nothing was pushed again/);

    fake.handlers["git.push"] = () => {
      throw refusal("auth_failed", "push feature/x: GitHub refused");
    };
    fireEvent.click(screen.getByRole("button", { name: /Push/ }));
    await screen.findByText(/GitHub refused this workspace's access/);

    fake.handlers["git.push"] = () => {
      throw refusal("conflict", "push feature/x: the remote branch has commits");
    };
    fireEvent.click(screen.getByRole("button", { name: /Push/ }));
    await screen.findByText(/Pull \(or fetch and merge\) first; nothing was forced/);
  });

  it("creates a pull request into the chosen base and links an existing one instead of duplicating it", async () => {
    const fake = runtime({
      "git.repositories": () => ({ repositories: [{ repo: "app", branch: "feature/x" }] }),
      "git.prCreate": () => ({
        repo: "app",
        created: false,
        existing: true,
        pr: { number: 4, title: "Existing", url: "https://github.test/pull/4", state: "OPEN", isDraft: true, base: "develop", head: "feature/x", additions: 1, deletions: 0, mergeable: "CONFLICTING", reviewDecision: null, checks: [], body: "", author: "ada" },
      }),
    });
    mount(fake);
    await screen.findByText("app.txt");
    fireEvent.click(screen.getByRole("radio", { name: "Pull request" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create pull request" }));
    const base = (await screen.findByLabelText("Base branch")) as HTMLSelectElement;
    await waitFor(() => expect([...base.options].map((option) => option.value)).toContain("develop"));
    fireEvent.change(base, { target: { value: "develop" } });
    fireEvent.change(screen.getByPlaceholderText("Title"), { target: { value: "Add x" } });
    fireEvent.click(screen.getByLabelText(/Draft/));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByText(/#4 for this branch already exists; it is linked below, not duplicated/);
    expect(fake.calls("git.prCreate")[0]).toMatchObject({ repo: "app", title: "Add x", base: "develop", draft: true });
  });

  it("shows unpublished work before archive or delete, and gives a participant no commit box", async () => {
    const fake = runtime({ "git.repositories": () => ({ repositories: [{ repo: "app", branch: "feature/x" }] }) });
    mount(fake, { ...manage, authority: "participate" });
    const repo = await screen.findByTestId("cloud-unpublished-repo");
    expect(repo.textContent).toContain("app · feature/x");
    expect(repo.textContent).toContain("2 uncommitted files (1 untracked)");
    expect(repo.textContent).toContain("1 unpushed commit");
    expect(repo.textContent).toContain("PR #4 open");
    expect(screen.getAllByTestId("cloud-unpublished-repo")).toHaveLength(1);
    expect(screen.getByText("1 agent turn is running.")).toBeTruthy();
    await screen.findByText("app.txt");
    expect(screen.queryByPlaceholderText("Commit message (Ctrl+⏎ to commit)")).toBeNull();
  });
});

describe("a repository list that fails to read (3.7)", () => {
  it("says so, and reads the repositories again on Retry", async () => {
    let fail = true;
    const fake = runtime({
      "git.repositories": () => {
        if (fail) throw refusal("internal", "git is busy");
        return { repositories: [{ repo: "app", branch: "feature/x", head: "abc", remote: "https://github.com/o/app.git", defaultBranch: "main" }] };
      },
    });
    mount(fake);
    const alert = (await screen.findByText(/git is busy/)).closest("[role=alert]") as HTMLElement;
    const before = fake.calls("git.repositories").length;
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fake.calls("git.repositories").length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText(/git is busy/)).toBeNull());
  });
});

describe("CloudGitView unified transport and ReplicaCache diff summaries (PRO-614)", () => {
  it("routes git RPCs through unifiedClient.request, renders cached diff summary while disconnected, and persists live diff summary", async () => {
    const fake = runtime();
    const legacyClient = new WorkspaceRpcClient(fake);
    const unifiedCalls: string[] = [];
    const unifiedClient = new UnifiedWorkspaceRpcClient({
      target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-git-unified" },
      async request<TResult = unknown, TParams = Record<string, unknown>>(method: string, params?: TParams) {
        unifiedCalls.push(method);
        if (method === "git.repositories") {
          return { repositories: [{ repo: "app", branch: "feature/x", head: "abc", remote: null, defaultBranch: "main" }] } as TResult;
        }
        if (method === "git.status") {
          return status(String((params as Record<string, unknown> | undefined)?.repo ?? "app"), "feature/x") as TResult;
        }
        if (method === "git.workingChanges") {
          return { repo: "app", head: "tree1", files: [{ path: "app.txt", status: "modified", additions: 5, deletions: 2 }] } as TResult;
        }
        if (method === "lifecycle.dispositionFacts") {
          return { v: 1, repositories: [], activeTasks: [], runningProcesses: 0, observedAt: 1 } as TResult;
        }
        return {} as TResult;
      },
      subscribe: () => () => {},
    });
    const onDiffSummaryHydrated = vi.fn();
    const onRepositoriesListed = vi.fn();

    const { rerender } = render(
      <TooltipProvider>
        <CloudGitView
          workspaceKey="cloud:org-1:ws-git-unified"
          client={legacyClient}
          unifiedClient={unifiedClient}
          cachedDiffSummaries={{
            app: { branch: "feature/cached", filesChanged: 3, additions: 12, deletions: 4 },
          }}
          onDiffSummaryHydrated={onDiffSummaryHydrated}
          state={{ state: "connecting", attempt: 0 }}
          active
        />
      </TooltipProvider>,
    );

    // Offline/connecting view hydrates cached diff summary from ReplicaCache immediately.
    const cachedBanner = screen.getByTestId("cloud-git-cached-diff");
    expect(cachedBanner.textContent).toContain("Cached");
    expect(cachedBanner.textContent).toContain("app · feature/cached");
    expect(cachedBanner.textContent).toContain("3 changed files");
    expect(cachedBanner.textContent).toContain("+12");
    expect(cachedBanner.textContent).toContain("-4");

    // Connecting routes git.repositories, git.status, git.workingChanges, and dispositionFacts via unifiedClient.
    fake.setState(manage);
    rerender(
      <TooltipProvider>
        <CloudGitView
          workspaceKey="cloud:org-1:ws-git-unified"
          client={legacyClient}
          unifiedClient={unifiedClient}
          cachedDiffSummaries={{
            app: { branch: "feature/cached", filesChanged: 3, additions: 12, deletions: 4 },
          }}
          onDiffSummaryHydrated={onDiffSummaryHydrated}
          onRepositoriesListed={onRepositoriesListed}
          state={manage}
          active
        />
      </TooltipProvider>,
    );

    await screen.findByText("app.txt");
    await waitFor(() => expect(onDiffSummaryHydrated).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({ branch: "feature/x", filesChanged: 1, additions: 5, deletions: 2 }),
    ));
    // What the workspace has now prunes the cache of repositories it no longer has.
    expect(onRepositoriesListed).toHaveBeenCalledWith(["app"]);
    expect(unifiedCalls).toContain("git.repositories");
    expect(unifiedCalls).toContain("git.status");
    expect(unifiedCalls).toContain("git.workingChanges");
    expect(unifiedCalls).toContain("lifecycle.dispositionFacts");
    expect(fake.sent).toHaveLength(0);
    await unifiedClient.close();
  });
  it("preserves draft commit message across refresh, switches branches, and stages/commits staged files", async () => {
    let staged = false;
    const fake = runtime({
      "git.repositories": () => ({ repositories: [{ repo: "app", branch: "feature/x" }] }),
      "git.status": (params) => ({
        ...status(String(params.repo)),
        files: [{ path: "app.txt", index: staged ? "M" : " ", worktree: staged ? " " : "M" }],
      }),
      "git.stage": () => {
        staged = true;
        return { paths: ["app.txt"] };
      },
      "git.checkout": () => ({}),
    });
    mount(fake);
    await screen.findByText("app.txt");

    // Draft commit message must survive a manual Refresh click (key={source.key} revision={tick}).
    const msgInput = screen.getByPlaceholderText("Commit message (Ctrl+⏎ to commit)") as HTMLTextAreaElement;
    fireEvent.change(msgInput, { target: { value: "WIP draft message" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh Git" }));
    await waitFor(() => expect(fake.calls("git.workingChanges").length).toBeGreaterThanOrEqual(2));
    expect((screen.getByPlaceholderText("Commit message (Ctrl+⏎ to commit)") as HTMLTextAreaElement).value).toBe("WIP draft message");

    // Stage file and commit -> passes { staged: true }.
    fireEvent.click(screen.getByRole("button", { name: "Stage" }));
    await waitFor(() => expect(fake.calls("git.stage")).toHaveLength(1));
    await screen.findByRole("button", { name: /Commit 1 staged file/ });
    fireEvent.click(screen.getByRole("button", { name: /Commit 1 staged file/ }));
    await waitFor(() => expect(fake.calls("git.commit")).toHaveLength(1));
    expect(fake.calls("git.commit")[0]).toMatchObject({ repo: "app", message: "WIP draft message", staged: true });

    // Switch branch via BranchControl OnyxSelect dropdown.
    fireEvent.click(await screen.findByRole("combobox", { name: "Branch" }));
    fireEvent.click(await screen.findByRole("option", { name: "develop" }));
    await waitFor(() => expect(fake.calls("git.checkout")).toContainEqual(expect.objectContaining({ repo: "app", branch: "develop" })));
  });

  it("does not persist zero diff counts on transient workingChanges failure", async () => {
    const fake = runtime({
      "git.repositories": () => ({ repositories: [{ repo: "app", branch: "feature/x" }] }),
      "git.workingChanges": () => {
        throw refusal("internal", "transient failure");
      },
    });
    const client = new WorkspaceRpcClient(fake);
    fake.setState(manage);
    const onDiffSummaryHydrated = vi.fn();
    render(
      <TooltipProvider>
        <CloudGitView workspaceKey="cloud:org-1:ws-1" client={client} onDiffSummaryHydrated={onDiffSummaryHydrated} state={manage} active />
      </TooltipProvider>,
    );
    await waitFor(() => expect(fake.calls("git.workingChanges").length).toBeGreaterThan(0));
    expect(onDiffSummaryHydrated).not.toHaveBeenCalled();
  });

  it("shows a cached diff only for one repository it can name, with when it was read", () => {
    const fake = runtime();
    const legacyClient = new WorkspaceRpcClient(fake);
    const at = Date.now() - 5 * 60_000;
    const { rerender } = render(
      <TooltipProvider>
        <CloudGitView
          workspaceKey="cloud:org-1:ws-git-cached"
          client={legacyClient}
          cachedDiffSummaries={{
            api: { branch: "main", filesChanged: 9, additions: 90, deletions: 9, updatedAt: at },
            web: { branch: "main", filesChanged: 1, additions: 1, deletions: 0, updatedAt: at },
          }}
          state={{ state: "connecting", attempt: 0 }}
          active
        />
      </TooltipProvider>,
    );
    // Several repositories and none chosen: no other repository's counts stand in.
    expect(screen.queryByTestId("cloud-git-cached-diff")).toBeNull();

    rerender(
      <TooltipProvider>
        <CloudGitView
          workspaceKey="cloud:org-1:ws-git-cached"
          client={legacyClient}
          cachedDiffSummaries={{ api: { branch: "main", filesChanged: 9, additions: 90, deletions: 9, updatedAt: at } }}
          state={{ state: "connecting", attempt: 0 }}
          active
        />
      </TooltipProvider>,
    );
    const banner = screen.getByTestId("cloud-git-cached-diff");
    expect(banner.textContent).toContain("api · main");
    expect(banner.textContent).toContain("5m ago");
  });
});
