import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, FolderGit2, Plus, Search, Settings, X } from "@/icons";
import { cn } from "@/lib/cn";
import { openLocalProject } from "@/lib/projectStart";
import type { Project } from "@/types/session";

export function BotProjectPicker({
  open,
  onOpenChange,
  projects,
  selectedPath,
  onSelectPath,
  onManageProjects,
  disabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: readonly Project[];
  selectedPath: string | null;
  onSelectPath: (path: string | null) => void;
  onManageProjects?: (projectPath: string | null) => void;
  disabled?: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  const sortedProjects = useMemo(
    () => [...projects].sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );
  const selectedProject = selectedPath ? sortedProjects.find((p) => p.path === selectedPath) ?? null : null;

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sortedProjects;
    return sortedProjects.filter(
      (project) =>
        project.name.toLowerCase().includes(q) || project.path.toLowerCase().includes(q),
    );
  }, [sortedProjects, query]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (sortedProjects.length > 0) {
      const id = window.setTimeout(() => searchRef.current?.focus(), 10);
      return () => window.clearTimeout(id);
    }
  }, [open, sortedProjects.length]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const update = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const pad = 12;
      const width = Math.min(288, vw - pad * 2);
      const left = Math.max(pad, Math.min(rect.left, vw - width - pad));
      const top = rect.bottom + 6;
      const maxHeight = Math.max(180, vh - top - pad);
      setPos({ top, left, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  const handleAddProject = async () => {
    if (adding) return;
    setAdding(true);
    onOpenChange(false);
    try {
      const created = await openLocalProject();
      if (created?.path) {
        onSelectPath(created.path);
      }
    } catch {
      // User cancelled or folder picker could not open.
    } finally {
      setAdding(false);
    }
  };

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            data-new-bot-popover="project"
            data-testid="new-bot-project-menu"
            style={
              pos
                ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight }
                : { top: 0, left: 0, visibility: "hidden" }
            }
            className="pointer-events-auto fixed z-(--z-menu) flex w-72 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-elevated"
          >
            {sortedProjects.length === 0 ? (
              <div className="space-y-1 p-3 text-xs">
                <p className="font-medium text-foreground">No projects added yet</p>
                <p className="text-muted-foreground">Add a project or leave this bot standalone.</p>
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
                      autoCorrect="off"
                      autoCapitalize="off"
                      autoComplete="off"
                      data-testid="new-bot-project-search"
                      className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
                    />
                  </label>
                </div>

                <div className="max-h-52 min-h-0 flex-1 overflow-y-auto p-1.5 scrollbar-thin">
                  {filteredProjects.length === 0 ? (
                    <p className="px-2.5 py-3 text-center text-xs text-faint">No matching projects</p>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {!query.trim() && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectPath(null);
                            onOpenChange(false);
                          }}
                          data-testid="new-bot-project-standalone"
                          className={cn(
                            "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                            !selectedProject ? "bg-selected font-medium text-foreground" : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                          )}
                        >
                          <span className="min-w-0 flex-1 truncate">None (standalone)</span>
                          {!selectedProject && <Check className="size-3.5 shrink-0 text-foreground" />}
                        </button>
                      )}
                      {filteredProjects.map((project) => {
                        const active = selectedProject?.path === project.path;
                        return (
                          <button
                            key={project.path}
                            type="button"
                            title={project.path}
                            onClick={() => {
                              onSelectPath(project.path);
                              onOpenChange(false);
                            }}
                            data-testid={`new-bot-project-option-${project.name}`}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                              active ? "bg-selected font-medium text-foreground" : "text-foreground hover:bg-surface-hover",
                            )}
                          >
                            <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="min-w-0 flex-1 truncate">{project.name}</span>
                            {active && <Check className="size-3.5 shrink-0 text-foreground" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="shrink-0 border-t border-hairline p-1.5">
              <button
                type="button"
                disabled={adding}
                onClick={() => void handleAddProject()}
                data-testid="new-bot-add-project"
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
              >
                <Plus className="size-3.5 shrink-0" />
                <span>Add project…</span>
              </button>
              {onManageProjects && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onManageProjects(selectedProject?.path ?? null);
                  }}
                  data-testid="new-bot-manage-projects"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                >
                  <Settings className="size-3.5 shrink-0" />
                  <span>Manage projects</span>
                </button>
              )}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative flex flex-wrap items-center gap-2 pt-0.5">
      {selectedProject ? (
        <span className="inline-flex h-8 max-w-full items-center gap-1 rounded-full border border-hairline-strong bg-well pl-3 pr-1.5 text-xs font-medium text-foreground">
          <button
            ref={triggerRef}
            type="button"
            disabled={disabled}
            data-new-bot-trigger
            onClick={() => onOpenChange(!open)}
            aria-expanded={open}
            data-testid="new-bot-link-project"
            className="inline-flex min-w-0 items-center gap-1.5 outline-none hover:text-foreground disabled:opacity-50"
          >
            <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="max-w-[260px] truncate">{selectedProject.name}</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelectPath(null)}
            aria-label="Unlink project"
            data-testid="new-bot-unlink-project"
            className="ml-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
          >
            <X className="size-3" />
          </button>
        </span>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          data-new-bot-trigger
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-dashed border-hairline-strong px-3.5 text-xs font-medium text-muted-foreground transition-colors hover:border-solid hover:border-foreground/40 hover:bg-surface-hover hover:text-foreground disabled:opacity-50"
          data-testid="new-bot-link-project"
        >
          <Plus className="size-3.5" />
          <span>Link to a project</span>
        </button>
      )}
      {popover}
    </div>
  );
}
