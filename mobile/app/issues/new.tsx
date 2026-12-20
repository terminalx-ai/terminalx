import { useEffect, useMemo, useState } from "react";
import {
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
import { ChevronLeft, CircleDot, Layers } from "lucide-react-native";
import type { DeviceScope, IssueProject, IssueProvider, NewSessionOptions } from "@mobile/data/host-api";
import {
  ISSUES_PIPELINE_FORBIDDEN_MESSAGE,
  ISSUES_PIPELINE_UNAVAILABLE_MESSAGE,
} from "@mobile/data/use-issues-pipeline";
import { useApp } from "@mobile/state/AppProvider";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { parseCommaTags } from "@mobile/components/issues/issue-format";

type WritableProvider = IssueProvider;

const WRITABLE_PROVIDERS: readonly { id: WritableProvider; label: string }[] = [
  { id: "github", label: "GitHub" },
  { id: "linear", label: "Linear" },
  { id: "jira", label: "Jira" },
];

const ISSUE_PRIORITIES: readonly { value: number; label: string }[] = [
  { value: 0, label: "None" },
  { value: 1, label: "Urgent" },
  { value: 2, label: "High" },
  { value: 3, label: "Medium" },
  { value: 4, label: "Low" },
];

function initialWritableProvider(raw?: string): WritableProvider {
  const lower = raw?.toLowerCase();
  if (lower === "github") return "github";
  if (lower === "jira") return "jira";
  return "linear";
}

/**
 * Create GitHub, Linear, or Jira issue screen (PRO-636, board 36.02).
 * Gates creation on Driver scope and `issuesPipeline: 1`.
 */
export default function NewIssueScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    provider?: string;
    projectId?: string;
    sessionId?: string;
    projectName?: string;
    jiraProjectKey?: string;
  }>();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [provider, setProvider] = useState<WritableProvider>(() =>
    initialWritableProvider(params.provider),
  );
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [labelsInput, setLabelsInput] = useState("");
  const [priority, setPriority] = useState<number>(0);
  const [teamId, setTeamId] = useState(params.jiraProjectKey ?? "");
  const [jiraProjects, setJiraProjects] = useState<IssueProject[]>([]);
  const [projectId, setProjectId] = useState<string | undefined>(params.projectId);
  const [sessionOptions, setSessionOptions] = useState<NewSessionOptions | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [deviceScope, setDeviceScope] = useState<DeviceScope | null | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const linked = app.connectionStage === "connected" && Boolean(app.activeHost);

  useEffect(() => {
    if (!linked) {
      setSupported(false);
      setDeviceScope(null);
      return;
    }
    let active = true;
    void Promise.all([
      typeof app.api?.hasIssuesPipeline === "function"
        ? app.api.hasIssuesPipeline().catch(() => false)
        : Promise.resolve(false),
      typeof app.api?.deviceScope === "function"
        ? app.api.deviceScope().catch(() => null)
        : Promise.resolve(null),
      typeof app.api?.newSessionOptions === "function"
        ? app.api.newSessionOptions().catch(() => null)
        : Promise.resolve(null),
    ]).then(([hasIssues, scope, opts]) => {
      if (!active) return;
      setSupported(hasIssues);
      setDeviceScope(scope);
      if (opts) {
        setSessionOptions(opts);
        setProjectId((prev) => prev ?? opts.projects.find((p) => p.lastUsed)?.id ?? opts.projects[0]?.id);
      }
    });
    return () => {
      active = false;
    };
  }, [app.api, linked, app.activeHost?.id]);

  useEffect(() => {
    if (!linked || provider !== "jira" || typeof app.api?.issuesProjects !== "function") return;
    let active = true;
    void app.api
      .issuesProjects({ provider: "jira" })
      .then((res) => {
        if (!active) return;
        const list = res?.projects ?? [];
        setJiraProjects(list);
        setTeamId((prev) => (prev.trim() ? prev : list[0]?.key || list[0]?.id || ""));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [app.api, linked, provider]);

  const parsedLabels = useMemo(() => parseCommaTags(labelsInput), [labelsInput]);
  const canDrive = deviceScope === "driver";
  const needsJiraKey = provider === "jira" && !teamId.trim();
  const canSubmit = Boolean(linked && supported && canDrive && title.trim() && !needsJiraKey && !submitting);

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const accentBorder = paletteTint(palette.accent, "58") ?? palette.border;
  const dangerSoft = paletteTint(palette.danger, "24") ?? palette.raised;
  const dangerBorder = paletteTint(palette.danger, "58") ?? palette.border;

  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle || !canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await app.api.issuesCreate({
        provider,
        projectId,
        sessionId: params.sessionId,
        title: trimmedTitle,
        description: description.trim() || undefined,
        labels: parsedLabels.length > 0 ? parsedLabels : undefined,
        ...(provider !== "github" && priority > 0 ? { priority } : {}),
        ...(provider === "linear" && teamId.trim() ? { teamId: teamId.trim() } : {}),
        ...(provider === "jira" && teamId.trim() ? { teamId: teamId.trim().toUpperCase() } : {}),
      });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      router.replace({
        pathname: "/issues/[issueId]",
        params: {
          issueId: res.value.issue.id,
          provider,
          ...(projectId ? { projectId } : {}),
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(params.projectName ? { projectName: params.projectName } : {}),
        },
      });
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not create issue.");
    } finally {
      setSubmitting(false);
    }
  };

  const hostLabel = app.activeHost ? hostDisplayName(app.activeHost) : "No computer";

  return (
    <View style={[styles.page, { backgroundColor: palette.page }]}>
      <Stack.Screen options={{ title: "New issue", headerShown: false }} />

      <View style={[styles.header, { paddingTop: insets.top + 6, backgroundColor: palette.page }]}>
        <GlassIconButton
          label="Back"
          size={40}
          icon={<ChevronLeft size={23} color={palette.ink} strokeWidth={2.2} />}
          onPress={() => router.back()}
        />
        <View style={styles.headerCol}>
          <Text accessibilityRole="header" style={[styles.headerTitle, { color: palette.ink }]}>
            New Issue
          </Text>
          <Text style={[styles.headerSub, { color: palette.muted }]} numberOfLines={1}>
            {[params.projectName || null, hostLabel].filter(Boolean).join(" · ")}
          </Text>
        </View>
      </View>

      {!linked ? (
        <View style={styles.stateWrap}>
          <EmptyState
            title="Computer disconnected"
            detail="Reconnect to create an issue on GitHub, Linear, or Jira."
          />
          <Button label="Reconnect" onPress={() => app.retryConnection()} />
        </View>
      ) : supported === null || deviceScope === undefined ? (
        <EmptyState busy title="Preparing form" detail="Checking issue tracker capabilities…" />
      ) : !supported ? (
        <EmptyState
          title="Update TerminalX on your computer"
          detail={ISSUES_PIPELINE_UNAVAILABLE_MESSAGE}
        />
      ) : !canDrive ? (
        <EmptyState
          title="View-only device"
          detail={ISSUES_PIPELINE_FORBIDDEN_MESSAGE}
        />
      ) : (
        <KeyboardAvoidingView style={styles.flex} behavior={keyboardAvoidingBehavior()}>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[
              styles.content,
              { paddingBottom: Math.max(insets.bottom, 16) + 28 },
            ]}
          >
            {/* Provider Selector (GitHub / Linear / Jira) */}
            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>TRACKER</Text>
              <View
                accessibilityRole="tablist"
                testID="new-issue-provider-selector"
                style={[styles.providerRow, { backgroundColor: palette.raised }]}
              >
                {WRITABLE_PROVIDERS.map((entry) => {
                  const active = provider === entry.id;
                  return (
                    <Pressable
                      key={entry.id}
                      accessibilityRole="tab"
                      accessibilityLabel={entry.label}
                      accessibilityState={{ selected: active }}
                      testID={`new-issue-provider-${entry.id}`}
                      onPress={() => setProvider(entry.id)}
                      style={[
                        styles.providerTab,
                        active && {
                          backgroundColor: palette.card,
                          borderColor: palette.border,
                          borderWidth: StyleSheet.hairlineWidth,
                        },
                      ]}
                    >
                      {entry.id === "github" ? (
                        <CircleDot
                          size={14}
                          color={active ? palette.accent : palette.muted}
                          strokeWidth={2}
                        />
                      ) : entry.id === "linear" ? (
                        <Layers
                          size={14}
                          color={active ? palette.accent : palette.muted}
                          strokeWidth={2}
                        />
                      ) : null}
                      <Text
                        style={[
                          styles.providerTabText,
                          {
                            color: active ? palette.ink : palette.muted,
                            fontWeight: active ? "600" : "500",
                          },
                        ]}
                      >
                        {entry.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* Project Picker if multiple projects exist and none fixed */}
            {sessionOptions && sessionOptions.projects.length > 1 && !params.projectId ? (
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>PROJECT</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.chipsRow}
                >
                  {sessionOptions.projects.map((proj) => {
                    const active = proj.id === projectId;
                    return (
                      <Pressable
                        key={proj.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setProjectId(proj.id)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: active ? accentSoft : palette.raised,
                            borderColor: active ? accentBorder : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: active ? palette.accent : palette.muted },
                          ]}
                        >
                          {proj.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {/* Title & Description Card */}
            <Card style={styles.formCard}>
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>TITLE</Text>
                <TextInput
                  accessibilityLabel="Issue title"
                  testID="new-issue-title-input"
                  value={title}
                  onChangeText={setTitle}
                  placeholder="Short, descriptive summary"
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

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>DESCRIPTION</Text>
                <TextInput
                  accessibilityLabel="Issue description"
                  testID="new-issue-description-input"
                  value={description}
                  onChangeText={setDescription}
                  multiline
                  placeholder="Context, reproduction steps, or acceptance criteria (Markdown supported)…"
                  placeholderTextColor={palette.faint}
                  style={[
                    styles.textArea,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>LABELS</Text>
                <TextInput
                  accessibilityLabel="Issue labels"
                  testID="new-issue-labels-input"
                  value={labelsInput}
                  onChangeText={setLabelsInput}
                  placeholder="mobile, bug, high-priority"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  style={[
                    styles.input,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
                {parsedLabels.length > 0 ? (
                  <View style={styles.labelPreviewRow}>
                    {parsedLabels.map((lbl) => (
                      <View
                        key={lbl}
                        style={[
                          styles.previewTag,
                          { backgroundColor: palette.raised, borderColor: palette.border },
                        ]}
                      >
                        <Text style={[styles.previewTagText, { color: palette.muted }]}>{lbl}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>

              {/* Linear & Jira Priority & Team/Project Key */}
              {provider === "linear" || provider === "jira" ? (
                <>
                  <View style={styles.fieldGroup}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>PRIORITY</Text>
                    <View style={styles.chipsWrap}>
                      {ISSUE_PRIORITIES.map((opt) => {
                        const active = priority === opt.value;
                        return (
                          <Pressable
                            key={opt.value}
                            accessibilityRole="button"
                            accessibilityLabel={`Priority ${opt.label}`}
                            accessibilityState={{ selected: active }}
                            testID={`new-issue-priority-${opt.value}`}
                            onPress={() => setPriority(opt.value)}
                            style={[
                              styles.chip,
                              {
                                backgroundColor: active ? accentSoft : palette.raised,
                                borderColor: active ? accentBorder : palette.border,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.chipText,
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

                  <View style={styles.fieldGroup}>
                    <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                      {provider === "jira" ? "JIRA PROJECT KEY (REQUIRED)" : "TEAM ID (OPTIONAL)"}
                    </Text>
                    {provider === "jira" && jiraProjects.length > 0 ? (
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.chipsRow}
                      >
                        {jiraProjects.map((proj) => {
                          const key = proj.key || proj.id;
                          const active = teamId.trim().toUpperCase() === key.toUpperCase();
                          return (
                            <Pressable
                              key={proj.id}
                              accessibilityRole="button"
                              accessibilityState={{ selected: active }}
                              onPress={() => setTeamId(key)}
                              style={[
                                styles.chip,
                                {
                                  backgroundColor: active ? accentSoft : palette.raised,
                                  borderColor: active ? accentBorder : palette.border,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.chipText,
                                  { color: active ? palette.accent : palette.muted },
                                ]}
                              >
                                {`${key} · ${proj.name}`}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                    ) : null}
                    <TextInput
                      accessibilityLabel={provider === "jira" ? "Jira project key" : "Linear team ID"}
                      testID="new-issue-team-input"
                      value={teamId}
                      onChangeText={(text) => setTeamId(provider === "jira" ? text.toUpperCase() : text)}
                      placeholder={
                        provider === "jira"
                          ? "e.g. ENG"
                          : "Leave blank to use default Linear team"
                      }
                      placeholderTextColor={palette.faint}
                      autoCapitalize={provider === "jira" ? "characters" : "none"}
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
                </>
              ) : null}
            </Card>

            {error ? (
              <View
                accessibilityRole="alert"
                testID="new-issue-error"
                style={[
                  styles.errorBox,
                  { backgroundColor: dangerSoft, borderColor: dangerBorder },
                ]}
              >
                <Text style={[styles.errorText, { color: palette.danger }]}>{error}</Text>
              </View>
            ) : null}

            <Button
              label={
                submitting
                  ? "Creating issue…"
                  : `Create on ${provider === "github" ? "GitHub" : provider === "jira" ? "Jira" : "Linear"}`
              }
              testID="create-issue-submit-button"
              disabled={!canSubmit}
              onPress={() => void handleSubmit()}
            />
          </ScrollView>
        </KeyboardAvoidingView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  flex: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  headerCol: {
    flex: 1,
    minWidth: 0,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.3,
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
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.7,
    marginLeft: 2,
  },
  providerRow: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 12,
    gap: 4,
  },
  providerTab: {
    flex: 1,
    minHeight: 38,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  providerTabText: {
    fontSize: 13.5,
  },
  jiraHintRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 4,
  },
  jiraHintText: {
    fontSize: 11.5,
  },
  formCard: {
    padding: 15,
    gap: 14,
  },
  input: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  textArea: {
    minHeight: 120,
    maxHeight: 220,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    textAlignVertical: "top",
  },
  labelPreviewRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingTop: 2,
  },
  previewTag: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  previewTagText: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  chipsRow: {
    flexDirection: "row",
    gap: 6,
  },
  chipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  errorBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  stateWrap: {
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 20,
  },
});
