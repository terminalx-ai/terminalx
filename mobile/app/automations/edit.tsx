import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Cloud, Laptop, Lock, Trash2 } from "lucide-react-native";
import {
  ORG_SCHEDULE_GITHUB_EVENTS,
  ORG_SCHEDULE_MODES,
  type CloudOrgScheduleCreateInput,
  type CloudOrgScheduleGithubEvent,
  type CloudOrgScheduleMode,
  type CloudOrgScheduleUpdateInput,
} from "@mobile/cloud/api";
import { useCatalogSnapshot, useCloudCatalog } from "@mobile/cloud/CloudProvider";
import type {
  AutomationWorkspace,
  IssueEvent,
  NewSessionOptions,
  PhoneAutomationInput,
  PullRequestEvent,
  SchedulePreset,
} from "@mobile/data/host-api";
import {
  editableHere,
  knownGithubEvent,
  useAutomations,
  type AutomationSource,
} from "@mobile/data/use-automations";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import {
  orgRoleCanManage,
  parseCommaList,
  presetToCronPreview,
  toneColors,
} from "@mobile/components/automations/automation-format";
import { switchColors } from "@mobile/ui/switch-colors";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

type FormTriggerKind =
  | "schedule"
  | "cron"
  | "githubIssue"
  | "githubPr"
  | "linearIssue"
  | "jiraIssue"
  | "webhook";

const LOCAL_TRIGGER_OPTIONS: readonly { key: FormTriggerKind; label: string }[] = [
  { key: "schedule", label: "Schedule" },
  { key: "cron", label: "Cron" },
  { key: "githubIssue", label: "GitHub issue" },
  { key: "githubPr", label: "GitHub PR" },
  { key: "linearIssue", label: "Linear issue" },
  { key: "jiraIssue", label: "Jira issue" },
];

const ORG_TRIGGER_OPTIONS: readonly { key: FormTriggerKind; label: string }[] = [
  { key: "schedule", label: "Schedule" },
  { key: "githubPr", label: "GitHub PR / issue" },
  { key: "webhook", label: "Webhook" },
];

/** What starts by itself and what waits for a yes on the computer, as the runtime decides it. */
function triggerApprovalNote(kind: FormTriggerKind, desktopIssueSearch: boolean): string | null {
  switch (kind) {
    case "githubIssue":
      return desktopIssueSearch
        ? "Every matching issue starts without asking, whoever opened it."
        : "Each issue waits for your approval on the Automations page on your computer. To have issues start without asking, make the automation there.";
    case "linearIssue":
    case "jiraIssue":
      return "Each issue waits for your approval on the Automations page on your computer before it starts.";
    case "githubPr":
      return "Each pull request waits for your approval on the Automations page on your computer before it starts.";
    default:
      return null;
  }
}

/** Whether a saved automation starts an Autopilot run; its switches are set on the computer. */
function autopilotIsOn(pipeline: unknown): boolean {
  if (!pipeline || typeof pipeline !== "object") return false;
  const { autoMerge, resolveConflicts, trial } = pipeline as Record<string, unknown>;
  return autoMerge === true || resolveConflicts === true || trial === true;
}

const SCHEDULE_PRESETS: readonly { key: SchedulePreset; label: string }[] = [
  { key: "hourly", label: "Hourly" },
  { key: "daily", label: "Daily" },
  { key: "weekdays", label: "Weekdays" },
  { key: "weekly", label: "Weekly" },
];

const WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const;
const ISSUE_LIFECYCLE_EVENTS: readonly IssueEvent[] = ["created", "updated", "deleted"];
const LOCAL_PR_EVENTS: readonly PullRequestEvent[] = [
  "opened",
  "pushed",
  "updated",
  "closed",
  "reviewRequested",
  "checkFailed",
];
const ORG_PR_EVENTS = ORG_SCHEDULE_GITHUB_EVENTS;
const DEFAULT_AGENTS = ["claude", "codex", "cursor"] as const;
const TIMEOUT_PRESETS: readonly (number | null)[] = [10, 20, 30, 60, null];
const GRACE_PRESETS: readonly number[] = [0, 15, 30, 60];

const ORG_MODE_LABELS: Record<CloudOrgScheduleMode, string> = {
  plan: "Plan",
  manual: "Manual",
  auto: "Auto",
  acceptEdits: "Accept edits",
  bypassPermissions: "Full access",
};

const PR_EVENT_LABELS: Record<string, string> = {
  opened: "Opened",
  pushed: "Pushed",
  merged: "Merged",
  updated: "Updated",
  closed: "Closed",
  reviewRequested: "Review requested",
  checkFailed: "Check failed",
  issueOpened: "Issue opened",
  issueEdited: "Issue edited",
  issueDeleted: "Issue deleted",
  issueClosed: "Issue closed",
};

const ISSUE_EVENT_LABELS: Record<IssueEvent, string> = {
  created: "Created",
  updated: "Updated",
  deleted: "Deleted",
};

function formatAutomationAgentLabel(id: string): string {
  switch (id.toLowerCase()) {
    case "claude":
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    default:
      return id.length > 0 ? id[0]!.toUpperCase() + id.slice(1) : id;
  }
}

function AutomationEditScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    id?: string;
    source?: string;
    scope?: string;
    orgId?: string;
  }>();
  const app = useApp();
  const cloudCatalog = useCloudCatalog();
  const cloudSnapshot = useCatalogSnapshot(cloudCatalog);
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const editingId = params.id ?? null;
  const isEditing = Boolean(editingId);
  const initialSource: AutomationSource =
    params.source === "organization" || params.scope === "organization" ? "organization" : "local";

  const organizations = useMemo(
    () => cloudSnapshot.organizations.map((entry) => entry.organization),
    [cloudSnapshot.organizations],
  );
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(
    params.orgId ?? organizations[0]?.orgId ?? null,
  );

  useEffect(() => {
    if (selectedOrgId && organizations.some((org) => org.orgId === selectedOrgId)) return;
    if (params.orgId) {
      setSelectedOrgId(params.orgId);
      return;
    }
    const preferred =
      organizations.find((org) => orgRoleCanManage(org.role)) ?? organizations[0] ?? null;
    setSelectedOrgId(preferred?.orgId ?? null);
  }, [organizations, params.orgId, selectedOrgId]);

  const activeOrgEntry = useMemo(
    () => cloudSnapshot.organizations.find((entry) => entry.organization.orgId === selectedOrgId) ?? null,
    [cloudSnapshot.organizations, selectedOrgId],
  );
  const orgWorkspaces = useMemo(
    () => activeOrgEntry?.workspaces.map((item) => item.workspace) ?? [],
    [activeOrgEntry],
  );

  const linked = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Local Mac";

  const state = useAutomations({
    hostApi: linked ? app.api : null,
    cloudApi: cloudCatalog?.api ?? null,
    orgId: selectedOrgId,
  });

  const existing = useMemo(() => {
    if (!editingId) return null;
    return (
      state.automations.find(
        (item) =>
          item.id === editingId &&
          (!params.source || item.source === params.source),
      ) ?? null
    );
  }, [editingId, params.source, state.automations]);

  const [sessionOptions, setSessionOptions] = useState<NewSessionOptions | null>(null);

  useEffect(() => {
    if (!linked || typeof app.api?.newSessionOptions !== "function") return;
    let active = true;
    void app.api
      .newSessionOptions()
      .then((opts) => {
        if (active && opts) setSessionOptions(opts);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [app.api, linked]);

  // Core form fields
  const [source, setSource] = useState<AutomationSource>(initialSource);
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState<string | undefined>(undefined);
  const [workspaceId, setWorkspaceId] = useState<string>("");
  const [workspace, setWorkspace] = useState<AutomationWorkspace>("newWorktree");
  const [agent, setAgent] = useState("claude");
  const [model, setModel] = useState("");
  const [orgMode, setOrgMode] = useState<CloudOrgScheduleMode>("auto");

  // Trigger fields
  const [triggerKind, setTriggerKind] = useState<FormTriggerKind>("schedule");
  const [schedulePreset, setSchedulePreset] = useState<SchedulePreset>("weekdays");
  const [hour, setHour] = useState("9");
  const [minute, setMinute] = useState("0");
  const [weekdays, setWeekdays] = useState<string[]>(["MON"]);
  const [timezone, setTimezone] = useState("UTC");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");

  // GitHub issue / PR / Linear / Jira event trigger fields
  const [githubRepo, setGithubRepo] = useState("");
  const [githubQuery, setGithubQuery] = useState("");
  const [issueEvents, setIssueEvents] = useState<IssueEvent[]>(["created", "updated"]);
  const [prEvents, setPrEvents] = useState<PullRequestEvent[]>(["opened", "checkFailed"]);
  const [orgPrEvent, setOrgPrEvent] = useState<CloudOrgScheduleGithubEvent>("opened");
  const [orgAllowForks, setOrgAllowForks] = useState(false);
  const [prBase, setPrBase] = useState("");
  const [linearTeamId, setLinearTeamId] = useState("");
  const [linearTeamName, setLinearTeamName] = useState("");
  const [linearState, setLinearState] = useState("");
  const [jiraProjectKey, setJiraProjectKey] = useState("");
  const [jiraJql, setJiraJql] = useState("");
  const [eventLabels, setEventLabels] = useState("");
  const [pollIntervalMinutes, setPollIntervalMinutes] = useState("5");
  const [maxRunsPerDay, setMaxRunsPerDay] = useState("48");
  const [orgExpectedUpdatedAt, setOrgExpectedUpdatedAt] = useState<number | undefined>(undefined);

  // Prompt & Reliability policy
  const [prompt, setPrompt] = useState("");
  const [precheckCommand, setPrecheckCommand] = useState("");
  const [precheckTimeoutSeconds, setPrecheckTimeoutSeconds] = useState("30");
  const [runTimeoutMinutes, setRunTimeoutMinutes] = useState<number | null>(20);
  const [missedRunGraceMinutes, setMissedRunGraceMinutes] = useState<number>(15);
  const [archiveOnComplete, setArchiveOnComplete] = useState(true);
  const [keepLatestRunVisible, setKeepLatestRunVisible] = useState(true);

  // Org-specific reliability policy
  const [orgMaxRunMinutes, setOrgMaxRunMinutes] = useState("60");
  const [orgMissedPolicy, setOrgMissedPolicy] = useState<"skip" | "run-once">("skip");
  const [orgCompletionPolicy, setOrgCompletionPolicy] = useState<"suspend" | "keep">("suspend");
  const [confirmSpend, setConfirmSpend] = useState(true);

  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // An issue search made on the computer is kept as it is while the form still says what it does.
  const existingLegacyIssue = existing?.local?.issueTrigger ?? null;
  const existingEventSrc = existing?.local?.eventTrigger?.source ?? null;
  const keepLegacyIssueTrigger =
    triggerKind === "githubIssue" &&
    existingLegacyIssue !== null &&
    existingEventSrc === null &&
    parseCommaList(eventLabels).length === 0 &&
    issueEvents.length === 2 &&
    issueEvents.includes("created") &&
    issueEvents.includes("updated");

  // Default project / workspace once options load in create mode
  useEffect(() => {
    if (isEditing) return;
    if (!projectId && sessionOptions?.projects.length) {
      const def = sessionOptions.projects.find((p) => p.lastUsed) ?? sessionOptions.projects[0];
      if (def) setProjectId(def.id);
    }
    if (!model && sessionOptions?.defaultModel) {
      setModel(sessionOptions.defaultModel);
    }
    if (sessionOptions?.defaultAgent && agent === "claude") {
      setAgent(sessionOptions.defaultAgent);
    }
  }, [agent, isEditing, model, projectId, sessionOptions]);

  useEffect(() => {
    if (isEditing) return;
    if (!workspaceId && orgWorkspaces.length > 0) {
      setWorkspaceId(orgWorkspaces[0]!.id);
    }
  }, [isEditing, orgWorkspaces, workspaceId]);

  // Hydrate form when editing an existing automation
  useEffect(() => {
    if (!existing || hydratedKey === existing.key) return;
    setHydratedKey(existing.key);
    setSource(existing.source);
    setName(existing.name);
    setAgent(existing.agent || "claude");
    setModel(existing.model ?? "");

    if (existing.source === "local" && existing.local) {
      const auto = existing.local;
      setProjectId(auto.projectId ?? undefined);
      setWorkspace(auto.workspace);
      setPrompt(auto.prompt);
      setPrecheckCommand(auto.precheck?.command ?? "");
      setPrecheckTimeoutSeconds(String(auto.precheck?.timeoutSeconds ?? 30));
      setRunTimeoutMinutes(auto.runTimeoutMinutes ?? null);
      setMissedRunGraceMinutes(auto.missedRunGraceMinutes ?? 0);
      setArchiveOnComplete(auto.archiveOnComplete);
      setKeepLatestRunVisible(auto.keepLatestRunVisible);
      setTimezone(auto.schedule.timezone || "UTC");
      setHour(String(auto.schedule.hour ?? 9));
      setMinute(String(auto.schedule.minute ?? 0));
      if (auto.schedule.preset) setSchedulePreset(auto.schedule.preset);
      if (auto.schedule.weekdays.length > 0) setWeekdays(auto.schedule.weekdays);
      if (auto.schedule.cron) setCronExpr(auto.schedule.cron);

      if (auto.issueTrigger) {
        setTriggerKind("githubIssue");
        setGithubRepo(auto.issueTrigger.repo);
        setGithubQuery(auto.issueTrigger.query);
        setIssueEvents(["created", "updated"]);
        setPollIntervalMinutes(String(auto.issueTrigger.pollIntervalMinutes));
        if (auto.issueTrigger.maxRunsPerDay) setMaxRunsPerDay(String(auto.issueTrigger.maxRunsPerDay));
      } else if (auto.eventTrigger?.source.kind === "githubIssue") {
        const src = auto.eventTrigger.source;
        setTriggerKind("githubIssue");
        setGithubRepo(src.repo);
        setGithubQuery(src.query ?? "");
        setIssueEvents(src.events && src.events.length > 0 ? src.events : ["created"]);
        setEventLabels(src.labels.join(", "));
        setPollIntervalMinutes(String(auto.eventTrigger.pollIntervalMinutes));
        if (auto.eventTrigger.maxRunsPerDay) setMaxRunsPerDay(String(auto.eventTrigger.maxRunsPerDay));
      } else if (auto.eventTrigger?.source.kind === "githubPullRequest") {
        const src = auto.eventTrigger.source;
        setTriggerKind("githubPr");
        setGithubRepo(src.repo);
        setPrEvents(src.events.length > 0 ? src.events : ["opened"]);
        setPrBase(src.base ?? "");
        setEventLabels(src.labels.join(", "));
        setPollIntervalMinutes(String(auto.eventTrigger.pollIntervalMinutes));
        if (auto.eventTrigger.maxRunsPerDay) setMaxRunsPerDay(String(auto.eventTrigger.maxRunsPerDay));
      } else if (auto.eventTrigger?.source.kind === "linearIssue") {
        const src = auto.eventTrigger.source;
        setTriggerKind("linearIssue");
        setLinearTeamId(src.teamId);
        setLinearTeamName(src.teamName ?? "");
        setLinearState(src.state ?? "");
        setIssueEvents(src.events && src.events.length > 0 ? src.events : ["created"]);
        setEventLabels(src.labels.join(", "));
        setPollIntervalMinutes(String(auto.eventTrigger.pollIntervalMinutes));
        if (auto.eventTrigger.maxRunsPerDay) setMaxRunsPerDay(String(auto.eventTrigger.maxRunsPerDay));
      } else if (auto.eventTrigger?.source.kind === "jiraIssue") {
        const src = auto.eventTrigger.source;
        setTriggerKind("jiraIssue");
        setJiraProjectKey(src.projectKey);
        setJiraJql(src.jql ?? "");
        setIssueEvents(src.events && src.events.length > 0 ? src.events : ["created"]);
        setEventLabels(src.labels.join(", "));
        setPollIntervalMinutes(String(auto.eventTrigger.pollIntervalMinutes));
        if (auto.eventTrigger.maxRunsPerDay) setMaxRunsPerDay(String(auto.eventTrigger.maxRunsPerDay));
      } else if (auto.schedule.kind === "cron") {
        setTriggerKind("cron");
      } else {
        setTriggerKind("schedule");
      }
    } else if (existing.source === "organization" && existing.organization) {
      const org = existing.organization;
      setWorkspaceId(org.workspaceId);
      setOrgExpectedUpdatedAt(org.updatedAt ?? undefined);
      setOrgMode(
        org.mode && (ORG_SCHEDULE_MODES as readonly string[]).includes(org.mode)
          ? (org.mode as CloudOrgScheduleMode)
          : "auto",
      );
      setOrgMaxRunMinutes(String(org.maxRunMinutes ?? 60));
      setOrgMissedPolicy(org.missedRunPolicy === "run-once" ? "run-once" : "skip");
      setOrgCompletionPolicy(org.completionPolicy === "keep" ? "keep" : "suspend");
      if (org.githubTrigger) {
        setTriggerKind("githubPr");
        setGithubRepo(org.githubTrigger.repositoryId);
        // Another event is not this form's to set; `editableHere` keeps such an automation from being saved.
        if (knownGithubEvent(org.githubTrigger.event)) setOrgPrEvent(org.githubTrigger.event as CloudOrgScheduleGithubEvent);
        setOrgAllowForks(org.githubTrigger.allowForkPullRequests);
      } else if (org.webhookTrigger) {
        setTriggerKind("webhook");
      } else if (org.schedule) {
        setTriggerKind("schedule");
        setSchedulePreset(org.schedule.preset);
        setHour(String(org.schedule.hour));
        setMinute(String(org.schedule.minute));
        if (org.schedule.weekdays.length > 0) setWeekdays(org.schedule.weekdays);
        setTimezone(org.schedule.timezone);
      }
    }
  }, [existing, hydratedKey]);

  const editingOrgScheduleId = existing?.source === "organization" ? existing.organization?.id ?? null : null;
  useEffect(() => {
    if (
      !editingOrgScheduleId ||
      !selectedOrgId ||
      !cloudCatalog?.api ||
      typeof cloudCatalog.api.readOrgScheduleForEdit !== "function"
    ) {
      return undefined;
    }
    let cancelled = false;
    void cloudCatalog.api
      .readOrgScheduleForEdit(selectedOrgId, editingOrgScheduleId)
      .then((editData) => {
        if (cancelled) return;
        setPrompt((current) => (current.trim().length === 0 ? editData.prompt : current));
        if (editData.schedule.updatedAt) {
          setOrgExpectedUpdatedAt(editData.schedule.updatedAt);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cloudCatalog?.api, editingOrgScheduleId, selectedOrgId]);

  const handleSelectSource = (next: AutomationSource) => {
    if (isEditing) return;
    setSource(next);
    setError(null);
    if (
      next === "organization" &&
      (triggerKind === "cron" ||
        triggerKind === "githubIssue" ||
        triggerKind === "linearIssue" ||
        triggerKind === "jiraIssue")
    ) {
      setTriggerKind("schedule");
    }
    if (next === "local" && triggerKind === "webhook") {
      setTriggerKind("schedule");
    }
  };

  const canManageOrg = activeOrgEntry
    ? orgRoleCanManage(activeOrgEntry.organization.role)
    : state.orgSupported;

  // Saving one this form cannot hold in full would change what the person did not touch.
  const editedElsewhere = Boolean(existing?.organization && !editableHere(existing.organization));
  const canSaveForScope = editedElsewhere ? false :
    source === "local"
      ? state.localSupported && state.canDriveLocal && !state.localOffline
      : state.orgSupported && canManageOrg && confirmSpend;

  const parsedHour = Math.max(0, Math.min(23, Number.parseInt(hour, 10) || 0));
  const parsedMinute = Math.max(0, Math.min(59, Number.parseInt(minute, 10) || 0));
  const cronPreview = useMemo(
    () =>
      triggerKind === "cron"
        ? cronExpr.trim() || "0 9 * * 1-5"
        : presetToCronPreview(schedulePreset, parsedHour, parsedMinute, weekdays),
    [cronExpr, parsedHour, parsedMinute, schedulePreset, triggerKind, weekdays],
  );

  const toggleWeekday = (day: string) => {
    setWeekdays((prev) =>
      prev.includes(day)
        ? prev.length > 1
          ? prev.filter((d) => d !== day)
          : prev
        : [...prev, day],
    );
  };

  const togglePrEvent = (evt: PullRequestEvent) => {
    setPrEvents((prev) =>
      prev.includes(evt)
        ? prev.length > 1
          ? prev.filter((item) => item !== evt)
          : prev
        : [...prev, evt],
    );
  };

  const toggleIssueEvent = (evt: IssueEvent) => {
    setIssueEvents((prev) =>
      prev.includes(evt)
        ? prev.length > 1
          ? prev.filter((item) => item !== evt)
          : prev
        : [...prev, evt],
    );
  };

  const handleSave = async () => {
    if (submitting || !canSaveForScope) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Name is required.");
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      if (source === "local") {
        const trimmedPrompt = prompt.trim();
        if (!trimmedPrompt) {
          setError("Prompt is required.");
          return;
        }
        const pollMins = Math.max(1, Number.parseInt(pollIntervalMinutes, 10) || 10);
        const dailyCap = Number.parseInt(maxRunsPerDay, 10);
        const precheckCmd = precheckCommand.trim();
        const precheckSecs = Math.max(1, Number.parseInt(precheckTimeoutSeconds, 10) || 30);

        const schedule =
          triggerKind === "cron"
            ? {
                kind: "cron" as const,
                cron: cronExpr.trim() || "0 9 * * 1-5",
                weekdays: [],
                timezone: timezone.trim() || "UTC",
                dtstart: existing?.local?.schedule.dtstart ?? new Date().toISOString(),
              }
            : {
                kind: "preset" as const,
                preset: schedulePreset,
                hour: parsedHour,
                minute: parsedMinute,
                weekdays: schedulePreset === "weekly" ? weekdays : [],
                timezone: timezone.trim() || "UTC",
                dtstart: existing?.local?.schedule.dtstart ?? new Date().toISOString(),
              };

        if (triggerKind === "githubIssue" && !githubRepo.trim()) {
          setError("GitHub repository (owner/repo) is required.");
          return;
        }
        if (triggerKind === "githubPr" && !githubRepo.trim()) {
          setError("GitHub repository (owner/repo) is required.");
          return;
        }
        if (triggerKind === "linearIssue" && !linearTeamId.trim()) {
          setError("Linear team ID is required.");
          return;
        }
        if (triggerKind === "jiraIssue" && !jiraProjectKey.trim()) {
          setError("Jira project key (for example ENG) is required.");
          return;
        }

        const isEventTrigger =
          triggerKind === "githubIssue" ||
          triggerKind === "githubPr" ||
          triggerKind === "linearIssue" ||
          triggerKind === "jiraIssue";

        const input: PhoneAutomationInput = {
          name: trimmedName,
          enabled: existing ? existing.enabled : true,
          ...(projectId ? { projectId } : {}),
          harness: agent.trim() || "claude",
          ...(model.trim() ? { model: model.trim() } : {}),
          mode: existing?.local?.mode ?? "auto",
          prompt: trimmedPrompt,
          workspace: isEventTrigger ? "newWorktree" : workspace,
          archiveOnComplete,
          keepLatestRunVisible,
          schedule,
          precheck: precheckCmd ? { command: precheckCmd, timeoutSeconds: precheckSecs } : null,
          missedRunGraceMinutes,
          runTimeoutMinutes,
          issueTrigger: keepLegacyIssueTrigger
            ? {
                ...existingLegacyIssue,
                repo: githubRepo.trim(),
                query: githubQuery.trim() || existingLegacyIssue.query,
                pollIntervalMinutes: pollMins,
                ...(Number.isFinite(dailyCap) && dailyCap > 0 ? { maxRunsPerDay: dailyCap } : {}),
              }
            : null,
          eventTrigger: keepLegacyIssueTrigger
            ? null
            : triggerKind === "githubIssue"
              ? {
                  source: {
                    ...(existingEventSrc?.kind === "githubIssue" ? existingEventSrc : {}),
                    kind: "githubIssue",
                    repo: githubRepo.trim(),
                    events: issueEvents,
                    labels: parseCommaList(eventLabels),
                    query: githubQuery.trim() || null,
                  },
                  pollIntervalMinutes: pollMins,
                  maxRunsPerTick: existing?.local?.eventTrigger?.maxRunsPerTick ?? 2,
                  ...(Number.isFinite(dailyCap) && dailyCap > 0 ? { maxRunsPerDay: dailyCap } : {}),
                }
              : triggerKind === "githubPr"
                ? {
                    source: {
                      ...(existingEventSrc?.kind === "githubPullRequest" ? existingEventSrc : {}),
                      kind: "githubPullRequest",
                      repo: githubRepo.trim(),
                      events: prEvents,
                      base: prBase.trim() || null,
                      labels: parseCommaList(eventLabels),
                    },
                    pollIntervalMinutes: pollMins,
                    maxRunsPerTick: existing?.local?.eventTrigger?.maxRunsPerTick ?? 2,
                    ...(Number.isFinite(dailyCap) && dailyCap > 0 ? { maxRunsPerDay: dailyCap } : {}),
                  }
                : triggerKind === "linearIssue"
                  ? {
                      source: {
                        ...(existingEventSrc?.kind === "linearIssue" ? existingEventSrc : {}),
                        kind: "linearIssue",
                        teamId: linearTeamId.trim(),
                        teamName: linearTeamName.trim() || null,
                        state: linearState.trim() || null,
                        events: issueEvents,
                        labels: parseCommaList(eventLabels),
                        report:
                          existingEventSrc?.kind === "linearIssue"
                            ? existingEventSrc.report
                            : { comment: true, commentOnFailure: true },
                      },
                      pollIntervalMinutes: pollMins,
                      maxRunsPerTick: existing?.local?.eventTrigger?.maxRunsPerTick ?? 2,
                      ...(Number.isFinite(dailyCap) && dailyCap > 0 ? { maxRunsPerDay: dailyCap } : {}),
                    }
                  : triggerKind === "jiraIssue"
                    ? {
                        source: {
                          ...(existingEventSrc?.kind === "jiraIssue" ? existingEventSrc : {}),
                          kind: "jiraIssue",
                          projectKey: jiraProjectKey.trim().toUpperCase(),
                          events: issueEvents,
                          labels: parseCommaList(eventLabels),
                          jql: jiraJql.trim() || null,
                        },
                        pollIntervalMinutes: pollMins,
                        maxRunsPerTick: existing?.local?.eventTrigger?.maxRunsPerTick ?? 2,
                        ...(Number.isFinite(dailyCap) && dailyCap > 0 ? { maxRunsPerDay: dailyCap } : {}),
                      }
                    : null,
        };

        const res = isEditing && editingId
          ? await state.updateLocalAutomation(editingId, input)
          : await state.createLocalAutomation(input);

        if (!res.ok) {
          setError(res.message);
          return;
        }
        router.replace({
          pathname: "/automations/[automationId]",
          params: { automationId: res.value.id, source: "local" },
        });
        return;
      }

      // Organization Cloud Schedule create / update
      const targetWorkspaceId = workspaceId.trim();
      if (!targetWorkspaceId) {
        setError("Select or enter a cloud VM ID.");
        return;
      }
      const parsedMaxMin = Number.parseInt(orgMaxRunMinutes, 10) || 60;
      const orgScheduleTiming =
        triggerKind === "schedule"
          ? {
              preset: schedulePreset,
              hour: parsedHour,
              minute: parsedMinute,
              weekdays: schedulePreset === "weekly" ? weekdays : [],
              timezone: timezone.trim() || "UTC",
            }
          : null;
      const orgGithubTrigger =
        triggerKind === "githubPr"
          ? {
              repositoryId: githubRepo.trim(),
              event: orgPrEvent,
              // This form has no field for them: those it was saved with stay, or a save would remove them.
              filters: existing?.organization?.githubTrigger?.filters ?? [],
              allowForkPullRequests: orgAllowForks,
            }
          : null;
      const orgWebhookTrigger = triggerKind === "webhook" ? ({} as Record<string, never>) : null;

      if (triggerKind === "githubPr" && !githubRepo.trim()) {
        setError("Repository ID is required for GitHub PR triggers.");
        return;
      }

      if (isEditing && editingId) {
        const expectedAt = orgExpectedUpdatedAt ?? existing?.organization?.updatedAt ?? undefined;
        const patch: CloudOrgScheduleUpdateInput = {
          workspaceId: targetWorkspaceId,
          name: trimmedName,
          agent: agent.trim() || "claude",
          ...(model.trim() ? { model: model.trim() } : {}),
          mode: orgMode,
          ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
          ...(orgScheduleTiming ? { schedule: orgScheduleTiming } : {}),
          ...(orgGithubTrigger ? { githubTrigger: orgGithubTrigger } : {}),
          ...(orgWebhookTrigger ? { webhookTrigger: orgWebhookTrigger } : {}),
          missedRunPolicy: orgMissedPolicy,
          completionPolicy: orgCompletionPolicy,
          maxRunMinutes: parsedMaxMin,
          ...(expectedAt !== undefined ? { expectedUpdatedAt: expectedAt } : {}),
          confirmProviderSpend: true,
        };
        const res = await state.updateOrgAutomation(editingId, patch);
        if (!res.ok) {
          setError(res.message);
          return;
        }
        router.replace({
          pathname: "/automations/[automationId]",
          params: {
            automationId: res.value.id,
            source: "organization",
            ...(selectedOrgId ? { orgId: selectedOrgId } : {}),
          },
        });
      } else {
        const trimmedPrompt = prompt.trim();
        if (!trimmedPrompt) {
          setError("Prompt is required.");
          return;
        }
        const input: CloudOrgScheduleCreateInput = {
          workspaceId: targetWorkspaceId,
          name: trimmedName,
          agent: agent.trim() || "claude",
          model: model.trim() || null,
          mode: orgMode,
          prompt: trimmedPrompt,
          ...(orgScheduleTiming ? { schedule: orgScheduleTiming } : {}),
          ...(orgGithubTrigger ? { githubTrigger: orgGithubTrigger } : {}),
          ...(orgWebhookTrigger ? { webhookTrigger: orgWebhookTrigger } : {}),
          missedRunPolicy: orgMissedPolicy,
          completionPolicy: orgCompletionPolicy,
          maxRunMinutes: parsedMaxMin,
          confirmProviderSpend: true,
        };
        const res = await state.createOrgAutomation(input);
        if (!res.ok) {
          setError(res.message);
          return;
        }
        router.replace({
          pathname: "/automations/[automationId]",
          params: {
            automationId: res.value.id,
            source: "organization",
            ...(selectedOrgId ? { orgId: selectedOrgId } : {}),
          },
        });
      }
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not save automation.");
    } finally {
      setSubmitting(false);
    }
  };

  const confirmDelete = () => {
    if (!existing) return;
    Alert.alert(
      `Delete "${existing.name}"?`,
      "This removes the automation schedule and stops future runs.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            void state.deleteAutomation(existing).then((res) => {
              if (!res.ok) setError(res.message);
              else router.replace("/automations");
            });
          },
        },
      ],
    );
  };

  const accentColors = toneColors(palette, "accent");
  const triggerOptions = source === "local" ? LOCAL_TRIGGER_OPTIONS : ORG_TRIGGER_OPTIONS;
  const approvalNote = triggerApprovalNote(triggerKind, keepLegacyIssueTrigger);
  const autopilotNote =
    triggerKind === "githubIssue" || triggerKind === "linearIssue"
      ? autopilotIsOn(existing?.local?.pipeline)
        ? "Autopilot is on: it opens a pull request and reviews it. Change this on your computer."
        : "Autopilot is off: the agent writes code, and no pull request is opened. Turn it on from the Automations page on your computer."
      : null;

  const renderIssueEventChips = (keyPrefix: string, testIdPrefix: string) => (
    <View style={styles.field}>
      <Text style={[styles.label, { color: palette.muted }]}>Issue events</Text>
      <View style={styles.chips}>
        {ISSUE_LIFECYCLE_EVENTS.map((evt) => {
          const active = issueEvents.includes(evt);
          return (
            <Pressable hitSlop={5}
              key={`${keyPrefix}-${evt}`}
              testID={`${testIdPrefix}-${evt}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => toggleIssueEvent(evt)}
              style={[
                styles.chip,
                active
                  ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                  : { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                {ISSUE_EVENT_LABELS[evt] ?? evt}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
  const agentOptions =
    sessionOptions?.agents.length
      ? sessionOptions.agents.map((a) => a.id)
      : [...DEFAULT_AGENTS];

  return (
    <KeyboardAvoidingView
      behavior={keyboardAvoidingBehavior()}
      style={[styles.page, { backgroundColor: palette.page }]}
    >
      <Stack.Screen
        options={{ title: isEditing ? "Edit automation" : "New automation", headerShown: false }}
      />

      {/* Sticky Form Header */}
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
        <Pressable hitSlop={3}
          testID="edit-cancel-button"
          accessibilityRole="button"
          onPress={() => router.back()}
          style={[styles.headerAction, { backgroundColor: palette.raised, borderColor: palette.border }]}
        >
          <Text style={[styles.cancelText, { color: palette.ink }]}>Cancel</Text>
        </Pressable>

        <Text accessibilityRole="header" numberOfLines={1} style={[styles.headerTitle, { color: palette.ink }]}>
          {isEditing ? "Edit automation" : "New automation"}
        </Text>

        <Pressable hitSlop={3}
          testID="edit-save-button"
          accessibilityRole="button"
          disabled={!canSaveForScope || submitting}
          onPress={() => void handleSave()}
          style={[
            styles.saveAction,
            {
              backgroundColor: palette.accent,
              opacity: !canSaveForScope || submitting ? 0.45 : 1,
            },
          ]}
        >
          <Text style={[styles.saveText, { color: palette.accentInk }]}>
            {submitting ? "Saving…" : "Save"}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 16) + 40 }]}
        keyboardShouldPersistTaps="handled"
      >
        {!canSaveForScope ? (
          <Notice
            testID="edit-scope-blocked-notice"
            tone="warning"
            title={editedElsewhere ? "Edit this one on a computer" : source === "local" ? "Local automation unavailable" : "Organization schedule unavailable"}
            text={
              editedElsewhere ? "It has settings this form does not show. Change them in TerminalX on a computer; you can pause, delete and stop its runs here." :
              source === "local"
                ? state.localOffline
                  ? `${hostName} is offline. Switch to Organization to create a cloud schedule, or reconnect your computer.`
                  : !state.canDriveLocal
                    ? "This phone can only look, so it cannot create or edit automations here."
                    : "Update TerminalX on this computer to manage local automations."
                : "Organization schedules require an organization admin/owner role and cloud schedule support."
            }
            icon={(color) => <Lock size={16} color={color} />}
          />
        ) : null}

        {error ? <Notice testID="edit-form-error" tone="danger" text={error} /> : null}

        {/* Section 1: Automation & Scope */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.ink }]}>Name and place</Text>
          <Card style={styles.card}>
            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Name</Text>
              <TextInput
                testID="edit-name-input"
                accessibilityLabel="Automation name"
                value={name}
                onChangeText={setName}
                placeholder="Linear triage and fix"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Run location</Text>
              <View style={[styles.segmented, { backgroundColor: palette.raised }]}>
                <Pressable hitSlop={4}
                  testID="edit-scope-local"
                  accessibilityRole="button"
                  accessibilityState={{ selected: source === "local", disabled: isEditing }}
                  disabled={isEditing}
                  onPress={() => handleSelectSource("local")}
                  style={[
                    styles.segmentBtn,
                    source === "local"
                      ? { backgroundColor: palette.thumb }
                      : null,
                  ]}
                >
                  <Laptop size={13} color={source === "local" ? palette.accent : palette.muted} />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.segmentText,
                      { color: source === "local" ? palette.ink : palette.muted, fontWeight: source === "local" ? "600" : "500" },
                    ]}
                  >
                    Local · {hostName}
                  </Text>
                </Pressable>

                <Pressable hitSlop={4}
                  testID="edit-scope-organization"
                  accessibilityRole="button"
                  accessibilityState={{ selected: source === "organization", disabled: isEditing }}
                  disabled={isEditing}
                  onPress={() => handleSelectSource("organization")}
                  style={[
                    styles.segmentBtn,
                    source === "organization"
                      ? { backgroundColor: palette.thumb }
                      : null,
                  ]}
                >
                  <Cloud size={13} color={source === "organization" ? palette.accent : palette.muted} />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.segmentText,
                      { color: source === "organization" ? palette.ink : palette.muted, fontWeight: source === "organization" ? "600" : "500" },
                    ]}
                  >
                    Organization
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* Local Project & Workspace */}
            {source === "local" ? (
              <>
                {sessionOptions?.projects.length ? (
                  <View style={styles.field}>
                    <Text style={[styles.label, { color: palette.muted }]}>Project</Text>
                    <View style={styles.chips}>
                      {sessionOptions.projects.map((proj) => {
                        const active = projectId === proj.id;
                        return (
                          <Pressable hitSlop={5}
                            key={proj.id}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            onPress={() => setProjectId(proj.id)}
                            style={[
                              styles.chip,
                              active
                                ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                                : { backgroundColor: palette.raised, borderColor: palette.border },
                            ]}
                          >
                            <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                              {proj.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Workspace</Text>
                  <View style={styles.chips}>
                    {(
                      [
                        { id: "newWorktree", label: "New worktree" },
                        { id: "session", label: "Existing session" },
                      ] as const
                    ).map((opt) => {
                      const active = workspace === opt.id;
                      return (
                        <Pressable hitSlop={5}
                          key={opt.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setWorkspace(opt.id)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </>
            ) : (
              /* Organization Cloud workspace & Mode */
              <>
                {organizations.length > 1 ? (
                  <View style={styles.field}>
                    <Text style={[styles.label, { color: palette.muted }]}>Organization</Text>
                    <View style={styles.chips}>
                      {organizations.map((org) => {
                        const active = org.orgId === selectedOrgId;
                        return (
                          <Pressable hitSlop={5}
                            key={org.orgId}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            onPress={() => setSelectedOrgId(org.orgId)}
                            style={[
                              styles.chip,
                              active
                                ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                                : { backgroundColor: palette.raised, borderColor: palette.border },
                            ]}
                          >
                            <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                              {org.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Cloud VM</Text>
                  {orgWorkspaces.length > 0 ? (
                    <View style={styles.chips}>
                      {orgWorkspaces.map((ws) => {
                        const active = workspaceId === ws.id;
                        return (
                          <Pressable hitSlop={5}
                            key={ws.id}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            onPress={() => setWorkspaceId(ws.id)}
                            style={[
                              styles.chip,
                              active
                                ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                                : { backgroundColor: palette.raised, borderColor: palette.border },
                            ]}
                          >
                            <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                              {ws.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : (
                    <TextInput
                      testID="edit-org-workspace-input"
                      accessibilityLabel="Cloud VM ID"
                      value={workspaceId}
                      onChangeText={setWorkspaceId}
                      autoCapitalize="none"
                      placeholder="ws-..."
                      placeholderTextColor={palette.faint}
                      style={[
                        styles.input,
                        { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                      ]}
                    />
                  )}
                </View>

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Permission mode</Text>
                  <View style={styles.chips}>
                    {ORG_SCHEDULE_MODES.map((m) => {
                      const active = orgMode === m;
                      return (
                        <Pressable hitSlop={5}
                          key={m}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setOrgMode(m)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {ORG_MODE_LABELS[m] ?? m}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </>
            )}

            {/* Agent & Model */}
            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Agent</Text>
              <View style={styles.chips}>
                {agentOptions.map((item) => {
                  const active = agent === item;
                  return (
                    <Pressable hitSlop={5}
                      key={item}
                      testID={`edit-agent-${item}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setAgent(item)}
                      style={[
                        styles.chip,
                        active
                          ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                          : { backgroundColor: palette.raised, borderColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                        {formatAutomationAgentLabel(item)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Model</Text>
              <TextInput
                testID="edit-model-input"
                accessibilityLabel="Model"
                value={model}
                onChangeText={setModel}
                autoCapitalize="none"
                placeholder="claude-sonnet-4-6"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>
          </Card>
        </View>

        {/* Section 2: Trigger Picker */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.ink }]}>Trigger</Text>
          <Card style={styles.card}>
            <View style={styles.chips}>
              {triggerOptions.map((opt) => {
                const active = triggerKind === opt.key;
                return (
                  <Pressable hitSlop={5}
                    key={opt.key}
                    testID={`edit-trigger-${opt.key}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setTriggerKind(opt.key)}
                    style={[
                      styles.chip,
                      active
                        ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                        : { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        { color: active ? palette.accent : palette.muted, fontWeight: active ? "600" : "500" },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Schedule Presets */}
            {triggerKind === "schedule" ? (
              <View
                style={[
                  styles.subBox,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <View style={styles.subBoxHeader}>
                  <Text style={[styles.subBoxTitle, { color: palette.ink }]}>Schedule preset</Text>
                  <Text testID="edit-cron-preview" style={[styles.cronPreview, { color: palette.accent }]}>
                    {cronPreview}
                  </Text>
                </View>

                <View style={styles.presetGrid}>
                  {SCHEDULE_PRESETS.map((preset) => {
                    const active = schedulePreset === preset.key;
                    return (
                      <Pressable hitSlop={6}
                        key={preset.key}
                        testID={`edit-preset-${preset.key}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setSchedulePreset(preset.key)}
                        style={[
                          styles.presetBtn,
                          active
                            ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                            : { backgroundColor: palette.card, borderColor: palette.border },
                        ]}
                      >
                        <Text
                          style={[
                            styles.presetText,
                            { color: active ? palette.accent : palette.muted },
                          ]}
                        >
                          {preset.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <View style={styles.timeRow}>
                  {schedulePreset !== "hourly" ? (
                    <View style={styles.timeField}>
                      <Text style={[styles.smallLabel, { color: palette.muted }]}>Hour (0-23)</Text>
                      <TextInput
                        testID="edit-hour-input"
                        accessibilityLabel="Schedule hour"
                        value={hour}
                        onChangeText={setHour}
                        keyboardType="number-pad"
                        style={[
                          styles.smallInput,
                          { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                        ]}
                      />
                    </View>
                  ) : null}
                  <View style={styles.timeField}>
                    <Text style={[styles.smallLabel, { color: palette.muted }]}>Minute (0-59)</Text>
                    <TextInput
                      testID="edit-minute-input"
                      accessibilityLabel="Schedule minute"
                      value={minute}
                      onChangeText={setMinute}
                      keyboardType="number-pad"
                      style={[
                        styles.smallInput,
                        { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                      ]}
                    />
                  </View>
                  <View style={styles.timeFieldWide}>
                    <Text style={[styles.smallLabel, { color: palette.muted }]}>Timezone</Text>
                    <TextInput
                      testID="edit-timezone-input"
                      accessibilityLabel="Schedule timezone"
                      value={timezone}
                      onChangeText={setTimezone}
                      placeholder="UTC"
                      placeholderTextColor={palette.faint}
                      style={[
                        styles.smallInput,
                        { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                      ]}
                    />
                  </View>
                </View>

                {schedulePreset === "weekly" ? (
                  <View style={styles.chips}>
                    {WEEKDAYS.map((day) => {
                      const active = weekdays.includes(day);
                      return (
                        <Pressable hitSlop={5}
                          key={day}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => toggleWeekday(day)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.card, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {day}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* Custom cron */}
            {triggerKind === "cron" ? (
              <View style={styles.field}>
                <Text style={[styles.label, { color: palette.muted }]}>Cron expression</Text>
                <TextInput
                  testID="edit-cron-input"
                  accessibilityLabel="Cron expression"
                  value={cronExpr}
                  onChangeText={setCronExpr}
                  autoCapitalize="none"
                  placeholder="0 9 * * 1-5"
                  placeholderTextColor={palette.faint}
                  style={[
                    styles.input,
                    styles.monoInput,
                    { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                  ]}
                />
                <Text style={[styles.helperText, { color: palette.muted }]}>
                  5-field cron (minute hour day month weekday) in {timezone || "UTC"}.
                </Text>
              </View>
            ) : null}

            {/* GitHub issue Trigger */}
            {triggerKind === "githubIssue" ? (
              <View style={styles.eventFields}>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>GitHub repository</Text>
                  <TextInput
                    testID="edit-github-repo-input"
                    accessibilityLabel="GitHub repository"
                    value={githubRepo}
                    onChangeText={setGithubRepo}
                    autoCapitalize="none"
                    placeholder="owner/repo"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                {renderIssueEventChips("gh", "edit-issue-event")}
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Labels (comma-separated)</Text>
                  <TextInput
                    accessibilityLabel="GitHub issue labels"
                    value={eventLabels}
                    onChangeText={setEventLabels}
                    autoCapitalize="none"
                    placeholder="bug, triage"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Extra query (optional)</Text>
                  <TextInput
                    testID="edit-github-query-input"
                    accessibilityLabel="GitHub issue query"
                    value={githubQuery}
                    onChangeText={setGithubQuery}
                    autoCapitalize="none"
                    placeholder="in:title crash"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {/* GitHub PR Trigger */}
            {triggerKind === "githubPr" ? (
              <View style={styles.eventFields}>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>
                    {source === "local" ? "GitHub repository" : "Repository ID"}
                  </Text>
                  <TextInput
                    testID="edit-github-pr-repo-input"
                    accessibilityLabel="GitHub PR repository"
                    value={githubRepo}
                    onChangeText={setGithubRepo}
                    autoCapitalize="none"
                    placeholder={source === "local" ? "owner/repo" : "repo-id"}
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>PR events</Text>
                  <View style={styles.chips}>
                    {source === "local"
                      ? LOCAL_PR_EVENTS.map((evt) => {
                          const active = prEvents.includes(evt);
                          return (
                            <Pressable hitSlop={5}
                              key={evt}
                              accessibilityRole="button"
                              accessibilityState={{ selected: active }}
                              onPress={() => togglePrEvent(evt)}
                              style={[
                                styles.chip,
                                active
                                  ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                                  : { backgroundColor: palette.raised, borderColor: palette.border },
                              ]}
                            >
                              <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                                {PR_EVENT_LABELS[evt] ?? evt}
                              </Text>
                            </Pressable>
                          );
                        })
                      : ORG_PR_EVENTS.map((evt) => {
                          const active = orgPrEvent === evt;
                          return (
                            <Pressable hitSlop={5}
                              key={evt}
                              accessibilityRole="button"
                              accessibilityState={{ selected: active }}
                              onPress={() => setOrgPrEvent(evt)}
                              style={[
                                styles.chip,
                                active
                                  ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                                  : { backgroundColor: palette.raised, borderColor: palette.border },
                              ]}
                            >
                              <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                                {PR_EVENT_LABELS[evt] ?? evt}
                              </Text>
                            </Pressable>
                          );
                        })}
                  </View>
                </View>

                {source === "local" ? (
                  <View style={styles.field}>
                    <Text style={[styles.label, { color: palette.muted }]}>Base branch (optional)</Text>
                    <TextInput
                      accessibilityLabel="PR base branch"
                      value={prBase}
                      onChangeText={setPrBase}
                      autoCapitalize="none"
                      placeholder="main"
                      placeholderTextColor={palette.faint}
                      style={[
                        styles.input,
                        { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                      ]}
                    />
                  </View>
                ) : (
                  <View style={styles.switchRow}>
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>Allow fork pull requests</Text>
                    <Switch
                      accessibilityLabel="Allow fork pull requests"
                      value={orgAllowForks}
                      onValueChange={setOrgAllowForks}
                      {...switchColors(palette, orgAllowForks)}
                    />
                  </View>
                )}
              </View>
            ) : null}

            {/* Linear issue Trigger */}
            {triggerKind === "linearIssue" ? (
              <View style={styles.eventFields}>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Linear team ID</Text>
                  <TextInput
                    testID="edit-linear-team-input"
                    accessibilityLabel="Linear team ID"
                    value={linearTeamId}
                    onChangeText={setLinearTeamId}
                    autoCapitalize="none"
                    placeholder="team-123"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Team name (optional)</Text>
                  <TextInput
                    accessibilityLabel="Linear team name"
                    value={linearTeamName}
                    onChangeText={setLinearTeamName}
                    placeholder="Procyonlabs"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                {renderIssueEventChips("linear", "edit-linear-event")}
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Labels (comma-separated)</Text>
                  <TextInput
                    testID="edit-event-labels-input"
                    accessibilityLabel="Trigger labels"
                    value={eventLabels}
                    onChangeText={setEventLabels}
                    autoCapitalize="none"
                    placeholder="bug, mobile"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {/* Jira issue Trigger */}
            {triggerKind === "jiraIssue" ? (
              <View style={styles.eventFields}>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Jira project key</Text>
                  <TextInput
                    testID="edit-jira-project-input"
                    accessibilityLabel="Jira project key"
                    value={jiraProjectKey}
                    onChangeText={setJiraProjectKey}
                    autoCapitalize="characters"
                    placeholder="ENG"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                {renderIssueEventChips("jira", "edit-jira-event")}
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Labels (comma-separated)</Text>
                  <TextInput
                    accessibilityLabel="Jira labels"
                    value={eventLabels}
                    onChangeText={setEventLabels}
                    autoCapitalize="none"
                    placeholder="p1, backend"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Extra JQL (optional)</Text>
                  <TextInput
                    testID="edit-jira-jql-input"
                    accessibilityLabel="Jira extra JQL"
                    value={jiraJql}
                    onChangeText={setJiraJql}
                    autoCapitalize="none"
                    placeholder='priority = "High"'
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {source === "local" && approvalNote ? (
              <View style={styles.eventFields}>
                <Text testID="edit-approval-note" style={[styles.helperText, { color: palette.muted }]}>
                  {approvalNote}
                </Text>
                {autopilotNote ? (
                  <Text testID="edit-autopilot-note" style={[styles.helperText, { color: palette.muted }]}>
                    {autopilotNote}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {/* Local Event Trigger Poll Interval & Daily Cap */}
            {source === "local" &&
            (triggerKind === "githubIssue" ||
              triggerKind === "githubPr" ||
              triggerKind === "linearIssue" ||
              triggerKind === "jiraIssue") ? (
              <View style={styles.timeRow}>
                <View style={styles.timeField}>
                  <Text style={[styles.smallLabel, { color: palette.muted }]}>Poll (min)</Text>
                  <TextInput
                    accessibilityLabel="Poll interval minutes"
                    value={pollIntervalMinutes}
                    onChangeText={setPollIntervalMinutes}
                    keyboardType="number-pad"
                    style={[
                      styles.smallInput,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
                <View style={styles.timeField}>
                  <Text style={[styles.smallLabel, { color: palette.muted }]}>Max runs/day</Text>
                  <TextInput
                    accessibilityLabel="Max runs per day"
                    value={maxRunsPerDay}
                    onChangeText={setMaxRunsPerDay}
                    keyboardType="number-pad"
                    style={[
                      styles.smallInput,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
              </View>
            ) : null}
          </Card>
        </View>

        {/* Section 3: Prompt */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.ink }]}>Prompt</Text>
          <Card style={styles.card}>
            <TextInput
              testID="edit-prompt-input"
              accessibilityLabel="Automation prompt"
              value={prompt}
              onChangeText={setPrompt}
              multiline
              placeholder={
                isEditing && source === "organization"
                  ? "Leave blank to keep the existing cloud prompt, or enter a replacement…"
                  : "Reproduce {{issue.identifier}} in a fresh worktree, add a failing test, implement the fix, and report the diff summary."
              }
              placeholderTextColor={palette.faint}
              style={[
                styles.input,
                styles.promptInput,
                { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
              ]}
            />
          </Card>
        </View>

        {/* Section 4: Precheck & Reliability Policy */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.ink }]}>
            Precheck and reliability
          </Text>
          <Card style={styles.card}>
            {source === "local" ? (
              <>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Precheck command (optional)</Text>
                  <TextInput
                    testID="edit-precheck-input"
                    accessibilityLabel="Precheck command"
                    value={precheckCommand}
                    onChangeText={setPrecheckCommand}
                    autoCapitalize="none"
                    placeholder="./scripts/check-new-triage.sh --quiet"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.input,
                      styles.monoInput,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                  <Text style={[styles.helperText, { color: palette.muted }]}>
                    Exit 0 with empty stdout skips the run as &ldquo;Nothing new&rdquo; without spending tokens.
                  </Text>
                </View>

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Run timeout</Text>
                  <View style={styles.chips}>
                    {TIMEOUT_PRESETS.map((mins) => {
                      const active = runTimeoutMinutes === mins;
                      return (
                        <Pressable hitSlop={5}
                          key={String(mins)}
                          testID={`edit-timeout-${mins ?? "none"}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setRunTimeoutMinutes(mins)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {mins === null ? "No limit" : `${mins}m`}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Missed-run grace</Text>
                  <View style={styles.chips}>
                    {GRACE_PRESETS.map((mins) => {
                      const active = missedRunGraceMinutes === mins;
                      return (
                        <Pressable hitSlop={5}
                          key={mins}
                          testID={`edit-grace-${mins}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setMissedRunGraceMinutes(mins)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {mins === 0 ? "Skip missed" : `Run within ${mins}m`}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={[styles.switchGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <View style={styles.switchRow}>
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>Archive completed sessions</Text>
                    <Switch
                      accessibilityLabel="Archive completed sessions"
                      value={archiveOnComplete}
                      onValueChange={setArchiveOnComplete}
                      {...switchColors(palette, archiveOnComplete)}
                    />
                  </View>
                  <View style={[styles.switchRow, styles.divided, { borderTopColor: palette.border }]}>
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>Keep latest run visible</Text>
                    <Switch
                      accessibilityLabel="Keep latest run visible"
                      value={keepLatestRunVisible}
                      onValueChange={setKeepLatestRunVisible}
                      {...switchColors(palette, keepLatestRunVisible)}
                    />
                  </View>
                </View>
              </>
            ) : (
              <>
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Max run duration (5-240 min)</Text>
                  <TextInput
                    testID="edit-org-max-minutes-input"
                    accessibilityLabel="Max run minutes"
                    value={orgMaxRunMinutes}
                    onChangeText={setOrgMaxRunMinutes}
                    keyboardType="number-pad"
                    style={[
                      styles.input,
                      { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Missed runs</Text>
                  <View style={styles.chips}>
                    {(["skip", "run-once"] as const).map((policy) => {
                      const active = orgMissedPolicy === policy;
                      return (
                        <Pressable hitSlop={5}
                          key={policy}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setOrgMissedPolicy(policy)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {policy === "skip" ? "Skip missed" : "Run once"}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>After run completes</Text>
                  <View style={styles.chips}>
                    {(["suspend", "keep"] as const).map((policy) => {
                      const active = orgCompletionPolicy === policy;
                      return (
                        <Pressable hitSlop={5}
                          key={policy}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setOrgCompletionPolicy(policy)}
                          style={[
                            styles.chip,
                            active
                              ? { backgroundColor: accentColors.bg, borderColor: accentColors.border }
                              : { backgroundColor: palette.raised, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? palette.accent : palette.muted }]}>
                            {policy === "suspend" ? "Suspend compute" : "Keep running"}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={[styles.switchGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <View style={styles.switchRow}>
                    <Text style={[styles.rowLabel, { color: palette.ink }]}>
                      Confirm cloud compute spend for scheduled runs
                    </Text>
                    <Switch
                      testID="edit-org-confirm-spend-switch"
                      accessibilityLabel="Confirm cloud compute spend"
                      value={confirmSpend}
                      onValueChange={setConfirmSpend}
                      {...switchColors(palette, confirmSpend)}
                    />
                  </View>
                </View>
              </>
            )}
          </Card>

          {isEditing && existing ? (
            <Button
              testID="edit-delete-button"
              label="Delete automation"
              kind="danger"
              disabled={state.mutating}
              icon={(color) => <Trash2 size={16} color={color} />}
              onPress={confirmDelete}
            />
          ) : null}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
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
    justifyContent: "space-between",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerAction: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: {
    fontSize: 15,
    fontWeight: "500",
  },
  headerTitle: {
    flex: 1,
    textAlign: "center",
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.2,
  },
  saveAction: {
    minHeight: 38,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  saveText: {
    fontSize: 15,
    fontWeight: "600",
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: 16,
    gap: 16,
  },
  section: {
    gap: 8,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: "600",
    marginLeft: 4,
  },
  card: {
    padding: 14,
    gap: 14,
  },
  field: {
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
  },
  smallLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  input: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  monoInput: {
    fontFamily: MONO,
    fontSize: 13,
  },
  promptInput: {
    minHeight: 96,
    textAlignVertical: "top",
    fontSize: 15,
    lineHeight: 20,
  },
  helperText: {
    fontSize: 12,
    lineHeight: 17,
  },
  segmented: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 12,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 36,
    paddingHorizontal: 8,
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentText: {
    fontSize: 13,
    flexShrink: 1,
  },
  chips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    fontSize: 13,
    fontWeight: "500",
  },
  subBox: {
    borderRadius: 12,
    padding: 12,
    gap: 10,
  },
  subBoxHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  subBoxTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  cronPreview: {
    fontFamily: MONO,
    fontSize: 12,
  },
  presetGrid: {
    flexDirection: "row",
    gap: 6,
  },
  presetBtn: {
    flex: 1,
    minHeight: 32,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  presetText: {
    fontSize: 12,
    fontWeight: "600",
  },
  timeRow: {
    flexDirection: "row",
    gap: 8,
  },
  timeField: {
    flex: 1,
    gap: 4,
  },
  timeFieldWide: {
    flex: 1.5,
    gap: 4,
  },
  smallInput: {
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 15,
  },
  eventFields: {
    gap: 10,
  },
  switchGroup: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  switchRow: {
    minHeight: 48,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  divided: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rowLabel: {
    fontSize: 15,
    fontWeight: "500",
    flex: 1,
  },
});

export default withTextSizePage(AutomationEditScreen);
