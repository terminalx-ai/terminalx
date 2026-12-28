import { Buffer } from "buffer";
import { describe, expect, it, vi } from "vitest";
import { HostRefusal } from "./host-refusal";
import {
  runResumableUpload,
  type ChunkReader,
  type ResumableUploadApi,
  type ResumableUploadItem,
  type ResumableUploadSource,
} from "./resumable-uploader";

function makeInMemoryReader(bytes: Uint8Array): ChunkReader {
  return {
    totalBytes: bytes.byteLength,
    async readBase64(offset: number, length: number) {
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
      return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("base64");
    },
    close() {},
  };
}

function makeFakeHost(chunkBytes = 256 * 1024) {
  const store = new Map<string, { totalBytes: number; name: string; mediaType: string; buf: Buffer; received: number; finalized: boolean }>();
  const api: ResumableUploadApi = {
    attachmentUploadInit: vi.fn(async ({ uploadId, name, mediaType, totalBytes }) => {
      const id = uploadId ?? "up-generated-1";
      const existing = store.get(id);
      if (existing && existing.totalBytes === totalBytes) {
        return {
          uploadId: id,
          receivedBytes: existing.received,
          totalBytes,
          chunkBytes,
          alreadyComplete: existing.finalized,
        };
      }
      store.set(id, { totalBytes, name, mediaType, buf: Buffer.alloc(totalBytes), received: 0, finalized: false });
      return { uploadId: id, receivedBytes: 0, totalBytes, chunkBytes, alreadyComplete: false };
    }),
    attachmentUploadChunk: vi.fn(async ({ uploadId, offset, data }) => {
      const rec = store.get(uploadId);
      if (!rec) throw new HostRefusal("upload not found", "not_found");
      const raw = Buffer.from(data, "base64");
      if (offset + raw.length <= rec.received) {
        return { uploadId, receivedBytes: rec.received, totalBytes: rec.totalBytes, complete: rec.received === rec.totalBytes };
      }
      if (offset > rec.received) {
        throw new HostRefusal("offset ahead", "invalid_params", { receivedBytes: rec.received });
      }
      const skip = rec.received - offset;
      raw.copy(rec.buf, rec.received, skip);
      rec.received += raw.length - skip;
      return { uploadId, receivedBytes: rec.received, totalBytes: rec.totalBytes, complete: rec.received === rec.totalBytes };
    }),
    attachmentUploadFinish: vi.fn(async ({ uploadId }) => {
      const rec = store.get(uploadId);
      if (!rec) throw new HostRefusal("upload not found", "not_found");
      if (rec.received !== rec.totalBytes) {
        throw new HostRefusal("incomplete", "invalid_params", { receivedBytes: rec.received });
      }
      rec.finalized = true;
      return { uploadId, name: rec.name, mediaType: rec.mediaType, sizeBytes: rec.totalBytes };
    }),
    attachmentUploadCancel: vi.fn(async ({ uploadId }) => {
      store.delete(uploadId);
      return { cancelled: true };
    }),
    awaitConnected: vi.fn(async () => true),
  };
  return { api, store };
}

function makeItem(totalBytes: number, uploadId = "up-video-12345"): { item: ResumableUploadItem; source: ResumableUploadSource } {
  return {
    item: {
      id: "att-1",
      uploadId,
      uri: "file:///tmp/big-video.mp4",
      name: "big-video.mp4",
      mediaType: "video/mp4",
      totalBytes,
      uploadedBytes: 0,
      status: "queued",
      error: null,
      ref: null,
    },
    source: {
      id: "att-1",
      uri: "file:///tmp/big-video.mp4",
      name: "big-video.mp4",
      mediaType: "video/mp4",
      size: totalBytes,
    },
  };
}

