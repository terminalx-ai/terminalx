import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, GitBranch, GitCommitVertical, GitPullRequest, Search, X } from "lucide-react-native";
import type { ProjectBranchOption, ProjectOpenPrOption } from "@mobile/data/host-api";
import type { StartTarget } from "@mobile/data/new-session";
import { keyboardAvoidingBehavior } from "../keyboard";
import { useTheme } from "../theme";
import { paletteTint } from "./tint";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export type StartTargetTab = "baseRef" | "branch" | "pr";

export interface BranchPrPickerSheetProps {
  visible: boolean;
  projectName: string;
  defaultBranch?: string | null;
  branches: readonly ProjectBranchOption[];
  openPrs: readonly ProjectOpenPrOption[];
  selected: StartTarget;
  initialTab?: StartTargetTab;
  loading?: boolean;
  onSelect(target: StartTarget): void;
  onClose(): void;
}

function defaultTabFor(selected: StartTarget, initialTab?: StartTargetTab): StartTargetTab {
  if (initialTab) return initialTab;
  if (selected.kind === "pr") return "pr";
  if (selected.kind === "branch") return "branch";
  return "baseRef";
}

/**
 * Modal sheet for picking a Git starting point for a new worktree session:
 * - `Base ref`: new worktree branched from default or chosen base ref
 * - `Branch`: check out an existing local/remote branch
 * - `Checkout PR`: check out an open PR from the list or by PR #number
 * Matches approved Superdesign 29.04.
 */
