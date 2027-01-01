/**
 * Mobile virtualized source code and diff line renderer.
 *
 * MIT License — Ported and adapted for TerminalX Mobile from Orca
 * (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see
 * THIRD-PARTY-NOTICES.md) split-gutter code viewer patterns, with TerminalX
 * theme tokens, built-in lightweight syntax tokenization, dual-column line
 * numbers, and expandable context controls.
 */
import { typography } from "@mobile/ui/typography";
import { memo, useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { FlatList, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useColorScheme } from "react-native";
import { AlertTriangle, Check, RefreshCw } from "lucide-react-native";
import { useTheme } from "../ui/theme";

export type CodeLineTone = {
  row: string;
  gutter: string;
  fg: string;
};

export type SyntaxTokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "type" | "operator";

export interface SyntaxToken {
  text: string;
  kind: SyntaxTokenKind;
}

/** One row of code: a file line, a diff line, a hunk header, or an expandable context gap. */
export interface CodeRow {
  id?: string;
  /** Primary line number in single-gutter views (file viewer). */
  number: number | null;
  /** Optional old/new line numbers for unified diff gutters. */
  oldNumber?: number | null;
  newNumber?: number | null;
  text: string;
  /** Optional pre-computed syntax runs as `[text, paletteIndex]`. */
  runs?: [string, number][];
  /** Optional semantic syntax tokens. */
  tokens?: SyntaxToken[];
  /** A diff sign (`+`, `−`, or ` `). */
  sign?: string;
  tone?: CodeLineTone | null;
  /** Unchanged context line, drawn softer than changed lines. */
  dim?: boolean;
  /** A diff hunk header spanning the row. */
  hunk?: boolean;
  /** Expandable gap between hunks. */
  expandable?: {
    gapId: string;
    hiddenCount: number;
    label?: string;
  };
}

export interface CodeViewProps {
  rows: CodeRow[];
  /** Optional palette indexed by `row.runs`. */
  palette?: string[];
  /** Optional language identifier for built-in syntax highlighting when `runs`/`tokens` are omitted. */
  language?: string | null;
  /** Wrap long lines instead of scrolling sideways. */
  wrap?: boolean;
  /** Show dual old/new line number columns (for unified diffs). */
  dualGutter?: boolean;
  /** Called when the user taps an expandable context gap row. */
  onExpandGap?: (gapId: string) => void;
  /** Called when the user taps a line's gutter (e.g. to open an inline diff comment composer). */
  onPressLine?: (row: CodeRow) => void;
  /** Optional inline content rendered directly below a code row (e.g. review comments / composer). */
  renderAfterRow?: (row: CodeRow) => ReactNode;
  /** Optional footer component. */
  footer?: ReactElement | null;
  /** Optional accessibility label. */
  accessibilityLabel?: string;
  /** PRO-635: Optional file path shown in Edit Mode save bar. */
  filePath?: string;
  /** PRO-635: Enables `Read | Edit` segmented toggle (Driver + `hasFsWrite`). */
  canEdit?: boolean;
  /** PRO-635: Raw UTF-8 text of the file for editing. */
  initialText?: string;
  /** PRO-635: Save-in-progress indicator. */
  saving?: boolean;
  /** PRO-635: Inline error message from `fs.write`. */
  saveError?: string | null;
  /** PRO-635: External-edit optimistic-concurrency conflict (`mtime`/`etag`). */
  conflict?: { path: string; message: string } | null;
  /** PRO-635: Called when the user taps Save in Edit Mode. Return `false` to keep editor open. */
  onSave?: (text: string) => Promise<boolean | void> | boolean | void;
  /** PRO-635: Called when the user chooses Reload on an external-edit conflict. */
  onReloadConflict?: () => Promise<void> | void;
  /** PRO-635: Called when the user chooses Overwrite on an external-edit conflict. */
  onOverwriteConflict?: (text: string) => Promise<boolean | void> | boolean | void;
  /** PRO-635: Dismisses conflict state if needed. */
  onDismissConflict?: () => void;
  /** PRO-635: Notifies parent whenever unsaved dirty state changes. */
  onDirtyChange?: (dirty: boolean) => void;
}

export const MONO_FONT = Platform?.select?.({ ios: "Menlo", android: "monospace", default: "monospace" }) ?? "monospace";

const ROW_HEIGHT = 21;
const HUNK_HEIGHT = 30;
const NUMBER_WIDTH = 38;
const SIGN_WIDTH = 18;

const GITHUB_LIGHT_SWAP: Record<string, string> = {
  "#e1e4e8": "#24292e",
  "#6a737d": "#6a737d",
  "#79b8ff": "#005cc5",
  "#b392f0": "#6f42c1",
  "#85e89d": "#22863a",
  "#f97583": "#d73a49",
  "#9ecbff": "#032f62",
  "#ffab70": "#e36209",
  "#fdaeb7": "#b31d28",
  "#dbedff": "#032f62",
  "#d1d5da": "#586069",
};

export const DARK_SYNTAX: Record<SyntaxTokenKind, string> = {
  plain: "#e6edf3",
  keyword: "#ff7b72",
  string: "#a5d6ff",
  comment: "#8b949e",
  number: "#79c0ff",
  type: "#d2a8ff",
  operator: "#ffa657",
};

export const LIGHT_SYNTAX: Record<SyntaxTokenKind, string> = {
  plain: "#24292f",
  keyword: "#cf222e",
  string: "#0a3069",
  comment: "#6e7781",
  number: "#0550ae",
  type: "#8250df",
  operator: "#953800",
};

const KEYWORDS_BY_FAMILY: Record<string, Set<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
    "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from",
    "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new",
    "null", "of", "private", "protected", "public", "readonly", "return", "static", "super",
    "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void",
    "while", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
    "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true",
    "type", "unsafe", "use", "where", "while",
  ]),
  swift: new Set([
    "actor", "as", "async", "await", "break", "case", "catch", "class", "continue", "default",
    "defer", "do", "else", "enum", "extension", "false", "fileprivate", "for", "func", "guard",
    "if", "import", "in", "init", "internal", "is", "let", "nil", "open", "override", "private",
    "protocol", "public", "repeat", "return", "self", "Self", "static", "struct", "switch",
    "throw", "throws", "true", "try", "typealias", "var", "weak", "where", "while",
  ]),
  kotlin: new Set([
    "abstract", "as", "break", "by", "catch", "class", "companion", "const", "continue", "data",
    "do", "else", "enum", "false", "final", "finally", "for", "fun", "if", "import", "in",
    "init", "interface", "internal", "is", "lateinit", "null", "object", "open", "override",
    "package", "private", "protected", "public", "return", "sealed", "super", "suspend", "this",
    "throw", "true", "try", "val", "var", "when", "while",
  ]),
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
    "else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is",
    "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True", "try", "while",
    "with", "yield",
  ]),
  shell: new Set([
    "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in",
    "local", "return", "set", "then", "until", "while",
  ]),
};

