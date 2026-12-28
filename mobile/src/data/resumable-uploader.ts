/**
 * Streaming, pause/resume, disconnect-surviving attachment uploader for mobile.
 *
 * - Reads chunks sequentially from local `file://` URIs via `expo-file-system`
 *   random-access `File.open()` (`offset` + `readBytes`) so even 500 MB videos
 *   never load into JS memory as one giant base64 string.
 * - Survives manual pause/resume, transient chunk errors, and full internet
 *   disconnections by keeping a stable `uploadId`, pausing into
 *   `waiting_reconnect` when the connection drops, reconciling the host's
 *   authoritative `receivedBytes` via `attachments.uploadInit` on reconnect,
 *   and continuing from the exact byte written on disk.
 * - Removes the legacy 5 MB mobile attachment ceiling.
 */
import { Buffer } from "buffer";
import { useCallback, useEffect, useRef, useState } from "react";
import * as Crypto from "expo-crypto";
import type {
  AttachmentUploadChunkResult,
  AttachmentUploadFinishResult,
  AttachmentUploadInitResult,
  UploadedAttachmentRef,
} from "./host-api";
import { HostRefusal } from "./host-refusal";
import { connectionProblem, isTransportError } from "../transport/connection-errors";

export type ResumableUploadStatus =
  | "queued"
  | "uploading"
  | "paused"
  | "waiting_reconnect"
  | "finalizing"
  | "completed"
  | "failed"
  | "cancelled";

export interface ResumableUploadSource {
  id: string;
  uri: string;
  name: string;
  mediaType: string;
  size: number;
  /** Optional pre-loaded base64 payload (e.g. clipboard images or test fixtures). */
  base64?: string | null;
}

export interface ResumableUploadItem {
  id: string;
  uploadId: string;
  uri: string;
  name: string;
  mediaType: string;
  totalBytes: number;
  uploadedBytes: number;
  status: ResumableUploadStatus;
  error: string | null;
  /** Finalized reference sent inside `session.send.uploadedAttachments`. */
  ref: UploadedAttachmentRef | null;
}

export interface ResumableUploadApi {
  attachmentUploadInit(params: {
    sessionId: string;
    uploadId?: string;
    name: string;
    mediaType: string;
    totalBytes: number;
  }): Promise<AttachmentUploadInitResult>;
  attachmentUploadChunk(params: {
    sessionId: string;
    uploadId: string;
    offset: number;
    data: string;
  }): Promise<AttachmentUploadChunkResult>;
  attachmentUploadFinish(params: {
    sessionId: string;
    uploadId: string;
  }): Promise<AttachmentUploadFinishResult>;
  attachmentUploadCancel(params: {
    sessionId: string;
    uploadId: string;
  }): Promise<{ cancelled: boolean }>;
  awaitConnected?(milliseconds?: number): Promise<boolean>;
}

export interface ChunkReader {
  totalBytes: number;
  readBase64(offset: number, length: number): Promise<string>;
  close(): void;
}

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const MAX_TRANSIENT_RETRIES = 5;
const RECONNECT_WAIT_MS = 25_000;

