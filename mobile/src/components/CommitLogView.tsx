/**
 * Branch vs Base summary card & Commit Log list (`git.log` + `git.changesBetween`,
 * PRO-627 / Superdesign 27.03).
 */
import { useCallback, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from "react-native";
import { ChevronDown, ChevronRight, FileDiff, GitCommitHorizontal, GitCompare } from "lucide-react-native";
import type {
  RemoteChangedFile,
  RemoteCommit,
  RemoteGit,
  RemoteGitBranchBase,
  RemoteGitBranchDiffSize,
} from "@terminalx/portable/workspaceGit";
import { EMPTY_TREE_SHA } from "../data/use-repo-changes";
import { formatWorkspaceRpcError } from "../data/workspace-rpc";
import { useTheme } from "../ui/theme";
import { MONO_FONT } from "./CodeView";
import { diffTones } from "./DiffViewer";
import { isImagePath } from "./ImageDiffView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

export function formatRelativeTime(isoOrMs: string | number): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return "";
  const deltaSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (deltaSec < 60) return "Just now";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

function statusLetter(status: RemoteChangedFile["status"]): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    default:
      return "M";
  }
}

export interface BranchSummaryCardProps {
  baseName: string;
  currentBranch?: string | null;
  branchBase?: RemoteGitBranchBase | null;
  branchDiffSize?: RemoteGitBranchDiffSize | null;
  aheadCount?: number | null;
  fileCount?: number | null;
  additions?: number;
  deletions?: number;
}

