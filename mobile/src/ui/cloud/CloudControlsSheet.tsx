import { useEffect, useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, ShieldOff, X } from "lucide-react-native";
import { BYPASS_MODE, prettyModelId } from "@terminalx/portable/agentSettings";
import { BYPASS_NOT_FROM_PHONE, effortLabel, phoneModes, type PhoneMode } from "@mobile/cloud/agent-settings";
import type { StartAgent } from "@mobile/cloud/start-tab";
import { codeText } from "@mobile/cloud/words";
import type { CloudTab, CloudWorkspaceSession } from "@mobile/cloud/workspace";
import { Notice } from "@mobile/ui/Notice";
import { Spinner } from "@mobile/ui/Spinner";
import { useTheme } from "@mobile/ui/theme";

export interface CloudControlsSheetProps {
  visible: boolean;
  session: CloudWorkspaceSession;
  tab: CloudTab;
  connected: boolean;
  canEdit: boolean;
  onClose(): void;
}

const DEFAULT_EFFORTS = ["low", "medium", "high", "max"] as const;

/**
 * Live Model, Effort, and non-Bypass Permission Mode sheet for a running cloud
 * agent tab (PRO-632, board 32.01). Strictly enforces `BYPASS_NOT_FROM_PHONE`:
 * Bypass permissions is displayed as Desktop-only and can never be selected
 * from a phone.
 */
