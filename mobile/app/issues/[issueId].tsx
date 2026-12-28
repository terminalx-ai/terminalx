import { useCallback, useEffect, useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AlertCircle,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  GitPullRequest,
  Link2,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react-native";
import type {
  DeviceScope,
  IssueDetails,
  IssueOptions,
  IssueUpdateState,
  NewSessionOptions,
  PipelineSessionRef,
  SanitizedPipeline,
  WorkClaim,
} from "@mobile/data/host-api";
import {
  buildStartSessionFromIssuePayload,
  detectWorkClaimCollisions,
  ISSUES_PIPELINE_FORBIDDEN_MESSAGE,
  JIRA_READ_ONLY_MESSAGE,
  pipelineProgressSummary,
  useIssueDetail,
  useIssuePipeline,
} from "@mobile/data/use-issues-pipeline";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { ChatLink } from "@mobile/ui/LinkedText";
import { Markdown } from "@mobile/ui/Markdown";
import { Button, Card, EmptyState, SectionTitle } from "@mobile/ui/primitives";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { useTheme } from "@mobile/ui/theme";
import { IssuePipelineDrawer } from "@mobile/components/issues/IssuePipelineDrawer";
import { WorkClaimCollisionDialog } from "@mobile/components/issues/WorkClaimCollisionDialog";
import {
  formatIdleDuration,
  formatRelativeTime,
  initialsOf,
  isSafeExternalUrl,
  normalizeProvider,
  openSafeExternalUrlWithConfirmation,
  parseCommaTags,
  pipelineBadgeLabel,
  pipelineStateTone,
  priorityMeta,
  providerLabel,
  statusTone,
  suggestedBranchSlug,
} from "@mobile/components/issues/issue-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

const PRIORITY_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 0, label: "None" },
  { value: 1, label: "Urgent" },
  { value: 2, label: "High" },
  { value: 3, label: "Medium" },
  { value: 4, label: "Low" },
];

function resolveDefaultSessionTarget(
  options: NewSessionOptions | null,
  preferredProjectId?: string,
): { projectId: string; projectName: string; agent: string; model: string; effort: string | null } | null {
  if (!options || options.projects.length === 0) return null;
  const project =
    (preferredProjectId ? options.projects.find((p) => p.id === preferredProjectId) : undefined)
    ?? options.projects.find((p) => p.lastUsed)
    ?? options.projects[0]!;

  const preferredAgent =
    (options.defaultAgent ? options.agents.find((a) => a.id === options.defaultAgent && a.available) : undefined)
    ?? options.agents.find((a) => a.available)
    ?? options.agents[0];
  if (!preferredAgent) return null;

  const preferredModel =
    (options.defaultModel ? preferredAgent.models.find((m) => m.id === options.defaultModel) : undefined)
    ?? preferredAgent.models.find((m) => m.isDefault)
    ?? preferredAgent.models[0];

  return {
    projectId: project.id,
    projectName: project.name,
    agent: preferredAgent.id,
    model: preferredModel?.id ?? "",
    effort: options.defaultEffort ?? preferredModel?.defaultEffort ?? null,
  };
}

function pipelineMatchesIssue(pipeline: SanitizedPipeline, issue: IssueDetails | null): boolean {
  if (!issue || !pipeline.issue) return false;
  if (pipeline.issue.provider.toLowerCase() !== String(issue.provider).toLowerCase()) return false;
  return (
    pipeline.issue.id === issue.id
    || pipeline.issue.identifier.toLowerCase() === issue.identifier.toLowerCase()
  );
}

export interface IssueDetailViewProps {
  issueId: string;
  provider?: string;
  projectId?: string;
  sessionId?: string;
  projectName?: string;
  embedded?: boolean;
}

export default function IssueDetailScreen() {
  const params = useLocalSearchParams<{
    issueId: string;
    provider?: string;
    projectId?: string;
    sessionId?: string;
    projectName?: string;
  }>();
  return (
    <IssueDetailView
      issueId={params.issueId}
      provider={params.provider}
      projectId={params.projectId}
      sessionId={params.sessionId}
      projectName={params.projectName}
    />
  );
}

