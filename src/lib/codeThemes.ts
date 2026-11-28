import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { createCodePlugin } from "@streamdown/code";

type ShikiThemeName = NonNullable<NonNullable<Parameters<typeof createCodePlugin>[0]>["themes"]>[number];

export type CodeThemeId =
  | "den"
  | "catppuccin-mocha"
  | "dracula"
  | "nord"
  | "tokyo-night"
  | "gruvbox-dark"
  | "solarized-dark"
  | "catppuccin-latte"
  | "github-light";

export type MarkdownStyle = "default" | "tufte";

export interface CodeThemeTokens {
  background: string;
  foreground: string;
  comment: string;
  keyword: string;
  string: string;
  number: string;
  function: string;
  type: string;
  property: string;
  operator: string;
  tag: string;
  invalid: string;
  gutter: string;
  selection: string;
}

export interface CodeThemeDefinition {
  id: CodeThemeId;
  name: string;
  group: "dark" | "light";
  /** True for "Den (matches theme)", which adapts to light/dark app mode. */
  matchesAppTheme?: boolean;
  shikiLight: ShikiThemeName;
  shikiDark: ShikiThemeName;
  tokens: {
    dark: CodeThemeTokens;
    light: CodeThemeTokens;
  };
}

export const DEFAULT_CODE_THEME: CodeThemeId = "den";
export const DEFAULT_MARKDOWN_STYLE: MarkdownStyle = "default";

/**
 * All 9 code themes from screen 09.11 (PRO-168).
 * Comment and plain-text colours are tuned so every theme meets WCAG AA (4.5:1)
 * on its own background (verified in codeThemes.test.ts).
 */
