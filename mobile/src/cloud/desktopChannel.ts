import { Buffer } from "buffer";
import type { WorkspaceConnectionState, WorkspaceNotification, WorkspaceRpcClient } from "@terminalx/portable/workspace";

const MAX_WINDOW = 4 * 1024 * 1024;
const MAX_CHUNK = 32 * 1024;
const MAX_CHUNK_BASE64 = Math.ceil(MAX_CHUNK / 3) * 4;
const ACK_BATCH_BYTES = 64 * 1024;
const ACK_FLUSH_MS = 16;
const MAX_SEND_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_EARLY_NOTIFICATIONS = 128;

export type DesktopRpcClient = Pick<WorkspaceRpcClient, "call" | "connection" | "onNotification" | "onState">;

type Opened = { streamId: string; window: number; maxWriteBytes: number };

export interface CloudDesktopStreamHandlers {
  onOpen?: () => void;
  onData?: (base64: string, byteLength: number) => void;
  onClose?: (clean: boolean) => void;
  onError?: (error: unknown) => void;
  onCloseReason?: (reason: string) => void;
  onRtt?: (rttMs: number) => void;
}

/** Validate standard base64 (with optional padding) and return its exact decoded byte length, or -1 if invalid. */
export function decodedStandardBase64Length(data: string): number {
  if (!data || data.length % 4 !== 0) return -1;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return -1;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function connectionSame(a: WorkspaceConnectionState, b: WorkspaceConnectionState): boolean {
  if (a.state !== "connected" || b.state !== "connected") return false;
  return a.link === b.link
    && a.runtimeGeneration === b.runtimeGeneration
    && a.runtimeEpoch === b.runtimeEpoch;
}

/**
 * Base64-native `cloud-desktop/1` stream over the authenticated workspace RPC link.
 * Inbound `desktop.data` chunks stay base64 so they can be batched straight into the
 * WebView RFB canvas without decoding and re-encoding on the React Native JS thread.
 */
export class CloudDesktopStream {
  readyState: "connecting" | "open" | "closed" = "connecting";

  private stream: Opened | null = null;
  private readonly initialConnection: WorkspaceConnectionState;
  private readonly stops: (() => void)[] = [];
  private early: WorkspaceNotification[] = [];
  private earlySize = 0;
  private queue: Uint8Array[] = [];
  private queued = 0;
  private inFlight = 0;
  private flushScheduled = false;
  private pendingAck = 0;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private linkCurrent = true;
  private rttMs: number | null = null;

  constructor(
    private readonly client: DesktopRpcClient,
    control: boolean,
    private readonly handlers: CloudDesktopStreamHandlers,
  ) {
    this.initialConnection = client.connection;
    if (this.initialConnection.state !== "connected") {
      queueMicrotask(() => this.fail(new Error("Cloud workspace is not connected")));
      return;
    }
    this.stops.push(client.onNotification((event) => this.receive(event)));
    this.stops.push(client.onState((next) => {
      if (!connectionSame(this.initialConnection, next)) {
        this.linkCurrent = false;
        queueMicrotask(() => this.close(false, false));
      }
    }));
    void this.open(control);
  }

  private async open(control: boolean): Promise<void> {
    try {
      const stream = await this.client.call<Opened>("desktop.open", { control });
      if (typeof stream.streamId !== "string" || !/^desktop-\d+$/.test(stream.streamId)) {
        throw new Error("Invalid desktop stream");
      }
      if (this.readyState === "closed" || !this.linkCurrent) {
        if (this.linkCurrent) void this.client.call("desktop.close", { streamId: stream.streamId }).catch(() => {});
        return;
      }
      if (
        !Number.isInteger(stream.window)
        || stream.window < 1
        || stream.window > MAX_WINDOW
        || !Number.isInteger(stream.maxWriteBytes)
        || stream.maxWriteBytes < 1
        || stream.maxWriteBytes > stream.window
      ) {
        throw new Error("Invalid desktop stream limits");
      }
      this.stream = stream;
      this.readyState = "open";
      this.handlers.onOpen?.();
      const early = this.early;
      this.early = [];
      this.earlySize = 0;
      for (const event of early) this.receive(event);
    } catch (error) {
      this.fail(error);
    }
  }

  private receive(event: WorkspaceNotification): void {
    if (
      this.readyState === "closed"
      || !this.linkCurrent
      || (event.event !== "desktop.data" && event.event !== "desktop.drained" && event.event !== "desktop.closed")
    ) {
      return;
    }
    const { data, streamId, bytes } = event.params;
    if (!this.stream) {
      this.earlySize += typeof data === "string" ? data.length : 0;
      if (this.early.length >= MAX_EARLY_NOTIFICATIONS || this.earlySize > MAX_WINDOW * 2) {
        return this.fail(new Error("Desktop receive limit exceeded"));
      }
      this.early.push(event);
      return;
    }
    if (this.stream.streamId !== streamId) return;
    if (event.event === "desktop.closed") {
      const reason = typeof event.params.reason === "string" ? event.params.reason : "closed";
      this.handlers.onCloseReason?.(reason);
      return this.close(false, false);
    }
    if (event.event === "desktop.drained") {
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0 || bytes > this.inFlight) {
        return this.fail(new Error("Invalid desktop write receipt"));
      }
      this.inFlight -= bytes;
      this.flush();
      return;
    }
    if (typeof data !== "string" || data.length > MAX_CHUNK_BASE64) {
      return this.fail(new Error("Invalid desktop frame"));
    }
    const byteLength = decodedStandardBase64Length(data);
    if (byteLength <= 0 || byteLength > MAX_CHUNK) {
      return this.fail(new Error("Invalid desktop frame"));
    }
    this.handlers.onData?.(data, byteLength);
    if (this.readyState === "open") {
      this.pendingAck += byteLength;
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
  }

  private flushAck(): void {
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
        this.rttMs = this.rttMs === null ? sample : this.rttMs * 0.7 + sample * 0.3;
        this.handlers.onRtt?.(Math.round(this.rttMs));
      })
      .catch((error) => this.fail(error));
  }

  /** Queue an outbound RFB client frame encoded as standard base64. */
  sendBase64(data: string): void {
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent || !data) return;
    const byteLength = decodedStandardBase64Length(data);
    if (byteLength <= 0) return;
    const available = this.stream.window - this.inFlight;
    // Fast path for small pointer/key frames when the send queue is clear and window credit allows.
    if (this.queued === 0 && byteLength <= this.stream.maxWriteBytes && byteLength <= available) {
      this.inFlight += byteLength;
      void this.client
        .call("desktop.write", { streamId: this.stream.streamId, data })
        .catch((error) => this.fail(error));
      return;
    }
    const bytes = Uint8Array.from(Buffer.from(data, "base64"));
    this.sendBytes(bytes);
  }

  /** Queue raw outbound RFB bytes for pipelined flow-controlled delivery. */
  sendBytes(data: Uint8Array): void {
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
    const first = this.queue[0]!;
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
      const head = this.queue[0]!;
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

  private flush(): void {
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent) return;
    const { streamId, window: streamWindow, maxWriteBytes } = this.stream;
    while (this.readyState === "open" && this.linkCurrent && this.queued > 0) {
      const available = streamWindow - this.inFlight;
      if (available <= 0) break;
      const chunk = this.takeQueued(Math.min(maxWriteBytes, available));
      if (chunk.length === 0) break;
      this.inFlight += chunk.length;
      void this.client
        .call("desktop.write", { streamId, data: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64") })
        .catch((error) => this.fail(error));
    }
  }

  close(clean = true, tellRuntime = true): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    this.pendingAck = 0;
    this.flushScheduled = false;
    for (const stop of this.stops.splice(0)) stop();
    this.queue = [];
    this.queued = 0;
    this.inFlight = 0;
    this.early = [];
    this.earlySize = 0;
    if (tellRuntime && this.stream && this.linkCurrent) {
      void this.client.call("desktop.close", { streamId: this.stream.streamId }).catch(() => {});
    }
    this.handlers.onClose?.(clean);
  }

  private fail(error: unknown): void {
    if (this.readyState === "closed") return;
    this.handlers.onError?.(error);
    this.close(false);
  }
}

