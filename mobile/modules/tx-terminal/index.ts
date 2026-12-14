/**
 * TypeScript bridge for `TxTerminalSurface` (`libghostty-vt` native module) with
 * automatic fallback to TerminalX's existing headless `@xterm/headless`
 * `TerminalScreen` when the native module is not linked (Expo Go, Jest, Vitest, web).
 *
 * MIT License — TerminalX Mobile.
 */
import { requireOptionalNativeModule } from "expo";
import { TerminalScreen, type Row, type ScreenModes } from "../../src/terminal/screen";

export type TxTerminalBackend = "libghostty-vt" | "xterm-headless";

export interface TxTerminalNativeModule {
  engine?: string;
  hardwareKeyRevision?: number;
  outputRevision?: number;
  /** True only when the linked native view actually draws terminal glyphs (not a buffer-only stub). */
  rendersGlyphs?: boolean;
}

export interface TxTerminalViewHandle {
  writeOutput(data: string, reset: boolean): Promise<void>;
  resetInput(): Promise<void>;
  captureVisible(): Promise<string>;
}

export interface TxTerminalSessionOptions {
  cols?: number;
  rows?: number;
  scrollback?: number;
  /** Optional native view ref when mounted inside a native build. */
  nativeView?: TxTerminalViewHandle | null;
  /** Optional override for testing native vs fallback detection. */
  nativeModule?: TxTerminalNativeModule | null;
}

export interface TxTerminalSession {
  readonly backend: TxTerminalBackend;
  readonly cols: number;
  readonly rows: number;
  writeOutput(data: string, reset?: boolean): Promise<void>;
  resize(cols: number, rows: number): void;
  modes(): ScreenModes;
  lines(): Row[];
  viewport(): Row[];
  captureVisibleOutput(): Promise<string>;
  dispose(): void;
}

export function getTxTerminalNativeModule(): TxTerminalNativeModule | null {
  try {
    return requireOptionalNativeModule<TxTerminalNativeModule>("TxTerminalSurface");
  } catch {
    return null;
  }
}

export function isNativeTerminalAvailable(): boolean {
  return getTxTerminalNativeModule() !== null;
}

/**
 * Strips unsafe control bytes (NUL, BEL, ESC, etc.) and normalizes LF/CRLF to CR
 * before pasting into a remote PTY, optionally wrapping in bracketed paste markers.
 */
export function encodeTerminalPaste(text: string, bracketedPaste = false): string {
  // Preserve tabs (\x09) and newlines (\x0a/\x0d), strip other C0/C1 control chars.
  const safe = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  const normalized = safe.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  return bracketedPaste ? `\x1b[200~${normalized}\x1b[201~` : normalized;
}

export interface StickyModifiers {
  ctrl?: boolean;
  alt?: boolean;
}

/**
 * Encodes a key press with sticky mobile toolbar modifiers (Ctrl / Alt) into
 * standard VT / CSI escape sequences.
 */
export function encodeStickyModifiedKey(key: string, modifiers: StickyModifiers): string {
  const { ctrl = false, alt = false } = modifiers;

  const arrowCodes: Record<string, string> = {
    ArrowUp: "A",
    ArrowDown: "B",
    ArrowRight: "C",
    ArrowLeft: "D",
  };
  if (key in arrowCodes) {
    const code = arrowCodes[key];
    const modParam = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0);
    return modParam > 1 ? `\x1b[1;${modParam}${code}` : `\x1b[${code}`;
  }

  if (key.length === 1) {
    let seq = key;
    if (ctrl) {
      const upper = key.toUpperCase().charCodeAt(0);
      if (upper >= 64 && upper <= 95) {
        seq = String.fromCharCode(upper - 64);
      }
    }
    if (alt) {
      seq = `\x1b${seq}`;
    }
    return seq;
  }

  return key;
}

/**
 * Creates a terminal session that routes imperative writes and viewport captures
 * through native `libghostty-vt` (`TxTerminalSurface`) when linked, or falls back
 * transparently to `@xterm/headless` (`TerminalScreen`) in Expo Go / tests / web.
 */
export function createTxTerminalSession(options: TxTerminalSessionOptions = {}): TxTerminalSession {
  const cols = options.cols ?? 80;
  const rows = options.rows ?? 24;
  const nativeModule = options.nativeModule !== undefined ? options.nativeModule : getTxTerminalNativeModule();
  const nativeView = options.nativeView ?? null;
  const useNative = nativeModule !== null && nativeView !== null;

  // Keep a headless screen instance for fallback mode (and mode tracking).
  let screen = new TerminalScreen(cols, rows, options.scrollback);
  let disposed = false;

  const rowsToPlainText = (rowList: Row[]): string =>
    rowList
      .map((row) => row.spans.map((span) => span.text).join("").trimEnd())
      .join("\n")
      .trimEnd();

  return {
    backend: useNative ? "libghostty-vt" : "xterm-headless",
    get cols() {
      return screen.cols;
    },
    get rows() {
      return screen.rows;
    },
    async writeOutput(data: string, reset = false): Promise<void> {
      if (disposed) return;
      if (reset) {
        const nextCols = screen.cols;
        const nextRows = screen.rows;
        screen.dispose();
        screen = new TerminalScreen(nextCols, nextRows, options.scrollback);
      }
      if (useNative && nativeView) {
        await nativeView.writeOutput(data, reset);
      }
      if (data) {
        await screen.write(data);
      }
    },
    resize(nextCols: number, nextRows: number): void {
      if (disposed) return;
      screen.resize(nextCols, nextRows);
    },
    modes(): ScreenModes {
      return screen.modes();
    },
    lines(): Row[] {
      return screen.lines();
    },
    viewport(): Row[] {
      return screen.viewport();
    },
    async captureVisibleOutput(): Promise<string> {
      if (disposed) return "";
      if (useNative && nativeView) {
        return nativeView.captureVisible();
      }
      return rowsToPlainText(screen.viewport());
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      screen.dispose();
    },
  };
}
