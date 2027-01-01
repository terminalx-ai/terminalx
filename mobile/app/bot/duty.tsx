import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronLeft, Trash2 } from "lucide-react-native";
import type {
  AutomationSchedule,
  DutyReportsTo,
  DutyWake,
  PhoneDutyInput,
  PullRequestEvent,
  SchedulePreset,
} from "@mobile/data/phase3-types";
import {
  BOTS_MANAGE_FORBIDDEN_MESSAGE,
  BOTS_MANAGE_UNAVAILABLE_MESSAGE,
  useBotManageDetail,
} from "@mobile/data/use-bots-manage";
import {
  BotSegmentedControl,
  BotToggleSwitch,
  MONO_FONT,
} from "@mobile/components/bots/BotToggleSwitch";
import { resolveBotsManageApi } from "@mobile/components/bots/helpers";
import { useApp } from "@mobile/state/AppProvider";
import { connectionUsable, useConnectionState } from "@mobile/state/connection-view";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

type WakeMode = "preset" | "cron" | "events";
type EventProviderKind =
  | "githubPullRequest"
  | "githubMention"
  | "githubSecurityAlert"
  | "linearIssue"
  | "linearMention";

const PRESET_OPTIONS: readonly { key: SchedulePreset; label: string }[] = [
  { key: "hourly", label: "Hourly" },
  { key: "daily", label: "Daily" },
  { key: "weekdays", label: "Weekdays" },
  { key: "weekly", label: "Weekly" },
];

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

const PR_EVENTS: readonly { key: PullRequestEvent; label: string }[] = [
  { key: "opened", label: "Opened" },
  { key: "pushed", label: "Pushed" },
  { key: "reviewRequested", label: "Review requested" },
  { key: "checkFailed", label: "Check failed" },
];

const EVENT_SOURCES: readonly { key: EventProviderKind; label: string }[] = [
  { key: "githubPullRequest", label: "GitHub PR" },
  { key: "githubMention", label: "GitHub @mention" },
  { key: "githubSecurityAlert", label: "GitHub security alert" },
  { key: "linearIssue", label: "Linear issue" },
  { key: "linearMention", label: "Linear mention" },
];

function cronPreview(
  preset: SchedulePreset,
  hour: number,
  minute: number,
  weekdays: string[],
): string {
  if (preset === "hourly") return `${minute} * * * *`;
  if (preset === "daily") return `${minute} ${hour} * * *`;
  if (preset === "weekdays") return `${minute} ${hour} * * 1-5`;
  const map: Record<string, string> = {
    SU: "0",
    MO: "1",
    TU: "2",
    WE: "3",
    TH: "4",
    FR: "5",
    SA: "6",
  };
  const dow = weekdays.length ? weekdays.map((d) => map[d] ?? "1").join(",") : "1";
  return `${minute} ${hour} * * ${dow}`;
}

function parseClockField(value: string, max: number, fallback: number): number {
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) return fallback;
  return parsed;
}

/**
 * Create / Edit Duty form (38.03) supporting Preset schedules, Custom cron,
 * and GitHub/Linear event triggers -> `bots.dutyCreate` / `bots.dutyUpdate`.
 */
