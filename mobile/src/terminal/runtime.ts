import {
  createTxTerminalSession,
  encodeStickyModifiedKey,
  encodeTerminalPaste,
  getTxTerminalNativeModule,
  isNativeTerminalAvailable,
  type StickyModifiers,
  type TxTerminalBackend,
  type TxTerminalNativeModule,
  type TxTerminalSession,
  type TxTerminalViewHandle,
} from "../../modules/tx-terminal";
import { controlSequence, keySequence, type TerminalKey } from "./keys";
import type { Row, ScreenModes } from "./screen";

export {
  getTxTerminalNativeModule,
  isNativeTerminalAvailable,
  type StickyModifiers,
  type TxTerminalBackend,
  type TxTerminalNativeModule,
  type TxTerminalSession,
  type TxTerminalViewHandle,
};

export interface TerminalRuntimeOptions {
  cols?: number;
  rows?: number;
  scrollback?: number;
  /** Mounted native TxTerminalView handle when native surface is linked. */
  nativeView?: TxTerminalViewHandle | null;
  /** Optional override for deterministic native vs fallback selection in tests. */
  nativeModule?: TxTerminalNativeModule | null;
  /** Called once if an imperative native view call fails and runtime falls back to headless. */
  onNativeError?: (error: unknown) => void;
}

export interface TerminalRuntimeSession extends TxTerminalSession {
  /** Whether the active screen buffer has scrollback history of its own. */
  hasHistory(): boolean;
  /** True if native view calls failed at runtime and output fell back to headless emulation. */
  readonly nativeDegraded: boolean;
}

const ARROW_KEY_NAMES: Partial<Record<TerminalKey, string>> = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};

function rowsToPlainText(rows: Row[]): string {
  return rows
    .map((row) => row.spans.map((span) => span.text).join("").trimEnd())
    .join("\n")
    .trimEnd();
}

/**
 * Creates a terminal session backed by native `libghostty-vt` (`TxTerminalSurface`)
 * when both the native module and mounted view handle are available, otherwise
 * falling back transparently to `@xterm/headless` (`TerminalScreen`).
 *
 * Imperative native calls are guarded so a native view error degrades cleanly to
 * the headless screen without dropping output or crashing the pane.
 */
export function createTerminalRuntimeSession(options: TerminalRuntimeOptions = {}): TerminalRuntimeSession {
  let degraded = false;
  let notified = false;
  const markDegraded = (error: unknown) => {
    degraded = true;
    if (!notified) {
      notified = true;
      options.onNativeError?.(error);
    }
  };

  const nativeView = options.nativeView ?? null;
  const guardedView: TxTerminalViewHandle | null = nativeView
    ? {
        async writeOutput(data: string, reset: boolean): Promise<void> {
          if (degraded) return;
          try {
            await nativeView.writeOutput(data, reset);
          } catch (error) {
            markDegraded(error);
          }
        },
        async resetInput(): Promise<void> {
          if (degraded) return;
          try {
            await nativeView.resetInput();
          } catch (error) {
            markDegraded(error);
          }
        },
        async captureVisible(): Promise<string> {
          if (degraded) return "";
          try {
            return await nativeView.captureVisible();
          } catch (error) {
            markDegraded(error);
            return "";
          }
        },
      }
    : null;

  const session = createTxTerminalSession({
    cols: options.cols,
    rows: options.rows,
    scrollback: options.scrollback,
    nativeModule: options.nativeModule,
    nativeView: guardedView,
  });

  return {
    get backend(): TxTerminalBackend {
      return degraded ? "xterm-headless" : session.backend;
    },
    get cols(): number {
      return session.cols;
    },
    get rows(): number {
      return session.rows;
    },
    get nativeDegraded(): boolean {
      return degraded;
    },
    writeOutput(data: string, reset = false): Promise<void> {
      return session.writeOutput(data, reset);
    },
    resize(cols: number, rows: number): void {
      session.resize(cols, rows);
    },
    modes(): ScreenModes {
      return session.modes();
    },
    lines(): Row[] {
      return session.lines();
    },
    viewport(): Row[] {
      return session.viewport();
    },
    hasHistory(): boolean {
      if (session.modes().alternate) return false;
      return session.lines().length > session.viewport().length;
    },
    async captureVisibleOutput(): Promise<string> {
      if (degraded) return rowsToPlainText(session.viewport());
      const captured = await session.captureVisibleOutput();
      return degraded ? rowsToPlainText(session.viewport()) : captured;
    },
    dispose(): void {
      session.dispose();
    },
  };
}

/**
 * Encodes a toolbar key press, applying sticky Ctrl/Alt modifiers to cursor
 * keys via `encodeStickyModifiedKey` while preserving terminal application-cursor
 * mode for unmodified keys.
 */
export function encodeTerminalKeyInput(
  key: TerminalKey,
  modes: Pick<ScreenModes, "applicationCursorKeys">,
  modifiers: StickyModifiers = {},
): string {
  const arrow = ARROW_KEY_NAMES[key];
  if (arrow && (modifiers.ctrl || modifiers.alt)) {
    return encodeStickyModifiedKey(arrow, modifiers);
  }
  return keySequence(key, modes);
}

/**
 * Encodes typed text in direct mode, applying sticky Ctrl/Alt modifiers to single
 * characters (supporting Ctrl+Space/2/?/8 via `controlSequence` as well as
 * Ctrl/Alt combinations via `encodeStickyModifiedKey`).
 */
export function encodeTerminalTypedInput(
  text: string,
  modifiers: StickyModifiers = {},
): { data: string; consumedModifiers: boolean } {
  const ctrl = !!modifiers.ctrl;
  const alt = !!modifiers.alt;
  if ((!ctrl && !alt) || text.length !== 1) {
    return { data: text, consumedModifiers: false };
  }
  if (ctrl) {
    const ctrlSeq = controlSequence(text);
    if (ctrlSeq !== null) {
      return { data: alt ? `\x1b${ctrlSeq}` : ctrlSeq, consumedModifiers: true };
    }
  }
  return {
    data: encodeStickyModifiedKey(text, { ctrl, alt }),
    consumedModifiers: true,
  };
}

/**
 * Encodes buffered or pasted terminal text: strips unsafe control bytes,
 * normalizes line endings to CR, and wraps in bracketed paste markers when active.
 */
export function encodeTerminalBufferedInput(
  text: string,
  modes: Pick<ScreenModes, "bracketedPaste">,
): string {
  return encodeTerminalPaste(text, modes.bracketedPaste);
}
