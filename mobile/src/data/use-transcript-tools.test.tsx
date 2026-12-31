// @vitest-environment jsdom
import { act, createContext, memo, useContext, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";
import type { HostConnection } from "../transport/connection";
import { MEDIA_BLOCK_BYTES } from "./media-stream";
import { HostApi, type TurnCheckpointSummary } from "./host-api";
import {
  buildPromptMap,
  buildSideQuestionContext,
  buildTranscriptSearchHits,
  countPromptTurns,
  isSafeWorktreeRelativePath,
  latestPromptTurnSeq,
  TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE,
  useChatFind,
  useCloudMediaPreviewLoader,
  useMediaPreviewLoader,
  usePromptMap,
  useSideQuestion,
  useTurnCheckpoints,
  type ChatFindController,
  type MediaPreviewLoader,
  type MediaPreviewEntry,
  type SideQuestionController,
  type TurnCheckpointsController,
} from "./use-transcript-tools";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";

const mediaNative = vi.hoisted(() => ({
  enabled: false,
  create: vi.fn(async () => ({ id: "cloud", uri: "http://127.0.0.1:1234/cloud", fileUri: "file:///cache/cloud.mp4" })),
  write: vi.fn(async () => {}), complete: vi.fn(async () => {}), close: vi.fn(async () => {}),
  addListener: vi.fn((_event: string, _listener: (event: { id: string; offset: number }) => void) => ({ remove: vi.fn() })),
}));
vi.mock("../../modules/tx-media", () => ({ nativeMedia: () => mediaNative.enabled ? mediaNative : null }));
beforeEach(() => { mediaNative.enabled = false; });
vi.mock("./media-stream", async (original) => ({ ...await original<typeof import("./media-stream")>(), mediaCacheExists: vi.fn(async () => true) }));

vi.mock("expo-crypto", () => {
  let n = 0;
  return { randomUUID: () => `uuid-${++n}` };
});
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeEvent(seq: number, payload: Record<string, unknown>, extra: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id: `ev-${seq}`,
    sessionId: "s1",
    tabId: "t1",
    harness: "claude",
    seq,
    ts: `2026-12-11T10:0${seq}:00Z`,
    payload: payload as AgentEvent["payload"],
    ...extra,
  };
}

function makeApi(
  handler: (method: string, params?: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: () => () => {},
  } as unknown as HostConnection);
  return { api, request };
}

