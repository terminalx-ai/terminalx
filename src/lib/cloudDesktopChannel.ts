import type { WorkspaceNotification, WorkspaceRpcClient } from "@terminalx/portable/workspace";

const MAX_WINDOW = 4 * 1024 * 1024;
const MAX_CHUNK = 32 * 1024;
const ACK_BATCH_BYTES = 64 * 1024;
const MAX_SEND_QUEUE_BYTES = 16 * 1024 * 1024;

type Client = Pick<WorkspaceRpcClient, "call" | "connection" | "onNotification" | "onState">;
type Opened = { streamId: string; window: number; maxWriteBytes: number };

function decodeBase64(data: string): Uint8Array {
  const raw = atob(data);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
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
  private ackScheduled = false;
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
      if (!Number.isInteger(stream.window) || stream.window < 1 || stream.window > MAX_WINDOW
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
      if (this.early.length >= 128 || this.earlySize > MAX_WINDOW * 2) return this.fail(new Error("Desktop receive limit exceeded"));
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
      this.onmessage?.({ data: frame.buffer });
      if (this.readyState === "open") {
        this.pendingAck += frame.length;
        const threshold = Math.min(ACK_BATCH_BYTES, Math.max(1, Math.floor(this.stream.window / 4)));
        if (this.pendingAck >= threshold) {
          this.flushAck();
        } else if (!this.ackScheduled) {
          this.ackScheduled = true;
          queueMicrotask(() => {
            this.ackScheduled = false;
            this.flushAck();
          });
        }
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private flushAck() {
    if (this.readyState !== "open" || !this.stream || !this.linkCurrent || this.pendingAck <= 0) return;
    const bytes = this.pendingAck;
    this.pendingAck = 0;
    void this.client
      .call("desktop.ack", { streamId: this.stream.streamId, bytes })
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
    const { streamId, window: streamWindow, maxWriteBytes } = this.stream;
    while (this.readyState === "open" && this.linkCurrent && this.queued > 0) {
      const available = streamWindow - this.inFlight;
      if (available <= 0) break;
      const chunk = this.takeQueued(Math.min(maxWriteBytes, available));
      if (chunk.length === 0) break;
      this.inFlight += chunk.length;
      void this.client
        .call("desktop.write", { streamId, data: encodeBase64(chunk) })
        .catch((error) => this.fail(error));
    }
  }

  close(clean = true, tellRuntime = true) {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    for (const stop of this.stop.splice(0)) stop();
    this.queue = [];
    this.queued = 0;
    this.pendingAck = 0;
    this.early = [];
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
