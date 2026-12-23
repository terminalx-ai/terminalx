/**
 * TypeScript bridge for the native iOS `TxWebSocket` Expo module
 * (`URLSessionWebSocketTask` with `permessage-deflate` + 128 MiB frames).
 *
 * MIT License — Adapted for TerminalX Mobile.
 */
import { requireOptionalNativeModule } from "expo";

export interface TxWebSocketOpenEvent {
  id: number;
}

export interface TxWebSocketMessageEvent {
  id: number;
  text?: string;
  data?: Uint8Array;
}

export interface TxWebSocketCloseEvent {
  id: number;
  code: number;
  reason: string;
  wasClean: boolean;
}

export interface TxWebSocketErrorEvent {
  id: number;
  message: string;
}

export interface TxWebSocketNativeModule {
  connect(url: string, protocols: string[]): number;
  sendText(id: number, text: string): void;
  sendBinary(id: number, bytes: Uint8Array): void;
  close(id: number, code: number, reason: string): void;
  addListener(event: "open", listener: (e: TxWebSocketOpenEvent) => void): { remove(): void };
  addListener(event: "message", listener: (e: TxWebSocketMessageEvent) => void): { remove(): void };
  addListener(event: "close", listener: (e: TxWebSocketCloseEvent) => void): { remove(): void };
  addListener(event: "wsError", listener: (e: TxWebSocketErrorEvent) => void): { remove(): void };
  addListener(event: "error", listener: (e: TxWebSocketErrorEvent) => void): { remove(): void };
}

export function getTxWebSocketModule(): TxWebSocketNativeModule | null {
  try {
    return requireOptionalNativeModule<TxWebSocketNativeModule>("TxWebSocket");
  } catch {
    return null;
  }
}

export function isTxWebSocketAvailable(): boolean {
  return getTxWebSocketModule() !== null;
}

export interface TxWebSocketHandlers {
  onOpen?: () => void;
  onMessage?: (payload: string | Uint8Array) => void;
  onClose?: (event: { code: number; reason: string; wasClean: boolean }) => void;
  onError?: (message: string) => void;
}

/**
 * Lightweight handle wrapping a native `TxWebSocket` connection when available.
 */
export class TxNativeWebSocket {
  private readonly mod: TxWebSocketNativeModule;
  private readonly id: number;
  private readonly subs: { remove(): void }[];
  private closed = false;

  constructor(url: string, protocols: string[] = [], handlers: TxWebSocketHandlers = {}, nativeModule?: TxWebSocketNativeModule | null) {
    const resolved = nativeModule ?? getTxWebSocketModule();
    if (!resolved) {
      throw new Error("TxWebSocket native module is not linked in this runtime.");
    }
    this.mod = resolved;
    this.id = this.mod.connect(url, protocols);
    this.subs = [
      this.mod.addListener("open", (event) => {
        if (event?.id === this.id) handlers.onOpen?.();
      }),
      this.mod.addListener("message", (event) => {
        if (event?.id !== this.id) return;
        if (event.text !== undefined) handlers.onMessage?.(event.text);
        else if (event.data !== undefined) handlers.onMessage?.(event.data);
      }),
      this.mod.addListener("wsError", (event) => {
        if (event?.id === this.id) handlers.onError?.(event.message);
      }),
      // Legacy fallback for older native binaries compiled before the event was namespaced.
      this.mod.addListener("error", (event) => {
        if (event?.id === this.id) handlers.onError?.(event.message);
      }),
      this.mod.addListener("close", (event) => {
        if (event?.id !== this.id) return;
        this.cleanup();
        handlers.onClose?.({ code: event.code, reason: event.reason, wasClean: event.wasClean });
      }),
    ];
  }

  send(data: string | Uint8Array): void {
    if (this.closed) return;
    if (typeof data === "string") {
      this.mod.sendText(this.id, data);
    } else {
      this.mod.sendBinary(this.id, data);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.mod.close(this.id, code, reason);
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    for (const sub of this.subs) sub.remove();
  }
}
