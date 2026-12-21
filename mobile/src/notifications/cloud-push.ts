import { Platform } from "react-native";
import { AUTH_CONFIG, type CloudSession } from "../auth/protocol";
import { hostIdForPublicKey } from "../pairing/contracts";
import { loadOrCreateInstallation, readInstallation } from "../pairing/installation";
import { readHosts } from "../store/hosts";
import {
  isExtraKindEnabled,
  NOTIFICATION_KINDS,
  type NotificationKind,
  type NotificationSettings,
} from "./model";
import type { PermissionState } from "./permissions";
import { loadNotificationSettings } from "./store";

export type CloudPushPlatform = "ios" | "android";
export type CloudApnsEnvironment = "production" | "sandbox";
export type CloudPushEventKind = NotificationKind | "alert";

export interface CloudPushPreferences {
  enabledEventKinds: CloudPushEventKind[];
  mutedHostIds: string[];
}

export interface PushHostSummary {
  id: string;
  publicKeyB64?: string;
  relay?: { relayHostId: string };
}

const HOST_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_MUTED_HOST_IDS = 50;

/**
 * Derives the server-side per-device push filter from mobile's notification
 * settings so APNs/FCM suppresses disabled event kinds and muted Macs before
 * ever contacting Apple/Google push servers.
 */
export function cloudPushPreferencesFromSettings(
  settings: NotificationSettings,
  hosts: readonly PushHostSummary[] = [],
): CloudPushPreferences {
  const kinds = new Set<CloudPushEventKind>();
  if (settings.kinds.approval || isExtraKindEnabled(settings, "run_approval_gate")) {
    kinds.add("approval");
  }
  if (settings.kinds.question || isExtraKindEnabled(settings, "swarm_needs_you")) {
    kinds.add("question");
  }
  if (settings.kinds.finished) kinds.add("finished");
  if (settings.kinds.failed || isExtraKindEnabled(settings, "automation_failed")) {
    kinds.add("failed");
  }
  if (settings.kinds.usage_limit) kinds.add("usage_limit");
  if (settings.kinds.pr_checks_failed) kinds.add("pr_checks_failed");
  if (settings.kinds.pr_merged) kinds.add("pr_merged");

  // Honor per-session overrides on non-muted Macs so the server does not drop
  // an event that a session-level "everything" or "needsMe" override admits
  // (desktop's persisted NotificationFilter + excludeDeviceIds handles the
  // non-overridden sessions).
  for (const [hostId, overrides] of Object.entries(settings.perSession ?? {})) {
    if (settings.machines?.[hostId] === false || !overrides) continue;
    for (const mode of Object.values(overrides)) {
      if (mode === "everything") {
        for (const kind of NOTIFICATION_KINDS) kinds.add(kind);
      } else if (mode === "needsMe") {
        kinds.add("approval");
        kinds.add("question");
      }
    }
  }

  if (kinds.size > 0) kinds.add("alert");

  const hostById = new Map<string, PushHostSummary>();
  for (const host of hosts) hostById.set(host.id, host);

  const muted = new Set<string>();
  for (const [hostId, enabled] of Object.entries(settings.machines ?? {})) {
    if (enabled !== false) continue;
    const host = hostById.get(hostId);
    const relayHostId =
      host?.relay?.relayHostId ??
      (host?.publicKeyB64 ? hostIdForPublicKey(host.publicKeyB64) : null);
    if (relayHostId && HOST_ID_PATTERN.test(relayHostId)) {
      muted.add(relayHostId);
    }
    if (HOST_ID_PATTERN.test(hostId)) {
      muted.add(hostId);
    }
  }

  return {
    enabledEventKinds: Array.from(kinds).sort(),
    mutedHostIds: Array.from(muted).sort().slice(0, MAX_MUTED_HOST_IDS),
  };
}

const PUSH_REGISTER_PATH = "/v1/mobile/push/register";
const PUSH_REQUEST_TIMEOUT_MS = 10_000;

