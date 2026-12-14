/**
 * PRO-634: Git Sync Bar for Push / Pull / Fetch with ↑ahead/↓behind counts,
 * branch switch/rename, discard confirmation, Driver-only gating, and
 * protected-branch force-push warning.
 */
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  GitBranch,
  Lock,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react-native";
import type { RemoteBranch } from "@terminalx/portable/workspaceGit";
import {
  PROTECTED_BRANCH_FORCE_PUSH_MESSAGE,
  isProtectedBranch,
  type PrSyncController,
} from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export interface GitSyncBarProps {
  branch: string | null;
  defaultBranch?: string | null;
  ahead?: number;
  behind?: number;
  branches?: readonly RemoteBranch[];
  dirty?: boolean;
  prSync: PrSyncController;
  onSyncCompleted?: () => void;
}

type SyncPanel = null | "switch" | "rename" | "discard";

export function GitSyncBar({
  branch,
  defaultBranch = "main",
  ahead: initialAhead = 0,
  behind: initialBehind = 0,
  branches = [],
  dirty = false,
  prSync,
  onSyncCompleted,
}: GitSyncBarProps) {
  const { palette } = useTheme();
  const [panel, setPanel] = useState<SyncPanel>(null);
  const [forceWithLease, setForceWithLease] = useState(false);
  const [branchInput, setBranchInput] = useState("");
  const [createNewBranch, setCreateNewBranch] = useState(false);
  const [renameInput, setRenameInput] = useState(branch ?? "");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [fetchedCounts, setFetchedCounts] = useState<{ ahead: number; behind: number } | null>(null);

  useEffect(() => {
    setFetchedCounts(null);
    setForceWithLease(false);
    setStatusMessage(null);
  }, [branch]);

  const ahead = fetchedCounts?.ahead ?? initialAhead;
  const behind = fetchedCounts?.behind ?? initialBehind;
  const protectedTarget = isProtectedBranch(branch, defaultBranch);
  const forceBlocked = forceWithLease && protectedTarget;
  const canMutate = prSync.canMutate;
  const busy = prSync.busy;

  const handleFetch = async () => {
    setStatusMessage(null);
    const res = await prSync.fetch({ prune: true });
    if (res.ok) {
      setFetchedCounts({ ahead: res.value.ahead, behind: res.value.behind });
      setStatusMessage(`Fetched · ↑${res.value.ahead} ↓${res.value.behind}`);
      onSyncCompleted?.();
    }
  };

  const handlePull = async () => {
    setStatusMessage(null);
    const res = await prSync.pull({});
    if (res.ok) {
      setStatusMessage("Pulled latest changes.");
      setFetchedCounts(null);
      onSyncCompleted?.();
    }
  };

  const handlePush = async () => {
    setStatusMessage(null);
    const res = await prSync.push({
      branch: branch ?? undefined,
      setUpstream: true,
      ...(forceWithLease ? { forceWithLease: true } : {}),
    });
    if (res.ok) {
      setForceWithLease(false);
      setFetchedCounts({ ahead: 0, behind });
      setStatusMessage(`Pushed ${res.value.branch}.`);
      onSyncCompleted?.();
    }
  };

  const handleCheckout = async (targetBranch: string, create = false) => {
    const trimmed = targetBranch.trim();
    if (!trimmed) return;
    setStatusMessage(null);
    const res = await prSync.checkout({ branch: trimmed, create });
    if (res.ok) {
      setPanel(null);
      setBranchInput("");
      setCreateNewBranch(false);
      setStatusMessage(`Switched to ${res.value.branch}.`);
      onSyncCompleted?.();
    }
  };

  const handleRename = async () => {
    const trimmed = renameInput.trim();
    if (!trimmed || trimmed === branch) return;
    setStatusMessage(null);
    const res = await prSync.renameBranch({ oldName: branch ?? undefined, newName: trimmed });
    if (res.ok) {
      setPanel(null);
      setStatusMessage(`Renamed branch to ${res.value.newName}.`);
      onSyncCompleted?.();
    }
  };

  const handleDiscard = async () => {
    setStatusMessage(null);
    const res = await prSync.discard({ includeUntracked: true });
    if (res.ok) {
      setPanel(null);
      setStatusMessage("Discarded working tree changes.");
      onSyncCompleted?.();
    }
  };

  return (
    <View
      accessibilityLabel="Git sync controls"
      style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
    >
      <View style={styles.headerRow}>
        <View style={styles.branchGroup}>
          <GitBranch size={14} color={palette.accent} />
          <Text numberOfLines={1} style={[styles.branchName, { color: palette.ink }]}>
            {branch ?? "detached HEAD"}
          </Text>
          {protectedTarget ? (
            <View style={[styles.protectedBadge, { backgroundColor: tint(palette.warning, "22") }]}>
              <Lock size={10} color={palette.warning} />
              <Text style={[styles.protectedText, { color: palette.warning }]}>Protected</Text>
            </View>
          ) : null}
        </View>
        <View style={styles.countsRow}>
          <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
            <ArrowUp size={11} color={ahead > 0 ? palette.accent : palette.muted} />
            <Text style={[styles.countText, { color: ahead > 0 ? palette.ink : palette.muted }]}>{ahead}</Text>
          </View>
          <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
            <ArrowDown size={11} color={behind > 0 ? palette.info : palette.muted} />
            <Text style={[styles.countText, { color: behind > 0 ? palette.ink : palette.muted }]}>{behind}</Text>
          </View>
        </View>
      </View>

      {canMutate ? (
        <>
          <View style={styles.syncActionsRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Push branch${ahead > 0 ? `, ${ahead} ahead` : ""}`}
              disabled={busy || forceBlocked}
              onPress={() => void handlePush()}
              style={[
                styles.primarySyncBtn,
                {
                  backgroundColor: forceWithLease ? palette.warning : palette.accent,
                  opacity: busy || forceBlocked ? 0.5 : 1,
                },
              ]}
            >
              <ArrowUp size={14} color={palette.accentInk} />
              <Text style={[styles.primarySyncText, { color: palette.accentInk }]}>
                {forceWithLease ? "Force push" : "Push"}
                {ahead > 0 ? ` (${ahead})` : ""}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Pull branch${behind > 0 ? `, ${behind} behind` : ""}`}
              disabled={busy}
              onPress={() => void handlePull()}
              style={[
                styles.syncBtn,
                { backgroundColor: palette.raised, borderColor: palette.border, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <ArrowDown size={14} color={palette.ink} />
              <Text style={[styles.syncBtnText, { color: palette.ink }]}>
                Pull{behind > 0 ? ` (${behind})` : ""}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Fetch remote"
              disabled={busy}
              onPress={() => void handleFetch()}
              style={[
                styles.syncBtn,
                { backgroundColor: palette.raised, borderColor: palette.border, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <RefreshCw size={13} color={palette.ink} />
              <Text style={[styles.syncBtnText, { color: palette.ink }]}>Fetch</Text>
            </Pressable>
          </View>

          <View style={styles.secondaryRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Toggle force with lease"
              accessibilityState={{ selected: forceWithLease }}
              onPress={() => setForceWithLease((v) => !v)}
              style={[
                styles.chipBtn,
                {
                  backgroundColor: forceWithLease ? tint(palette.warning, "24") : palette.raised,
                  borderColor: forceWithLease ? palette.warning : palette.border,
                },
              ]}
            >
              <Text style={[styles.chipText, { color: forceWithLease ? palette.warning : palette.muted }]}>
                --force-with-lease
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Switch branch"
              onPress={() => setPanel((p) => (p === "switch" ? null : "switch"))}
              style={[
                styles.chipBtn,
                {
                  backgroundColor: panel === "switch" ? palette.selected : palette.raised,
                  borderColor: palette.border,
                },
              ]}
            >
              <GitBranch size={12} color={palette.ink} />
              <Text style={[styles.chipText, { color: palette.ink }]}>Switch</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Rename branch"
              onPress={() => {
                setRenameInput(branch ?? "");
                setPanel((p) => (p === "rename" ? null : "rename"));
              }}
              style={[
                styles.chipBtn,
                {
                  backgroundColor: panel === "rename" ? palette.selected : palette.raised,
                  borderColor: palette.border,
                },
              ]}
            >
              <Pencil size={12} color={palette.ink} />
              <Text style={[styles.chipText, { color: palette.ink }]}>Rename</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Discard changes"
              onPress={() => setPanel((p) => (p === "discard" ? null : "discard"))}
              style={[
                styles.chipBtn,
                {
                  backgroundColor: panel === "discard" ? tint(palette.danger, "24") : palette.raised,
                  borderColor: panel === "discard" ? palette.danger : palette.border,
                },
              ]}
            >
              <Trash2 size={12} color={dirty ? palette.danger : palette.muted} />
              <Text style={[styles.chipText, { color: dirty ? palette.danger : palette.muted }]}>Discard</Text>
            </Pressable>
          </View>

          {forceBlocked ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.warningBox,
                { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "55") },
              ]}
            >
              <AlertTriangle size={14} color={palette.danger} />
              <Text style={[styles.warningText, { color: palette.danger }]}>
                {PROTECTED_BRANCH_FORCE_PUSH_MESSAGE}
              </Text>
            </View>
          ) : null}

          {panel === "switch" ? (
            <View style={[styles.subPanel, { backgroundColor: palette.page, borderColor: palette.border }]}>
              <Text style={[styles.subPanelLabel, { color: palette.muted }]}>SWITCH OR CREATE BRANCH</Text>
              <View style={styles.inputRow}>
                <TextInput
                  accessibilityLabel="Branch name to checkout"
                  value={branchInput}
                  onChangeText={setBranchInput}
                  placeholder="Branch name…"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.input, { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink }]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={createNewBranch ? "Create and checkout branch" : "Checkout branch"}
                  disabled={busy || !branchInput.trim()}
                  onPress={() => void handleCheckout(branchInput, createNewBranch)}
                  style={[
                    styles.applyBtn,
                    { backgroundColor: palette.accent, opacity: busy || !branchInput.trim() ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[styles.applyBtnText, { color: palette.accentInk }]}>
                    {createNewBranch ? "Create" : "Switch"}
                  </Text>
                </Pressable>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Create new branch toggle"
                accessibilityState={{ selected: createNewBranch }}
                onPress={() => setCreateNewBranch((v) => !v)}
                style={styles.toggleLine}
              >
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: createNewBranch ? palette.accent : palette.border,
                      backgroundColor: createNewBranch ? palette.accent : "transparent",
                    },
                  ]}
                >
                  {createNewBranch ? <Check size={11} color={palette.accentInk} /> : null}
                </View>
                <Text style={[styles.toggleLineText, { color: palette.muted }]}>Create as new branch (-b)</Text>
              </Pressable>
              {branches.length > 0 ? (
                <View style={styles.branchList}>
                  {branches.slice(0, 6).map((item) => (
                    <Pressable
                      key={`${item.remote ? "r:" : "l:"}${item.name}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Checkout ${item.name}`}
                      disabled={busy || item.name === branch}
                      onPress={() => void handleCheckout(item.name, false)}
                      style={[
                        styles.branchOption,
                        {
                          backgroundColor: item.name === branch ? palette.selected : palette.card,
                          borderColor: palette.border,
                        },
                      ]}
                    >
                      <Text numberOfLines={1} style={[styles.branchOptionText, { color: palette.ink }]}>
                        {item.name}
                      </Text>
                      {item.name === branch ? <Check size={13} color={palette.accent} /> : null}
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}

          {panel === "rename" ? (
            <View style={[styles.subPanel, { backgroundColor: palette.page, borderColor: palette.border }]}>
              <Text style={[styles.subPanelLabel, { color: palette.muted }]}>RENAME CURRENT BRANCH</Text>
              <View style={styles.inputRow}>
                <TextInput
                  accessibilityLabel="New branch name"
                  value={renameInput}
                  onChangeText={setRenameInput}
                  placeholder="New branch name…"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.input, { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink }]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Save branch name"
                  disabled={busy || !renameInput.trim() || renameInput.trim() === branch}
                  onPress={() => void handleRename()}
                  style={[
                    styles.applyBtn,
                    {
                      backgroundColor: palette.accent,
                      opacity: busy || !renameInput.trim() || renameInput.trim() === branch ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.applyBtnText, { color: palette.accentInk }]}>Rename</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {panel === "discard" ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.subPanel,
                { backgroundColor: tint(palette.danger, "1c"), borderColor: tint(palette.danger, "55") },
              ]}
            >
              <Text style={[styles.discardTitle, { color: palette.danger }]}>Discard all local changes?</Text>
              <Text style={[styles.discardBody, { color: palette.ink }]}>
                Reverts modified files and removes untracked files in this repository. This cannot be undone.
              </Text>
              <View style={styles.inputRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel discard changes"
                  onPress={() => setPanel(null)}
                  style={[styles.syncBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  <Text style={[styles.syncBtnText, { color: palette.ink }]}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Confirm discard changes"
                  disabled={busy}
                  onPress={() => void handleDiscard()}
                  style={[styles.dangerConfirmBtn, { backgroundColor: palette.danger, opacity: busy ? 0.6 : 1 }]}
                >
                  <Trash2 size={13} color="#ffffff" />
                  <Text style={styles.dangerConfirmText}>Discard all</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </>
      ) : (
        <View style={[styles.viewerBar, { backgroundColor: palette.raised, borderColor: palette.border }]}>
          <Lock size={13} color={palette.muted} />
          <Text style={[styles.viewerText, { color: palette.muted }]}>
            Viewer device · Push, Pull, Fetch, Switch, Rename &amp; Discard require Driver scope.
          </Text>
        </View>
      )}

      {statusMessage ? (
        <Text style={[styles.statusNote, { color: palette.success }]}>{statusMessage}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 13,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  branchGroup: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  branchName: {
    fontSize: 13.5,
    fontWeight: "600",
    fontFamily: MONO_FONT,
    flexShrink: 1,
  },
  protectedBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
  },
  protectedText: {
    fontSize: 10,
    fontWeight: "600",
  },
  countsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  countPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 999,
  },
  countText: {
    fontSize: 11.5,
    fontWeight: "600",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
  },
  syncActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  primarySyncBtn: {
    flex: 1.2,
    minHeight: 38,
    paddingHorizontal: 10,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  primarySyncText: {
    fontSize: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  syncBtn: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  syncBtnText: {
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  secondaryRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  warningBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  warningText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "500",
  },
  subPanel: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
  },
  subPanelLabel: {
    fontSize: 10.5,
    fontWeight: "700",
    letterSpacing: 0.6,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  input: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: MONO_FONT,
    fontSize: 12.5,
  },
  applyBtn: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  applyBtnText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  toggleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  checkbox: {
    width: 17,
    height: 17,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  toggleLineText: {
    fontSize: 12,
  },
  branchList: {
    gap: 5,
  },
  branchOption: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  branchOptionText: {
    fontSize: 12,
    fontFamily: MONO_FONT,
    flex: 1,
  },
  discardTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  discardBody: {
    fontSize: 12,
    lineHeight: 17,
  },
  dangerConfirmBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  dangerConfirmText: {
    color: "#ffffff",
    fontSize: 12.5,
    fontWeight: "600",
  },
  viewerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  viewerText: {
    flex: 1,
    fontSize: 11.5,
    lineHeight: 16,
  },
  statusNote: {
    fontSize: 11.5,
    fontWeight: "500",
  },
});
