import { bindingText, bindingsOf } from "@/lib/shortcuts";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Bookmark, Pencil, Plus, Search, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Kbd, WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { keycaps } from "@/lib/hotkeys";
import { showError } from "@/lib/errorToasts";
import { deleteSnippet, loadSnippets, matchSnippets, saveSnippet, snippetKeyword, useSnippets, type Snippet } from "@/lib/snippets";
import { SnippetEditorDialog } from "./SnippetEditorDialog";

/**
 * Composer snippet picker on `⌘;` (PRO-238, screens 03.15, 03.24, 03.25):
 * search, insert (`↵`), edit (`⌘E`), delete, create new, or save the last sent prompt.
 */
export function SnippetPickerDialog({
  initialQuery = "",
  lastPrompt,
  onInsert,
  onClose,
}: {
  initialQuery?: string;
  /** The most recently sent prompt in this tab, offered in the empty state. */
  lastPrompt?: string | null;
  onInsert: (snippet: Snippet) => void;
  onClose: () => void;
}) {
  const snippets = useSnippets();
  const [query, setQuery] = useState(initialQuery);
  const [highlighted, setHighlighted] = useState(0);
  const [editor, setEditor] = useState<
    | { mode: "new"; initialKeyword?: string; initialPrompt?: string }
    | { mode: "edit"; snippet: Snippet }
    | null
  >(null);
  /** The one just deleted, which Undo puts back until the next one goes or the picker closes. */
  const [deleted, setDeleted] = useState<Snippet | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadSnippets();
  }, []);

  const filtered = useMemo(() => matchSnippets(snippets, query), [snippets, query]);
  const activeRow = filtered.length ? Math.min(highlighted, filtered.length - 1) : 0;

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${activeRow}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [activeRow]);

  const cleanQuery = query.trim().replace(/^[;/]+/, "");
  const keywordQuery = snippetKeyword(cleanQuery);

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && filtered.length) {
      event.preventDefault();
      setHighlighted((row) => (row + 1) % filtered.length);
      return;
    }
    if (event.key === "ArrowUp" && filtered.length) {
      event.preventDefault();
      setHighlighted((row) => (row - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === "Enter" && filtered.length) {
      event.preventDefault();
      onInsert(filtered[activeRow]);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "e" && filtered.length) {
      event.preventDefault();
      setEditor({ mode: "edit", snippet: filtered[activeRow] });
    }
  };

  if (editor) {
    return (
      <SnippetEditorDialog
        editing={editor.mode === "edit" ? editor.snippet : undefined}
        initialKeyword={editor.mode === "new" ? editor.initialKeyword : undefined}
        initialPrompt={editor.mode === "new" ? editor.initialPrompt : undefined}
        onUseInChat={(body) => {
          onInsert({
            id: editor.mode === "edit" ? editor.snippet.id : "draft",
            name: editor.mode === "edit" ? editor.snippet.name : cleanQuery || "snippet",
            keyword: editor.mode === "edit" ? editor.snippet.keyword : keywordQuery || "snippet",
            body,
          });
          onClose();
        }}
        onClose={() => setEditor(null)}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent showClose={false} width="max-w-[30rem]" className="overflow-hidden p-0" data-testid="snippet-picker-dialog">
        <DialogHeader className="sr-only">
          <DialogTitle>Prompt snippets</DialogTitle>
          <DialogDescription>Search, insert, edit, or delete local prompt snippets.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 border-b border-hairline px-4 py-3">
          <Search aria-hidden className="size-4 shrink-0 text-faint" />
          <input
            autoFocus
            role="combobox"
            aria-label="Search snippets"
            aria-expanded="true"
            aria-controls="snippet-picker-list"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlighted(0);
            }}
            onKeyDown={onSearchKeyDown}
            placeholder="Search snippets or ;keyword…"
            className="min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-faint"
          />
          <Kbd className="shrink-0 text-support text-muted-foreground">{keycaps("escape")[0]}</Kbd>
        </div>

        <div id="snippet-picker-list" ref={listRef} role="listbox" aria-label="Snippets" className="max-h-72 overflow-y-auto scrollbar-thin p-1.5">
          {snippets.length === 0 ? (
            <div className="flex flex-col items-center gap-2.5 px-4 py-8 text-center" data-testid="snippets-empty-state">
              <Bookmark aria-hidden className="size-5 text-faint" />
              <div className="space-y-1">
                <p className="text-body font-medium text-foreground">No snippets yet</p>
                <p className="text-support text-muted-foreground">Save prompts you reuse and trigger them with ;keyword or {bindingText(bindingsOf("composer.snippets")[0] ?? "mod+;")}.</p>
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                <Button type="button" size="sm" onClick={() => setEditor({ mode: "new" })}>
                  <Plus aria-hidden />
                  New snippet
                </Button>
                {lastPrompt?.trim() && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditor({ mode: "new", initialPrompt: lastPrompt.trim() })}
                  >
                    Save the last prompt
                  </Button>
                )}
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center gap-2.5 px-4 py-8 text-center" data-testid="snippets-no-match">
              <p className="text-body text-muted-foreground">No snippets match ;{cleanQuery}</p>
              {keywordQuery && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setEditor({ mode: "new", initialKeyword: cleanQuery })}
                >
                  <Plus aria-hidden />
                  New snippet “{cleanQuery}”
                </Button>
              )}
            </div>
          ) : (
            filtered.map((snippet, index) => (
              <div
                key={snippet.id}
                role="option"
                aria-selected={index === activeRow}
                data-index={index}
                onMouseEnter={() => setHighlighted(index)}
                onClick={() => onInsert(snippet)}
                className={cn(
                  "group flex min-h-13 cursor-default items-center gap-2 rounded-lg px-3 py-1.5 text-body",
                  index === activeRow ? "bg-veil-strong text-foreground" : "text-foreground/90 hover:bg-veil-raised",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium">{snippet.name}</span>
                    <span className="shrink-0 font-mono text-code text-faint">;{snippet.keyword}</span>
                  </div>
                  <p className="mt-0.5 truncate text-support text-muted-foreground">{snippet.body.split("\n")[0]}</p>
                </div>
                <div className={cn("flex shrink-0 items-center gap-0.5 focus-within:opacity-100", index !== activeRow && "opacity-0")} onClick={(event) => event.stopPropagation()}>
                  <WithTooltip label="Edit"><Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Edit ${snippet.name}`}
                    onClick={() => setEditor({ mode: "edit", snippet })}
                  >
                    <Pencil aria-hidden />
                  </Button></WithTooltip>
                  <WithTooltip label="Delete"><Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Delete ${snippet.name}`}
                    onClick={() => void deleteSnippet(snippet.id).then(() => setDeleted(snippet)).catch((error) => showError(`Couldn’t delete ${snippet.name}`, error))}
                  >
                    <Trash2 aria-hidden />
                  </Button></WithTooltip>
                </div>
              </div>
            ))
          )}
        </div>

        {(snippets.length > 0 || deleted) && (
          <div className="flex min-h-10 items-center justify-between gap-2 border-t border-hairline px-4 py-1.5 text-support text-muted-foreground">
            {deleted ? (
              <span role="status" className="flex min-w-0 items-center gap-1">
                <span className="truncate">Deleted {deleted.name}</span>
                <Button variant="ghost" size="xs" onClick={() => void saveSnippet({ name: deleted.name, keyword: deleted.keyword, body: deleted.body }).then(() => setDeleted(null)).catch((error) => showError(`Couldn’t put back ${deleted.name}`, error))}>Undo</Button>
              </span>
            ) : (
              <span className="flex items-center gap-3 text-faint">
                <span>↵ to insert</span>
                <span>{bindingText("mod+e")} to edit</span>
              </span>
            )}
            <Button type="button" variant="ghost" size="xs" onClick={() => setEditor({ mode: "new", initialKeyword: cleanQuery || undefined })}>
              <Plus aria-hidden />
              New snippet
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