describe("PRO-631 pure transcript search, Prompt map, and path-confinement helpers", () => {
  const events: AgentEvent[] = [
    makeEvent(1, { type: "user_message", text: "Fix the auth Token bug", queued: false }),
    makeEvent(2, { type: "assistant_text", text: "Inspecting token refresh logic in auth.ts" }),
    makeEvent(3, { type: "tool_result", result: { text: "token expired at line 42", isError: false } }),
    makeEvent(4, { type: "turn_completed", status: "ok", authFailed: false }),
    makeEvent(5, { type: "user_message", text: "Now add unit tests for token rotation", queued: false }),
    makeEvent(6, { type: "turn_completed", status: "error", authFailed: false, detail: "Tool timed out" }),
  ];

  it("finds literal matches across prompt, assistant, and tool output with case & tool filters", () => {
    const allHits = buildTranscriptSearchHits(events, "token");
    expect(allHits.map((h) => [h.seq, h.kind, h.turnIndex])).toEqual([
      [1, "prompt", 0],
      [2, "assistant", 0],
      [3, "tool", 0],
      [5, "prompt", 1],
    ]);

    const caseSensitive = buildTranscriptSearchHits(events, "Token", { matchCase: true });
    expect(caseSensitive.map((h) => h.seq)).toEqual([1]);

    const noTools = buildTranscriptSearchHits(events, "token", { includeToolOutput: false });
    expect(noTools.map((h) => h.seq)).toEqual([1, 2, 5]);
  });

  it("builds Prompt map entries with status derivation and matched turn checkpoints", () => {
    const cp: TurnCheckpointSummary = {
      seq: 1,
      number: 1,
      reviewed: false,
      undone: false,
      restored: false,
      canRestoreUndo: false,
      fileCount: 2,
      files: [{ path: "src/auth.ts", status: "modified", additions: 10, deletions: 2 }],
      expiresIn: 4,
      unavailableReason: null,
    };
    const entries = buildPromptMap(events, { checkpoints: [cp] });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ number: 1, seq: 1, status: "idle", checkpoint: cp });
    expect(entries[1]).toMatchObject({ number: 2, seq: 5, status: "error", checkpoint: null });

    const runningEvents = [
      ...events,
      makeEvent(7, { type: "user_message", text: "Retry cleanly", queued: false }),
    ];
    expect(buildPromptMap(runningEvents, { isRunning: true })[2].status).toBe("running");
    expect(buildPromptMap(runningEvents, { hasPendingAsk: true })[2].status).toBe("pending");
  });

  it("builds bounded side-question context and validates worktree-relative media paths", () => {
    const ctx = buildSideQuestionContext(events, [], 80);
    expect(ctx).toBeDefined();
    expect(ctx!.length).toBeLessThanOrEqual(80);
    expect(ctx).toContain("User: Fix the auth Token bug");

    expect(isSafeWorktreeRelativePath("screenshots/home.png")).toBe(true);
    expect(isSafeWorktreeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeWorktreeRelativePath("../secret.png")).toBe(false);
    expect(isSafeWorktreeRelativePath("a/../../b.png")).toBe(false);
    expect(isSafeWorktreeRelativePath("C:\\Windows\\a.png")).toBe(false);
    expect(isSafeWorktreeRelativePath("")).toBe(false);
  });

  it("omits terminalx-status blocks from search hits and side-question context", () => {
    const withStatus: AgentEvent[] = [
      makeEvent(1, { type: "user_message", text: "Status check", queued: false }),
      makeEvent(2, {
        type: "assistant_text",
        text: "Still working on the server change.\n\n```terminalx-status\n{\"status\": \"blocked\", \"checks\": \"none\", \"summary\": \"Hidden status summary\"}\n```",
      }),
    ];
    expect(buildTranscriptSearchHits(withStatus, "blocked")).toEqual([]);
    expect(buildTranscriptSearchHits(withStatus, "server change")).toHaveLength(1);
    const ctx = buildSideQuestionContext(withStatus, [], 400);
    expect(ctx).toContain("Still working on the server change.");
    expect(ctx).not.toContain("terminalx-status");
    expect(ctx).not.toContain("Hidden status summary");
  });
});