export const CODE_THEMES: readonly CodeThemeDefinition[] = [
  {
    id: "den",
    name: "Den (matches theme)",
    group: "dark",
    matchesAppTheme: true,
    shikiLight: "github-light",
    shikiDark: "github-dark",
    tokens: {
      dark: {
        background: "#1c1d22",
        foreground: "#e8e6e1",
        comment: "#9ea2ad",
        keyword: "#c4a7e7",
        string: "#7dc795",
        number: "#e5b567",
        function: "#7ab0e5",
        type: "#e8c468",
        property: "#e8e6e1",
        operator: "#c4a7e7",
        tag: "#c4a7e7",
        invalid: "#f07178",
        gutter: "#8c909c",
        selection: "rgba(122, 176, 229, 0.30)",
      },
      light: {
        background: "#f5f5f3",
        foreground: "#23242a",
        comment: "#595d69",
        keyword: "#7a40a8",
        string: "#1d6f42",
        number: "#8f5600",
        function: "#185a9d",
        type: "#7c5100",
        property: "#23242a",
        operator: "#7a40a8",
        tag: "#7a40a8",
        invalid: "#b92d2d",
        gutter: "#666b78",
        selection: "rgba(24, 90, 157, 0.20)",
      },
    },
  },
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    group: "dark",
    shikiLight: "catppuccin-mocha",
    shikiDark: "catppuccin-mocha",
    tokens: {
      dark: {
        background: "#1e1e2e",
        foreground: "#cdd6f4",
        comment: "#9399b2",
        keyword: "#cba6f7",
        string: "#a6e3a1",
        number: "#fab387",
        function: "#89b4fa",
        type: "#f9e2af",
        property: "#b4befe",
        operator: "#89dceb",
        tag: "#f38ba8",
        invalid: "#f38ba8",
        gutter: "#7f849c",
        selection: "rgba(137, 180, 250, 0.28)",
      },
      light: {
        background: "#1e1e2e",
        foreground: "#cdd6f4",
        comment: "#9399b2",
        keyword: "#cba6f7",
        string: "#a6e3a1",
        number: "#fab387",
        function: "#89b4fa",
        type: "#f9e2af",
        property: "#b4befe",
        operator: "#89dceb",
        tag: "#f38ba8",
        invalid: "#f38ba8",
        gutter: "#7f849c",
        selection: "rgba(137, 180, 250, 0.28)",
      },
    },
  },
  {
    id: "dracula",
    name: "Dracula",
    group: "dark",
    shikiLight: "dracula",
    shikiDark: "dracula",
    tokens: {
      dark: {
        background: "#282a36",
        foreground: "#f8f8f2",
        comment: "#9aa4d2",
        keyword: "#ff79c6",
        string: "#f1fa8c",
        number: "#bd93f9",
        function: "#50fa7b",
        type: "#8be9fd",
        property: "#f8f8f2",
        operator: "#ff79c6",
        tag: "#ff79c6",
        invalid: "#ff5555",
        gutter: "#8c96c2",
        selection: "rgba(68, 71, 90, 0.75)",
      },
      light: {
        background: "#282a36",
        foreground: "#f8f8f2",
        comment: "#9aa4d2",
        keyword: "#ff79c6",
        string: "#f1fa8c",
        number: "#bd93f9",
        function: "#50fa7b",
        type: "#8be9fd",
        property: "#f8f8f2",
        operator: "#ff79c6",
        tag: "#ff79c6",
        invalid: "#ff5555",
        gutter: "#8c96c2",
        selection: "rgba(68, 71, 90, 0.75)",
      },
    },
  },
  {
    id: "nord",
    name: "Nord",
    group: "dark",
    shikiLight: "nord",
    shikiDark: "nord",
    tokens: {
      dark: {
        background: "#2e3440",
        foreground: "#eceff4",
        comment: "#9aa7be",
        keyword: "#81a1c1",
        string: "#a3be8c",
        number: "#b48ead",
        function: "#88c0d0",
        type: "#8fbcbb",
        property: "#d8dee9",
        operator: "#81a1c1",
        tag: "#81a1c1",
        invalid: "#d08770",
        gutter: "#8b98b0",
        selection: "rgba(136, 192, 208, 0.25)",
      },
      light: {
        background: "#2e3440",
        foreground: "#eceff4",
        comment: "#9aa7be",
        keyword: "#81a1c1",
        string: "#a3be8c",
        number: "#b48ead",
        function: "#88c0d0",
        type: "#8fbcbb",
        property: "#d8dee9",
        operator: "#81a1c1",
        tag: "#81a1c1",
        invalid: "#d08770",
        gutter: "#8b98b0",
        selection: "rgba(136, 192, 208, 0.25)",
      },
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    group: "dark",
    shikiLight: "tokyo-night",
    shikiDark: "tokyo-night",
    tokens: {
      dark: {
        background: "#1a1b26",
        foreground: "#c0caf5",
        comment: "#8a95c4",
        keyword: "#bb9af7",
        string: "#9ece6a",
        number: "#ff9e64",
        function: "#7aa2f7",
        type: "#2ac3de",
        property: "#73daca",
        operator: "#89ddff",
        tag: "#f7768e",
        invalid: "#f7768e",
        gutter: "#737aa2",
        selection: "rgba(122, 162, 247, 0.26)",
      },
      light: {
        background: "#1a1b26",
        foreground: "#c0caf5",
        comment: "#8a95c4",
        keyword: "#bb9af7",
        string: "#9ece6a",
        number: "#ff9e64",
        function: "#7aa2f7",
        type: "#2ac3de",
        property: "#73daca",
        operator: "#89ddff",
        tag: "#f7768e",
        invalid: "#f7768e",
        gutter: "#737aa2",
        selection: "rgba(122, 162, 247, 0.26)",
      },
    },
  },
  {
    id: "gruvbox-dark",
    name: "Gruvbox Dark",
    group: "dark",
    shikiLight: "gruvbox-dark-medium",
    shikiDark: "gruvbox-dark-medium",
    tokens: {
      dark: {
        background: "#282828",
        foreground: "#ebdbb2",
        comment: "#a89984",
        keyword: "#fb4934",
        string: "#b8bb26",
        number: "#d3869b",
        function: "#8ec07c",
        type: "#fabd2f",
        property: "#83a598",
        operator: "#fe8019",
        tag: "#fb4934",
        invalid: "#fb4934",
        gutter: "#928374",
        selection: "rgba(215, 153, 33, 0.28)",
      },
      light: {
        background: "#282828",
        foreground: "#ebdbb2",
        comment: "#a89984",
        keyword: "#fb4934",
        string: "#b8bb26",
        number: "#d3869b",
        function: "#8ec07c",
        type: "#fabd2f",
        property: "#83a598",
        operator: "#fe8019",
        tag: "#fb4934",
        invalid: "#fb4934",
        gutter: "#928374",
        selection: "rgba(215, 153, 33, 0.28)",
      },
    },
  },
  {
    id: "solarized-dark",
    name: "Solarized Dark",
    group: "dark",
    shikiLight: "solarized-dark",
    shikiDark: "solarized-dark",
    tokens: {
      dark: {
        background: "#002b36",
        foreground: "#a5b4b4",
        comment: "#839496",
        keyword: "#859900",
        string: "#2aa198",
        number: "#d33682",
        function: "#268bd2",
        type: "#b58900",
        property: "#93a1a1",
        operator: "#859900",
        tag: "#268bd2",
        invalid: "#dc322f",
        gutter: "#73868a",
        selection: "rgba(38, 139, 210, 0.30)",
      },
      light: {
        background: "#002b36",
        foreground: "#a5b4b4",
        comment: "#839496",
        keyword: "#859900",
        string: "#2aa198",
        number: "#d33682",
        function: "#268bd2",
        type: "#b58900",
        property: "#93a1a1",
        operator: "#859900",
        tag: "#268bd2",
        invalid: "#dc322f",
        gutter: "#73868a",
        selection: "rgba(38, 139, 210, 0.30)",
      },
    },
  },
  {
    id: "catppuccin-latte",
    name: "Catppuccin Latte",
    group: "light",
    shikiLight: "catppuccin-latte",
    shikiDark: "catppuccin-latte",
    tokens: {
      dark: {
        background: "#eff1f5",
        foreground: "#4c4f69",
        comment: "#5c5f77",
        keyword: "#8839ef",
        string: "#2d7a22",
        number: "#b34700",
        function: "#1e66f5",
        type: "#9a5f00",
        property: "#4c4f69",
        operator: "#047a9e",
        tag: "#d20f39",
        invalid: "#d20f39",
        gutter: "#6c6f85",
        selection: "rgba(30, 102, 245, 0.18)",
      },
      light: {
        background: "#eff1f5",
        foreground: "#4c4f69",
        comment: "#5c5f77",
        keyword: "#8839ef",
        string: "#2d7a22",
        number: "#b34700",
        function: "#1e66f5",
        type: "#9a5f00",
        property: "#4c4f69",
        operator: "#047a9e",
        tag: "#d20f39",
        invalid: "#d20f39",
        gutter: "#6c6f85",
        selection: "rgba(30, 102, 245, 0.18)",
      },
    },
  },
  {
    id: "github-light",
    name: "GitHub Light",
    group: "light",
    shikiLight: "github-light",
    shikiDark: "github-light",
    tokens: {
      dark: {
        background: "#ffffff",
        foreground: "#24292f",
        comment: "#57606a",
        keyword: "#cf222e",
        string: "#0a3069",
        number: "#0550ae",
        function: "#8250df",
        type: "#953800",
        property: "#0550ae",
        operator: "#cf222e",
        tag: "#116329",
        invalid: "#cf222e",
        gutter: "#6e7781",
        selection: "rgba(9, 105, 218, 0.18)",
      },
      light: {
        background: "#ffffff",
        foreground: "#24292f",
        comment: "#57606a",
        keyword: "#cf222e",
        string: "#0a3069",
        number: "#0550ae",
        function: "#8250df",
        type: "#953800",
        property: "#0550ae",
        operator: "#cf222e",
        tag: "#116329",
        invalid: "#cf222e",
        gutter: "#6e7781",
        selection: "rgba(9, 105, 218, 0.18)",
      },
    },
  },
];

