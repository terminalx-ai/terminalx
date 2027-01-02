import { useEffect, useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type RefreshControlProps,
} from "react-native";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  Plus,
  Terminal,
  Trash2,
  UserPlus,
  X,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ModelInfo } from "@terminalx/portable/agentSettings";
import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import type {
  RpcMutationResult,
  SanitizedSwarmMember,
  SwarmAddWorkerParams,
  SwarmMemberMutationResult,
  SwarmWorkspaceMode,
} from "@mobile/data/host-api";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import { useGoesOnRunOut } from "@mobile/data/use-goes-on";
import { useApp } from "@mobile/state/AppProvider";
import { openable, useMemberPlace, worksElsewhere } from "./member-place";
import { initialsOf, memberStateMeta, shortModelName, toneColors } from "./swarm-format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";
const WORKSPACE_MODES: readonly SwarmWorkspaceMode[] = ["inherit", "share", "branch"];

export interface SwarmMembersTabProps {
  members: readonly SanitizedSwarmMember[];
  models: readonly ModelInfo[];
  canDrive: boolean;
  mutating: boolean;
  addSheetOpen: boolean;
  onOpenAddSheet(): void;
  onCloseAddSheet(): void;
  onInspectMember(member: SanitizedSwarmMember): void;
  onSwitchModel(
    name: string,
    model?: string | null,
  ): Promise<RpcMutationResult<SwarmMemberMutationResult>>;
  onAddWorker(
    params: Omit<SwarmAddWorkerParams, "swarmId" | "sessionId">,
  ): Promise<RpcMutationResult<SwarmMemberMutationResult>>;
  onKillWorker(name: string): Promise<RpcMutationResult<SwarmMemberMutationResult>>;
  refreshControl?: React.ReactElement<RefreshControlProps>;
}

/**
 * Swarm Members Roster & Action Sheets (Superdesign 39.02b):
 * - Coordinator card + Workers roster covering working / waiting / blocked / stopped / done / killed
 * - Driver Switch model sheet, Add Worker sheet, and Kill worker confirmation dialog
 */
