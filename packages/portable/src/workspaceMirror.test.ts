import { describe, expect, it } from "vitest";
import type { RpcWireRequest } from "./rpc";
import { WorkspaceRpcClient, WorkspaceRpcError, type WorkspaceConnectionState, type WorkspaceTransport } from "./workspace";
import {
  isMirrorManifestNotModified,
  MIRROR_MAX_ENTRIES,
  MIRROR_MAX_PAGES,
  MirrorManifestError,
  readMirrorManifest,
  RemoteParentCache,
  runBoundedConcurrency,
  type MirrorEntry,
} from "./workspaceMirror";

type Handler = (params: Record<string, unknown>) => unknown;

class FakeRuntime implements WorkspaceTransport {
  sent: RpcWireRequest[] = [];
  private messages = new Set<(message: unknown) => void>();
  private states = new Set<(state: WorkspaceConnectionState) => void>();

  constructor(private handler: Handler) {}

  send(frame: RpcWireRequest): boolean {
    this.sent.push(frame);
    queueMicrotask(() => {
      try {
        this.deliver({ id: frame.id, ok: true, result: this.handler((frame.params ?? {}) as Record<string, unknown>) });
      } catch (error) {
        this.deliver({ id: frame.id, ok: false, error: { code: (error as { code?: string }).code ?? "internal", message: String(error) } });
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
}

function connect(handler: Handler, capabilities: WorkspaceConnectionState["capabilities"] = ["fs/1", "mirror/1"]) {
  const runtime = new FakeRuntime(handler);
  const client = new WorkspaceRpcClient(runtime);
  runtime.setState({ state: "connected", runtimeGeneration: 1, runtimeEpoch: "e1", runtimeVersion: "0.3.0", capabilities, authority: "participate" });
  return { runtime, client };
}

const entry = (path: string, version = "v1"): MirrorEntry => ({ path, size: 1, version, executable: false });
const skipped = { secret: 0, toolConfig: 0, gitDirectory: 0, excluded: 0, symlink: 0, unsupported: 0, tooLarge: 0 };
const page = (manifestId: string, entries: MirrorEntry[], next: number | null, total: number) => ({
  manifestId,
  repositories: [{ repo: ".", branch: "main", head: "a".repeat(40) }],
  entries,
  next,
  total,
  totalBytes: total,
  skipped,
  truncated: false,
});
const refusal = (code: string) => Object.assign(new Error(code), { code });

describe("readMirrorManifest", () => {
  it("joins the pages of one listing", async () => {
    const all = [entry("a.ts"), entry("b/c.ts"), entry("d.ts")];
    const { runtime, client } = connect((params) => {
      if (params.manifestId === undefined) return page("m1", all.slice(0, 2), 2, 3);
      expect(params).toEqual({ manifestId: "m1", cursor: 2 });
      return page("m1", all.slice(2), null, 3);
    });
    const manifest = await readMirrorManifest(client);
    expect(manifest.manifestId).toBe("m1");
    expect(manifest.entries).toEqual(all);
    expect(manifest.repositories[0].branch).toBe("main");
    // Only the listing's id and cursor are ever sent: nothing about this machine.
    expect(runtime.sent.map((frame) => frame.params)).toEqual([{}, { manifestId: "m1", cursor: 2 }]);
  });

  it("starts over when the files change between pages, then gives up", async () => {
    let listings = 0;
    const { client } = connect((params) => {
      if (params.manifestId === undefined) {
        listings += 1;
        return listings === 1 ? page("m1", [entry("a.ts")], 1, 2) : page("m2", [entry("a.ts", "v2"), entry("b.ts")], null, 2);
      }
      throw refusal("cursor_expired");
    });
    const manifest = await readMirrorManifest(client);
    expect(manifest.manifestId).toBe("m2");
    expect(manifest.entries.map((item) => item.path)).toEqual(["a.ts", "b.ts"]);

    const restless = connect((params) => {
      if (params.manifestId === undefined) return page("m", [entry("a.ts")], 1, 2);
      throw refusal("cursor_expired");
    });
    await expect(readMirrorManifest(restless.client)).rejects.toMatchObject({ code: "unstable" });
    expect(restless.runtime.sent.length).toBe(8);
  });

  it("refuses a manifest that is incomplete or names a path twice", async () => {
    const short = connect(() => page("m1", [entry("a.ts")], null, 2));
    await expect(readMirrorManifest(short.client)).rejects.toBeInstanceOf(MirrorManifestError);
    const twice = connect(() => page("m1", [entry("a.ts"), entry("a.ts")], null, 2));
    await expect(readMirrorManifest(twice.client)).rejects.toMatchObject({ code: "invalid" });
    const notAFile = connect(() => page("m1", [{ path: "a.ts", size: -1, version: "v", executable: false }], null, 1));
    await expect(readMirrorManifest(notAFile.client)).rejects.toMatchObject({ code: "invalid" });
  });

  it("leaves out and counts a name it could never ask for, without failing the mirror", async () => {
    const odd = ["../outside.ts", "/etc/passwd", "a/../../b", "a//b.ts", "./a.ts", "dir\\file.ts", "c:evil.ts", "C:/x.ts", ""];
    const all = [entry("ok.ts"), ...odd.map((path) => entry(path)), entry("also/ok.ts")];
    const { client } = connect(() => ({ ...page("m1", all, null, all.length), skipped: { ...skipped, unsupported: 2 } }));
    const manifest = await readMirrorManifest(client);
    expect(manifest.entries.map((item) => item.path)).toEqual(["ok.ts", "also/ok.ts"]);
    expect(manifest.skipped.unsupported).toBe(2 + odd.length);
    expect(manifest.totalBytes).toBe(2);
  });

  it("stops a workspace that never stops listing", async () => {
    // More entries than a mirror holds, whatever the workspace's own flag says.
    const many = Array.from({ length: MIRROR_MAX_ENTRIES + 1 }, (_, index) => entry(`f${index}`));
    const big = connect(() => page("m1", many, null, many.length));
    await expect(readMirrorManifest(big.client)).rejects.toMatchObject({ code: "too_many" });

    // Pages without end: each one valid, the cursor always moving.
    let asked = 0;
    const endless = connect((params) => {
      asked += 1;
      const cursor = typeof params.cursor === "number" ? params.cursor : 0;
      return page("m1", [entry(`f${cursor}`)], cursor + 1, 10_000_000);
    });
    await expect(readMirrorManifest(endless.client)).rejects.toMatchObject({ code: "too_many" });
    expect(asked).toBeLessThanOrEqual(MIRROR_MAX_PAGES);

    // A cursor that does not move, a page of another listing, an empty page.
    for (const hostile of [
      (cursor: number) => page("m1", [entry(`f${cursor}`)], 1, 5),
      (cursor: number) => page("other", [entry(`f${cursor}`)], cursor + 1, 5),
      () => page("m1", [], 1, 5),
    ]) {
      let calls = 0;
      const stuck = connect((params) => {
        calls += 1;
        return params.manifestId === undefined ? page("m1", [entry("f0")], 1, 5) : hostile(params.cursor as number);
      });
      await expect(readMirrorManifest(stuck.client)).rejects.toMatchObject({ code: "invalid" });
      expect(calls).toBeLessThan(5);
    }
  });

  it("is not asked of a runtime without mirror/1, and passes other refusals on", async () => {
    const old = connect(() => page("m1", [], null, 0), ["fs/1"]);
    await expect(readMirrorManifest(old.client)).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(old.runtime.sent).toEqual([]);
    expect(old.client.hasCapability("mirror/1")).toBe(false);
    const failing = connect(() => {
      throw refusal("git_failed");
    });
    await expect(readMirrorManifest(failing.client)).rejects.toBeInstanceOf(WorkspaceRpcError);
  });

  it("stops between pages when aborted", async () => {
    const controller = new AbortController();
    const { client } = connect((params) => {
      if (params.manifestId === undefined) {
        controller.abort();
        return page("m1", [entry("a.ts")], 1, 2);
      }
      return page("m1", [entry("b.ts")], null, 2);
    });
    await expect(readMirrorManifest(client, { signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
  });

  it("sends knownManifestId and short-circuits notModified: true with zero entry parsing", async () => {
    const { runtime, client } = connect((params) => {
      if (params.knownManifestId === "m1") return { manifestId: "m1", notModified: true };
      return page("m2", [entry("changed.ts")], null, 1);
    });
    const unchanged = await readMirrorManifest(client, { knownManifestId: "m1" });
    expect(isMirrorManifestNotModified(unchanged)).toBe(true);
    expect(unchanged).toEqual({ manifestId: "m1", notModified: true });
    expect(runtime.sent.map((frame) => frame.params)).toEqual([{ knownManifestId: "m1" }]);

    // When the server has moved on, a non-matching knownManifestId receives the full manifest.
    const changed = await readMirrorManifest(client, { knownManifestId: "m0" });
    expect(isMirrorManifestNotModified(changed)).toBe(false);
    if (!isMirrorManifestNotModified(changed)) {
      expect(changed.manifestId).toBe("m2");
      expect(changed.entries).toEqual([entry("changed.ts")]);
    }
  });

  it("handles an older server that ignores knownManifestId and returns full entries", async () => {
    const all = [entry("a.ts"), entry("b.ts")];
    const { runtime, client } = connect((params) => {
      if (params.manifestId === undefined) return page("m1", all.slice(0, 1), 1, 2);
      return page("m1", all.slice(1), null, 2);
    });
    const manifest = await readMirrorManifest(client, { knownManifestId: "m1" });
    expect(isMirrorManifestNotModified(manifest)).toBe(false);
    if (!isMirrorManifestNotModified(manifest)) {
      expect(manifest.manifestId).toBe("m1");
      expect(manifest.entries).toEqual(all);
    }
    expect(runtime.sent.map((frame) => frame.params)).toEqual([{ knownManifestId: "m1" }, { manifestId: "m1", cursor: 1 }]);
  });

  it("falls back to {} when an older server rejects knownManifestId with invalid_params and caches per epoch", async () => {
    let serverSupportsKnown = false;
    const { runtime, client } = connect((params) => {
      if ("knownManifestId" in params) {
        if (!serverSupportsKnown) throw refusal("invalid_params");
        return { manifestId: "m1", notModified: true };
      }
      return page("m1", [entry("a.ts")], null, 1);
    });

    // First poll hits invalid_params, falls back to {}, and succeeds.
    const first = await readMirrorManifest(client, { knownManifestId: "m1" });
    expect(isMirrorManifestNotModified(first)).toBe(false);
    expect(runtime.sent.map((frame) => frame.params)).toEqual([{ knownManifestId: "m1" }, {}]);

    // Second poll on the same runtime epoch skips knownManifestId directly.
    runtime.sent.length = 0;
    const second = await readMirrorManifest(client, { knownManifestId: "m1" });
    expect(isMirrorManifestNotModified(second)).toBe(false);
    expect(runtime.sent.map((frame) => frame.params)).toEqual([{}]);

    // After the runtime upgrades (new runtimeEpoch), knownManifestId is probed again and works.
    serverSupportsKnown = true;
    runtime.setState({ state: "connected", runtimeGeneration: 2, runtimeEpoch: "e2", runtimeVersion: "0.4.0", capabilities: ["fs/1", "mirror/1"], authority: "participate" });
    runtime.sent.length = 0;
    const upgraded = await readMirrorManifest(client, { knownManifestId: "m1" });
    expect(upgraded).toEqual({ manifestId: "m1", notModified: true });
    expect(runtime.sent.map((frame) => frame.params)).toEqual([{ knownManifestId: "m1" }]);
  });

  it("refuses a notModified answer for a different manifestId or when knownManifestId was not sent", async () => {
    const mismatched = connect(() => ({ manifestId: "m2", notModified: true }));
    await expect(readMirrorManifest(mismatched.client, { knownManifestId: "m1" })).rejects.toMatchObject({ code: "invalid" });

    const unsolicited = connect(() => ({ manifestId: "m1", notModified: true }));
    await expect(readMirrorManifest(unsolicited.client)).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("runBoundedConcurrency", () => {
  it("caps in-flight workers at the concurrency limit and completes all items", async () => {
    const items = Array.from({ length: 24 }, (_, index) => index);
    let inFlight = 0;
    let peak = 0;
    const completed: number[] = [];

    await runBoundedConcurrency(items, { concurrency: 8 }, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, (item % 3) + 1));
      completed.push(item);
      inFlight -= 1;
    });

    expect(peak).toBe(8);
    expect(completed.sort((a, b) => a - b)).toEqual(items);
  });

  it("cancels remaining items on failure and rethrows the lowest-index error deterministically", async () => {
    const started: number[] = [];
    await expect(
      runBoundedConcurrency([0, 1, 2, 3, 4, 5], { concurrency: 3 }, async (item, _index, signal) => {
        started.push(item);
        if (item === 2) {
          await Promise.resolve();
          throw new Error("boom-2");
        }
        if (item === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("boom-0");
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 30);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }),
    ).rejects.toThrow("boom-0");
    // Only the initial 3 concurrent workers should have started before aborting.
    expect(started).toEqual([0, 1, 2]);
  });

  it("stops starting new work cleanly when the parent AbortSignal fires", async () => {
    const controller = new AbortController();
    const started: number[] = [];
    await runBoundedConcurrency([0, 1, 2, 3, 4], { concurrency: 2, signal: controller.signal }, async (item) => {
      started.push(item);
      await Promise.resolve();
      controller.abort();
    });
    expect(started).toEqual([0, 1]);
  });
});

describe("RemoteParentCache", () => {
  it("memoizes 100 concurrent files across 5 directories into only 5 fs.mkdir RPCs", async () => {
    const mkdirs: string[] = [];
    const { client } = connect((params) => {
      mkdirs.push(String(params.path));
      return { path: params.path, created: true };
    });
    const cache = new RemoteParentCache();
    const files = Array.from({ length: 100 }, (_, index) => `dir-${index % 5}/file-${index}.ts`);

    await runBoundedConcurrency(files, { concurrency: 8 }, async (path) => {
      await cache.ensureParents(client, path);
    });

    expect(mkdirs).toHaveLength(5);
    expect([...mkdirs].sort()).toEqual(["dir-0", "dir-1", "dir-2", "dir-3", "dir-4"]);

    // Clearing forces re-creation on the next batch.
    cache.clear();
    await cache.ensureParents(client, "dir-0/file-0.ts");
    expect(mkdirs).toHaveLength(6);
  });

  it("creates nested ancestor prefixes once and invalidates deleted or retried paths", async () => {
    const mkdirs: string[] = [];
    const { client } = connect((params) => {
      mkdirs.push(String(params.path));
      return { path: params.path, created: true };
    });
    const cache = new RemoteParentCache();

    await Promise.all([
      cache.ensureParents(client, "a/b/c/one.ts"),
      cache.ensureParents(client, "a/b/c/two.ts"),
      cache.ensureParents(client, "a/b/d/three.ts"),
    ]);
    expect(mkdirs.sort()).toEqual(["a", "a/b", "a/b/c", "a/b/d"]);

    mkdirs.length = 0;
    cache.invalidate("a/b/c");
    await cache.ensureParents(client, "a/b/c/four.ts");
    // Only the invalidated leaf directory is re-created; `a` and `a/b` stay cached.
    expect(mkdirs).toEqual(["a/b/c"]);
  });
});
