import * as Expo from "expo";
import {
  getTxWebSocketModule,
  TxNativeWebSocket,
  type TxWebSocketNativeModule,
} from "../../modules/tx-web-socket";

export interface TransportWebSocketOptions {
  /** Override platform detection (defaults to Expo `Platform.OS`). */
  platformOS?: string;
  /** Override native `TxWebSocket` module lookup (for deterministic testing). */
  nativeModule?: TxWebSocketNativeModule | null;
  /** Optional WebSocket subprotocols. */
  protocols?: string[];
  /** Override fallback WebSocket constructor (defaults to global `WebSocket`). */
  fallbackWebSocket?: typeof WebSocket;
}

/** Reads Expo's `Platform.OS` without importing `react-native`, safe in Node/Vitest. */
export function detectTransportPlatformOS(): string | undefined {
  try {
    const platform = (Expo as { Platform?: { OS?: string } }).Platform;
    return typeof platform?.OS === "string" ? platform.OS : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Returns true when the native iOS `TxWebSocket` module (`URLSessionWebSocketTask`
 * with `permessage-deflate`, 128 MiB frames, and background grace) should be used.
 */
export function shouldUseNativeWebSocket(options: Pick<TransportWebSocketOptions, "platformOS" | "nativeModule"> = {}): boolean {
  const os = options.platformOS ?? detectTransportPlatformOS();
  if (os !== "ios") return false;
  const nativeModule = options.nativeModule !== undefined ? options.nativeModule : getTxWebSocketModule();
  return nativeModule !== null;
}

/**
 * Adapts `TxNativeWebSocket` to the standard `WebSocket` surface used by
 * `RelayClient`, preserving binary E2EE v2 frames (`0x66` fragmented frames and
 * terminal binary stream frames) without base64 re-encoding.
 */
export class TxWebSocketAdapter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  readonly bufferedAmount = 0;

  binaryType: BinaryType = "arraybuffer";
  readyState: number = TxWebSocketAdapter.CONNECTING;

  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  onclose: ((event: CloseEvent) => unknown) | null = null;

  private readonly native: TxNativeWebSocket;

  constructor(
    url: string,
    protocols: string[] = [],
    nativeModule?: TxWebSocketNativeModule | null,
  ) {
    this.url = url;
    this.native = new TxNativeWebSocket(
      url,
      protocols,
      {
        onOpen: () => {
          if (this.readyState !== TxWebSocketAdapter.CONNECTING) return;
          this.readyState = TxWebSocketAdapter.OPEN;
          this.onopen?.({ type: "open" } as Event);
        },
        onMessage: (payload) => {
          this.onmessage?.({ type: "message", data: payload } as MessageEvent);
        },
        onError: (message) => {
          this.onerror?.({ type: "error", message } as unknown as Event);
        },
        onClose: (event) => {
          this.readyState = TxWebSocketAdapter.CLOSED;
          this.onclose?.({
            type: "close",
            code: event.code,
            reason: event.reason,
            wasClean: event.wasClean,
          } as CloseEvent);
        },
      },
      nativeModule,
    );
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState === TxWebSocketAdapter.CLOSED || this.readyState === TxWebSocketAdapter.CLOSING) {
      return;
    }
    if (typeof data === "string") {
      this.native.send(data);
      return;
    }
    if (data instanceof Uint8Array) {
      this.native.send(data);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.native.send(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.native.send(new Uint8Array(data));
      return;
    }
    throw new TypeError("Unsupported WebSocket payload type for TxWebSocket");
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === TxWebSocketAdapter.CLOSED) return;
    this.readyState = TxWebSocketAdapter.CLOSING;
    this.native.close(code, reason);
  }
}

/**
 * WebSocket factory for TerminalX mobile transport (`RelayClient`):
 * - On iOS when the native `TxWebSocket` module is linked, opens a native
 *   `URLSessionWebSocketTask` (with `permessage-deflate` and 128 MiB frames).
 * - On Android, web, Expo Go, and tests, falls back cleanly to global `WebSocket`.
 */
export function createTransportWebSocket(
  url: string,
  options: TransportWebSocketOptions = {},
): WebSocket {
  if (shouldUseNativeWebSocket(options)) {
    const nativeModule = options.nativeModule !== undefined ? options.nativeModule : getTxWebSocketModule();
    if (nativeModule) {
      return new TxWebSocketAdapter(url, options.protocols ?? [], nativeModule) as unknown as WebSocket;
    }
  }
  const SocketCtor = options.fallbackWebSocket ?? WebSocket;
  return options.protocols?.length ? new SocketCtor(url, options.protocols) : new SocketCtor(url);
}
