import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { BookOpen, Pencil, Pin, PinOff, Plus, Search, Trash2 } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  errorMessage,
  projectMemory,
  type ProjectMemoryEntry,
  type ProjectMemoryView,
} from "@/lib/api";
import { cn } from "@/lib/cn";

const TOPIC_SUGGESTIONS = ["architecture", "decisions", "conventions", "gotchas", "tasks", "general"];

function authorDisplay(agent?: string | null): { label: string; isAgent: boolean } {
  if (!agent || agent === "user") return { label: "You", isAgent: false };
  return { label: agentName(agent), isAgent: true };
}

function formatWhen(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const deltaMin = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (deltaMin < 1) return "just now";
  if (deltaMin < 60) return `${deltaMin}m ago`;
  const deltaHours = Math.round(deltaMin / 60);
  if (deltaHours < 24) return `${deltaHours}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

interface EditorDraft {
  id: string | null;
  topic: string;
  title: string;
  content: string;
  tagsText: string;
  pinned: boolean;
}

const EMPTY_DRAFT: EditorDraft = {
  id: null,
  topic: "decisions",
  title: "",
  content: "",
  tagsText: "",
  pinned: false,
};

export interface ProjectSharedMemoryProps {
  path: string;
  reloadKey?: number;
}

/**
 * Project-wide shared memory shared across all agents (Claude, Codex, local
 * Ollama/OpenCode models, Antigravity, Gemini) and sessions on this project.
 * Agents read and write entries via TerminalX's built-in `memory_read`,
 * `memory_search`, `memory_write`, and `memory_delete` MCP tools; this panel
 * shows live updates and lets users curate entries directly.
 */
export function ProjectSharedMemory({ path, reloadKey = 0 }: ProjectSharedMemoryProps) {
  const [view, setView] = useState<ProjectMemoryView | null>(null);
  const [topic, setTopic] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await projectMemory.list(path, topic, query.trim() || null);
      setView(next);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [path, topic, query]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let active = true;
    void Promise.resolve()
      .then(() =>
        listen<{ projectPath?: string }>("project_memory_updated", (event) => {
          if (!active) return;
          const changed = event.payload?.projectPath;
          if (!changed || changed === path || changed === view?.projectPath) {
            void load();
          }
        }),
      )
      .then((unlisten) => {
        if (!active) unlisten();
        else stop = unlisten;
      })
      .catch(() => {});
    return () => {
      active = false;
      stop?.();
    };
  }, [load, path, view?.projectPath]);

  const openNew = () => setEditor({ ...EMPTY_DRAFT, topic: topic ?? "decisions" });

  const openEdit = (entry: ProjectMemoryEntry) =>
    setEditor({
      id: entry.id,
      topic: entry.topic,
      title: entry.title,
      content: entry.content,
      tagsText: (entry.tags ?? []).join(", "),
      pinned: entry.pinned,
    });

  const handleSave = async () => {
    if (!editor) return;
    if (!editor.title.trim() || !editor.content.trim()) {
      setError("Title and content are required.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const tags = editor.tagsText
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      await projectMemory.upsert(path, {
        id: editor.id,
        topic: editor.topic.trim() || "general",
        title: editor.title.trim(),
        content: editor.content.trim(),
        tags,
        pinned: editor.pinned,
      });
      setEditor(null);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePin = async (entry: ProjectMemoryEntry) => {
    setBusyId(entry.id);
    setError(null);
    try {
      await projectMemory.upsert(path, {
        id: entry.id,
        topic: entry.topic,
        title: entry.title,
        content: entry.content,
        tags: entry.tags ?? [],
        pinned: !entry.pinned,
      });
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (entry: ProjectMemoryEntry) => {
    setBusyId(entry.id);
    setError(null);
    try {
      await projectMemory.delete(path, entry.id);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const entries = view?.entries ?? [];
  const topics = view?.topics ?? [];
  const totalCount = view?.totalCount ?? 0;

  return (
    <section
      aria-labelledby="project-shared-memory-heading"
      data-testid="project-shared-memory"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BookOpen className="size-4 text-muted-foreground" aria-hidden />
          <h2 id="project-shared-memory-heading" className="text-sm font-semibold text-foreground">
            Shared memory
          </h2>
          <span className="rounded-full bg-veil-raised px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
            {totalCount} {totalCount === 1 ? "note" : "notes"} · shared across all agents
          </span>
        </div>
        <Button size="xs" variant="outline" onClick={openNew}>
          <Plus /> Add memory
        </Button>
      </div>

      {totalCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[12rem] flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint"
              aria-hidden
            />
            <input
              type="search"
              aria-label="Search shared memory"
              placeholder="Search decisions, architecture, conventions…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-lg border border-hairline bg-veil-card/50 py-1.5 pr-3 pl-8 text-xs text-foreground placeholder:text-faint focus:border-accent focus:outline-none"
            />
          </div>
          {topics.length > 0 && (
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by topic">
              <button
                type="button"
                onClick={() => setTopic(null)}
                className={cn(
                  "rounded-full px-2.5 py-1 text-xs transition-colors",
                  topic === null
                    ? "bg-accent/15 font-medium text-accent"
                    : "bg-veil-raised text-muted-foreground hover:text-foreground",
                )}
              >
                All ({totalCount})
              </button>
              {topics.map((item) => (
                <button
                  key={item.topic}
                  type="button"
                  onClick={() => setTopic(topic === item.topic ? null : item.topic)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-xs transition-colors",
                    topic === item.topic
                      ? "bg-accent/15 font-medium text-accent"
                      : "bg-veil-raised text-muted-foreground hover:text-foreground",
                  )}
                >
                  {item.topic} ({item.count})
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}

      {entries.length === 0 ? (
        <div className="rounded-xl border border-dashed border-hairline bg-veil-card/30 px-4 py-4 text-xs leading-relaxed text-muted-foreground">
          {totalCount > 0 ? (
            "No shared memories match this filter."
          ) : (
            <>
              No shared memories yet. Save architecture decisions, coding conventions, or checkpoints here — Claude Code, Codex, and local models automatically share and update this store via TerminalX&apos;s built-in{" "}
              <code className="rounded bg-veil-raised px-1 py-0.5 text-[11px] text-foreground">memory_read</code>,{" "}
              <code className="rounded bg-veil-raised px-1 py-0.5 text-[11px] text-foreground">memory_search</code>, and{" "}
              <code className="rounded bg-veil-raised px-1 py-0.5 text-[11px] text-foreground">memory_write</code> MCP tools.
            </>
          )}
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {entries.map((entry) => {
            const author = authorDisplay(entry.authorAgent);
            const busy = busyId === entry.id;
            return (
              <li
                key={entry.id}
                className={cn(
                  "rounded-xl border border-hairline bg-veil-card/45 px-3.5 py-3 transition-colors",
                  entry.pinned && "border-accent/35 bg-accent/[0.03]",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {entry.pinned && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent"
                          title="Pinned to top and included in failover handoffs"
                        >
                          <Pin className="size-2.5" aria-hidden /> Pinned
                        </span>
                      )}
                      <span className="text-sm font-medium text-foreground">{entry.title}</span>
                      <span className="rounded-full bg-veil-raised px-2 py-0.5 text-[11px] text-muted-foreground">
                        {entry.topic}
                      </span>
                      {(entry.tags ?? []).map((tag) => (
                        <span
                          key={tag}
                          className="rounded-full border border-hairline px-1.5 py-0.5 text-[10px] text-faint"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={entry.pinned ? `Unpin ${entry.title}` : `Pin ${entry.title}`}
                      disabled={busy}
                      onClick={() => void handleTogglePin(entry)}
                    >
                      {entry.pinned ? <PinOff /> : <Pin />}
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Edit ${entry.title}`}
                      disabled={busy}
                      onClick={() => openEdit(entry)}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete ${entry.title}`}
                      disabled={busy}
                      onClick={() => void handleDelete(entry)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>

                <div className="mt-2 text-xs leading-relaxed text-foreground/90">
                  <Markdown text={entry.content} />
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-faint">
                  <span className="inline-flex items-center gap-1">
                    {author.isAgent && entry.authorAgent && (
                      <AgentMark id={entry.authorAgent} className="size-3 shrink-0" decorative brand />
                    )}
                    <span>{author.label}</span>
                    {entry.authorModel ? <span>· {entry.authorModel}</span> : null}
                  </span>
                  {entry.updatedAt && <span>· {formatWhen(entry.updatedAt)}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setEditor(null);
        }}
      >
        <DialogContent width="max-w-[32rem]" showClose={!saving}>
          <DialogTitle className="text-sm font-semibold text-foreground">
            {editor?.id ? "Edit shared memory" : "Add shared memory"}
          </DialogTitle>
          <DialogDescription className="mt-1 text-xs text-muted-foreground">
            Available to Claude Code, Codex, and local models across every session in this project.
          </DialogDescription>
          {editor && (
            <div className="mt-3 flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">Topic</span>
                  <input
                    type="text"
                    list="project-memory-topic-suggestions"
                    value={editor.topic}
                    disabled={saving}
                    onChange={(e) => setEditor({ ...editor, topic: e.target.value })}
                    className="rounded-md border border-hairline bg-background/70 px-2.5 py-1.5 text-xs text-foreground focus:border-accent focus:outline-none"
                  />
                  <datalist id="project-memory-topic-suggestions">
                    {TOPIC_SUGGESTIONS.map((item) => (
                      <option key={item} value={item} />
                    ))}
                  </datalist>
                </label>
                <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                  <span className="font-medium text-foreground">Title</span>
                  <input
                    type="text"
                    placeholder="e.g. Auth middleware invariant"
                    value={editor.title}
                    disabled={saving}
                    onChange={(e) => setEditor({ ...editor, title: e.target.value })}
                    className="rounded-md border border-hairline bg-background/70 px-2.5 py-1.5 text-xs text-foreground placeholder:text-faint focus:border-accent focus:outline-none"
                  />
                </label>
              </div>
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">Content (Markdown)</span>
                <textarea
                  rows={5}
                  placeholder="Write durable decisions, conventions, API contracts, or checkpoints…"
                  value={editor.content}
                  disabled={saving}
                  onChange={(e) => setEditor({ ...editor, content: e.target.value })}
                  className="rounded-md border border-hairline bg-background/70 px-2.5 py-1.5 text-xs text-foreground placeholder:text-faint focus:border-accent focus:outline-none"
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">Tags (comma-separated)</span>
                  <input
                    type="text"
                    placeholder="auth, api, convention"
                    value={editor.tagsText}
                    disabled={saving}
                    onChange={(e) => setEditor({ ...editor, tagsText: e.target.value })}
                    className="rounded-md border border-hairline bg-background/70 px-2.5 py-1.5 text-xs text-foreground placeholder:text-faint focus:border-accent focus:outline-none"
                  />
                </label>
                <label className="mt-4 inline-flex items-center gap-2 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={editor.pinned}
                    disabled={saving}
                    onChange={(e) => setEditor({ ...editor, pinned: e.target.checked })}
                  />
                  Pin to top &amp; handoffs
                </label>
              </div>
              <div className="mt-1 flex justify-end gap-2">
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditor(null)}>
                  Cancel
                </Button>
                <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
                  {saving ? "Saving…" : editor.id ? "Save changes" : "Save memory"}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

export interface ProjectSharedMemoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectPath: string;
  projectName?: string | null;
}

/**
 * Modal dialog wrapping `ProjectSharedMemory` so users can view and edit
 * project-wide shared memory directly from the sidebar project menu or any
 * active session header without leaving their conversation.
 */
export function ProjectSharedMemoryDialog({
  open,
  onOpenChange,
  projectPath,
  projectName,
}: ProjectSharedMemoryDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        width="max-w-[44rem]"
        className="max-h-[82vh] overflow-y-auto scrollbar-thin"
        data-testid="project-shared-memory-dialog"
      >
        <DialogTitle className="sr-only">
          {projectName ? `${projectName} shared memory` : "Project shared memory"}
        </DialogTitle>
        <DialogDescription className="sr-only">
          Shared memory notes accessible to every agent working on this project.
        </DialogDescription>
        {open && <ProjectSharedMemory path={projectPath} />}
      </DialogContent>
    </Dialog>
  );
}