const BY_ID = new Map<CodeThemeId, CodeThemeDefinition>(CODE_THEMES.map((theme) => [theme.id, theme]));

export function coerceCodeTheme(value: unknown): CodeThemeId {
  return typeof value === "string" && BY_ID.has(value as CodeThemeId) ? (value as CodeThemeId) : DEFAULT_CODE_THEME;
}

export function coerceMarkdownStyle(value: unknown): MarkdownStyle {
  return value === "tufte" ? "tufte" : "default";
}

export function getCodeTheme(id: CodeThemeId): CodeThemeDefinition {
  return BY_ID.get(id) ?? BY_ID.get(DEFAULT_CODE_THEME)!;
}

export function codeThemeTokens(id: CodeThemeId, mode: "dark" | "light"): CodeThemeTokens {
  const def = getCodeTheme(id);
  return mode === "dark" ? def.tokens.dark : def.tokens.light;
}

export function shikiThemesFor(id: CodeThemeId): [ShikiThemeName, ShikiThemeName] {
  const def = getCodeTheme(id);
  return [def.shikiLight, def.shikiDark];
}

const extensionCache = new Map<string, Extension>();

/**
 * CodeMirror highlight style + surface colours for `id` in `mode`.
 * For "den", leaves the editor background transparent so it matches the app theme;
 * for explicit named themes, applies the theme's authentic ground and tokens.
 */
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

export function applyCodeThemeCss(id: CodeThemeId, mode: "dark" | "light") {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const def = getCodeTheme(id);
  const tokens = codeThemeTokens(id, mode);
  root.setAttribute("data-code-theme", def.id);
  if (def.matchesAppTheme) {
    root.style.removeProperty("--code-theme-bg");
    root.style.removeProperty("--code-theme-fg");
    root.style.removeProperty("--code-theme-comment");
  } else {
    root.style.setProperty("--code-theme-bg", tokens.background);
    root.style.setProperty("--code-theme-fg", tokens.foreground);
    root.style.setProperty("--code-theme-comment", tokens.comment);
  }
}
