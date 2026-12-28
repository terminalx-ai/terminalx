import { useEffect, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { Bot, Lock, X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  ResidentPersonaView,
  ResidentsMutationResult,
  ResidentsUpdateParams,
  RpcMutationResult,
} from "@mobile/data/host-api";
import { AUTOMATIONS_FORBIDDEN_MESSAGE } from "@mobile/data/use-automations";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Notice } from "@mobile/ui/Notice";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { summarizeResident, toneColors } from "./automation-format";

export interface ResidentPersonaSheetProps {
  resident: ResidentPersonaView | null;
  canDrive: boolean;
  mutating?: boolean;
  onClose: () => void;
  onSave: (params: ResidentsUpdateParams) => Promise<RpcMutationResult<ResidentsMutationResult>>;
}

export function ResidentPersonaSheet({
  resident,
  canDrive,
  mutating = false,
  onClose,
  onSave,
}: ResidentPersonaSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [model, setModel] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [heartbeatEnabled, setHeartbeatEnabled] = useState(true);
  const [intervalMinutes, setIntervalMinutes] = useState("30");
  const [thresholdPercent, setThresholdPercent] = useState("80");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!resident) return;
    setName(resident.name);
    setRole(resident.role);
    setModel(resident.model);
    setEnabled(resident.enabled);
    setHeartbeatEnabled(resident.heartbeat.enabled);
    setIntervalMinutes(String(resident.heartbeat.intervalMinutes));
    setThresholdPercent(String(Math.round((resident.rotationPolicy?.thresholdRatio ?? 0.8) * 100)));
    setError(null);
  }, [resident]);

  if (!resident) return null;

  const summary = summarizeResident(resident);
  const statusColors = toneColors(palette, summary.tone);

  const handleSave = async () => {
    if (!canDrive || saving || mutating) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Persona name is required.");
      return;
    }
    const parsedInterval = Number.parseInt(intervalMinutes.trim(), 10);
    if (!Number.isFinite(parsedInterval) || parsedInterval < 1 || parsedInterval > 1440) {
      setError("Heartbeat interval must be between 1 and 1440 minutes.");
      return;
    }
    const parsedPct = Number.parseInt(thresholdPercent.trim(), 10);
    if (!Number.isFinite(parsedPct) || parsedPct < 20 || parsedPct > 98) {
      setError("Context rotation threshold must be between 20% and 98%.");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const res = await onSave({
        id: resident.id,
        name: trimmedName,
        role: role.trim(),
        model: model.trim() || resident.model,
        enabled,
        heartbeat: {
          ...resident.heartbeat,
          enabled: heartbeatEnabled,
          intervalMinutes: parsedInterval,
        },
        rotationPolicy: {
          ...resident.rotationPolicy,
          thresholdRatio: parsedPct / 100,
        },
      });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      onClose();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not update resident persona.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      visible={Boolean(resident)}
      transparent
      statusBarTranslucent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={keyboardAvoidingBehavior()}
        style={styles.backdrop}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close edit resident persona sheet"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        />
        <View
          testID="resident-edit-sheet"
          style={[
            styles.sheet,
            { backgroundColor: palette.card, borderColor: palette.border },
          ]}
        >
          <View style={[styles.header, { borderBottomColor: palette.border }]}>
            <View style={styles.headerTitleRow}>
              <View
                style={[
                  styles.iconBadge,
                  {
                    backgroundColor: toneColors(palette, "accent").bg,
                    borderColor: toneColors(palette, "accent").border,
                  },
                ]}
              >
                <Bot size={18} color={palette.accent} />
              </View>
              <View style={styles.flex}>
                <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                  Edit Resident Persona
                </Text>
                <View style={styles.subtitleRow}>
                  <View style={[styles.statusPill, { backgroundColor: statusColors.bg }]}>
                    <Text style={[styles.statusPillText, { color: statusColors.fg }]}>
                      {summary.statusLabel}
                    </Text>
                  </View>
                  <Text style={[styles.subtitle, { color: palette.muted }]}>
                    {resident.activeSessions} active {resident.activeSessions === 1 ? "session" : "sessions"}
                  </Text>
                </View>
              </View>
            </View>

            <Pressable
              testID="resident-sheet-close"
              accessibilityRole="button"
              accessibilityLabel="Close persona editor"
              onPress={onClose}
              style={[styles.closeButton, { backgroundColor: palette.raised }]}
            >
              <X size={18} color={palette.ink} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            {!canDrive ? (
              <Notice
                tone="info"
                title="View-only device"
                text={AUTOMATIONS_FORBIDDEN_MESSAGE}
                icon={(color) => <Lock size={16} color={color} />}
              />
            ) : null}

            {error ? <Notice tone="danger" text={error} testID="resident-sheet-error" /> : null}

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Name</Text>
              <TextInput
                testID="resident-name-input"
                accessibilityLabel="Persona name"
                value={name}
                onChangeText={setName}
                editable={canDrive}
                placeholder="Release Shepherd"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Role</Text>
              <TextInput
                testID="resident-role-input"
                accessibilityLabel="Persona role"
                value={role}
                onChangeText={setRole}
                editable={canDrive}
                multiline
                placeholder="Describe what this resident monitors and maintains"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  styles.multiline,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: palette.muted }]}>Model</Text>
              <TextInput
                testID="resident-model-input"
                accessibilityLabel="Persona model"
                value={model}
                onChangeText={setModel}
                editable={canDrive}
                autoCapitalize="none"
                placeholder="claude-sonnet-4-6"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>

            <View style={[styles.group, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <View style={styles.switchRow}>
                <Text style={[styles.rowLabel, { color: palette.ink }]}>Enabled</Text>
                <Switch
                  testID="resident-sheet-enabled-switch"
                  accessibilityLabel="Persona enabled"
                  value={enabled}
                  disabled={!canDrive}
                  onValueChange={setEnabled}
                  trackColor={{ false: palette.selected, true: palette.accent }}
                />
              </View>

              <View style={[styles.switchRow, styles.divided, { borderTopColor: palette.border }]}>
                <Text style={[styles.rowLabel, { color: palette.ink }]}>Heartbeat checks</Text>
                <Switch
                  testID="resident-heartbeat-switch"
                  accessibilityLabel="Heartbeat checks"
                  value={heartbeatEnabled}
                  disabled={!canDrive}
                  onValueChange={setHeartbeatEnabled}
                  trackColor={{ false: palette.selected, true: palette.accent }}
                />
              </View>

              <View style={[styles.inlineInputRow, styles.divided, { borderTopColor: palette.border }]}>
                <Text style={[styles.rowLabel, { color: palette.muted }]}>Heartbeat interval (min)</Text>
                <TextInput
                  testID="resident-interval-input"
                  accessibilityLabel="Heartbeat interval minutes"
                  value={intervalMinutes}
                  onChangeText={setIntervalMinutes}
                  editable={canDrive && heartbeatEnabled}
                  keyboardType="number-pad"
                  style={[
                    styles.smallInput,
                    { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                  ]}
                />
              </View>

              <View style={[styles.inlineInputRow, styles.divided, { borderTopColor: palette.border }]}>
                <Text style={[styles.rowLabel, { color: palette.muted }]}>Context rotation (%)</Text>
                <TextInput
                  testID="resident-rotation-input"
                  accessibilityLabel="Context rotation percent"
                  value={thresholdPercent}
                  onChangeText={setThresholdPercent}
                  editable={canDrive}
                  keyboardType="number-pad"
                  style={[
                    styles.smallInput,
                    { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                  ]}
                />
              </View>
            </View>

            {resident.habits.length > 0 ? (
              <View style={styles.field}>
                <Text style={[styles.label, { color: palette.muted }]}>
                  Configured Habits ({resident.habits.length})
                </Text>
                <View style={[styles.group, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  {resident.habits.map((habit, index) => (
                    <View
                      key={habit.id}
                      style={[
                        styles.habitRow,
                        index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                      ]}
                    >
                      <View style={styles.flex}>
                        <Text style={[styles.habitName, { color: palette.ink }]}>{habit.name}</Text>
                        <Text style={[styles.habitMeta, { color: palette.muted }]}>
                          {habit.cronExpression} · {habit.timezone}
                        </Text>
                      </View>
                      <Text style={[styles.habitState, { color: habit.enabled ? palette.success : palette.faint }]}>
                        {habit.enabled ? "On" : "Off"}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </ScrollView>

          <View style={[styles.footer, { borderTopColor: palette.border, paddingBottom: Math.max(insets.bottom, 16) }]}>
            <Button
              label="Cancel"
              kind="secondary"
              style={styles.flex}
              onPress={onClose}
            />
            {canDrive ? (
              <Button
                testID="resident-save-button"
                label={saving ? "Saving…" : "Save Persona"}
                disabled={saving || mutating}
                style={styles.flex}
                onPress={() => void handleSave()}
              />
            ) : null}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0, 0, 0, 0.54)",
  },
  sheet: {
    maxHeight: "88%",
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitleRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  iconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    fontSize: 16,
    fontWeight: "700",
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  statusPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  statusPillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  subtitle: {
    fontSize: 12,
  },
  closeButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  body: {
    padding: 16,
    gap: 14,
  },
  field: {
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
  },
  input: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  multiline: {
    minHeight: 74,
    textAlignVertical: "top",
  },
  group: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  switchRow: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  inlineInputRow: {
    minHeight: 48,
    paddingHorizontal: 14,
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
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  smallInput: {
    minWidth: 72,
    minHeight: 34,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    textAlign: "right",
    fontSize: 14,
    fontWeight: "600",
  },
  habitRow: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  habitName: {
    fontSize: 14,
    fontWeight: "600",
  },
  habitMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  habitState: {
    fontSize: 12,
    fontWeight: "600",
  },
  footer: {
    flexDirection: "row",
    gap: 10,
    padding: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
});
