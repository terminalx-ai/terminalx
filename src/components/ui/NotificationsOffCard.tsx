import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { getIdentifier } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Bell, BellSlash, Moon, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { familyNow, profileFor, type PlatformFamily } from "@/lib/platform";

/**
 * "Notifications are off for TerminalX" (PRO-327). A session needs the reader
 * and macOS blocks the app's banners and dock badge, so the reader is told
 * here instead, with the way to turn them back on.
 *
 * What is shown lives here; when to show it is `@/lib/notify`'s to decide: it
 * raises the card when a waiting session finds notifications off, and clears
 * it when they are allowed again. "Not now" hides it for the rest of this run
 * of the app, never for good.
 */
export interface NotificationsOff {
  sessionId: string;
  sessionTitle: string;
}

let shown: NotificationsOff | null = null;
let hiddenForRun = false;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const emit = () => {
  for (const listener of listeners) listener();
};

export function showNotificationsOff(next: NotificationsOff) {
  if (hiddenForRun) return;
  shown = next;
  emit();
}

export function clearNotificationsOff() {
  if (!shown) return;
  shown = null;
  emit();
}

/** "Not now": nothing more about it until the app is started again. */
export function hideNotificationsOffForRun() {
  hiddenForRun = true;
  clearNotificationsOff();
}

export const notificationsOffHidden = () => hiddenForRun;

export function resetNotificationsOffForTest() {
  shown = null;
  hiddenForRun = false;
  emit();
}

export function useNotificationsOff(): NotificationsOff | null {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => shown,
    () => shown,
  );
}

export type OpenNotificationSettingsResult =
  | { ok: true }
  | { ok: false; message: string };

export type NotificationPermissionState = "granted" | "denied" | "ask" | "unknown";

export interface NotificationOsStatus {
  permission: NotificationPermissionState;
  doNotDisturb: boolean;
  settingsDeepLinkSupported: boolean;
}

/** Query the native OS notification status (falling back to `notification_permission`). */
export async function fetchNotificationOsStatus(
  family: PlatformFamily | null = familyNow(),
): Promise<NotificationOsStatus> {
  try {
    const status = await invoke<NotificationOsStatus>("notification_os_status");
    if (status && typeof status.permission === "string") return status;
  } catch {
    /* fall back to legacy permission command */
  }
  try {
    const raw = await invoke<string>("notification_permission");
    const permission: NotificationPermissionState =
      raw === "granted" || raw === "denied" || raw === "ask" ? raw : "unknown";
    return {
      permission,
      doNotDisturb: false,
      settingsDeepLinkSupported: family === "macos" || family === "windows",
    };
  } catch {
    return {
      permission: "unknown",
      doNotDisturb: false,
      settingsDeepLinkSupported: family === "macos" || family === "windows",
    };
  }
}

/** Open the OS notification settings pane for TerminalX, or return guidance when the OS has no direct URL scheme. */
export async function openNotificationSettings(family: PlatformFamily | null = familyNow()): Promise<OpenNotificationSettingsResult> {
  if (family === "macos") {
    let id = "";
    try {
      id = await getIdentifier();
    } catch {
      /* not inside the app: the Notifications pane without the app selected */
    }
    const url = `x-apple.systempreferences:com.apple.Notifications-Settings.extension${typeof id === "string" && id ? `?id=${encodeURIComponent(id)}` : ""}`;
    try {
      await openUrl(url);
      return { ok: true };
    } catch {
      try {
        await invoke("open_notification_settings");
        return { ok: true };
      } catch {
        return { ok: false, message: "Could not open System Settings. Open System Settings › Notifications › TerminalX manually." };
      }
    }
  }
  if (family === "windows") {
    try {
      await openUrl("ms-settings:notifications");
      return { ok: true };
    } catch {
      try {
        await invoke("open_notification_settings");
        return { ok: true };
      } catch {
        return { ok: false, message: "Could not open Windows Settings. Open Settings › System › Notifications manually." };
      }
    }
  }
  try {
    await invoke("open_notification_settings");
    return { ok: true };
  } catch {
    return {
      ok: false,
      message: "Open your desktop environment’s Settings › Notifications and allow notifications for TerminalX.",
    };
  }
}

