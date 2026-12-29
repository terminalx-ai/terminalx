import { AlertCircle, FolderOpen, RotateCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { fileManager, isMac } from "@/lib/platform";
import { useSettingsFile } from "@/lib/settingsFile";
import { revealSettingsPath, shownPath } from "@/components/settings/SettingSources";
import {
  dismissUnsavedShortcutToast,
  retryAllUnsavedShortcuts,
  useUnsavedShortcuts,
} from "@/lib/unsavedShortcuts";

/**
 * Toast shown when saving a keyboard shortcut fails because settings.json cannot be written (PRO-302).
 * Explains how to allow writing in Finder (or the platform file manager) and offers
 * Try again and Reveal in Finder right on the toast.
 */
export function ShortcutSaveToasts() {
  const { list, toastVisible } = useUnsavedShortcuts();
  const { file } = useSettingsFile();
  if (!toastVisible || !list.length) return null;
  const retrying = list.some((entry) => entry.retrying);
  const readOnly = list.some((entry) => entry.readOnly);
  const displayPath = file ? shownPath(file) : "settings.json";
  const revealLabel = isMac ? "Reveal in Finder" : `Reveal in ${fileManager}`;
  const instruction = isMac
    ? "In Finder, choose Get Info on settings.json and unlock it or allow writing, then try again."
    : `Open ${fileManager}, allow writing to settings.json, then try again.`;

  return (
    <CornerNotice
      role="alert"
      data-testid="shortcut-save-toast"
      icon={AlertCircle}
      tone="failed"
      title="Couldn't save the shortcut"
      busy={retrying}
      onDismiss={dismissUnsavedShortcutToast}
      dismissLabel="Close"
      actions={<>
        <Button size="sm" variant="secondary" disabled={retrying} onClick={() => void retryAllUnsavedShortcuts()}>
          {retrying ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCw />}Try again
        </Button>
        {file && <Button size="sm" variant="ghost" onClick={() => void revealSettingsPath(file.path, displayPath)}><FolderOpen />{revealLabel}</Button>}
      </>}
    >
      {readOnly
        ? <><span className="font-mono text-foreground">{displayPath}</span> is read-only. {instruction}</>
        : <>{list[0].error}. {instruction}</>}
    </CornerNotice>
  );
}