let lastRegisteredKey: string | null = null;
let currentPushRelayDeviceId: string | null = null;
let syncEpoch = 0;

export function getPushEncryptionDeviceId(): string | null {
  return currentPushRelayDeviceId;
}

export function setPushEncryptionDeviceId(relayDeviceId: string | null): void {
  const trimmed = relayDeviceId?.trim() ?? "";
  currentPushRelayDeviceId = trimmed.length > 0 ? trimmed : null;
}
let pendingUnregister: Promise<unknown> | null = null;
const activeSyncPromises = new Set<Promise<unknown>>();
const activeSyncControllers = new Set<AbortController>();

export function resolveCloudPushOrigin(sessionEndpoint: string = AUTH_CONFIG.sessionEndpoint): string | null {
  try {
    return new URL(sessionEndpoint).origin;
  } catch {
    return null;
  }
}

export function resolveCloudPushPlatform(os?: string): CloudPushPlatform | null {
  let resolved = os;
  if (resolved === undefined) {
    try {
      resolved = Platform?.OS;
    } catch {
      return null;
    }
  }
  if (resolved === "ios" || resolved === "android") return resolved;
  return null;
}

export function resolveApnsEnvironment(configured?: unknown): CloudApnsEnvironment {
  if (configured === "sandbox" || configured === "production") return configured;
  return typeof __DEV__ !== "undefined" && __DEV__ ? "sandbox" : "production";
}

async function detectConfiguredApnsEnvironment(): Promise<CloudApnsEnvironment> {
  const constants = await import("expo-constants").catch(() => null);
  const configured = constants?.default?.expoConfig?.extra?.apnsEnvironment;
  return resolveApnsEnvironment(configured);
}

async function withUnauthorizedRetry(
  initialToken: string,
  send: (accessToken: string) => Promise<{ ok: boolean; status: number | null }>,
  onUnauthorized?: () => Promise<string | null>,
  canRetry: () => boolean = () => true,
): Promise<{ ok: boolean; status: number | null }> {
  let result = await send(initialToken);
  if (result.status === 401 && onUnauthorized && canRetry()) {
    const refreshedToken = await onUnauthorized().catch(() => null);
    if (refreshedToken && refreshedToken !== initialToken && canRetry()) {
      result = await send(refreshedToken);
    }
  }
  return result;
}

function registerUrl(origin: string): string {
  return new URL(PUSH_REGISTER_PATH, `${origin.replace(/\/+$/, "")}/`).toString();
}