export function NotificationsOffCard() {
  const off = useNotificationsOff();
  const [feedback, setFeedback] = useState<string | null>(null);
  if (!off) return null;
  const family = familyNow();
  const currentProfile = profileFor(family);
  const title = off.sessionTitle.trim() || "A session";
  const canOpenDirectly = family === "macos" || family === "windows";
  const openSettingsLabel = family === "windows" ? "Open Notification Settings" : "Open System Settings";

  const handleOpenSettings = async () => {
    setFeedback(null);
    const result = await openNotificationSettings(family);
    if (!result.ok) setFeedback(result.message);
  };

  return (
    <div
      role="alert"
      data-notifications-off
      className="pointer-events-auto flex items-start gap-3 rounded-xl bg-popover p-3.5 text-sm text-popover-foreground tx-elevated animate-fade-in"
    >
      {/* Amber, as screen 17.12 draws it. PRO-400's table asked for the muted colour; the owner kept the screen's. */}
      <span
        aria-hidden
        className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-control border border-pill-waiting-border bg-pill-waiting-bg"
      >
        <BellSlash data-notifications-off-icon className="size-3.5 text-warning" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <div className="font-medium tracking-[-0.01em] text-foreground">
            Notifications are off for TerminalX
          </div>
          <span className="tx-status-pill tx-pill-waiting text-2xs">Action needed</span>
        </div>
        <div className="mt-1 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          “{title}” needs your approval, but {family === "macos" ? "macOS blocks TerminalX banners and the dock badge" : `${currentProfile.osName} blocks TerminalX notifications`}.
        </div>
        {!canOpenDirectly && (
          <div className="mt-1.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            Enable notifications for TerminalX in your desktop environment’s Settings › Notifications.
          </div>
        )}
        {feedback && (
          <p role="status" className="mt-1.5 text-xs text-destructive [overflow-wrap:anywhere]">
            {feedback}
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {canOpenDirectly && (
            <Button variant="outline" size="sm" className="border-border-control bg-surface-subtle hover:bg-surface-hover" onClick={() => void handleOpenSettings()}>
              {openSettingsLabel}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={hideNotificationsOffForRun}>
            Not now
          </Button>
        </div>
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={clearNotificationsOff}
        className="rounded-control p-1 text-faint outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/**
 * Settings → Notifications status card (PRO-607).
 * Shows real OS permission state (including macOS alertStyle/alertSetting and
 * Focus/Do Not Disturb) with a 1-click "Open System Notification Settings" button.
 */
export function NotificationSettingsStatusCard({
  status: statusOverride,
}: {
  status?: NotificationOsStatus | null;
} = {}) {
  const [loadedStatus, setLoadedStatus] = useState<NotificationOsStatus | null>(statusOverride ?? null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const family = familyNow();
  const currentProfile = profileFor(family);

  const refresh = useCallback(async () => {
    if (statusOverride !== undefined) return;
    const next = await fetchNotificationOsStatus(family);
    setLoadedStatus(next);
  }, [family, statusOverride]);

  useEffect(() => {
    if (statusOverride !== undefined) {
      setLoadedStatus(statusOverride);
      return;
    }
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh, statusOverride]);

  const status = statusOverride !== undefined ? statusOverride : loadedStatus;
  if (!status) return null;
  if (status.permission === "unknown" && !status.doNotDisturb && !status.settingsDeepLinkSupported) {
    return null;
  }

  const isDenied = status.permission === "denied";
  const isAsk = status.permission === "ask";
  const isDnd = status.doNotDisturb;

  const headline = isDenied
    ? "System notifications are off for TerminalX"
    : isAsk
      ? "System notification permission not set"
      : isDnd
        ? "Focus / Do Not Disturb is active"
        : status.permission === "granted"
          ? "System notifications are allowed"
          : "System notification settings";

  const detail = isDenied
    ? `${currentProfile.osName} is blocking TerminalX alerts or banners. Turn them on in System Notification Settings.`
    : isAsk
      ? `TerminalX has not been authorized in ${currentProfile.osName} Notification Settings yet.`
      : isDnd
        ? "Banners are paused while Focus / Do Not Disturb is enabled on this device."
        : status.permission === "granted"
          ? "Click any desktop banner to jump directly to the session and pane that raised it."
          : `Manage TerminalX banner and alert preferences in ${currentProfile.osName} Notification Settings.`;

  const handleOpenSettings = async () => {
    setFeedback(null);
    const result = await openNotificationSettings(family);
    if (!result.ok) setFeedback(result.message);
  };

  const statusPill = isDenied
    ? { label: "Blocked", tone: "tx-pill-waiting" }
    : isAsk
      ? { label: "Not set", tone: "tx-pill-waiting" }
      : isDnd
        ? { label: "Paused", tone: "tx-pill-neutral" }
        : status.permission === "granted"
          ? { label: "Allowed", tone: "tx-pill-success" }
          : null;

  const iconContainerClass = isDenied || isAsk
    ? "border-pill-waiting-border bg-pill-waiting-bg text-warning"
    : isDnd
      ? "border-pill-neutral-border bg-pill-neutral-bg text-muted-foreground"
      : status.permission === "granted"
        ? "border-pill-success-border bg-pill-success-bg text-add"
        : "border-border-subtle bg-background/70 text-muted-foreground";

  return (
    <div
      data-notification-settings-status={status.permission}
      data-notification-dnd={isDnd ? "true" : "false"}
      role={isDenied ? "alert" : "status"}
      className={
        isDenied
          ? "mb-3 flex flex-wrap items-center justify-between gap-3 rounded-panel border border-pill-waiting-border bg-surface-subtle px-3.5 py-3 text-xs"
          : "mb-3 flex flex-wrap items-center justify-between gap-3 tx-card-calm px-3.5 py-3 text-xs"
      }
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span
          aria-hidden
          className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-control border ${iconContainerClass}`}
        >
          {isDenied ? (
            <BellSlash className="size-3.5" aria-hidden />
          ) : isDnd ? (
            <Moon className="size-3.5" aria-hidden />
          ) : (
            <Bell className="size-3.5" aria-hidden />
          )}
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">{headline}</span>
            {statusPill && (
              <span
                data-notification-status-pill
                className={`tx-status-pill ${statusPill.tone} text-2xs`}
              >
                {statusPill.label}
              </span>
            )}
          </div>
          <div className="mt-0.5 leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{detail}</div>
          {feedback && (
            <p className="mt-1.5 text-destructive [overflow-wrap:anywhere]">{feedback}</p>
          )}
        </div>
      </div>
      {(status.settingsDeepLinkSupported || family === "macos" || family === "windows") && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 border-border-control bg-background/75 hover:bg-surface-hover"
          onClick={() => void handleOpenSettings()}
        >
          Open System Notification Settings
        </Button>
      )}
    </div>
  );
}