describe("PRO-631 React hooks (ChatFind, SideQuestion, TurnCheckpoints, MediaPreview)", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("skips scanning while closed and navigates in-chat search hits cyclically once opened via useChatFind", async () => {
    const events = [
      makeEvent(1, { type: "user_message", text: "alpha beta alpha", queued: false }),
      makeEvent(2, { type: "assistant_text", text: "alpha reply" }),
    ];
    let latest!: ChatFindController;
    function Harness({ list }: { list: AgentEvent[] }) {
      latest = useChatFind(list);
      return null;
    }

    await act(async () => {
      root.render(<Harness list={events} />);
    });
    expect(latest.counterLabel).toBe("");

    // While closed, even a non-empty query must skip scanning `events`.
    await act(async () => {
      latest.setQuery("alpha");
    });
    expect(latest.hits).toEqual([]);
    expect(latest.counterLabel).toBe("");

    // Streaming updates while closed keep skipping work.
    const streamed = [...events, makeEvent(3, { type: "assistant_text", text: "more alpha" })];
    await act(async () => {
      root.render(<Harness list={streamed} />);
    });
    expect(latest.hits).toEqual([]);

    // Opening Find immediately computes exact hits for the current transcript.
    await act(async () => {
      latest.setOpen(true);
    });
    expect(latest.hits).toHaveLength(4);
    expect(latest.counterLabel).toBe("1 / 4");

    await act(async () => latest.next());
    expect(latest.counterLabel).toBe("2 / 4");
    await act(async () => latest.next());
    expect(latest.counterLabel).toBe("3 / 4");
    await act(async () => latest.next());
    expect(latest.counterLabel).toBe("4 / 4");
    await act(async () => latest.next());
    expect(latest.counterLabel).toBe("1 / 4");
    await act(async () => latest.prev());
    expect(latest.counterLabel).toBe("4 / 4");
  });

  it("skips scanning in usePromptMap while closed and computes exact entries immediately upon opening", async () => {
    const events = [
      makeEvent(1, { type: "user_message", text: "First prompt", queued: false }),
      makeEvent(2, { type: "assistant_text", text: "Working on it" }),
      makeEvent(3, { type: "turn_completed", status: "ok", authFailed: false }),
      makeEvent(4, { type: "user_message", text: "Second prompt", queued: false }),
    ];
    let latest!: ReturnType<typeof usePromptMap>;
    function Harness({ list, open }: { list: AgentEvent[]; open: boolean }) {
      latest = usePromptMap(list, { open, isRunning: true });
      return null;
    }

    await act(async () => {
      root.render(<Harness list={events} open={false} />);
    });
    const closedResult = latest;
    expect(closedResult.entries).toEqual([]);
    expect(closedResult.count).toBe(0);
    expect(closedResult.hasMap).toBe(false);

    // Streaming updates while closed keep the exact same idle object reference.
    const nextEvents = [...events, makeEvent(5, { type: "assistant_text", text: "streaming chunk" })];
    await act(async () => {
      root.render(<Harness list={nextEvents} open={false} />);
    });
    expect(latest).toBe(closedResult);
    expect(countPromptTurns(nextEvents)).toBe(2);
    expect(latestPromptTurnSeq(nextEvents)).toBe(4);

    // Opening immediately computes the full Prompt map matching `buildPromptMap`.
    await act(async () => {
      root.render(<Harness list={nextEvents} open={true} />);
    });
    expect(latest.count).toBe(2);
    expect(latest.hasMap).toBe(true);
    expect(latest.entries).toEqual(buildPromptMap(nextEvents, { isRunning: true }));
  });

  it("runs ephemeral SideQuestion ask/cancel without mutating main events and enforces Driver scope", async () => {
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { transcriptTools: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "sideQuestion.ask") {
        return {
          ok: true,
          value: {
            requestId: params?.requestId ?? "sq-1",
            answer: "It retries 3 times with exponential backoff.",
            harness: "claude",
            model: "claude-haiku",
            durationMs: 420,
          },
        };
      }
      if (method === "sideQuestion.cancel") return { ok: true, value: { requestId: params?.requestId, cancelled: true } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    const mainEvents = [makeEvent(1, { type: "user_message", text: "Check retries", queued: false })];
    let latest!: SideQuestionController;
    function Harness({ scope }: { scope?: "driver" | "viewer" }) {
      latest = useSideQuestion(api, "s1", "t1", { events: mainEvents, deviceScope: scope });
      return null;
    }

    await act(async () => {
      root.render(<Harness scope="viewer" />);
    });
    await act(async () => {
      expect(await latest.ask("How many retries?")).toEqual({
        ok: false,
        message: TRANSCRIPT_TOOLS_FORBIDDEN_MESSAGE,
        code: "forbidden",
      });
    });

    await act(async () => {
      root.render(<Harness scope="driver" />);
    });
    await act(async () => {
      const res = await latest.ask("How many retries?");
      expect(res.ok).toBe(true);
    });
    expect(latest.status).toBe("answered");
    expect(latest.messages).toHaveLength(2);
    expect(mainEvents).toHaveLength(1); // Main transcript completely untouched!
    // Never sends `cwd` over Phone RPC.
    const askCall = request.mock.calls.find(([m]) => m === "sideQuestion.ask");
    expect(askCall?.[1]).not.toHaveProperty("cwd");
  });

  it("loads checkpoints and runs keep, undo (overlap + confirm), restore, previewReset, resetChat, and fork", async () => {
    const checkpoint: TurnCheckpointSummary = {
      seq: 1,
      number: 1,
      reviewed: false,
      undone: false,
      restored: false,
      canRestoreUndo: false,
      fileCount: 1,
      files: [{ path: "src/app.ts", status: "modified", additions: 5, deletions: 1 }],
      expiresIn: 5,
      unavailableReason: null,
    };
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { transcriptTools: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "session.checkpoints") return { ok: true, value: { checkpoints: [checkpoint] } };
      if (method === "session.keepTurn") return { ok: true, value: { sessionId: "s1", tabId: "t1", seq: 1, reviewed: true } };
      if (method === "session.undoTurn") {
        return params?.confirmed === "tok-1"
          ? { ok: true, value: { overlap: [], token: "tok-1", undone: true, canRestoreUndo: true } }
          : { ok: true, value: { overlap: ["src/app.ts"], token: "tok-1", undone: false, canRestoreUndo: false } };
      }
      if (method === "session.restoreUndo") return { ok: true, value: { overlap: [], token: "tok-2", restored: true } };
      if (method === "session.previewReset") {
        return {
          ok: true,
          value: {
            canRevertFiles: true,
            unavailableReason: null,
            files: [{ path: "src/app.ts", status: "modified", additions: 5, deletions: 1 }],
            overlap: [],
            overlapToken: null,
            isRunning: false,
            rewindStrategy: "nativeJsonl",
          },
        };
      }
      if (method === "session.resetChat") return { ok: true, value: { reset: true, warning: null } };
      if (method === "session.fork") return { ok: true, value: { sessionId: "s1", tabId: "t-fork", title: "Forked", into: "tab", note: null } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    const onTranscriptMutated = vi.fn();
    let latest!: TurnCheckpointsController;
    function Harness() {
      latest = useTurnCheckpoints(api, "s1", "t1", { onTranscriptMutated });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.checkpoints).toHaveLength(1);
    expect(latest.checkpointsBySeq.get(1)?.fileCount).toBe(1);

    await act(async () => {
      expect(await latest.keepTurn(1)).toEqual({ done: true });
    });
    expect(latest.checkpointsBySeq.get(1)?.reviewed).toBe(true);

    await act(async () => {
      const firstUndo = await latest.undoTurn(1);
      expect(firstUndo).toEqual({ ok: true, overlap: ["src/app.ts"], token: "tok-1", undone: false, canRestoreUndo: false });
      const confirmedUndo = await latest.undoTurn(1, "tok-1");
      expect(confirmedUndo).toEqual({ ok: true, overlap: [], token: "tok-1", undone: true, canRestoreUndo: true });
      expect(await latest.restoreUndo(1)).toEqual({ ok: true, overlap: [], token: "tok-2", restored: true });
      expect((await latest.previewReset(1, "afterTurn")).ok).toBe(true);
      expect(await latest.resetChat({ endSeq: 1, boundary: "afterTurn", resetFiles: true })).toEqual({ done: true, reset: true, warning: null });
      expect(await latest.fork("tab", 1)).toEqual({ done: true, sessionId: "s1", tabId: "t-fork", title: "Forked", into: "tab", note: null });
    });

    expect(onTranscriptMutated).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("session.fork", { sessionId: "s1", tabId: "t1", into: "tab", atSeq: 1 });
  });

  it("lazily loads and caches session.mediaPreview with path-confinement and wire-limit guards", async () => {
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { transcriptTools: 1 } };
      if (method === "session.mediaPreview") {
        if (params?.path === "huge.png") {
          return { ok: false, refusal: { code: "too_large", message: "Image exceeds 5 MiB wire limit." } };
        }
        if (params?.path === "missing.png") {
          return { ok: false, refusal: { code: "not_found", message: "Media file not found." } };
        }
        if (params?.path === "demo.mp4") {
          return { ok: true, value: { path: "demo.mp4", mediaType: "video/mp4", sizeBytes: 18 * 1024 * 1024, data: "AAAA" } };
        }
        return { ok: true, value: { path: params?.path, mediaType: "image/png", sizeBytes: 1200, data: "iVBORw0KGgo=" } };
      }
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: MediaPreviewLoader;
    function Harness() {
      latest = useMediaPreviewLoader(api, "s1");
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // Rejects path traversal locally without hitting RPC.
    await act(async () => {
      const bad = await latest.load("../secret.png");
      expect(bad.status).toBe("forbidden");
    });
    expect(request).not.toHaveBeenCalledWith("session.mediaPreview", expect.anything());

    // Loads & caches valid image.
    await act(async () => {
      const first = await latest.load("charts/perf.png");
      expect(first).toEqual({
        status: "loaded",
        path: "charts/perf.png",
        mediaType: "image/png",
        sizeBytes: 1200,
        uri: "data:image/png;base64,iVBORw0KGgo=",
      });
    });
    await act(async () => {
      await latest.load("charts/perf.png"); // cached hit
    });
    expect(request.mock.calls.filter(([m]) => m === "session.mediaPreview")).toHaveLength(1);

    // Large media (> 5 MiB) loads cleanly without any client-side size cap.
    await act(async () => {
      const large = await latest.load("demo.mp4");
      expect(large).toEqual({
        status: "loaded",
        path: "demo.mp4",
        mediaType: "video/mp4",
        sizeBytes: 18 * 1024 * 1024,
        uri: "data:video/mp4;base64,AAAA",
      });
    });

    // Oversized host refusal still maps cleanly to "oversized" fallback state (e.g. older hosts).
    await act(async () => {
      const big = await latest.load("huge.png");
      expect(big).toEqual({ status: "oversized", message: "Image exceeds 5 MiB wire limit." });
    });

    // Not-found refusals preserve `code: "not_found"` so chat thumbnails can suppress dead cards.
    await act(async () => {
      const missing = await latest.load("missing.png");
      expect(missing).toEqual({ status: "error", message: "Media file not found.", code: "not_found" });
    });

    // Documents and opaque chat-media tokens automatically request allowDocuments: true.
    await act(async () => {
      const doc = await latest.load("docs/report.pdf");
      expect(doc.status).toBe("loaded");
      const token = await latest.load("chat-media:t1:4:0");
      expect(token.status).toBe("loaded");
    });
    expect(request).toHaveBeenCalledWith("session.mediaPreview", {
      sessionId: "s1",
      path: "docs/report.pdf",
      allowDocuments: true,
    });
    expect(request).toHaveBeenCalledWith("session.mediaPreview", {
      sessionId: "s1",
      path: "chat-media:t1:4:0",
      allowDocuments: true,
    });
  });

  it("keeps streaming progress playable, cancels incomplete media, and reuses the completed file", async () => {
    mediaNative.enabled = true;
    const block = MEDIA_BLOCK_BYTES;
    let release!: () => void;
    let gate = new Promise<void>((resolve) => { release = resolve; });
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { transcriptTools: 1 } };
      const offset = Number(params?.offset ?? 0);
      if (offset > 0) await gate;
      return { ok: true, value: { path: "clip.mp4", mediaType: "video/mp4", sizeBytes: block * 2,
        data: Buffer.alloc(block).toString("base64"), offset, nextOffset: offset + block, hasMore: offset === 0 } };
    });
    let latest!: MediaPreviewLoader;
    function Harness() { latest = useMediaPreviewLoader(api, "s1"); return null; }
    await act(async () => root.render(<Harness />));
    let pending!: Promise<MediaPreviewEntry>;
    await act(async () => { pending = latest.load("clip.mp4"); await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(latest.get("clip.mp4")).toMatchObject({ status: "loaded", downloading: true, uri: "http://127.0.0.1:1234/cloud" });
    await act(async () => { latest.cancel?.("clip.mp4"); release(); await pending; });
    expect(latest.get("clip.mp4").status).toBe("idle");
    expect(mediaNative.close).toHaveBeenCalledWith("cloud", true);
    gate = Promise.resolve();
    await act(async () => { await latest.load("clip.mp4"); });
    expect(latest.get("clip.mp4")).toMatchObject({ status: "loaded", downloading: false, uri: "file:///cache/cloud.mp4" });
    const requests = request.mock.calls.length;
    await act(async () => { await latest.load("clip.mp4"); });
    expect(request).toHaveBeenCalledTimes(requests);
  });

  it("opens cloud media before EOF, pins its version, prioritizes a tail seek, and replays the completed cache", async () => {
    mediaNative.enabled = true;
    const block = MEDIA_BLOCK_BYTES;
    const offsets: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
      expect(method).toBe("fs.read");
      expect(params.path).toBe("out/trailer.mp4");
      expect(params.mediaRange).toBe(true);
      expect(params.length).toBeLessThanOrEqual(block);
      const offset = Number(params.offset ?? 0);
      offsets.push(offset);
      if (offset > 0) { expect(params.version).toBe("stable-v1"); await gate; }
      return { path: "out/trailer.mp4", offset, size: block * 5, version: "stable-v1", mediaType: "video/mp4",
        dataB64: Buffer.alloc(block, offset / block).toString("base64"), eof: offset + block === block * 5 };
    });
    const client = { call } as unknown as WorkspaceRpcClient;
    let latest!: MediaPreviewLoader;
    function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
    await act(async () => root.render(<Harness />));
    const completedBefore = mediaNative.complete.mock.calls.length;
    let pending!: Promise<MediaPreviewEntry>;
    await act(async () => { pending = latest.load("/workspace/out/trailer.mp4"); await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(latest.get("/workspace/out/trailer.mp4")).toMatchObject({ status: "loaded", downloading: true, uri: "http://127.0.0.1:1234/cloud" });
    expect(mediaNative.complete).toHaveBeenCalledTimes(completedBefore);
    const notifyRange = mediaNative.addListener.mock.calls.at(-1)![1];
    notifyRange({ id: "cloud", offset: block * 4 });
    await act(async () => { release(); await pending; });
    expect(offsets).toEqual([0, block, block * 4, block * 2, block * 3]);
    expect(latest.get("/workspace/out/trailer.mp4")).toMatchObject({ status: "loaded", downloading: false, loadedBytes: block * 5, uri: "file:///cache/cloud.mp4" });
    await act(async () => { await latest.load("/workspace/out/trailer.mp4"); });
    expect(call).toHaveBeenCalledTimes(5);
  });

  it("preserves the cloud host size refusal without advertising a playable source", async () => {
    mediaNative.enabled = true;
    const call = vi.fn(async () => { throw Object.assign(new Error("Files over 33554432 bytes cannot be read remotely"), { code: "too_large" }); });
    const client = { call } as unknown as WorkspaceRpcClient;
    let latest!: MediaPreviewLoader;
    function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
    await act(async () => root.render(<Harness />));
    const createdBefore = mediaNative.create.mock.calls.length;
    await act(async () => { await latest.load("out/large.mp4"); });
    expect(latest.get("out/large.mp4")).toMatchObject({ status: "oversized", message: expect.stringContaining("33554432") });
    expect(mediaNative.create).toHaveBeenCalledTimes(createdBefore);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("requires a native build for cloud video instead of assembling it in JS", async () => {
    mediaNative.enabled = false;
    const call = vi.fn();
    const client = { call } as unknown as WorkspaceRpcClient;
    let latest!: MediaPreviewLoader;
    function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
    await act(async () => root.render(<Harness />));
    await act(async () => { await latest.load("out/clip.mp4"); });
    expect(latest.get("out/clip.mp4")).toMatchObject({ status: "error", message: expect.stringContaining("updated TerminalX app build") });
    expect(call).not.toHaveBeenCalled();
  });

  it("streams images, videos, and documents for cloud workspaces via useCloudMediaPreviewLoader", async () => {
    mediaNative.enabled = true;
    const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "fs.read" && params.path === "out/demo.mp4") {
        return {
          path: "out/demo.mp4",
          size: 3,
          version: "v1",
          offset: 0,
          eof: true,
          binary: true,
          mediaType: "video/mp4",
          dataB64: "QUJD",
        };
      }
      if (method === "fs.read" && params.path === "docs/summary.md") {
        return {
          path: "docs/summary.md",
          size: 5,
          version: "v1",
          offset: 0,
          eof: true,
          binary: false,
          text: "# Hi!",
        };
      }
      throw Object.assign(new Error("Not found"), { code: "not_found" });
    });
    const client = { call } as unknown as WorkspaceRpcClient;
    const session = {
      client,
      subscribe: () => () => {},
      getSnapshot: () => ({ connection: { state: "connected" }, capabilities: { hasFiles: true } }),
    };

    let latest!: MediaPreviewLoader;
    function Harness() {
      latest = useCloudMediaPreviewLoader(session, client);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.supported).toBe(true);

    await act(async () => {
      const bad = await latest.load("../secret.png");
      expect(bad.status).toBe("forbidden");
      const video = await latest.load("out/demo.mp4");
      expect(video).toMatchObject({
        status: "loaded",
        path: "out/demo.mp4",
        mediaType: "video/mp4",
        sizeBytes: 3,
        uri: "file:///cache/cloud.mp4",
        downloading: false,
      });
      const doc = await latest.load("docs/summary.md");
      expect(doc).toEqual({
        status: "loaded",
        path: "docs/summary.md",
        mediaType: "text/markdown",
        sizeBytes: 5,
        uri: `data:text/markdown;base64,${Buffer.from("# Hi!", "utf8").toString("base64")}`,
      });
    });
    expect(call).toHaveBeenCalledTimes(2);
  });


  it("requests streaming mode for a cloud video above the editor limit and cancels without fetching the rest", async () => {
    mediaNative.enabled = true;
    const block = MEDIA_BLOCK_BYTES;
    const size = 64 * 1024 * 1024;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const call = vi.fn(async (_method: string, params: Record<string, unknown>) => {
      expect(params.mediaRange).toBe(true);
      expect(params.length).toBeLessThanOrEqual(block);
      const offset = Number(params.offset ?? 0);
      if (offset > 0) await gate;
      return { offset, size, version: "large-v1", mediaType: "video/mp4", dataB64: Buffer.alloc(block).toString("base64") };
    });
    let latest!: MediaPreviewLoader;
    const client = { call } as unknown as WorkspaceRpcClient;
    function Harness() { latest = useCloudMediaPreviewLoader(null, client); return null; }
    await act(async () => root.render(<Harness />));
    let pending!: Promise<MediaPreviewEntry>;
    await act(async () => { pending = latest.load("long.mp4"); await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(latest.get("long.mp4")).toMatchObject({ status: "loaded", downloading: true, sizeBytes: size });
    await act(async () => { latest.cancel?.("long.mp4"); release(); await pending; });
    expect(latest.get("long.mp4").status).toBe("idle");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("returns referentially stable loaders across streaming ticks so React.memo transcript rows skip re-renders", async () => {
    const LoaderCtx = createContext<{ loader: MediaPreviewLoader } | null>(null);
    let finalizedRenders = 0;
    let activeRenders = 0;

    const FinalizedRow = memo(function FinalizedRow({ text }: { text: string }) {
      const ctx = useContext(LoaderCtx);
      finalizedRenders += 1;
      return <span>{text}:{ctx?.loader.supported ? "1" : "0"}</span>;
    });
    const ActiveRow = memo(function ActiveRow({ text }: { text: string }) {
      const ctx = useContext(LoaderCtx);
      activeRenders += 1;
      return <span>{text}:{ctx?.loader.supported ? "1" : "0"}</span>;
    });

    const pairedSnapshots: MediaPreviewLoader[] = [];
    const cloudSnapshots: MediaPreviewLoader[] = [];
    const client = { call: vi.fn() } as unknown as WorkspaceRpcClient;

    function PairedHarness({ tick }: { tick: number }) {
      const loader = useMediaPreviewLoader(null, "s1");
      pairedSnapshots.push(loader);
      const value = useMemo(() => ({ loader }), [loader]);
      return (
        <LoaderCtx.Provider value={value}>
          <FinalizedRow text="committed" />
          <ActiveRow text={`stream-${tick}`} />
        </LoaderCtx.Provider>
      );
    }

    function CloudHarness({ tick }: { tick: number }) {
      const loader = useCloudMediaPreviewLoader(null, client);
      cloudSnapshots.push(loader);
      const value = useMemo(() => ({ loader }), [loader]);
      return (
        <LoaderCtx.Provider value={value}>
          <FinalizedRow text="committed" />
          <ActiveRow text={`stream-${tick}`} />
        </LoaderCtx.Provider>
      );
    }

    await act(async () => root.render(<PairedHarness tick={0} />));
    finalizedRenders = 0;
    activeRenders = 0;
    for (let tick = 1; tick <= 10; tick += 1) {
      await act(async () => root.render(<PairedHarness tick={tick} />));
    }
    expect(pairedSnapshots.every((snap) => snap === pairedSnapshots[0])).toBe(true);
    expect(finalizedRenders).toBe(0);
    expect(activeRenders).toBe(10);

    await act(async () => root.render(<CloudHarness tick={0} />));
    finalizedRenders = 0;
    activeRenders = 0;
    for (let tick = 1; tick <= 10; tick += 1) {
      await act(async () => root.render(<CloudHarness tick={tick} />));
    }
    expect(cloudSnapshots.every((snap) => snap === cloudSnapshots[0])).toBe(true);
    expect(finalizedRenders).toBe(0);
    expect(activeRenders).toBe(10);
  });
});