export function IssueDetailView({
  issueId: propIssueId,
  provider: propProvider,
  projectId: propProjectId,
  sessionId: propSessionId,
  projectName: propProjectName,
  embedded = false,
}: IssueDetailViewProps) {
  const router = useRouter();
  const split = useSplitPane();
  const isEmbedded = embedded || split.isEmbeddedInSplit;
  const params = {
    issueId: propIssueId,
    provider: propProvider,
    projectId: propProjectId,
    sessionId: propSessionId,
    projectName: propProjectName,
  };
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const provider = normalizeProvider(params.provider, "linear");
  const issueId = params.issueId;
  const linked = app.connectionStage === "connected" && Boolean(app.activeHost);

  const [deviceScope, setDeviceScope] = useState<DeviceScope | null | undefined>(undefined);
  const [claims, setClaims] = useState<WorkClaim[]>([]);
  const [sessionOptions, setSessionOptions] = useState<NewSessionOptions | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(params.projectId);
  const [commentDraft, setCommentDraft] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState("");
  const [startingSession, setStartingSession] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [collisionOpen, setCollisionOpen] = useState(false);
  const [pipelineDrawerOpen, setPipelineDrawerOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);

  useEffect(() => {
    if (!linked || typeof app.api?.deviceScope !== "function") {
      if (!linked) setDeviceScope(null);
      return;
    }
    let active = true;
    void app.api
      .deviceScope()
      .then((scope) => {
        if (active) setDeviceScope(scope);
      })
      .catch(() => {
        if (active) setDeviceScope(null);
      });
    return () => {
      active = false;
    };
  }, [app.api, linked, app.activeHost?.id]);

  const canDrive = deviceScope === "driver";

  const detail = useIssueDetail(linked ? app.api : null, {
    provider,
    id: issueId,
    projectId: selectedProjectId,
    sessionId: params.sessionId,
    deviceScope,
    enabled: linked && Boolean(issueId),
  });

  const pipelineCtrl = useIssuePipeline(linked ? app.api : null, {
    projectId: selectedProjectId,
    sessionId: params.sessionId,
    deviceScope,
    enabled: linked,
  });

  const loadClaims = useCallback(async () => {
    if (!linked || typeof app.api?.issuesClaims !== "function") return;
    try {
      const res = await app.api.issuesClaims({
        provider,
        projectId: selectedProjectId,
        sessionId: params.sessionId,
      });
      setClaims(res.claims);
    } catch {
      // Claims are advisory; leave previous claims or empty list.
    }
  }, [app.api, linked, params.sessionId, provider, selectedProjectId]);

  useEffect(() => {
    void loadClaims();
  }, [loadClaims]);

  useEffect(() => {
    if (!linked || !canDrive || typeof app.api?.newSessionOptions !== "function") return;
    let active = true;
    void app.api
      .newSessionOptions()
      .then((opts) => {
        if (!active || !opts) return;
        setSessionOptions(opts);
        setSelectedProjectId((current) => {
          if (current) return current;
          return opts.projects.find((p) => p.lastUsed)?.id ?? opts.projects[0]?.id;
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [app.api, canDrive, linked]);

  const issue = detail.issue;

  const collision = useMemo(
    () => (issue ? detectWorkClaimCollisions(issue, claims) : null),
    [claims, issue],
  );

  const matchedPipeline = useMemo(() => {
    if (!issue) return null;
    if (pipelineCtrl.pipeline && pipelineMatchesIssue(pipelineCtrl.pipeline, issue)) {
      return pipelineCtrl.pipeline;
    }
    return pipelineCtrl.pipelines.find((p) => pipelineMatchesIssue(p, issue)) ?? null;
  }, [issue, pipelineCtrl.pipeline, pipelineCtrl.pipelines]);

  const matchedProgress = useMemo(
    () => (matchedPipeline ? pipelineProgressSummary(matchedPipeline) : null),
    [matchedPipeline],
  );

  const linkedLocalSessions = useMemo(() => {
    if (!issue) return [];
    const needle = issue.identifier.toLowerCase();
    const urlLower = issue.url.toLowerCase();
    const claimSessionIds = new Set(
      [...(collision?.byYou ?? []), ...(collision?.byOthers ?? [])]
        .filter((c) => c.isLocal && c.sessionId)
        .map((c) => c.sessionId!),
    );
    return (app.sessions ?? []).filter((sess) => {
      if (claimSessionIds.has(sess.id)) return true;
      const ref = sess.issueRef?.toLowerCase() ?? "";
      return Boolean(ref && (ref.includes(needle) || ref === urlLower));
    });
  }, [app.sessions, collision?.byOthers, collision?.byYou, issue]);

  const sessionTarget = useMemo(
    () => resolveDefaultSessionTarget(sessionOptions, selectedProjectId),
    [selectedProjectId, sessionOptions],
  );

  const branchPreview = useMemo(
    () => (issue ? suggestedBranchSlug(issue.identifier, issue.title) : undefined),
    [issue],
  );

  const performStartSession = async () => {
    if (!issue || !canDrive || startingSession) return;
    setStartError(null);
    const projectId = sessionTarget?.projectId ?? selectedProjectId;
    const agent = sessionTarget?.agent ?? "claude";
    const model = sessionTarget?.model ?? "";
    if (!projectId) {
      setStartError("No project available on your computer to start a session.");
      return;
    }
    setStartingSession(true);
    try {
      const payload = buildStartSessionFromIssuePayload({
        issue,
        projectId,
        agent,
        model,
        effort: sessionTarget?.effort ?? null,
        useWorktree: true,
      });
      const result = await app.api.createSession(payload);
      if (!result.created) {
        setStartError(result.message);
        return;
      }
      setCollisionOpen(false);
      void app.refreshSessions?.().catch(() => undefined);
      router.push({
        pathname: "/session/[sessionId]",
        params: {
          sessionId: result.sessionId,
          tabId: result.tabId,
          ...(app.activeHost?.id ? { hostId: app.activeHost.id } : {}),
          title: result.title,
        },
      });
    } catch (cause: unknown) {
      setStartError(cause instanceof Error ? cause.message : "Could not start session from issue.");
    } finally {
      setStartingSession(false);
    }
  };

  const handleStartSessionPress = () => {
    if (!issue || !canDrive || startingSession) return;
    setStartError(null);
    const liveCollision = detectWorkClaimCollisions(issue, claims);
    if (liveCollision.hasCollision) {
      setCollisionOpen(true);
      return;
    }
    void performStartSession();
  };

  const handlePostComment = async () => {
    const trimmed = commentDraft.trim();
    if (!trimmed || !detail.canWrite || postingComment) return;
    setPostingComment(true);
    try {
      const res = await detail.postComment(trimmed);
      if (res.ok) setCommentDraft("");
    } finally {
      setPostingComment(false);
    }
  };

  const handleRefreshAll = async () => {
    await Promise.all([detail.refresh(), loadClaims(), pipelineCtrl.refresh()]);
  };

  const handleJumpToSession = (ref: PipelineSessionRef) => {
    router.push({
      pathname: "/session/[sessionId]",
      params: {
        sessionId: ref.sessionId,
        tabId: ref.tabId,
        ...(app.activeHost?.id ? { hostId: app.activeHost.id } : {}),
      },
    });
  };

  const hostLabel = app.activeHost ? hostDisplayName(app.activeHost) : "No computer";
  const subtitle = [params.projectName || issue?.repo || null, hostLabel]
    .filter(Boolean)
    .join(" · ");

  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;
  const infoBorder = paletteTint(palette.info, "55") ?? palette.border;
  const warningSoft = paletteTint(palette.warning, "24") ?? palette.raised;
  const warningBorder = paletteTint(palette.warning, "58") ?? palette.border;
  const successBorder = paletteTint(palette.success, "58") ?? palette.border;
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const accentBorder = paletteTint(palette.accent, "58") ?? palette.border;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "58") ?? palette.border;

  const sTone = issue ? statusTone(issue.stateType, issue.state) : "muted";
  const sColor =
    sTone === "success"
      ? palette.success
      : sTone === "info"
        ? palette.info
        : sTone === "warning"
          ? palette.warning
          : palette.muted;
  const sBg = paletteTint(sColor, "24") ?? palette.raised;
  const sBorder = paletteTint(sColor, "55") ?? palette.border;

  const priority = issue ? priorityMeta(issue.priorityName, issue.priority) : null;
  const pColor =
    priority?.tone === "warning"
      ? palette.warning
      : priority?.tone === "accent"
        ? palette.accent
        : priority?.tone === "info"
          ? palette.info
          : palette.muted;
  const pBg = paletteTint(pColor, "24") ?? palette.raised;
  const pBorder = paletteTint(pColor, "55") ?? palette.border;

  const otherClaim = collision?.byOthers[0] ?? null;
  const ownClaim = collision?.byYou[0] ?? null;

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      {isEmbedded ? null : <Stack.Screen options={{ title: issue?.identifier ?? "Issue", headerShown: false }} />}

      {/* Header */}
      <View
        style={[
          styles.header,
          { paddingTop: insets.top + 6, backgroundColor: palette.page },
        ]}
      >
        {isEmbedded ? (
          split.onToggleSidebar ? (
            <GlassIconButton
              testID="split-sidebar-toggle"
              label={split.sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
              size={40}
              icon={split.sidebarCollapsed
                ? <PanelLeftOpen size={19} color={palette.ink} strokeWidth={1.9} />
                : <PanelLeftClose size={19} color={palette.ink} strokeWidth={1.9} />}
              onPress={split.onToggleSidebar}
            />
          ) : null
        ) : (
          <GlassIconButton
            label="Back to Issues"
            size={40}
            icon={<ChevronLeft size={23} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />
        )}

        <View style={styles.headerTitleCol}>
          <View style={styles.headerIdRow}>
            <Text style={[styles.headerId, { color: palette.ink }]} numberOfLines={1}>
              {issue?.identifier ?? issueId}
            </Text>
            <View style={[styles.providerBadge, { backgroundColor: infoSoft }]}>
              <Text style={[styles.providerBadgeText, { color: palette.info }]}>
                {detail.readOnly ? `${providerLabel(provider)} · RO` : providerLabel(provider)}
              </Text>
            </View>
          </View>
          <Text style={[styles.headerSub, { color: palette.muted }]} numberOfLines={1}>
            {subtitle}
          </Text>
        </View>

        {issue && detail.canWrite ? (
          <GlassIconButton
            label="Edit issue"
            testID="edit-issue-button"
            size={40}
            icon={<Pencil size={17} color={palette.ink} strokeWidth={2} />}
            onPress={() => setEditOpen(true)}
          />
        ) : null}

        {issue?.url && isSafeExternalUrl(issue.url) ? (
          <GlassIconButton
            label="Open issue in browser"
            testID="open-issue-external-button"
            size={40}
            icon={<ExternalLink size={17} color={palette.ink} strokeWidth={2} />}
            onPress={() => openSafeExternalUrlWithConfirmation(issue.url)}
          />
        ) : null}
      </View>

      {!linked ? (
        <View style={styles.stateWrap}>
          <EmptyState
            title="Computer disconnected"
            detail="Reconnect to load this issue and its comments."
          />
          <Button label="Reconnect" onPress={() => app.retryConnection()} />
        </View>
      ) : detail.loading && !issue ? (
        <EmptyState busy title="Loading issue" detail="Fetching description, comments, and claims…" />
      ) : !issue ? (
        <View style={styles.stateWrap}>
          <EmptyState
            title="Could not load issue"
            detail={detail.error ?? "This issue could not be found on your paired computer."}
          />
          <Button label="Try again" kind="secondary" onPress={() => void handleRefreshAll()} />
        </View>
      ) : (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={keyboardAvoidingBehavior()}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[
              styles.content,
              { paddingBottom: Math.max(insets.bottom, 16) + 28 },
            ]}
            refreshControl={
              <RefreshControl
                refreshing={detail.loading}
                onRefresh={() => void handleRefreshAll()}
                tintColor={palette.accent}
              />
            }
          >
            {/* Title & Metadata Chips */}
            <View style={styles.titleSection}>
              <Text accessibilityRole="header" style={[styles.issueTitle, { color: palette.ink }]}>
                {issue.title}
              </Text>

              <View style={styles.metaChips}>
                <View style={[styles.metaChip, { backgroundColor: sBg, borderColor: sBorder }]}>
                  <View style={[styles.dot, { backgroundColor: sColor }]} />
                  <Text style={[styles.metaChipText, { color: sColor }]}>{issue.state}</Text>
                </View>

                {priority ? (
                  <View style={[styles.metaChip, { backgroundColor: pBg, borderColor: pBorder }]}>
                    <AlertCircle size={12} color={pColor} strokeWidth={2} />
                    <Text style={[styles.metaChipText, { color: pColor }]}>{priority.label}</Text>
                  </View>
                ) : null}

                {issue.assignees.map((assignee) => (
                  <View
                    key={assignee.id || assignee.name}
                    style={[
                      styles.metaChip,
                      { backgroundColor: palette.card, borderColor: palette.border },
                    ]}
                  >
                    <View style={[styles.miniAvatar, { backgroundColor: palette.selected }]}>
                      <Text style={[styles.miniAvatarText, { color: palette.ink }]}>
                        {initialsOf(assignee.name)}
                      </Text>
                    </View>
                    <Text style={[styles.metaChipText, { color: palette.ink }]}>
                      {assignee.name}
                    </Text>
                  </View>
                ))}

                {issue.labels.map((lbl) => (
                  <View
                    key={lbl.id ?? lbl.name}
                    style={[
                      styles.metaChip,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.metaChipText, { color: palette.muted }]}>{lbl.name}</Text>
                  </View>
                ))}
              </View>
            </View>

            {/* Read-only / Viewer Notice */}
            {detail.readOnly ? (
              <View
                testID="detail-jira-readonly-banner"
                style={[
                  styles.banner,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <Lock size={15} color={palette.muted} strokeWidth={2} />
                <Text style={[styles.bannerText, { color: palette.muted }]}>
                  {JIRA_READ_ONLY_MESSAGE}
                </Text>
              </View>
            ) : !canDrive ? (
              <View
                testID="detail-viewer-readonly-banner"
                style={[
                  styles.banner,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <Lock size={15} color={palette.muted} strokeWidth={2} />
                <Text style={[styles.bannerText, { color: palette.muted }]}>
                  {ISSUES_PIPELINE_FORBIDDEN_MESSAGE}
                </Text>
              </View>
            ) : null}

            {/* Live Work Claim Banner */}
            {otherClaim ? (
              <View
                testID="live-work-claim-banner"
                style={[
                  styles.claimBanner,
                  { backgroundColor: warningSoft, borderColor: warningBorder },
                ]}
              >
                <Users size={17} color={palette.warning} strokeWidth={2} style={styles.claimIcon} />
                <View style={styles.claimBannerBody}>
                  <Text style={[styles.claimBannerTitle, { color: palette.warning }]}>
                    {`Claimed by ${otherClaim.personName || "Teammate"} · ${formatIdleDuration(
                      otherClaim.idleSeconds,
                    )}`}
                  </Text>
                  <Text style={[styles.claimBannerSub, { color: palette.ink }]}>
                    {`Session ${otherClaim.title || otherClaim.branch || otherClaim.issue.identifier}${
                      otherClaim.deviceLabel ? ` on ${otherClaim.deviceLabel}` : ""
                    }`}
                  </Text>
                </View>
              </View>
            ) : ownClaim ? (
              <View
                testID="own-work-claim-banner"
                style={[
                  styles.claimBanner,
                  { backgroundColor: accentSoft, borderColor: accentBorder },
                ]}
              >
                <Users size={17} color={palette.accent} strokeWidth={2} style={styles.claimIcon} />
                <View style={styles.claimBannerBody}>
                  <Text style={[styles.claimBannerTitle, { color: palette.accent }]}>
                    {`Claimed by you · ${formatIdleDuration(ownClaim.idleSeconds)}`}
                  </Text>
                  <Text style={[styles.claimBannerSub, { color: palette.ink }]}>
                    {ownClaim.title || ownClaim.branch || "Active session"}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Live Issue Pipeline Card */}
            {matchedPipeline && matchedProgress ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open live Autopilot run"
                testID="detail-pipeline-card"
                onPress={() => setPipelineDrawerOpen(true)}
                style={({ pressed }) => [
                  styles.pipelineCard,
                  {
                    backgroundColor: palette.card,
                    borderColor:
                      pipelineStateTone(matchedPipeline.state, matchedPipeline.stopped) === "success"
                        ? successBorder
                        : pipelineStateTone(matchedPipeline.state, matchedPipeline.stopped) === "warning"
                          ? warningBorder
                          : infoBorder,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <View style={styles.pipelineCardTop}>
                  <View style={styles.pipelineCardTitleRow}>
                    <Sparkles size={15} color={palette.info} strokeWidth={2} />
                    <Text style={[styles.pipelineCardTitle, { color: palette.ink }]}>
                      Autopilot
                    </Text>
                    <View style={[styles.pipelineBadge, { backgroundColor: infoSoft }]}>
                      <Text style={[styles.pipelineBadgeText, { color: palette.info }]}>
                        {pipelineBadgeLabel(matchedPipeline.state, matchedPipeline.stopped)}
                      </Text>
                    </View>
                  </View>
                  <ChevronRight size={17} color={palette.faint} strokeWidth={2} />
                </View>
                <Text style={[styles.pipelineCardSub, { color: palette.muted }]}>
                  {`${matchedProgress.stageLabel} (${matchedProgress.stageIndex + 1}/${matchedProgress.stageCount})${
                    matchedPipeline.pr ? ` · PR #${matchedPipeline.pr.number}` : ""
                  } · ${matchedPipeline.branch}`}
                </Text>
              </Pressable>
            ) : null}

            {/* Error Notice */}
            {detail.error || startError ? (
              <View
                accessibilityRole="alert"
                style={[
                  styles.banner,
                  { backgroundColor: dangerSoft, borderColor: dangerBorder },
                ]}
              >
                <Text style={[styles.bannerText, { color: palette.danger }]}>
                  {startError ?? detail.error}
                </Text>
              </View>
            ) : null}

            {/* Safe Markdown Description */}
            <Card style={styles.descriptionCard}>
              <View style={styles.descriptionHeader}>
                <Text style={[styles.cardEyebrow, { color: palette.muted }]}>DESCRIPTION</Text>
                <View style={styles.safeBadge}>
                  <ShieldCheck size={12} color={palette.faint} strokeWidth={2} />
                  <Text style={[styles.safeBadgeText, { color: palette.faint }]}>Safe Markdown</Text>
                </View>
              </View>

              {issue.description?.trim() ? (
                <View testID="issue-description-markdown">
                  <Markdown text={issue.description} />
                </View>
              ) : (
                <Text style={[styles.emptyCopy, { color: palette.faint }]}>
                  No description provided.
                </Text>
              )}

              {issue.url && isSafeExternalUrl(issue.url) ? (
                <View style={styles.issueUrlRow}>
                  <Link2 size={13} color={palette.accent} strokeWidth={2} />
                  <ChatLink href={issue.url} style={styles.issueUrlLink}>
                    {issue.url.replace(/^https?:\/\//i, "")}
                  </ChatLink>
                </View>
              ) : null}
            </Card>

            {/* Linked Sessions & PRs */}
            {linkedLocalSessions.length > 0 || matchedPipeline?.pr ? (
              <View style={styles.sectionBlock}>
                <SectionTitle>Linked sessions & PRs</SectionTitle>
                <Card>
                  {linkedLocalSessions.map((sess, idx) => (
                    <Pressable
                      key={sess.id}
                      accessibilityRole="button"
                      accessibilityLabel={`Open session ${sess.title}`}
                      onPress={() =>
                        router.push({
                          pathname: "/session/[sessionId]",
                          params: {
                            sessionId: sess.id,
                            tabId: sess.tabs[0]?.id ?? "",
                            ...(app.activeHost?.id ? { hostId: app.activeHost.id } : {}),
                            title: sess.title,
                          },
                        })
                      }
                      style={({ pressed }) => [
                        styles.linkedRow,
                        idx > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                        { opacity: pressed ? 0.72 : 1 },
                      ]}
                    >
                      <View style={[styles.linkedDot, { backgroundColor: palette.info }]} />
                      <View style={styles.linkedBody}>
                        <Text style={[styles.linkedTitle, { color: palette.ink }]} numberOfLines={1}>
                          {sess.title}
                        </Text>
                        <Text style={[styles.linkedSub, { color: palette.muted }]} numberOfLines={1}>
                          {sess.branch || sess.worktree || sess.project}
                        </Text>
                      </View>
                      <Text style={[styles.linkedAction, { color: palette.accent }]}>Open</Text>
                    </Pressable>
                  ))}

                  {matchedPipeline?.pr ? (
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel={`Open pull request #${matchedPipeline.pr.number}`}
                      onPress={() => openSafeExternalUrlWithConfirmation(matchedPipeline.pr!.url)}
                      style={({ pressed }) => [
                        styles.linkedRow,
                        linkedLocalSessions.length > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                        { opacity: pressed ? 0.72 : 1 },
                      ]}
                    >
                      <GitPullRequest size={16} color={palette.success} strokeWidth={2} />
                      <View style={styles.linkedBody}>
                        <Text style={[styles.linkedTitle, { color: palette.ink }]} numberOfLines={1}>
                          {`PR #${matchedPipeline.pr.number}`}
                        </Text>
                        <Text style={[styles.linkedSub, { color: palette.success }]} numberOfLines={1}>
                          {`Base ${matchedPipeline.pr.base}`}
                        </Text>
                      </View>
                      <ChevronRight size={16} color={palette.faint} strokeWidth={2} />
                    </Pressable>
                  ) : null}
                </Card>
              </View>
            ) : null}

            {/* Comment Thread */}
            <View style={styles.sectionBlock}>
              <SectionTitle>{`Comments · ${detail.comments.length}`}</SectionTitle>
              <Card>
                {detail.comments.length === 0 ? (
                  <View style={styles.commentEmpty}>
                    <Text style={[styles.emptyCopy, { color: palette.faint }]}>
                      No comments yet.
                    </Text>
                  </View>
                ) : (
                  detail.comments.map((comment, idx) => (
                    <View
                      key={comment.id}
                      testID={`issue-comment-${comment.id}`}
                      style={[
                        styles.commentRow,
                        idx > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <View style={styles.commentHeader}>
                        <Text style={[styles.commentAuthor, { color: palette.ink }]}>
                          {comment.author?.name || comment.author?.login || "Unknown"}
                        </Text>
                        <Text style={[styles.commentTime, { color: palette.faint }]}>
                          {formatRelativeTime(comment.createdAt)}
                        </Text>
                      </View>
                      {editingCommentId === comment.id ? (
                        <View style={{ gap: 8, marginTop: 6 }}>
                          <TextInput
                            accessibilityLabel="Edit comment"
                            testID={`edit-comment-input-${comment.id}`}
                            value={editingCommentBody}
                            onChangeText={setEditingCommentBody}
                            multiline
                            style={[
                              styles.textArea,
                              { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink, minHeight: 72 },
                            ]}
                          />
                          <View style={{ flexDirection: "row", gap: 8 }}>
                            <Button
                              label="Save"
                              size="small"
                              disabled={!editingCommentBody.trim() || detail.busy}
                              onPress={async () => {
                                const res = await detail.editComment(comment.id, editingCommentBody.trim());
                                if (res.ok) {
                                  setEditingCommentId(null);
                                  setEditingCommentBody("");
                                }
                              }}
                            />
                            <Button
                              label="Cancel"
                              kind="secondary"
                              size="small"
                              disabled={detail.busy}
                              onPress={() => {
                                setEditingCommentId(null);
                                setEditingCommentBody("");
                              }}
                            />
                          </View>
                        </View>
                      ) : (
                        <>
                          <Markdown text={comment.body} />
                          {detail.canWrite && (comment.viewerCanEdit || comment.viewerCanDelete) ? (
                            <View style={{ flexDirection: "row", gap: 14, marginTop: 6 }}>
                              {comment.viewerCanEdit ? (
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel="Edit comment"
                                  testID={`edit-comment-button-${comment.id}`}
                                  disabled={detail.busy}
                                  onPress={() => {
                                    setEditingCommentId(comment.id);
                                    setEditingCommentBody(comment.body);
                                  }}
                                >
                                  <Text style={{ fontSize: 12, fontWeight: "500", color: palette.accent }}>Edit</Text>
                                </Pressable>
                              ) : null}
                              {comment.viewerCanDelete ? (
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel="Delete comment"
                                  testID={`delete-comment-button-${comment.id}`}
                                  disabled={detail.busy}
                                  onPress={() => void detail.deleteComment(comment.id)}
                                >
                                  <Text style={{ fontSize: 12, fontWeight: "500", color: palette.danger }}>Delete</Text>
                                </Pressable>
                              ) : null}
                            </View>
                          ) : null}
                        </>
                      )}
                    </View>
                  ))
                )}

                {detail.hasMoreComments ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Load more comments"
                    disabled={detail.loadingMoreComments}
                    onPress={() => void detail.loadMoreComments()}
                    style={[
                      styles.loadMoreRow,
                      {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.border,
                      },
                    ]}
                  >
                    <Text style={[styles.loadMoreText, { color: palette.accent }]}>
                      {detail.loadingMoreComments ? "Loading comments…" : "Load more comments"}
                    </Text>
                  </Pressable>
                ) : null}

                {/* Driver Add-Comment Composer (Hidden on Jira Read-Only & Viewer) */}
                {detail.canWrite ? (
                  <View
                    testID="issue-comment-composer"
                    style={[
                      styles.composerRow,
                      {
                        backgroundColor: palette.raised,
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.border,
                      },
                    ]}
                  >
                    <TextInput
                      accessibilityLabel={`Add a comment on ${providerLabel(provider)}`}
                      testID="issue-comment-input"
                      value={commentDraft}
                      onChangeText={setCommentDraft}
                      placeholder={`Add a comment on ${providerLabel(provider)}…`}
                      placeholderTextColor={palette.faint}
                      multiline
                      style={[styles.composerInput, { color: palette.ink }]}
                    />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Post comment"
                      testID="post-comment-button"
                      disabled={!commentDraft.trim() || postingComment || detail.busy}
                      onPress={() => void handlePostComment()}
                      style={({ pressed }) => [
                        styles.sendButton,
                        {
                          backgroundColor: palette.accent,
                          opacity:
                            !commentDraft.trim() || postingComment || detail.busy
                              ? 0.4
                              : pressed
                                ? 0.72
                                : 1,
                        },
                      ]}
                    >
                      <ArrowUp size={17} color={palette.accentInk} strokeWidth={2.3} />
                    </Pressable>
                  </View>
                ) : null}
              </Card>
            </View>

            {/* Primary CTA: Start Session from Issue (Driver only) */}
            {canDrive ? (
              <Card style={styles.ctaCard}>
                {sessionOptions && sessionOptions.projects.length > 1 && !params.projectId ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.projectChips}
                  >
                    {sessionOptions.projects.map((proj) => {
                      const active = proj.id === sessionTarget?.projectId;
                      return (
                        <Pressable
                          key={proj.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setSelectedProjectId(proj.id)}
                          style={[
                            styles.projectChip,
                            {
                              backgroundColor: active ? accentSoft : palette.raised,
                              borderColor: active ? accentBorder : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.projectChipText,
                              { color: active ? palette.accent : palette.muted },
                            ]}
                          >
                            {proj.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Start session from issue"
                  testID="start-session-from-issue-button"
                  disabled={startingSession}
                  onPress={handleStartSessionPress}
                  style={({ pressed }) => [
                    styles.startCta,
                    {
                      backgroundColor: palette.accent,
                      opacity: startingSession ? 0.5 : pressed ? 0.78 : 1,
                    },
                  ]}
                >
                  <Sparkles size={17} color={palette.accentInk} strokeWidth={2} />
                  <Text style={[styles.startCtaText, { color: palette.accentInk }]}>
                    {startingSession ? "Starting session…" : "Start session from issue"}
                  </Text>
                </Pressable>

                <View style={styles.ctaPreviewRow}>
                  <Text style={[styles.ctaBranch, { color: palette.muted }]} numberOfLines={1}>
                    {branchPreview}
                  </Text>
                  <Text style={[styles.ctaAgent, { color: palette.muted }]} numberOfLines={1}>
                    {[sessionTarget?.projectName, sessionTarget?.agent]
                      .filter(Boolean)
                      .join(" · ") || "Worktree"}
                  </Text>
                </View>
              </Card>
            ) : null}
          </ScrollView>
        </KeyboardAvoidingView>
      )}

      {/* Work-Claim Collision Dialog */}
      <WorkClaimCollisionDialog
        visible={collisionOpen}
        issueIdentifier={issue?.identifier ?? issueId}
        collision={collision}
        branchPreview={branchPreview}
        busy={startingSession}
        onCancel={() => setCollisionOpen(false)}
        onConfirm={() => void performStartSession()}
      />

      {/* Issue Pipeline Drawer */}
      <IssuePipelineDrawer
        visible={pipelineDrawerOpen}
        pipeline={matchedPipeline}
        settings={pipelineCtrl.settings}
        canMutate={pipelineCtrl.canMutate}
        loading={pipelineCtrl.loading}
        busy={pipelineCtrl.busy}
        error={pipelineCtrl.error}
        onClose={() => setPipelineDrawerOpen(false)}
        onPause={pipelineCtrl.pause}
        onResume={pipelineCtrl.resume}
        onCancel={pipelineCtrl.cancel}
        onConfigure={pipelineCtrl.configure}
        onJumpToSession={handleJumpToSession}
      />

      {/* Inline Edit Issue Sheet (GitHub / Linear / Jira, Driver only) */}
      {issue && detail.canWrite ? (
        <EditIssueSheet
          visible={editOpen}
          issue={issue}
          options={detail.options}
          busy={detail.busy}
          error={detail.error}
          onClose={() => setEditOpen(false)}
          onSave={async (updates) => {
            const res = await detail.updateIssue(updates);
            if (res.ok) setEditOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}

function EditIssueSheet({
  visible,
  issue,
  options,
  busy,
  error,
  onClose,
  onSave,
}: {
  visible: boolean;
  issue: IssueDetails;
  options: IssueOptions | null;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onSave(params: {
    title?: string;
    description?: string;
    expectedUpdatedAt?: string;
    labels?: string[];
    priority?: number;
    assignees?: string[];
    state?: IssueUpdateState;
  }): Promise<void>;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState(issue.title);
  const [description, setDescription] = useState(issue.description);
  const [labelsInput, setLabelsInput] = useState(issue.labels.map((l) => l.name).join(", "));
  const [priority, setPriority] = useState<number>(issue.priority ?? 0);
  const [selectedStateId, setSelectedStateId] = useState<string | null>(issue.stateId ?? null);
  const [selectedAssigneeId, setSelectedAssigneeId] = useState<string | null>(issue.assignees[0]?.id ?? null);

  useEffect(() => {
    if (!visible) return;
    setTitle(issue.title);
    setDescription(issue.description);
    setLabelsInput(issue.labels.map((l) => l.name).join(", "));
    setPriority(issue.priority ?? 0);
    setSelectedStateId(issue.stateId ?? null);
    setSelectedAssigneeId(issue.assignees[0]?.id ?? null);
  }, [issue, visible]);

  const caps = issue.capabilities;
  const isClosed = issue.stateType === "completed" || issue.state.toLowerCase() === "closed";
  const priorityChoices = useMemo(() => {
    if (options?.priorities?.length) return options.priorities;
    return issue.provider === "jira" ? PRIORITY_OPTIONS.filter((opt) => opt.value > 0) : PRIORITY_OPTIONS;
  }, [issue.provider, options?.priorities]);
  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const accentBorder = paletteTint(palette.accent, "58") ?? palette.border;

  if (!visible) return null;

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.sheetBackdropWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close edit issue sheet"
          onPress={onClose}
          style={styles.sheetBackdrop}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()} style={{ maxHeight: "88%" }}>
          <View
            testID="edit-issue-sheet"
            style={[
              styles.editSheet,
              {
                backgroundColor: palette.card,
                borderColor: palette.border,
                paddingBottom: Math.max(insets.bottom, 16) + 12,
              },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.selected }]} />
            <View style={styles.editHeader}>
              <Text style={[styles.editTitle, { color: palette.ink }]}>
                {`Edit ${issue.identifier}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close edit sheet"
                onPress={onClose}
                style={[styles.closeIconBtn, { backgroundColor: palette.raised }]}
              >
                <X size={16} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            </View>

            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.editBody}>
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>TITLE</Text>
                <TextInput
                  accessibilityLabel="Issue title"
                  testID="edit-issue-title-input"
                  value={title}
                  onChangeText={setTitle}
                  placeholder="Issue title"
                  placeholderTextColor={palette.faint}
                  style={[
                    styles.textInput,
                    { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                  ]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>DESCRIPTION</Text>
                <TextInput
                  accessibilityLabel="Issue description"
                  testID="edit-issue-description-input"
                  value={description}
                  onChangeText={setDescription}
                  multiline
                  placeholder="Markdown description…"
                  placeholderTextColor={palette.faint}
                  style={[
                    styles.textArea,
                    { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                  ]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>LABELS (COMMA-SEPARATED)</Text>
                <TextInput
                  accessibilityLabel="Issue labels"
                  testID="edit-issue-labels-input"
                  value={labelsInput}
                  onChangeText={setLabelsInput}
                  placeholder="mobile, bug"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  style={[
                    styles.textInput,
                    { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                  ]}
                />
              </View>

              {caps?.priority ? (
                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>PRIORITY</Text>
                  <View style={styles.priorityRow}>
                    {priorityChoices.map((opt) => {
                      const active = priority === opt.value;
                      return (
                        <Pressable
                          key={opt.value}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setPriority(opt.value)}
                          style={[
                            styles.priorityChip,
                            {
                              backgroundColor: active ? accentSoft : palette.raised,
                              borderColor: active ? accentBorder : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.priorityChipText,
                              { color: active ? palette.accent : palette.muted },
                            ]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {caps?.workflowStates && options && options.states.length > 0 ? (
                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>STATUS</Text>
                  <View style={styles.priorityRow}>
                    {options.states.map((st) => {
                      const active = selectedStateId === st.id || (!selectedStateId && st.name === issue.state);
                      return (
                        <Pressable
                          key={st.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          testID={`edit-issue-state-${st.id}`}
                          onPress={() => setSelectedStateId(st.id)}
                          style={[
                            styles.priorityChip,
                            {
                              backgroundColor: active ? accentSoft : palette.raised,
                              borderColor: active ? accentBorder : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.priorityChipText,
                              { color: active ? palette.accent : palette.muted },
                            ]}
                          >
                            {st.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {options && options.members.length > 0 ? (
                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>ASSIGNEE</Text>
                  <View style={styles.priorityRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: selectedAssigneeId === null }}
                      onPress={() => setSelectedAssigneeId(null)}
                      style={[
                        styles.priorityChip,
                        {
                          backgroundColor: selectedAssigneeId === null ? accentSoft : palette.raised,
                          borderColor: selectedAssigneeId === null ? accentBorder : palette.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.priorityChipText,
                          { color: selectedAssigneeId === null ? palette.accent : palette.muted },
                        ]}
                      >
                        Unassigned
                      </Text>
                    </Pressable>
                    {options.members.slice(0, 12).map((member) => {
                      const active = selectedAssigneeId === member.id;
                      return (
                        <Pressable
                          key={member.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setSelectedAssigneeId(member.id)}
                          style={[
                            styles.priorityChip,
                            {
                              backgroundColor: active ? accentSoft : palette.raised,
                              borderColor: active ? accentBorder : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.priorityChipText,
                              { color: active ? palette.accent : palette.muted },
                            ]}
                          >
                            {member.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {caps?.closeReasons ? (
                <View style={styles.stateToggleRow}>
                  <Button
                    label={isClosed ? "Reopen issue" : "Close as completed"}
                    kind="secondary"
                    size="small"
                    disabled={busy}
                    onPress={() =>
                      void onSave({
                        expectedUpdatedAt: issue.updatedAt,
                        state: isClosed
                          ? { kind: "reopen" }
                          : { kind: "close", reason: "completed" },
                      })
                    }
                  />
                </View>
              ) : null}

              {error ? (
                <Text accessibilityRole="alert" style={[styles.editError, { color: palette.danger }]}>
                  {error}
                </Text>
              ) : null}

              <Button
                label={busy ? "Saving…" : "Save changes"}
                testID="save-issue-edit-button"
                disabled={!title.trim() || busy}
                onPress={() => {
                  const initialPriority = issue.priority ?? 0;
                  const includePriority =
                    Boolean(caps?.priority)
                    && priority !== initialPriority
                    && (issue.provider !== "jira" || priority > 0);
                  void onSave({
                    title: title.trim(),
                    description,
                    labels: parseCommaTags(labelsInput),
                    ...(includePriority ? { priority } : {}),
                    ...(caps?.workflowStates && selectedStateId && selectedStateId !== issue.stateId
                      ? { state: { kind: "workflow_state", stateId: selectedStateId } }
                      : {}),
                    ...(options && options.members.length > 0 && selectedAssigneeId !== (issue.assignees[0]?.id ?? null)
                      ? { assignees: selectedAssigneeId ? [selectedAssigneeId] : [] }
                      : {}),
                    expectedUpdatedAt: issue.updatedAt,
                  });
                }}
              />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  flex: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
    paddingLeft: 2,
  },
  headerIdRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  headerId: {
    fontFamily: MONO,
    fontSize: 15,
    fontWeight: "700",
    flexShrink: 1,
  },
  providerBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    flexShrink: 0,
  },
  providerBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  headerSub: {
    fontSize: 12.5,
    marginTop: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 4,
    gap: 14,
  },
  titleSection: {
    gap: 10,
  },
  issueTitle: {
    fontSize: 20,
    fontWeight: "700",
    lineHeight: 26,
    letterSpacing: -0.4,
  },
  metaChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  metaChipText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  miniAvatar: {
    width: 17,
    height: 17,
    borderRadius: 8.5,
    alignItems: "center",
    justifyContent: "center",
  },
  miniAvatarText: {
    fontSize: 9,
    fontWeight: "700",
  },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  claimBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  claimIcon: {
    marginTop: 2,
  },
  claimBannerBody: {
    flex: 1,
    gap: 2,
  },
  claimBannerTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  claimBannerSub: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  pipelineCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 6,
  },
  pipelineCardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pipelineCardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    flexWrap: "wrap",
    flex: 1,
  },
  pipelineCardTitle: {
    fontSize: 14.5,
    fontWeight: "700",
  },
  pipelineBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  pipelineBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  pipelineCardSub: {
    fontSize: 12.5,
    fontFamily: MONO,
  },
  descriptionCard: {
    padding: 15,
    gap: 10,
  },
  descriptionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardEyebrow: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  safeBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  safeBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  emptyCopy: {
    fontSize: 14,
    lineHeight: 20,
  },
  issueUrlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 4,
  },
  issueUrlLink: {
    fontSize: 12.5,
    flexShrink: 1,
  },
  sectionBlock: {
    gap: 6,
  },
  linkedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  linkedDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  linkedBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  linkedTitle: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  linkedSub: {
    fontSize: 12,
    fontFamily: MONO,
  },
  linkedAction: {
    fontSize: 13,
    fontWeight: "600",
  },
  commentEmpty: {
    padding: 14,
  },
  commentRow: {
    padding: 14,
    gap: 6,
  },
  commentHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  commentAuthor: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  commentTime: {
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  loadMoreRow: {
    paddingVertical: 12,
    alignItems: "center",
  },
  loadMoreText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  composerRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    padding: 10,
  },
  composerInput: {
    flex: 1,
    minHeight: 36,
    maxHeight: 120,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 14.5,
  },
  sendButton: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  ctaCard: {
    padding: 14,
    gap: 10,
  },
  projectChips: {
    flexDirection: "row",
    gap: 6,
  },
  projectChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  projectChipText: {
    fontSize: 12,
    fontWeight: "600",
  },
  startCta: {
    minHeight: 46,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  startCtaText: {
    fontSize: 15.5,
    fontWeight: "600",
  },
  ctaPreviewRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 2,
  },
  ctaBranch: {
    flex: 1,
    fontFamily: MONO,
    fontSize: 11.5,
  },
  ctaAgent: {
    fontSize: 11.5,
    flexShrink: 0,
  },
  stateWrap: {
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 20,
  },
  sheetBackdropWrap: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0,0,0,0.5)",
  },
  sheetBackdrop: {
    flex: 1,
  },
  editSheet: {
    maxHeight: "88%",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 10,
  },
  grabber: {
    width: 38,
    height: 5,
    borderRadius: 3,
    alignSelf: "center",
    marginBottom: 12,
  },
  editHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 12,
  },
  editTitle: {
    fontSize: 17,
    fontWeight: "700",
  },
  closeIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  editBody: {
    gap: 12,
    paddingBottom: 8,
  },
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.6,
  },
  textInput: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  textArea: {
    minHeight: 110,
    maxHeight: 200,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    textAlignVertical: "top",
  },
  priorityRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  priorityChip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  priorityChipText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  stateToggleRow: {
    alignItems: "flex-start",
  },
  editError: {
    fontSize: 13,
    lineHeight: 18,
  },
});
