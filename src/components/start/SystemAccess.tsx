import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Bell, Folder, Keyboard, Mic, Monitor } from "@/icons";
import { Button } from "@/components/ui/button";
import { fetchNotificationOsStatus, openNotificationSettings, type NotificationOsStatus } from "@/components/ui/NotificationsOffCard";
import { Row, Rows, StateWord } from "@/components/ui/page";
import { api, errorMessage, type ComputerPermissionId, type ComputerPermissionStatus } from "@/lib/api";
import { onAppResume } from "@/lib/appResume";
import { familyNow } from "@/lib/platform";

const PRIVACY = "x-apple.systempreferences:com.apple.preference.security?";

/**
 * Everything TerminalX can ask the system for: what it is for, and how it stands. Nothing here is asked for up
 * front. Where the system will not say how a permission stands, the row says when it is asked instead of guessing.
 */
export function SystemAccess() {
  const family = familyNow();
  const mac = family === "macos";
  const [notifications, setNotifications] = useState<NotificationOsStatus | null>(null);
  const [computer, setComputer] = useState<ComputerPermissionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    void fetchNotificationOsStatus(family).then(setNotifications, () => {});
    void api.computerPermissionStatus().then((next) => { if (next && "platform" in next) setComputer(next); }, () => {});
  }, [family]);
  useEffect(() => {
    refresh();
    // The person comes back from the system's settings with a new answer.
    return onAppResume(refresh);
  }, [refresh]);

  const open = (url: string) => void openUrl(url).catch((cause) => setError(errorMessage(cause)));
  const allow = async (id: ComputerPermissionId) => {
    setError(null);
    try {
      const next = await api.computerOpenPermission(id);
      if (next && "platform" in next) setComputer(next);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };
  const whenNeeded = <StateWord tone="neutral">Asked when needed</StateWord>;
  const helper = (id: ComputerPermissionId) => {
    const status = computer?.permissions?.find((entry) => entry.id === id)?.status;
    return {
      state: status === "granted" ? <StateWord tone="done">Allowed</StateWord> : whenNeeded,
      actions: status === "granted" || computer?.helperUnavailableReason ? undefined
        : <Button size="sm" variant="ghost" aria-label={id === "accessibility" ? "Allow Accessibility" : "Allow Screen Recording"} onClick={() => void allow(id)}>Allow…</Button>,
    };
  };
  const asked = notifications?.permission;

  return (
    <div className="@container/page flex flex-col gap-2" data-testid="system-access">
      <Rows label="System permissions">
        <Row
          lead={<Bell aria-hidden />}
          title="Notifications"
          note="To tell you when a session needs you or is done"
          state={asked === "granted" ? <StateWord tone="done">Allowed</StateWord> : asked === "denied" ? <StateWord tone="attention">Off</StateWord> : whenNeeded}
          actions={asked === "denied" ? (
            <Button size="sm" variant="ghost" onClick={() => void openNotificationSettings(family).then((result) => setError(result.ok ? null : result.message))}>Open settings</Button>
          ) : undefined}
          keepActions
        />
        <Row
          lead={<Mic aria-hidden />}
          title="Microphone"
          note="To write down what you say to it"
          state={whenNeeded}
          actions={mac ? <Button size="sm" variant="ghost" aria-label="Open microphone settings" onClick={() => open(`${PRIVACY}Privacy_Microphone`)}>Open settings</Button> : undefined}
          keepActions
        />
        {mac && (
          <Row
            lead={<Folder aria-hidden />}
            title="Files and folders"
            note="When an agent opens Desktop, Documents and such"
            state={whenNeeded}
            actions={<Button size="sm" variant="ghost" aria-label="Open files and folders settings" onClick={() => open(`${PRIVACY}Privacy_FilesAndFolders`)}>Open settings</Button>}
            keepActions
          />
        )}
        {computer?.platform === "macos" && computer.permissions?.length > 0 && <>
          <Row lead={<Keyboard aria-hidden />} title="Accessibility" note="Only to let agents press and type in other apps" {...helper("accessibility")} keepActions />
          <Row lead={<Monitor aria-hidden />} title="Screen Recording" note="Only to let agents see other apps' windows" {...helper("screenshots")} keepActions />
        </>}
      </Rows>
      {error && <p role="alert" className="text-body text-destructive">{error}</p>}
    </div>
  );
}