async function sendRegisterRequest(params: {
  origin: string;
  accessToken: string;
  relayDeviceId: string;
  platform: CloudPushPlatform;
  pushToken: string;
  apnsEnvironment?: CloudApnsEnvironment;
  enabledEventKinds?: CloudPushEventKind[];
  mutedHostIds?: string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number | null }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) return { ok: false, status: null };
    params.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), PUSH_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(registerUrl(params.origin), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        relayDeviceId: params.relayDeviceId,
        platform: params.platform,
        pushToken: params.pushToken,
        ...(params.platform === "ios" && params.apnsEnvironment ? { apnsEnvironment: params.apnsEnvironment } : {}),
        ...(params.enabledEventKinds !== undefined ? { enabledEventKinds: params.enabledEventKinds } : {}),
        ...(params.mutedHostIds !== undefined ? { mutedHostIds: params.mutedHostIds } : {}),
      }),
      redirect: "error",
      signal: controller.signal,
    });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: null };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function registerCloudPushToken(params: {
  origin: string;
  accessToken: string;
  relayDeviceId: string;
  platform: CloudPushPlatform;
  pushToken: string;
  apnsEnvironment?: CloudApnsEnvironment;
  enabledEventKinds?: CloudPushEventKind[];
  mutedHostIds?: string[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<boolean> {
  return (await sendRegisterRequest(params)).ok;
}

async function sendUnregisterRequest(params: {
  origin: string;
  accessToken: string;
  relayDeviceId: string;
  platform?: CloudPushPlatform;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number | null }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PUSH_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(registerUrl(params.origin), {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        relayDeviceId: params.relayDeviceId,
        ...(params.platform ? { platform: params.platform } : {}),
      }),
      redirect: "error",
      signal: controller.signal,
    });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function unregisterCloudPushToken(params: {
  origin: string;
  accessToken: string;
  relayDeviceId: string;
  platform?: CloudPushPlatform;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  return (await sendUnregisterRequest(params)).ok;
}

export async function syncCloudPushRegistration(options: {
  session: CloudSession;
  tokenOverride?: string;
  settings?: NotificationSettings;
  hosts?: readonly PushHostSummary[];
  sessionEndpoint?: string;
  platform?: CloudPushPlatform | null;
  apnsEnvironment?: CloudApnsEnvironment;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => Promise<string | null>;
  isAllowed?: () => Promise<boolean>;
  getPermission?: () => Promise<PermissionState>;
  getDevicePushToken?: () => Promise<string | null>;
  getInstallationId?: (userId: string) => Promise<string | null>;
  getHosts?: () => Promise<readonly PushHostSummary[]>;
}): Promise<boolean> {
  // Supersede any older in-flight registration so rapid settings toggles cannot
  // commit stale preferences out of order on the server or in lastRegisteredKey.
  syncEpoch += 1;
  const epoch = syncEpoch;
  for (const prior of activeSyncControllers) prior.abort();
  const controller = new AbortController();
  activeSyncControllers.add(controller);

  const run = (async (): Promise<boolean> => {
    if (pendingUnregister) {
      await pendingUnregister.catch(() => undefined);
      if (epoch !== syncEpoch) return false;
    }

    const platform = options.platform !== undefined ? options.platform : resolveCloudPushPlatform();
    if (!platform) return false;

    const origin = resolveCloudPushOrigin(options.sessionEndpoint);
    if (!origin) return false;

    const loadedSettings =
      options.settings ??
      (options.isAllowed ? null : await loadNotificationSettings().catch(() => null));
    const allowed = options.isAllowed
      ? await options.isAllowed().catch(() => false)
      : Boolean(loadedSettings?.allow);
    if (epoch !== syncEpoch || !allowed) return false;

    let preferences: CloudPushPreferences | null = null;
    if (loadedSettings && loadedSettings.kinds && typeof loadedSettings.kinds === "object") {
      const hosts =
        options.hosts ??
        (await (options.getHosts ?? readHosts)().catch(() => [] as PushHostSummary[]));
      if (epoch !== syncEpoch) return false;
      preferences = cloudPushPreferencesFromSettings(loadedSettings, hosts);
    }

    const permission = await (
      options.getPermission ??
      (async () => {
        const mod = await import("./permissions");
        return mod.notificationPermission();
      })
    )().catch(() => "denied" as const);
    if (epoch !== syncEpoch || permission !== "granted") return false;

    if (platform === "android") {
      await import("./android-channels")
        .then((mod) => mod.ensureAndroidNotificationChannels())
        .catch(() => undefined);
      if (epoch !== syncEpoch) return false;
    }

    let pushToken = options.tokenOverride?.trim() || null;
    if (!pushToken) {
      if (options.getDevicePushToken) {
        pushToken = await options.getDevicePushToken().catch(() => null);
      } else {
        const Notifications = await import("expo-notifications").catch(() => null);
        const nativeToken = Notifications
          ? await Notifications.getDevicePushTokenAsync().catch(() => null)
          : null;
        pushToken =
          nativeToken && typeof nativeToken.data === "string" && nativeToken.data.trim().length > 0
            ? nativeToken.data.trim()
            : null;
      }
    }
    if (epoch !== syncEpoch || !pushToken) return false;

    const relayDeviceId = await (
      options.getInstallationId ??
      (async (userId: string) => (await loadOrCreateInstallation(userId)).clientInstallationId)
    )(options.session.user.userId).catch(() => null);
    if (epoch !== syncEpoch || !relayDeviceId) return false;
    currentPushRelayDeviceId = relayDeviceId;

    const apnsEnvironment =
      platform === "ios"
        ? (options.apnsEnvironment ?? (await detectConfiguredApnsEnvironment()))
        : undefined;
    if (epoch !== syncEpoch) return false;
    const prefKey = preferences
      ? `${preferences.enabledEventKinds.join(",")}|${preferences.mutedHostIds.join(",")}`
      : "";
    const cacheKey = `${options.session.user.userId}:${relayDeviceId}:${platform}:${apnsEnvironment ?? ""}:${pushToken}:${prefKey}`;
    if (lastRegisteredKey === cacheKey) return true;

    const result = await withUnauthorizedRetry(
      options.session.accessToken,
      (accessToken) =>
        sendRegisterRequest({
          origin,
          accessToken,
          relayDeviceId,
          platform,
          pushToken,
          apnsEnvironment,
          ...(preferences
            ? {
                enabledEventKinds: preferences.enabledEventKinds,
                mutedHostIds: preferences.mutedHostIds,
              }
            : {}),
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
        }),
      options.onUnauthorized,
      () => epoch === syncEpoch && !controller.signal.aborted,
    );
    if (result.ok && epoch === syncEpoch) lastRegisteredKey = cacheKey;
    return result.ok && epoch === syncEpoch;
  })();

  activeSyncPromises.add(run);
  try {
    return await run;
  } finally {
    activeSyncPromises.delete(run);
    activeSyncControllers.delete(controller);
  }
}

export async function unregisterCloudPushRegistration(options: {
  session: CloudSession;
  remote?: boolean;
  sessionEndpoint?: string;
  platform?: CloudPushPlatform | null;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => Promise<string | null>;
  readInstallationId?: (userId: string) => Promise<string | null>;
}): Promise<boolean> {
  const run = (async (): Promise<boolean> => {
    syncEpoch += 1;
    lastRegisteredKey = null;
    currentPushRelayDeviceId = null;
    for (const controller of activeSyncControllers) controller.abort();
    if (activeSyncPromises.size > 0) await Promise.allSettled(Array.from(activeSyncPromises));

    if (options.remote === false) return true;

    const platform = options.platform !== undefined ? options.platform : resolveCloudPushPlatform();
    const origin = resolveCloudPushOrigin(options.sessionEndpoint);
    if (!origin) return false;

    const relayDeviceId = await (
      options.readInstallationId ??
      (async (userId: string) => {
        const existing = await readInstallation();
        return existing?.userId === userId ? existing.clientInstallationId : null;
      })
    )(options.session.user.userId).catch(() => null);
    if (!relayDeviceId) return false;

    const result = await withUnauthorizedRetry(
      options.session.accessToken,
      (accessToken) =>
        sendUnregisterRequest({
          origin,
          accessToken,
          relayDeviceId,
          ...(platform ? { platform } : {}),
          fetchImpl: options.fetchImpl,
        }),
      options.onUnauthorized,
    );
    return result.ok;
  })();

  pendingUnregister = run;
  try {
    return await run;
  } finally {
    if (pendingUnregister === run) pendingUnregister = null;
  }
}

export function subscribeCloudPushTokenRotation(onToken: (token: string) => void): () => void {
  let disposed = false;
  let sub: { remove: () => void } | null = null;

  void import("expo-notifications")
    .then((Notifications) => {
      if (disposed || typeof Notifications.addPushTokenListener !== "function") return;
      sub = Notifications.addPushTokenListener((event) => {
        if (typeof event?.data === "string" && event.data.trim().length > 0) {
          onToken(event.data.trim());
        }
      });
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    sub?.remove();
  };
}

export function resetCloudPushRegistrationForTests(): void {
  syncEpoch += 1;
  lastRegisteredKey = null;
  currentPushRelayDeviceId = null;
  pendingUnregister = null;
  for (const controller of activeSyncControllers) controller.abort();
  activeSyncControllers.clear();
  activeSyncPromises.clear();
}