function makeUploadId(): string {
  try {
    return `up-${Crypto.randomUUID().replace(/[^A-Za-z0-9_-]/g, "")}`;
  } catch {
    return `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}

function isDisconnectLikeError(error: unknown): boolean {
  if (error instanceof HostRefusal) return false;
  if (connectionProblem(error) !== null || isTransportError(error)) return true;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /disconnect|unavailable|timed out|timeout|network|socket|relay_outer|closed|offline/i.test(msg);
}

function extractServerReceivedBytes(error: unknown): number | null {
  if (!(error instanceof HostRefusal)) return null;
  const data = error.data as { receivedBytes?: unknown } | undefined;
  if (typeof data?.receivedBytes === "number" && Number.isFinite(data.receivedBytes) && data.receivedBytes >= 0) {
    return data.receivedBytes;
  }
  return null;
}

export async function openUploadChunkReader(source: ResumableUploadSource): Promise<ChunkReader> {
  if (source.base64) {
    const clean = source.base64.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
    const raw = Buffer.from(clean, "base64");
    return {
      totalBytes: raw.byteLength,
      async readBase64(offset: number, length: number) {
        return raw.subarray(offset, Math.min(raw.byteLength, offset + length)).toString("base64");
      },
      close() {},
    };
  }

  const fsMod = (await import("expo-file-system")) as {
    FileMode?: { ReadOnly?: unknown };
    File?: new (uri: string) => {
      size?: number;
      open?: (mode?: unknown) => {
        size?: number | null;
        offset?: number | null;
        readBytes?: (length: number) => Uint8Array | Promise<Uint8Array>;
        close?: () => void;
      };
      base64?: () => Promise<string>;
    };
  };

  if (fsMod.File) {
    const file = new fsMod.File(source.uri);
    if (typeof file.open === "function") {
      try {
        // Open read-only so iOS Photos / iCloud / read-only picked files succeed.
        const handle = fsMod.FileMode?.ReadOnly !== undefined
          ? file.open(fsMod.FileMode.ReadOnly)
          : file.open();
        if (handle && typeof handle.readBytes === "function") {
          const knownSize =
            (typeof handle.size === "number" && handle.size > 0 ? handle.size : 0) ||
            (typeof file.size === "number" && file.size > 0 ? file.size : 0) ||
            source.size;
          let closed = false;
          return {
            totalBytes: knownSize,
            async readBase64(offset: number, length: number) {
              if ("offset" in handle) {
                handle.offset = offset;
              }
              const chunk = await handle.readBytes!(length);
              return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64");
            },
            close() {
              if (closed) return;
              closed = true;
              try { handle.close?.(); } catch { /* ignore */ }
            },
          };
        }
        try { handle?.close?.(); } catch { /* ignore */ }
      } catch {
        // Fall through to `file.base64()` when `file.open` rejects (e.g. restricted URI).
      }
    }
    if (typeof file.base64 === "function") {
      const b64 = (await file.base64()).replace(/\s+/g, "");
      const raw = Buffer.from(b64, "base64");
      return {
        totalBytes: raw.byteLength,
        async readBase64(offset: number, length: number) {
          return raw.subarray(offset, Math.min(raw.byteLength, offset + length)).toString("base64");
        },
        close() {},
      };
    }
  }

  throw new Error("Could not read this file for upload on this device.");
}

export interface RunResumableUploadOptions {
  api: ResumableUploadApi;
  sessionId: string;
  item: ResumableUploadItem;
  source: ResumableUploadSource;
  isConnected: () => boolean;
  isPaused: () => boolean;
  isCancelled: () => boolean;
  onUpdate: (patch: Partial<ResumableUploadItem>) => void;
  openReader?: (source: ResumableUploadSource) => Promise<ChunkReader>;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executes a single resumable chunked upload until completed, paused, cancelled,
 * waiting for reconnect, or permanently failed.
 */
export async function runResumableUpload(options: RunResumableUploadOptions): Promise<ResumableUploadItem> {
  const {
    api,
    sessionId,
    source,
    isConnected,
    isPaused,
    isCancelled,
    onUpdate,
    openReader = openUploadChunkReader,
    sleep = defaultSleep,
  } = options;

  let current: ResumableUploadItem = { ...options.item };
  const emit = (patch: Partial<ResumableUploadItem>) => {
    current = { ...current, ...patch };
    onUpdate(patch);
  };

  if (current.status === "completed" && current.ref) {
    return current;
  }

  let reader: ChunkReader | null = null;
  try {
    reader = await openReader(source);
    const totalBytes = reader.totalBytes || current.totalBytes;
    if (totalBytes <= 0) {
      emit({ status: "failed", error: `${current.name} is empty.` });
      return current;
    }
    if (totalBytes !== current.totalBytes) {
      emit({ totalBytes });
    }

    let transientRetries = 0;

    while (true) {
      if (isCancelled()) {
        emit({ status: "cancelled" });
        return current;
      }
      if (isPaused()) {
        emit({ status: "paused", error: null });
        return current;
      }

      if (!isConnected()) {
        emit({ status: "waiting_reconnect", error: null });
        const reconnected = api.awaitConnected
          ? await api.awaitConnected(RECONNECT_WAIT_MS).catch(() => false)
          : false;
        if (isCancelled()) {
          emit({ status: "cancelled" });
          return current;
        }
        if (isPaused()) {
          emit({ status: "paused", error: null });
          return current;
        }
        if (!reconnected && !isConnected()) {
          // Stay in waiting_reconnect; caller's reactive `connected` effect will resume us!
          return current;
        }
      }

      emit({ status: "uploading", error: null });

      // Step 1: Initialize or reconcile authoritative offset with host.
      let init: AttachmentUploadInitResult;
      try {
        init = await api.attachmentUploadInit({
          sessionId,
          uploadId: current.uploadId,
          name: current.name,
          mediaType: current.mediaType,
          totalBytes,
        });
      } catch (err) {
        if (isCancelled()) {
          emit({ status: "cancelled" });
          return current;
        }
        if (isDisconnectLikeError(err) || !isConnected()) {
          emit({ status: "waiting_reconnect", error: null });
          const reconnected = api.awaitConnected
            ? await api.awaitConnected(RECONNECT_WAIT_MS).catch(() => false)
            : false;
          if (reconnected || isConnected()) continue;
          return current;
        }
        if (err instanceof HostRefusal) {
          emit({ status: "failed", error: err.message });
          return current;
        }
        transientRetries += 1;
        if (transientRetries > MAX_TRANSIENT_RETRIES) {
          emit({ status: "paused", error: err instanceof Error ? err.message : "Upload interrupted. Tap Resume." });
          return current;
        }
        await sleep(Math.min(4000, 500 * Math.pow(2, transientRetries - 1)));
        continue;
      }

      transientRetries = 0;
      const chunkBytes = Math.max(16 * 1024, init.chunkBytes || DEFAULT_CHUNK_BYTES);
      let offset = Math.max(0, Math.min(totalBytes, init.receivedBytes));
      emit({ uploadId: init.uploadId, uploadedBytes: offset, totalBytes });

      if (init.alreadyComplete) {
        const ref: UploadedAttachmentRef = {
          uploadId: init.uploadId,
          name: current.name,
          mediaType: current.mediaType,
        };
        emit({ status: "completed", uploadedBytes: totalBytes, error: null, ref });
        return current;
      }

      // Step 2: Stream remaining chunks sequentially.
      let needsReinit = false;
      while (offset < totalBytes) {
        if (isCancelled()) {
          emit({ status: "cancelled" });
          return current;
        }
        if (isPaused()) {
          emit({ status: "paused", error: null });
          return current;
        }

        const len = Math.min(chunkBytes, totalBytes - offset);
        const data = await reader.readBase64(offset, len);
        if (!data) {
          emit({ status: "failed", error: `Could not read ${current.name} past ${offset} bytes.` });
          return current;
        }

        try {
          const ack = await api.attachmentUploadChunk({
            sessionId,
            uploadId: current.uploadId,
            offset,
            data,
          });
          transientRetries = 0;
          offset = ack.receivedBytes;
          emit({ uploadedBytes: offset });
          if (ack.complete) break;
        } catch (err) {
          if (isCancelled()) {
            emit({ status: "cancelled" });
            return current;
          }
          const serverOffset = extractServerReceivedBytes(err);
          if (serverOffset !== null && serverOffset <= totalBytes) {
            offset = serverOffset;
            emit({ uploadedBytes: offset });
            continue;
          }
          if (isDisconnectLikeError(err) || !isConnected()) {
            emit({ status: "waiting_reconnect", error: null });
            const reconnected = api.awaitConnected
              ? await api.awaitConnected(RECONNECT_WAIT_MS).catch(() => false)
              : false;
            if (isCancelled()) {
              emit({ status: "cancelled" });
              return current;
            }
            if (isPaused()) {
              emit({ status: "paused", error: null });
              return current;
            }
            if (reconnected || isConnected()) {
              needsReinit = true;
              break;
            }
            return current;
          }
          if (err instanceof HostRefusal && err.code !== "internal") {
            emit({ status: "failed", error: err.message });
            return current;
          }
          transientRetries += 1;
          if (transientRetries > MAX_TRANSIENT_RETRIES) {
            emit({ status: "paused", error: err instanceof Error ? err.message : "Upload paused after retries. Tap Resume." });
            return current;
          }
          await sleep(Math.min(4000, 500 * Math.pow(2, transientRetries - 1)));
        }
      }

      if (needsReinit) {
        continue;
      }

      // Step 3: Finalize on host (idempotent if ACK was lost).
      if (isCancelled()) {
        emit({ status: "cancelled" });
        return current;
      }
      if (isPaused()) {
        emit({ status: "paused", error: null });
        return current;
      }

      emit({ status: "finalizing" });
      try {
        const finished: AttachmentUploadFinishResult = await api.attachmentUploadFinish({
          sessionId,
          uploadId: current.uploadId,
        });
        const ref: UploadedAttachmentRef = {
          uploadId: finished.uploadId,
          name: finished.name || current.name,
          mediaType: finished.mediaType || current.mediaType,
        };
        emit({ status: "completed", uploadedBytes: totalBytes, error: null, ref });
        return current;
      } catch (err) {
        if (isCancelled()) {
          emit({ status: "cancelled" });
          return current;
        }
        const serverOffset = extractServerReceivedBytes(err);
        if (serverOffset !== null && serverOffset < totalBytes) {
          emit({ uploadedBytes: serverOffset });
          continue;
        }
        if (isDisconnectLikeError(err) || !isConnected()) {
          emit({ status: "waiting_reconnect", error: null });
          const reconnected = api.awaitConnected
            ? await api.awaitConnected(RECONNECT_WAIT_MS).catch(() => false)
            : false;
          if (reconnected || isConnected()) continue;
          return current;
        }
        if (err instanceof HostRefusal) {
          emit({ status: "failed", error: err.message });
          return current;
        }
        emit({ status: "paused", error: err instanceof Error ? err.message : "Could not finalize upload. Tap Resume." });
        return current;
      }
    }
  } catch (err) {
    emit({ status: "failed", error: err instanceof Error ? err.message : "Could not read file for upload." });
    return current;
  } finally {
    reader?.close();
  }
}

export interface ResumableUploaderController {
  items: ResumableUploadItem[];
  enqueue(sources: ResumableUploadSource[]): ResumableUploadItem[];
  pause(id: string): void;
  resume(id: string): void;
  cancel(id: string): void;
  clearCompleted(): void;
  clearAll(): void;
  /** Ensures all queued/paused/active items finish uploading and returns their finalized refs. */
  waitForAll(): Promise<{ ok: true; refs: UploadedAttachmentRef[] } | { ok: false; message: string }>;
  hasPending: boolean;
}

export function useResumableUploader(options: {
  api: ResumableUploadApi | null;
  sessionId: string | null;
  connected: boolean;
  enabled: boolean;
}): ResumableUploaderController {
  const { api, sessionId, connected, enabled } = options;
  const [items, setItems] = useState<ResumableUploadItem[]>([]);
  const itemsRef = useRef<ResumableUploadItem[]>([]);
  itemsRef.current = items;

  const sourcesRef = useRef<Map<string, ResumableUploadSource>>(new Map());
  const pausedIdsRef = useRef<Set<string>>(new Set());
  const cancelledIdsRef = useRef<Set<string>>(new Set());
  const activeRunsRef = useRef<Map<string, Promise<ResumableUploadItem>>>(new Map());
  const unmountedRef = useRef(false);

  const apiRef = useRef(api);
  apiRef.current = api;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  // Halt any active uploads and clean up incomplete host staging on unmount so
  // switching tabs or leaving the session never leaks detached upload streams.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const currentApi = apiRef.current;
      const currentSessionId = sessionIdRef.current;
      for (const it of itemsRef.current) {
        cancelledIdsRef.current.add(it.id);
        if (it.status !== "completed" && currentApi && currentSessionId) {
          void currentApi
            .attachmentUploadCancel({ sessionId: currentSessionId, uploadId: it.uploadId })
            .catch(() => undefined);
        }
      }
      sourcesRef.current.clear();
      pausedIdsRef.current.clear();
    };
  }, []);

  const updateItem = useCallback((id: string, patch: Partial<ResumableUploadItem>) => {
    if (unmountedRef.current) return;
    setItems((prev) => {
      let changed = false;
      const next = prev.map((it) => {
        if (it.id !== id) return it;
        changed = true;
        return { ...it, ...patch };
      });
      if (changed) itemsRef.current = next;
      return changed ? next : prev;
    });
  }, []);

  const startUpload = useCallback(
    (id: string): Promise<ResumableUploadItem> | null => {
      const existing = activeRunsRef.current.get(id);
      if (existing) return existing;
      const item = itemsRef.current.find((it) => it.id === id);
      const source = sourcesRef.current.get(id);
      const currentApi = apiRef.current;
      const currentSessionId = sessionIdRef.current;
      if (!item || !source || !currentApi || !currentSessionId || !enabledRef.current) {
        return null;
      }
      if (item.status === "completed" || cancelledIdsRef.current.has(id)) {
        return Promise.resolve(item);
      }

      const promise = runResumableUpload({
        api: currentApi,
        sessionId: currentSessionId,
        item,
        source,
        isConnected: () => !unmountedRef.current && connectedRef.current,
        isPaused: () => unmountedRef.current || pausedIdsRef.current.has(id),
        isCancelled: () => unmountedRef.current || cancelledIdsRef.current.has(id),
        onUpdate: (patch) => updateItem(id, patch),
      }).finally(() => {
        activeRunsRef.current.delete(id);
      });

      activeRunsRef.current.set(id, promise);
      return promise;
    },
    [updateItem],
  );

  // Automatically resume uploads that were waiting for internet reconnection!
  useEffect(() => {
    if (!connected || !enabled || !api || !sessionId) return;
    for (const item of itemsRef.current) {
      if (
        (item.status === "waiting_reconnect" || item.status === "queued") &&
        !pausedIdsRef.current.has(item.id) &&
        !cancelledIdsRef.current.has(item.id)
      ) {
        void startUpload(item.id);
      }
    }
  }, [api, connected, enabled, sessionId, startUpload]);

  const enqueue = useCallback(
    (sources: ResumableUploadSource[]): ResumableUploadItem[] => {
      const created: ResumableUploadItem[] = [];
      for (const source of sources) {
        sourcesRef.current.set(source.id, source);
        pausedIdsRef.current.delete(source.id);
        cancelledIdsRef.current.delete(source.id);
        created.push({
          id: source.id,
          uploadId: makeUploadId(),
          uri: source.uri,
          name: source.name,
          mediaType: source.mediaType,
          totalBytes: source.size,
          uploadedBytes: 0,
          status: connectedRef.current ? "queued" : "waiting_reconnect",
          error: null,
          ref: null,
        });
      }
      if (created.length > 0) {
        const next = [...itemsRef.current, ...created];
        itemsRef.current = next;
        setItems(next);
        for (const item of created) {
          void startUpload(item.id);
        }
      }
      return created;
    },
    [startUpload],
  );

  const pause = useCallback(
    (id: string) => {
      pausedIdsRef.current.add(id);
      updateItem(id, { status: "paused", error: null });
    },
    [updateItem],
  );

  const resume = useCallback(
    (id: string) => {
      pausedIdsRef.current.delete(id);
      cancelledIdsRef.current.delete(id);
      updateItem(id, { status: connectedRef.current ? "queued" : "waiting_reconnect", error: null });
      void startUpload(id);
    },
    [startUpload, updateItem],
  );

  const cancel = useCallback((id: string) => {
    cancelledIdsRef.current.add(id);
    pausedIdsRef.current.delete(id);
    const item = itemsRef.current.find((it) => it.id === id);
    sourcesRef.current.delete(id);
    setItems((prev) => {
      const next = prev.filter((it) => it.id !== id);
      itemsRef.current = next;
      return next;
    });
    if (item && apiRef.current && sessionIdRef.current) {
      void apiRef.current
        .attachmentUploadCancel({ sessionId: sessionIdRef.current, uploadId: item.uploadId })
        .catch(() => undefined);
    }
  }, []);

  const clearCompleted = useCallback(() => {
    setItems((prev) => {
      const next = prev.filter((it) => it.status !== "completed");
      for (const it of prev) {
        if (it.status === "completed") sourcesRef.current.delete(it.id);
      }
      itemsRef.current = next;
      return next;
    });
  }, []);

  const clearAll = useCallback(() => {
    for (const it of itemsRef.current) {
      cancelledIdsRef.current.add(it.id);
    }
    sourcesRef.current.clear();
    pausedIdsRef.current.clear();
    itemsRef.current = [];
    setItems([]);
  }, []);

  const waitForAll = useCallback(async (): Promise<
    { ok: true; refs: UploadedAttachmentRef[] } | { ok: false; message: string }
  > => {
    const currentItems = [...itemsRef.current];
    if (currentItems.length === 0) return { ok: true, refs: [] };
    const promises = currentItems.map((it) => {
      if (it.status === "completed" && it.ref) return Promise.resolve(it);
      pausedIdsRef.current.delete(it.id);
      return startUpload(it.id) ?? Promise.resolve(it);
    });
    const results = await Promise.all(promises);
    const refs: UploadedAttachmentRef[] = [];
    for (const res of results) {
      if (res.status !== "completed" || !res.ref) {
        if (res.status === "waiting_reconnect") {
          return {
            ok: false,
            message: `Waiting for connection to finish uploading ${res.name}. It will resume automatically when reconnected.`,
          };
        }
        return {
          ok: false,
          message: res.error || `${res.name} did not finish uploading yet.`,
        };
      }
      refs.push(res.ref);
    }
    return { ok: true, refs };
  }, [startUpload]);

  const hasPending = items.some(
    (it) =>
      it.status === "queued" ||
      it.status === "uploading" ||
      it.status === "waiting_reconnect" ||
      it.status === "finalizing" ||
      it.status === "paused",
  );

  return {
    items,
    enqueue,
    pause,
    resume,
    cancel,
    clearCompleted,
    clearAll,
    waitForAll,
    hasPending,
  };
}
