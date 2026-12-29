import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Clock,
  GitPullRequest,
  Layers,
  Loader2,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  SkipForward,
  Terminal,
  TimerOff,
  Trash2,
  Webhook,
  X,
} from "lucide-react-native";
import { canStopTicket, deleteTicketsWarning, outsideMergeText, pausedTicketsNotice, stopTicketQuestion, ticketActive, ticketCounts, ticketRun, ticketSpend, ticketsMayChange, waitingFirst, type TicketRun } from "@terminalx/portable/ticketRuns";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import { TicketRunText, TicketSummary, ticketTitle } from "@mobile/components/automations/TicketRuns";
import { formatAgentLabel } from "@mobile/components/host-admin/format";
import {
  editableHere,
  normalizeLocalAutomation,
  startedByTickets,
  useAutomations,
  type AutomationSource,
  type UnifiedAutomation,
  type UnifiedAutomationRun,
} from "@mobile/data/use-automations";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { useSplitPane } from "@mobile/ui/split-pane-context";
import { useTheme } from "@mobile/ui/theme";
import {
  formatCompletionPolicy,
  formatDuration,
  formatMissedRunPolicy,
  formatNextRun,
  formatRelativeTime,
  formatRunTitle,
  formatTriggerName,
  orgRoleCanManage,
  runStatusMeta,
  toneColors,
  triggerBadgeMeta,
  type TriggerBadgeIcon,
} from "@mobile/components/automations/automation-format";

/** How often tickets on screen are read again while one is at work, may come, or a VM is still on. */
const TICKETS_REFRESH_MS = 30_000;

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

function renderTriggerIcon(icon: TriggerBadgeIcon, color: string) {
  switch (icon) {
    case "cron":
      return <Clock size={13} color={color} />;
    case "githubIssue":
      return <CircleDot size={13} color={color} />;
    case "githubPr":
      return <GitPullRequest size={13} color={color} />;
    case "linearIssue":
      return <Layers size={13} color={color} />;
    case "jiraIssue":
      return <CircleDot size={13} color={color} />;
    case "webhook":
      return <Webhook size={13} color={color} />;
    case "schedule":
    default:
      return <CalendarClock size={13} color={color} />;
  }
}

export interface AutomationDetailViewProps {
  automationId?: string;
  source?: string;
  orgId?: string;
  embedded?: boolean;
  onDeleted?: () => void;
}

function AutomationDetailScreen() {
  const params = useLocalSearchParams<{
    automationId?: string;
    source?: string;
    orgId?: string;
  }>();
  return (
    <AutomationDetailView
      automationId={params.automationId}
      source={params.source}
      orgId={params.orgId}
    />
  );
}

