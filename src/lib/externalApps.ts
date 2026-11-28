import { useEffect, useMemo, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { errorMessage, fs } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";

export type ExternalAppCategory = "editor" | "ide" | "terminal" | "git";

export interface ExternalApp {
  id: string;
  name: string;
  category: ExternalAppCategory;
  bundleId?: string | null;
  icon?: string | null;
  supportsLine: boolean;
}

export interface OpenExternalTarget {
  path: string;
  line?: number;
  col?: number;
}

interface StoreState {
  apps: ExternalApp[];
  loaded: boolean;
  loading: boolean;
}

let state: StoreState = { apps: [], loaded: false, loading: false };
let inflight: Promise<ExternalApp[]> | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
function emit() {
  for (const listener of [...listeners]) listener();
}

export function resetExternalAppsForTest() {
  state = { apps: [], loaded: false, loading: false };
  inflight = null;
  emit();
}

export function loadExternalApps(refresh = false): Promise<ExternalApp[]> {
  if (!refresh && state.loaded) return Promise.resolve(state.apps);
  if (!refresh && inflight) return inflight;
  state = { ...state, loading: true };
  const req = invoke<ExternalApp[]>("external_apps_list", { refresh })
    .then((apps) => {
      const list = Array.isArray(apps) ? apps : [];
      const changed = list.length !== state.apps.length || list.some((a, i) => a.id !== state.apps[i]?.id || a.icon !== state.apps[i]?.icon);
      state = { apps: list, loaded: true, loading: false };
      if (changed) emit();
      return list;
    })
    .catch(() => {
      state = { ...state, loaded: true, loading: false };
      return state.apps;
    })
    .finally(() => {
      if (inflight === req) inflight = null;
    });
  inflight = req;
  return req;
}

/** Order installed apps MRU-first, keeping the persisted default app first when installed. */
export function orderExternalApps(
  apps: readonly ExternalApp[],
  defaultAppId: string | null | undefined,
  recentIds: readonly string[] | null | undefined,
): ExternalApp[] {
  const rank = new Map<string, number>();
  let order = 0;
  if (defaultAppId) rank.set(defaultAppId, order++);
  for (const id of recentIds ?? []) {
    if (!rank.has(id)) rank.set(id, order++);
  }
  return [...apps].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

/** Record an external app as the new default and move it to the front of MRU. */
export function rememberExternalApp(appId: string): void {
  const prefs = getPrefs();
  const nextRecent = [appId, ...prefs.recentExternalApps.filter((id) => id !== appId)].slice(0, 12);
  setPrefs({ defaultExternalApp: appId, recentExternalApps: nextRecent });
}

export function resolveDefaultExternalApp(
  apps: readonly ExternalApp[],
  defaultAppId: string | null | undefined,
  recentIds: readonly string[] | null | undefined,
): ExternalApp | null {
  if (!apps.length) return null;
  if (defaultAppId) {
    const exact = apps.find((app) => app.id === defaultAppId);
    if (exact) return exact;
  }
  for (const id of recentIds ?? []) {
    const hit = apps.find((app) => app.id === id);
    if (hit) return hit;
  }
  return apps[0] ?? null;
}

export function useExternalApps(enabled = true) {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => state);
  const prefs = usePrefs();
  useEffect(() => {
    if (enabled && !snapshot.loaded && !snapshot.loading) {
      void loadExternalApps(false);
    }
  }, [enabled, snapshot.loaded, snapshot.loading]);

  const ordered = useMemo(
    () => orderExternalApps(snapshot.apps, prefs.defaultExternalApp, prefs.recentExternalApps),
    [snapshot.apps, prefs.defaultExternalApp, prefs.recentExternalApps],
  );
  const defaultApp = useMemo(
    () => resolveDefaultExternalApp(ordered, prefs.defaultExternalApp, prefs.recentExternalApps),
    [ordered, prefs.defaultExternalApp, prefs.recentExternalApps],
  );

  return {
    apps: ordered,
    defaultApp,
    loaded: snapshot.loaded,
    loading: snapshot.loading,
    refresh: () => loadExternalApps(true),
  };
}

const MISSING_TERMINAL_PREFIX = "APP_NOT_FOUND:terminal:";
const MISSING_APP_PREFIX = "APP_NOT_FOUND:app:";

export async function openInExternalApp(
  appId: string,
  target: OpenExternalTarget,
  options?: { onChooseApps?: () => void },
): Promise<boolean> {
  try {
    await invoke<void>("external_apps_open", {
      appId,
      path: target.path,
      line: target.line ?? null,
      col: target.col ?? null,
    });
    rememberExternalApp(appId);
    return true;
  } catch (err) {
    const message = errorMessage(err);
    if (message.startsWith(MISSING_TERMINAL_PREFIX)) {
      const appName = message.slice(MISSING_TERMINAL_PREFIX.length) || "The selected terminal";
      showError(`${appName} is no longer installed on this computer`, undefined, {
        title: "No terminal app found",
        key: "external-app-no-terminal",
        tone: "warning",
        copy: false,
        actions: [
          ...(options?.onChooseApps
            ? [{ label: "Choose apps…", run: () => { void loadExternalApps(true); options.onChooseApps?.(); } }]
            : []),
          {
            label: "Use Terminal",
            primary: true,
            run: async () => {
              const ok = await openInExternalApp("terminal", target, options);
              if (ok) void loadExternalApps(true);
              return ok;
            },
          },
        ],
      });
      return false;
    }
    if (message.startsWith(MISSING_APP_PREFIX)) {
      const appName = message.slice(MISSING_APP_PREFIX.length) || "That app";
      showError(`${appName} is no longer installed`, undefined, {
        title: `${appName} not found`,
        key: `external-app-missing:${appId}`,
        tone: "warning",
        copy: false,
        actions: options?.onChooseApps
          ? [{ label: "Choose apps…", primary: true, run: () => { void loadExternalApps(true); options.onChooseApps?.(); } }]
          : undefined,
      });
      void loadExternalApps(true);
      return false;
    }
    showError("Couldn’t open in external app", err);
    return false;
  }
}

export async function openInDefaultExternalApp(
  target: OpenExternalTarget,
  options?: { onChooseApps?: () => void },
): Promise<boolean> {
  const apps = state.loaded ? state.apps : await loadExternalApps(false);
  const prefs = getPrefs();
  const chosen = resolveDefaultExternalApp(apps, prefs.defaultExternalApp, prefs.recentExternalApps);
  if (chosen) {
    return openInExternalApp(chosen.id, target, options);
  }
  try {
    await fs.openPath(target.path);
    return true;
  } catch (err) {
    showError("Couldn’t open path", err);
    return false;
  }
}
