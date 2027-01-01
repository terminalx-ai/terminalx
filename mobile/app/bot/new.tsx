import { typography } from "@mobile/ui/typography";
import { useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CheckCircle2, ChevronLeft, Cpu, Laptop, Moon, Sparkles } from "lucide-react-native";
import type { BotRoleTemplate } from "@mobile/data/phase3-types";
import {
  BOTS_MANAGE_FORBIDDEN_MESSAGE,
  BOTS_MANAGE_UNAVAILABLE_MESSAGE,
  useBotsFleetManage,
  validateQuietHours,
} from "@mobile/data/use-bots-manage";
import { BotToggleSwitch, MONO_FONT } from "@mobile/components/bots/BotToggleSwitch";
import { resolveBotsManageApi } from "@mobile/components/bots/helpers";
import { useApp } from "@mobile/state/AppProvider";
import { connectionUsable, useConnectionState } from "@mobile/state/connection-view";
import { useHostWords } from "@mobile/state/host-words";
import { BotAvatar } from "@mobile/ui/bots";
import { GlassIconButton } from "@mobile/ui/glass";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

type WizardStep = 1 | 2 | 3;

const HARNESS_OPTIONS = [
  { key: "claude", label: "Claude Code" },
  { key: "codex", label: "Codex" },
  { key: "opencode", label: "OpenCode" },
  { key: "gemini", label: "Gemini" },
] as const;

const ACCESS_OPTIONS = [
  { key: "full", label: "Full access", detail: "Acts without asking first" },
  { key: "askOutward", label: "Ask outward", detail: "Asks before anything but a read, an edit too" },
  { key: "readReport", label: "Read & report", detail: "Inspects and reports findings only" },
] as const;

const FALLBACK_TEMPLATES: BotRoleTemplate[] = [
  {
    id: "custom",
    title: "Custom bot",
    description: "Start from a blank role and write standing instructions yourself.",
    role: "",
    skills: [],
    duties: [],
  },
];

/**
 * Hire / Create Bot Wizard (38.01):
 * Step 1: Role template picker (`bots.templates`)
 * Step 2: Name, Role title & Standing instructions
 * Step 3: Workspace target, Model/Agent, Access mode & Quiet Hours -> `bots.create`.
 */
