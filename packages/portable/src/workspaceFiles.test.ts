import { describe, expect, it } from "vitest";
import type { RpcWireRequest } from "./rpc";
import { WorkspaceRpcClient, type WorkspaceConnectionState, type WorkspaceTransport } from "./workspace";
import { FS_PART_BYTES, MAX_CONCURRENT_READ_PARTS, cancelRemoteSearch, readRemoteFile, remoteFilePath, remotePath, searchRemote, statRemote, writeRemoteFile } from "./workspaceFiles";

const connected: WorkspaceConnectionState = {
  state: "connected",
  runtimeGeneration: 1,
  runtimeEpoch: "e1",
  runtimeVersion: "0.3.0",
  capabilities: ["fs/1"],
  authority: "manage",
};

type Handler = (params: Record<string, unknown>) => unknown;

/** A runtime answering fs/1 from handlers; `hold` keeps answers back until released. */
class FakeRuntime implements WorkspaceTransport {
  sent: RpcWireRequest[] = [];
  held: (() => void)[] = [];
  hold = new Set<string>();
  private messages = new Set<(message: unknown) => void>();
  private states = new Set<(state: WorkspaceConnectionState) => void>();

  constructor(private handlers: Record<string, Handler>) {}

  send(frame: RpcWireRequest): boolean {
    this.sent.push(frame);
    const reply = () => {
      try {
        const result = this.handlers[frame.method]?.((frame.params ?? {}) as Record<string, unknown>);
        this.deliver({ id: frame.id, ok: true, result: result ?? {} });
      } catch (error) {
        const code = (error as { code?: string }).code ?? "internal";
        this.deliver({ id: frame.id, ok: false, error: { code, message: String(error) } });
      }
    };
    if (this.hold.has(frame.method)) this.held.push(reply);
    else queueMicrotask(reply);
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

const refusal = (code: string) => Object.assign(new Error(code), { code });

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** fs.read over `content`, parted like the runtime; `version` changes when `bump` is called. */
function partedFile(content: Uint8Array) {
  const state = { version: "v1", content };
  const read: Handler = (params) => {
    if (params.version && params.version !== state.version) throw refusal("conflict");
    const offset = Number(params.offset ?? 0);
    const part = state.content.subarray(offset, offset + FS_PART_BYTES);
    const eof = offset + part.length >= state.content.length;
    return {
      path: params.path,
      size: state.content.length,
      version: state.version,
      offset,
      eof,
      ...(offset === 0 ? { etag: `etag-${state.version}`, binary: false } : {}),
      dataB64: base64(part),
    };
  };
  return { state, read };
}

describe("workspace files", () => {
  it("sends only workspace-relative paths", () => {
    expect(remotePath("src/./a.ts")).toBe("src/a.ts");
    expect(remotePath("")).toBe("");
    for (const bad of ["../x", "a/../../x", "/etc/hosts", "C:\\x", "\\\\server\\share"]) expect(() => remotePath(bad)).toThrow();
  });

  it("keeps a machine project's backslashes literal and still refuses every way out (#1263)", () => {
    // A cloud workspace's path, as before: either slash separates.
    expect(remotePath("wt/team\\read/a.ts")).toBe("wt/team/read/a.ts");
    // A machine's runtime names relative paths with `/`: a backslash is part of a Unix name.
    expect(remotePath("wt/team\\read/file\\name.ts", true)).toBe("wt/team\\read/file\\name.ts");
    expect(remotePath("wt//team\\read/./a.ts/", true)).toBe("wt/team\\read/a.ts");
    expect(remoteFilePath("wt/team\\read", false, true)).toBe("wt/team\\read");
    expect(remoteFilePath("wt/team\\read", true, true)).toBe("wt/team\\read");
    for (const bad of ["../x", "a/../../x", "a\\..\\x", "a/..\\x", "a/x\\..", "/etc/hosts", "\\x", "\\\\server\\share", "C:\\x", "c:x", "a\0b"]) {
      expect(() => remotePath(bad, true), bad).toThrow();
      expect(() => remoteFilePath(bad, false, true), bad).toThrow();
    }
  });

  it("names a machine project's worktree outside its folder absolutely, never climbing out of it (PRO-405)", () => {
    expect(remoteFilePath("src/./a.ts", true)).toBe("src/a.ts");
    expect(remoteFilePath("/Users/me/worktrees//read/src/", true)).toBe("/Users/me/worktrees/read/src");
    // Only a caller rooted at such a worktree may name one; every other call stays workspace-relative.
    expect(() => remoteFilePath("/Users/me/worktrees/read")).toThrow();
    // The runtime decides which absolute paths are the project's worktrees; these never leave as typed.
    for (const bad of ["/", "/Users/me/worktrees/read/../other", "/Users/me/./worktrees", "/a\0b", "../x", "C:\\x"]) expect(() => remoteFilePath(bad, true), bad).toThrow();
    expect(remoteFilePath("/Users/me/worktrees/team\\read/file\\name.ts", true)).toBe("/Users/me/worktrees/team\\read/file\\name.ts");
  });

  it("reads a large file part by part under one version, starting over once if it changes", async () => {
    const content = new Uint8Array(FS_PART_BYTES * 2 + 17).map((_, index) => 65 + (index % 26));
    const file = partedFile(content);
    let reads = 0;
    const { runtime, client } = connect({
      "fs.read": (params) => {
        reads++;
        // The file is rewritten while the second part is on its way, once.
        if (reads === 2) file.state.version = "v2";
        return file.read(params);
      },
    });
    const read = await readRemoteFile(client, "big.txt");
    expect(read.bytes).toEqual(content);
    expect(read.text?.length).toBe(content.length);
    expect(read.etag).toBe("etag-v2");
    const calls = runtime.calls("fs.read");
    const offsets = calls.map((params) => params.offset ?? 0);
    // Attempt 1 pipelines the two remaining parts under v1; both see conflict
    // after the rewrite, then attempt 2 re-reads all three parts under v2.
    expect(offsets).toEqual([0, FS_PART_BYTES, FS_PART_BYTES * 2, 0, FS_PART_BYTES, FS_PART_BYTES * 2]);
    expect(calls.slice(4).every((params) => params.version === "v2")).toBe(true);
  });

  it("refuses a file larger than asked after its first part", async () => {
    const file = partedFile(new Uint8Array(FS_PART_BYTES * 3));
    const { runtime, client } = connect({ "fs.read": file.read });
    await expect(readRemoteFile(client, "a", { maxBytes: 100 })).rejects.toMatchObject({ code: "too_large" });
    expect(runtime.calls("fs.read")).toHaveLength(1);
    expect(runtime.calls("fs.stat")).toEqual([]);
  });

  it("keeps a byte order mark in a large file", async () => {
    const body = new Uint8Array(FS_PART_BYTES + 10).fill(97);
    body.set([0xef, 0xbb, 0xbf]);
    const { client } = connect({ "fs.read": partedFile(body).read });
    const read = await readRemoteFile(client, "bom.csv");
    expect(read.text?.charCodeAt(0)).toBe(0xfeff);
    const encoded = new TextEncoder().encode(read.text!);
    expect(encoded.length).toBe(body.length);
    expect(encoded.every((byte, index) => byte === body[index])).toBe(true);
  });

  it("does not decode non-UTF-8 content as text", async () => {
    const { client } = connect({
      "fs.read": () => ({ path: "l.txt", size: 2, version: "v", offset: 0, eof: true, etag: "e", binary: false, dataB64: base64(new Uint8Array([0xc3, 0x28])) }),
    });
    expect((await readRemoteFile(client, "l.txt")).text).toBeNull();
  });

  it("writes small text inline and stages large content before one conditional commit", async () => {
    const { runtime, client } = connect({
      "fs.writePart": (params) => ({ received: Number(params.offset) + atob(String(params.dataB64)).length }),
      "fs.write": (params) => ({ path: params.path, etag: "new", size: params.size ?? 1, version: "v2" }),
    });
    await writeRemoteFile(client, "a.txt", "hello", "old");
    expect(runtime.calls("fs.write")[0]).toMatchObject({ path: "a.txt", text: "hello", expectedEtag: "old" });

    const big = "x".repeat(FS_PART_BYTES * 2 + 5);
    await writeRemoteFile(client, "b.txt", big, "base");
    const parts = runtime.calls("fs.writePart");
    expect(parts.map((part) => part.offset)).toEqual([0, FS_PART_BYTES, FS_PART_BYTES * 2]);
    expect(new Set(parts.map((part) => part.uploadId)).size).toBe(1);
    expect(new Set(parts.map((part) => part.clientRequestId)).size).toBe(3);
    const commit = runtime.calls("fs.write")[1]!;
    expect(commit).toMatchObject({ path: "b.txt", uploadId: parts[0]!.uploadId, size: big.length, expectedEtag: "base" });
    expect(commit.text).toBeUndefined();

    // Null: the file must not exist yet; undefined: an explicit overwrite.
    await writeRemoteFile(client, "c.txt", "x", null);
    expect(runtime.calls("fs.write")[2]).toMatchObject({ expectedEtag: null });
    await writeRemoteFile(client, "d.txt", "x", undefined);
    expect("expectedEtag" in runtime.calls("fs.write")[3]!).toBe(false);
  });

  it("cancels a search on the runtime when the caller stops waiting", async () => {
    const { runtime, client } = connect({
      "fs.search": () => ({ hits: [{ path: "a", line: 1, col: 0, text: "late", matches: [[0, 4]] }], files: 1, capped: false, cancelled: true }),
      "fs.cancel": () => ({ cancelled: true }),
    });
    runtime.hold.add("fs.search");
    const controller = new AbortController();
    const pending = searchRemote(client, { query: "needle" }, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const searchId = runtime.calls("fs.search")[0]!.searchId;
    expect(runtime.calls("fs.cancel")).toEqual([{ searchId }]);
    // Its late answer is dropped.
    for (const reply of runtime.held) reply();
  });

  it("reports changes missed while disconnected as a full refresh", async () => {
    let subscriptions = 0;
    const { runtime, client } = connect({ "fs.watch": () => ({ subscriptionId: `sub-${++subscriptions}`, path: "" }) });
    const seen: (string[] | null)[] = [];
    await client.watchFiles("", (paths) => seen.push(paths));
    runtime.deliver({ event: "fs.changed", params: { subscriptionId: "sub-1", paths: ["a.txt"] } });
    runtime.setState({ state: "reconnecting", attempt: 1, reason: "1006", retryInMs: 250 });
    runtime.setState(connected);
    await new Promise((resolve) => setTimeout(resolve, 0));
    runtime.deliver({ event: "fs.changed", params: { subscriptionId: "sub-2", paths: ["b.txt"] } });
    runtime.deliver({ event: "fs.changed", params: { subscriptionId: "sub-2", paths: [], overflow: true } });
    expect(seen).toEqual([["a.txt"], null, ["b.txt"], null]);
  });

  it("forwards wholeWord in fs.search, exposes statRemote, and supports explicit cancelRemoteSearch", async () => {
    const { runtime, client } = connect({
      "fs.stat": () => ({ name: "big.json", kind: "file", size: 600_000, modifiedMs: 1234, version: "v1", etag: "abc", mediaType: null }),
      "fs.search": (p) => ({ searchId: p.searchId, hits: [], files: 0, capped: false, cancelled: false }),
      "fs.cancel": () => ({ cancelled: true }),
    });
    const stat = await statRemote(client, "big.json", { etag: true });
    expect(stat).toMatchObject({ name: "big.json", size: 600_000, etag: "abc" });
    expect(runtime.calls("fs.stat")[0]).toEqual({ path: "big.json", etag: true });

    await searchRemote(client, { query: "token", wholeWord: true, caseSensitive: true, path: "src", maxResults: 50 });
    expect(runtime.calls("fs.search")[0]).toMatchObject({
      query: "token",
      wholeWord: true,
      caseSensitive: true,
      regex: false,
      path: "src",
      maxResults: 50,
    });

    expect(await cancelRemoteSearch(client, "search-12345678")).toEqual({ cancelled: true });
    expect(runtime.calls("fs.cancel")[0]).toEqual({ searchId: "search-12345678" });
    client.close();
  });
});

it("does not restart a cancelled file read when its pending response reports a conflict", async () => {
  const controller = new AbortController();
  const { runtime, client } = connect({ "fs.read": () => { controller.abort(); throw refusal("conflict"); } });
  await expect(readRemoteFile(client, "report.pdf", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(runtime.calls("fs.read")).toHaveLength(1);
});

it("does not send the first read when the file request is already cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  const { runtime, client } = connect({ "fs.read": () => ({ size: 0, eof: true }) });
  await expect(readRemoteFile(client, "report.pdf", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(runtime.calls("fs.read")).toHaveLength(0);
});

describe("pipelined multi-part reads", () => {
  it("bounds in-flight fs.read parts to MAX_CONCURRENT_READ_PARTS and preserves binary and BOM UTF-8 output", async () => {
    const totalParts = MAX_CONCURRENT_READ_PARTS + 5;
    const chunkSize = 1024;
    const utf8WithBom = new Uint8Array(chunkSize * totalParts + 37);
    utf8WithBom.set([0xef, 0xbb, 0xbf]);
    for (let i = 3; i < utf8WithBom.length; i++) utf8WithBom[i] = 65 + (i % 26);

    const binaryPayload = new Uint8Array(chunkSize * totalParts + 19);
    for (let i = 0; i < binaryPayload.length; i++) binaryPayload[i] = i & 0xff;

    for (const { name, payload, binary } of [
      { name: "bom.txt", payload: utf8WithBom, binary: false },
      { name: "blob.bin", payload: binaryPayload, binary: true },
    ]) {
      let inFlight = 0;
      let peakInFlight = 0;
      const runtime = new FakeRuntime({
        "fs.read": (params) => {
          const offset = Number(params.offset ?? 0);
          const part = payload.subarray(offset, offset + chunkSize);
          const eof = offset + part.length >= payload.length;
          return {
            path: params.path,
            size: payload.length,
            version: "v1",
            offset,
            eof,
            ...(offset === 0 ? { etag: "etag-v1", binary } : {}),
            dataB64: base64(part),
          };
        },
      });
      const origSend = runtime.send.bind(runtime);
      runtime.send = (frame) => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        runtime.hold.add("fs.read");
        const ok = origSend(frame);
        const reply = runtime.held.pop()!;
        setTimeout(() => {
          inFlight--;
          reply();
        }, 2);
        return ok;
      };
      const client = new WorkspaceRpcClient(runtime);
      runtime.setState(connected);

      const result = await readRemoteFile(client, name);
      expect(result.bytes).toEqual(payload);
      expect(peakInFlight).toBe(MAX_CONCURRENT_READ_PARTS);
      if (binary) {
        expect(result.binary).toBe(true);
        expect(result.text).toBeNull();
      } else {
        expect(result.text?.charCodeAt(0)).toBe(0xfeff);
        expect(new TextEncoder().encode(result.text!)).toEqual(payload);
      }
      client.close();
    }
  });

  it("stops dispatching new parts on mid-read conflict and retries cleanly once without unhandled rejections", async () => {
    const chunkSize = 512;
    const totalParts = MAX_CONCURRENT_READ_PARTS + 6;
    const v1 = new Uint8Array(chunkSize * totalParts).fill(65);
    const v2 = new Uint8Array(chunkSize * totalParts).fill(66);
    let version = "v1";
    let dispatchedV1Parts = 0;

    const { runtime, client } = connect({
      "fs.read": (params) => {
        const offset = Number(params.offset ?? 0);
        if (params.version === "v1") {
          dispatchedV1Parts++;
          if (dispatchedV1Parts === 1) version = "v2";
        }
        if (params.version && params.version !== version) throw refusal("conflict");
        const content = version === "v1" ? v1 : v2;
        const part = content.subarray(offset, offset + chunkSize);
        return {
          path: params.path,
          size: content.length,
          version,
          offset,
          eof: offset + part.length >= content.length,
          ...(offset === 0 ? { etag: `etag-${version}`, binary: false } : {}),
          dataB64: base64(part),
        };
      },
    });

    const result = await readRemoteFile(client, "mutated.txt");
    expect(result.bytes).toEqual(v2);
    expect(result.etag).toBe("etag-v2");
    // Only the initial window (<= MAX_CONCURRENT_READ_PARTS) was dispatched under v1 before stopping.
    const v1Calls = runtime.calls("fs.read").filter((p) => p.version === "v1");
    expect(v1Calls.length).toBeLessThanOrEqual(MAX_CONCURRENT_READ_PARTS);
    expect(v1Calls.length).toBeLessThan(totalParts - 1);
    client.close();
  });

  it("aborts a pipelined read immediately without dispatching further chunks or leaking rejections", async () => {
    const chunkSize = 512;
    const totalParts = MAX_CONCURRENT_READ_PARTS + 6;
    const content = new Uint8Array(chunkSize * totalParts).fill(97);
    const { runtime, client } = connect({
      "fs.read": (params) => {
        const offset = Number(params.offset ?? 0);
        const part = content.subarray(offset, offset + chunkSize);
        return {
          path: params.path,
          size: content.length,
          version: "v1",
          offset,
          eof: offset + part.length >= content.length,
          ...(offset === 0 ? { etag: "etag-v1", binary: false } : {}),
          dataB64: base64(part),
        };
      },
    });

    const controller = new AbortController();
    // Let part 0 resolve, then hold the pipelined window in flight.
    const origSend = runtime.send.bind(runtime);
    let sentCount = 0;
    runtime.send = (frame) => {
      sentCount++;
      if (sentCount >= 2) runtime.hold.add("fs.read");
      return origSend(frame);
    };

    const pending = readRemoteFile(client, "slow.txt", { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runtime.calls("fs.read")).toHaveLength(1 + MAX_CONCURRENT_READ_PARTS);

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // Flush held replies after abort: no additional chunks may be dispatched.
    for (const reply of runtime.held.splice(0)) reply();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runtime.calls("fs.read")).toHaveLength(1 + MAX_CONCURRENT_READ_PARTS);
    client.close();
  });

  it("rejects cleanly without hanging when the connection closes or transport drops mid-pipeline", async () => {
    const chunkSize = 512;
    const totalParts = MAX_CONCURRENT_READ_PARTS + 4;
    const content = new Uint8Array(chunkSize * totalParts).fill(99);
    const makeRead = (params: Record<string, unknown>) => {
      const offset = Number(params.offset ?? 0);
      const part = content.subarray(offset, offset + chunkSize);
      return {
        path: params.path,
        size: content.length,
        version: "v1",
        offset,
        eof: offset + part.length >= content.length,
        ...(offset === 0 ? { etag: "etag-v1", binary: false } : {}),
        dataB64: base64(part),
      };
    };

    // Case 1: client closes while a full pipelined window is in flight.
    {
      const { runtime, client } = connect({ "fs.read": makeRead });
      const origSend = runtime.send.bind(runtime);
      let sentCount = 0;
      runtime.send = (frame) => {
        sentCount++;
        if (sentCount >= 2) runtime.hold.add("fs.read");
        return origSend(frame);
      };

      const pending = readRemoteFile(client, "drop-close.bin");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(runtime.calls("fs.read")).toHaveLength(1 + MAX_CONCURRENT_READ_PARTS);
      client.close();
      await expect(pending).rejects.toThrow("Workspace connection closed");
      expect(runtime.calls("fs.read")).toHaveLength(1 + MAX_CONCURRENT_READ_PARTS);
    }

    // Case 2: transport.send returns false mid-pipeline (dropped socket).
    {
      const { runtime, client } = connect({ "fs.read": makeRead });
      const origSend = runtime.send.bind(runtime);
      let sentCount = 0;
      runtime.send = (frame) => {
        sentCount++;
        if (sentCount >= 4) return false;
        return origSend(frame);
      };

      await expect(readRemoteFile(client, "drop-send.bin")).rejects.toThrow(/unavailable/);
      expect(runtime.calls("fs.read").length).toBeLessThan(totalParts);
      client.close();
    }
  });

  it("falls back sequentially without leaving zero-filled holes when a server returns shorter chunks", async () => {
    const payload = new Uint8Array(2500).map((_, index) => 1 + (index % 250));
    const { client } = connect({
      "fs.read": (params) => {
        const offset = Number(params.offset ?? 0);
        // First chunk is 600 bytes; subsequent chunks vary (250 bytes, 175 bytes, etc.).
        const len = offset === 0 ? 600 : offset % 2 === 0 ? 250 : 175;
        const part = payload.subarray(offset, offset + len);
        return {
          path: params.path,
          size: payload.length,
          version: "v1",
          offset,
          eof: offset + part.length >= payload.length,
          ...(offset === 0 ? { etag: "etag-v1", binary: true } : {}),
          dataB64: base64(part),
        };
      },
    });

    const result = await readRemoteFile(client, "variable.bin");
    expect(result.bytes).toEqual(payload);
    // Explicitly assert no zero-filled holes (every payload byte is in 1..=250).
    expect(result.bytes.includes(0)).toBe(false);
    client.close();
  });
});
