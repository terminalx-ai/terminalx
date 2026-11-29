import { FolderOpen, X } from "@/icons";

/** Shorten an absolute folder path for chip display (e.g. `/Users/alice/code/app` -> `~/code/app`). */
export function shortFolderPath(path: string): string {
  const homeMatch = path.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (homeMatch) return `~${homeMatch[1] ?? ""}`;
  return path;
}

/**
 * Removable chips above the composer listing directories linked to this tab
 * via `/add-dir` or `@ → Add directory…` (PRO-213, design 03.17).
 */
export function LinkedDirsBar({
  dirs,
  disabled = false,
  onRemove,
}: {
  dirs: readonly string[];
  disabled?: boolean;
  onRemove: (dir: string) => void;
}) {
  if (!dirs.length) return null;
  return (
    <div
      className="mb-1.5 flex flex-wrap items-center gap-1.5 px-1"
      data-testid="linked-dirs-bar"
      aria-label="Linked directories"
    >
      {dirs.map((dir) => {
        const display = shortFolderPath(dir);
        return (
          <span
            key={dir}
            title={dir}
            data-testid="linked-dir-chip"
            className="inline-flex max-w-full items-center gap-1 rounded-full bg-veil-raised px-2 py-0.5 text-xs text-muted-foreground"
          >
            <FolderOpen aria-hidden className="size-3 shrink-0 text-mention" />
            <span className="truncate font-mono text-2xs text-foreground/90">Linked {display}</span>
            {!disabled && (
              <button
                type="button"
                aria-label={`Remove linked directory ${display}`}
                onClick={() => onRemove(dir)}
                className="ml-0.5 rounded-full p-0.5 text-faint hover:bg-veil-strong hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </span>
        );
      })}
      {dirs.length > 1 && (
        <span className="text-2xs text-faint">{dirs.length} linked to this tab</span>
      )}
    </div>
  );
}
