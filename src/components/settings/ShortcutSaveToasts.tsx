import { AlertCircle, FolderOpen, RotateCw, X } from "@/icons";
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
    <div
      role="alert"
      data-testid="shortcut-save-toast"
      className="pointer-events-auto flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-popover px-3.5 py-3 text-sm text-card-foreground shadow-surface animate-fade-in"
    >
      <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1">
        <div className="font-medium">Couldn&apos;t save the shortcut</div>
        <p className="mt-0.5 break-words text-xs text-muted-foreground">
          {readOnly ? (
            <>
              <span className="font-mono text-foreground">{displayPath}</span> is read-only. {instruction}
            </>
          ) : (
            <>
              {list[0].error}. {instruction}
            </>
          )}
        </p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={retrying}
            onClick={() => void retryAllUnsavedShortcuts()}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-foreground px-2.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-60"
          >
            {retrying ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RotateCw className="size-3.5" />}
            Try again
          </button>
          {file && (
            <button
              type="button"
              onClick={() => void revealSettingsPath(file.path, displayPath)}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs text-muted-foreground hairline hover:bg-veil-strong hover:text-foreground"
            >
              <FolderOpen className="size-3.5" />
              {revealLabel}
            </button>
          )}
        </div>
      </div>
      <button
        type="button"
        aria-label="Close"
        onClick={dismissUnsavedShortcutToast}
        className="rounded-sm p-0.5 text-faint hover:bg-veil-strong hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
