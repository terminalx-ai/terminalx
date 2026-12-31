import { bindingText } from "@/lib/shortcuts";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { isAbsolute } from "@/lib/paths";
import { useEffect, useMemo, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, FolderPlus, GitBranch, X } from "@/icons";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useSessionStore } from "@/lib/sessions";
import { shortFolderPath } from "./LinkedDirsBar";

/**
 * In-app dialog for linking another folder or session worktree to the active tab
 * (PRO-213, design 03.17: "Link a folder or session" / "/add-dir").
 */
export function LinkDirectoryDialog({
  open,
  currentCwd,
  linkedDirs,
  onClose,
  onLink,
}: {
  open: boolean;
  currentCwd: string;
  linkedDirs: readonly string[];
  onClose: () => void;
  onLink: (path: string) => Promise<void> | void;
}) {
  const { sessions, projects } = useSessionStore();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const existing = useMemo(() => new Set([currentCwd, ...linkedDirs]), [currentCwd, linkedDirs]);

  const worktrees = useMemo(() => {
    const seen = new Set<string>();
    const q = query.trim().toLowerCase();
    return sessions
      .filter((s) => !s.archived && !s.worktreeRemoved && s.cwd && !existing.has(s.cwd))
      .filter((s) => {
        if (seen.has(s.cwd)) return false;
        seen.add(s.cwd);
        return !q || s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q) || (s.branch ?? "").toLowerCase().includes(q);
      })
      .slice(0, 8);
  }, [sessions, existing, query]);

  const recentFolders = useMemo(() => {
    const worktreePaths = new Set(worktrees.map((s) => s.cwd));
    const q = query.trim().toLowerCase();
    return projects
      .filter((p) => !p.archived && p.path && !existing.has(p.path) && !worktreePaths.has(p.path))
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
      .slice(0, 8);
  }, [projects, existing, worktrees, query]);

  const choose = async (path: string) => {
    if (!path.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onLink(path.trim());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const browse = async () => {
    try {
      const picked = await openFileDialog({ directory: true, multiple: false, title: "Link a folder" });
      if (typeof picked === "string" && picked) {
        await choose(picked);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void browse();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy]);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-lg gap-3 p-4" data-testid="link-directory-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-body font-medium">
            <FolderPlus className="size-4 text-muted-foreground" />
            <span>Link a folder or session</span>
            <span className="ml-auto font-mono text-support font-normal text-faint">/add-dir</span>
          </DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">
            Give the agent another folder or session worktree to read and work in alongside this tab.
          </DialogDescription>
        </DialogHeader>

        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && isAbsolute(query.trim())) {
              e.preventDefault();
              void choose(query.trim());
            }
          }}
          placeholder="Filter sessions and folders, or paste a path…"
          autoFocus
          {...NO_AUTOCORRECT_INPUT_PROPS}
          className="w-full rounded-md border border-hairline bg-background px-2.5 py-1.5 text-body outline-none focus:ring-1 focus:ring-ring/40"
        />

        {error && (
          <div role="alert" className="flex items-center gap-2 rounded-md bg-destructive/10 px-2.5 py-1.5 text-body text-destructive">
            <span className="min-w-0 flex-1">{error}</span>
            <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
              <X className="size-3.5" />
            </button>
          </div>
        )}

        <div className="max-h-72 space-y-3 overflow-y-auto scrollbar-thin">
          {worktrees.length > 0 && (
            <div>
              <div className="px-1 pb-1 text-support font-medium text-faint">
                Other sessions’ worktrees
              </div>
              <div className="space-y-0.5">
                {worktrees.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void choose(s.cwd)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-veil-strong disabled:opacity-50"
                  >
                    <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate font-medium text-foreground">{s.title}</span>
                    {s.branch && <span className="shrink-0 font-mono text-support text-muted-foreground">{s.branch}</span>}
                    <span className="ml-auto max-w-[40%] truncate font-mono text-support text-faint" title={s.cwd}>
                      {shortFolderPath(s.cwd)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {recentFolders.length > 0 && (
            <div>
              <div className="px-1 pb-1 text-support font-medium text-faint">
                Recent folders
              </div>
              <div className="space-y-0.5">
                {recentFolders.map((project) => (
                  <button
                    key={project.path}
                    type="button"
                    disabled={busy}
                    onClick={() => void choose(project.path)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-veil-strong disabled:opacity-50"
                  >
                    <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate font-medium text-foreground">{project.name}</span>
                    <span className="ml-auto max-w-[50%] truncate font-mono text-support text-faint" title={project.path}>
                      {shortFolderPath(project.path)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="border-t border-hairline pt-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void browse()}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-veil-strong disabled:opacity-50"
              data-testid="link-directory-browse"
            >
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-medium text-foreground">Browse…</span>
              <span className="text-muted-foreground">Pick any folder on this computer</span>
              <span className="ml-auto font-mono text-support text-faint">{bindingText("mod+o")}</span>
            </button>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          {isAbsolute(query.trim()) && (
            <Button size="sm" disabled={busy} onClick={() => void choose(query.trim())}>
              Link path
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