export function SwarmMembersTab({
  members,
  models,
  canDrive,
  mutating,
  addSheetOpen,
  onOpenAddSheet,
  onCloseAddSheet,
  onInspectMember,
  onSwitchModel,
  onAddWorker,
  onKillWorker,
  refreshControl,
}: SwarmMembersTabProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [expandedName, setExpandedName] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<SanitizedSwarmMember | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [customModel, setCustomModel] = useState<string>("");
  const [switchError, setSwitchError] = useState<string | null>(null);

  const [newName, setNewName] = useState("");
  const [newBrief, setNewBrief] = useState("");
  const [newModel, setNewModel] = useState("");
  const [newWorkspaceMode, setNewWorkspaceMode] = useState<SwarmWorkspaceMode>("share");
  const [addError, setAddError] = useState<string | null>(null);

  const [killTarget, setKillTarget] = useState<SanitizedSwarmMember | null>(null);
  const [killError, setKillError] = useState<string | null>(null);

  const placeOf = useMemberPlace(members);
  const { sessions } = useApp();
  useGoesOnRunOut(sessions);
  // A chat that waits for an answer or an approval, by the desktop's rule. Of one on another machine the computer tells the phone nothing.
  const needsYou = (member: SanitizedSwarmMember) =>
    member.state !== "killed" && member.state !== "stopped" && !worksElsewhere(member) && !!member.tabId &&
    !!sessions.find((session) => session.id === member.sessionId)?.tabs.some((tab) => tab.id === member.tabId && tabNeedsPerson(tab));
  const stateOf = (member: SanitizedSwarmMember) => needsYou(member) ? { label: "Needs you", tone: "warning" as const } : memberStateMeta(member.state);
  const { coordinators, workers } = useMemo(() => {
    const coords: SanitizedSwarmMember[] = [];
    const rest: SanitizedSwarmMember[] = [];
    for (const member of members) {
      if (member.name === "coordinator" || member.role.toLowerCase() === "coordinator") {
        coords.push(member);
      } else {
        rest.push(member);
      }
    }
    return { coordinators: coords, workers: rest };
  }, [members]);

  const modelChoices = useMemo(() => {
    const seen = new Set<string>();
    const choices: { id: string; label: string; detail: string }[] = [];
    for (const m of models) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      choices.push({
        id: m.id,
        label: m.label || shortModelName(m.id),
        detail: m.harness ? `${m.harness} · ${m.id}` : m.id,
      });
    }
    for (const member of members) {
      const id = member.model?.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        choices.push({ id, label: shortModelName(id), detail: id });
      }
    }
    return choices;
  }, [models, members]);

  useEffect(() => {
    if (switchTarget) {
      setSelectedModel(switchTarget.model || modelChoices[0]?.id || "");
      setCustomModel("");
      setSwitchError(null);
    }
  }, [switchTarget, modelChoices]);

  const accentTone = toneColors(palette, "accent");
  const dangerTone = toneColors(palette, "danger");

  const handleConfirmSwitchModel = async () => {
    if (!switchTarget || mutating) return;
    const nextModel = customModel.trim() || selectedModel.trim();
    if (!nextModel) return;
    setSwitchError(null);
    const res = await onSwitchModel(switchTarget.name, nextModel);
    if (res.ok) {
      setSwitchTarget(null);
    } else {
      setSwitchError(res.message);
    }
  };

  const handleConfirmAddWorker = async () => {
    const cleanName = newName.trim().replace(/^@+/, "");
    const cleanBrief = newBrief.trim();
    if (!cleanName || !cleanBrief || mutating) return;
    setAddError(null);
    const res = await onAddWorker({
      name: cleanName,
      brief: cleanBrief,
      model: newModel.trim() || undefined,
      workspaceMode: newWorkspaceMode,
    });
    if (res.ok) {
      setNewName("");
      setNewBrief("");
      setNewModel("");
      setNewWorkspaceMode("share");
      onCloseAddSheet();
    } else {
      setAddError(res.message);
    }
  };

  const handleConfirmKill = async () => {
    if (!killTarget || mutating) return;
    setKillError(null);
    const res = await onKillWorker(killTarget.name);
    if (res.ok) {
      setKillTarget(null);
      if (expandedName === killTarget.name) setExpandedName(null);
    } else {
      setKillError(res.message);
    }
  };

  const renderStateBadge = (member: SanitizedSwarmMember) => {
    const meta = stateOf(member);
    const tone = toneColors(palette, meta.tone);
    return (
      <View
        style={[
          styles.stateBadge,
        ]}
      >
        {member.state === "working" && !needsYou(member) ? (
          <View style={[styles.stateDot, { backgroundColor: tone.fg }]} />
        ) : null}
        <Text style={[styles.stateBadgeText, { color: tone.fg }]}>{meta.label}</Text>
      </View>
    );
  };

  // On a line of its own, so that a long model or slice never cuts it off.
  const renderPlace = (member: SanitizedSwarmMember) => {
    const place = placeOf(member);
    return place ? (
      <Text testID={`swarm-place-${member.name}`} style={[styles.memberMeta, { color: palette.muted }]} numberOfLines={2}>{place}</Text>
    ) : null;
  };

  return (
    <View style={styles.container} testID="swarm-members-tab">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={refreshControl}
      >
        {/* Coordinator Section */}
        {coordinators.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: palette.ink }]}>
              Main agent · {coordinators.length}
            </Text>
            {coordinators.map((coord) => (
              <View
                key={coord.id}
                testID={`swarm-member-${coord.name}`}
                style={[styles.coordCard, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <View
                  style={[
                    styles.avatar,
                    { backgroundColor: accentTone.bg, borderColor: accentTone.border },
                  ]}
                >
                  <Text style={[styles.avatarText, { color: accentTone.fg }]}>
                    {initialsOf(coord.name)}
                  </Text>
                </View>
                <View style={styles.memberBody}>
                  <View style={styles.nameRow}>
                    <Text style={[styles.memberName, { color: palette.ink }]} numberOfLines={1}>
                      @{coord.name}
                    </Text>
                    {renderStateBadge(coord)}
                  </View>
                  <Text style={[styles.memberMeta, { color: palette.muted }]} numberOfLines={1}>
                    {shortModelName(coord.model)} · {coord.workspaceMode}
                  </Text>
                  {renderPlace(coord)}
                </View>
                <Pressable hitSlop={5}
                  testID={`swarm-inspect-${coord.name}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Inspect ${coord.name}`}
                  onPress={() => onInspectMember(openable(coord))}
                  style={({ pressed }) => [
                    styles.inspectChip,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      transform: [{ scale: pressed ? 0.97 : 1 }],
                    },
                  ]}
                >
                  <Text style={[styles.inspectChipText, { color: palette.ink }]}>Inspect</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        {/* Workers Section */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.ink }]}>
              Agents · {workers.length}
            </Text>
            {canDrive ? (
              <Pressable hitSlop={7}
                testID="swarm-add-worker-inline"
                accessibilityRole="button"
                accessibilityLabel="Add agent"
                onPress={onOpenAddSheet}
                style={({ pressed }) => [
                  styles.addInlineBtn,
                  { backgroundColor: accentTone.bg, borderColor: accentTone.border, transform: [{ scale: pressed ? 0.97 : 1 }] },
                ]}
              >
                <UserPlus size={13} color={accentTone.fg} strokeWidth={2.2} />
                <Text style={[styles.addInlineText, { color: accentTone.fg }]}>Add agent</Text>
              </Pressable>
            ) : null}
          </View>

          {workers.length === 0 ? (
            <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}>
              <EmptyState
                title="No agents yet"
                detail="Add an agent to work on tasks in parallel."
              />
            </View>
          ) : (
            <View style={[styles.rosterCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
              {workers.map((worker, idx) => {
                const isKilled = worker.state === "killed";
                const isExpanded = expandedName === worker.name && !isKilled;
                const meta = stateOf(worker);
                const tone = toneColors(palette, meta.tone);
                const subline = [
                  shortModelName(worker.model),
                  worker.workspaceMode ? `${worker.workspaceMode} worktree` : null,
                  worker.ownedSlice ? worker.ownedSlice : null,
                ]
                  .filter(Boolean)
                  .join(" · ");

                return (
                  <View
                    key={worker.id}
                    testID={`swarm-member-${worker.name}`}
                    style={[
                      styles.workerRowWrap,
                      idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                      isKilled && { opacity: 0.65 },
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={[worker.name, meta.label, isKilled ? null : placeOf(worker)].filter(Boolean).join(", ")}
                      accessibilityState={{ expanded: isExpanded }}
                      disabled={isKilled}
                      onPress={() => setExpandedName((curr) => (curr === worker.name ? null : worker.name))}
                      style={styles.workerRow}
                    >
                      <View
                        style={[
                          styles.avatar,
                          { backgroundColor: tone.bg, borderColor: tone.border },
                        ]}
                      >
                        <Text style={[styles.avatarText, { color: tone.fg }]}>
                          {initialsOf(worker.name)}
                        </Text>
                      </View>
                      <View style={styles.memberBody}>
                        <View style={styles.nameRow}>
                          <Text
                            style={[
                              styles.memberName,
                              { color: isKilled ? palette.muted : palette.ink },
                              isKilled && styles.strikethrough,
                            ]}
                            numberOfLines={1}
                          >
                            @{worker.name}
                          </Text>
                          {renderStateBadge(worker)}
                        </View>
                        <Text
                          style={[
                            styles.memberMeta,
                            { color: isKilled ? palette.faint : palette.muted },
                          ]}
                          numberOfLines={1}
                        >
                          {isKilled
                            ? "Worktree removed · Transcript archived"
                            : worker.state === "stopped"
                              ? `${shortModelName(worker.model)} · Mention to revive`
                              : subline}
                        </Text>
                        {isKilled ? null : renderPlace(worker)}
                      </View>

                      {!isKilled ? (
                        isExpanded ? (
                          <ChevronUp size={17} color={palette.muted} strokeWidth={2} />
                        ) : (
                          <ChevronDown size={17} color={palette.faint} strokeWidth={2} />
                        )
                      ) : null}
                    </Pressable>

                    {/* Quick Switch model shortcut for waiting workers or full expanded action row */}
                    {isExpanded ? (
                      <View style={styles.actionGrid}>
                        {canDrive ? (
                          <Pressable hitSlop={3}
                            testID={`swarm-switch-model-${worker.name}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Switch model for ${worker.name}`}
                            onPress={() => setSwitchTarget(worker)}
                            style={({ pressed }) => [
                              styles.actionBtn,
                              {
                                backgroundColor: palette.raised,
                                borderColor: palette.border,
                                transform: [{ scale: pressed ? 0.97 : 1 }],
                              },
                            ]}
                          >
                            <Cpu size={14} color={palette.ink} strokeWidth={2} />
                            <Text style={[styles.actionBtnText, { color: palette.ink }]}>Model</Text>
                          </Pressable>
                        ) : null}

                        <Pressable hitSlop={3}
                          testID={`swarm-inspect-${worker.name}`}
                          accessibilityRole="button"
                          accessibilityLabel={`Inspect ${worker.name}`}
                          onPress={() => onInspectMember(openable(worker))}
                          style={({ pressed }) => [
                            styles.actionBtn,
                            {
                              backgroundColor: palette.raised,
                              borderColor: palette.border,
                              transform: [{ scale: pressed ? 0.97 : 1 }],
                            },
                          ]}
                        >
                          <Terminal size={14} color={palette.ink} strokeWidth={2} />
                          <Text style={[styles.actionBtnText, { color: palette.ink }]}>Inspect</Text>
                        </Pressable>

                        {canDrive ? (
                          <Pressable hitSlop={3}
                            testID={`swarm-kill-worker-${worker.name}`}
                            accessibilityRole="button"
                            accessibilityLabel={`Kill ${worker.name}`}
                            onPress={() => {
                              setKillError(null);
                              setKillTarget(worker);
                            }}
                            style={({ pressed }) => [
                              styles.actionBtn,
                              {
                                backgroundColor: dangerTone.bg,
                                borderColor: dangerTone.border,
                                transform: [{ scale: pressed ? 0.97 : 1 }],
                              },
                            ]}
                          >
                            <Trash2 size={14} color={dangerTone.fg} strokeWidth={2} />
                            <Text style={[styles.actionBtnText, { color: dangerTone.fg }]}>Kill</Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </View>
      </ScrollView>

      {/* Switch model Bottom Sheet */}
      <Modal
        visible={switchTarget !== null}
        transparent statusBarTranslucent
        animationType="slide"
        onRequestClose={() => setSwitchTarget(null)}
      >
        <Pressable
          accessibilityLabel="Close switch model sheet"
          style={styles.backdrop}
          onPress={() => setSwitchTarget(null)}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
          <View
            testID="swarm-switch-model-sheet"
            style={[
              styles.sheet,
              { backgroundColor: palette.card, paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.border }]} />
            <View style={styles.sheetHeader}>
              <View style={styles.sheetHeaderTitles}>
                <Text style={[styles.sheetTitle, { color: palette.ink }]}>Switch model</Text>
                <Text style={[styles.sheetSubtitle, { color: palette.muted }]}>
                  Keeps conversation history and resumes work
                </Text>
              </View>
              {switchTarget ? (
                <View style={[styles.handleBadge]}>
                  <Text style={[styles.handleBadgeText, { color: palette.accent }]}>
                    @{switchTarget.name}
                  </Text>
                </View>
              ) : null}
            </View>

            <ScrollView style={styles.modelList} contentContainerStyle={styles.modelListContent}>
              {modelChoices.map((choice, idx) => {
                const isSelected = !customModel.trim() && selectedModel === choice.id;
                const isCurrent = switchTarget?.model === choice.id;
                return (
                  <Pressable
                    key={choice.id}
                    testID={`swarm-model-option-${choice.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => {
                      setSelectedModel(choice.id);
                      setCustomModel("");
                    }}
                    style={[
                      styles.modelOption,
                      idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                      { backgroundColor: isSelected ? palette.selected : palette.raised },
                    ]}
                  >
                    <View style={styles.modelOptionText}>
                      <Text style={[styles.modelOptionTitle, { color: palette.ink }]}>
                        {choice.label}
                      </Text>
                      <Text style={[styles.modelOptionDetail, { color: palette.muted }]}>
                        {isCurrent ? "Current model" : choice.detail}
                      </Text>
                    </View>
                    {isSelected ? (
                      <Check size={17} color={palette.accent} strokeWidth={2.4} />
                    ) : isCurrent ? (
                      <View style={[styles.activeTag]}>
                        <Text style={[styles.activeTagText, { color: palette.muted }]}>Active</Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>

            <TextInput
              testID="swarm-switch-model-custom-input"
              accessibilityLabel="Custom model identifier"
              value={customModel}
              onChangeText={setCustomModel}
              placeholder="Or enter model ID (e.g. claude-opus-4-6)"
              placeholderTextColor={palette.faint}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
              ]}
            />

            {switchError ? (
              <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                {switchError}
              </Text>
            ) : null}

            <Button
              testID="swarm-switch-model-confirm"
              label={
                mutating
                  ? "Switching…"
                  : `Switch to ${shortModelName(customModel.trim() || selectedModel)}`
              }
              disabled={!(customModel.trim() || selectedModel.trim()) || mutating}
              onPress={() => { void handleConfirmSwitchModel(); }}
            />
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Add Worker Bottom Sheet */}
      <Modal
        visible={addSheetOpen}
        transparent
        statusBarTranslucent
        animationType="slide"
        onRequestClose={onCloseAddSheet}
      >
        <Pressable
          accessibilityLabel="Close add agent sheet"
          style={styles.backdrop}
          onPress={onCloseAddSheet}
        />
        <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()} style={styles.sheetKeyboardWrap}>
          <View
            testID="swarm-add-worker-sheet"
            style={[
              styles.sheet,
              { backgroundColor: palette.card, maxHeight: "88%", paddingBottom: Math.max(insets.bottom, 16) + 8 },
            ]}
          >
            <View style={[styles.grabber, { backgroundColor: palette.border }]} />
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: palette.ink }]}>Add an agent</Text>
              <Pressable hitSlop={7}
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={onCloseAddSheet}
                style={[styles.closeCircle, { backgroundColor: palette.raised }]}
              >
                <X size={15} color={palette.muted} strokeWidth={2.2} />
              </Pressable>
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} contentContainerStyle={styles.addFormContent}>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Roster handle</Text>
              <TextInput
                testID="swarm-add-worker-name"
                accessibilityLabel="Roster handle"
                value={newName}
                onChangeText={setNewName}
                placeholder="e.g. p3-e2e-verifier"
                placeholderTextColor={palette.faint}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  styles.monoInput,
                  { backgroundColor: palette.raised, borderColor: palette.accent, color: palette.ink },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Workspace mode</Text>
              <View style={[styles.segmented, { backgroundColor: palette.raised }]}>
                {WORKSPACE_MODES.map((mode) => {
                  const selected = newWorkspaceMode === mode;
                  return (
                    <Pressable hitSlop={5}
                      key={mode}
                      testID={`swarm-workspace-mode-${mode}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setNewWorkspaceMode(mode)}
                      style={[
                        styles.segmentBtn,
                        selected && {
                          backgroundColor: palette.thumb,
                          borderColor: palette.border,
                          borderWidth: StyleSheet.hairlineWidth,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.segmentText,
                          { color: selected ? palette.ink : palette.muted, fontWeight: selected ? "600" : "500" },
                        ]}
                      >
                        {mode}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Model (optional)</Text>
              <TextInput
                testID="swarm-add-worker-model"
                accessibilityLabel="Other agents’ model"
                value={newModel}
                onChangeText={setNewModel}
                placeholder="Same as the main agent"
                placeholderTextColor={palette.faint}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Brief (posted to board)</Text>
              <TextInput
                testID="swarm-add-worker-brief"
                accessibilityLabel="Agent brief"
                value={newBrief}
                onChangeText={setNewBrief}
                multiline
                placeholder="Describe what this agent owns and what done looks like…"
                placeholderTextColor={palette.faint}
                style={[
                  styles.input,
                  styles.multilineInput,
                  { backgroundColor: palette.raised, borderColor: palette.border, color: palette.ink },
                ]}
              />
            </View>

            {addError ? (
              <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                {addError}
              </Text>
            ) : null}

            <Button
              testID="swarm-add-worker-submit"
              label={
                mutating
                  ? "Spawning…"
                  : newName.trim()
                    ? `Spawn @${newName.trim().replace(/^@+/, "")}`
                    : "Start agent"
              }
              icon={(color) => <Plus size={17} color={color} strokeWidth={2.4} />}
              disabled={!newName.trim() || !newBrief.trim() || mutating}
              onPress={() => { void handleConfirmAddWorker(); }}
            />
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Kill worker Confirmation Dialog */}
      <Modal
        visible={killTarget !== null}
        transparent statusBarTranslucent
        animationType="fade"
        onRequestClose={() => setKillTarget(null)}
      >
        <View style={styles.dialogBackdrop}>
          <View
            testID="swarm-kill-worker-dialog"
            style={[
              styles.dialogCard,
              { backgroundColor: palette.card, borderColor: dangerTone.border },
            ]}
          >
            <View style={styles.dialogHeader}>
              <View style={[styles.dialogIcon, { backgroundColor: dangerTone.bg }]}>
                <AlertTriangle size={20} color={dangerTone.fg} strokeWidth={2.2} />
              </View>
              <View style={styles.dialogTextWrap}>
                <Text style={[styles.dialogTitle, { color: palette.ink }]}>
                  Kill @{killTarget?.name} permanently?
                </Text>
                <Text style={[styles.dialogBody, { color: palette.muted }]}>
                  This ends the agent and deletes its {killTarget?.workspaceMode ?? "isolated"}{" "}
                  worktree. Commit or merge any changes first—an ended agent cannot be brought back.
                </Text>
              </View>
            </View>

            {killError ? (
              <Text accessibilityRole="alert" style={[styles.errorText, { color: palette.danger }]}>
                {killError}
              </Text>
            ) : null}

            <View style={styles.dialogActions}>
              <Button
                testID="swarm-kill-worker-cancel"
                label="Cancel"
                kind="secondary"
                style={styles.flexBtn}
                onPress={() => setKillTarget(null)}
              />
              <Button
                testID="swarm-kill-worker-confirm"
                label={mutating ? "Killing…" : "End agent"}
                kind="danger"
                style={styles.flexBtn}
                disabled={mutating}
                onPress={() => { void handleConfirmKill(); }}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  scroll: { flex: 1 },
  sheetKeyboardWrap: { maxHeight: "90%" },
  addFormContent: { gap: 14, paddingBottom: 4 },
  content: { padding: 16, gap: 16, paddingBottom: 32 },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: "600",
    paddingHorizontal: 4,
  },
  addInlineBtn: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  addInlineText: {
    fontSize: 12,
    fontWeight: "600",
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  coordCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  rosterCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  workerRowWrap: {
    padding: 14,
    gap: 10,
  },
  workerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  avatarText: {
    fontSize: 12,
    fontWeight: "600",
  },
  memberBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  memberName: {
    fontFamily: MONO,
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
  },
  strikethrough: {
    textDecorationLine: "line-through",
  },
  memberMeta: {
    fontSize: 13,
  },
  stateBadge: { flexDirection: "row",
    alignItems: "center",
    gap: 5 },
  stateDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  stateBadgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  inspectChip: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  inspectChipText: {
    fontSize: 13,
    fontWeight: "600",
  },
  actionGrid: {
    flexDirection: "row",
    gap: 8,
  },
  actionBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 8,
  },
  actionBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.48)",
  },
  sheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 18,
    paddingTop: 10,
    gap: 12,
  },
  grabber: {
    alignSelf: "center",
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  sheetHeaderTitles: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  sheetSubtitle: {
    fontSize: 13,
  },
  handleBadge: {  },
  handleBadgeText: {
    fontFamily: MONO,
    fontSize: 12,
    fontWeight: "600",
  },
  closeCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  modelList: {
    maxHeight: 220,
    borderRadius: 14,
    overflow: "hidden",
  },
  modelListContent: {
    borderRadius: 14,
    overflow: "hidden",
  },
  modelOption: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  modelOptionText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  modelOptionTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  modelOptionDetail: {
    fontSize: 12,
  },
  activeTag: {  },
  activeTagText: {
    fontSize: 12,
    fontWeight: "600",
  },
  fieldGroup: { gap: 5 },
  fieldLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  input: {
    minHeight: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 15,
  },
  monoInput: {
    fontFamily: MONO,
  },
  multilineInput: {
    minHeight: 74,
    maxHeight: 140,
    textAlignVertical: "top",
  },
  segmented: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 12,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 34,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentText: {
    fontSize: 13,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  dialogBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.56)",
    justifyContent: "center",
    padding: 20,
  },
  dialogCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 18,
    gap: 14,
  },
  dialogHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  dialogIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  dialogTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  dialogTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  dialogBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  dialogActions: {
    flexDirection: "row",
    gap: 10,
  },
  flexBtn: {
    flex: 1,
  },
});
