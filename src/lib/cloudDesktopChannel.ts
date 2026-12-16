import type { WorkspaceNotification, WorkspaceRpcClient } from "@terminalx/portable/workspace";

const MAX_WINDOW = 4 * 1024 * 1024;
const MAX_CHUNK = 32 * 1024;
const ACK_BATCH_BYTES = 64 * 1024;
const ACK_FLUSH_MS = 16;
const METRICS_INTERVAL_MS = 1_000;
const BASE64_CHUNK_BYTES = 8 * 1024;
const MAX_SEND_QUEUE_BYTES = 16 * 1024 * 1024;

type Client = Pick<WorkspaceRpcClient, "call" | "connection" | "onNotification" | "onState">;
type Opened = { streamId: string; window: number; maxWriteBytes: number };

export interface CloudDesktopMetrics {
  /** Smoothed desktop.ack round-trip latency in milliseconds, or null before first ack. */
  rttMs: number | null;
  /** Approximate desktop frame-chunk arrival rate (chunks/sec) over the last interval. */
  frameRate: number;
  /** Inbound stream throughput in KB/s over the last interval. */
  kbpsIn: number;
  /** Outbound input/clipboard throughput in KB/s over the last interval. */
  kbpsOut: number;
  /** Unacknowledged outbound bytes currently in flight. */
  inFlightBytes: number;
  /** Queued outbound bytes waiting for stream window credit. */
  queuedBytes: number;
  /** Total bytes received on this stream. */
  totalBytesIn: number;
  /** Total bytes sent on this stream. */
  totalBytesOut: number;
  /** Whether at least one RFB frame chunk has arrived on this stream. */
  receivedFrame: boolean;
  /** Milliseconds since the last inbound RFB chunk (or since open if none arrived yet). */
  sinceLastFrameMs: number;
}

export interface CloudDesktopChannelOptions {
  onMetrics?: (metrics: CloudDesktopMetrics) => void;
  onCloseReason?: (reason: string) => void;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function decodeBase64(data: string): Uint8Array {
  const raw = atob(data);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length <= BASE64_CHUNK_BYTES) {
    return btoa(String.fromCharCode.apply(null, bytes as unknown as number[]));
  }
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_BYTES, bytes.length));
    parts.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  return btoa(parts.join(""));
}