export function BranchPrPickerSheet({
  visible,
  projectName,
  defaultBranch,
  branches,
  openPrs,
  selected,
  initialTab,
  loading = false,
  onSelect,
  onClose,
}: BranchPrPickerSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<StartTargetTab>(() => defaultTabFor(selected, initialTab));
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (visible) {
      setTab(defaultTabFor(selected, initialTab));
      setQuery("");
    }
  }, [initialTab, selected, visible]);

  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();

  const filteredBranches = useMemo(() => {
    if (!lower) return branches;
    return branches.filter(
      (b) => b.name.toLowerCase().includes(lower) || (b.author ?? "").toLowerCase().includes(lower),
    );
  }, [branches, lower]);

  const filteredPrs = useMemo(() => {
    if (!lower) return openPrs;
    const stripped = lower.replace(/^#/, "");
    return openPrs.filter(
      (pr) =>
        String(pr.number).includes(stripped) ||
        pr.title.toLowerCase().includes(lower) ||
        pr.head.toLowerCase().includes(lower) ||
        pr.author.toLowerCase().includes(lower),
    );
  }, [openPrs, lower]);

  if (!visible) return null;

  const parsedPrNumber = (() => {
    const match = trimmed.match(/^#?(\d+)$/);
    if (!match) return null;
    const num = Number(match[1]);
    return Number.isInteger(num) && num > 0 ? num : null;
  })();

  const choose = (target: StartTarget) => {
    onSelect(target);
    onClose();
  };

  const tabs: { id: StartTargetTab; label: string }[] = [
    { id: "baseRef", label: "Base ref" },
    { id: "branch", label: "Branch" },
    { id: "pr", label: "Checkout PR" },
  ];

  const placeholder =
    tab === "baseRef"
      ? "Filter refs or type a base ref…"
      : tab === "branch"
        ? "Filter branches or type a branch name…"
        : "Filter open PRs or enter #number…";

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()} style={styles.overlay}>
        <Pressable
          testID="branch-pr-picker-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close git starting point picker"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          testID="branch-pr-picker-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            { backgroundColor: palette.card, borderColor: palette.border, paddingBottom: insets.bottom + 16 },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />
          <View style={styles.header}>
            <View style={styles.headerCopy}>
              <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
                Git Starting Point
              </Text>
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {projectName}
                {defaultBranch ? ` · base: ${defaultBranch}` : ""}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.muted} />
            </Pressable>
          </View>

          {/* 3-way Segmented Control */}
          <View accessibilityRole="tablist" style={[styles.segments, { backgroundColor: palette.raised }]}>
            {tabs.map((item) => {
              const active = tab === item.id;
              return (
                <Pressable
                  key={item.id}
                  testID={`start-target-tab-${item.id}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={item.label}
                  onPress={() => {
                    setTab(item.id);
                    setQuery("");
                  }}
                  style={[styles.segment, active ? { backgroundColor: palette.card } : null]}
                >
                  {item.id === "baseRef" ? (
                    <GitCommitVertical size={13} color={active ? palette.accent : palette.muted} />
                  ) : item.id === "branch" ? (
                    <GitBranch size={13} color={active ? palette.accent : palette.muted} />
                  ) : (
                    <GitPullRequest size={13} color={active ? palette.accent : palette.muted} />
                  )}
                  <Text
                    numberOfLines={1}
                    style={[styles.segmentText, { color: active ? palette.ink : palette.muted }]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Filter / Custom Entry */}
          <View style={[styles.searchBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <Search size={14} color={palette.faint} />
            <TextInput
              accessibilityLabel="Filter git starting points"
              value={query}
              onChangeText={setQuery}
              placeholder={placeholder}
              placeholderTextColor={palette.faint}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.searchInput, { color: palette.ink }]}
            />
            {query ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Clear filter" onPress={() => setQuery("")}>
                <X size={14} color={palette.muted} />
              </Pressable>
            ) : null}
          </View>

          {/* Options List */}
          <ScrollView style={styles.list} contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled">
            {loading ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator color={palette.accent} />
                <Text style={[styles.emptyText, { color: palette.muted }]}>Loading branches and pull requests…</Text>
              </View>
            ) : null}

            {tab === "baseRef" ? (
              <>
                <Pressable
                  testID="start-target-default"
                  accessibilityRole="button"
                  accessibilityLabel="Default branch"
                  accessibilityState={{ selected: selected.kind === "default" }}
                  onPress={() => choose({ kind: "default" })}
                  style={[
                    styles.optionRow,
                    { backgroundColor: selected.kind === "default" ? palette.selected : palette.raised },
                  ]}
                >
                  <GitCommitVertical size={16} color={palette.accent} />
                  <View style={styles.optionCopy}>
                    <Text numberOfLines={1} style={[styles.optionTitle, { color: palette.ink }]}>
                      Default ({defaultBranch || "default branch"})
                    </Text>
                    <Text numberOfLines={1} style={[styles.optionDetail, { color: palette.muted }]}>
                      New worktree from project default ref
                    </Text>
                  </View>
                  {selected.kind === "default" ? <Check size={16} color={palette.accent} /> : null}
                </Pressable>

                {trimmed && !filteredBranches.some((b) => b.name === trimmed) ? (
                  <Pressable
                    testID="start-target-custom-baseRef"
                    accessibilityRole="button"
                    accessibilityLabel={`Use base ref ${trimmed}`}
                    onPress={() => choose({ kind: "baseRef", baseRef: trimmed })}
                    style={[styles.optionRow, { backgroundColor: palette.raised }]}
                  >
                    <GitCommitVertical size={16} color={palette.info} />
                    <View style={styles.optionCopy}>
                      <Text numberOfLines={1} style={[styles.optionTitle, styles.mono, { color: palette.ink }]}>
                        {trimmed}
                      </Text>
                      <Text numberOfLines={1} style={[styles.optionDetail, { color: palette.muted }]}>
                        Use custom base ref
                      </Text>
                    </View>
                  </Pressable>
                ) : null}

                {filteredBranches.map((branch) => {
                  const isSelected = selected.kind === "baseRef" && selected.baseRef === branch.name;
                  return (
                    <Pressable
                      key={`base:${branch.name}`}
                      testID={`base-ref-option-${branch.name}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Base ref ${branch.name}`}
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => choose({ kind: "baseRef", baseRef: branch.name })}
                      style={[
                        styles.optionRow,
                        { backgroundColor: isSelected ? palette.selected : palette.raised },
                      ]}
                    >
                      <GitCommitVertical size={16} color={branch.current ? palette.success : palette.muted} />
                      <View style={styles.optionCopy}>
                        <Text numberOfLines={1} style={[styles.optionTitle, styles.mono, { color: palette.ink }]}>
                          {branch.name}
                        </Text>
                        <Text numberOfLines={1} style={[styles.optionDetail, { color: palette.faint }]}>
                          {[branch.current ? "current" : branch.remote ? "remote" : "local", branch.author]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </View>
                      {isSelected ? <Check size={16} color={palette.accent} /> : null}
                    </Pressable>
                  );
                })}
              </>
            ) : null}

            {tab === "branch" ? (
              <>
                {trimmed && !filteredBranches.some((b) => b.name === trimmed) ? (
                  <Pressable
                    testID="start-target-custom-branch"
                    accessibilityRole="button"
                    accessibilityLabel={`Check out branch ${trimmed}`}
                    onPress={() => choose({ kind: "branch", checkoutBranch: trimmed })}
                    style={[styles.optionRow, { backgroundColor: palette.raised }]}
                  >
                    <GitBranch size={16} color={palette.info} />
                    <View style={styles.optionCopy}>
                      <Text numberOfLines={1} style={[styles.optionTitle, styles.mono, { color: palette.ink }]}>
                        {trimmed}
                      </Text>
                      <Text numberOfLines={1} style={[styles.optionDetail, { color: palette.muted }]}>
                        Check out branch by name
                      </Text>
                    </View>
                  </Pressable>
                ) : null}

                {filteredBranches.length === 0 && !trimmed && !loading ? (
                  <Text style={[styles.emptyText, { color: palette.muted }]}>
                    No branches listed yet. Type a branch name above to check it out.
                  </Text>
                ) : null}

                {filteredBranches.map((branch) => {
                  const isSelected = selected.kind === "branch" && selected.checkoutBranch === branch.name;
                  return (
                    <Pressable
                      key={`branch:${branch.name}`}
                      testID={`branch-option-${branch.name}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Existing branch ${branch.name}`}
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => choose({ kind: "branch", checkoutBranch: branch.name })}
                      style={[
                        styles.optionRow,
                        { backgroundColor: isSelected ? palette.selected : palette.raised },
                      ]}
                    >
                      <GitBranch size={16} color={branch.current ? palette.success : palette.info} />
                      <View style={styles.optionCopy}>
                        <Text numberOfLines={1} style={[styles.optionTitle, styles.mono, { color: palette.ink }]}>
                          {branch.name}
                        </Text>
                        <Text numberOfLines={1} style={[styles.optionDetail, { color: palette.faint }]}>
                          {[branch.current ? "current" : branch.remote ? "remote" : "local", branch.author]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </View>
                      {isSelected ? <Check size={16} color={palette.accent} /> : null}
                    </Pressable>
                  );
                })}
              </>
            ) : null}

            {tab === "pr" ? (
              <>
                {parsedPrNumber && !filteredPrs.some((pr) => pr.number === parsedPrNumber) ? (
                  <Pressable
                    testID="start-target-custom-pr"
                    accessibilityRole="button"
                    accessibilityLabel={`Check out PR #${parsedPrNumber}`}
                    onPress={() => choose({ kind: "pr", checkoutPr: parsedPrNumber })}
                    style={[styles.optionRow, { backgroundColor: palette.raised }]}
                  >
                    <GitPullRequest size={16} color={palette.success} />
                    <View style={styles.optionCopy}>
                      <Text numberOfLines={1} style={[styles.optionTitle, { color: palette.ink }]}>
                        Check out PR #{parsedPrNumber}
                      </Text>
                      <Text numberOfLines={1} style={[styles.optionDetail, { color: palette.muted }]}>
                        Fetch pull request by number
                      </Text>
                    </View>
                  </Pressable>
                ) : null}

                {filteredPrs.length === 0 && !parsedPrNumber && !loading ? (
                  <Text style={[styles.emptyText, { color: palette.muted }]}>
                    No open pull requests found. Enter a PR number above (e.g. #1422).
                  </Text>
                ) : null}

                {filteredPrs.map((pr) => {
                  const isSelected = selected.kind === "pr" && selected.checkoutPr === pr.number;
                  return (
                    <Pressable
                      key={`pr:${pr.number}`}
                      testID={`pr-option-${pr.number}`}
                      accessibilityRole="button"
                      accessibilityLabel={`PR #${pr.number} ${pr.title}`}
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => choose({ kind: "pr", checkoutPr: pr.number })}
                      style={[
                        styles.optionRow,
                        { backgroundColor: isSelected ? palette.selected : palette.raised },
                      ]}
                    >
                      <GitPullRequest size={16} color={pr.isDraft ? palette.muted : palette.success} />
                      <View style={styles.optionCopy}>
                        <View style={styles.prTitleLine}>
                          <Text numberOfLines={1} style={[styles.optionTitle, { color: palette.ink }]}>
                            #{pr.number} · {pr.title}
                          </Text>
                          {pr.isDraft ? (
                            <View style={[styles.draftPill, { backgroundColor: paletteTint(palette.muted, "24") ?? palette.card }]}>
                              <Text style={[styles.draftText, { color: palette.muted }]}>Draft</Text>
                            </View>
                          ) : null}
                        </View>
                        <Text numberOfLines={1} style={[styles.optionDetail, styles.mono, { color: palette.faint }]}>
                          {[pr.author, pr.headLabel || pr.head].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                      {isSelected ? <Check size={16} color={palette.accent} /> : null}
                    </Pressable>
                  );
                })}
              </>
            ) : null}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "#00000099",
  },
  sheet: {
    maxHeight: "84%",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 12,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    alignSelf: "center",
    opacity: 0.55,
  },
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 2,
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
  subtitle: {
    fontSize: 12.5,
    fontFamily: MONO,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  segments: {
    flexDirection: "row",
    padding: 4,
    borderRadius: 12,
    gap: 4,
  },
  segment: {
    flex: 1,
    minHeight: 36,
    borderRadius: 9,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  segmentText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  searchBox: {
    minHeight: 40,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 8,
  },
  list: {
    flexGrow: 0,
  },
  listContent: {
    gap: 6,
    paddingBottom: 6,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 6,
  },
  emptyText: {
    fontSize: 13,
    lineHeight: 18,
    paddingVertical: 10,
    paddingHorizontal: 6,
  },
  optionRow: {
    minHeight: 50,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  prTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  optionTitle: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 19,
  },
  optionDetail: {
    fontSize: 12,
    lineHeight: 16,
  },
  mono: {
    fontFamily: MONO,
  },
  draftPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 5,
  },
  draftText: {
    fontSize: 10.5,
    fontWeight: "600",
  },
});