/** Maps a file path or extension to a normalized language name. */
export function detectLanguageFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile") return "shell";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = base.slice(dot + 1);
  switch (ext) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "rs":
      return "rust";
    case "swift":
      return "swift";
    case "kt":
    case "kts":
      return "kotlin";
    case "py":
      return "python";
    case "sh":
    case "bash":
    case "zsh":
      return "shell";
    case "json":
    case "jsonc":
      return "json";
    case "md":
    case "mdx":
      return "markdown";
    case "css":
    case "scss":
      return "css";
    case "html":
    case "xml":
    case "svg":
      return "xml";
    case "yml":
    case "yaml":
      return "yaml";
    default:
      return ext;
  }
}

function languageFamily(language: string | null | undefined): string {
  const lang = (language ?? "").toLowerCase();
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "json", "jsonc"].includes(lang)) return "js";
  if (lang === "rs" || lang === "rust") return "rust";
  if (lang === "swift") return "swift";
  if (lang === "kt" || lang === "kotlin") return "kotlin";
  if (lang === "py" || lang === "python") return "python";
  if (lang === "sh" || lang === "bash" || lang === "zsh" || lang === "shell") return "shell";
  return "js";
}

/**
 * Lightweight single-line syntax tokenizer for mobile code & diff rendering.
 * Runs synchronously without native WASM/C++ binaries and preserves exact text.
 */
