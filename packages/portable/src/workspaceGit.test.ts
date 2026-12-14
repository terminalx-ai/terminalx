import { describe, expect, it } from "vitest";
import type { RpcWireRequest } from "./rpc";
import { WorkspaceRpcClient, WorkspaceRpcError, type WorkspaceConnectionState, type WorkspaceTransport } from "./workspace";
import { RemoteGit, dispositionFacts, gitErrorMessage, hasUnpublishedWork, listRepositories, runtimeResources } from "./workspaceGit";

const connected: WorkspaceConnectionState = {
  state: "connected",
  runtimeGeneration: 1,
  runtimeEpoch: "e1",
  runtimeVersion: "0.3.0",
  capabilities: ["git/1", "lifecycle/1"],
  authority: "manage",
};

type Handler = (params: Record<string, unknown>) => unknown;

/** A runtime answering from handlers; a handler returning `HOLD` never answers that frame. */
const HOLD = Symbol("hold");

class FakeRuntime implements WorkspaceTransport {
  sent: RpcWireRequest[] = [];
  private messages = new Set<(message: unknown) => void>();
  private states = new Set<(state: WorkspaceConnectionState) => void>();

  constructor(private handlers: Record<string, Handler>) {}

  send(frame: RpcWireRequest): boolean {
    this.sent.push(frame);
    queueMicrotask(() => {
      try {
        const result = this.handlers[frame.method]?.((frame.params ?? {}) as Record<string, unknown>);
        if (result === HOLD) return;
        this.deliver({ id: frame.id, ok: true, result: result ?? {} });
      } catch (error) {
        const code = (error as { code?: string }).code ?? "internal";
        this.deliver({ id: frame.id, ok: false, error: { code, message: (error as Error).message } });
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

function connect(handlers: Record<string, Handler>) {
  const runtime = new FakeRuntime(handlers);
  const client = new WorkspaceRpcClient(runtime);
  runtime.setState(connected);
  return { runtime, client };
}

const refusal = (code: string, message = code) => Object.assign(new Error(message), { code });

describe("workspace git", () => {
  it("sends whitespace options and binary revision reads through the selected repository", async () => {
    const { runtime, client } = connect({
      "git.changesBetween": () => ({ files: [] }),
      "git.workingChanges": () => ({ files: [], head: "base" }),
      "git.mediaContent": () => ({ data: "AAH/", mime: "image/png" }),
    });
    const git = new RemoteGit(client, "app");
    await git.changesBetween("base", "head", true);
    await git.workingChanges(true);
    expect(await git.mediaContent("image.png", "base")).toEqual({ data: "AAH/", mime: "image/png" });
    expect(runtime.calls("git.changesBetween")[0]).toEqual({ repo: "app", base: "base", head: "head", hideWhitespace: true });
    expect(runtime.calls("git.workingChanges")[0]).toEqual({ repo: "app", hideWhitespace: true });
    expect(runtime.calls("git.mediaContent")[0]).toEqual({ repo: "app", path: "image.png", tree: "base" });
    client.close();
  });

  it("names the repository on every call and sends the author with a commit, never credentials", async () => {
    const { runtime, client } = connect({
      "git.repositories": () => ({ repositories: [{ repo: "app" }, { repo: "libs/core" }] }),
      "git.status": () => ({ repository: true, repo: "app", files: [] }),
      "git.commit": () => ({ commit: "abc", branch: "main" }),
      "git.push": () => ({ repo: "app", branch: "main", head: "abc", pushed: true, reconciled: false }),
    });
    expect((await listRepositories(client)).map((repo) => repo.repo)).toEqual(["app", "libs/core"]);
    const git = new RemoteGit(client, "libs/core");
    await git.status();
    await git.commit("message", { name: "Ada", email: "ada@example.com" });
    await git.push();
    expect(runtime.calls("git.status")[0]).toEqual({ repo: "libs/core" });
    const commit = runtime.calls("git.commit")[0]!;
    expect(commit).toMatchObject({ repo: "libs/core", message: "message", author: { name: "Ada", email: "ada@example.com" } });
    expect(typeof commit.clientRequestId).toBe("string");
    expect(Object.keys(commit).sort()).toEqual(["author", "clientRequestId", "message", "repo"]);
    expect(runtime.calls("git.push")[0]).toMatchObject({ repo: "libs/core" });
  });

  it("routes conversations to their repository and resends an action with the same id", async () => {
    let actions = 0;
    const { runtime, client } = connect({
      "git.prConversation": () => ({ title: "A pull request" }),
      "git.prReviewerSearch": () => ["ada"],
      "git.prConversationAction": () => (++actions === 1 ? HOLD : null),
    });
    const url = "https://github.com/acme/repo/pull/2";
    const access = new RemoteGit(client, "libs/core").prConversation(url);
    expect((await access.read()).title).toBe("A pull request");
    expect(await access.search("ada")).toEqual(["ada"]);
    const action = { kind: "request", login: "ada", team: false } as const;
    const pending = access.act(action);
    runtime.setState({ state: "reconnecting", attempt: 1 });
    runtime.setState(connected);
    expect(await pending).toBeUndefined(); // Legacy runtime: no automatic readback.
    expect(runtime.calls("git.prConversation")).toHaveLength(1);
    expect(runtime.calls("git.prConversation")[0]).toEqual({ repo: "libs/core", url });
    expect(runtime.calls("git.prReviewerSearch")[0]).toEqual({ repo: "libs/core", url, query: "ada" });
    const calls = runtime.calls("git.prConversationAction");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ repo: "libs/core", url, action });
    expect(typeof calls[0].clientRequestId).toBe("string");
    expect(calls[1].clientRequestId).toBe(calls[0].clientRequestId);
  });

  it("delivers native conversation readback without starting a separate request", async () => {
    const update = { conversation: { title: "Edited title" }, error: null };
    const { runtime, client } = connect({ "git.prConversationAction": () => update });
    const access = new RemoteGit(client, "libs/core").prConversation("https://github.com/acme/repo/pull/2");
    expect(await access.act({ kind: "request", login: "ada", team: false })).toEqual(update);
    expect(runtime.calls("git.prConversationAction")).toHaveLength(1);
    expect(runtime.calls("git.prConversation")).toHaveLength(0);
  });

  it("resends a push whose answer was lost with the same request id, so the runtime answers it once", async () => {
    let pushes = 0;
    const { runtime, client } = connect({
      "git.push": () => (++pushes === 1 ? HOLD : { repo: "app", branch: "main", head: "abc", pushed: true, reconciled: false }),
    });
    const pushed = new RemoteGit(client, "app").push();
    await new Promise((resolve) => setTimeout(resolve, 0));
    runtime.setState({ state: "reconnecting", attempt: 1 });
    runtime.setState(connected);
    expect(await pushed).toMatchObject({ pushed: true });
    const ids = runtime.calls("git.push").map((params) => params.clientRequestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("chooses a base for a pull request only when one is given", async () => {
    const { runtime, client } = connect({
      "git.prCreate": (params) => ({ repo: "app", pr: { number: 3, base: params.base ?? "main" }, created: true, existing: false }),
    });
    const git = new RemoteGit(client, "app");
    await git.createPr({ title: "T", body: "", base: "develop", draft: true });
    await git.createPr({ title: "T", body: "", base: null, draft: false });
    expect(runtime.calls("git.prCreate")[0]).toMatchObject({ base: "develop", draft: true });
    expect(runtime.calls("git.prCreate")[1]).not.toHaveProperty("base");
  });

  it("reads disposition facts, and reports none from a runtime without them", async () => {
    const facts = {
      v: 1,
      repositories: [
        { path: "app", branch: "f", dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 0, hasUpstream: true, localOnlyCommits: 0, openPullRequests: [] },
        { path: "lib", branch: "x", dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: null, hasUpstream: false, localOnlyCommits: 2, openPullRequests: null },
      ],
      activeTasks: [],
      runningProcesses: 0,
      observedAt: 1,
    };
    const { client } = connect({ "lifecycle.dispositionFacts": () => facts });
    const read = await dispositionFacts(client);
    expect(read?.repositories.map(hasUnpublishedWork)).toEqual([false, true]);
    const old = connect({
      "lifecycle.dispositionFacts": () => {
        throw refusal("method_not_found");
      },
    });
    expect(await dispositionFacts(old.client)).toBeNull();
  });

  it("reads the machine's free memory and disk, or null from a runtime that does not report them", async () => {
    const resources = { v: 1, memory: { totalBytes: 4096, availableBytes: 1024 }, storage: { totalBytes: 100, availableBytes: 5, totalInodes: 10, availableInodes: 9 }, observedAt: 1 };
    const { client, runtime } = connect({ "lifecycle.resources": () => resources });
    expect(await runtimeResources(client)).toEqual(resources);
    // A read: no clientRequestId, nothing to replay.
    expect(runtime.sent.at(-1)).toMatchObject({ method: "lifecycle.resources" });
    const old = connect({
      "lifecycle.resources": () => {
        throw refusal("method_not_found");
      },
    });
    expect(await runtimeResources(old.client)).toBeNull();
  });

  it("explains refusals by code", () => {
    const error = (code: string, message = code) => new WorkspaceRpcError(code, message, "git.push");
    expect(gitErrorMessage(error("auth_failed"))).toMatch(/GitHub refused/);
    expect(gitErrorMessage(error("outcome_unknown"))).toMatch(/checks the remote first/);
    expect(gitErrorMessage(error("conflict", "push main: rejected"))).toMatch(/Pull .* first; nothing was forced/);
    expect(gitErrorMessage(error("ambiguous_repository"))).toMatch(/Choose one/);
    expect(gitErrorMessage(new Error("Workspace connection dropped"))).toMatch(/unknown whether/);
  });

  it("supports git.diff with staged/path filters and typed stage/unstage/branches responses", async () => {
    const { runtime, client } = connect({
      "git.diff": () => ({ repo: "app", diff: "@@ -1 +1 @@\n-old\n+new\n", truncated: false }),
      "git.stage": (p) => ({ repo: p.repo, paths: p.paths }),
      "git.unstage": (p) => ({ repo: p.repo, paths: p.paths }),
      "git.branches": () => ({
        repo: "app",
        branches: [{ name: "main", current: true, remote: false, updated: "2026-12-11T00:00:00Z", author: "Ada" }],
        current: "main",
        defaultBranch: "main",
      }),
    });
    const git = new RemoteGit(client, "app");
    expect(await git.diff({ staged: true, path: "src/index.ts" })).toEqual({
      repo: "app",
      diff: "@@ -1 +1 @@\n-old\n+new\n",
      truncated: false,
    });
    expect(runtime.calls("git.diff")[0]).toEqual({ repo: "app", staged: true, path: "src/index.ts" });

    expect(await git.stage(["src/index.ts"])).toEqual({ repo: "app", paths: ["src/index.ts"] });
    expect(await git.unstage(["src/index.ts"])).toEqual({ repo: "app", paths: ["src/index.ts"] });
    const branches = await git.branches();
    expect(branches.branches[0]).toMatchObject({ name: "main", updated: "2026-12-11T00:00:00Z", author: "Ada" });
    client.close();
  });
});
