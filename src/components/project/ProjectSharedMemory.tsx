import { Fragment, useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { BookOpen, Pencil, Pin, PinOff, Plus, Trash2 } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Blank, Notice, Toolbar } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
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
  /** The dialog around it has the title and the explanation. */
  inDialog?: boolean;
}

const ABOUT = "Notes that every agent working in this project reads.";
const FIELD = "tx-field h-8 w-full rounded-[10px] bg-transparent px-3 text-body font-normal text-foreground outline-none placeholder:text-faint disabled:opacity-60";

/**
 * Project-wide shared memory shared across all agents (Claude, Codex, local
 * Ollama/OpenCode models, Antigravity, Gemini) and sessions on this project.
 * Agents read and write entries via TerminalX's built-in `memory_read`,
 * `memory_search`, `memory_write`, and `memory_delete` MCP tools; this panel
 * shows live updates and lets users curate entries directly.
 */
export function ProjectSharedMemory({ path, reloadKey = 0, inDialog = false }: ProjectSharedMemoryProps) {
  const [view, setView] = useState<ProjectMemoryView | null>(null);
  const [topic, setTopic] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleted, setDeleted] = useState<ProjectMemoryEntry | null>(null);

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
      setError("Give it a title and some text.");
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
      setDeleted(entry);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  /** The same note, written again: the store gives it a new id. */
  const undoDelete = async () => {
    if (!deleted) return;
    const { topic: was, title, content, tags, pinned } = deleted;
    setDeleted(null);
    setError(null);
    try {
      await projectMemory.upsert(path, { id: null, topic: was, title, content, tags: tags ?? [], pinned });
      await load();
    } catch (e) {
      setDeleted(deleted);
      setError(errorMessage(e));
    }
  };

  const entries = view?.entries ?? [];
  const topics = view?.topics ?? [];
  const totalCount = view?.totalCount ?? 0;

  return (
    <section aria-label={inDialog ? "Notes" : undefined} aria-labelledby={inDialog ? undefined : "project-shared-memory-heading"} data-testid="project-shared-memory" className="@container/page flex min-w-0 flex-col gap-4">
      {!inDialog && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 id="project-shared-memory-heading" className="text-body font-medium text-foreground">Shared memory</h2>
            <p className="text-support text-muted-foreground">{ABOUT}</p>
          </div>
          {totalCount > 0 && <Button size="sm" variant="secondary" onClick={openNew}><Plus /> Add a note</Button>}
        </div>
      )}

      {(totalCount > 8 || !!query || (inDialog && totalCount > 0)) && (
        <Toolbar search={query} onSearch={totalCount > 8 || query ? setQuery : undefined} placeholder="Search notes" searchLabel="Search shared memory">
          {inDialog && <Button size="sm" variant="secondary" onClick={openNew}><Plus /> Add a note</Button>}
        </Toolbar>
      )}
      {topics.length > 1 && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by topic">
          {[{ topic: null as string | null, count: totalCount }, ...topics].map((item) => (
            <Button key={item.topic ?? "all"} size="xs" variant={topic === item.topic ? "secondary" : "ghost"} aria-pressed={topic === item.topic} onClick={() => setTopic(topic === item.topic ? null : item.topic)}>
              {item.topic ?? "All"} <span className="text-faint tabular-nums">{item.count}</span>
            </Button>
          ))}
        </div>
      )}

      {error && !editor && <Notice tone="failed" title="That did not work">{error}</Notice>}
      {deleted && (
        <Notice title={`Deleted “${deleted.title}”`} action={<Button size="sm" variant="secondary" onClick={() => void undoDelete()}>Undo</Button>} onDismiss={() => setDeleted(null)} />
      )}

      {entries.length === 0 ? (
        totalCount > 0 || query || topic ? <p role="status" className="py-6 text-center text-support text-muted-foreground">No note matches.</p> : (
          <Blank icon={BookOpen} title="No notes yet" className="py-8" action={<Button onClick={openNew}>Add a note</Button>}>
            {ABOUT} They write notes here too, as they learn something worth keeping.
          </Blank>
        )
      ) : (
        <ul className="-mx-2 flex flex-col">
          {entries.map((entry) => {
            const author = authorDisplay(entry.authorAgent);
            const busy = busyId === entry.id;
            const facts = [entry.topic, ...(entry.tags ?? []), author.label, entry.updatedAt ? formatWhen(entry.updatedAt) : ""].filter(Boolean);
            return (
              <li key={entry.id} className="tx-row group/row rounded-lg px-3 py-3 [&+&]:border-t [&+&]:border-hairline">
                <div className="relative flex items-start justify-between gap-3">
                  <h3 className="flex min-w-0 items-center gap-1.5 text-body font-medium text-foreground">
                    {entry.pinned && <Pin className="size-3.5 shrink-0 text-muted-foreground" aria-label="Pinned" />}
                    <span className="min-w-0 break-words">{entry.title}</span>
                  </h3>
                  <div className="tx-row-actions -my-1 flex shrink-0 items-center gap-0.5">
                    <WithTooltip label={entry.pinned ? "Unpin" : "Pin: keeps it first, and hands it to an agent that takes over"}>
                      <Button size="icon-xs" variant="ghost" aria-label={entry.pinned ? `Unpin ${entry.title}` : `Pin ${entry.title}`} disabled={busy} onClick={() => void handleTogglePin(entry)}>{entry.pinned ? <PinOff /> : <Pin />}</Button>
                    </WithTooltip>
                    <WithTooltip label="Edit"><Button size="icon-xs" variant="ghost" aria-label={`Edit ${entry.title}`} disabled={busy} onClick={() => openEdit(entry)}><Pencil /></Button></WithTooltip>
                    <WithTooltip label="Delete"><Button size="icon-xs" variant="ghost" aria-label={`Delete ${entry.title}`} disabled={busy} onClick={() => void handleDelete(entry)}><Trash2 /></Button></WithTooltip>
                  </div>
                </div>
                <div className="mt-1 text-body leading-relaxed text-foreground/90"><Markdown text={entry.content} /></div>
                <p className="mt-2 flex min-w-0 flex-wrap items-center gap-x-1.5 text-support text-faint" title={entry.authorModel ?? undefined}>
                  {author.isAgent && entry.authorAgent && <AgentMark id={entry.authorAgent} className="size-3 shrink-0" decorative brand />}
                  {facts.map((fact, index) => <Fragment key={`${fact}${index}`}>{index > 0 && <span aria-hidden>·</span>}<span>{fact}</span></Fragment>)}
                </p>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={editor !== null} onOpenChange={(open) => { if (!open && !saving) setEditor(null); }}>
        <DialogContent width="max-w-[32rem]" showClose={!saving}>
          <DialogHeader className="pe-8">
            <DialogTitle className="text-heading font-semibold">{editor?.id ? "Edit note" : "Add a note"}</DialogTitle>
            <DialogDescription className="text-support text-muted-foreground">Every agent that works in this project reads it.</DialogDescription>
          </DialogHeader>
          {editor && (
            <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
              <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">
                Title
                <input autoFocus placeholder="Sign-in always goes through the middleware" value={editor.title} disabled={saving} onChange={(e) => setEditor({ ...editor, title: e.target.value })} className={FIELD} />
              </label>
              <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">
                What to remember
                <textarea rows={5} placeholder="A decision, a convention, something that surprised you" value={editor.content} disabled={saving} onChange={(e) => setEditor({ ...editor, content: e.target.value })} className={cn(FIELD, "h-auto resize-y py-2 leading-5")} />
              </label>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">
                  Topic
                  <input list="project-memory-topic-suggestions" value={editor.topic} disabled={saving} onChange={(e) => setEditor({ ...editor, topic: e.target.value })} className={FIELD} />
                  <datalist id="project-memory-topic-suggestions">{TOPIC_SUGGESTIONS.map((item) => <option key={item} value={item} />)}</datalist>
                </label>
                <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">
                  Tags
                  <input placeholder="auth, api" value={editor.tagsText} disabled={saving} onChange={(e) => setEditor({ ...editor, tagsText: e.target.value })} className={FIELD} />
                </label>
              </div>
              <label className="flex items-center justify-between gap-3 text-body">
                <span><span className="block text-foreground">Pin it</span><span className="block text-muted-foreground">Keeps it first, and hands it to an agent that takes over.</span></span>
                <Switch aria-label="Pin it" checked={editor.pinned} disabled={saving} onCheckedChange={(pinned) => setEditor({ ...editor, pinned })} />
              </label>
              {error && <p role="alert" className="text-body text-destructive">{error}</p>}
              <DialogFooter className="mt-1">
                <Button variant="ghost" disabled={saving} onClick={() => setEditor(null)}>Cancel</Button>
                <Button type="submit" busy={saving} disabled={!editor.title.trim() || !editor.content.trim()}>{editor.id ? "Save note" : "Add note"}</Button>
              </DialogFooter>
            </form>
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
      <DialogContent width="max-w-[40rem]" data-testid="project-shared-memory-dialog">
        <DialogHeader className="pe-8">
          <DialogTitle className="text-heading font-semibold">Shared memory{projectName ? ` of ${projectName}` : ""}</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">{ABOUT}</DialogDescription>
        </DialogHeader>
        {open && <ProjectSharedMemory path={projectPath} inDialog />}
      </DialogContent>
    </Dialog>
  );
}