export function tokenizeCodeLine(line: string, language?: string | null): SyntaxToken[] {
  if (!line) return [{ text: " ", kind: "plain" }];
  const family = languageFamily(language);
  const keywords = KEYWORDS_BY_FAMILY[family] ?? KEYWORDS_BY_FAMILY.js;
  const hashComment = family === "python" || family === "shell" || language === "yaml";

  const tokens: SyntaxToken[] = [];
  const push = (text: string, kind: SyntaxTokenKind) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else tokens.push({ text, kind });
  };

  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    // Line comments
    if ((ch === "/" && next === "/") || (hashComment && ch === "#")) {
      push(line.slice(i), "comment");
      break;
    }

    // Inline block comment on same line
    if (ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      const stop = end < 0 ? line.length : end + 2;
      push(line.slice(i, stop), "comment");
      i = stop;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      push(line.slice(i, j), "string");
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxXoObB._]/.test(line[j])) j += 1;
      push(line.slice(i, j), "number");
      i = j;
      continue;
    }

    // Identifiers, keywords, PascalCase types
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      if (keywords.has(word)) {
        push(word, "keyword");
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        push(word, "type");
      } else {
        push(word, "plain");
      }
      i = j;
      continue;
    }

    // Operators
    if (/[=<>!+\-*/%&|^~?:]/.test(ch)) {
      push(ch, "operator");
      i += 1;
      continue;
    }

    push(ch, "plain");
    i += 1;
  }

  return tokens;
}

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

const codeRowKeyExtractor = (item: CodeRow, index: number) => item.id ?? String(index);

/**
 * Renders file or diff rows with fixed-height virtualization, line numbers,
 * diff signs, syntax-highlighted tokens, expandable context rows, optional
 * inline diff review hooks, and optional PRO-635 Read/Edit mode with
 * unsaved-changes guard and external-edit conflict resolution.
 */
