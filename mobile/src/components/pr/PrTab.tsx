/**
 * PRO-634: Branch / PR Tab (Superdesign 34.01).
 *
 * Combines GitSyncBar, PR Summary Card (Draft/Open/Merged/Closed badges,
 * forge badge, reviewers, body, Driver CTAs, Autopilot toggle), live CI Checks
 * (`PrChecksList`), Graphite/GitHub Stack Card, Viewer read-only cue, and
 * launches `CheckLogModal`, `PrThreadsSheet`, `CreatePrSheet`, and `MergePrSheet`.
 */
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from "react-native";
import {
  CheckCircle2,
  GitMerge,
  GitPullRequest,
  Layers,
  Lock,
  MessageSquare,
  Zap,
} from "lucide-react-native";
import type { RemoteBranch } from "@terminalx/portable/workspaceGit";
import type { HostApi } from "../../data/host-api";
import type { PrCheck, PrReviewThread, PullRequest } from "../../data/phase2-types";
import {
  formatFixCheckErrorsPrompt,
  formatUnresolvedReviewThreadsPrompt,
  type PrSyncController,
} from "../../data/use-pr-sync";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";
import { diffTones } from "../DiffViewer";
import { CheckLogModal } from "./CheckLogModal";
import { CreatePrSheet } from "./CreatePrSheet";
import { GitSyncBar } from "./GitSyncBar";
import { MergePrSheet } from "./MergePrSheet";
import { PrChecksList } from "./PrChecksList";
import { PrThreadsSheet } from "./PrThreadsSheet";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function prStateBadge(
  pr: PullRequest,
  palette: ReturnType<typeof useTheme>["palette"],
  isLight: boolean,
): { label: string; color: string; bg: string | undefined } {
  const upper = pr.state.toUpperCase();
  if (upper === "MERGED") {
    const mergedColor = isLight ? "#6d28d9" : "#b48ef7";
    return { label: "Merged", color: mergedColor, bg: tint(mergedColor, "24") };
  }
  if (upper === "CLOSED") {
    return { label: "Closed", color: palette.danger, bg: tint(palette.danger, "24") };
  }
  if (pr.isDraft) {
    return { label: "Draft", color: palette.muted, bg: palette.raised };
  }
  return { label: "Open", color: palette.success, bg: tint(palette.success, "24") };
}

function forgeLabel(forge: string | undefined): string {
  if (forge === "gitlab") return "GitLab";
  if (forge === "github") return "GitHub";
  return "Git";
}

export interface PrTabProps {
  hostApi: HostApi | null;
  sessionId: string | null;
  activeTabId?: string | null;
  prSync: PrSyncController;
  branch: string | null;
  defaultBranch?: string | null;
  ahead?: number;
  behind?: number;
  dirty?: boolean;
  branches?: readonly RemoteBranch[];
  onSendToAgent?: (prompt: string) => void | Promise<void>;
  onGitMutated?: () => void;
}