export function CloudControlsSheet({
  visible,
  session,
  tab,
  connected,
  canEdit,
  onClose,
}: CloudControlsSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [agents, setAgents] = useState<StartAgent[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || !connected || typeof session.startAgents !== "function") return;
    let active = true;
    setLoading(true);
    setError(null);
    void session
      .startAgents({ refresh: true })
      .then((list) => {
        if (active) setAgents(list);
      })
      .catch(() => {
        if (active) setAgents((current) => current ?? []);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [connected, session, visible]);

  const currentAgentId = tab.settings?.agent ?? null;
  const currentModelId = tab.settings?.model ?? null;
  const currentEffort = tab.settings?.effort ?? null;
  const currentMode = tab.settings?.mode ?? null;

  const agent = useMemo(() => {
    if (!agents?.length) return null;
    if (currentAgentId) {
      const exact = agents.find((entry) => entry.id === currentAgentId);
      if (exact) return exact;
    }
    return agents.find((entry) => !entry.blocked) ?? agents[0] ?? null;
  }, [agents, currentAgentId]);

  const models = useMemo(() => {
    const listed = agent?.models ?? [];
    if (listed.length > 0) return listed;
    if (currentModelId) {
      return [
        {
          id: currentModelId,
          label: prettyModelId(currentModelId),
          efforts: currentEffort ? [...new Set([...DEFAULT_EFFORTS, currentEffort])] : [...DEFAULT_EFFORTS],
          defaultEffort: currentEffort,
          acceptsImages: true,
          isDefault: true,
          upgrade: null,
          description: null,
        },
      ];
    }
    return [];
  }, [agent, currentEffort, currentModelId]);

  const activeModel = useMemo(
    () => models.find((entry) => entry.id === currentModelId) ?? models.find((entry) => entry.isDefault) ?? models[0] ?? null,
    [currentModelId, models],
  );

  const efforts = useMemo(() => {
    const base = activeModel?.efforts ?? [];
    if (!base.length) return currentEffort ? [currentEffort] : [];
    return currentEffort && !base.includes(currentEffort) ? [...base, currentEffort] : base;
  }, [activeModel, currentEffort]);

  // Always exclude Bypass permissions from selectable choices (PRO-632).
  const modes = useMemo(
    () => phoneModes(agent?.modes?.length ? agent.modes : null),
    [agent],
  );

  const disabled = !connected || !canEdit || busy;
  const isCurrentlyBypass = currentMode === BYPASS_MODE || currentMode === "bypass";

  const applySetting = async (run: () => Promise<unknown>) => {
    if (disabled) return;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (cause) {
      const code = (cause as { code?: unknown })?.code;
      const message = cause instanceof Error ? cause.message : null;
      if (code === "bypass-not-allowed") {
        setError(BYPASS_NOT_FROM_PHONE);
      } else {
        setError((typeof code === "string" ? codeText(code) : null) ?? message ?? "Could not update agent setting.");
      }
    } finally {
      setBusy(false);
    }
  };

  const selectModel = (modelId: string) => {
    if (modelId === currentModelId) return;
    void applySetting(() => session.setModel(tab.tabId, modelId));
  };

  const selectEffort = (effort: string) => {
    if (effort === currentEffort) return;
    void applySetting(() => session.setEffort(tab.tabId, effort));
  };

  const selectMode = (mode: PhoneMode) => {
    // Defense in depth: never send Bypass mode from the phone.
    if ((mode as string) === BYPASS_MODE || (mode as string) === "bypass") {
      setError(BYPASS_NOT_FROM_PHONE);
      return;
    }
    if (mode === currentMode) return;
    void applySetting(() => session.setMode(tab.tabId, mode));
  };

  if (!visible) return null;

  const agentLabel = agent?.name ?? (currentAgentId ? currentAgentId.charAt(0).toUpperCase() + currentAgentId.slice(1) : "Agent");

  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable
          testID="cloud-controls-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close agent settings"
          onPress={onClose}
          style={styles.scrim}
        />
        <View
          testID="cloud-controls-sheet"
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.border,
              paddingBottom: insets.bottom + 18,
            },
          ]}
        >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close agent settings"
          onPress={onClose}
          style={styles.handleTarget}
        >
          <View style={[styles.handle, { backgroundColor: palette.faint }]} />
        </Pressable>

        <View style={[styles.header, { borderBottomColor: palette.border }]}>
          <View style={styles.headerText}>
            <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
              Agent settings
            </Text>
            <Text style={[styles.subtitle, { color: palette.muted }]}>
              {agentLabel} · Live cloud tab · Applies immediately
            </Text>
          </View>
          <Pressable
            testID="cloud-controls-close"
            accessibilityRole="button"
            accessibilityLabel="Close settings"
            onPress={onClose}
            style={[styles.closeButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          {error ? <Notice testID="cloud-controls-error" tone="danger" text={error} /> : null}

          {!canEdit ? (
            <Notice
              testID="cloud-controls-readonly"
              tone="info"
              text="Only drivers and managers can change live agent settings."
            />
          ) : null}

          {loading && !models.length ? (
            <View testID="cloud-controls-loading" style={styles.loadingRow}>
              <Spinner size={14} color={palette.muted} />
              <Text style={[styles.loadingText, { color: palette.muted }]}>Reading available models…</Text>
            </View>
          ) : null}

          {/* Model Picker */}
          {models.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.sectionLabel, { color: palette.muted }]}>MODEL</Text>
              <View style={styles.modelChips}>
                {models.map((item) => {
                  const selected = item.id === (currentModelId ?? activeModel?.id);
                  return (
                    <Pressable
                      key={item.id}
                      testID={`cloud-model-${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={item.alias ? `${item.label}, latest` : item.label}
                      accessibilityState={{ selected, disabled }}
                      disabled={disabled}
                      onPress={() => selectModel(item.id)}
                      style={({ pressed }) => [
                        styles.modelChip,
                        {
                          backgroundColor: selected ? palette.selected : palette.raised,
                          borderColor: selected ? `${palette.accent}66` : palette.border,
                          opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.modelChipText,
                          { color: selected ? palette.ink : palette.muted, fontWeight: selected ? "600" : "500" },
                        ]}
                      >
                        {item.label}
                      </Text>
                      {item.alias ? (
                        <Text style={[styles.modelAliasTag, { color: palette.muted }]}>latest</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Effort Picker */}
          {efforts.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.sectionLabel, { color: palette.muted }]}>EFFORT</Text>
              <View style={[styles.effortGrid, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                {efforts.map((effort) => {
                  const selected = effort === currentEffort;
                  return (
                    <Pressable
                      key={effort}
                      testID={`cloud-effort-${effort}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Effort: ${effortLabel(effort)}`}
                      accessibilityState={{ selected, disabled }}
                      disabled={disabled}
                      onPress={() => selectEffort(effort)}
                      style={({ pressed }) => [
                        styles.effortButton,
                        selected
                          ? { backgroundColor: palette.card, borderColor: palette.border, borderWidth: StyleSheet.hairlineWidth }
                          : null,
                        { opacity: disabled ? 0.5 : pressed ? 0.8 : 1 },
                      ]}
                    >
                      <Text
                        style={[
                          styles.effortButtonText,
                          { color: selected ? palette.ink : palette.muted, fontWeight: selected ? "600" : "500" },
                        ]}
                      >
                        {effortLabel(effort)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {/* Non-Bypass Permission Modes */}
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: palette.muted }]}>PERMISSION MODE</Text>
            <View style={[styles.modeCard, { backgroundColor: palette.page, borderColor: palette.border }]}>
              {modes.map((mode, index) => {
                const selected = mode.id === currentMode;
                return (
                  <Pressable
                    key={mode.id}
                    testID={`cloud-mode-${mode.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`${mode.label}. ${mode.hint}`}
                    accessibilityState={{ selected, disabled }}
                    disabled={disabled}
                    onPress={() => selectMode(mode.id)}
                    style={({ pressed }) => [
                      styles.modeRow,
                      index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
                      selected ? { backgroundColor: palette.selected } : null,
                      { opacity: disabled ? 0.55 : pressed ? 0.8 : 1 },
                    ]}
                  >
                    <View style={styles.modeCopy}>
                      <Text style={[styles.modeLabel, { color: palette.ink, fontWeight: selected ? "600" : "500" }]}>
                        {mode.label}
                      </Text>
                      <Text style={[styles.modeHint, { color: palette.muted }]}>{mode.hint}</Text>
                    </View>
                    {selected ? <Check size={17} color={palette.accent} /> : null}
                  </Pressable>
                );
              })}
            </View>

            {/* Explicit Disabled Bypass Callout (Desktop only) */}
            <View
              testID="cloud-bypass-disabled-callout"
              accessibilityRole="text"
              accessibilityState={{ disabled: true }}
              style={[styles.bypassCard, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <ShieldOff size={16} color={palette.faint} style={styles.bypassIcon} />
              <View style={styles.bypassCopy}>
                <View style={styles.bypassHeader}>
                  <Text style={[styles.bypassTitle, { color: palette.muted }]}>Bypass permissions</Text>
                  <View style={[styles.desktopBadge, { backgroundColor: palette.selected }]}>
                    <Text style={[styles.desktopBadgeText, { color: palette.muted }]}>Desktop only</Text>
                  </View>
                </View>
                <Text style={[styles.bypassText, { color: palette.muted }]}>
                  {BYPASS_NOT_FROM_PHONE}{" "}
                  {isCurrentlyBypass
                    ? "This tab was started in Bypass on desktop; pick any mode above to tighten permissions."
                    : "Switch on the TerminalX desktop app if unattended full access is required."}
                </Text>
              </View>
            </View>
          </View>
        </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.52)" },
  scrim: { flex: 1 },
  sheet: {
    maxHeight: "86%",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  handleTarget: {
    alignSelf: "center",
    minWidth: 88,
    minHeight: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  handle: { width: 38, height: 4, borderRadius: 2, opacity: 0.55 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, fontWeight: "600", lineHeight: 22 },
  subtitle: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  closeButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: { flexGrow: 0 },
  body: { padding: 16, gap: 16 },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  loadingText: { fontSize: 13, lineHeight: 18 },
  section: { gap: 8 },
  sectionLabel: { fontSize: 11, fontWeight: "600", letterSpacing: 0.6 },
  modelChips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  modelChip: {
    maxWidth: "100%",
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  modelChipText: { flexShrink: 1, fontSize: 13, lineHeight: 18 },
  modelAliasTag: { fontSize: 11, lineHeight: 15 },
  effortGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    padding: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  effortButton: {
    flexGrow: 1,
    minWidth: 64,
    minHeight: 36,
    borderRadius: 9,
    paddingHorizontal: 8,
    paddingVertical: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  effortButtonText: { fontSize: 13, lineHeight: 18 },
  modeCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  modeRow: {
    minHeight: 54,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  modeCopy: { flex: 1, minWidth: 0, gap: 2 },
  modeLabel: { fontSize: 14, lineHeight: 19 },
  modeHint: { fontSize: 12, lineHeight: 17 },
  bypassCard: {
    marginTop: 4,
    paddingHorizontal: 13,
    paddingVertical: 10,
    borderRadius: 13,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  bypassIcon: { marginTop: 2 },
  bypassCopy: { flex: 1, minWidth: 0, gap: 3 },
  bypassHeader: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  bypassTitle: { fontSize: 13, fontWeight: "600", lineHeight: 18 },
  desktopBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  desktopBadgeText: { fontSize: 11, fontWeight: "600", lineHeight: 14 },
  bypassText: { fontSize: 12, lineHeight: 17 },
});
