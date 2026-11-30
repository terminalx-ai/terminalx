import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { type CodeThemeId, codeThemeTokens, getCodeTheme } from "./codeThemes";

const extensionCache = new Map<string, Extension>();

export function codeMirrorThemeExtension(id: CodeThemeId, mode: "dark" | "light"): Extension {
  const key = `${id}:${mode}`;
  const cached = extensionCache.get(key);
  if (cached) return cached;

  const def = getCodeTheme(id);
  const tokens = codeThemeTokens(id, mode);

  const highlight = syntaxHighlighting(
    HighlightStyle.define(
      def.matchesAppTheme
        ? [
            { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: "var(--accent-thinking)" },
            { tag: [t.string, t.special(t.string)], color: "var(--accent-add)" },
            { tag: [t.number, t.bool, t.null, t.atom], color: "var(--accent-command)" },
            { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--ink-faint)", fontStyle: "italic" },
            { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--accent-mention)" },
            { tag: [t.typeName, t.className, t.namespace], color: "var(--warning)" },
            { tag: [t.propertyName, t.attributeName], color: "var(--foreground)" },
            { tag: [t.definition(t.variableName)], color: "var(--foreground)" },
            { tag: t.heading, fontWeight: "600" },
            { tag: t.emphasis, fontStyle: "italic" },
            { tag: t.strong, fontWeight: "600" },
            { tag: t.link, color: "var(--accent-mention)", textDecoration: "underline" },
            { tag: [t.tagName], color: "var(--accent-thinking)" },
            { tag: t.invalid, color: "var(--destructive)" },
          ]
        : [
            { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: tokens.keyword },
            { tag: [t.string, t.special(t.string)], color: tokens.string },
            { tag: [t.number, t.bool, t.null, t.atom], color: tokens.number },
            { tag: [t.comment, t.lineComment, t.blockComment], color: tokens.comment, fontStyle: "italic" },
            { tag: [t.function(t.variableName), t.function(t.propertyName)], color: tokens.function },
            { tag: [t.typeName, t.className, t.namespace], color: tokens.type },
            { tag: [t.propertyName, t.attributeName], color: tokens.property },
            { tag: [t.definition(t.variableName)], color: tokens.foreground },
            { tag: [t.operator], color: tokens.operator },
            { tag: t.heading, fontWeight: "600", color: tokens.function },
            { tag: t.emphasis, fontStyle: "italic" },
            { tag: t.strong, fontWeight: "600" },
            { tag: t.link, color: tokens.function, textDecoration: "underline" },
            { tag: [t.tagName], color: tokens.tag },
            { tag: t.invalid, color: tokens.invalid },
          ],
    ),
  );

  const surface = def.matchesAppTheme
    ? []
    : EditorView.theme({
        "&": { backgroundColor: tokens.background, color: tokens.foreground },
        ".cm-content": { caretColor: tokens.foreground },
        ".cm-cursor": { borderLeftColor: tokens.foreground },
        ".cm-gutters": { backgroundColor: tokens.background, color: tokens.gutter },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: `${tokens.selection} !important` },
      });

  const combined: Extension = [surface, highlight];
  extensionCache.set(key, combined);
  return combined;
}
