import type { WorkspaceNotification, WorkspaceRpcClient } from "@terminalx/portable/workspace";

const WINDOW = 256 * 1024;
const MAX_CHUNK = 32 * 1024;
const ACK_BATCH_MS = 16;
const BASE64_SLICE = 8192;

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length <= BASE64_SLICE) {
    return btoa(String.fromCharCode(...bytes));
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_SLICE) {
    const end = Math.min(bytes.length, offset + BASE64_SLICE);
    binary += String.fromCharCode(...bytes.subarray(offset, end));
  }
  return btoa(binary);
}

type Client = Pick<WorkspaceRpcClient, "call" | "connection" | "onNotification" | "onState">;
type Opened = { streamId: string; window: number; maxWriteBytes: number };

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
  private linkCurrent = true;

  constructor(private readonly client: Client, control: boolean, private readonly onFailure?: (error: unknown) => void) {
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
      if (!Number.isInteger(stream.window) || stream.window < 1 || stream.window > WINDOW
        || !Number.isInteger(stream.maxWriteBytes) || stream.maxWriteBytes < 1 || stream.maxWriteBytes > stream.window) {
        throw new Error("Invalid desktop stream limits");
      }
      this.readyState = "open";
      this.onopen?.();
      const early = this.early;
      this.early = [];
      this.earlySize = 0;
      for (const event of early) this.receive(event);
    } catch (error) {
      this.fail(error);
    }
  }

  private receive(event: WorkspaceNotification) {
    if (this.readyState === "closed" || !this.linkCurrent || !["desktop.data", "desktop.drained", "desktop.closed"].includes(event.event)) return;
    const { data, streamId, bytes } = event.params;
    if (!this.stream) {
      this.earlySize += typeof data === "string" ? data.length : 0;
      if (this.early.length >= 128 || this.earlySize > WINDOW * 2) return this.fail(new Error("Desktop receive limit exceeded"));
      this.early.push(event);
      return;
    }
    if (this.stream.streamId !== streamId) return;
    if (event.event === "desktop.closed") return this.close(false, false);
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
      this.onmessage?.({ data: frame.buffer as ArrayBuffer });
      if (this.readyState === "open") {
        this.pendingAck += frame.length;
        const threshold = Math.max(1, Math.floor(this.stream.window / 4));
        if (this.pendingAck >= threshold) {
          this.flushAck();
        } else if (this.ackTimer === null) {
          this.ackTimer = setTimeout(() => this.flushAck(), ACK_BATCH_MS);
        }
      }
    } catch (error) {
      this.fail(error);
    }
  }

  send(data: Uint8Array) {
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent || data.length === 0) return;
    if (this.queued + this.inFlight + data.length > this.stream.window) {
      return this.fail(new Error("Desktop send limit exceeded"));
    }
    this.queue.push(data.slice());
    this.queued += data.length;
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  private takeChunk(limit: number): Uint8Array {
    const first = this.queue[0]!;
    if (first.length > limit) {
      this.queue[0] = first.subarray(limit);
      return first.subarray(0, limit);
    }
    if (first.length === limit || this.queue.length === 1) {
      return this.queue.shift()!;
    }
    let total = 0;
    let count = 0;
    while (count < this.queue.length && total + this.queue[count]!.length <= limit) {
      total += this.queue[count]!.length;
      count++;
    }
    const remaining = limit - total;
    const partial = count < this.queue.length && remaining > 0 ? remaining : 0;
    const merged = new Uint8Array(total + partial);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const part = this.queue.shift()!;
      merged.set(part, offset);
      offset += part.length;
    }
    if (partial > 0) {
      const next = this.queue[0]!;
      merged.set(next.subarray(0, partial), offset);
      this.queue[0] = next.subarray(partial);
    }
    return merged;
  }

  private flush() {
    this.flushScheduled = false;
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent) return;
    // Pipeline writes up to the server's advertised window without awaiting
    // each RPC round-trip: the WebSocket and runtime preserve FIFO order, and
    // awaiting per-write causes multi-second head-of-line lag during mouse moves.
    while (this.readyState === "open" && this.linkCurrent && this.queue.length > 0) {
      const room = this.stream.window - this.inFlight;
      if (room <= 0) break;
      const chunk = this.takeChunk(Math.min(this.stream.maxWriteBytes, room));
      this.queued -= chunk.length;
      this.inFlight += chunk.length;
      void this.client
        .call("desktop.write", { streamId: this.stream.streamId, data: encodeBase64(chunk) })
        .catch((error) => this.fail(error));
    }
  }

  private flushAck() {
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent || this.pendingAck <= 0) {
      this.pendingAck = 0;
      return;
    }
    const bytes = this.pendingAck;
    this.pendingAck = 0;
    void this.client
      .call("desktop.ack", { streamId: this.stream.streamId, bytes })
      .catch((error) => this.fail(error));
  }

  close(clean = true, tellRuntime = true) {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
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