export function AutomationDetailView({
  automationId: propAutomationId,
  source: propSource,
  orgId: propOrgId,
  embedded = false,
  onDeleted,
}: AutomationDetailViewProps) {
  const router = useRouter();
  const split = useSplitPane();
  const isEmbedded = embedded || split.isEmbeddedInSplit;
  const params = {
    automationId: propAutomationId,
    source: propSource,
    orgId: propOrgId,
  };
  const app = useApp();
  const cloudCatalog = useCloudCatalog();
  const cloudSnapshot = useCatalogSnapshot(cloudCatalog);
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const automationId = params.automationId ?? "";
  const preferredSource: AutomationSource | null =
    params.source === "local" || params.source === "organization" ? params.source : null;

  const organizations = useMemo(
    () => cloudSnapshot.organizations.map((entry) => entry.organization),
    [cloudSnapshot.organizations],
  );
  const orgId = params.orgId ?? organizations[0]?.orgId ?? null;
  const activeOrg = useMemo(
    () => organizations.find((org) => org.orgId === orgId) ?? null,
    [organizations, orgId],
  );

  const linked = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Local Mac";

  const state = useAutomations({
    hostApi: linked ? app.api : null,
    cloudApi: cloudCatalog?.api ?? null,
    orgId,
  });

  const [directLocal, setDirectLocal] = useState<UnifiedAutomation | null>(null);
  const [runs, setRuns] = useState<UnifiedAutomationRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const runLooks = useRef(0);
  const [actionNotice, setActionNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const automation = useMemo(() => {
    const found = state.automations.find(
      (item) =>
        item.id === automationId &&
        (!preferredSource || item.source === preferredSource),
    );
    if (found) return found;
    if (directLocal && directLocal.id === automationId) return directLocal;
    return null;
  }, [automationId, directLocal, preferredSource, state.automations]);

  // Fallback fetch via automations.get when navigating directly via deep link.
  useEffect(() => {
    if (
      !automationId ||
      automation ||
      preferredSource === "organization" ||
      !linked ||
      !state.localSupported ||
      typeof app.api?.automationsGet !== "function"
    ) {
      return;
    }
    let active = true;
    void app.api
      .automationsGet({ id: automationId })
      .then((res) => {
        if (active && res?.automation) {
          setDirectLocal(normalizeLocalAutomation(res.automation));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [app.api, automation, automationId, linked, preferredSource, state.localSupported]);

  const loadRuns = useCallback(
    // `quiet`: nobody asked for this look, so what was read last stays on screen until there is something newer.
    // Two looks may cross; only the newest counts, so a stopped ticket does not come back for a while.
    async (target: UnifiedAutomation, quiet = false) => {
      const look = ++runLooks.current;
      if (!quiet) {
        setRunsLoading(true);
        setRunsError(null);
      }
      try {
        const loaded = await state.loadRunHistory(target, 50);
        if (look !== runLooks.current) return;
        setRuns(loaded);
        setRunsError(null);
      } catch (cause: unknown) {
        if (!quiet && look === runLooks.current) setRunsError(cause instanceof Error ? cause.message : "Could not load run history.");
      } finally {
        if (!quiet) setRunsLoading(false);
      }
    },
    [state.loadRunHistory],
  );

  useEffect(() => {
    if (!automation) return;
    void loadRuns(automation);
  }, [automation?.key, loadRuns]);

  useFocusEffect(
    useCallback(() => {
      void state.refresh();
    }, [state.refresh]),
  );

  // Phases change, and a VM is switched off, without anybody here doing anything.
  // Also before the first ticket has come, while the automation is active.
  const watching = (automation?.organization ? ticketsMayChange(automation.organization) : false) || runs.some((run) => { const ticket = run.organization ? ticketRun(run.organization) : null; return ticket !== null && ticketActive(ticket); });
  useFocusEffect(
    useCallback(() => {
      if (!watching || !automation) return undefined;
      const timer = setInterval(() => {
        void state.refresh();
        void loadRuns(automation, true);
      }, TICKETS_REFRESH_MS);
      return () => clearInterval(timer);
    }, [watching, automation?.key, state.refresh, loadRuns]),
  );

  const canManageOrg = activeOrg ? orgRoleCanManage(activeOrg.role) : state.orgSupported;
  const canMutate = automation
    ? automation.source === "local"
      ? state.canDriveLocal && !state.localOffline
      : canManageOrg
    : false;

  const handleRefresh = async () => {
    setRefreshing(true);
    setActionNotice(null);
    try {
      await state.refresh();
      if (automation) await loadRuns(automation);
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggle = async (next: boolean) => {
    if (!automation) return;
    setActionNotice(null);
    const res = await state.toggleAutomation(automation, next);
    if (!res.ok) {
      setActionNotice({ tone: "danger", text: res.message });
    } else if (directLocal && res.value.source === "local") {
      setDirectLocal(res.value);
    } else if (!next && ofTickets) {
      const text = pausedTicketsNotice(ticketCounts(orgAuto?.tickets));
      if (text) setActionNotice({ tone: "success", text });
    }
  };

  const handleRunNow = async () => {
    if (!automation || !canMutate) return;
    setActionNotice(null);
    const res = await state.runAutomationNow(automation);
    if (!res.ok) {
      setActionNotice({ tone: "danger", text: res.message });
      return;
    }
    setActionNotice({
      tone: "success",
      text:
        automation.source === "local"
          ? `Started run ${res.value.local ? `#${res.value.local.runNumber}` : "now"}.`
          : "Queued cloud schedule run.",
    });
    setRuns((prev) => [res.value, ...prev.filter((entry) => entry.runId !== res.value.runId)]);
  };

  const performDelete = async () => {
    if (!automation) return;
    setActionNotice(null);
    const res = await state.deleteAutomation(automation);
    if (!res.ok) {
      setActionNotice({ tone: "danger", text: res.message });
      return;
    }
    if (isEmbedded) {
      onDeleted?.();
    } else {
      router.back();
    }
  };

  const confirmDelete = () => {
    if (!automation || !canMutate) return;
    Alert.alert(
      `Delete "${automation.name}"?`,
      ["This removes the automation schedule and stops future runs.", ofTickets ? deleteTicketsWarning(ticketCounts(orgAuto?.tickets)) : null].filter(Boolean).join(" "),
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => void performDelete() },
      ],
    );
  };

  const confirmStop = (run: UnifiedAutomationRun, ticket: TicketRun) => {
    if (!automation || !canMutate) return;
    const question = stopTicketQuestion(ticket);
    Alert.alert(
      question.title,
      question.body,
      [
        { text: "Keep it", style: "cancel" },
        {
          text: ticket.over ? question.action : "Stop",
          style: "destructive",
          onPress: () => {
            setActionNotice(null);
            void state.stopTicketRun(automation, run.runId).then((res) => {
              if (res.ok) setRuns((prev) => prev.map((entry) => (entry.runId === res.value.runId ? res.value : entry)));
              else setActionNotice({ tone: "danger", text: res.message });
              // The counts above, and a ticket that took the free place.
              void state.refresh();
              void loadRuns(automation);
            });
          },
        },
      ],
    );
  };

  const openEdit = () => {
    if (!automation) return;
    router.push({
      pathname: "/automations/edit",
      params: {
        id: automation.id,
        source: automation.source,
        ...(automation.orgId ? { orgId: automation.orgId } : orgId ? { orgId } : {}),
      },
    });
  };

  const openRunTranscript = (run: UnifiedAutomationRun) => {
    if (!run.sessionId) return;
    router.push({
      pathname: "/session/[sessionId]",
      params: {
        sessionId: run.sessionId,
        ...(run.tabId ? { tabId: run.tabId } : {}),
      },
    });
  };

  const subtitle = automation
    ? automation.source === "local"
      ? ["Local", hostName, automation.projectName].filter(Boolean).join(" · ")
      : ["Organization", activeOrg?.name ?? "TerminalX Cloud"].filter(Boolean).join(" · ")
    : "";

  const badge = automation ? triggerBadgeMeta(automation) : null;
  const badgeColors = badge ? toneColors(palette, badge.tone) : null;

  const localAuto = automation?.local ?? null;
  const orgAuto = automation?.organization ?? null;
  const ofTickets = startedByTickets(orgAuto);
  const editable = !orgAuto || editableHere(orgAuto);
  const spend = ticketSpend(orgAuto?.spend) ?? (orgAuto?.estimate?.currency ? { currency: orgAuto.estimate.currency, mixed: false } : null);

  const pollInterval =
    localAuto?.issueTrigger?.pollIntervalMinutes ??
    localAuto?.eventTrigger?.pollIntervalMinutes ??
    null;
  const maxRunsPerDay =
    localAuto?.issueTrigger?.maxRunsPerDay ??
    localAuto?.eventTrigger?.maxRunsPerDay ??
    orgAuto?.estimate?.maxRunsPerDay ??
    null;

  const nextRunText = automation?.enabled ? formatNextRun(automation.nextRunAt) : "Paused";
  const scheduleSummaryLine = [
    pollInterval ? `Polls every ${pollInterval} min` : automation?.triggerLabel,
    nextRunText,
  ]
    .filter(Boolean)
    .join(" · ");

  const agentSummaryLine = automation
    ? [
        automation.model
          ? `${formatAgentLabel(automation.agent)} · ${automation.model}`
          : formatAgentLabel(automation.agent),
        localAuto
          ? localAuto.workspace === "newWorktree"
            ? "New worktree"
            : "Existing session"
          : orgAuto
            ? orgAuto.workspaceMode === "fresh"
              ? ofTickets ? "A VM per ticket" : "Fresh workspace"
              : "Existing workspace"
            : null,
        maxRunsPerDay && !ofTickets ? `Max ${maxRunsPerDay}/day` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  // The limits of a timer's runs say nothing about tickets, whose own are set on a computer.
  const timeoutLabel = ofTickets ? null : localAuto
    ? localAuto.runTimeoutMinutes
      ? `Timeout: ${localAuto.runTimeoutMinutes}m`
      : "Timeout: None"
    : orgAuto
      ? `Max run: ${orgAuto.maxRunMinutes}m`
      : null;

  const graceLabel = ofTickets ? null : localAuto
    ? localAuto.missedRunGraceMinutes > 0
      ? `Grace: ${localAuto.missedRunGraceMinutes}m`
      : "Missed: Skip"
    : orgAuto
      ? `Missed: ${formatMissedRunPolicy(orgAuto.missedRunPolicy)}`
      : null;

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      {isEmbedded ? null : <Stack.Screen options={{ title: automation?.name ?? "Automation", headerShown: false }} />}

      {/* Sticky Header */}
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top + 6,
            backgroundColor: palette.page,
            borderBottomColor: palette.border,
          },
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
            label="Back to Automations"
            size={40}
            icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
            onPress={() => router.back()}
          />
        )}

        <View style={styles.headerTitleCol}>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[styles.headerTitle, { color: palette.ink }]}
          >
            {automation?.name ?? "Automation"}
          </Text>
          {subtitle ? (
            <Text numberOfLines={1} style={[styles.headerSub, { color: palette.muted }]}>
              {subtitle}
            </Text>
          ) : null}
        </View>

        {automation && canMutate && editable ? (
          <Pressable
            testID="detail-edit-button"
            accessibilityRole="button"
            accessibilityLabel="Edit automation"
            onPress={openEdit}
            style={({ pressed }) => [
              styles.editPill,
              {
                backgroundColor: pressed ? palette.selected : palette.raised,
                borderColor: palette.border,
              },
            ]}
          >
            <Text style={[styles.editPillText, { color: palette.ink }]}>Edit</Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 28 }]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handleRefresh()}
            tintColor={palette.accent}
          />
        }
      >
        {state.loading && !automation ? (
          <EmptyState
            busy
            title="Loading automation…"
            detail="Reading schedule configuration and recent runs."
          />
        ) : !automation ? (
          <Card style={styles.notFoundCard}>
            <EmptyState
              title="Automation not found"
              detail="It may have been deleted or belongs to a computer that is currently offline."
              icon={(color) => <CalendarClock size={26} color={color} />}
            />
            {!isEmbedded ? (
              <Button label="Back to Automations" kind="secondary" onPress={() => router.back()} />
            ) : split.sidebarCollapsed && split.onToggleSidebar ? (
              <Button label="Show sidebar" kind="secondary" onPress={split.onToggleSidebar} />
            ) : null}
          </Card>
        ) : (
          <>
            {!canMutate ? (
              <Notice
                testID="detail-readonly-notice"
                tone="info"
                title="View-only access"
                text={
                  automation.source === "local"
                    ? "Connect as a Driver device to toggle, edit, run, or delete local automations."
                    : "Organization owner or admin permissions are required to modify cloud schedules."
                }
                icon={(color) => <Lock size={16} color={color} />}
              />
            ) : null}

            {orgAuto?.state === "paused" && orgAuto.pausedReason === "merged-outside" ? (
              <Notice testID="detail-outside-merge" tone="warning" title="Look before you resume" text={outsideMergeText(orgAuto.pausedDetail)} />
            ) : null}

            {actionNotice ? (
              <Notice
                testID="detail-action-notice"
                tone={actionNotice.tone}
                text={actionNotice.text}
              />
            ) : null}

            {/* Hero Detail Card */}
            <Card testID="automation-detail-card" style={styles.heroCard}>
              <View style={styles.heroTopRow}>
                <View style={styles.flex}>
                  {badge && badgeColors ? (
                    <View style={styles.badges}>
                      <View
                        style={[
                          styles.badgePill,
                          { backgroundColor: badgeColors.bg, borderColor: badgeColors.border },
                        ]}
                      >
                        {renderTriggerIcon(badge.icon, badge.icon === "cron" ? palette.accent : badgeColors.fg)}
                        <Text
                          style={[
                            styles.badgePillText,
                            badge.icon === "cron" ? styles.monoText : null,
                            { color: badge.icon === "cron" ? palette.ink : badgeColors.fg },
                          ]}
                        >
                          {badge.label}
                        </Text>
                      </View>
                      {badge.detail ? (
                        <View style={[styles.detailChip, { backgroundColor: palette.raised }]}>
                          <Text numberOfLines={1} style={[styles.detailChipText, { color: palette.muted }]}>
                            {badge.detail}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  {/* A ticket automation's trigger is its badge; it has no next run to add to it. */}
                  {ofTickets && automation.enabled ? null : (
                    <Text style={[styles.scheduleLine, { color: palette.ink }]}>
                      {ofTickets ? nextRunText : scheduleSummaryLine}
                    </Text>
                  )}
                  <Text style={[styles.agentLine, { color: palette.muted }]}>
                    {agentSummaryLine}
                  </Text>
                </View>

                <Switch
                  testID="detail-enabled-switch"
                  accessibilityLabel={`Enable ${automation.name}`}
                  value={automation.enabled}
                  disabled={!canMutate || state.mutating}
                  onValueChange={(next) => void handleToggle(next)}
                  trackColor={{ false: palette.selected, true: palette.accent }}
                />
              </View>

              {orgAuto ? <TicketSummary schedule={orgAuto} /> : null}
              {!editable ? (
                <Text testID="detail-edit-elsewhere" style={[styles.agentLine, { color: palette.muted }]}>
                  Its settings are changed in TerminalX on a computer.
                </Text>
              ) : null}

              {/* Run Now Primary Action. Without a ticket there is nothing for a ticket automation to run on. */}
              {ofTickets ? null : (
                <Button
                  testID="detail-run-now-button"
                  label={state.mutating ? "Starting…" : "Run Now"}
                  disabled={!canMutate || state.mutating}
                  icon={(color) => <Play size={16} color={color} />}
                  onPress={() => void handleRunNow()}
                />
              )}

              {/* Policy Summary Pills */}
              <View style={styles.policyRow}>
                {localAuto?.precheck ? (
                  <View
                    style={[
                      styles.policyPill,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Terminal size={11} color={palette.accent} />
                    <Text style={[styles.policyPillMono, { color: palette.muted }]}>
                      Precheck: {localAuto.precheck.timeoutSeconds}s
                    </Text>
                  </View>
                ) : null}
                {timeoutLabel ? (
                  <View
                    style={[
                      styles.policyPill,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.policyPillText, { color: palette.muted }]}>
                      {timeoutLabel}
                    </Text>
                  </View>
                ) : null}
                {graceLabel ? (
                  <View
                    style={[
                      styles.policyPill,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.policyPillText, { color: palette.muted }]}>
                      {graceLabel}
                    </Text>
                  </View>
                ) : null}
                {localAuto?.keepLatestRunVisible ? (
                  <View
                    style={[
                      styles.policyPill,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.policyPillText, { color: palette.muted }]}>
                      Keep latest visible
                    </Text>
                  </View>
                ) : null}
                {orgAuto?.completionPolicy && !ofTickets ? (
                  <View
                    style={[
                      styles.policyPill,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.policyPillText, { color: palette.muted }]}>
                      After run: {formatCompletionPolicy(orgAuto.completionPolicy)}
                    </Text>
                  </View>
                ) : null}
              </View>
            </Card>

            {/* Prompt Preview & Precheck Command Card */}
            <Card testID="automation-prompt-card" style={styles.promptCard}>
              <View style={styles.promptHeader}>
                <Text style={[styles.cardSectionLabel, { color: palette.muted }]}>
                  PROMPT &amp; PRECHECK
                </Text>
                {localAuto && localAuto.prompt.length > 140 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setPromptExpanded((value) => !value)}
                  >
                    <Text style={[styles.expandLink, { color: palette.accent }]}>
                      {promptExpanded ? "Collapse" : "Expand"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {localAuto ? (
                <Text
                  numberOfLines={promptExpanded ? undefined : 4}
                  style={[styles.promptText, { color: palette.ink }]}
                >
                  {localAuto.prompt}
                </Text>
              ) : orgAuto ? (
                <Text style={[styles.promptText, { color: palette.muted }]}>
                  {orgAuto.promptBytes > 0
                    ? `Encrypted cloud prompt (${orgAuto.promptBytes} bytes).${editable ? " Edit to replace the prompt." : ""}`
                    : "Cloud prompt configured on TerminalX Cloud."}
                </Text>
              ) : null}

              {localAuto?.precheck?.command ? (
                <View
                  testID="detail-precheck-command"
                  style={[
                    styles.precheckBox,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <Terminal size={13} color={palette.accent} />
                  <Text selectable style={[styles.precheckCommand, { color: palette.ink }]}>
                    {localAuto.precheck.command}
                  </Text>
                </View>
              ) : null}

              {/* Reporting tags */}
              {localAuto?.eventTrigger?.source.kind === "linearIssue" ? (
                <View style={styles.reportingRow}>
                  {localAuto.eventTrigger.source.report.comment ? (
                    <View
                      style={[
                        styles.reportTag,
                        { backgroundColor: toneColors(palette, "success").bg },
                      ]}
                    >
                      <Text style={[styles.reportTagText, { color: palette.success }]}>
                        Comment on Linear
                      </Text>
                    </View>
                  ) : null}
                  {localAuto.eventTrigger.source.report.moveToStateName ? (
                    <View style={[styles.reportTag, { backgroundColor: palette.raised }]}>
                      <Text style={[styles.reportTagText, { color: palette.muted }]}>
                        Move → {localAuto.eventTrigger.source.report.moveToStateName}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {localAuto?.issueTrigger ? (
                <View style={styles.reportingRow}>
                  {localAuto.issueTrigger.report.comment ? (
                    <View
                      style={[
                        styles.reportTag,
                        { backgroundColor: toneColors(palette, "success").bg },
                      ]}
                    >
                      <Text style={[styles.reportTagText, { color: palette.success }]}>
                        Comment on GitHub
                      </Text>
                    </View>
                  ) : null}
                  {localAuto.issueTrigger.report.openPr ? (
                    <View style={[styles.reportTag, { backgroundColor: palette.raised }]}>
                      <Text style={[styles.reportTagText, { color: palette.muted }]}>
                        Open PR
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </Card>

            {/* Run History List */}
            <View testID="run-history-section" style={styles.section}>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionTitle, { color: palette.muted }]}>
                  {ofTickets ? `TICKETS · ${runs.length}` : `RUN HISTORY · ${runs.length} ${runs.length === 1 ? "RUN" : "RUNS"}`}
                </Text>
                <Text style={[styles.sectionMeta, { color: palette.muted }]}>
                  {ofTickets ? "" : "Tap to open transcript"}
                </Text>
              </View>

              {runsError ? (
                <Notice
                  tone="danger"
                  text={runsError}
                  action={{ label: "Retry", onPress: () => void loadRuns(automation) }}
                />
              ) : runsLoading && runs.length === 0 ? (
                <Card style={styles.emptyRunsCard}>
                  <Text style={[styles.emptyRunsText, { color: palette.muted }]}>
                    Loading run history…
                  </Text>
                </Card>
              ) : runs.length === 0 ? (
                <Card testID="run-history-empty" style={styles.emptyRunsCard}>
                  <Text style={[styles.emptyRunsText, { color: palette.muted }]}>
                    {ofTickets ? "No ticket has started yet." : "No runs recorded yet. Tap Run Now to test this automation."}
                  </Text>
                </Card>
              ) : (
                <Card>
                  {(ofTickets ? waitingFirst(runs, (run) => (run.organization ? ticketRun(run.organization) : null)) : runs).map((run, index) => {
                    const ticket = run.organization ? ticketRun(run.organization) : null;
                    if (ticket) {
                      return (
                        <View
                          key={run.key}
                          testID={`run-row-${run.runId}`}
                          style={[
                            styles.runRow,
                            index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                          ]}
                        >
                          <TicketRunText ticket={ticket} spend={spend} category={run.error} />
                          {canMutate && canStopTicket(ticket) ? (
                            <Pressable
                              testID={`stop-ticket-${run.runId}`}
                              accessibilityRole="button"
                              accessibilityLabel={`Stop ${ticketTitle(ticket)}`}
                              accessibilityState={{ disabled: state.mutating }}
                              disabled={state.mutating}
                              hitSlop={6}
                              onPress={() => confirmStop(run, ticket)}
                              style={({ pressed }) => [
                                styles.editPill,
                                { backgroundColor: pressed ? palette.selected : palette.raised, borderColor: palette.border },
                              ]}
                            >
                              <Text style={[styles.editPillText, { color: palette.danger }]}>Stop</Text>
                            </Pressable>
                          ) : null}
                        </View>
                      );
                    }
                    const status = runStatusMeta(run.status);
                    const sColors = toneColors(palette, status.tone);
                    const when =
                      formatRelativeTime(run.endedAt ?? run.startedAt ?? run.scheduledFor) ?? "Recent";
                    const duration = formatDuration(run.startedAt, run.endedAt);
                    const canOpen = Boolean(run.sessionId);
                    const title = formatRunTitle(run);

                    const subParts = [
                      run.error
                        ? run.error
                        : run.local?.status === "skippedPrecheck" && run.local.precheck
                          ? `Precheck exit ${run.local.precheck.exitCode ?? 0} (${(run.local.precheck.durationMs / 1000).toFixed(1)}s)`
                          : formatTriggerName(run.trigger),
                      run.local?.changedFiles
                        ? `${run.local.changedFiles} ${run.local.changedFiles === 1 ? "file" : "files"}`
                        : null,
                      when,
                      duration,
                      !canOpen ? "No session created" : null,
                    ].filter(Boolean);

                    const rowInner = (
                      <>
                        <View style={[styles.runIconBox, { backgroundColor: sColors.bg }]}>
                          {status.bucket === "running" ? (
                            <Loader2 size={15} color={sColors.fg} />
                          ) : status.bucket === "ok" ? (
                            <Check size={15} color={sColors.fg} />
                          ) : status.tone === "warning" ? (
                            <TimerOff size={15} color={sColors.fg} />
                          ) : status.bucket === "failed" ? (
                            <X size={15} color={sColors.fg} />
                          ) : (
                            <SkipForward size={14} color={sColors.fg} />
                          )}
                        </View>

                        <View style={styles.flex}>
                          <View style={styles.runTopLine}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.runTitle,
                                { color: canOpen ? palette.ink : palette.muted },
                              ]}
                            >
                              {title}
                            </Text>
                            <View style={[styles.runStatusPill, { backgroundColor: sColors.bg }]}>
                              <Text style={[styles.runStatusPillText, { color: sColors.fg }]}>
                                {status.label}
                              </Text>
                            </View>
                          </View>
                          <Text
                            numberOfLines={2}
                            style={[
                              styles.runMeta,
                              { color: status.bucket === "failed" && run.error ? palette.danger : palette.muted },
                            ]}
                          >
                            {subParts.join(" · ")}
                          </Text>
                        </View>

                        {canOpen ? (
                          <ChevronRight
                            size={17}
                            color={status.bucket === "running" ? palette.accent : palette.faint}
                          />
                        ) : null}
                      </>
                    );

                    const borderStyle =
                      index > 0
                        ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }
                        : null;

                    if (canOpen) {
                      return (
                        <Pressable
                          key={run.key}
                          testID={`run-row-${run.runId}`}
                          accessibilityRole="button"
                          accessibilityLabel={`${title}, ${status.label}, open transcript`}
                          onPress={() => openRunTranscript(run)}
                          style={({ pressed }) => [
                            styles.runRow,
                            borderStyle,
                            pressed ? { backgroundColor: palette.raised } : null,
                          ]}
                        >
                          {rowInner}
                        </Pressable>
                      );
                    }

                    return (
                      <View
                        key={run.key}
                        testID={`run-row-${run.runId}`}
                        style={[styles.runRow, borderStyle]}
                      >
                        {rowInner}
                      </View>
                    );
                  })}
                </Card>
              )}
            </View>

            {/* Destructive Delete Action */}
            {canMutate ? (
              <Button
                testID="detail-delete-button"
                label="Delete Automation"
                kind="danger"
                disabled={state.mutating}
                icon={(color) => <Trash2 size={16} color={color} />}
                onPress={confirmDelete}
              />
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.2,
  },
  headerSub: {
    fontSize: 12.5,
    marginTop: 2,
  },
  editPill: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  editPillText: {
    fontSize: 13.5,
    fontWeight: "600",
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: 16,
    gap: 14,
  },
  notFoundCard: {
    padding: 16,
    gap: 12,
  },
  heroCard: {
    padding: 16,
    gap: 12,
  },
  heroTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  badges: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  badgePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badgePillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  monoText: {
    fontFamily: MONO,
    fontSize: 11.5,
  },
  detailChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 7,
    maxWidth: 180,
  },
  detailChipText: {
    fontSize: 12,
    fontWeight: "500",
  },
  scheduleLine: {
    fontSize: 13.5,
    marginTop: 8,
    fontVariant: ["tabular-nums"],
  },
  agentLine: {
    fontSize: 12.5,
    marginTop: 2,
  },
  policyRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 2,
  },
  policyPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  policyPillMono: {
    fontFamily: MONO,
    fontSize: 11.5,
  },
  policyPillText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  promptCard: {
    padding: 14,
    gap: 8,
  },
  promptHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  cardSectionLabel: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  expandLink: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  promptText: {
    fontSize: 13.5,
    lineHeight: 20,
  },
  precheckBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  precheckCommand: {
    fontFamily: MONO,
    fontSize: 12.5,
    flex: 1,
  },
  reportingRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 2,
  },
  reportTag: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  reportTagText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  section: {
    gap: 8,
  },
  sectionHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  sectionMeta: {
    fontSize: 12,
  },
  emptyRunsCard: {
    padding: 16,
  },
  emptyRunsText: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  runRow: {
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  runIconBox: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  runTopLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  runTitle: {
    fontSize: 14.5,
    fontWeight: "600",
    flexShrink: 1,
  },
  runStatusPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  runStatusPillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  runMeta: {
    fontSize: 12.5,
    marginTop: 2,
    fontVariant: ["tabular-nums"],
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
});

export default withTextSizePage(AutomationDetailScreen);
