import { useId, useState } from "react";
import { ChevronDown, ChevronRight, RotateCcw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { usePrefs } from "@/lib/prefs";
import {
  composeFinalPrompt,
  hasCustomPrompt,
  REPOSITORY_PROMPT_SPECS,
  type RepositoryPromptSpec,
} from "@/lib/repositoryPrompts";
import { updateProject } from "@/lib/sessions";
import type { RepositoryPromptKey, RepositoryPrompts } from "@/types/repositorySettings";
import type { Project } from "@/types/session";
import { RepositoryFieldError, useRepositoryMutation } from "./repositoryEditor";

/**
 * PRO-181, designs 11.06, 10.04 & 10.05: Action prompts section on Project → Actions.
 * Shows General instructions + five Git action prompts, an "Edited" mark when set,
 * and a live "Preview final prompt" of what the agent receives.
 */
export function RepositoryPromptsSection({ project }: { project: Project }) {
  const prefs = usePrefs();
  const [editing, setEditing] = useState<RepositoryPromptSpec | null>(null);
  const [previewKey, setPreviewKey] = useState<RepositoryPromptKey | null>(null);
  const mutation = useRepositoryMutation();
  const titleId = useId();
  const errorId = useId();
  const prompts: RepositoryPrompts = project.repositorySettings?.prompts ?? {};

  const savePrompt = async (key: RepositoryPromptKey, value: string | null) => {
    const nextPrompts: RepositoryPrompts = {
      ...prompts,
      [key]: value?.trim() ? value.trim() : null,
    };
    return mutation.run(async () => {
      try {
        await updateProject(project.path, {
          repositorySettings: {
            ...project.repositorySettings,
            filesToCopy: project.repositorySettings?.filesToCopy ?? [],
            prompts: nextPrompts,
          },
        });
      } catch (cause) {
        throw new Error(errorMessage(cause));
      }
    });
  };

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3" data-testid="repository-prompts-section">
      <div className="min-w-0">
        <h4 id={titleId} className="text-[15px] font-semibold">Action prompts</h4>
        <p className="mt-1 text-[13px] text-muted-foreground">
          Instructions for agents in {project.name}. General instructions apply to every new Claude Code and Codex tab; action prompts guide Git actions.
        </p>
      </div>
      <ol aria-label="Action prompts" className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline-strong">
        {REPOSITORY_PROMPT_SPECS.map((spec) => {
          const edited = hasCustomPrompt(prompts, spec.key);
          const previewOpen = previewKey === spec.key;
          const personalPrompt = spec.key === "fixChecks" ? prefs.fixErrorsInstructions : null;
          const composed = previewOpen
            ? composeFinalPrompt(spec.key, {
                projectName: project.name,
                projectPrompt: prompts[spec.key],
                personalPrompt,
              })
            : null;
          return (
            <li key={spec.key} className="bg-background px-3 py-2.5" data-prompt-row={spec.key}>
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium">{spec.title}</span>
                    {edited && (
                      <span className="inline-flex h-[18px] items-center rounded bg-accent/15 px-1.5 text-[11px] font-medium text-accent">
                        Edited
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">{spec.description}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-expanded={previewOpen}
                    aria-label={`Preview final prompt for ${spec.title}`}
                    onClick={() => setPreviewKey(previewOpen ? null : spec.key)}
                  >
                    {previewOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                    Preview
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={mutation.busy}
                    aria-label={`Edit ${spec.title}`}
                    onClick={() => {
                      mutation.clearError();
                      setEditing(spec);
                    }}
                  >
                    Edit
                  </Button>
                </div>
              </div>
              {previewOpen && composed && (
                <div className="mt-2.5 rounded-md border border-hairline bg-well p-3 text-xs" data-testid={`prompt-preview-${spec.key}`}>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">What the agent receives</span>
                    {composed.layers.length > 0 && (
                      <span className="text-[11px] text-faint">
                        {composed.layers.map((layer) => layer.label).join(" → ")}
                      </span>
                    )}
                  </div>
                  <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-muted-foreground">
                    {composed.finalText}
                  </pre>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {!editing && <RepositoryFieldError id={errorId} error={mutation.error} />}
      {editing && (
        <PromptEditorDialog
          key={editing.key}
          spec={editing}
          projectName={project.name}
          initialValue={prompts[editing.key] ?? ""}
          personalPrompt={editing.key === "fixChecks" ? prefs.fixErrorsInstructions : null}
          busy={mutation.busy}
          error={mutation.error}
          onClose={() => setEditing(null)}
          onSave={async (value) => {
            if (await savePrompt(editing.key, value)) setEditing(null);
          }}
        />
      )}
    </section>
  );
}

function PromptEditorDialog({
  spec,
  projectName,
  initialValue,
  personalPrompt,
  busy,
  error,
  onClose,
  onSave,
}: {
  spec: RepositoryPromptSpec;
  projectName: string;
  initialValue: string;
  personalPrompt: string | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (value: string | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState(initialValue);
  const [showPreview, setShowPreview] = useState(false);
  const id = useId();
  const composed = composeFinalPrompt(spec.key, {
    projectName,
    projectPrompt: draft,
    personalPrompt,
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent showClose={!busy} className="gap-0 p-0">
        <DialogHeader className="mb-0 px-5 pt-5">
          <DialogTitle className="text-base font-semibold">{spec.title}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">{spec.description}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void onSave(draft);
          }}
        >
          <fieldset disabled={busy} className="min-w-0 space-y-3 px-5 pb-4 pt-4">
            <div>
              <label htmlFor={`${id}-text`} className="mb-1.5 block text-xs font-medium">
                Project instructions
              </label>
              <textarea
                id={`${id}-text`}
                autoFocus
                rows={6}
                maxLength={16384}
                value={draft}
                placeholder={spec.placeholder}
                onChange={(event) => setDraft(event.target.value)}
                className={cn(
                  "min-h-[120px] w-full rounded-md border border-border bg-well px-3 py-2 text-[13px] leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                )}
              />
            </div>
            <div>
              <button
                type="button"
                aria-expanded={showPreview}
                onClick={() => setShowPreview((open) => !open)}
                className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                {showPreview ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                Preview final prompt
              </button>
              {showPreview && (
                <div className="mt-2 rounded-md border border-hairline bg-well p-3 text-xs" data-testid="dialog-prompt-preview">
                  <div className="mb-1 font-medium text-foreground">What the agent receives</div>
                  <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-muted-foreground">
                    {composed.finalText}
                  </pre>
                </div>
              )}
            </div>
            <RepositoryFieldError id={`${id}-error`} error={error} />
          </fieldset>
          <DialogFooter className="mt-0 items-center justify-between border-t border-hairline px-4 py-3">
            {initialValue.trim() && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void onSave(null)}
              >
                <RotateCcw />
                Reset to default
              </Button>
            )}
            <div className="ml-auto flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button type="submit" size="sm" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