export const CodeView = memo(function CodeView({
  rows,
  palette,
  language,
  wrap = false,
  dualGutter = false,
  onExpandGap,
  onPressLine,
  renderAfterRow,
  footer,
  accessibilityLabel = "Code viewer",
  filePath,
  canEdit = false,
  initialText,
  saving = false,
  saveError = null,
  conflict = null,
  onSave,
  onReloadConflict,
  onOverwriteConflict,
  onDismissConflict,
  onDirtyChange,
}: CodeViewProps) {
  const { palette: themePalette, name: themeName } = useTheme();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const hasSigns = useMemo(() => rows.some((row) => row.sign !== undefined), [rows]);

  const resolvedInitialText = useMemo(
    () => (canEdit ? (initialText !== undefined ? initialText : rows.map((r) => r.text).join("\n")) : ""),
    [canEdit, initialText, rows],
  );
  const [viewMode, setViewMode] = useState<"read" | "edit">("read");
  const [draftText, setDraftText] = useState<string>(resolvedInitialText);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<"read" | "cancel" | null>(null);

  useEffect(() => {
    setDraftText(resolvedInitialText);
    setPendingDiscardAction(null);
  }, [resolvedInitialText, filePath]);

  const isDirty = viewMode === "edit" && draftText !== resolvedInitialText;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const mappedPalette = useMemo(
    () =>
      isLight
        ? palette?.map((color) => GITHUB_LIGHT_SWAP[color.toLowerCase()] ?? color)
        : palette,
    [palette, isLight],
  );

  const syntaxColors = isLight ? LIGHT_SYNTAX : DARK_SYNTAX;

  const offsets = useMemo(() => {
    const out = new Int32Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      out[i + 1] = out[i] + (row.hunk || row.expandable ? HUNK_HEIGHT : ROW_HEIGHT);
    }
    return out;
  }, [rows]);

  const getItemLayout = useCallback(
    (_data: ArrayLike<CodeRow> | null | undefined, index: number) => ({
      length: (offsets[index + 1] ?? offsets[offsets.length - 1]) - (offsets[index] ?? 0),
      offset: offsets[index] ?? 0,
      index,
    }),
    [offsets],
  );

  const handleRequestReadMode = () => {
    if (viewMode === "read") return;
    if (isDirty) {
      setPendingDiscardAction("read");
      return;
    }
    onDismissConflict?.();
    setViewMode("read");
  };

  const handleRequestCancel = () => {
    if (isDirty) {
      setPendingDiscardAction("cancel");
      return;
    }
    onDismissConflict?.();
    setViewMode("read");
  };

  const handleConfirmDiscard = () => {
    setDraftText(resolvedInitialText);
    setPendingDiscardAction(null);
    onDismissConflict?.();
    setViewMode("read");
  };

  const handleSavePress = async () => {
    if (!onSave || saving) return;
    const res = await onSave(draftText);
    if (res !== false) {
      setPendingDiscardAction(null);
      setViewMode("read");
    }
  };

  const handleOverwritePress = async () => {
    if (!onOverwriteConflict || saving) return;
    const res = await onOverwriteConflict(draftText);
    if (res !== false) {
      setPendingDiscardAction(null);
      setViewMode("read");
    }
  };

  const handleReloadPress = async () => {
    if (!onReloadConflict || saving) return;
    await onReloadConflict();
    setPendingDiscardAction(null);
  };

  const renderRow = useCallback(
    ({ item }: { item: CodeRow }) => {
      const after = renderAfterRow ? renderAfterRow(item) : null;
      const lineNode = (
        <CodeLineRow
          row={item}
          palette={mappedPalette}
          syntaxColors={syntaxColors}
          language={language}
          hasSigns={hasSigns}
          dualGutter={dualGutter}
          wrap={wrap}
          mutedColor={themePalette.muted}
          borderColor={themePalette.border}
          raisedColor={themePalette.raised}
          accentColor={themePalette.accent}
          onExpandGap={onExpandGap}
          onPressLine={onPressLine}
        />
      );
      if (!after) return lineNode;
      return (
        <View>
          {lineNode}
          {after}
        </View>
      );
    },
    [
      renderAfterRow,
      mappedPalette,
      syntaxColors,
      language,
      hasSigns,
      dualGutter,
      wrap,
      themePalette.muted,
      themePalette.border,
      themePalette.raised,
      themePalette.accent,
      onExpandGap,
      onPressLine,
    ],
  );

  const readSurface = wrap ? (
    <FlatList
      accessibilityLabel={accessibilityLabel}
      style={styles.list}
      data={rows}
      keyExtractor={codeRowKeyExtractor}
      renderItem={renderRow}
      initialNumToRender={50}
      maxToRenderPerBatch={50}
      windowSize={11}
      ListFooterComponent={footer ?? undefined}
    />
  ) : renderAfterRow ? (
    <FlatList
      accessibilityLabel={accessibilityLabel}
      style={styles.list}
      data={rows}
      keyExtractor={codeRowKeyExtractor}
      renderItem={renderRow}
      initialNumToRender={50}
      maxToRenderPerBatch={50}
      windowSize={11}
      ListFooterComponent={footer ?? undefined}
    />
  ) : (
    <ScrollView horizontal accessibilityLabel={accessibilityLabel} style={styles.list}>
      <FlatList
        data={rows}
        keyExtractor={codeRowKeyExtractor}
        renderItem={renderRow}
        getItemLayout={getItemLayout}
        initialNumToRender={50}
        maxToRenderPerBatch={50}
        windowSize={11}
        ListFooterComponent={footer ?? undefined}
      />
    </ScrollView>
  );

  if (!canEdit) {
    return readSurface;
  }

  const lineCount = draftText.split("\n").length;

  return (
    <View style={styles.editorContainer}>
      <View style={[styles.editToolbar, { backgroundColor: themePalette.card, borderBottomColor: themePalette.border }]}>
        <View style={styles.editToolbarMeta}>
          {isDirty ? (
            <View style={[styles.unsavedPill]}>
              <Text style={[styles.unsavedPillText, { color: themePalette.warning }]}>Unsaved</Text>
            </View>
          ) : (
            <Text style={[styles.lineCountText, { color: themePalette.muted }]}>
              {rows.length} {rows.length === 1 ? "line" : "lines"}
            </Text>
          )}
        </View>
        <View
          accessibilityRole="tablist"
          style={[styles.modeToggle, { backgroundColor: themePalette.raised, borderColor: themePalette.border }]}
        >
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="Read mode"
            accessibilityState={{ selected: viewMode === "read" }}
            onPress={handleRequestReadMode}
            style={[
              styles.modePill,
              viewMode === "read" ? { backgroundColor: themePalette.selected } : undefined,
            ]}
          >
            <Text style={[styles.modePillText, { color: viewMode === "read" ? themePalette.ink : themePalette.muted }]}>
              Read
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="Edit mode"
            accessibilityState={{ selected: viewMode === "edit" }}
            onPress={() => setViewMode("edit")}
            style={[
              styles.modePill,
              viewMode === "edit" ? { backgroundColor: themePalette.selected } : undefined,
            ]}
          >
            <Text style={[styles.modePillText, { color: viewMode === "edit" ? themePalette.ink : themePalette.muted }]}>
              Edit
            </Text>
          </Pressable>
        </View>
      </View>

      {viewMode === "read" ? (
        readSurface
      ) : (
        <View style={styles.editorBody}>
          {conflict ? (
            <View
              accessibilityRole="alert"
              accessibilityLabel="External edit conflict alert"
              style={[
                styles.conflictCard,
                {
                  backgroundColor: tint(themePalette.danger, "20"),
                  borderColor: tint(themePalette.danger, "5c"),
                },
              ]}
            >
              <View style={styles.conflictTop}>
                <AlertTriangle size={16} color={themePalette.danger} />
                <View style={styles.conflictCopy}>
                  <Text style={[styles.conflictTitle, { color: themePalette.danger }]}>
                    External edit conflict
                  </Text>
                  <Text style={[styles.conflictMessage, { color: themePalette.ink }]}>
                    {conflict.message || `${conflict.path} changed on disk since you opened it.`}
                  </Text>
                </View>
              </View>
              <View style={styles.conflictActions}>
                <Pressable hitSlop={3}
                  accessibilityRole="button"
                  accessibilityLabel="Reload file from disk"
                  disabled={saving}
                  onPress={() => void handleReloadPress()}
                  style={[
                    styles.conflictReloadBtn,
                    { backgroundColor: themePalette.card, borderColor: themePalette.border },
                  ]}
                >
                  <RefreshCw size={13} color={themePalette.ink} />
                  <Text style={[styles.conflictBtnText, { color: themePalette.ink }]}>Reload</Text>
                </Pressable>
                <Pressable hitSlop={3}
                  accessibilityRole="button"
                  accessibilityLabel="Overwrite file on disk"
                  disabled={saving}
                  onPress={() => void handleOverwritePress()}
                  style={[styles.conflictOverwriteBtn, { backgroundColor: themePalette.danger, opacity: saving ? 0.6 : 1 }]}
                >
                  <Text style={styles.conflictOverwriteText}>Overwrite</Text>
                </Pressable>
              </View>
            </View>
          ) : saveError ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.conflictCard,
                {
                  backgroundColor: tint(themePalette.danger, "20"),
                  borderColor: tint(themePalette.danger, "5c"),
                },
              ]}
            >
              <Text style={[styles.conflictTitle, { color: themePalette.danger }]}>{saveError}</Text>
            </View>
          ) : null}

          {pendingDiscardAction ? (
            <View
              accessibilityRole="alert"
              accessibilityLabel="Unsaved changes guard"
              style={[
                styles.conflictCard,
                {
                  backgroundColor: tint(themePalette.warning, "20"),
                  borderColor: tint(themePalette.warning, "5c"),
                },
              ]}
            >
              <Text style={[styles.conflictTitle, { color: themePalette.warning }]}>
                Discard unsaved changes?
              </Text>
              <Text style={[styles.conflictMessage, { color: themePalette.ink }]}>
                Your edits to {filePath ?? "this file"} have not been saved yet.
              </Text>
              <View style={styles.conflictActions}>
                <Pressable hitSlop={3}
                  accessibilityRole="button"
                  accessibilityLabel="Keep editing"
                  onPress={() => setPendingDiscardAction(null)}
                  style={[
                    styles.conflictReloadBtn,
                    { backgroundColor: themePalette.card, borderColor: themePalette.border },
                  ]}
                >
                  <Text style={[styles.conflictBtnText, { color: themePalette.ink }]}>Keep editing</Text>
                </Pressable>
                <Pressable hitSlop={3}
                  accessibilityRole="button"
                  accessibilityLabel="Discard unsaved edits"
                  onPress={handleConfirmDiscard}
                  style={[styles.conflictOverwriteBtn, { backgroundColor: themePalette.danger }]}
                >
                  <Text style={styles.conflictOverwriteText}>Discard</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          <TextInput
            accessibilityLabel={`Edit ${filePath ?? "file"}`}
            value={draftText}
            onChangeText={setDraftText}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            style={[
              styles.editorInput,
              {
                backgroundColor: themePalette.page,
                color: themePalette.ink,
              },
            ]}
          />

          <View style={[styles.saveBar, { backgroundColor: themePalette.card, borderTopColor: themePalette.border }]}>
            <Pressable hitSlop={2}
              accessibilityRole="button"
              accessibilityLabel="Cancel editing file"
              disabled={saving}
              onPress={handleRequestCancel}
              style={[
                styles.cancelEditBtn,
                { backgroundColor: themePalette.raised, borderColor: themePalette.border },
              ]}
            >
              <Text style={[styles.cancelEditText, { color: themePalette.ink }]}>Cancel</Text>
            </Pressable>
            <View style={styles.saveBarMeta}>
              <Text numberOfLines={1} style={[styles.saveBarFile, { color: themePalette.ink }]}>
                {filePath?.split("/").pop() ?? "Editor"}
              </Text>
              <Text style={[styles.saveBarSub, { color: isDirty ? themePalette.warning : themePalette.muted }]}>
                {isDirty ? `Unsaved · ${lineCount} lines` : `${lineCount} lines`}
              </Text>
            </View>
            <Pressable hitSlop={2}
              accessibilityRole="button"
              accessibilityLabel="Save file"
              disabled={saving || !isDirty}
              onPress={() => void handleSavePress()}
              style={[
                styles.saveEditBtn,
                { backgroundColor: themePalette.accent, opacity: saving || !isDirty ? 0.5 : 1 },
              ]}
            >
              <Check size={15} color={themePalette.accentInk} />
              <Text style={[styles.saveEditText, { color: themePalette.accentInk }]}>
                {saving ? "Saving…" : "Save"}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
});

const CodeLineRow = memo(function CodeLineRow({
  row,
  palette,
  syntaxColors,
  language,
  hasSigns,
  dualGutter,
  wrap,
  mutedColor,
  borderColor,
  raisedColor,
  accentColor,
  onExpandGap,
  onPressLine,
}: {
  row: CodeRow;
  palette?: string[];
  syntaxColors: Record<SyntaxTokenKind, string>;
  language?: string | null;
  hasSigns: boolean;
  dualGutter: boolean;
  wrap: boolean;
  mutedColor: string;
  borderColor: string;
  raisedColor: string;
  accentColor: string;
  onExpandGap?: (gapId: string) => void;
  onPressLine?: (row: CodeRow) => void;
}) {
  if (row.expandable) {
    const label = row.expandable.label ?? `Expand ${row.expandable.hiddenCount} hidden line${row.expandable.hiddenCount === 1 ? "" : "s"}`;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        testID={`expand-gap-${row.expandable.gapId}`}
        onPress={() => onExpandGap?.(row.expandable!.gapId)}
        style={[styles.hunkRow, { backgroundColor: raisedColor, borderColor }]}
      >
        <Text style={[styles.expandText, { color: accentColor }]} numberOfLines={1}>
          ⋯ {label}
        </Text>
      </Pressable>
    );
  }

  if (row.hunk) {
    return (
      <View style={[styles.hunkRow, { backgroundColor: raisedColor, borderColor }]}>
        <Text style={[styles.hunkText, { color: mutedColor }]} numberOfLines={1}>
          {row.text}
        </Text>
      </View>
    );
  }

  const tone = row.tone;
  const lineNumberForA11y = row.newNumber ?? row.oldNumber ?? row.number;
  const gutterContent = (
    <>
      {onPressLine ? (
        <Text style={[styles.commentHint, { color: accentColor }]}>+</Text>
      ) : null}
      {dualGutter ? (
        <>
          <Text style={[styles.lineNumber, { color: tone ? tone.fg : mutedColor }]}>
            {row.oldNumber ?? ""}
          </Text>
          <Text style={[styles.lineNumber, styles.dualSecondNumber, { color: tone ? tone.fg : mutedColor }]}>
            {row.newNumber ?? ""}
          </Text>
        </>
      ) : (
        <Text style={[styles.lineNumber, { color: tone ? tone.fg : mutedColor }]}>
          {row.number ?? ""}
        </Text>
      )}
      {hasSigns ? (
        <Text style={[styles.sign, { color: tone ? tone.fg : mutedColor }]}>
          {row.sign ?? " "}
        </Text>
      ) : null}
    </>
  );

  return (
    <View style={[wrap ? styles.wrappedRow : styles.row, tone ? { backgroundColor: tone.row } : undefined]}>
      {onPressLine && lineNumberForA11y !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Comment on line ${lineNumberForA11y}`}
          onPress={() => onPressLine(row)}
          style={[
            styles.gutter,
            wrap ? styles.wrappedGutter : undefined,
            { borderRightColor: borderColor },
            tone ? { backgroundColor: tone.gutter } : undefined,
          ]}
        >
          {gutterContent}
        </Pressable>
      ) : (
        <View
          style={[
            styles.gutter,
            wrap ? styles.wrappedGutter : undefined,
            { borderRightColor: borderColor },
            tone ? { backgroundColor: tone.gutter } : undefined,
          ]}
        >
          {gutterContent}
        </View>
      )}
      <Text
        selectable
        numberOfLines={wrap ? undefined : 1}
        style={[styles.codeText, wrap ? styles.wrappedCode : undefined, row.dim ? styles.dim : undefined]}
      >
        <HighlightedLine row={row} palette={palette} syntaxColors={syntaxColors} language={language} />
      </Text>
    </View>
  );
});

function HighlightedLine({
  row,
  palette,
  syntaxColors,
  language,
}: {
  row: CodeRow;
  palette?: string[];
  syntaxColors: Record<SyntaxTokenKind, string>;
  language?: string | null;
}) {
  const hasRuns = Boolean(row.runs && palette && row.runs.length > 0);
  const tokens = useMemo(
    () => (hasRuns ? null : (row.tokens ?? tokenizeCodeLine(row.text, language))),
    [hasRuns, row.tokens, row.text, language],
  );

  if (hasRuns && row.runs && palette) {
    return (
      <>
        {row.runs.map(([text, colorIndex], index) => (
          <Text key={index} style={palette[colorIndex] ? { color: palette[colorIndex] } : undefined}>
            {text}
          </Text>
        ))}
      </>
    );
  }

  return (
    <>
      {(tokens ?? []).map((token, index) => (
        <Text key={index} style={{ color: syntaxColors[token.kind] }}>
          {token.text}
        </Text>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
  row: { flexDirection: "row", height: ROW_HEIGHT, alignItems: "center" },
  wrappedRow: { flexDirection: "row", minHeight: ROW_HEIGHT, alignItems: "flex-start" },
  gutter: {
    flexDirection: "row",
    alignSelf: "stretch",
    alignItems: "center",
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  wrappedGutter: {
    alignItems: "flex-start",
  },
  lineNumber: {
    width: NUMBER_WIDTH,
    paddingRight: 6,
    textAlign: "right",
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: ROW_HEIGHT,
    fontVariant: ["tabular-nums"],
    opacity: 0.85,
  },
  dualSecondNumber: {
    paddingRight: 4,
  },
  sign: {
    width: SIGN_WIDTH,
    textAlign: "center",
    fontFamily: MONO_FONT,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: ROW_HEIGHT,
  },
  codeText: {
    paddingLeft: 10,
    paddingRight: 16,
    fontFamily: MONO_FONT,
    fontSize: 12,
    lineHeight: ROW_HEIGHT,
  },
  wrappedCode: { flex: 1 },
  dim: { opacity: 0.72 },
  hunkRow: {
    height: HUNK_HEIGHT,
    justifyContent: "center",
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  hunkText: {
    fontFamily: MONO_FONT,
    fontSize: 12,
    letterSpacing: 0.15,
  },
  expandText: {
    fontFamily: MONO_FONT,
    fontSize: 12,
    fontWeight: "600",
  },
  commentHint: {
    width: 14,
    textAlign: "center",
    fontFamily: MONO_FONT,
    fontSize: 12,
    fontWeight: "600",
    opacity: 0.65,
  },
  editorContainer: { flex: 1 },
  editToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  editToolbarMeta: { flexDirection: "row", alignItems: "center", gap: 6 },
  unsavedPill: {  },
  unsavedPillText: { ...typography.support, fontWeight: "600" },
  lineCountText: { ...typography.code, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  modeToggle: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 3,
  },
  modePill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 8,
  },
  modePillText: { ...typography.support, fontWeight: "600" },
  editorBody: { flex: 1 },
  editorInput: {
    flex: 1,
    padding: 14,
    fontFamily: MONO_FONT,
    fontSize: 13,
    lineHeight: 20,
    textAlignVertical: "top",
  },
  conflictCard: {
    marginHorizontal: 12,
    marginTop: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    gap: 9,
  },
  conflictTop: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  conflictCopy: { flex: 1, minWidth: 0, gap: 2 },
  conflictTitle: { ...typography.dense, fontWeight: "600" },
  conflictMessage: { ...typography.support },
  conflictActions: { flexDirection: "row", gap: 8 },
  conflictReloadBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  conflictBtnText: { ...typography.dense, fontWeight: "600" },
  conflictOverwriteBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  conflictOverwriteText: { color: "#ffffff", ...typography.dense, fontWeight: "600" },
  saveBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  cancelEditBtn: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelEditText: { ...typography.dense, fontWeight: "600" },
  saveBarMeta: { flex: 1, minWidth: 0, alignItems: "center" },
  saveBarFile: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  saveBarSub: { ...typography.code, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  saveEditBtn: {
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  saveEditText: { ...typography.dense, fontWeight: "600" },
});
