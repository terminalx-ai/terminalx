import { typography } from "@mobile/ui/typography";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { AlertTriangle, Code, History, List } from "lucide-react-native";
import type { BotRoleVersion } from "@mobile/data/phase3-types";
import { BOTS_CONFLICT_MESSAGE } from "@mobile/data/use-bots-manage";
import { Markdown } from "@mobile/ui/Markdown";
import { Button, Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { BotSegmentedControl, MONO_FONT } from "./BotToggleSwitch";

export interface BotMarkdownEditorProps {
  /** Section header label (e.g. "Standing instructions · ROLE.md"). */
  title: string;
  /** Optional filename badge (e.g. "ROLE.md"). */
  fileLabel?: string;
  /** Right-aligned metadata (e.g. "1.8 / 8.0 KB" or "14 / 80 lines read"). */
  metaText?: string;
  /** Current saved document text from the host. */
  value: string;
  /** Whether the user can edit & save (Driver + supported + editable). */
  editable: boolean;
  /** True while a write RPC is in flight. */
  saving: boolean;
  /** Optimistic concurrency conflict detected (`code === "conflict"`). */
  conflict: boolean;
  /** Optional custom conflict detail text. */
  conflictMessage?: string;
  /** Placeholder shown inside an empty editor. */
  placeholder?: string;
  /** Primary save button label. */
  saveLabel?: string;
  /** Prefix for deterministic testIDs. */
  testIDPrefix: string;
  /** Optional status line in footer (e.g. "Saved · 0 secrets flagged"). */
  footerNote?: string;
  /** Optional slot rendered at the top of the card (e.g. Memory switch or topic chips). */
  headerExtra?: ReactNode;
  /** Optional version history entries for ROLE.md. */
  versions?: BotRoleVersion[];
  /** Notice shown when read-only (e.g. Viewer device). */
  readOnlyNotice?: string;
  /** Save callback. Return `{ ok, message? }` or `void`. */
  onSave(
    text: string,
    options?: { force?: boolean },
  ): Promise<{ ok: boolean; message?: string } | void>;
  /** Reload latest document from host and clear conflict state. */
  onReload(): Promise<void> | void;
  /** Clear conflict banner when discarding edits. */
  onDismissConflict?: () => void;
}

/**
 * Editable monospace markdown editor with Edit/Preview toggle, formatting helpers,
 * Save/Cancel bar, and external-edit conflict alert (Reload / Overwrite) (38.02).
 */
export function BotMarkdownEditor({
  title,
  fileLabel,
  metaText,
  value,
  editable,
  saving,
  conflict,
  conflictMessage,
  placeholder = "Write markdown instructions…",
  saveLabel = "Save",
  testIDPrefix,
  footerNote,
  headerExtra,
  versions,
  readOnlyNotice,
  onSave,
  onReload,
  onDismissConflict,
}: BotMarkdownEditorProps) {
  const { palette } = useTheme();
  const [mode, setMode] = useState<"edit" | "preview">(editable ? "edit" : "preview");
  const [draft, setDraft] = useState(value);
  const [dirty, setDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // Sync incoming value when user is not holding unsaved local edits.
  useEffect(() => {
    if (!dirty) {
      setDraft(value);
    }
  }, [value, dirty]);

  // Drop back to preview if editing becomes unavailable (e.g. Viewer scope).
  useEffect(() => {
    if (!editable && mode === "edit") {
      setMode("preview");
    }
  }, [editable, mode]);

  const handleChange = (next: string) => {
    setDraft(next);
    setDirty(next !== value);
    setSaveError(null);
    setSavedNotice(false);
  };

  const appendSnippet = (snippet: string) => {
    if (!editable) return;
    const prefix = draft.length > 0 && !draft.endsWith("\n") ? "\n" : "";
    handleChange(`${draft}${prefix}${snippet}`);
  };

  const handleCancel = () => {
    setDraft(value);
    setDirty(false);
    setSaveError(null);
    setSavedNotice(false);
    onDismissConflict?.();
  };

  const handleSave = async (force = false) => {
    setSaveError(null);
    setSavedNotice(false);
    const res = await onSave(draft, force ? { force: true } : undefined);
    if (res && !res.ok) {
      setSaveError(res.message ?? "Could not save changes.");
      return;
    }
    setDirty(false);
    setSavedNotice(true);
  };

  const handleReload = async () => {
    setSaveError(null);
    setSavedNotice(false);
    setDirty(false);
    onDismissConflict?.();
    await onReload();
  };

  const hasUnsaved = dirty && draft !== value;

  return (
    <View testID={`${testIDPrefix}-editor`} style={styles.section}>
      <View style={styles.sectionHeader}>
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={[styles.sectionTitle, { color: palette.ink }]}
        >
          {title}
        </Text>
        {metaText ? (
          <Text numberOfLines={1} style={[styles.meta, { color: palette.muted }]}>
            {metaText}
          </Text>
        ) : null}
      </View>

      {conflict ? (
        <View
          testID={`${testIDPrefix}-conflict`}
          accessibilityRole="alert"
          style={[
            styles.conflictBox,
            {
              backgroundColor: `${palette.warning}22`,
              borderColor: `${palette.warning}66`,
            },
          ]}
        >
          <View style={styles.conflictRow}>
            <AlertTriangle size={18} color={palette.warning} strokeWidth={2} />
            <View style={styles.conflictCopy}>
              <Text style={[styles.conflictTitle, { color: palette.warning }]}>
                {fileLabel ? `${fileLabel} changed outside TerminalX` : "Document changed externally"}
              </Text>
              <Text style={[styles.conflictDetail, { color: palette.ink }]}>
                {conflictMessage ?? BOTS_CONFLICT_MESSAGE}
              </Text>
            </View>
          </View>
          <View style={styles.conflictActions}>
            <Button
              testID={`${testIDPrefix}-conflict-reload`}
              label="Reload latest"
              kind="secondary"
              size="small"
              disabled={saving}
              onPress={() => void handleReload()}
              style={styles.grow}
            />
            {editable ? (
              <Button
                testID={`${testIDPrefix}-conflict-overwrite`}
                label="Overwrite"
                kind="primary"
                size="small"
                disabled={saving}
                onPress={() => void handleSave(true)}
                style={styles.grow}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      <Card>
        {headerExtra}

        <View
          style={[
            styles.toolbar,
            { backgroundColor: palette.raised, borderBottomColor: palette.border },
          ]}
        >
          <View style={styles.modeSwitchWrap}>
            <BotSegmentedControl
              accessibilityLabel={`${fileLabel ?? title} mode`}
              value={mode}
              onChange={(next) => {
                if (next === "edit" && !editable) return;
                setMode(next);
              }}
              options={[
                ...(editable
                  ? [{ key: "edit" as const, label: "Edit", testID: `${testIDPrefix}-tab-edit` }]
                  : []),
                { key: "preview" as const, label: "Preview", testID: `${testIDPrefix}-tab-preview` },
              ]}
            />
          </View>

          {mode === "edit" && editable ? (
            <View style={styles.formatRow}>
              <Pressable hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Insert heading"
                onPress={() => appendSnippet("## ")}
                style={[styles.fmtBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Text style={[styles.fmtGlyph, { color: palette.ink }]}>H</Text>
              </Pressable>
              <Pressable hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Insert bold"
                onPress={() => appendSnippet("**bold**")}
                style={[styles.fmtBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Text style={[styles.fmtGlyphBold, { color: palette.ink }]}>B</Text>
              </Pressable>
              <Pressable hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Insert list item"
                onPress={() => appendSnippet("- ")}
                style={[styles.fmtBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <List size={14} color={palette.ink} />
              </Pressable>
              <Pressable hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Insert code block"
                onPress={() => appendSnippet("```\n\n```")}
                style={[styles.fmtBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Code size={14} color={palette.ink} />
              </Pressable>
              {versions && versions.length > 0 ? (
                <Pressable hitSlop={6}
                  testID={`${testIDPrefix}-history-toggle`}
                  accessibilityRole="button"
                  accessibilityLabel="Toggle version history"
                  onPress={() => setShowHistory((prev) => !prev)}
                  style={[
                    styles.fmtBtn,
                    {
                      backgroundColor: showHistory ? palette.selected : palette.card,
                      borderColor: palette.border,
                    },
                  ]}
                >
                  <History size={14} color={showHistory ? palette.accent : palette.muted} />
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {showHistory && versions && versions.length > 0 ? (
          <View
            style={[
              styles.historyBox,
              { backgroundColor: palette.raised, borderBottomColor: palette.border },
            ]}
          >
            <Text style={[styles.historyTitle, { color: palette.muted }]}>
              {`Recent versions (${versions.length})`}
            </Text>
            {versions.slice(0, 5).map((ver, idx) => (
              <View key={ver.change ?? `${ver.at}-${idx}`} style={styles.historyRow}>
                <Text numberOfLines={1} style={[styles.historyLine, { color: palette.ink }]}>
                  {`${ver.kind} · ${ver.by}`}
                </Text>
                <Text style={[styles.historyAt, { color: palette.faint }]}>{ver.at}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {mode === "edit" && editable ? (
          <View style={[styles.canvas, { backgroundColor: palette.page }]}>
            <TextInput
              testID={`${testIDPrefix}-input`}
              accessibilityLabel={`${fileLabel ?? title} markdown editor`}
              value={draft}
              onChangeText={handleChange}
              placeholder={placeholder}
              placeholderTextColor={palette.faint}
              multiline
              editable={!saving}
              textAlignVertical="top"
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.input, { color: palette.ink }]}
            />
          </View>
        ) : (
          <View testID={`${testIDPrefix}-preview`} style={styles.previewWrap}>
            {draft.trim() ? (
              <Markdown text={draft} />
            ) : (
              <Text style={[styles.emptyPreview, { color: palette.muted }]}>
                Nothing written yet.
              </Text>
            )}
          </View>
        )}

        {saveError ? (
          <Text
            testID={`${testIDPrefix}-error`}
            accessibilityLiveRegion="polite"
            style={[styles.errorText, { color: palette.danger }]}
          >
            {saveError}
          </Text>
        ) : null}

        {readOnlyNotice && !editable ? (
          <View style={[styles.footerBar, { borderTopColor: palette.border }]}>
            <Text style={[styles.footerNote, { color: palette.muted }]}>{readOnlyNotice}</Text>
          </View>
        ) : null}

        {editable && (hasUnsaved || saving || footerNote || savedNotice) ? (
          <View style={[styles.footerBar, { borderTopColor: palette.border }]}>
            <View style={styles.statusWrap}>
              {hasUnsaved ? (
                <>
                  <View style={[styles.unsavedDot, { backgroundColor: palette.accent }]} />
                  <Text style={[styles.footerNote, { color: palette.muted }]}>Unsaved edits</Text>
                </>
              ) : savedNotice ? (
                <Text style={[styles.footerNote, { color: palette.success }]}>Saved</Text>
              ) : footerNote ? (
                <Text style={[styles.footerNote, { color: palette.muted }]}>{footerNote}</Text>
              ) : null}
            </View>
            {hasUnsaved || saving ? (
              <View style={styles.actionRow}>
                <Button
                  testID={`${testIDPrefix}-cancel`}
                  label="Cancel"
                  kind="secondary"
                  size="small"
                  disabled={saving}
                  onPress={handleCancel}
                />
                <Button
                  testID={`${testIDPrefix}-save`}
                  label={saving ? "Saving…" : saveLabel}
                  kind="primary"
                  size="small"
                  disabled={saving}
                  onPress={() => void handleSave(false)}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
    gap: 8,
  },
  sectionTitle: { ...typography.prose, fontWeight: "600", flexShrink: 1 },
  meta: { ...typography.code, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  conflictBox: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  conflictRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  conflictCopy: { flex: 1, gap: 4 },
  conflictTitle: { ...typography.prose, fontWeight: "600" },
  conflictDetail: { ...typography.support },
  conflictActions: { flexDirection: "row", gap: 8 },
  grow: { flex: 1 },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  modeSwitchWrap: { minWidth: 150, maxWidth: 190 },
  formatRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  fmtBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  fmtGlyph: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  fmtGlyphBold: { ...typography.body, fontWeight: "600" },
  historyBox: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  historyTitle: { ...typography.support, fontWeight: "600" },
  historyRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  historyLine: { flex: 1, ...typography.body },
  historyAt: { ...typography.code, fontFamily: MONO_FONT },
  canvas: { paddingHorizontal: 14, paddingVertical: 12 },
  input: {
    fontFamily: MONO_FONT,
    fontSize: 13,
    lineHeight: 20,
    minHeight: 160,
  },
  previewWrap: { padding: 14 },
  emptyPreview: { ...typography.prose, fontStyle: "italic" },
  errorText: { ...typography.body, paddingHorizontal: 14, paddingBottom: 10 },
  footerBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  statusWrap: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  unsavedDot: { width: 8, height: 8, borderRadius: 4 },
  footerNote: { ...typography.support },
  actionRow: { flexDirection: "row", alignItems: "center", gap: 8 },
});