export default function HireBotScreen() {
  const app = useApp();
  const router = useRouter();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const words = useHostWords();
  const connected = connectionUsable(useConnectionState(app));
  const manageApi = resolveBotsManageApi(app.api);
  const fleet = useBotsFleetManage({ api: manageApi, enabled: Boolean(app.activeHost) });

  const templates = useMemo(
    () => (fleet.templates.length > 0 ? fleet.templates : FALLBACK_TEMPLATES),
    [fleet.templates],
  );

  const [step, setStep] = useState<WizardStep>(1);
  const [roleTemplateId, setRoleTemplateId] = useState<string>(() => templates[0]?.id ?? "custom");
  const [name, setName] = useState("");
  const [roleTitle, setRoleTitle] = useState("");
  const [roleText, setRoleText] = useState("");
  const [workspaceTarget, setWorkspaceTarget] = useState("personal");
  const [harness, setHarness] = useState<string>("claude");
  const [model, setModel] = useState("");
  const [access, setAccess] = useState<"full" | "askOutward" | "readReport">("askOutward");
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietFrom, setQuietFrom] = useState("22:00");
  const [quietTo, setQuietTo] = useState("07:30");
  const [formError, setFormError] = useState<string | null>(null);

  const selectedTemplate =
    templates.find((tpl) => tpl.id === roleTemplateId) ?? templates[0] ?? FALLBACK_TEMPLATES[0];

  const selectTemplate = (tpl: BotRoleTemplate) => {
    setRoleTemplateId(tpl.id);
    if (!roleTitle.trim() || templates.some((each) => each.title === roleTitle)) {
      setRoleTitle(tpl.title);
    }
    if (!roleText.trim() || templates.some((each) => each.role === roleText)) {
      setRoleText(tpl.role);
    }
    setFormError(null);
  };

  const handleHire = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setFormError("Enter a name for the bot.");
      setStep(2);
      return;
    }
    const quietHours = quietEnabled
      ? { from: quietFrom.trim(), to: quietTo.trim() }
      : null;
    const qhValidation = validateQuietHours(quietHours);
    if (qhValidation) {
      setFormError(qhValidation);
      setStep(3);
      return;
    }

    setFormError(null);
    const worksIn = workspaceTarget.trim() ? [workspaceTarget.trim()] : ["personal"];
    const res = await fleet.createBot({
      roleTemplateId: selectedTemplate.id,
      name: cleanName,
      roleTitle: roleTitle.trim() || selectedTemplate.title,
      harness,
      model: model.trim() || undefined,
      access,
      worksIn,
      roleText: roleText.trim() || undefined,
      quietHours,
    });
    if (!res.ok) {
      setFormError(res.message);
      return;
    }
    router.replace({
      pathname: "/bot/[botId]",
      params: { botId: res.value.bot.id, name: res.value.bot.name },
    });
  };

  const slugPreview = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  return (
    <KeyboardAvoidingView
      style={[styles.page, { backgroundColor: palette.page, paddingTop: insets.top }]}
      behavior={keyboardAvoidingBehavior()}
    >
      <Stack.Screen options={{ title: "New bot", headerShown: false }} />
      <View style={styles.header}>
        <GlassIconButton
          label="Back"
          icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={1.8} />}
          onPress={() => router.back()}
        />
        <View style={styles.headerTitles}>
          <Text accessibilityRole="header" style={[styles.headerTitle, { color: palette.ink }]}>
            New bot
          </Text>
          <Text style={[styles.headerSub, { color: palette.muted }]}>
            {`Step ${step} of 3 · ${words.This}`}
          </Text>
        </View>
      </View>

      {!fleet.loading && !fleet.supported ? (
        <View style={styles.fallbackWrap}>
          <EmptyState title="Bot authoring unavailable" detail={BOTS_MANAGE_UNAVAILABLE_MESSAGE} />
          <Button label="Go back" kind="secondary" onPress={() => router.back()} />
        </View>
      ) : !fleet.loading && !fleet.canDrive ? (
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
          {/* Stepper Pills */}
          <View style={styles.stepperRow}>
            {(
              [
                { num: 1 as const, label: "1. Template" },
                { num: 2 as const, label: "2. Identity" },
                { num: 3 as const, label: "3. Runtime" },
              ] as const
            ).map((item) => {
              const active = step === item.num;
              const done = step > item.num;
              return (
                <Pressable hitSlop={5}
                  key={item.num}
                  testID={`wizard-step-${item.num}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setStep(item.num)}
                  style={[
                    styles.stepPill,
                    {
                      backgroundColor: active
                        ? palette.selected
                        : done
                          ? "transparent"
                          : palette.raised,
                      borderColor: active ? `${palette.accent}66` : palette.border,
                    },
                  ]}
                >
                  {done ? <CheckCircle2 size={13} color={palette.success} /> : null}
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.stepPillText,
                      {
                        color: active
                          ? palette.accent
                          : done
                            ? palette.success
                            : palette.muted,
                        fontWeight: active ? "700" : "500",
                      },
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {formError ? (
            <View
              testID="hire-bot-error"
              accessibilityRole="alert"
              style={[
                styles.errorBanner,
                { borderColor: `${palette.danger}55` },
              ]}
            >
              <Text style={[styles.errorText, { color: palette.danger }]}>{formError}</Text>
            </View>
          ) : null}

          {/* Step 1: Role Templates */}
          {step === 1 ? (
            <View testID="wizard-panel-template" style={styles.section}>
              <Text accessibilityRole="header" style={[styles.sectionLabel, { color: palette.ink }]}>
                Role templates
              </Text>
              <View style={styles.templateGrid}>
                {templates.map((tpl) => {
                  const selected = tpl.id === selectedTemplate.id;
                  return (
                    <Pressable
                      key={tpl.id}
                      testID={`bot-template-${tpl.id}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      onPress={() => selectTemplate(tpl)}
                      style={[
                        styles.templateCard,
                        {
                          backgroundColor: selected ? palette.selected : palette.card,
                          borderColor: selected ? palette.accent : palette.border,
                          borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                        },
                      ]}
                    >
                      <BotAvatar
                        bot={{ roleTemplateId: tpl.id, name: tpl.title }}
                        size={34}
                      />
                      <View style={styles.templateBody}>
                        <Text numberOfLines={1} style={[styles.templateTitle, { color: palette.ink }]}>
                          {tpl.title}
                        </Text>
                        <Text numberOfLines={2} style={[styles.templateDesc, { color: palette.muted }]}>
                          {tpl.description || "Standing role instructions"}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
              <Button
                testID="wizard-next-identity"
                label="Continue to identity"
                onPress={() => setStep(2)}
              />
            </View>
          ) : null}

          {/* Step 2: Identity */}
          {step === 2 ? (
            <Card testID="wizard-panel-identity" style={styles.formCard}>
              <View style={styles.previewHead}>
                <BotAvatar
                  bot={{ roleTemplateId: selectedTemplate.id, name: name || selectedTemplate.title }}
                  size={40}
                />
                <View style={styles.flex1}>
                  <Text style={[styles.previewTitle, { color: palette.ink }]}>
                    {name.trim() || "New bot"}
                  </Text>
                  <Text style={[styles.previewSub, { color: palette.muted }]}>
                    {slugPreview ? `@${slugPreview} · ${selectedTemplate.title}` : selectedTemplate.title}
                  </Text>
                </View>
              </View>

              <View style={styles.field}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>Bot name</Text>
                <TextInput
                  testID="hire-bot-name"
                  accessibilityLabel="Bot name"
                  value={name}
                  onChangeText={(next) => {
                    setName(next);
                    setFormError(null);
                  }}
                  placeholder="e.g. Sentinel, Atlas, Nova"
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
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>Role title</Text>
                <TextInput
                  testID="hire-bot-role-title"
                  accessibilityLabel="Role title"
                  value={roleTitle}
                  onChangeText={setRoleTitle}
                  placeholder={selectedTemplate.title}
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
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                  Standing instructions (optional)
                </Text>
                <TextInput
                  testID="hire-bot-role-text"
                  accessibilityLabel="Role summary"
                  value={roleText}
                  onChangeText={setRoleText}
                  placeholder="What this bot owns, reviews, and escalates…"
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

              <View style={styles.navRow}>
                <Button label="Back" kind="secondary" onPress={() => setStep(1)} />
                <Button
                  testID="wizard-next-runtime"
                  label="Continue to runtime"
                  onPress={() => {
                    if (!name.trim()) {
                      setFormError("Enter a name for the bot.");
                      return;
                    }
                    setFormError(null);
                    setStep(3);
                  }}
                  style={styles.flex1}
                />
              </View>
            </Card>
          ) : null}

          {/* Step 3: Runtime, Workspace, Model/Agent, Access & Quiet Hours */}
          {step === 3 ? (
            <Card testID="wizard-panel-runtime" style={styles.formCard}>
              <View style={styles.field}>
                <View style={styles.iconLabel}>
                  <Laptop size={15} color={palette.accent} />
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                    Workspace target
                  </Text>
                </View>
                <TextInput
                  testID="hire-bot-workspace"
                  accessibilityLabel="Workspace target"
                  value={workspaceTarget}
                  onChangeText={setWorkspaceTarget}
                  placeholder="personal"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.monoInput,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <View style={styles.iconLabel}>
                  <Cpu size={15} color={palette.info} />
                  <Text style={[styles.fieldLabel, { color: palette.muted }]}>Agent harness</Text>
                </View>
                <View style={styles.chipWrap}>
                  {HARNESS_OPTIONS.map((opt) => {
                    const selected = harness === opt.key;
                    return (
                      <Pressable
                        key={opt.key}
                        testID={`hire-harness-${opt.key}`}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => setHarness(opt.key)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? palette.accent : palette.raised,
                            borderColor: selected ? palette.accent : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? palette.accentInk : palette.ink },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.field}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>
                  Model override (optional)
                </Text>
                <TextInput
                  testID="hire-bot-model"
                  accessibilityLabel="Model override"
                  value={model}
                  onChangeText={setModel}
                  placeholder="Default agent model"
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.monoInput,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      color: palette.ink,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.fieldLabel, { color: palette.muted }]}>Access mode</Text>
                <View style={styles.accessList}>
                  {ACCESS_OPTIONS.map((opt) => {
                    const selected = access === opt.key;
                    return (
                      <Pressable
                        key={opt.key}
                        testID={`hire-access-${opt.key}`}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => setAccess(opt.key)}
                        style={[
                          styles.accessCard,
                          {
                            backgroundColor: selected ? palette.selected : palette.raised,
                            borderColor: selected ? palette.accent : palette.border,
                          },
                        ]}
                      >
                        <Text style={[styles.accessTitle, { color: palette.ink }]}>
                          {opt.label}
                        </Text>
                        <Text style={[styles.accessDetail, { color: palette.muted }]}>
                          {opt.detail}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View
                style={[
                  styles.quietBox,
                  { backgroundColor: palette.raised, borderColor: palette.border },
                ]}
              >
                <View style={styles.quietHead}>
                  <View style={styles.iconLabel}>
                    <Moon size={15} color={palette.accent} />
                    <View style={styles.flex1}>
                      <Text style={[styles.accessTitle, { color: palette.ink }]}>Quiet hours</Text>
                      <Text style={[styles.accessDetail, { color: palette.muted }]}>
                        Holds non-urgent duty runs locally
                      </Text>
                    </View>
                  </View>
                  <BotToggleSwitch
                    testID="hire-quiet-toggle"
                    label="Enable quiet hours"
                    value={quietEnabled}
                    onValueChange={setQuietEnabled}
                  />
                </View>
                {quietEnabled ? (
                  <View style={styles.quietInputs}>
                    <View style={styles.flex1}>
                      <Text style={[styles.fieldLabel, { color: palette.muted }]}>From</Text>
                      <TextInput
                        testID="hire-quiet-from"
                        accessibilityLabel="Quiet hours start"
                        value={quietFrom}
                        onChangeText={setQuietFrom}
                        placeholder="22:00"
                        placeholderTextColor={palette.faint}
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
                    <View style={styles.flex1}>
                      <Text style={[styles.fieldLabel, { color: palette.muted }]}>To</Text>
                      <TextInput
                        testID="hire-quiet-to"
                        accessibilityLabel="Quiet hours end"
                        value={quietTo}
                        onChangeText={setQuietTo}
                        placeholder="07:30"
                        placeholderTextColor={palette.faint}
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
              </View>

              <View style={styles.navRow}>
                <Button label="Back" kind="secondary" onPress={() => setStep(2)} />
                <Button
                  testID="hire-bot-submit"
                  label={
                    fleet.mutating
                      ? "Hiring…"
                      : `Hire ${name.trim() || selectedTemplate.title}`
                  }
                  disabled={!connected || fleet.mutating}
                  icon={(color) => <Sparkles size={16} color={color} />}
                  onPress={() => void handleHire()}
                  style={styles.flex1}
                />
              </View>
            </Card>
          ) : null}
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
  content: { paddingHorizontal: 16, paddingTop: 6, gap: 14 },
  stepperRow: { flexDirection: "row", gap: 6 },
  stepPill: {
    flex: 1,
    minHeight: 34,
    paddingHorizontal: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  stepPillText: { ...typography.support },
  errorBanner: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  errorText: { ...typography.body, fontWeight: "500" },
  section: { gap: 10 },
  sectionLabel: { ...typography.body, fontWeight: "600", marginLeft: 4 },
  templateGrid: { gap: 10 },
  templateCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    padding: 12,
    borderRadius: 14,
  },
  templateBody: { flex: 1, gap: 3 },
  templateTitle: { ...typography.body, fontWeight: "600" },
  templateDesc: { ...typography.support },
  formCard: { padding: 14, gap: 14 },
  previewHead: { flexDirection: "row", alignItems: "center", gap: 10 },
  previewTitle: { fontSize: 16, fontWeight: "600" },
  previewSub: { ...typography.support },
  field: { gap: 6 },
  fieldLabel: { ...typography.support, fontWeight: "500" },
  iconLabel: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1 },
  input: {
    minHeight: 44,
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
    minHeight: 110,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    lineHeight: 20,
  },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { ...typography.body, fontWeight: "600" },
  accessList: { gap: 8 },
  accessCard: {
    padding: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  accessTitle: { ...typography.body, fontWeight: "600" },
  accessDetail: { ...typography.support },
  quietBox: {
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  quietHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  quietInputs: { flexDirection: "row", gap: 10 },
  navRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 4 },
  flex1: { flex: 1 },
});
