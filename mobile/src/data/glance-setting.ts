import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useSyncExternalStore } from "react";

/** What the top of Sessions says besides what needs the person. */
export interface GlanceSetting {
  machines: boolean;
  usage: boolean;
}

/**
 * The limits are what a person cannot see coming. Machines is off at first: with one computer it says nothing, and
 * with more it keeps the phone connected to all of them.
 */
export const GLANCE_DEFAULT: GlanceSetting = { machines: false, usage: true };

const KEY = "terminalx:sessions-glance:v1";
const listeners = new Set<() => void>();
let current = GLANCE_DEFAULT;
let read: Promise<void> | null = null;

function load(): Promise<void> {
  read ??= AsyncStorage.getItem(KEY).then((saved) => {
    // Changed before it was read: the change stands.
    if (!saved || current !== GLANCE_DEFAULT) return;
    const value = JSON.parse(saved) as Partial<GlanceSetting> | null;
    current = {
      machines: typeof value?.machines === "boolean" ? value.machines : GLANCE_DEFAULT.machines,
      usage: typeof value?.usage === "boolean" ? value.usage : GLANCE_DEFAULT.usage,
    };
    for (const listener of [...listeners]) listener();
  }).catch(() => undefined);
  return read;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  void load();
  return () => { listeners.delete(listener); };
};
const snapshot = () => current;

export function useGlanceSetting(): [GlanceSetting, (patch: Partial<GlanceSetting>) => void] {
  const setting = useSyncExternalStore(subscribe, snapshot, snapshot);
  const change = useCallback((patch: Partial<GlanceSetting>) => {
    current = { ...current, ...patch };
    for (const listener of [...listeners]) listener();
    void AsyncStorage.setItem(KEY, JSON.stringify(current)).catch(() => undefined);
  }, []);
  return [setting, change];
}