describe("runResumableUpload", () => {
  it("uploads a video larger than 5 MB in chunks without hitting any 5 MB limit", async () => {
    const size = 6 * 1024 * 1024 + 321;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i++) payload[i] = (i * 17) & 0xff;
    const { api, store } = makeFakeHost(512 * 1024);
    const { item, source } = makeItem(size);
    const updates: Partial<ResumableUploadItem>[] = [];

    const finalItem = await runResumableUpload({
      api,
      sessionId: "sess-1",
      item,
      source,
      isConnected: () => true,
      isPaused: () => false,
      isCancelled: () => false,
      onUpdate: (patch) => updates.push(patch),
      openReader: async () => makeInMemoryReader(payload),
      sleep: async () => undefined,
    });

    expect(finalItem.status).toBe("completed");
    expect(finalItem.uploadedBytes).toBe(size);
    expect(finalItem.ref).toEqual({
      uploadId: "up-video-12345",
      name: "big-video.mp4",
      mediaType: "video/mp4",
    });
    const stored = store.get("up-video-12345")!;
    expect(stored.finalized).toBe(true);
    expect(Buffer.compare(stored.buf, Buffer.from(payload))).toBe(0);
  });

  it("pauses cleanly mid-upload and resumes from the exact server-confirmed offset", async () => {
    const size = 1024 * 1024;
    const payload = new Uint8Array(size).fill(0x5a);
    const { api, store } = makeFakeHost(256 * 1024);
    const { item, source } = makeItem(size, "up-pause-0001");

    let paused = false;
    let chunksSent = 0;
    const origChunk = api.attachmentUploadChunk;
    api.attachmentUploadChunk = vi.fn(async (params) => {
      const res = await origChunk(params);
      chunksSent += 1;
      if (chunksSent === 2) paused = true;
      return res;
    });

    const pausedItem = await runResumableUpload({
      api,
      sessionId: "sess-1",
      item,
      source,
      isConnected: () => true,
      isPaused: () => paused,
      isCancelled: () => false,
      onUpdate: () => undefined,
      openReader: async () => makeInMemoryReader(payload),
      sleep: async () => undefined,
    });

    expect(pausedItem.status).toBe("paused");
    expect(pausedItem.uploadedBytes).toBe(512 * 1024);
    expect(store.get("up-pause-0001")!.received).toBe(512 * 1024);

    // Resume: must start from offset 512 KiB and only send the remaining 2 chunks.
    paused = false;
    (api.attachmentUploadChunk as ReturnType<typeof vi.fn>).mockClear();
    const completed = await runResumableUpload({
      api,
      sessionId: "sess-1",
      item: pausedItem,
      source,
      isConnected: () => true,
      isPaused: () => false,
      isCancelled: () => false,
      onUpdate: () => undefined,
      openReader: async () => makeInMemoryReader(payload),
      sleep: async () => undefined,
    });

    expect(completed.status).toBe("completed");
    expect(completed.uploadedBytes).toBe(size);
    expect(api.attachmentUploadChunk).toHaveBeenCalledTimes(2);
    expect((api.attachmentUploadChunk as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.offset).toBe(512 * 1024);
  });

  it("survives an internet disconnect mid-upload, enters waiting_reconnect, and resumes automatically on reconnect", async () => {
    const size = 1024 * 1024;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i++) payload[i] = i & 0xff;
    const { api, store } = makeFakeHost(256 * 1024);
    const { item, source } = makeItem(size, "up-disconnect-0002");

    let connected = true;
    let droppedOnce = false;
    const origChunk = api.attachmentUploadChunk;
    api.attachmentUploadChunk = vi.fn(async (params) => {
      if (!droppedOnce && params.offset === 512 * 1024) {
        droppedOnce = true;
        connected = false;
        throw new Error("relay_outer_1006");
      }
      return origChunk(params);
    });
    api.awaitConnected = vi.fn(async () => {
      connected = true;
      return true;
    });

    const statuses: string[] = [];
    const finalItem = await runResumableUpload({
      api,
      sessionId: "sess-1",
      item,
      source,
      isConnected: () => connected,
      isPaused: () => false,
      isCancelled: () => false,
      onUpdate: (patch) => {
        if (patch.status) statuses.push(patch.status);
      },
      openReader: async () => makeInMemoryReader(payload),
      sleep: async () => undefined,
    });

    expect(statuses).toContain("waiting_reconnect");
    expect(api.awaitConnected).toHaveBeenCalled();
    expect(api.attachmentUploadInit).toHaveBeenCalledTimes(2);
    expect(finalItem.status).toBe("completed");
    expect(Buffer.compare(store.get("up-disconnect-0002")!.buf, Buffer.from(payload))).toBe(0);
  });

  it("fails cleanly instead of spinning forever when readBase64 returns an empty chunk before EOF", async () => {
    const { api } = makeFakeHost(256 * 1024);
    const { item, source } = makeItem(512 * 1024, "up-empty-read-0003");

    const finalItem = await runResumableUpload({
      api,
      sessionId: "sess-1",
      item,
      source,
      isConnected: () => true,
      isPaused: () => false,
      isCancelled: () => false,
      onUpdate: () => undefined,
      openReader: async () => ({
        totalBytes: 512 * 1024,
        async readBase64() {
          return "";
        },
        close() {},
      }),
      sleep: async () => undefined,
    });

    expect(finalItem.status).toBe("failed");
    expect(finalItem.error).toContain("Could not read");
    expect(api.attachmentUploadChunk).not.toHaveBeenCalled();
  });

  it("rewinds and resumes when the host returns receivedBytes in HostRefusal.data", async () => {
    const size = 512 * 1024;
    const payload = new Uint8Array(size).fill(0x33);
    const { api, store } = makeFakeHost(256 * 1024);
    const { item, source } = makeItem(size, "up-rewind-0004");

    // Simulate host refusing chunk 1 with an offset mismatch carrying authoritative `receivedBytes: 0`.
    let injectedMismatch = false;
    const origChunk = api.attachmentUploadChunk;
    api.attachmentUploadChunk = vi.fn(async (params) => {
      if (!injectedMismatch && params.offset === 0) {
        injectedMismatch = true;
        throw new HostRefusal("upload offset ahead of received bytes", "invalid_params", { receivedBytes: 0 });
      }
      return origChunk(params);
    });

    const finalItem = await runResumableUpload({
      api,
      sessionId: "sess-1",
      item,
      source,
      isConnected: () => true,
      isPaused: () => false,
      isCancelled: () => false,
      onUpdate: () => undefined,
      openReader: async () => makeInMemoryReader(payload),
      sleep: async () => undefined,
    });

    expect(finalItem.status).toBe("completed");
    expect(store.get("up-rewind-0004")!.finalized).toBe(true);
  });
});
