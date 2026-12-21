import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";
import { Check, FolderGit2, Loader2, Plus, Search, Settings, X } from "@/icons";
import { cn } from "@/lib/cn";
import { attachProject } from "@/lib/projectStart";
import type { Project } from "@/types/session";

export function BotProjectPicker({
  projects,
  selectedPath,
  open,
  disabled = false,
  onOpenChange,
  onSelect,
  onManageProjects,
}: {
  projects: readonly Project[];
  selectedPath: string | null;
  open: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (path: string | null) => void;
  onManageProjects?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [placement, setPlacement] = useState<{ side: "bottom" | "top"; maxHeight: number }>({
    side: "bottom",
    maxHeight: 340,
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (!open || !containerRef.current || typeof window === "undefined") return;
    const rect = containerRef.current.getBoundingClientRect();
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 16);
    const spaceAbove = Math.max(0, rect.top - 16);
    if (spaceBelow < 300 && spaceAbove > spaceBelow) {
      setPlacement({ side: "top", maxHeight: Math.max(190, Math.min(spaceAbove, 340)) });
    } else {
      setPlacement({ side: "bottom", maxHeight: Math.max(190, Math.min(spaceBelow, 340)) });
    }
  }, [open, projects.length]);

  const activeProjects = useMemo(
    () =>
      projects
        .filter((p) => !p.archived)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );

  const selectedProject = useMemo(
    () => (selectedPath ? activeProjects.find((p) => p.path === selectedPath) ?? null : null),
    [activeProjects, selectedPath],
  );

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (activeProjects.length > 0) {
      const id = window.setTimeout(() => searchRef.current?.focus(), 10);
      return () => window.clearTimeout(id);
    }
  }, [open, activeProjects.length]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return activeProjects;
    return activeProjects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.path.toLowerCase().includes(q),
    );
  }, [activeProjects, query]);

  const handleAddProject = async () => {
    if (adding) return;
    setAdding(true);
    try {
      const dir = await openFolderDialog({
        directory: true,
        multiple: false,
        title: "Add project folder",
      });
      if (typeof dir === "string" && dir.trim()) {
        const added = await attachProject(dir, { openSession: false });
        onSelect(added.path);
        onOpenChange(false);
      }
    } catch {
      // User cancelled or dialog unavailable outside Tauri.
    } finally {
      setAdding(false);
    }
  };

  return (
    <div ref={containerRef} className="relative flex flex-wrap items-center gap-2 pt-0.5">
      {selectedProject ? (
        <span
          className="inline-flex h-8 max-w-full items-center gap-1 rounded-full border border-hairline-strong bg-well pl-3 pr-1.5 text-xs font-medium text-foreground"
          data-testid="new-bot-linked-project"
        >
          <button
            type="button"
            data-new-bot-trigger
            disabled={disabled}
            onClick={() => onOpenChange(!open)}
            className="inline-flex min-w-0 items-center gap-1.5 outline-none hover:text-foreground disabled:opacity-60"
            data-testid="new-bot-change-project"
          >
            <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="max-w-[240px] truncate">{selectedProject.name}</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelect(null)}
            aria-label="Remove project"
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-60"
            data-testid="new-bot-unlink-project"
          >
            <X className="size-3" />
          </button>
        </span>
      ) : (
        <button
          type="button"
          data-new-bot-trigger
          disabled={disabled}
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-dashed border-hairline-strong px-3.5 text-xs font-medium text-muted-foreground transition-colors hover:border-solid hover:border-foreground/40 hover:bg-surface-hover hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          data-testid="new-bot-link-project"
        >
          <Plus className="size-3.5" /> Link to a project
        </button>
      )}

      {open && (
        <div
          data-new-bot-popover
          className={cn(
            "absolute left-0 z-40 flex w-72 flex-col rounded-xl border border-hairline-strong bg-popover shadow-elevated",
            placement.side === "top" ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]",
          )}
          data-testid="new-bot-project-menu"
        >
          {activeProjects.length === 0 ? (
            <div className="space-y-1 px-3.5 py-3 text-xs">
              <p className="font-medium text-foreground">No projects on this host</p>
              <p className="text-muted-foreground">
                Add a project or leave this bot standalone.
              </p>
            </div>
          ) : (
            <>
              <div className="border-b border-hairline p-2">
                <label className="flex h-8 items-center gap-2 rounded-lg border border-hairline bg-well px-2.5 text-xs focus-within:border-ring/50">
                  <Search className="size-3.5 shrink-0 text-faint" />
                  <input
                    ref={searchRef}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search projects…"
                    aria-label="Search projects"
                    spellCheck={false}
                    className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                    data-testid="new-bot-project-search"
                  />
                </label>
              </div>
              <div
                role="listbox"
                aria-label="Projects"
                style={{
                  maxHeight: `${Math.max(100, placement.maxHeight - 136)}px`,
                }}
                className="flex flex-col gap-0.5 overflow-y-auto p-1.5 scrollbar-thin"
              >
                {!query.trim() && (
                  <button
                    type="button"
                    role="option"
                    aria-selected={!selectedProject}
                    onClick={() => {
                      onSelect(null);
                      onOpenChange(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                      !selectedProject
                        ? "bg-selected font-medium text-foreground"
                        : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                    data-testid="new-bot-project-standalone"
                  >
                    <span className="min-w-0 flex-1 truncate">None (standalone)</span>
                    {!selectedProject && <Check className="size-3.5 shrink-0 text-foreground" />}
                  </button>
                )}

                {filtered.length === 0 ? (
                  <p className="px-2.5 py-2.5 text-center text-xs text-faint">
                    No matching projects
                  </p>
                ) : (
                  filtered.map((project) => {
                    const picked = selectedProject?.path === project.path;
                    return (
                      <button
                        key={project.path}
                        type="button"
                        role="option"
                        aria-selected={picked}
                        title={project.path}
                        onClick={() => {
                          onSelect(project.path);
                          onOpenChange(false);
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                          picked
                            ? "bg-selected font-medium text-foreground"
                            : "text-foreground hover:bg-surface-hover",
                        )}
                        data-testid="new-bot-project-option"
                      >
                        <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{project.name}</span>
                        {picked && <Check className="size-3.5 shrink-0 text-foreground" />}
                      </button>
                    );
                  })
                )}
              </div>
            </>
          )}

          <div className="shrink-0 border-t border-hairline p-1.5">
            <button
              type="button"
              disabled={adding}
              onClick={() => void handleAddProject()}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-60"
              data-testid="new-bot-add-project"
            >
              {adding ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin" />
              ) : (
                <Plus className="size-3.5 shrink-0" />
              )}
              <span>Add project…</span>
            </button>
            {onManageProjects && (
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onManageProjects();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                data-testid="new-bot-manage-projects"
              >
                <Settings className="size-3.5 shrink-0" />
                <span>Manage projects</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