export default function BotDutyScreen() {
  const params = useLocalSearchParams<{
    botId: string;
    botName?: string;
    dutyId?: string;
    name?: string;
    prompt?: string;
    scheduleKind?: string;
    preset?: string;
    cron?: string;
    hour?: string;
    minute?: string;
    weekdays?: string;
    enabled?: string;
    reportsTo?: string;
    events?: string;
  }>();

  const app = useApp();
  const router = useRouter();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const connected = connectionUsable(useConnectionState(app));
  const manageApi = resolveBotsManageApi(app.api);
  const manage = useBotManageDetail({
    api: manageApi,
    botId: params.botId ?? null,
    enabled: Boolean(app.activeHost && params.botId),
  });

  const isEdit = Boolean(params.dutyId);
  const initialWakeMode = (): WakeMode => {
    if (params.events === "1") return "events";
    if (params.scheduleKind === "cron") return "cron";
    return "preset";
  };

  const [name, setName] = useState(params.name ?? "");
  const [prompt, setPrompt] = useState(params.prompt ?? "");
  const [enabled, setEnabled] = useState(params.enabled !== "0");
  const [reportsTo, setReportsTo] = useState<DutyReportsTo>(
    (params.reportsTo as DutyReportsTo) || "terminalx",
  );
  const [wakeMode, setWakeMode] = useState<WakeMode>(initialWakeMode);

  // Preset schedule state
  const [preset, setPreset] = useState<SchedulePreset>(
    (["hourly", "daily", "weekdays", "weekly"].includes(params.preset ?? "")
      ? params.preset
      : "weekdays") as SchedulePreset,
  );
  const [hourText, setHourText] = useState(params.hour ?? "09");
  const [minuteText, setMinuteText] = useState(params.minute ?? "00");
  const [weekdays, setWeekdays] = useState<string[]>(() =>
    params.weekdays ? params.weekdays.split(",").filter(Boolean) : ["MO"],
  );

  // Custom cron state
  const [cronText, setCronText] = useState(params.cron || "0 9 * * 1-5");

  // Event trigger state
  const [eventKind, setEventKind] = useState<EventProviderKind>("githubPullRequest");
  const [githubRepo, setGithubRepo] = useState("");
  const [githubHandle, setGithubHandle] = useState("");
  const [prEvents, setPrEvents] = useState<PullRequestEvent[]>(["opened", "reviewRequested"]);
  const [linearTeamId, setLinearTeamId] = useState("");
  const [linearState, setLinearState] = useState("");
  const [pollMinutes, setPollMinutes] = useState("15");

  const [formError, setFormError] = useState<string | null>(null);

  const timezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })();

  const toggleWeekday = (day: string) => {
    setWeekdays((prev) =>
      prev.includes(day) ? (prev.length > 1 ? prev.filter((d) => d !== day) : prev) : [...prev, day],
    );
  };

  const togglePrEvent = (ev: PullRequestEvent) => {
    setPrEvents((prev) =>
      prev.includes(ev) ? (prev.length > 1 ? prev.filter((e) => e !== ev) : prev) : [...prev, ev],
    );
  };

  const buildSchedule = (): AutomationSchedule => {
    const dtstart = new Date().toISOString();
    if (wakeMode === "cron") {
      return {
        kind: "cron",
        cron: cronText.trim(),
        weekdays: [],
        timezone,
        dtstart,
      };
    }
    const hour = parseClockField(hourText, 23, 9);
    const minute = parseClockField(minuteText, 59, 0);
    return {
      kind: "preset",
      preset,
      hour,
      minute,
      weekdays: preset === "weekly" ? weekdays : [],
      timezone,
      dtstart,
    };
  };

  const buildWake = (): { wake: DutyWake | null; error?: string } => {
    if (wakeMode !== "events") return { wake: null };
    const poll = Math.max(1, parseClockField(pollMinutes, 1440, 15));
    if (eventKind === "githubPullRequest") {
      if (!githubRepo.trim()) {
        return { wake: null, error: "Enter a GitHub repository (owner/repo)." };
      }
      return {
        wake: {
          source: {
            kind: "githubPullRequest",
            repo: githubRepo.trim(),
            events: prEvents,
            labels: [],
          },
          pollIntervalMinutes: poll,
          maxRunsPerTick: 1,
        },
      };
    }
    if (eventKind === "githubMention" || eventKind === "githubSecurityAlert") {
      if (!githubRepo.trim()) {
        return { wake: null, error: "Enter a GitHub repository (owner/repo)." };
      }
      return {
        wake: {
          source: {
            kind: eventKind,
            repo: githubRepo.trim(),
            ...(githubHandle.trim() ? { handle: githubHandle.trim() } : {}),
          },
          pollIntervalMinutes: poll,
          maxRunsPerTick: 1,
        },
      };
    }
    if (eventKind === "linearIssue") {
      if (!linearTeamId.trim()) {
        return { wake: null, error: "Enter a Linear team ID or key." };
      }
      return {
        wake: {
          source: {
            kind: "linearIssue",
            teamId: linearTeamId.trim(),
            state: linearState.trim() || null,
            labels: [],
            report: {
              comment: true,
              commentOnFailure: false,
            },
          },
          pollIntervalMinutes: poll,
          maxRunsPerTick: 1,
        },
      };
    }
    if (!linearTeamId.trim()) {
      return { wake: null, error: "Enter a Linear team ID or key." };
    }
    return {
      wake: {
        source: {
          kind: "linearMention",
          teamId: linearTeamId.trim(),
        },
        pollIntervalMinutes: poll,
        maxRunsPerTick: 1,
      },
    };
  };

  const handleSave = async () => {
    const cleanName = name.trim();
    const cleanPrompt = prompt.trim();
    if (!cleanName) {
      setFormError("Enter a name for this duty.");
      return;
    }
    if (!cleanPrompt) {
      setFormError("Enter instructions for what the bot should do when it wakes.");
      return;
    }
    if (wakeMode === "cron") {
      const parts = cronText.trim().split(/\s+/).filter(Boolean);
      if (parts.length !== 5) {
        setFormError("Enter a standard 5-field cron expression (e.g. 0 9 * * 1-5).");
        return;
      }
    }
    const { wake, error: wakeErr } = buildWake();
    if (wakeErr) {
      setFormError(wakeErr);
      return;
    }

    setFormError(null);
    const input: PhoneDutyInput = {
      name: cleanName,
      prompt: cleanPrompt,
      schedule: buildSchedule(),
      precheck: null,
      reportsTo,
      enabled,
      wake,
    };

    const res =
      isEdit && params.dutyId
        ? await manage.dutyUpdate(params.dutyId, input)
        : await manage.dutyCreate(input);
    if (!res.ok) {
      setFormError(res.message);
      return;
    }
    router.back();
  };

  const handleDelete = () => {
    if (!params.dutyId) return;
    Alert.alert(`Delete "${name || "this duty"}"?`, "This stops future scheduled runs.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete duty",
        style: "destructive",
        onPress: () => {
          void manage.dutyDelete(params.dutyId!).then((res) => {
            if (!res.ok) {
              setFormError(res.message);
              return;
            }
            router.back();
          });
        },
      },
    ]);
  };

  const parsedHour = parseClockField(hourText, 23, 9);
  const parsedMinute = parseClockField(minuteText, 59, 0);

  return (
    <KeyboardAvoidingView
      style={[styles.page, { backgroundColor: palette.page, paddingTop: insets.top }]}
      behavior={keyboardAvoidingBehavior()}
    >
      <Stack.Screen options={{ title: isEdit ? "Edit duty" : "New duty", headerShown: false }} />
      <View style={styles.header}>
        <GlassIconButton
          label="Back"
          icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={1.8} />}
          onPress={() => router.back()}
        />
        <View style={styles.headerTitles}>
          <Text accessibilityRole="header" style={[styles.headerTitle, { color: palette.ink }]}>
            {isEdit ? "Edit duty" : "New duty"}
          </Text>
          {params.botName ? (
            <Text style={[styles.headerSub, { color: palette.muted }]}>{params.botName}</Text>
          ) : null}
        </View>
      </View>

      {!manage.loading && !manage.supported ? (
        <View style={styles.fallbackWrap}>
          <EmptyState title="Duty authoring unavailable" detail={BOTS_MANAGE_UNAVAILABLE_MESSAGE} />
          <Button label="Go back" kind="secondary" onPress={() => router.back()} />
        </View>
      ) : !manage.loading && !manage.canDrive ? (
        <View style={styles.fallbackWrap}>
          <EmptyState title="View-only device" detail={BOTS_MANAGE_FORBIDDEN_MESSAGE} />
          <Button label="Go back" kind="secondary" onPress={() => router.back()} />
        </View>
      ) : (
        <ScrollView
          style={styles.page}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
        >
          {formError ? (
            <View
              testID="duty-form-error"
              accessibilityRole="alert"
              style={[
                styles.errorBanner,
                { borderColor: `${palette.danger}55` },
              ]}
            >
              <Text style={[styles.errorText, { color: palette.danger }]}>{formError}</Text>
            </View>
          ) : null}

          <Card style={styles.formCard}>
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Duty name</Text>
              <TextInput
                testID="duty-name-input"
                accessibilityLabel="Duty name"
                value={name}
                onChangeText={(next) => {
                  setName(next);
                  setFormError(null);
                }}
                placeholder="e.g. Release readiness check"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    color: palette.ink,
                  },
                ]}
              />
            </View>

            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Instructions</Text>
              <TextInput
                testID="duty-prompt-input"
                accessibilityLabel="Duty instructions"
                value={prompt}
                onChangeText={(next) => {
                  setPrompt(next);
                  setFormError(null);
                }}
                placeholder="Inspect failing checks or open tickets and report blockers…"
                placeholderTextColor={palette.faint}
                multiline
                textAlignVertical="top"
                style={[
                  styles.multiline,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    color: palette.ink,
                  },
                ]}
              />
            </View>

            <View style={styles.rowBetween}>
              <View style={styles.flex1}>
                <Text style={[styles.rowTitle, { color: palette.ink }]}>Duty enabled</Text>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  Start waking automatically once saved
                </Text>
              </View>
              <BotToggleSwitch
                testID="duty-enabled-toggle"
                label="Duty enabled"
                value={enabled}
                onValueChange={setEnabled}
              />
            </View>

            {/* Wake Trigger Selector */}
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>When it wakes</Text>
              <BotSegmentedControl
                accessibilityLabel="Duty wake trigger mode"
                value={wakeMode}
                onChange={(next) => {
                  setWakeMode(next);
                  setFormError(null);
                }}
                options={[
                  { key: "preset", label: "Preset", testID: "duty-mode-preset" },
                  { key: "cron", label: "Custom cron", testID: "duty-mode-cron" },
                  { key: "events", label: "Events", testID: "duty-mode-events" },
                ]}
              />
            </View>

            {/* Preset Controls */}
            {wakeMode === "preset" ? (
              <View
                testID="duty-preset-panel"
                style={[
                  styles.subBox,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <View style={styles.chipWrap}>
                  {PRESET_OPTIONS.map((opt) => {
                    const selected = preset === opt.key;
                    return (
                      <Pressable
                        key={opt.key}
                        testID={`duty-preset-${opt.key}`}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => setPreset(opt.key)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? palette.selected : palette.card,
                            borderColor: selected ? palette.accent : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? palette.ink : palette.muted },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <View style={styles.timeRow}>
                  {preset !== "hourly" ? (
                    <View style={styles.flex1}>
                      <Text style={[styles.fieldLabel, { color: palette.muted }]}>Hour (0–23)</Text>
                      <TextInput
                        testID="duty-hour-input"
                        accessibilityLabel="Schedule hour"
                        value={hourText}
                        onChangeText={setHourText}
                        keyboardType="number-pad"
                        style={[
                          styles.monoInput,
                          {
                            backgroundColor: palette.card,
                            borderColor: palette.border,
                            color: palette.ink,
                          },
                        ]}
                      />
                    </View>
                  ) : null}
                  <View style={styles.flex1}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>Minute (0–59)</Text>
                    <TextInput
                      testID="duty-minute-input"
                      accessibilityLabel="Schedule minute"
                      value={minuteText}
                      onChangeText={setMinuteText}
                      keyboardType="number-pad"
                      style={[
                        styles.monoInput,
                        {
                          backgroundColor: palette.card,
                          borderColor: palette.border,
                          color: palette.ink,
                        },
                      ]}
                    />
                  </View>
                </View>

                {preset === "weekly" ? (
                  <View style={styles.chipWrap}>
                    {WEEKDAYS.map((day) => {
                      const active = weekdays.includes(day);
                      return (
                        <Pressable
                          key={day}
                          testID={`duty-weekday-${day}`}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: active }}
                          onPress={() => toggleWeekday(day)}
                          style={[
                            styles.dayChip,
                            {
                              backgroundColor: active ? palette.accent : palette.card,
                              borderColor: active ? palette.accent : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.chipText,
                              { color: active ? palette.accentInk : palette.muted },
                            ]}
                          >
                            {day}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                <View style={[styles.previewRow, { borderTopColor: palette.border }]}>
                  <Text style={[styles.previewLabel, { color: palette.muted }]}>
                    As cron
                  </Text>
                  <Text style={[styles.previewMono, { color: palette.ink }]}>
                    {cronPreview(preset, parsedHour, parsedMinute, weekdays)}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Custom cron Controls */}
            {wakeMode === "cron" ? (
              <View
                testID="duty-cron-panel"
                style={[
                  styles.subBox,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                  5-field cron expression ({timezone})
                </Text>
                <TextInput
                  testID="duty-cron-input"
                  accessibilityLabel="Cron expression"
                  value={cronText}
                  onChangeText={(next) => {
                    setCronText(next);
                    setFormError(null);
                  }}
                  placeholder="0 9 * * 1-5"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.monoInput,
                    {
                      backgroundColor: palette.card,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
                <View style={styles.chipWrap}>
                  {["*/15 * * * *", "0 9 * * 1-5", "0 23 * * *"].map((example) => (
                    <Pressable
                      key={example}
                      accessibilityRole="button"
                      onPress={() => setCronText(example)}
                      style={[
                        styles.chip,
                        { backgroundColor: palette.card, borderColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.previewMono, { color: palette.muted }]}>{example}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}

            {/* GitHub / Linear Event Triggers */}
            {wakeMode === "events" ? (
              <View
                testID="duty-events-panel"
                style={[
                  styles.subBox,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>Event source</Text>
                <View style={styles.chipWrap}>
                  {EVENT_SOURCES.map((src) => {
                    const selected = eventKind === src.key;
                    return (
                      <Pressable
                        key={src.key}
                        testID={`duty-event-source-${src.key}`}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => {
                          setEventKind(src.key);
                          setFormError(null);
                        }}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? palette.selected : palette.card,
                            borderColor: selected ? palette.accent : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? palette.ink : palette.muted },
                          ]}
                        >
                          {src.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {eventKind === "githubPullRequest" ||
                eventKind === "githubMention" ||
                eventKind === "githubSecurityAlert" ? (
                  <>
                    <View style={styles.field}>
                      <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                        GitHub repository (owner/repo)
                      </Text>
                      <TextInput
                        testID="duty-event-repo"
                        accessibilityLabel="GitHub repository"
                        value={githubRepo}
                        onChangeText={setGithubRepo}
                        placeholder="terminalx/app"
                        placeholderTextColor={palette.faint}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={[
                          styles.monoInput,
                          {
                            backgroundColor: palette.card,
                            borderColor: palette.border,
                            color: palette.ink,
                          },
                        ]}
                      />
                    </View>
                    {eventKind === "githubPullRequest" ? (
                      <View style={styles.field}>
                        <Text style={[styles.fieldLabel, { color: palette.muted }]}>PR events</Text>
                        <View style={styles.chipWrap}>
                          {PR_EVENTS.map((ev) => {
                            const active = prEvents.includes(ev.key);
                            return (
                              <Pressable
                                key={ev.key}
                                testID={`duty-pr-event-${ev.key}`}
                                accessibilityRole="checkbox"
                                accessibilityState={{ checked: active }}
                                onPress={() => togglePrEvent(ev.key)}
                                style={[
                                  styles.chip,
                                  {
                                    backgroundColor: active ? palette.selected : palette.card,
                                    borderColor: active ? palette.accent : palette.border,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.chipText,
                                    { color: active ? palette.ink : palette.muted },
                                  ]}
                                >
                                  {ev.label}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    ) : null}
                    {eventKind === "githubMention" ? (
                      <View style={styles.field}>
                        <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                          Mention handle (optional)
                        </Text>
                        <TextInput
                          testID="duty-event-handle"
                          accessibilityLabel="GitHub mention handle"
                          value={githubHandle}
                          onChangeText={setGithubHandle}
                          placeholder="@atlas"
                          placeholderTextColor={palette.faint}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={[
                            styles.monoInput,
                            {
                              backgroundColor: palette.card,
                              borderColor: palette.border,
                              color: palette.ink,
                            },
                          ]}
                        />
                      </View>
                    ) : null}
                  </>
                ) : (
                  <>
                    <View style={styles.field}>
                      <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                        Linear team ID or key
                      </Text>
                      <TextInput
                        testID="duty-event-team"
                        accessibilityLabel="Linear team"
                        value={linearTeamId}
                        onChangeText={setLinearTeamId}
                        placeholder="ENG"
                        placeholderTextColor={palette.faint}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        style={[
                          styles.monoInput,
                          {
                            backgroundColor: palette.card,
                            borderColor: palette.border,
                            color: palette.ink,
                          },
                        ]}
                      />
                    </View>
                    {eventKind === "linearIssue" ? (
                      <View style={styles.field}>
                        <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                          State filter (optional)
                        </Text>
                        <TextInput
                          testID="duty-event-state"
                          accessibilityLabel="Linear state filter"
                          value={linearState}
                          onChangeText={setLinearState}
                          placeholder="Triage"
                          placeholderTextColor={palette.faint}
                          style={[
                            styles.input,
                            {
                              backgroundColor: palette.card,
                              borderColor: palette.border,
                              color: palette.ink,
                            },
                          ]}
                        />
                      </View>
                    ) : null}
                  </>
                )}

                <View style={styles.field}>
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                    Poll interval (minutes)
                  </Text>
                  <TextInput
                    testID="duty-event-poll"
                    accessibilityLabel="Poll interval minutes"
                    value={pollMinutes}
                    onChangeText={setPollMinutes}
                    keyboardType="number-pad"
                    style={[
                      styles.monoInput,
                      {
                        backgroundColor: palette.card,
                        borderColor: palette.border,
                        color: palette.ink,
                      },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {/* Reports To */}
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Reports to</Text>
              <View style={styles.chipWrap}>
                {(
                  [
                    { key: "terminalx", label: "Home chat" },
                    { key: "lead", label: "Lead" },
                  ] as const
                ).map((opt) => {
                  const selected = reportsTo === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      testID={`duty-reports-${opt.key}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      onPress={() => setReportsTo(opt.key)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: selected ? palette.selected : palette.raised,
                          borderColor: palette.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          { color: selected ? palette.ink : palette.muted },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.navRow}>
              <Button label="Cancel" kind="secondary" onPress={() => router.back()} />
              <Button
                testID="duty-save-button"
                label={manage.mutating ? "Saving…" : isEdit ? "Save changes" : "Save duty"}
                disabled={!connected || manage.mutating}
                onPress={() => void handleSave()}
                style={styles.flex1}
              />
            </View>

            {isEdit ? (
              <Button
                testID="duty-form-delete"
                label="Delete duty"
                kind="danger"
                size="small"
                disabled={!connected || manage.mutating}
                icon={(color) => <Trash2 size={14} color={color} />}
                onPress={handleDelete}
              />
            ) : null}
          </Card>
        </ScrollView>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 10,
  },
  headerTitles: { flex: 1, gap: 1 },
  headerTitle: { fontSize: 20, fontWeight: "600" },
  headerSub: { ...typography.body },
  fallbackWrap: { padding: 16, gap: 12 },
  content: { paddingHorizontal: 16, paddingTop: 6, gap: 12 },
  errorBanner: { borderRadius: 12, borderWidth: 1, padding: 12 },
  errorText: { ...typography.body, fontWeight: "500" },
  formCard: { padding: 14, gap: 14 },
  field: { gap: 6 },
  fieldLabel: { ...typography.support, fontWeight: "500" },
  input: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  monoInput: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 15,
    fontFamily: MONO_FONT,
  },
  multiline: {
    minHeight: 96,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    lineHeight: 20,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  rowTitle: { ...typography.body, fontWeight: "600" },
  rowSub: { ...typography.support },
  subBox: {
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dayChip: {
    minWidth: 38,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
  },
  chipText: { ...typography.support, fontWeight: "600" },
  timeRow: { flexDirection: "row", gap: 10 },
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
  previewLabel: { ...typography.support },
  previewMono: { ...typography.code, fontFamily: MONO_FONT },
  navRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 4 },
  flex1: { flex: 1 },
});
