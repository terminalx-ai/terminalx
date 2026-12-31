import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { FolderOpen, RotateCcw } from "@/icons";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { configuration } from "@/lib/configuration";
import { shortPath } from "@/lib/paths";
import { cn } from "@/lib/cn";

export const DEFAULT_WORKTREE_DIR = ".raccoon/worktrees";

/**
 * PRO-202, design 09.29: Settings → Advanced row "Worktree folder for new projects"
 * with Browse… and Reset. Applies to new worktrees only; existing worktrees stay where they are.
 */
export function WorktreeFolderRow({ last = false, inCard = false }: { last?: boolean; inCard?: boolean }) {
  const [value, setValue] = useState(DEFAULT_WORKTREE_DIR);
  const [defaultValue, setDefaultValue] = useState(DEFAULT_WORKTREE_DIR);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const resolved = await configuration.resolve(null);
      const entry = resolved.values.worktreeDir;
      const fallback = String(entry?.layers?.find((layer) => layer.layer === "defaults")?.value ?? DEFAULT_WORKTREE_DIR);
      setDefaultValue(fallback);
      setValue(String(entry?.value ?? fallback));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    void load();
    void listen("settings_file_changed", () => {
      if (live) void load();
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      live = false;
      stop?.();
    };
  }, []);

  const save = async (next: string | null) => {
    setSaving(true);
    setError(null);
    try {
      await configuration.write(null, "user", "worktreeDir", next);
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const browse = async () => {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: "Worktree folder for new projects",
    });
    if (typeof selected === "string" && selected.trim()) {
      await save(selected);
    }
  };

  const busy = loading || saving;
  const isDefault = value === defaultValue;

  return (
    <div className={cn("min-w-0", inCard ? "px-4 py-3.5" : cn("py-4", !last && "border-b border-hairline"))} data-testid="worktree-folder-row">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h4 className={inCard ? "text-body font-medium text-foreground" : "text-body font-medium"}>Worktree folder for new projects</h4>
          <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">
            Where new workspaces go unless a project sets its own. Applies to new worktrees only.
          </p>
          <p className="mt-1.5 truncate font-mono text-code text-muted-foreground" title={value} data-testid="worktree-folder-value">
            {shortPath(value)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void browse()}>
            <FolderOpen />
            Browse…
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy || isDefault} onClick={() => void save(null)}>
            <RotateCcw />
            Reset
          </Button>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
    </div>
  );
}
