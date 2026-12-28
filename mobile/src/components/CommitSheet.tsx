/**
 * Local Commit bottom sheet wired to `useGitCommit` (`git.commit`, PRO-627 / Superdesign 27.02).
 *
 * Driver-only: validates summary, staged count, and Git author locally via
 * `validateCommitInput`, surfaces host pre-commit/refusal errors clearly, and
 * persists the user's Git author identity locally.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertCircle, Check, GitBranch, UserCheck, X } from "lucide-react-native";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { GitAuthor, RemoteGitCommitResult } from "@terminalx/portable/workspaceGit";
import type { DeviceScope } from "../data/host-api";
import { useGitCommit, validateCommitInput } from "../data/use-repo-changes";
import { useTheme } from "../ui/theme";
import { MONO_FONT } from "./CodeView";
import { diffTones } from "./DiffViewer";

const GIT_AUTHOR_STORAGE_KEY = "terminalx:git-author";
const SUMMARY_SOFT_LIMIT = 72;
const MAX_VISIBLE_CHIPS = 8;

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function fileBasename(filePath: string): string {
  const parts = filePath.split("/");
  return parts[parts.length - 1] || filePath;
}

export interface StagedFileSummary {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface CommitSheetProps {
  visible: boolean;
  client: WorkspaceRpcClient | null;
  repo: string;
  branch?: string | null;
  head?: string | null;
  stagedFiles: readonly StagedFileSummary[];
  deviceScope?: DeviceScope | null;
  defaultAuthor?: GitAuthor | null;
  transport?: () => "direct" | "relay" | null;
  onClose(): void;
  onCommitted?(result: RemoteGitCommitResult): void;
}

export function CommitSheet({
  visible,
  client,
  repo,
  branch,
  head,
  stagedFiles,
  deviceScope = null,
  defaultAuthor = null,
  transport,
  onClose,
  onCommitted,
}: CommitSheetProps) {
  const { palette, name: themeName } = useTheme();
  const insets = useSafeAreaInsets();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  const [authorName, setAuthorName] = useState(defaultAuthor?.name ?? "");
  const [authorEmail, setAuthorEmail] = useState(defaultAuthor?.email ?? "");
  const [editingAuthor, setEditingAuthor] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (defaultAuthor?.name || defaultAuthor?.email) {
      setAuthorName((prev) => prev || defaultAuthor.name);
      setAuthorEmail((prev) => prev || defaultAuthor.email);
      return;
    }
    if (!visible) return;
    let active = true;
    void AsyncStorage.getItem(GIT_AUTHOR_STORAGE_KEY)
      .then((raw) => {
        if (!active || !raw) return;
        const parsed = JSON.parse(raw) as Partial<GitAuthor>;
        if (typeof parsed.name === "string") setAuthorName((prev) => prev || parsed.name!);
        if (typeof parsed.email === "string") setAuthorEmail((prev) => prev || parsed.email!);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [visible, defaultAuthor]);

  const handleCommitted = useCallback(
    (result: RemoteGitCommitResult) => {
      setSummary("");
      setDescription("");
      setLocalError(null);
      const trimmedName = authorName.trim();
      const trimmedEmail = authorEmail.trim();
      if (trimmedName && trimmedEmail) {
        void AsyncStorage.setItem(
          GIT_AUTHOR_STORAGE_KEY,
          JSON.stringify({ name: trimmedName, email: trimmedEmail }),
        ).catch(() => undefined);
      }
      onCommitted?.(result);
      onClose();
    },
    [authorName, authorEmail, onCommitted, onClose],
  );

  const { canCommit, committing, error: rpcError, commit, resetError } = useGitCommit(client, repo, {
    deviceScope,
    transport,
    onCommitted: handleCommitted,
  });

  const handleClose = useCallback(() => {
    setLocalError(null);
    resetError();
    onClose();
  }, [onClose, resetError]);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let hasCounts = false;
    for (const file of stagedFiles) {
      if (typeof file.additions === "number" || typeof file.deletions === "number") {
        hasCounts = true;
        additions += file.additions ?? 0;
        deletions += file.deletions ?? 0;
      }
    }
    return { additions, deletions, hasCounts };
  }, [stagedFiles]);

  const fullMessage = useMemo(() => {
    const trimmedSummary = summary.trim();
    const trimmedDesc = description.trim();
    if (!trimmedSummary) return "";
    return trimmedDesc ? `${trimmedSummary}\n\n${trimmedDesc}` : trimmedSummary;
  }, [summary, description]);

  const authorMissing = !authorName.trim() || !authorEmail.trim();
  const showAuthorFields = editingAuthor || authorMissing;
  const activeError = localError ?? rpcError;
  const repoLabel = repo === "." ? "root" : repo.endsWith("/") ? repo : `${repo}/`;
  const stagedCount = stagedFiles.length;
  const summaryLength = summary.trim().length;
  const summaryOverSoftLimit = summaryLength > SUMMARY_SOFT_LIMIT;

  const handleSubmit = useCallback(async () => {
    setLocalError(null);
    resetError();

    const author: GitAuthor = {
      name: authorName.trim(),
      email: authorEmail.trim(),
    };
    const validation = validateCommitInput(fullMessage, author, {
      stagedOnly: true,
      stagedCount,
    });
    if (!validation.valid) {
      setLocalError(validation.message);
      if (!author.name || !author.email) setEditingAuthor(true);
      return;
    }

    const outcome = await commit({
      message: fullMessage,
      author,
      staged: true,
      stagedCount,
      ...(branch ? { expectedBranch: branch } : {}),
      ...(head ? { expectedHead: head } : {}),
    });
    if (!outcome.ok) {
      setLocalError(outcome.message);
    }
  }, [authorName, authorEmail, fullMessage, stagedCount, branch, head, commit, resetError]);

  if (!visible) return null;

  const visibleChips = stagedFiles.slice(0, MAX_VISIBLE_CHIPS);
  const extraChipCount = Math.max(0, stagedFiles.length - visibleChips.length);

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={handleClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.overlay}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss commit sheet"
          onPress={handleClose}
          style={styles.scrim}
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderTopColor: palette.border,
              paddingBottom: Math.max(24, insets.bottom + 12),
            },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />

          <View style={styles.header}>
            <View style={styles.headerMeta}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Commit staged changes
              </Text>
              <View style={styles.branchRow}>
                <GitBranch size={13} color={palette.accent} />
                <Text numberOfLines={1} style={[styles.branchText, { color: palette.muted }]}>
                  {repoLabel}
                  {branch ? ` · ${branch}` : ""}
                </Text>
              </View>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close commit sheet"
              onPress={handleClose}
              style={[styles.closeButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <X size={15} color={palette.ink} />
            </Pressable>
          </View>

          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.scrollBody}
          >
            <View style={[styles.stagedCard, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <View style={styles.stagedHeader}>
                <Text style={[styles.stagedCount, { color: palette.ink }]}>
                  {stagedCount} staged file{stagedCount === 1 ? "" : "s"}
                </Text>
                {totals.hasCounts ? (
                  <View style={styles.statsRow}>
                    <Text style={[styles.statPill, { backgroundColor: tones.add.row, color: tones.add.fg }]}>
                      +{totals.additions}
                    </Text>
                    <Text style={[styles.statPill, { backgroundColor: tones.del.row, color: tones.del.fg }]}>
                      -{totals.deletions}
                    </Text>
                  </View>
                ) : null}
              </View>
              {stagedFiles.length > 0 ? (
                <View style={styles.chipsWrap}>
                  {visibleChips.map((file) => (
                    <View
                      key={file.path}
                      style={[styles.fileChip, { backgroundColor: palette.card, borderColor: palette.border }]}
                    >
                      <Text numberOfLines={1} style={[styles.fileChipText, { color: palette.muted }]}>
                        {fileBasename(file.path)}
                      </Text>
                    </View>
                  ))}
                  {extraChipCount > 0 ? (
                    <View style={[styles.fileChip, { backgroundColor: palette.card, borderColor: palette.border }]}>
                      <Text style={[styles.fileChipText, { color: palette.faint }]}>
                        +{extraChipCount} more
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : (
                <Text style={[styles.emptyStagedText, { color: palette.muted }]}>
                  Stage at least one file before committing.
                </Text>
              )}
            </View>

            <View style={styles.fieldGroup}>
              <View style={styles.fieldHeader}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>SUMMARY</Text>
                <Text
                  style={[
                    styles.charCount,
                    { color: summaryOverSoftLimit ? palette.warning : palette.muted },
                  ]}
                >
                  {summaryLength} / {SUMMARY_SOFT_LIMIT}
                </Text>
              </View>
              <TextInput
                accessibilityLabel="Commit summary"
                value={summary}
                onChangeText={(next) => {
                  setSummary(next);
                  if (localError) setLocalError(null);
                  if (rpcError) resetError();
                }}
                editable={!committing}
                placeholder="feat(mobile): summarize your changes"
                placeholderTextColor={palette.faint}
                returnKeyType="next"
                style={[
                  styles.summaryInput,
                  {
                    backgroundColor: palette.page,
                    color: palette.ink,
                    borderColor: summary.trim() ? palette.accent : palette.border,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>DESCRIPTION (OPTIONAL)</Text>
              <TextInput
                accessibilityLabel="Commit description"
                value={description}
                onChangeText={(next) => {
                  setDescription(next);
                  if (localError) setLocalError(null);
                }}
                editable={!committing}
                multiline
                numberOfLines={3}
                placeholder="Add extra context for this commit…"
                placeholderTextColor={palette.faint}
                style={[
                  styles.descInput,
                  {
                    backgroundColor: palette.page,
                    color: palette.ink,
                    borderColor: palette.border,
                  },
                ]}
              />
            </View>

            {activeError ? (
              <View
                accessibilityRole="alert"
                style={[
                  styles.errorCard,
                  {
                    backgroundColor: tint(palette.danger, "22"),
                    borderColor: tint(palette.danger, "5c"),
                  },
                ]}
              >
                <AlertCircle size={17} color={palette.danger} />
                <View style={styles.errorTextWrap}>
                  <Text style={[styles.errorTitle, { color: palette.danger }]}>Cannot commit</Text>
                  <Text style={[styles.errorBody, { color: palette.ink }]}>{activeError}</Text>
                </View>
              </View>
            ) : null}

            <View style={styles.authorSection}>
              <View style={styles.authorRow}>
                <View style={styles.authorMeta}>
                  <UserCheck size={14} color={palette.faint} />
                  <Text numberOfLines={1} style={[styles.authorSummary, { color: palette.muted }]}>
                    {!authorMissing
                      ? `${authorName.trim()} <${authorEmail.trim()}>`
                      : "Set Git author identity"}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showAuthorFields ? "Hide author fields" : "Edit author"}
                  onPress={() => setEditingAuthor((prev) => !prev)}
                >
                  <Text style={[styles.authorAction, { color: palette.accent }]}>
                    {showAuthorFields ? "Done" : "Edit"}
                  </Text>
                </Pressable>
              </View>

              {showAuthorFields ? (
                <View style={styles.authorInputs}>
                  <TextInput
                    accessibilityLabel="Author name"
                    value={authorName}
                    onChangeText={(next) => {
                      setAuthorName(next);
                      if (localError) setLocalError(null);
                    }}
                    editable={!committing}
                    placeholder="Author name"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.authorInput,
                      { backgroundColor: palette.page, color: palette.ink, borderColor: palette.border },
                    ]}
                  />
                  <TextInput
                    accessibilityLabel="Author email"
                    value={authorEmail}
                    onChangeText={(next) => {
                      setAuthorEmail(next);
                      if (localError) setLocalError(null);
                    }}
                    editable={!committing}
                    autoCapitalize="none"
                    keyboardType="email-address"
                    placeholder="author@example.com"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.authorInput,
                      { backgroundColor: palette.page, color: palette.ink, borderColor: palette.border },
                    ]}
                  />
                </View>
              ) : null}
            </View>
          </ScrollView>

          <View style={styles.footer}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel commit"
              disabled={committing}
              onPress={handleClose}
              style={[
                styles.cancelButton,
                { backgroundColor: palette.raised, borderColor: palette.border, opacity: committing ? 0.5 : 1 },
              ]}
            >
              <Text style={[styles.cancelText, { color: palette.ink }]}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Commit ${stagedCount} file${stagedCount === 1 ? "" : "s"}`}
              disabled={committing || !canCommit}
              onPress={() => void handleSubmit()}
              style={[
                styles.commitButton,
                {
                  backgroundColor: palette.accent,
                  opacity: committing || !canCommit ? 0.55 : 1,
                },
              ]}
            >
              <Check size={17} color={palette.accentInk} />
              <Text style={[styles.commitText, { color: palette.accentInk }]}>
                {committing
                  ? "Committing…"
                  : `Commit (${stagedCount} file${stagedCount === 1 ? "" : "s"})`}
              </Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end" },
  scrim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0, 0, 0, 0.58)" },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
    maxHeight: "88%",
    gap: 12,
  },
  handle: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", opacity: 0.45 },
  header: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 12 },
  headerMeta: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, fontWeight: "600" },
  branchRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 3 },
  branchText: { fontSize: 12.5, fontFamily: MONO_FONT, flexShrink: 1 },
  closeButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  scrollBody: { gap: 13, paddingBottom: 4 },
  stagedCard: {
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  stagedHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  stagedCount: { fontSize: 12.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  statsRow: { flexDirection: "row", gap: 6 },
  statPill: {
    fontSize: 11.5,
    fontFamily: MONO_FONT,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    overflow: "hidden",
  },
  chipsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  fileChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "100%",
  },
  fileChipText: { fontSize: 11.5, fontFamily: MONO_FONT },
  emptyStagedText: { fontSize: 12.5 },
  fieldGroup: { gap: 6 },
  fieldHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  fieldLabel: { fontSize: 11.5, fontWeight: "600", letterSpacing: 0.6 },
  charCount: { fontSize: 11.5, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  summaryInput: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1.5,
    fontSize: 14.5,
    fontWeight: "500",
  },
  descInput: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13.5,
    lineHeight: 19,
    minHeight: 68,
    textAlignVertical: "top",
  },
  errorCard: {
    padding: 12,
    borderRadius: 13,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  errorTextWrap: { flex: 1, minWidth: 0, gap: 2 },
  errorTitle: { fontSize: 13, fontWeight: "600" },
  errorBody: { fontSize: 12, lineHeight: 17 },
  authorSection: { gap: 8 },
  authorRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 2 },
  authorMeta: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  authorSummary: { fontSize: 12, flexShrink: 1 },
  authorAction: { fontSize: 12, fontWeight: "600" },
  authorInputs: { gap: 8 },
  authorInput: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13.5,
  },
  footer: { flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 4 },
  cancelButton: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  cancelText: { fontSize: 15, fontWeight: "600" },
  commitButton: {
    flex: 1.5,
    minHeight: 44,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    paddingHorizontal: 14,
  },
  commitText: { fontSize: 15, fontWeight: "600" },
});
