import { useEffect, useState } from "react";
import { ActivityIndicator, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CheckCircle2, FileWarning, GitCommitHorizontal, GitPullRequest, ShieldAlert, Trash2 } from "lucide-react-native";
import type { SessionDeletePreflight } from "@mobile/data/host-api";
import { deleteSafetySummary, requiresDirtyDeleteConfirmation } from "@mobile/data/use-session-lifecycle";
import { Notice } from "../Notice";
import { Button } from "../primitives";
import { useTheme } from "../theme";
import { paletteTint } from "./tint";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

function extractPrLabel(url: string): string {
  const match = url.match(/\/pull\/(\d+)/i) ?? url.match(/\/merge_requests\/(\d+)/i);
  return match ? `PR #${match[1]} · Open` : "Open PR";
}

export interface GuardedDeleteModalProps {
  visible: boolean;
  sessionTitle: string;
  quickChat: boolean;
  branch: string | null;
  project: string;
  hostName: string;
  loadingPreflight: boolean;
  preflight: SessionDeletePreflight | null;
  preflightError: string | null;
  deleting: boolean;
  deleteError: string | null;
  onConfirm(options: { confirmDirty: boolean }): void;
  onRetryPreflight(): void;
  onClose(): void;
  /** Bulk review can leave this session selected and continue with the next one. */
  onSkip?(): void;
}

/**
 * Guarded Delete Confirmation Modal matching approved Superdesign 29.02.
 * Surfaces `sessions.deletePreflight` safety warnings (unpushed commits,
 * open PR badge, uncommitted/dirty files) and requires an explicit dirty
 * confirmation toggle before deleting a session with dirty or unpushed work.
 * Project workspaces stay on disk. App-managed scratch files are deleted.
 */