export interface CloudDesktopAgent {
  agent: string;
  tabTitle: string | null;
  action: string | null;
  actions: number;
  held: boolean;
}

export type CloudBrowserOffer = "off" | "on" | "packages-missing" | "unavailable";

export interface CloudDesktopAgentState {
  browser: CloudBrowserOffer;
  driving: CloudDesktopAgent | null;
}

const OFFERS: readonly CloudBrowserOffer[] = ["off", "on", "packages-missing", "unavailable"];

/** Parse a `desktop.agent` notification payload or `desktop.takeControl`/`desktop.handBack` result. */
export function parseDesktopAgentParams(params: unknown): CloudDesktopAgentState | null {
  if (!params || typeof params !== "object") return null;
  const { browser, driving } = params as Record<string, unknown>;
  if (typeof browser !== "string" || !OFFERS.includes(browser as CloudBrowserOffer)) return null;
  if (driving === null || driving === undefined) return { browser: browser as CloudBrowserOffer, driving: null };
  if (typeof driving !== "object") return null;
  const d = driving as Record<string, unknown>;
  if (typeof d.agent !== "string" || !d.agent.trim()) return null;
  const actions = typeof d.actions === "number" && Number.isInteger(d.actions) && d.actions >= 0 ? d.actions : 0;
  return {
    browser: browser as CloudBrowserOffer,
    driving: {
      agent: d.agent.trim(),
      tabTitle: typeof d.tabTitle === "string" && d.tabTitle.trim() ? d.tabTitle.trim() : null,
      action: typeof d.action === "string" && d.action.trim() ? d.action.trim() : null,
      actions,
      held: d.held === true,
    },
  };
}

export function parseDesktopAgent(event: WorkspaceNotification): CloudDesktopAgentState | null {
  if (event.event !== "desktop.agent") return null;
  return parseDesktopAgentParams(event.params);
}
