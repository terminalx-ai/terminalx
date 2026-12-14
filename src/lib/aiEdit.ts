import { invoke } from "@tauri-apps/api/core";
import { getPrefs, type Prefs } from "@/lib/prefs";
import { wordDiff } from "@/lib/wordDiff";

export type AiEditStyle = "clear" | "formal" | "short" | "friendly" | "detailed" | "improve";

export type AiEdit =
  | { kind: "fix" }
  | { kind: "style"; style: AiEditStyle }
  | { kind: "translate"; language: string };

export type AiEditorModel = Prefs["aiEditorModel"];
export type EnglishVariant = Prefs["englishVariant"];

/**
 * The writing models offered. Claude Code is the only agent CLI with a one-shot
 * run that has no tools at all, so every model here goes to Anthropic through
 * the person's Claude Code sign-in, from a tab of any agent.
 */
export const AI_EDITOR_MODELS: readonly { value: AiEditorModel; label: string; provider: string }[] = [
  { value: "haiku", label: "Claude Haiku", provider: "Anthropic" },
  { value: "sonnet", label: "Claude Sonnet", provider: "Anthropic" },
  { value: "opus", label: "Claude Opus", provider: "Anthropic" },
];

function modelEntry(model: AiEditorModel) {
  return AI_EDITOR_MODELS.find((entry) => entry.value === model) ?? AI_EDITOR_MODELS[0];
}

export function aiEditorModelLabel(model: AiEditorModel): string {
  return modelEntry(model).label;
}

export function aiEditorProvider(model: AiEditorModel): string {
  return modelEntry(model).provider;
}

/** US or UK spelling: the chosen one, or the system language's (other English locales spell the British way). */
export function englishFor(variant: EnglishVariant, language: string): "us" | "uk" {
  if (variant !== "system") return variant;
  const [base, region = ""] = language.toLowerCase().split(/[-_]/);
  return base === "en" && region !== "" && region !== "us" ? "uk" : "us";
}

function systemLanguage(): string {
  return typeof navigator === "undefined" ? "en-US" : navigator.language || "en-US";
}

/** Where a composer's AI Editor sends a draft. */
export interface AiEditorBackend {
  run: (edit: AiEdit, text: string, requestId: string) => Promise<string>;
  cancel: (requestId: string) => void;
}

/** The person's Claude Code sign-in, in a one-shot run with no tools, from a tab of any agent. */
export function localAiEditor(sessionId: string, tabId: string): AiEditorBackend {
  return {
    run: (edit, text, requestId) => {
      const { aiEditorModel, englishVariant } = getPrefs();
      return invoke<string>("ai_edit", { sessionId, tabId, requestId, edit, text, model: aiEditorModel, english: englishFor(englishVariant, systemLanguage()) });
    },
    cancel: (requestId) => {
      void invoke("ai_edit_cancel", { requestId }).catch(() => undefined);
    },
  };
}

/** A draft-only one-shot AI Editor for Home and non-Claude local tabs, on the default Claude Code account. */
export function draftAiEditor(cwd?: string | null): AiEditorBackend {
  return {
    run: (edit, text, requestId) => {
      const { aiEditorModel, englishVariant } = getPrefs();
      return invoke<string>("ai_edit_draft", { cwd: cwd ?? null, requestId, edit, text, model: aiEditorModel, english: englishFor(englishVariant, systemLanguage()) });
    },
    cancel: (requestId) => {
      void invoke("ai_edit_cancel", { requestId }).catch(() => undefined);
    },
  };
}

/** Selected text in the draft, as offsets. */
export interface DraftSelection {
  start: number;
  end: number;
}

/** Selection first: what is sent, and how its edit goes back into the whole draft. */
export function withSelection(draft: string, selection: DraftSelection | null | undefined): { source: string; partial: boolean; apply: (edited: string) => string } {
  const usable = !!selection && selection.start >= 0 && selection.end <= draft.length && selection.end > selection.start && !!draft.slice(selection.start, selection.end).trim();
  if (!usable) return { source: draft, partial: false, apply: (edited) => edited };
  const { start, end } = selection;
  return { source: draft.slice(start, end), partial: true, apply: (edited) => draft.slice(0, start) + edited + draft.slice(end) };
}

/** One suggested change: what it removes and what it adds, in place. */
export interface TrackedChange {
  id: number;
  removed: string;
  added: string;
}

type Piece = { kind: "same"; text: string } | { kind: "change"; change: TrackedChange };

export interface TrackedChanges {
  pieces: Piece[];
  list: TrackedChange[];
}

/** The edit as separate changes, each accepted or rejected on its own. */
export function trackedChanges(source: string, result: string): TrackedChanges {
  const pieces: Piece[] = [];
  const list: TrackedChange[] = [];
  let open: TrackedChange | null = null;
  for (const part of wordDiff(source, result)) {
    if (part.kind === "same") {
      open = null;
      pieces.push({ kind: "same", text: part.text });
      continue;
    }
    if (!open) {
      open = { id: list.length, removed: "", added: "" };
      list.push(open);
      pieces.push({ kind: "change", change: open });
    }
    if (part.kind === "remove") open.removed += part.text;
    else open.added += part.text;
  }
  return { pieces, list };
}

/** The text with the accepted changes made and the rest left as written. */
export function applyChoices(changes: TrackedChanges, accepted: ReadonlySet<number>): string {
  return changes.pieces.map((piece) => (piece.kind === "same" ? piece.text : accepted.has(piece.change.id) ? piece.change.added : piece.change.removed)).join("");
}