/** noVNC's raw channel backed by the already authenticated workspace link. */
export class CloudDesktopChannel {
  binaryType = "arraybuffer";
  protocol = "rfb";
  readyState: "connecting" | "open" | "closed" = "connecting";
  onopen: (() => void) | null = null;
  onclose: ((event: { clean: boolean }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;

  private stream: Opened | null = null;
  private readonly connection: Client["connection"];
  private readonly stop: (() => void)[] = [];
  private early: WorkspaceNotification[] = [];
  private earlySize = 0;
  private queue: Uint8Array[] = [];
  private queued = 0;
  private inFlight = 0;
  private flushScheduled = false;
  private pendingAck = 0;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private metricsTimer: ReturnType<typeof setInterval> | null = null;
  private linkCurrent = true;
  private openedAt = 0;
  private lastFrameAt = 0;
  private receivedFrame = false;
  private rttMs: number | null = null;
  private intervalFrames = 0;
  private intervalBytesIn = 0;
  private intervalBytesOut = 0;
  private intervalStart = 0;
  private totalBytesIn = 0;
  private totalBytesOut = 0;

  constructor(
    private readonly client: Client,
    control: boolean,
    private readonly onFailure?: (error: unknown) => void,
    private readonly options?: CloudDesktopChannelOptions,
  ) {
    this.connection = client.connection;
    if (this.connection.state !== "connected") {
      queueMicrotask(() => this.fail(new Error("Cloud workspace is not connected")));
      return;
    }
    this.stop.push(client.onNotification((event) => this.receive(event)));
    this.stop.push(client.onState((state) => {
      const original = this.connection;
      if (state.state !== "connected" || original.state !== "connected"
        || original.link !== state.link || original.runtimeGeneration !== state.runtimeGeneration
        || original.runtimeEpoch !== state.runtimeEpoch) {
        this.linkCurrent = false;
        queueMicrotask(() => this.close(false, false));
      }
    }));
    void this.open(control);
  }

  private async open(control: boolean) {
    try {
      const stream = await this.client.call<Opened>("desktop.open", { control });
      if (typeof stream.streamId !== "string" || !/^desktop-\d+$/.test(stream.streamId)) throw new Error("Invalid desktop stream");
      if (this.readyState === "closed" || !this.linkCurrent) {
        if (this.linkCurrent) void this.client.call("desktop.close", { streamId: stream.streamId }).catch(() => {});
        return;
      }
      this.stream = stream;
      if (!Number.isInteger(stream.window) || stream.window < 1 || stream.window > MAX_WINDOW
        || !Number.isInteger(stream.maxWriteBytes) || stream.maxWriteBytes < 1 || stream.maxWriteBytes > stream.window) {
        throw new Error("Invalid desktop stream limits");
      }
      this.readyState = "open";
      const now = nowMs();
      this.openedAt = now;
      this.intervalStart = now;
      if (this.options?.onMetrics) {
        this.metricsTimer = setInterval(() => this.emitMetrics(), METRICS_INTERVAL_MS);
      }
      this.onopen?.();
      const early = this.early;
      this.early = [];
      this.earlySize = 0;
      for (const event of early) this.receive(event);
      this.emitMetrics();
    } catch (error) {
      this.fail(error);
    }
  }

  private receive(event: WorkspaceNotification) {
    if (this.readyState === "closed" || !this.linkCurrent || !["desktop.data", "desktop.drained", "desktop.closed"].includes(event.event)) return;
    const { data, streamId, bytes } = event.params;
    if (!this.stream) {
      this.earlySize += typeof data === "string" ? data.length : 0;
      if (this.early.length >= 128 || this.earlySize > MAX_WINDOW * 2) return this.fail(new Error("Desktop receive limit exceeded"));
      this.early.push(event);
      return;
    }
    if (this.stream.streamId !== streamId) return;
    if (event.event === "desktop.closed") {
      const reason = typeof event.params.reason === "string" ? event.params.reason : "closed";
      this.options?.onCloseReason?.(reason);
      return this.close(false, false);
    }
    if (event.event === "desktop.drained") {
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0 || bytes > this.inFlight) return this.fail(new Error("Invalid desktop write receipt"));
      this.inFlight -= bytes;
      this.flush();
      return;
    }
    try {
      if (typeof data !== "string" || data.length > Math.ceil(MAX_CHUNK / 3) * 4) throw new Error("Invalid desktop frame");
      const frame = decodeBase64(data);
      if (!frame.length || frame.length > MAX_CHUNK) throw new Error("Invalid desktop frame");
      const now = nowMs();
      const firstFrame = !this.receivedFrame;
      this.receivedFrame = true;
      this.lastFrameAt = now;
      this.intervalFrames += 1;
      this.intervalBytesIn += frame.length;
      this.totalBytesIn += frame.length;
      this.onmessage?.({ data: frame.buffer as ArrayBuffer });
      if (firstFrame) this.emitMetrics();
      if (this.readyState === "open") {
        this.pendingAck += frame.length;
        const threshold = Math.min(ACK_BATCH_BYTES, Math.max(1, Math.floor(this.stream.window / 4)));
        if (this.pendingAck >= threshold) {
          this.flushAck();
        } else if (this.ackTimer === null) {
          this.ackTimer = setTimeout(() => {
            this.ackTimer = null;
            this.flushAck();
          }, ACK_FLUSH_MS);
        }
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private emitMetrics() {
    if (!this.options?.onMetrics || this.readyState !== "open") return;
    const now = nowMs();
    const elapsedSec = Math.max(0.1, (now - this.intervalStart) / 1000);
    const frameRate = Math.round((this.intervalFrames / elapsedSec) * 10) / 10;
    const kbpsIn = Math.round(((this.intervalBytesIn / 1024) / elapsedSec) * 10) / 10;
    const kbpsOut = Math.round(((this.intervalBytesOut / 1024) / elapsedSec) * 10) / 10;
    this.intervalFrames = 0;
    this.intervalBytesIn = 0;
    this.intervalBytesOut = 0;
    this.intervalStart = now;
    const refTime = this.receivedFrame ? this.lastFrameAt : this.openedAt;
    this.options.onMetrics({
      rttMs: this.rttMs !== null ? Math.round(this.rttMs) : null,
      frameRate,
      kbpsIn,
      kbpsOut,
      inFlightBytes: this.inFlight,
      queuedBytes: this.queued,
      totalBytesIn: this.totalBytesIn,
      totalBytesOut: this.totalBytesOut,
      receivedFrame: this.receivedFrame,
      sinceLastFrameMs: refTime > 0 ? Math.max(0, Math.round(now - refTime)) : 0,
    });
  }

  private flushAck() {
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent || this.pendingAck <= 0) return;
    const bytes = this.pendingAck;
    this.pendingAck = 0;
    const sentAt = nowMs();
    void this.client
      .call("desktop.ack", { streamId: this.stream.streamId, bytes })
      .then(() => {
        if (this.readyState !== "open") return;
        const sample = Math.max(0, nowMs() - sentAt);
        const firstRtt = this.rttMs === null;
        this.rttMs = firstRtt ? sample : this.rttMs! * 0.7 + sample * 0.3;
        if (firstRtt) this.emitMetrics();
      })
      .catch((error) => this.fail(error));
  }

  send(data: Uint8Array) {
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent || data.length === 0) return;
    if (this.queued + data.length > MAX_SEND_QUEUE_BYTES) {
      return this.fail(new Error("Desktop send limit exceeded"));
    }
    this.queue.push(data.slice());
    this.queued += data.length;
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => {
        this.flushScheduled = false;
        this.flush();
      });
    }
  }

