import { bindingText, bindingsOf } from "@/lib/shortcuts";
import { useState } from "react";
import { Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePromptTextProps } from "@/lib/autocorrect";
import {
  deleteSnippet,
  getSnippets,
  MAX_SNIPPET_BODY_CHARS,
  saveSnippet,
  snippetKeyword,
  suggestedSnippetKeyword,
  suggestedSnippetName,
  type Snippet,
} from "@/lib/snippets";

/**
 * Create or edit a local prompt snippet stored under `$TERMINALX_HOME/snippets`
 * (PRO-238, screen 03.26). Guards unsaved edits with a discard confirmation.
 */
export function SnippetEditorDialog({
  editing,
  initialPrompt = "",
  initialKeyword = "",
  onUseInChat,
  onSaved,
  onDeleted,
  onClose,
}: {
  editing?: Snippet;
  initialPrompt?: string;
  initialKeyword?: string;
  onUseInChat?: (body: string) => void;
  onSaved?: (snippet: Snippet) => void;
  onDeleted?: (id: string) => void;
  onClose: () => void;
}) {
  const initialName = editing?.name ?? (initialKeyword ? initialKeyword : initialPrompt ? suggestedSnippetName(initialPrompt) : "");
  const startKeyword = editing?.keyword ?? (initialKeyword ? snippetKeyword(initialKeyword) : initialPrompt ? suggestedSnippetKeyword(initialPrompt) : "");
  const startBody = editing?.body ?? initialPrompt;

  const [name, setName] = useState(initialName);
  const [keyword, setKeyword] = useState(startKeyword);
  const [keywordTouched, setKeywordTouched] = useState(!!editing || !!initialKeyword);
  const [body, setBody] = useState(startBody);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textProps = usePromptTextProps();

  const normalizedKeyword = snippetKeyword(keyword || name);
  const taken = getSnippets().find((item) => item.keyword === normalizedKeyword && item.id !== editing?.id);
  const dirty = name !== initialName || keyword !== startKeyword || body !== startBody;
  const tooLong = body.length > MAX_SNIPPET_BODY_CHARS;
  const canSave = !!normalizedKeyword && !!body.trim() && !tooLong && !saving;

  const requestClose = () => {
    if (dirty && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await saveSnippet({
        id: editing?.id,
        name: name.trim() || normalizedKeyword,
        keyword: normalizedKeyword,
        body,
      });
      onSaved?.(saved);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editing || saving) return;
    setSaving(true);
    setError(null);
    try {
      await deleteSnippet(editing.id);
      onDeleted?.(editing.id);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) requestClose(); }}>
      <DialogContent width="max-w-[30rem]" data-testid="snippet-editor-dialog" onEscapeKeyDown={(event) => {
        if (dirty) {
          event.preventDefault();
          setConfirmDiscard(true);
        }
      }}>
        <DialogHeader>
          <DialogTitle>{editing ? "Edit snippet" : "New snippet"}</DialogTitle>
          <DialogDescription>Snippets live in $TERMINALX_HOME/snippets. Type ;keyword or press {bindingText(bindingsOf("composer.snippets")[0] ?? "mod+;")} in any composer.</DialogDescription>
        </DialogHeader>
        <form
          className="my-4 space-y-3 text-body"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <label className="block space-y-1">
            <span className="text-support text-muted-foreground">Name</span>
            <input
              autoFocus
              aria-label="Name"
              maxLength={80}
              value={name}
              placeholder="Review diff"
              onChange={(event) => {
                const next = event.target.value;
                setName(next);
                setConfirmDiscard(false);
                if (!keywordTouched) setKeyword(snippetKeyword(next));
              }}
              className="w-full rounded-md border border-hairline bg-background px-3 py-1.5 text-body outline-none focus-visible:outline focus-visible:outline-ring"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-support text-muted-foreground">Keyword</span>
            <div className="flex items-center rounded-md border border-hairline bg-background px-3 focus-within:outline focus-within:outline-ring">
              <span className="font-mono text-muted-foreground" aria-hidden>;</span>
              <input
                aria-label="Keyword"
                maxLength={40}
                value={keyword}
                placeholder="review"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setKeywordTouched(true);
                  setKeyword(event.target.value);
                  setConfirmDiscard(false);
                }}
                aria-describedby="snippet-keyword-hint"
                className="w-full bg-transparent py-1.5 font-mono text-code outline-none"
              />
            </div>
            <span id="snippet-keyword-hint" className="block text-support text-muted-foreground">
              {!normalizedKeyword
                ? "Give it a keyword to trigger with ;keyword."
                : taken
                  ? `Replaces the snippet ;${normalizedKeyword}.`
                  : `Triggers on ;${normalizedKeyword} and /${normalizedKeyword}.`}
            </span>
          </label>
          <label className="block space-y-1">
            <span className="flex items-center justify-between text-support text-muted-foreground">
              <span>Prompt</span>
              <span className={tooLong ? "tabular-nums text-destructive" : "tabular-nums text-faint"} data-testid="snippet-body-count">
                {body.length.toLocaleString("en-US")} / {MAX_SNIPPET_BODY_CHARS.toLocaleString("en-US")}
              </span>
            </span>
            <textarea
              {...textProps}
              aria-label="Prompt"
              value={body}
              maxLength={MAX_SNIPPET_BODY_CHARS}
              onChange={(event) => {
                setBody(event.target.value);
                setConfirmDiscard(false);
              }}
              placeholder="Write the prompt to insert. Use {{variable}} for placeholders."
              className="max-h-60 min-h-28 w-full resize-y rounded-md border border-hairline bg-background px-3 py-2 text-body outline-none focus-visible:outline focus-visible:outline-ring"
            />
          </label>
          {error && <p role="alert" className="text-body text-destructive">{error}</p>}
          {confirmDiscard && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md px-3 py-2 text-body bg-warning/8" data-testid="snippet-discard-confirm">
              <span className="text-foreground">Discard changes to this snippet?</span>
              <div className="flex items-center gap-1.5">
                <Button type="button" size="xs" variant="ghost" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
                <Button type="button" size="xs" variant="destructive" onClick={onClose}>Discard</Button>
              </div>
            </div>
          )}
          <button type="submit" hidden />
        </form>
        <DialogFooter className="flex-wrap gap-2">
          {editing && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => void handleDelete()}
              className="mr-auto text-destructive hover:text-destructive"
              aria-label="Delete snippet"
            >
              <Trash2 aria-hidden />
              Delete
            </Button>
          )}
          {onUseInChat && body.trim() && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => {
                onUseInChat(body.trim());
                onClose();
              }}
            >
              Use in chat
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={requestClose}>Cancel</Button>
          <Button type="button" size="sm" disabled={!canSave} onClick={() => void handleSave()}>
            {taken ? "Replace" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
