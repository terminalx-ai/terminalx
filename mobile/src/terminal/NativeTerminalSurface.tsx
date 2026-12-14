import type { ComponentType, Ref } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import * as Expo from "expo";
import {
  getTxTerminalNativeModule,
  type TxTerminalNativeModule,
  type TxTerminalViewHandle,
} from "../../modules/tx-terminal";

export interface NativeTerminalSurfaceProps {
  terminalKey: string;
  initialBuffer?: string;
  fontSize?: number;
  fontFamily?: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  backgroundColor?: string;
  foregroundColor?: string;
  style?: StyleProp<ViewStyle>;
  onInput?: (event: { nativeEvent: { data?: string } }) => void;
  onResize?: (event: { nativeEvent: { cols?: number; rows?: number } }) => void;
  onCapture?: (event: { nativeEvent: { text?: string } }) => void;
  onPaste?: (event: { nativeEvent: { text?: string } }) => void;
}

export type NativeTerminalSurfaceComponent = ComponentType<
  NativeTerminalSurfaceProps & { ref?: Ref<TxTerminalViewHandle> }
>;

interface NativeSurfaceOverride {
  module: TxTerminalNativeModule | null;
  component: NativeTerminalSurfaceComponent | null;
}

let testOverride: NativeSurfaceOverride | null = null;
let cachedComponent: NativeTerminalSurfaceComponent | null | undefined;

/** Test hook to simulate native `TxTerminalSurface` availability or absence deterministically. */
export function setNativeTerminalSurfaceForTests(override: NativeSurfaceOverride | null): void {
  testOverride = override;
  cachedComponent = undefined;
}

/** Returns the active native `TxTerminalSurface` module metadata, or null when unlinked. */
export function getActiveNativeTerminalModule(): TxTerminalNativeModule | null {
  if (testOverride !== null) return testOverride.module;
  return getTxTerminalNativeModule();
}

/**
 * Safely resolves the native `TxTerminalSurface` view component when the native
 * Expo module is linked AND advertises glyph rendering (`rendersGlyphs === true`).
 * Returns `null` for buffer-only stubs, Expo Go, web, Vitest, or unlinked builds
 * so `TerminalPane` falls back cleanly to `@xterm/headless` + `FlatList`.
 */
export function resolveNativeTerminalSurface(): NativeTerminalSurfaceComponent | null {
  if (testOverride !== null) {
    return testOverride.module?.rendersGlyphs === true ? testOverride.component : null;
  }
  const mod = getTxTerminalNativeModule();
  if (!mod || mod.rendersGlyphs !== true) return null;
  if (cachedComponent !== undefined) return cachedComponent;
  try {
    const requireView = (Expo as { requireNativeView?: (name: string) => unknown }).requireNativeView;
    if (typeof requireView !== "function") {
      cachedComponent = null;
      return null;
    }
    const resolved = requireView("TxTerminalSurface");
    cachedComponent = resolved ? (resolved as NativeTerminalSurfaceComponent) : null;
    return cachedComponent;
  } catch {
    cachedComponent = null;
    return null;
  }
}

export function isNativeTerminalSurfaceAvailable(): boolean {
  return resolveNativeTerminalSurface() !== null;
}