  private takeQueued(limit: number): Uint8Array {
    const first = this.queue[0];
    if (first.length <= limit && (this.queue.length === 1 || first.length === limit)) {
      this.queue.shift();
      this.queued -= first.length;
      return first;
    }
    if (first.length > limit) {
      const chunk = first.subarray(0, limit);
      this.queue[0] = first.subarray(limit);
      this.queued -= limit;
      return chunk;
    }
    const size = Math.min(limit, this.queued);
    const merged = new Uint8Array(size);
    let offset = 0;
    while (offset < size && this.queue.length > 0) {
      const head = this.queue[0];
      const need = size - offset;
      if (head.length <= need) {
        merged.set(head, offset);
        offset += head.length;
        this.queue.shift();
      } else {
        merged.set(head.subarray(0, need), offset);
        this.queue[0] = head.subarray(need);
        offset += need;
      }
    }
    this.queued -= offset;
    return merged;
  }

  private flush() {
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent) return;
    // Pipeline writes up to the server's advertised window without awaiting
    // each RPC round-trip: the WebSocket and runtime preserve FIFO order, and
    // awaiting per-write causes multi-second head-of-line lag during mouse moves.
    const { streamId, window: streamWindow, maxWriteBytes } = this.stream;
    while (this.readyState === "open" && this.linkCurrent && this.queued > 0) {
      const available = streamWindow - this.inFlight;
      if (available <= 0) break;
      const chunk = this.takeQueued(Math.min(maxWriteBytes, available));
      if (chunk.length === 0) break;
      this.inFlight += chunk.length;
      this.intervalBytesOut += chunk.length;
      this.totalBytesOut += chunk.length;
      void this.client
        .call("desktop.write", { streamId, data: encodeBase64(chunk) })
        .catch((error) => this.fail(error));
    }
  }

  close(clean = true, tellRuntime = true) {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    if (this.metricsTimer !== null) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
    this.pendingAck = 0;
    this.flushScheduled = false;
    for (const stop of this.stop.splice(0)) stop();
    this.queue = [];
    this.queued = 0;
    this.inFlight = 0;
    this.early = [];
    this.earlySize = 0;
    if (tellRuntime && this.stream && this.linkCurrent) {
      void this.client.call("desktop.close", { streamId: this.stream.streamId }).catch(() => {});
    }
    this.onclose?.({ clean });
  }

  private fail(error: unknown) {
    if (this.readyState === "closed") return;
    this.onFailure?.(error);
    this.onerror?.(error);
    this.close(false);
  }
}