export function BranchSummaryCard({
  baseName,
  currentBranch,
  branchBase,
  branchDiffSize,
  aheadCount,
  fileCount,
  additions,
  deletions,
}: BranchSummaryCardProps) {
  const { palette, name: themeName } = useTheme();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const commitsAhead = branchBase?.aheadOfBase ?? aheadCount ?? null;
  const totalAdd = branchDiffSize?.additions ?? additions ?? null;
  const totalDel = branchDiffSize?.deletions ?? deletions ?? null;

  const heading =
    commitsAhead !== null
      ? `${commitsAhead} commit${commitsAhead === 1 ? "" : "s"} ahead of ${baseName}`
      : `Comparing ${currentBranch || "HEAD"} against ${baseName}`;

  const rangeLabel = `${baseName}…${currentBranch || "HEAD"}${
    typeof fileCount === "number" ? ` · ${fileCount} file${fileCount === 1 ? "" : "s"} changed` : ""
  }`;

  return (
    <View style={[styles.summaryCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
      <View style={styles.summaryLeft}>
        <GitCompare size={16} color={palette.info} />
        <View style={styles.summaryTextWrap}>
          <Text numberOfLines={1} style={[styles.summaryTitle, { color: palette.ink }]}>
            {heading}
          </Text>
          <Text numberOfLines={1} style={[styles.summarySubtitle, { color: palette.muted }]}>
            {rangeLabel}
          </Text>
        </View>
      </View>
      {totalAdd !== null || totalDel !== null ? (
        <View style={styles.statBadges}>
          <Text style={[styles.statPill, { backgroundColor: tones.add.row, color: tones.add.fg }]}>
            +{totalAdd ?? 0}
          </Text>
          <Text style={[styles.statPill, { backgroundColor: tones.del.row, color: tones.del.fg }]}>
            -{totalDel ?? 0}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export interface CommitLogViewProps {
  commits: readonly RemoteCommit[];
  loading: boolean;
  repo: string;
  baseName: string;
  currentBranch?: string | null;
  branchBase?: RemoteGitBranchBase | null;
  branchDiffSize?: RemoteGitBranchDiffSize | null;
  git?: RemoteGit | null;
  transport?: () => "direct" | "relay" | null;
  canLoadMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?(): void;
  onInspectCommit(commit: RemoteCommit, filePath?: string): void;
}

interface ExpandedCommitState {
  loading: boolean;
  files: RemoteChangedFile[];
  error: string | null;
}

export function CommitLogView({
  commits,
  loading,
  repo,
  baseName,
  currentBranch,
  branchBase,
  branchDiffSize,
  git,
  transport,
  canLoadMore = false,
  loadingMore = false,
  onLoadMore,
  onInspectCommit,
}: CommitLogViewProps) {
  const { palette, name: themeName } = useTheme();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const [expandedSha, setExpandedSha] = useState<string | null>(null);
  const [commitFiles, setCommitFiles] = useState<Record<string, ExpandedCommitState>>({});

  const repoLabel = repo === "." ? "root" : repo.endsWith("/") ? repo : `${repo}/`;

  const toggleCommit = useCallback(
    async (commit: RemoteCommit) => {
      if (expandedSha === commit.sha) {
        setExpandedSha(null);
        return;
      }
      setExpandedSha(commit.sha);
      if (commitFiles[commit.sha] && !commitFiles[commit.sha].error) return;
      if (!git) return;

      setCommitFiles((prev) => ({
        ...prev,
        [commit.sha]: { loading: true, files: [], error: null },
      }));

      try {
        let parentTree = EMPTY_TREE_SHA;
        if (commit.parent) {
          const localParent = commits.find((item) => item.sha === commit.parent);
          if (localParent?.tree) {
            parentTree = localParent.tree;
          } else {
            const fetched = await git.log(1, commit.parent).catch(() => []);
            parentTree = fetched[0]?.tree ?? EMPTY_TREE_SHA;
          }
        }
        const between = await git.changesBetween(parentTree, commit.tree);
        setCommitFiles((prev) => ({
          ...prev,
          [commit.sha]: { loading: false, files: between.files, error: null },
        }));
      } catch (cause: unknown) {
        const formatted = formatWorkspaceRpcError(cause, { transport: transport?.() ?? null });
        setCommitFiles((prev) => ({
          ...prev,
          [commit.sha]: { loading: false, files: [], error: formatted.message },
        }));
      }
    },
    [expandedSha, commitFiles, git, commits, transport],
  );

  return (
    <ScrollView
      accessibilityLabel="Commit history"
      contentContainerStyle={styles.content}
      style={styles.scroll}
    >
      {branchBase || branchDiffSize ? (
        <BranchSummaryCard
          baseName={baseName}
          currentBranch={currentBranch}
          branchBase={branchBase}
          branchDiffSize={branchDiffSize}
        />
      ) : null}

      <View style={styles.sectionHeader}>
        <Text style={[styles.sectionEyebrow, { color: palette.muted }]}>COMMIT HISTORY</Text>
        <Text style={[styles.repoMono, { color: palette.faint }]}>{repoLabel}</Text>
      </View>

      {loading && commits.length === 0 ? (
        <View style={styles.stateBox}>
          <Text style={[styles.stateText, { color: palette.muted }]}>Loading commits…</Text>
        </View>
      ) : commits.length === 0 ? (
        <View style={styles.stateBox}>
          <GitCommitHorizontal size={22} color={palette.muted} />
          <Text style={[styles.stateText, { color: palette.muted }]}>No commits found in this repository.</Text>
        </View>
      ) : (
        <View style={styles.list}>
          {commits.map((commit) => {
            const isExpanded = expandedSha === commit.sha;
            const details = commitFiles[commit.sha];
            const totalAdd = details?.files.reduce((sum, f) => sum + f.additions, 0) ?? 0;
            const totalDel = details?.files.reduce((sum, f) => sum + f.deletions, 0) ?? 0;
            const relative = formatRelativeTime(commit.date);

            return (
              <View
                key={commit.sha}
                style={[
                  styles.commitCard,
                  {
                    backgroundColor: palette.card,
                    borderColor: isExpanded ? tint(palette.accent, "66") ?? palette.accent : palette.border,
                  },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Commit ${commit.shortSha} ${commit.subject}`}
                  accessibilityState={{ expanded: isExpanded }}
                  onPress={() => void toggleCommit(commit)}
                  style={styles.commitHeaderPress}
                >
                  <View style={styles.commitTopRow}>
                    <View style={styles.commitMetaLeft}>
                      <View style={[styles.shaPill, { backgroundColor: palette.raised }]}>
                        <Text style={[styles.shaText, { color: palette.accent }]}>{commit.shortSha}</Text>
                      </View>
                      <Text numberOfLines={1} style={[styles.authorMeta, { color: palette.muted }]}>
                        {commit.author}
                        {relative ? ` · ${relative}` : ""}
                      </Text>
                    </View>
                    {isExpanded ? (
                      <ChevronDown size={16} color={palette.faint} />
                    ) : (
                      <ChevronRight size={16} color={palette.faint} />
                    )}
                  </View>

                  <Text style={[styles.commitSubject, { color: palette.ink }]}>{commit.subject}</Text>

                  {details && !details.loading && !details.error ? (
                    <View style={styles.commitStatsRow}>
                      <Text style={[styles.commitFileCount, { color: palette.muted }]}>
                        {details.files.length} file{details.files.length === 1 ? "" : "s"}
                      </Text>
                      <Text style={[styles.statPill, { backgroundColor: tones.add.row, color: tones.add.fg }]}>
                        +{totalAdd}
                      </Text>
                      <Text style={[styles.statPill, { backgroundColor: tones.del.row, color: tones.del.fg }]}>
                        -{totalDel}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>

                {isExpanded ? (
                  <View style={[styles.expandedBody, { borderTopColor: palette.border }]}>
                    {details?.loading ? (
                      <Text style={[styles.detailState, { color: palette.muted }]}>Loading changed files…</Text>
                    ) : details?.error ? (
                      <Text accessibilityRole="alert" style={[styles.detailState, { color: palette.danger }]}>
                        {details.error}
                      </Text>
                    ) : details && details.files.length === 0 ? (
                      <Text style={[styles.detailState, { color: palette.muted }]}>No file changes in this commit.</Text>
                    ) : (
                      <>
                        {(details?.files ?? []).map((file) => {
                          const isImg = isImagePath(file.path);
                          return (
                            <Pressable
                              key={file.path}
                              accessibilityRole="button"
                              accessibilityLabel={`Inspect ${file.path} in commit ${commit.shortSha}`}
                              onPress={() => onInspectCommit(commit, file.path)}
                              style={styles.commitFileRow}
                            >
                              <Text numberOfLines={1} style={[styles.commitFilePath, { color: palette.ink }]}>
                                {statusLetter(file.status)}  {file.path}
                              </Text>
                              {isImg ? (
                                <View style={[styles.imageTag, { backgroundColor: tint(palette.warning, "26") }]}>
                                  <Text style={[styles.imageTagText, { color: palette.warning }]}>Image</Text>
                                </View>
                              ) : (
                                <Text style={styles.commitFileStats}>
                                  <Text style={{ color: tones.add.fg }}>+{file.additions} </Text>
                                  <Text style={{ color: tones.del.fg }}>-{file.deletions}</Text>
                                </Text>
                              )}
                            </Pressable>
                          );
                        })}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Inspect commit diff ${commit.shortSha}`}
                          onPress={() => onInspectCommit(commit)}
                          style={[styles.inspectButton, { backgroundColor: palette.selected }]}
                        >
                          <FileDiff size={14} color={palette.ink} />
                          <Text style={[styles.inspectButtonText, { color: palette.ink }]}>
                            Inspect commit diff
                          </Text>
                        </Pressable>
                      </>
                    )}
                  </View>
                ) : null}
              </View>
            );
          })}

          {canLoadMore && onLoadMore ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Load more commits"
              disabled={loadingMore}
              onPress={onLoadMore}
              style={[
                styles.loadMoreButton,
                { backgroundColor: palette.card, borderColor: palette.border, opacity: loadingMore ? 0.5 : 1 },
              ]}
            >
              <Text style={[styles.loadMoreText, { color: palette.ink }]}>
                {loadingMore ? "Loading more…" : "Load more commits"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  summaryCard: {
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  summaryLeft: { flexDirection: "row", alignItems: "center", gap: 9, flex: 1, minWidth: 0 },
  summaryTextWrap: { flex: 1, minWidth: 0 },
  summaryTitle: { fontSize: 13, fontWeight: "600" },
  summarySubtitle: { fontSize: 11.5, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"], marginTop: 1 },
  statBadges: { flexDirection: "row", alignItems: "center", gap: 5 },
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
  sectionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4 },
  sectionEyebrow: { fontSize: 11.5, fontWeight: "600", letterSpacing: 0.7 },
  repoMono: { fontSize: 11.5, fontFamily: MONO_FONT },
  list: { gap: 10 },
  commitCard: { borderRadius: 16, borderWidth: 1, overflow: "hidden" },
  commitHeaderPress: { padding: 14, gap: 6 },
  commitTopRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  commitMetaLeft: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 },
  shaPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6 },
  shaText: { fontSize: 11.5, fontFamily: MONO_FONT, fontWeight: "600" },
  authorMeta: { fontSize: 12, flexShrink: 1 },
  commitSubject: { fontSize: 14, fontWeight: "600", lineHeight: 20 },
  commitStatsRow: { flexDirection: "row", alignItems: "center", gap: 7, marginTop: 2 },
  commitFileCount: { fontSize: 11.5, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  expandedBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  detailState: { fontSize: 12.5 },
  commitFileRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingVertical: 3,
  },
  commitFilePath: { flex: 1, fontSize: 12, fontFamily: MONO_FONT },
  commitFileStats: { fontSize: 11.5, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  imageTag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  imageTagText: { fontSize: 11, fontWeight: "600" },
  inspectButton: {
    marginTop: 4,
    minHeight: 38,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
  },
  inspectButtonText: { fontSize: 13, fontWeight: "600" },
  loadMoreButton: {
    minHeight: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  loadMoreText: { fontSize: 13, fontWeight: "600" },
  stateBox: { padding: 24, alignItems: "center", gap: 8 },
  stateText: { fontSize: 14, textAlign: "center" },
});