export function PrTab({
  hostApi,
  sessionId,
  activeTabId,
  prSync,
  branch,
  defaultBranch = "main",
  ahead = 0,
  behind = 0,
  dirty = false,
  branches = [],
  onSendToAgent,
  onGitMutated,
}: PrTabProps) {
  const { palette, name: themeName } = useTheme();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const [inspectedCheck, setInspectedCheck] = useState<PrCheck | null>(null);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);

  const pr = prSync.pr;
  const effectiveBranch = prSync.info?.branch ?? branch;
  const checksList = prSync.checks?.checks ?? pr?.checks ?? [];
  const checksSummary = prSync.checks?.summary ?? null;
  const reviewers = prSync.conversation?.reviewers ?? [];
  const unresolvedCount =
    prSync.reviewThreads?.unresolvedCount ?? prSync.conversation?.unresolvedThreads ?? 0;

  const canSendPrompt = Boolean(prSync.canMutate && (onSendToAgent || activeTabId));

  const dispatchPrompt = async (prompt: string) => {
    if (!prompt.trim()) return;
    if (onSendToAgent) {
      await onSendToAgent(prompt);
      return;
    }
    if (hostApi && activeTabId) {
      await hostApi.sendSession(activeTabId, prompt);
    }
  };

  const handleAskAgentToFix = async (checkName?: string, logExcerpt?: string) => {
    if (!canSendPrompt) return;
    if (!onSendToAgent && activeTabId) {
      await prSync.askAgentToFixChecks(activeTabId, { checkName: checkName ?? null, logExcerpt: logExcerpt ?? null });
      return;
    }
    const failedChecks = checksList.filter((c) => {
      const s = c.state.toUpperCase();
      return s === "FAILURE" || s === "ERROR" || s === "FAILED" || s === "TIMED_OUT";
    });
    const prompt = formatFixCheckErrorsPrompt({
      prNumber: pr?.number ?? prSync.checks?.prNumber ?? null,
      prUrl: pr?.url ?? prSync.checks?.prUrl ?? null,
      checkName: checkName ?? null,
      failedChecks,
      logExcerpt: logExcerpt ?? null,
    });
    await dispatchPrompt(prompt);
  };

  const handleSendUnresolvedThreads = async (threads: readonly PrReviewThread[]) => {
    if (!canSendPrompt) return;
    if (!onSendToAgent && activeTabId) {
      await prSync.sendUnresolvedThreadsToAgent(activeTabId, threads);
      return;
    }
    const prompt = formatUnresolvedReviewThreadsPrompt({
      prNumber: pr?.number ?? null,
      prUrl: pr?.url ?? prSync.reviewThreads?.url ?? null,
      threads,
    });
    await dispatchPrompt(prompt);
  };

  const handleMarkReady = async () => {
    if (!pr) return;
    await prSync.markReady(pr.number, pr.url);
  };

  const handleToggleAutopilotQuick = async () => {
    if (!pr) return;
    await prSync.setAutopilot(pr.number, !pr.autoMergeEnabled, { url: pr.url });
  };

  const prBadge = pr ? prStateBadge(pr, palette, isLight) : null;
  const graphiteReady = prSync.stack?.graphite.status === "ready" ? prSync.stack.graphite.stack : null;
  const githubStack = prSync.stack?.github ?? null;

  return (
    <ScrollView
      accessibilityLabel="Branch and PR tab"
      contentContainerStyle={styles.content}
      style={styles.scroll}
    >
      {prSync.error ? (
        <View
          accessibilityRole="alert"
          style={[
            styles.errorBanner,
            { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "58") },
          ]}
        >
          <Text style={[styles.errorText, { color: palette.danger }]}>{prSync.error}</Text>
        </View>
      ) : null}

      <GitSyncBar
        branch={effectiveBranch}
        defaultBranch={defaultBranch}
        ahead={ahead}
        behind={behind}
        dirty={dirty}
        branches={branches}
        prSync={prSync}
        onSyncCompleted={onGitMutated}
      />

      {prSync.loading && !pr ? (
        <View style={[styles.card, styles.stateBox, { backgroundColor: palette.card, borderColor: palette.border }]}>
          <Text style={[styles.mutedText, { color: palette.muted }]}>Loading pull request status…</Text>
        </View>
      ) : pr && prBadge ? (
        <>
          <View
            accessibilityLabel={`Pull request #${pr.number}`}
            style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
          >
            <View style={styles.prTopRow}>
              <View style={styles.prBadgesRow}>
                <View style={[styles.statePill, { backgroundColor: prBadge.bg }]}>
                  <Text style={[styles.statePillText, { color: prBadge.color }]}>{prBadge.label}</Text>
                </View>
                <View style={[styles.forgePill, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <Text style={[styles.forgePillText, { color: palette.muted }]}>
                    {forgeLabel(prSync.info?.forge)} #{pr.number}
                  </Text>
                </View>
                {pr.autoMergeEnabled ? (
                  <View style={[styles.statePill, { backgroundColor: tint(palette.accent, "24") }]}>
                    <Zap size={11} color={palette.accent} />
                    <Text style={[styles.statePillText, { color: palette.accent }]}>Autopilot</Text>
                  </View>
                ) : null}
              </View>
              <View style={styles.diffCounts}>
                <Text style={[styles.statPill, { backgroundColor: tones.add.row, color: tones.add.fg }]}>
                  +{pr.additions}
                </Text>
                <Text style={[styles.statPill, { backgroundColor: tones.del.row, color: tones.del.fg }]}>
                  -{pr.deletions}
                </Text>
              </View>
            </View>

            <Text style={[styles.prTitle, { color: palette.ink }]}>{pr.title}</Text>

            <View style={[styles.branchFlow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <Text numberOfLines={1} style={[styles.branchFlowText, { color: palette.muted }]}>
                <Text style={{ color: palette.ink, fontWeight: "600" }}>{pr.base}</Text>
                {" ← "}
                <Text style={{ color: palette.accent, fontWeight: "600" }}>{pr.head}</Text>
              </Text>
              {pr.author ? (
                <Text style={[styles.authorText, { color: palette.faint }]}>by @{pr.author}</Text>
              ) : null}
            </View>

            {pr.body ? (
              <Text numberOfLines={4} style={[styles.prBody, { color: palette.muted }]}>
                {pr.body}
              </Text>
            ) : null}

            {reviewers.length > 0 ? (
              <View style={styles.reviewersWrap}>
                <Text style={[styles.eyebrow, { color: palette.muted }]}>REVIEWERS</Text>
                <View style={styles.reviewerPills}>
                  {reviewers.map((rev) => {
                    const approved = rev.state.toUpperCase() === "APPROVED";
                    const changes = rev.state.toUpperCase() === "CHANGES_REQUESTED";
                    const toneColor = approved
                      ? palette.success
                      : changes
                        ? palette.danger
                        : palette.muted;
                    return (
                      <View
                        key={rev.login}
                        style={[
                          styles.reviewerPill,
                          { backgroundColor: palette.raised, borderColor: palette.border },
                        ]}
                      >
                        <Text style={[styles.reviewerName, { color: palette.ink }]}>@{rev.login}</Text>
                        <Text style={[styles.reviewerState, { color: toneColor }]}>
                          {approved ? "Approved" : changes ? "Changes" : rev.requested ? "Requested" : rev.state}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : pr.reviewDecision ? (
              <Text style={[styles.decisionNote, { color: palette.muted }]}>
                Review: <Text style={{ color: palette.ink, fontWeight: "600" }}>{pr.reviewDecision}</Text>
              </Text>
            ) : null}

            <View style={styles.prActionRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open PR threads${unresolvedCount > 0 ? ` (${unresolvedCount})` : ""}`}
                onPress={() => setThreadsOpen(true)}
                style={[styles.secondaryBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
              >
                <MessageSquare size={14} color={palette.info} />
                <Text style={[styles.secondaryBtnText, { color: palette.ink }]}>
                  Threads{unresolvedCount > 0 ? ` (${unresolvedCount})` : ""}
                </Text>
              </Pressable>

              {prSync.canMutate && pr.state === "OPEN" ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={pr.autoMergeEnabled ? "Disable autopilot" : "Enable autopilot"}
                    accessibilityState={{ selected: pr.autoMergeEnabled }}
                    disabled={prSync.busy}
                    onPress={() => void handleToggleAutopilotQuick()}
                    style={[
                      styles.secondaryBtn,
                      {
                        backgroundColor: pr.autoMergeEnabled ? tint(palette.accent, "22") : palette.raised,
                        borderColor: pr.autoMergeEnabled ? palette.accent : palette.border,
                      },
                    ]}
                  >
                    <Zap size={14} color={pr.autoMergeEnabled ? palette.accent : palette.muted} />
                    <Text
                      style={[
                        styles.secondaryBtnText,
                        { color: pr.autoMergeEnabled ? palette.accent : palette.ink },
                      ]}
                    >
                      Autopilot
                    </Text>
                  </Pressable>

                  {pr.isDraft ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Mark PR ready for review"
                      disabled={prSync.busy}
                      onPress={() => void handleMarkReady()}
                      style={[styles.primaryBtn, { backgroundColor: palette.accent, opacity: prSync.busy ? 0.6 : 1 }]}
                    >
                      <CheckCircle2 size={14} color={palette.accentInk} />
                      <Text style={[styles.primaryBtnText, { color: palette.accentInk }]}>Mark Ready</Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Open merge PR sheet"
                      disabled={prSync.busy}
                      onPress={() => setMergeOpen(true)}
                      style={[styles.primaryBtn, { backgroundColor: palette.accent, opacity: prSync.busy ? 0.6 : 1 }]}
                    >
                      <GitMerge size={14} color={palette.accentInk} />
                      <Text style={[styles.primaryBtnText, { color: palette.accentInk }]}>Merge PR</Text>
                    </Pressable>
                  )}
                </>
              ) : null}
            </View>
          </View>

          <PrChecksList
            checks={checksList}
            summary={checksSummary}
            requiredChecks={prSync.checks?.requiredChecks ?? pr.requiredChecks}
            canDrive={canSendPrompt}
            onSelectCheck={(check) => setInspectedCheck(check)}
            onAskAgentToFixAll={() => void handleAskAgentToFix()}
          />
        </>
      ) : (
        <View
          accessibilityLabel="No pull request card"
          style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
        >
          <View style={styles.emptyPrTop}>
            <GitPullRequest size={18} color={palette.accent} />
            <View style={styles.emptyPrCopy}>
              <Text style={[styles.prTitle, { color: palette.ink }]}>No pull request for this branch</Text>
              <Text style={[styles.mutedText, { color: palette.muted }]}>
                {effectiveBranch ? `Branch ${effectiveBranch} is not linked to an open PR yet.` : "Create a pull request from this workspace."}
              </Text>
            </View>
          </View>
          {prSync.canMutate ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Create PR"
              onPress={() => setCreateOpen(true)}
              style={[styles.createPrBtn, { backgroundColor: palette.accent }]}
            >
              <GitPullRequest size={15} color={palette.accentInk} />
              <Text style={[styles.primaryBtnText, { color: palette.accentInk }]}>Create PR</Text>
            </Pressable>
          ) : null}
        </View>
      )}

      {/* Graphite or GitHub PR Stack Card */}
      {graphiteReady && graphiteReady.branches.length > 0 ? (
        <View
          accessibilityLabel="Graphite stack"
          style={[styles.stackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
        >
          <View style={[styles.stackHeader, { borderBottomColor: palette.border }]}>
            <View style={styles.stackTitleRow}>
              <Layers size={14} color={palette.accent} />
              <Text style={[styles.eyebrow, { color: palette.muted }]}>GRAPHITE STACK</Text>
            </View>
            <Text style={[styles.stackMeta, { color: palette.muted }]}>
              {graphiteReady.branches.length} branches · base {graphiteReady.rootBase}
            </Text>
          </View>
          {graphiteReady.branches.map((item, idx) => (
            <View
              key={item.name}
              style={[
                styles.stackRow,
                item.isCurrent ? { backgroundColor: palette.selected } : undefined,
                idx < graphiteReady.branches.length - 1
                  ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                  : undefined,
              ]}
            >
              <View style={styles.stackRowCopy}>
                <Text numberOfLines={1} style={[styles.stackItemTitle, { color: palette.ink }]}>
                  {item.prNumber ? `#${item.prNumber} · ` : ""}
                  {item.name}
                </Text>
                <Text style={[styles.stackItemSub, { color: item.isCurrent ? palette.accent : palette.muted }]}>
                  {item.isCurrent ? "Current branch" : `parent ${item.parent}`}
                  {item.needsRestack ? " · needs restack" : ""}
                </Text>
              </View>
            </View>
          ))}
        </View>
      ) : githubStack && githubStack.items.length > 0 ? (
        <View
          accessibilityLabel="Pull request stack"
          style={[styles.stackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
        >
          <View style={[styles.stackHeader, { borderBottomColor: palette.border }]}>
            <View style={styles.stackTitleRow}>
              <Layers size={14} color={palette.accent} />
              <Text style={[styles.eyebrow, { color: palette.muted }]}>PR STACK</Text>
            </View>
            <Text style={[styles.stackMeta, { color: palette.muted }]}>
              {githubStack.items.length} PRs · base {githubStack.rootBase}
            </Text>
          </View>
          {githubStack.items.map((item, idx) => (
            <View
              key={item.number}
              style={[
                styles.stackRow,
                item.isCurrent ? { backgroundColor: palette.selected } : undefined,
                idx < githubStack.items.length - 1
                  ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                  : undefined,
              ]}
            >
              <View style={styles.stackRowCopy}>
                <Text numberOfLines={1} style={[styles.stackItemTitle, { color: palette.ink }]}>
                  #{item.number} · {item.title}
                </Text>
                <Text style={[styles.stackItemSub, { color: item.isCurrent ? palette.accent : palette.muted }]}>
                  {item.isCurrent ? "Current branch" : `${item.base} ← ${item.head}`}
                  {item.needsRebase ? " · needs rebase" : ""}
                </Text>
              </View>
              <View style={[styles.stackStatePill, { backgroundColor: palette.raised }]}>
                <Text style={[styles.stackStateText, { color: palette.muted }]}>
                  {item.isDraft ? "Draft" : item.state}
                </Text>
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {!prSync.canDrive ? (
        <View
          accessibilityLabel="Viewer read-only cue"
          style={[styles.viewerCue, { backgroundColor: palette.raised, borderColor: palette.border }]}
        >
          <Lock size={14} color={palette.muted} />
          <Text style={[styles.viewerCueText, { color: palette.muted }]}>
            View-only mode: PR summary, CI check logs, and review threads are readable; Create, Merge, Autopilot, and Git sync require a Driver device.
          </Text>
        </View>
      ) : null}

      <CheckLogModal
        visible={Boolean(inspectedCheck)}
        hostApi={hostApi}
        sessionId={sessionId}
        prNumber={pr?.number ?? null}
        prUrl={pr?.url ?? null}
        check={inspectedCheck}
        canDrive={canSendPrompt}
        onAskAgentToFix={(name, excerpt) => handleAskAgentToFix(name, excerpt)}
        onClose={() => setInspectedCheck(null)}
      />

      <PrThreadsSheet
        visible={threadsOpen}
        pr={pr}
        prSync={prSync}
        onSendUnresolvedToAgent={canSendPrompt ? handleSendUnresolvedThreads : undefined}
        onClose={() => setThreadsOpen(false)}
      />

      <CreatePrSheet
        visible={createOpen}
        branch={effectiveBranch}
        defaultBase={defaultBranch ?? "main"}
        prSync={prSync}
        onCreated={onGitMutated}
        onClose={() => setCreateOpen(false)}
      />

      <MergePrSheet
        visible={mergeOpen}
        pr={pr}
        prSync={prSync}
        onMerged={onGitMutated}
        onClose={() => setMergeOpen(false)}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 14, gap: 12, paddingBottom: 32 },
  errorBanner: { padding: 11, borderRadius: 12, borderWidth: 1 },
  errorText: { fontSize: 12.5, fontWeight: "500" },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  stateBox: { padding: 24, alignItems: "center" },
  mutedText: { fontSize: 13, lineHeight: 18 },
  prTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  prBadgesRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  statePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  statePillText: { fontSize: 11.5, fontWeight: "700" },
  forgePill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  forgePillText: { fontSize: 11, fontFamily: MONO_FONT, fontWeight: "600" },
  diffCounts: { flexDirection: "row", alignItems: "center", gap: 4 },
  statPill: {
    fontSize: 11,
    fontFamily: MONO_FONT,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 5,
    overflow: "hidden",
  },
  prTitle: { fontSize: 15, fontWeight: "600", lineHeight: 21 },
  branchFlow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  branchFlowText: { fontSize: 11.5, fontFamily: MONO_FONT, flex: 1 },
  authorText: { fontSize: 11 },
  prBody: { fontSize: 12.5, lineHeight: 18 },
  reviewersWrap: { gap: 6 },
  eyebrow: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6 },
  reviewerPills: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  reviewerPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reviewerName: { fontSize: 11.5, fontWeight: "600" },
  reviewerState: { fontSize: 11, fontWeight: "500" },
  decisionNote: { fontSize: 12 },
  prActionRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 },
  secondaryBtn: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  secondaryBtnText: { fontSize: 12.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  primaryBtn: {
    flex: 1,
    minWidth: 110,
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  primaryBtnText: { fontSize: 13, fontWeight: "600" },
  emptyPrTop: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  emptyPrCopy: { flex: 1, gap: 3 },
  createPrBtn: {
    minHeight: 42,
    borderRadius: 11,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  stackCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  stackHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stackTitleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  stackMeta: { fontSize: 11, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  stackRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  stackRowCopy: { flex: 1, minWidth: 0, gap: 2 },
  stackItemTitle: { fontSize: 12.5, fontWeight: "600", fontFamily: MONO_FONT },
  stackItemSub: { fontSize: 11, fontFamily: MONO_FONT },
  stackStatePill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  stackStateText: { fontSize: 10.5, fontWeight: "600" },
  viewerCue: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 12,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
  },
  viewerCueText: { flex: 1, fontSize: 11.5, lineHeight: 17 },
});