export function GuardedDeleteModal({
  visible,
  sessionTitle,
  quickChat,
  branch,
  project,
  hostName,
  loadingPreflight,
  preflight,
  preflightError,
  deleting,
  deleteError,
  onConfirm,
  onRetryPreflight,
  onClose,
  onSkip,
}: GuardedDeleteModalProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [confirmDirty, setConfirmDirty] = useState(false);

  useEffect(() => {
    if (visible) setConfirmDirty(false);
  }, [visible, preflight?.sessionId]);

  if (!visible) return null;

  const safety = preflight ? deleteSafetySummary(preflight) : null;
  const needsDirtyConfirm = preflight ? requiresDirtyDeleteConfirmation(preflight) : false;
  const deleteDisabled = loadingPreflight || !preflight || deleting || (needsDirtyConfirm && !confirmDirty);
  const scratchFiles = preflight?.scratchFiles;
  const removesScratch = quickChat || !!scratchFiles;
  const deleteLabel = deleting ? "Deleting…" : removesScratch ? "Delete session and scratch files" : "Delete session";

  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "58") ?? palette.border;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const warningBorder = paletteTint(palette.warning, "54") ?? palette.border;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const successSoft = paletteTint(palette.success, "24") ?? palette.raised;

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={[styles.overlay, { paddingBottom: Math.max(insets.bottom, 16) }]}>
        <Pressable
          testID="guarded-delete-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Cancel delete"
          onPress={deleting ? undefined : onClose}
          style={styles.backdrop}
        />
        <View
          testID="guarded-delete-modal"
          accessibilityViewIsModal
          onAccessibilityEscape={deleting ? undefined : onClose}
          style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
        >
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {/* Header with Warning Badge */}
            <View style={styles.header}>
              <View style={[styles.iconBox, { backgroundColor: dangerSoft, borderColor: dangerBorder }]}>
                <ShieldAlert size={22} color={palette.danger} />
              </View>
              <View style={styles.headerCopy}>
                <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                  Delete session?
                </Text>
                <Text numberOfLines={2} style={[styles.sessionName, { color: palette.ink }]}>
                  {sessionTitle}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  Deletes this conversation and its attachments. Project workspaces and their files are kept.
                </Text>
                {removesScratch ? (
                  <Text testID="delete-scratch-warning" accessibilityRole="alert" style={[styles.meta, { color: palette.danger }]}>
                    This permanently deletes the scratch folder and everything in it.
                    {scratchFiles ? ` It contains at least ${scratchFiles} ${scratchFiles === 1 ? "file" : "files"}.` : ""}
                  </Text>
                ) : null}
                {branch ? (
                  <Text numberOfLines={1} style={[styles.branch, { color: palette.muted }]}>
                    {branch}
                  </Text>
                ) : null}
                <Text numberOfLines={1} style={[styles.meta, { color: palette.faint }]}>
                  {[project, hostName].filter(Boolean).join(" · ")}
                </Text>
              </View>
            </View>

            {/* Safety Preflight Area */}
            {loadingPreflight ? (
              <View testID="delete-preflight-loading" style={[styles.loadingBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                <ActivityIndicator color={palette.accent} />
                <Text style={[styles.loadingText, { color: palette.muted }]}>
                  Checking worktree safety…
                </Text>
              </View>
            ) : preflightError ? (
              <Notice
                testID="delete-preflight-error"
                tone="danger"
                title="Could not check worktree safety"
                text={preflightError}
                action={{ label: "Try again", onPress: onRetryPreflight }}
              />
            ) : preflight && safety ? (
              safety.warnings.length > 0 ? (
                <View
                  testID="delete-safety-card"
                  style={[styles.safetyCard, { backgroundColor: palette.raised, borderColor: warningBorder }]}
                >
                  <View style={styles.safetyHeader}>
                    <Text style={[styles.safetyHeading, { color: palette.warning }]}>
                      WORKTREE SAFETY CHECK
                    </Text>
                    <View style={[styles.warningCountPill, { backgroundColor: warningSoft }]}>
                      <Text style={[styles.warningCountText, { color: palette.warning }]}>
                        {safety.warnings.length === 1 ? "1 warning" : `${safety.warnings.length} warnings`}
                      </Text>
                    </View>
                  </View>

                  {preflight.isWorktree && preflight.unpushedCommits > 0 ? (
                    <View style={[styles.safetyRow, { borderTopColor: palette.border }]}>
                      <View style={[styles.rowIcon, { backgroundColor: warningSoft }]}>
                        <GitCommitHorizontal size={15} color={palette.warning} />
                      </View>
                      <View style={styles.rowCopy}>
                        <Text style={[styles.rowTitle, { color: palette.ink }]}>
                          {preflight.unpushedCommits} unpushed {preflight.unpushedCommits === 1 ? "commit" : "commits"}
                        </Text>
                        <Text style={[styles.rowDetail, { color: palette.muted }]}>
                          Commits on this branch have not been pushed to a remote.
                        </Text>
                      </View>
                    </View>
                  ) : null}

                  {safety.hasOpenPr && preflight.openPrUrl ? (
                    <View style={[styles.safetyRow, { borderTopColor: palette.border }]}>
                      <View style={[styles.rowIcon, { backgroundColor: infoSoft }]}>
                        <GitPullRequest size={15} color={palette.info} />
                      </View>
                      <View style={styles.rowCopy}>
                        <View style={styles.prLine}>
                          <Text style={[styles.rowTitle, { color: palette.ink }]}>Open Pull Request</Text>
                          <Pressable
                            testID="delete-open-pr-badge"
                            accessibilityRole="link"
                            accessibilityLabel={`Open ${extractPrLabel(preflight.openPrUrl)}`}
                            onPress={() => { void Linking.openURL(preflight.openPrUrl!).catch(() => undefined); }}
                            style={[styles.prBadge, { backgroundColor: successSoft }]}
                          >
                            <Text style={[styles.prBadgeText, { color: palette.success }]}>
                              {extractPrLabel(preflight.openPrUrl)}
                            </Text>
                          </Pressable>
                        </View>
                        <Text numberOfLines={1} style={[styles.rowDetail, { color: palette.muted }]}>
                          Linked pull request is still open.
                        </Text>
                      </View>
                    </View>
                  ) : null}

                  {preflight.isWorktree && preflight.dirtyFiles > 0 ? (
                    <View style={[styles.safetyRow, { borderTopColor: palette.border }]}>
                      <View style={[styles.rowIcon, { backgroundColor: dangerSoft }]}>
                        <FileWarning size={15} color={palette.danger} />
                      </View>
                      <View style={styles.rowCopy}>
                        <Text style={[styles.rowTitle, { color: palette.ink }]}>
                          {preflight.dirtyFiles} uncommitted {preflight.dirtyFiles === 1 ? "file" : "files"}
                        </Text>
                        <Text style={[styles.rowDetail, { color: palette.muted }]}>
                    This worktree has changes that have not been committed. The workspace and its files will be kept.
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : (
                <View
                  testID="delete-safety-clean"
                  style={[styles.cleanBox, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  <CheckCircle2 size={17} color={palette.success} />
                  <Text style={[styles.cleanText, { color: palette.muted }]}>
                    {preflight.isWorktree
                      ? "Worktree is clean with no unpushed commits or open PR."
                      : `Removes this session from ${hostName || "this computer"}.`}
                  </Text>
                </View>
              )
            ) : null}

            {/* Explicit Dirty Confirmation Switch */}
            {needsDirtyConfirm ? (
              <View
                testID="delete-confirm-dirty-card"
                style={[styles.confirmCard, { backgroundColor: palette.raised, borderColor: dangerBorder }]}
              >
                <View style={styles.confirmCopy}>
                  <Text style={[styles.confirmTitle, { color: palette.ink }]}>
                    Confirm session deletion despite worktree warnings
                  </Text>
                  <Text style={[styles.confirmDetail, { color: palette.muted }]}>
                    This removes the conversation from {hostName || "this computer"}. Its project workspace, files and commits are kept.
                  </Text>
                </View>
                <Switch
                  testID="confirm-dirty-switch"
                  accessibilityLabel="Confirm session deletion despite worktree warnings"
                  value={confirmDirty}
                  onValueChange={setConfirmDirty}
                  disabled={deleting}
                  trackColor={{ false: palette.border, true: palette.danger }}
                />
              </View>
            ) : null}

            {deleteError ? (
              <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                {deleteError}
              </Text>
            ) : null}

            {/* Action Buttons */}
            <View style={styles.actions}>
              <Pressable
                testID="confirm-delete-button"
                accessibilityRole="button"
                accessibilityLabel={deleteLabel}
                accessibilityState={{ disabled: deleteDisabled }}
                disabled={deleteDisabled}
                onPress={() => onConfirm({ confirmDirty: needsDirtyConfirm ? confirmDirty : false })}
                style={({ pressed }) => [
                  styles.deleteButton,
                  {
                    backgroundColor: palette.danger,
                    opacity: deleteDisabled ? 0.42 : pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Trash2 size={17} color="#ffffff" />
                <Text style={styles.deleteButtonText}>{deleteLabel}</Text>
              </Pressable>
              {onSkip ? <Button label="Skip this session" kind="secondary" disabled={deleting || loadingPreflight} onPress={onSkip} /> : null}
              <Button label="Cancel" kind="secondary" disabled={deleting} onPress={onClose} />
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
    paddingHorizontal: 14,
    paddingBottom: 16,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "#00000099",
  },
  card: {
    maxHeight: "88%",
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  content: {
    padding: 20,
    gap: 14,
  },
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  iconBox: {
    width: 42,
    height: 42,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontSize: 17,
    fontWeight: "600",
    lineHeight: 22,
  },
  sessionName: {
    fontSize: 14,
    fontWeight: "500",
    lineHeight: 19,
  },
  branch: {
    fontSize: 12.5,
    fontFamily: MONO,
    lineHeight: 17,
  },
  meta: {
    fontSize: 12,
    lineHeight: 16,
  },
  loadingBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadingText: {
    fontSize: 14,
  },
  safetyCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  safetyHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  safetyHeading: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.6,
  },
  warningCountPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  warningCountText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  safetyRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rowIcon: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
    flexShrink: 0,
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTitle: {
    fontSize: 13.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  rowDetail: {
    fontSize: 12,
    lineHeight: 17,
  },
  prLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  prBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  prBadgeText: {
    fontSize: 11,
    fontWeight: "600",
    fontFamily: MONO,
  },
  cleanBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 13,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cleanText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  confirmCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  confirmCopy: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  confirmTitle: {
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 19,
  },
  confirmDetail: {
    fontSize: 12,
    lineHeight: 17,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  actions: {
    gap: 10,
    paddingTop: 2,
  },
  deleteButton: {
    minHeight: 46,
    borderRadius: 13,
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  deleteButtonText: {
    color: "#ffffff",
    fontSize: 15.5,
    fontWeight: "600",
  },
});
