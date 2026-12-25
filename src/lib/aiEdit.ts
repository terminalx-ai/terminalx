import { invoke } from "@tauri-apps/api/core";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { getPrefs } from "@/lib/prefs";

export type AiEditStyle = "clear" | "formal" | "short" | "friendly" | "detailed" | "improve";

export type AiEdit =
  | { kind: "fix" }
  | { kind: "style"; style: AiEditStyle }
  | { kind: "translate"; language: string };

export type AiEditorModelId = "claude:haiku" | "claude:sonnet";
export type EnglishVariantPref = "system" | "en-US" | "en-GB";
export type ResolvedEnglishVariant = "en-US" | "en-GB";

export interface AiEditorModelInfo {
  id: AiEditorModelId;
  label: string;
  provider: "claude";
  providerName: string;
}

/**
 * Verified writing models whose CLI supports a one-shot, no-tools mode.
 * Claude Haiku is the default. Other CLIs are added only after their no-tools
 * one-shot flags are verified against the real CLI.
 */
export const AI_EDITOR_MODELS: readonly AiEditorModelInfo[] = [
  { id: "claude:haiku", label: "Claude Haiku", provider: "claude", providerName: "Anthropic (via Claude Code)" },
  { id: "claude:sonnet", label: "Claude Sonnet", provider: "claude", providerName: "Anthropic (via Claude Code)" },
];

export function aiEditorModelInfo(id?: string | null): AiEditorModelInfo {
  return AI_EDITOR_MODELS.find((m) => m.id === id) ?? AI_EDITOR_MODELS[0];
}

const UK_REGIONS = new Set(["GB", "AU", "NZ", "IE", "ZA", "IN", "SG", "HK", "MY"]);

/** Resolve `"system"` against the browser/OS locale (defaults to US English when non-UK/unknown). */
export function resolveEnglishVariant(pref: EnglishVariantPref, locale?: string): ResolvedEnglishVariant {
  if (pref === "en-US" || pref === "en-GB") return pref;
  const tag = (locale ?? (typeof navigator !== "undefined" ? navigator.language : "") ?? "").trim();
  const parts = tag.split(/[-_]/);
  const region = parts.slice(1).find((p) => /^[a-zA-Z]{2}$/.test(p))?.toUpperCase();
  if (parts[0]?.toLowerCase() === "en" && region && UK_REGIONS.has(region)) return "en-GB";
  return "en-US";
}

/** Where a composer's AI Editor sends a draft. */
export interface AiEditorBackend {
  run: (edit: AiEdit, text: string, requestId: string) => Promise<string>;
  cancel: (requestId: string) => void;
  /** Human-readable model name shown in the dialog (e.g. "Claude Haiku"). */
  modelLabel?: string;
  /** Where the draft is sent (e.g. "Anthropic (via Claude Code)"). */
  providerName?: string;
}

function currentEditOptions(): { model: AiEditorModelId; englishVariant: ResolvedEnglishVariant } {
  const prefs = getPrefs();
  return {
    model: prefs.aiEditorModel,
    englishVariant: resolveEnglishVariant(prefs.englishVariant),
  };
}

/** A local tab's AI Editor run, using the chosen verified writing model with no tools. */
export function localAiEditor(sessionId: string, tabId: string): AiEditorBackend {
  return {
    get modelLabel() {
      return aiEditorModelInfo(getPrefs().aiEditorModel).label;
    },
    get providerName() {
      return aiEditorModelInfo(getPrefs().aiEditorModel).providerName;
    },
    run: (edit, text, requestId) => {
      const { model, englishVariant } = currentEditOptions();
      return invoke<string>("ai_edit", { sessionId, tabId, requestId, edit, text, model, englishVariant });
    },
    cancel: (requestId) => {
      void invoke("ai_edit_cancel", { requestId }).catch(() => undefined);
    },
  };
}

/** A draft-only one-shot AI Editor for Home and non-Claude local tabs. */
export function draftAiEditor(cwd?: string | null): AiEditorBackend {
  return {
    get modelLabel() {
      return aiEditorModelInfo(getPrefs().aiEditorModel).label;
    },
    get providerName() {
      return aiEditorModelInfo(getPrefs().aiEditorModel).providerName;
    },
    run: (edit, text, requestId) => {
      const { model, englishVariant } = currentEditOptions();
      return invoke<string>("ai_edit_draft", { cwd: cwd ?? null, requestId, edit, text, model, englishVariant });
    },
    cancel: (requestId) => {
      void invoke("ai_edit_cancel", { requestId }).catch(() => undefined);
    },
  };
}

/**
 * Remote cloud/machine AI Editor (`ai-assist/1`, C7): executes strictly on the
 * remote runtime over WorkspaceRpcClient and NEVER invokes local Tauri commands.
 */
export function remoteAiEditor(
  client: WorkspaceRpcClient,
  sessionId: string,
  tabId: string,
  harness: string,
): AiEditorBackend {
  return {
    get modelLabel() {
      return aiEditorModelInfo(getPrefs().aiEditorModel).label;
    },
    get providerName() {
      return aiEditorModelInfo(getPrefs().aiEditorModel).providerName;
    },
    run: async (edit, text, requestId) => {
      const { model, englishVariant } = currentEditOptions();
      const result = harness === "claude"
        ? await client.aiEdit({
            sessionId,
            tabId,
            requestId,
            edit: edit as unknown as Record<string, unknown>,
            text,
            model,
            englishVariant,
          })
        : await client.aiEditDraft({
            sessionId,
            requestId,
            edit: edit as unknown as Record<string, unknown>,
            text,
            model,
            englishVariant,
          });
      return result.text;
    },
    cancel: (requestId) => {
      void client.aiEditCancel(requestId).catch(() => undefined);
    },
  };
}
