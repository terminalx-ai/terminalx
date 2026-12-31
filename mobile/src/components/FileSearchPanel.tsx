/**
 * Files tab `fs.search` search bar, grouped match results (with automatic
 * `fs.cancel`), and `fs.stat` >512 KB Large-File Warning card
 * (PRO-627 / Superdesign 27.05).
 */
import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { AlertTriangle, FileCode2, Search, X } from "lucide-react-native";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { RemoteTextHit } from "@terminalx/portable/workspaceFiles";
import { useFileSearch, type FileSizeAssessment } from "../data/fs-search";
import { useTheme } from "../ui/theme";
import { MONO_FONT } from "./CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface LargeFileWarningCardProps {
  path: string;
  assessment: FileSizeAssessment;
  loading?: boolean;
  onCancel(): void;
  onLoadAnyway(): void;
}

/**
 * Warning card shown when `fs.stat` reports a file larger than 512 KB
 * (`LARGE_FILE_WARNING_BYTES`) before calling `fs.read`.
 */
export function LargeFileWarningCard({
  path,
  assessment,
  loading = false,
  onCancel,
  onLoadAnyway,
}: LargeFileWarningCardProps) {
  const { palette } = useTheme();
  const blocked = assessment.exceedsLimit;
  const toneColor = blocked ? palette.danger : palette.warning;

  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.warningCard,
        {
          backgroundColor: tint(toneColor, "22"),
          borderColor: tint(toneColor, "58"),
        },
      ]}
    >
      <View style={styles.warningTop}>
        <AlertTriangle size={18} color={toneColor} />
        <View style={styles.warningCopy}>
          <Text style={[styles.warningTitle, { color: toneColor }]}>
            {blocked ? "File exceeds read limit" : "Large file warning"}
          </Text>
          <Text style={[styles.warningBody, { color: palette.ink }]}>
            {blocked
              ? assessment.warningMessage ?? `${path} (${assessment.humanSize}) is too large to open on mobile.`
              : `${path} is ${assessment.humanSize}. Opening large files on mobile may take a moment over relay.`}
          </Text>
        </View>
      </View>
      <View style={styles.warningActions}>
        <Pressable hitSlop={3}
          accessibilityRole="button"
          accessibilityLabel="Cancel opening large file"
          disabled={loading}
          onPress={onCancel}
          style={[
            styles.warningCancelBtn,
            { backgroundColor: palette.card, borderColor: palette.border, opacity: loading ? 0.5 : 1 },
          ]}
        >
          <Text style={[styles.warningCancelText, { color: palette.ink }]}>Cancel</Text>
        </Pressable>
        {!blocked ? (
          <Pressable hitSlop={3}
            accessibilityRole="button"
            accessibilityLabel={`Load anyway (${assessment.humanSize})`}
            disabled={loading}
            onPress={onLoadAnyway}
            style={[
              styles.warningConfirmBtn,
              { backgroundColor: palette.accent, opacity: loading ? 0.6 : 1 },
            ]}
          >
            <Text style={[styles.warningConfirmText, { color: palette.accentInk }]}>
              {loading ? "Loading…" : `Load anyway (${assessment.humanSize})`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export interface FileSearchPanelProps {
  client: WorkspaceRpcClient | null;
  /** Optional subfolder scope currently browsed (displayed as hint; searches whole workspace by default). */
  scopePath?: string;
  debounceMs?: number;
  transport?: () => "direct" | "relay" | null;
  /** Pending large-file warning card to render above search results or directory listing. */
  largeFileWarning?: {
    path: string;
    assessment: FileSizeAssessment;
    loading: boolean;
    onCancel(): void;
    onLoadAnyway(): void;
  } | null;
  onSelectFile(path: string, line?: number): void;
  /** Rendered below the search bar when no search query is active. */
  children?: ReactNode;
}

interface GroupedSearchFile {
  path: string;
  hits: RemoteTextHit[];
}

function groupHitsByFile(hits: readonly RemoteTextHit[]): GroupedSearchFile[] {
  const map = new Map<string, RemoteTextHit[]>();
  for (const hit of hits) {
    const existing = map.get(hit.path);
    if (existing) existing.push(hit);
    else map.set(hit.path, [hit]);
  }
  return [...map.entries()].map(([path, fileHits]) => ({ path, hits: fileHits }));
}

function renderHighlightedSnippet(
  text: string,
  matches: readonly [number, number][] | undefined,
  inkColor: string,
  accentColor: string,
  highlightBg: string | undefined,
) {
  if (!matches || matches.length === 0) {
    return <Text style={{ color: inkColor }}>{text}</Text>;
  }
  const sorted = [...matches]
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start && start >= 0)
    .sort((a, b) => a[0] - b[0]);

  if (sorted.length === 0) {
    return <Text style={{ color: inkColor }}>{text}</Text>;
  }

  const parts: ReactNode[] = [];
  let cursor = 0;
  sorted.forEach(([rawStart, rawEnd], index) => {
    const start = Math.max(cursor, Math.min(text.length, rawStart));
    const end = Math.max(start, Math.min(text.length, rawEnd));
    if (start > cursor) {
      parts.push(
        <Text key={`plain-${index}`} style={{ color: inkColor }}>
          {text.slice(cursor, start)}
        </Text>,
      );
    }
    if (end > start) {
      parts.push(
        <Text
          key={`match-${index}`}
          style={{ color: accentColor, backgroundColor: highlightBg, fontWeight: "600" }}
        >
          {text.slice(start, end)}
        </Text>,
      );
    }
    cursor = end;
  });
  if (cursor < text.length) {
    parts.push(
      <Text key="tail" style={{ color: inkColor }}>
        {text.slice(cursor)}
      </Text>,
    );
  }
  return parts;
}

export function FileSearchPanel({
  client,
  scopePath,
  debounceMs,
  transport,
  largeFileWarning,
  onSelectFile,
  children,
}: FileSearchPanelProps) {
  const { palette } = useTheme();
  const [queryText, setQueryText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);

  const searchState = useFileSearch(client, { debounceMs, transport });
  const { search, cancel, clear } = searchState;

  const triggerSearch = useCallback(
    (nextQuery: string, opts: { caseSensitive: boolean; wholeWord: boolean; regex: boolean }) => {
      if (!nextQuery.trim()) {
        clear();
        return;
      }
      search({
        query: nextQuery,
        caseSensitive: opts.caseSensitive,
        wholeWord: opts.wholeWord,
        regex: opts.regex,
      });
    },
    [search, clear],
  );

  // Re-run search when toggles change while a query is entered.
  useEffect(() => {
    if (!queryText.trim()) return;
    triggerSearch(queryText, { caseSensitive, wholeWord, regex });
  }, [caseSensitive, wholeWord, regex, queryText, triggerSearch]);

  const handleQueryChange = useCallback(
    (next: string) => {
      setQueryText(next);
      if (!next.trim()) {
        clear();
      }
    },
    [clear],
  );

  const handleClear = useCallback(() => {
    setQueryText("");
    clear();
  }, [clear]);

  const isSearchingMode = queryText.trim().length > 0;
  const grouped = useMemo(() => groupHitsByFile(searchState.hits), [searchState.hits]);
  const highlightBg = tint(palette.accent, "24");

  return (
    <View style={styles.container}>
      <View style={[styles.searchHeader, { backgroundColor: palette.page, borderBottomColor: palette.border }]}>
        <View
          style={[
            styles.inputShell,
            {
              backgroundColor: palette.card,
              borderColor: isSearchingMode ? palette.accent : palette.border,
            },
          ]}
        >
          <Search size={15} color={isSearchingMode ? palette.accent : palette.muted} />
          <TextInput
            accessibilityLabel="Search workspace files"
            value={queryText}
            onChangeText={handleQueryChange}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="Search files in workspace…"
            placeholderTextColor={palette.faint}
            returnKeyType="search"
            onSubmitEditing={() => {
              if (queryText.trim()) {
                void searchState.searchImmediate({
                  query: queryText,
                  caseSensitive,
                  wholeWord,
                  regex,
                });
              }
            }}
            style={[styles.input, { color: palette.ink }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Case sensitive"
            accessibilityState={{ selected: caseSensitive }}
            onPress={() => setCaseSensitive((v) => !v)}
            style={[
              styles.toggleChip,
              {
                backgroundColor: caseSensitive ? palette.selected : palette.raised,
                borderColor: caseSensitive ? palette.accent : "transparent",
              },
            ]}
          >
            <Text style={[styles.toggleText, { color: caseSensitive ? palette.ink : palette.muted }]}>
              Aa
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Whole word"
            accessibilityState={{ selected: wholeWord }}
            onPress={() => setWholeWord((v) => !v)}
            style={[
              styles.toggleChip,
              {
                backgroundColor: wholeWord ? palette.selected : palette.raised,
                borderColor: wholeWord ? palette.accent : "transparent",
              },
            ]}
          >
            <Text style={[styles.toggleText, { color: wholeWord ? palette.ink : palette.muted }]}>
              W
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Regex"
            accessibilityState={{ selected: regex }}
            onPress={() => setRegex((v) => !v)}
            style={[
              styles.toggleChip,
              {
                backgroundColor: regex ? palette.selected : palette.raised,
                borderColor: regex ? palette.accent : "transparent",
              },
            ]}
          >
            <Text style={[styles.toggleText, { color: regex ? palette.ink : palette.muted }]}>
              .*
            </Text>
          </Pressable>
          {queryText.length > 0 ? (
            <Pressable hitSlop={11}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              onPress={handleClear}
              style={[styles.clearButton, { backgroundColor: palette.raised }]}
            >
              <X size={12} color={palette.muted} />
            </Pressable>
          ) : null}
        </View>

        {isSearchingMode ? (
          <View style={styles.metaRow}>
            <Text style={[styles.metaSummary, { color: palette.muted }]}>
              {searchState.status === "searching" || searchState.status === "debouncing"
                ? "Searching…"
                : searchState.status === "done"
                  ? `${searchState.hits.length} match${searchState.hits.length === 1 ? "" : "es"} in ${searchState.files} file${searchState.files === 1 ? "" : "s"}${searchState.capped ? " (capped)" : ""}`
                  : searchState.cancelled
                    ? "Search cancelled"
                    : "Ready"}
            </Text>
            {searchState.status === "searching" || searchState.status === "debouncing" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel search"
                onPress={cancel}
              >
                <Text style={[styles.cancelLink, { color: palette.accent }]}>Cancel</Text>
              </Pressable>
            ) : scopePath ? (
              <Text numberOfLines={1} style={[styles.scopeLabel, { color: palette.faint }]}>
                {scopePath}/
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      {largeFileWarning ? (
        <View style={styles.warningWrapper}>
          <LargeFileWarningCard
            path={largeFileWarning.path}
            assessment={largeFileWarning.assessment}
            loading={largeFileWarning.loading}
            onCancel={largeFileWarning.onCancel}
            onLoadAnyway={largeFileWarning.onLoadAnyway}
          />
        </View>
      ) : null}

      {isSearchingMode ? (
        searchState.error ? (
          <View style={styles.stateBox}>
            <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
              {searchState.error}
            </Text>
          </View>
        ) : searchState.status === "done" && grouped.length === 0 ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.muted }]}>
              No matches found for “{queryText.trim()}”.
            </Text>
          </View>
        ) : (
          <ScrollView
            accessibilityLabel="Search results"
            contentContainerStyle={styles.resultsContent}
            style={styles.resultsScroll}
          >
            {grouped.map((group) => (
              <View
                key={group.path}
                style={[styles.groupCard, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open file ${group.path}`}
                  onPress={() => onSelectFile(group.path)}
                  style={[styles.groupHeader, { backgroundColor: palette.raised, borderBottomColor: palette.border }]}
                >
                  <View style={styles.groupTitleWrap}>
                    <FileCode2 size={14} color={palette.accent} />
                    <Text numberOfLines={1} style={[styles.groupPath, { color: palette.ink }]}>
                      {group.path}
                    </Text>
                  </View>
                  <View style={[styles.countPill]}>
                    <Text style={[styles.countPillText, { color: palette.muted }]}>
                      {group.hits.length}
                    </Text>
                  </View>
                </Pressable>
                {group.hits.map((hit, idx) => (
                  <Pressable
                    key={`${hit.path}:${hit.line}:${hit.col}:${idx}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Open ${hit.path} line ${hit.line}`}
                    onPress={() => onSelectFile(hit.path, hit.line)}
                    style={[
                      styles.hitRow,
                      idx < group.hits.length - 1
                        ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                        : undefined,
                    ]}
                  >
                    <Text style={[styles.hitLineNum, { color: palette.faint }]}>{hit.line}</Text>
                    <Text numberOfLines={1} style={styles.hitSnippet}>
                      {renderHighlightedSnippet(
                        hit.text,
                        hit.matches,
                        palette.ink,
                        palette.accent,
                        highlightBg,
                      )}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ))}
          </ScrollView>
        )
      ) : (
        <View style={styles.childrenWrap}>{children}</View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  searchHeader: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inputShell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 12,
    borderWidth: 1.5,
  },
  input: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    fontFamily: MONO_FONT,
    paddingVertical: 2,
  },
  toggleChip: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  toggleText: { ...typography.code, fontFamily: MONO_FONT, fontWeight: "600" },
  clearButton: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
    gap: 8,
  },
  metaSummary: { ...typography.support, fontVariant: ["tabular-nums"] },
  cancelLink: { ...typography.support, fontWeight: "600" },
  scopeLabel: { ...typography.code, fontFamily: MONO_FONT, flexShrink: 1 },
  warningWrapper: { paddingHorizontal: 14, paddingTop: 12 },
  warningCard: { padding: 14, borderRadius: 14, borderWidth: 1, gap: 10 },
  warningTop: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  warningCopy: { flex: 1, minWidth: 0, gap: 3 },
  warningTitle: { ...typography.body, fontWeight: "600" },
  warningBody: { ...typography.body },
  warningActions: { flexDirection: "row", gap: 8 },
  warningCancelBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  warningCancelText: { ...typography.body, fontWeight: "600" },
  warningConfirmBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  warningConfirmText: { ...typography.body, fontWeight: "600", fontVariant: ["tabular-nums"] },
  resultsScroll: { flex: 1 },
  resultsContent: { padding: 14, gap: 12, paddingBottom: 32 },
  groupCard: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  groupTitleWrap: { flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 },
  groupPath: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT, flexShrink: 1 },
  countPill: {  },
  countPillText: { ...typography.support, fontWeight: "600", fontVariant: ["tabular-nums"] },
  hitRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  hitLineNum: {
    width: 32,
    textAlign: "right",
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  hitSnippet: { flex: 1, ...typography.code, fontFamily: MONO_FONT },
  childrenWrap: { flex: 1 },
  stateBox: { padding: 24, alignItems: "center" },
  stateText: { ...typography.body, textAlign: "center" },
  errorText: { ...typography.body, textAlign: "center" },
});
