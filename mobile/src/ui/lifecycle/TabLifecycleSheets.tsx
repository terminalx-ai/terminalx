import { typography } from "@mobile/ui/typography";
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Edit3, MoreHorizontal, Plus, RotateCcw, Terminal, Trash2, X } from "lucide-react-native";
import { PERMISSION_MODES, effortChoices, EFFORT_LABEL, modelForTab, type ModelInfo } from "@terminalx/portable/agentSettings";
import { providerName } from "@mobile/data/conversations";
import type { AddTabInput, ClosedTabSummary, SessionSummary, ShellTerminalTab } from "@mobile/data/host-api";
import { branchChats } from "@mobile/data/session-list";
import { shellTabStatusLabel } from "@mobile/terminal/shell-terminals";
import { AgentMark } from "@mobile/ui/AgentMark";
import { keyboardAvoidingBehavior } from "@mobile/ui/keyboard";
import { StateMark } from "@mobile/ui/MacIcon";
import { Button, StatusDot } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface SessionTabTarget {
  id: string;
  name: string;
  harness: string;
  rawTitle?: string | null;
}

/** What renaming or closing a tab needs to know of it. */
export function sessionTabTarget(session: SessionSummary, tabId: string): SessionTabTarget | null {
  const chat = branchChats(session, { selectedTabId: tabId }).find((item) => item.id === tabId);
  return chat ? { id: chat.id, name: chat.name, harness: chat.harness, rawTitle: session.tabs.find((tab) => tab.id === tabId)?.title ?? null } : null;
}

export interface SessionTabStripProps {
  session: SessionSummary;
  selectedTabId: string;
  activeShellTabId?: string | null;
  shellTabs?: readonly ShellTerminalTab[];
  onSelectTab(tabId: string): void;
  onSelectShellTab?(tabId: string): void;
  onLongPressTab?(tab: SessionTabTarget): void;
  onLongPressShellTab?(tab: ShellTerminalTab): void;
  onAddTab?(): void;
  onCloseTab?(tabId: string): void;
  canMutateLifecycle?: boolean;
  actionsDisabled?: boolean;
}

/**
 * Enhanced Session Room tab strip combining PRO-629 tab lifecycle actions
 * (long-press menu, Add agent tab) and PRO-633 standalone shell terminal chips
 * (running dot / exit code, Rename/Kill menu). A new terminal and a closed tab
 * are in the session's menu.
 */
export function SessionTabStrip({
  session,
  selectedTabId,
  activeShellTabId = null,
  shellTabs = [],
  onSelectTab,
  onSelectShellTab,
  onLongPressTab,
  onLongPressShellTab,
  onAddTab,
  onCloseTab,
  canMutateLifecycle = false,
  actionsDisabled = false,
}: SessionTabStripProps) {
  const { palette } = useTheme();
  const chats = branchChats(session, { selectedTabId });
  const scroll = useRef<ScrollViewInstance>(null);
  const offsets = useRef<Record<string, number>>({});
  const activeKey = activeShellTabId ? `shell:${activeShellTabId}` : `tab:${selectedTabId}`;

  useEffect(() => {
    scroll.current?.scrollTo({ x: Math.max(0, (offsets.current[activeKey] ?? 0) - 16), animated: true });
  }, [activeKey]);

  const tabMetaById = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const tab of session.tabs) map.set(tab.id, tab.title);
    return map;
  }, [session.tabs]);

  return (
    <View accessibilityRole="tablist" style={[styles.strip, { borderBottomColor: palette.border }]}>
      <ScrollView ref={scroll} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
        {chats.map((chat) => {
          const selected = !activeShellTabId && chat.id === selectedTabId;
          const target: SessionTabTarget = {
            id: chat.id,
            name: chat.name,
            harness: chat.harness,
            rawTitle: tabMetaById.get(chat.id) ?? null,
          };
          return (
            <View
              key={chat.id}
              onLayout={({ nativeEvent }) => { offsets.current[`tab:${chat.id}`] = nativeEvent.layout.x; }}
              style={styles.tab}
            >
              <View style={styles.tabLabel}>
                <Pressable hitSlop={4}
                  accessibilityRole="tab"
                  accessibilityLabel={selected ? `${chat.name}, open` : `Open ${chat.name}`}
                  accessibilityHint={canMutateLifecycle && onLongPressTab ? "Long press for tab actions" : undefined}
                  accessibilityState={{ selected }}
                  onPress={() => { if (!selected) onSelectTab(chat.id); }}
                  onLongPress={canMutateLifecycle && onLongPressTab && !actionsDisabled ? () => onLongPressTab(target) : undefined}
                  style={styles.tabMain}
                >
                  <AgentMark id={chat.harness} size={14} color={selected ? palette.ink : palette.muted} />
                  <Text numberOfLines={1} style={[styles.tabName, { color: selected ? palette.ink : palette.muted, fontWeight: selected ? "600" : "400" }]}>
                    {chat.name}
                  </Text>
                  <StateMark state={chat.state} info={palette.info} warning={palette.warning} />
                </Pressable>
                {selected && canMutateLifecycle && onLongPressTab ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Tab options for ${chat.name}`}
                    accessibilityState={{ disabled: actionsDisabled }}
                    disabled={actionsDisabled}
                    hitSlop={10}
                    onPress={() => onLongPressTab(target)}
                    style={({ pressed }) => [styles.tabActionBtn, { backgroundColor: pressed ? palette.selected : palette.raised, opacity: actionsDisabled ? 0.4 : 1 }]}
                  >
                    <MoreHorizontal size={12} color={palette.muted} />
                  </Pressable>
                ) : null}
                {selected && onCloseTab && chats.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Close ${chat.name}`}
                    accessibilityState={{ disabled: actionsDisabled }}
                    disabled={actionsDisabled}
                    hitSlop={13}
                    onPress={() => onCloseTab(chat.id)}
                    style={({ pressed }) => [styles.close, { backgroundColor: pressed ? palette.selected : palette.raised, opacity: actionsDisabled ? 0.4 : 1 }]}
                  >
                    <X size={11} color={palette.muted} strokeWidth={2.4} />
                  </Pressable>
                ) : null}
              </View>
              <View style={[styles.underline, { backgroundColor: selected ? palette.ink : "transparent" }]} />
            </View>
          );
        })}

        {shellTabs.map((shell) => {
          const selected = activeShellTabId === shell.tabId;
          const nonZeroExit = !shell.running && typeof shell.exitCode === "number" && shell.exitCode !== 0;
          const statusText = shellTabStatusLabel(shell);
          return (
            <View
              key={shell.tabId}
              onLayout={({ nativeEvent }) => { offsets.current[`shell:${shell.tabId}`] = nativeEvent.layout.x; }}
              style={styles.tab}
            >
              <View style={styles.tabLabel}>
                <Pressable hitSlop={4}
                  accessibilityRole="tab"
                  accessibilityLabel={`${shell.title}, shell terminal, ${statusText}`}
                  accessibilityHint={onLongPressShellTab ? "Long press for terminal actions" : undefined}
                  accessibilityState={{ selected }}
                  onPress={() => onSelectShellTab?.(shell.tabId)}
                  onLongPress={onLongPressShellTab ? () => onLongPressShellTab(shell) : undefined}
                  style={styles.tabMain}
                >
                  <Terminal size={13} color={selected ? palette.ink : palette.muted} strokeWidth={2} />
                  <Text numberOfLines={1} style={[styles.tabName, { color: selected ? palette.ink : palette.muted, fontWeight: selected ? "600" : "400" }]}>
                    {shell.title}
                  </Text>
                  {shell.running ? (
                    <StatusDot color={palette.success} />
                  ) : (
                    <View style={[styles.exitBadge]}>
                      <Text style={[styles.exitBadgeText, { color: nonZeroExit ? palette.danger : palette.muted }]}>
                        {typeof shell.exitCode === "number" ? (shell.exitCode === 0 ? "0" : `exit ${shell.exitCode}`) : "exited"}
                      </Text>
                    </View>
                  )}
                </Pressable>
                {selected && onLongPressShellTab ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Terminal options for ${shell.title}`}
                    accessibilityState={{ disabled: actionsDisabled }}
                    disabled={actionsDisabled}
                    hitSlop={10}
                    onPress={() => onLongPressShellTab(shell)}
                    style={({ pressed }) => [styles.tabActionBtn, { backgroundColor: pressed ? palette.selected : palette.raised, opacity: actionsDisabled ? 0.4 : 1 }]}
                  >
                    <MoreHorizontal size={12} color={palette.muted} />
                  </Pressable>
                ) : null}
              </View>
              <View style={[styles.underline, { backgroundColor: selected ? palette.accent : "transparent" }]} />
            </View>
          );
        })}

        {onAddTab ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="New chat in this branch"
            accessibilityState={{ disabled: actionsDisabled }}
            disabled={actionsDisabled}
            hitSlop={8}
            onPress={onAddTab}
            style={({ pressed }) => [styles.add, { opacity: actionsDisabled ? 0.4 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] }]}
          >
            <Plus size={18} color={palette.muted} strokeWidth={2} />
          </Pressable>
        ) : null}
      </ScrollView>
    </View>
  );
}

/** Long-press / options menu for an agent tab (`29.03`). */
export function TabLongPressMenu({
  target,
  closedCount,
  canClose,
  canMutate,
  onClose,
  onRename,
  onReopenClosed,
  onCloseTab,
}: {
  target: SessionTabTarget | null;
  closedCount: number;
  canClose: boolean;
  canMutate: boolean;
  onClose(): void;
  onRename(): void;
  onReopenClosed(): void;
  onCloseTab(): void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!target) return null;
  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close tab menu" style={styles.backdrop} onPress={onClose} />
      <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <View style={styles.sheetHeaderRow}>
          <View style={styles.sheetTitleGroup}>
            <AgentMark id={target.harness} size={16} color={palette.ink} />
            <Text numberOfLines={1} style={[styles.sheetTitle, { color: palette.ink }]}>{target.name}</Text>
          </View>
          <View style={[styles.harnessBadge]}>
            <Text style={[styles.harnessBadgeText, { color: palette.muted }]}>{providerName(target.harness)}</Text>
          </View>
        </View>
        <View style={[styles.actionGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
          {canMutate ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Rename tab"
              onPress={() => { onClose(); onRename(); }}
              style={({ pressed }) => [styles.menuRow, { backgroundColor: pressed ? palette.selected : "transparent", borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }]}
            >
              <Edit3 size={17} color={palette.ink} />
              <Text style={[styles.menuRowText, { color: palette.ink }]}>Rename tab</Text>
            </Pressable>
          ) : null}
          {canMutate && closedCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reopen closed tab"
              onPress={() => { onClose(); onReopenClosed(); }}
              style={({ pressed }) => [styles.menuRow, { backgroundColor: pressed ? palette.selected : "transparent", borderBottomColor: canClose ? palette.border : "transparent", borderBottomWidth: canClose ? StyleSheet.hairlineWidth : 0 }]}
            >
              <RotateCcw size={17} color={palette.ink} />
              <Text style={[styles.menuRowText, { color: palette.ink }]}>Reopen closed tab</Text>
              <Text style={[styles.menuRowMeta, { color: palette.muted }]}>{closedCount} closed</Text>
            </Pressable>
          ) : null}
          {canClose ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close tab"
              onPress={() => { onClose(); onCloseTab(); }}
              style={({ pressed }) => [styles.menuRow, { backgroundColor: pressed ? palette.selected : "transparent" }]}
            >
              <Trash2 size={17} color={palette.danger} />
              <Text style={[styles.menuRowText, { color: palette.danger }]}>Close tab</Text>
            </Pressable>
          ) : null}
        </View>
        <Button label="Cancel" kind="secondary" onPress={onClose} />
      </View>
    </Modal>
  );
}

/** Rename tab bottom sheet (`29.03`). */
export function RenameTabSheet({
  target,
  busy,
  error,
  onClose,
  onSave,
}: {
  target: SessionTabTarget | null;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onSave(tabId: string, title: string | null): Promise<boolean> | void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState("");

  useEffect(() => {
    if (target) setTitle(target.rawTitle ?? target.name);
  }, [target]);

  if (!target) return null;
  const trimmed = title.trim();

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close rename tab" style={styles.backdrop} onPress={onClose} />
      <KeyboardAvoidingView behavior={keyboardAvoidingBehavior()}>
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
          <View style={[styles.grabber, { backgroundColor: palette.border }]} />
          <View style={styles.sheetHeaderRow}>
            <Text style={[styles.sheetTitle, { color: palette.ink }]}>Rename tab</Text>
            <View style={[styles.harnessBadge]}>
              <Text style={[styles.harnessBadgeText, { color: palette.muted }]}>{providerName(target.harness)}</Text>
            </View>
          </View>
          <View style={[styles.inputRow, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            <TextInput
              accessibilityLabel="Tab title"
              value={title}
              onChangeText={setTitle}
              placeholder="Custom tab name"
              placeholderTextColor={palette.faint}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={() => { if (trimmed && !busy) void onSave(target.id, trimmed); }}
              style={[styles.textInput, { color: palette.ink }]}
            />
            {title.length > 0 ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Clear tab title" hitSlop={8} onPress={() => setTitle("")}>
                <X size={16} color={palette.faint} />
              </Pressable>
            ) : null}
          </View>
          {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}
          <View style={styles.buttonRow}>
            <Button
              label="Reset name"
              kind="secondary"
              disabled={busy}
              onPress={() => void onSave(target.id, null)}
              style={styles.flex}
            />
            <Button
              label={busy ? "Saving…" : "Save"}
              disabled={busy || !trimmed}
              onPress={() => void onSave(target.id, trimmed)}
              style={styles.flex}
            />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** Reopen Closed Tabs bottom sheet (`29.03`). */
export function ReopenTabSheet({
  visible,
  closedTabs,
  busy,
  error,
  onClose,
  onReopen,
}: {
  visible: boolean;
  closedTabs: readonly ClosedTabSummary[];
  busy: boolean;
  error: string | null;
  onClose(): void;
  onReopen(tabId: string): Promise<void> | void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  if (!visible) return null;

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close recently closed tabs" style={styles.backdrop} onPress={onClose} />
      <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <View style={styles.sheetHeaderRow}>
          <Text style={[styles.sheetTitle, { color: palette.ink }]}>Recently closed tabs</Text>
          <Text style={[styles.sectionMeta, { color: palette.faint }]}>
            {closedTabs.length} {closedTabs.length === 1 ? "tab" : "tabs"}
          </Text>
        </View>
        {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}
        {closedTabs.length === 0 ? (
          <Text style={[styles.emptyText, { color: palette.muted }]}>No recently closed tabs in this branch.</Text>
        ) : (
          <ScrollView style={styles.scrollList}>
            <View style={[styles.actionGroup, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              {closedTabs.map((tab, index) => {
                const label = tab.title?.trim() || providerName(tab.harness);
                return (
                  <View
                    key={tab.id}
                    style={[
                      styles.closedRow,
                      index < closedTabs.length - 1 && { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth },
                    ]}
                  >
                    <AgentMark id={tab.harness} size={15} color={palette.muted} />
                    <View style={styles.closedInfo}>
                      <Text numberOfLines={1} style={[styles.closedTitle, { color: palette.ink }]}>{label}</Text>
                      <Text numberOfLines={1} style={[styles.closedMeta, { color: palette.faint }]}>
                        {providerName(tab.harness)} · {formatClosedAt(tab.closedAt)}
                      </Text>
                    </View>
                    <Pressable hitSlop={5}
                      accessibilityRole="button"
                      accessibilityLabel={`Reopen ${label}`}
                      disabled={busy}
                      onPress={() => void onReopen(tab.id)}
                      style={({ pressed }) => [
                        styles.reopenBtn,
                        { backgroundColor: pressed ? palette.selected : palette.card, borderColor: palette.border, opacity: busy ? 0.5 : 1 },
                      ]}
                    >
                      <RotateCcw size={13} color={palette.ink} />
                      <Text style={[styles.reopenBtnText, { color: palette.ink }]}>Reopen</Text>
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </ScrollView>
        )}
        <Button label="Done" kind="secondary" onPress={onClose} />
      </View>
    </Modal>
  );
}

/** Add new agent tab bottom sheet (`29.03` via `session.addTab`). */
export function AddAgentTabSheet({
  visible,
  models,
  defaultHarness = "claude",
  defaultPermissionMode = "auto",
  busy,
  error,
  onClose,
  onAdd,
  onOpenNewChatWithPrompt,
}: {
  visible: boolean;
  models: readonly ModelInfo[];
  defaultHarness?: string;
  defaultPermissionMode?: string | null;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onAdd(input: AddTabInput): Promise<void> | void;
  onOpenNewChatWithPrompt?(): void;
}) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const harnesses = useMemo(() => {
    const discovered = [...new Set([defaultHarness, ...models.map((m) => m.harness)])].filter(Boolean);
    return discovered.length ? discovered : ["claude", "codex", "gemini"];
  }, [defaultHarness, models]);

  const [harness, setHarness] = useState(defaultHarness);
  const [modelId, setModelId] = useState<string>("");
  const [effort, setEffort] = useState<string | null>(null);
  const [permissionMode, setPermissionMode] = useState<string | null>(defaultPermissionMode);

  useEffect(() => {
    if (!visible) return;
    setHarness(defaultHarness);
    setModelId("");
    setEffort(null);
    setPermissionMode(defaultPermissionMode ?? "auto");
  }, [visible, defaultHarness, defaultPermissionMode]);

  if (!visible) return null;

  const harnessModels = models.filter((m) => m.harness === harness);
  const resolvedModel = modelId ? modelForTab(harnessModels, modelId) : (harnessModels.find((m) => m.isDefault) ?? harnessModels[0] ?? null);
  const efforts = effortChoices(resolvedModel, effort);

  const handleSubmit = () => {
    const input: AddTabInput = {
      harness,
      ...(resolvedModel?.id ? { model: resolvedModel.id } : {}),
      ...(effort ? { effort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    };
    void onAdd(input);
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <Pressable accessibilityLabel="Close add agent tab" style={styles.backdrop} onPress={onClose} />
      <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { backgroundColor: palette.card, paddingBottom: insets.bottom + 16 }]}>
        <View style={[styles.grabber, { backgroundColor: palette.border }]} />
        <Text style={[styles.sheetTitle, { color: palette.ink }]}>Add new agent tab</Text>
        <ScrollView style={styles.scrollList}>
          <View style={styles.field}>
            <Text style={[styles.fieldLabel, { color: palette.muted }]}>Agent</Text>
            <View style={styles.chipWrap}>
              {harnesses.map((id) => {
                const selected = id === harness;
                return (
                  <Pressable
                    key={id}
                    accessibilityRole="button"
                    accessibilityLabel={providerName(id)}
                    accessibilityState={{ selected }}
                    onPress={() => { setHarness(id); setModelId(""); setEffort(null); }}
                    style={[
                      styles.agentChip,
                      {
                        borderColor: selected ? palette.accent : palette.border,
                        backgroundColor: selected ? palette.selected : palette.raised,
                      },
                    ]}
                  >
                    <AgentMark id={id} size={15} color={selected ? palette.accent : palette.muted} />
                    <Text style={[styles.agentChipText, { color: palette.ink, fontWeight: selected ? "600" : "400" }]}>
                      {providerName(id)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {harnessModels.length > 0 ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Model</Text>
              <View style={styles.chipWrap}>
                {harnessModels.map((choice) => {
                  const selected = choice.id === resolvedModel?.id;
                  return (
                    <Pressable hitSlop={2}
                      key={choice.id}
                      accessibilityRole="button"
                      accessibilityLabel={choice.label}
                      accessibilityState={{ selected }}
                      onPress={() => { setModelId(choice.id); setEffort(null); }}
                      style={[
                        styles.optionChip,
                        { borderColor: selected ? palette.accent : palette.border, backgroundColor: selected ? palette.selected : "transparent" },
                      ]}
                    >
                      <Text style={[styles.optionChipText, { color: palette.ink }]}>{choice.label}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {efforts.length > 0 ? (
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: palette.muted }]}>Effort</Text>
              <View style={styles.chipWrap}>
                {efforts.map((level) => {
                  const selected = level === effort;
                  return (
                    <Pressable hitSlop={2}
                      key={level}
                      accessibilityRole="button"
                      accessibilityLabel={EFFORT_LABEL[level] ?? level}
                      accessibilityState={{ selected }}
                      onPress={() => setEffort(selected ? null : level)}
                      style={[
                        styles.optionChip,
                        { borderColor: selected ? palette.accent : palette.border, backgroundColor: selected ? palette.selected : "transparent" },
                      ]}
                    >
                      <Text style={[styles.optionChipText, { color: palette.ink }]}>{EFFORT_LABEL[level] ?? level}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <View style={styles.field}>
            <Text style={[styles.fieldLabel, { color: palette.muted }]}>Permission mode</Text>
            <View style={styles.chipWrap}>
              {PERMISSION_MODES.map((choice) => {
                const selected = choice.id === permissionMode;
                return (
                  <Pressable hitSlop={2}
                    key={choice.id}
                    accessibilityRole="button"
                    accessibilityLabel={choice.label}
                    accessibilityState={{ selected }}
                    onPress={() => setPermissionMode(choice.id)}
                    style={[
                      styles.optionChip,
                      { borderColor: selected ? palette.accent : palette.border, backgroundColor: selected ? palette.selected : "transparent" },
                    ]}
                  >
                    <Text style={[styles.optionChipText, { color: palette.ink }]}>{choice.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </ScrollView>

        {error ? <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{error}</Text> : null}

        <Button label={busy ? "Adding tab…" : "Add agent tab"} disabled={busy} onPress={handleSubmit} />
        {onOpenNewChatWithPrompt ? (
          <Button
            label="Start with a first prompt instead…"
            kind="secondary"
            disabled={busy}
            onPress={() => { onClose(); onOpenNewChatWithPrompt(); }}
          />
        ) : null}
      </View>
    </Modal>
  );
}

function formatClosedAt(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "Closed recently";
  const diffMin = Math.max(0, Math.round((Date.now() - parsed) / 60_000));
  if (diffMin < 1) return "Closed just now";
  if (diffMin < 60) return `Closed ${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `Closed ${diffHr}h ago`;
  return `Closed ${Math.round(diffHr / 24)}d ago`;
}

const styles = StyleSheet.create({
  strip: { borderBottomWidth: StyleSheet.hairlineWidth },
  tabs: { paddingHorizontal: 12, alignItems: "center", gap: 4 },
  tab: { paddingHorizontal: 8, paddingTop: 8, justifyContent: "space-between", maxWidth: 230 },
  tabLabel: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 },
  tabMain: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minHeight: 36 },
  tabName: { flexShrink: 1, ...typography.body, letterSpacing: -0.2 },
  tabActionBtn: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center" },
  close: { width: 18, height: 18, borderRadius: 9, alignItems: "center", justifyContent: "center", marginLeft: 2 },
  underline: { height: 2, borderRadius: 1, marginTop: 6 },
  exitBadge: {  },
  exitBadgeText: { ...typography.support, fontWeight: "600" },
  add: { width: 40, minHeight: 40, alignItems: "center", justifyContent: "center" },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.48)" },
  sheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, paddingHorizontal: 20, paddingTop: 10, gap: 14, maxHeight: "82%" },
  grabber: { alignSelf: "center", width: 36, height: 5, borderRadius: 3 },
  sheetHeaderRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  sheetTitleGroup: { flexDirection: "row", alignItems: "center", gap: 8, flex: 1 },
  sheetTitle: { fontSize: 17, fontWeight: "600", letterSpacing: -0.3 },
  sectionMeta: { ...typography.support, fontWeight: "500" },
  harnessBadge: {  },
  harnessBadgeText: { ...typography.support, fontWeight: "500" },
  actionGroup: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  menuRow: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 48, paddingHorizontal: 14, paddingVertical: 12 },
  menuRowText: { flex: 1, ...typography.body, fontWeight: "500" },
  menuRowMeta: { ...typography.support },
  inputRow: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 46, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12 },
  textInput: { flex: 1, ...typography.body, paddingVertical: 10 },
  buttonRow: { flexDirection: "row", gap: 10 },
  flex: { flex: 1 },
  scrollList: { flexGrow: 0, maxHeight: 340 },
  closedRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 11 },
  closedInfo: { flex: 1, gap: 2 },
  closedTitle: { ...typography.body, fontWeight: "500" },
  closedMeta: { ...typography.support },
  reopenBtn: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 34, paddingHorizontal: 11, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
  reopenBtnText: { ...typography.dense, fontWeight: "600" },
  emptyText: { ...typography.body, textAlign: "center", paddingVertical: 12 },
  field: { gap: 6, marginBottom: 12 },
  fieldLabel: { ...typography.support, fontWeight: "600" },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  agentChip: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: 44, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 8 },
  agentChipText: { ...typography.body },
  optionChip: { minHeight: 40, justifyContent: "center", borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 7 },
  optionChipText: { ...typography.dense, fontWeight: "500" },
  error: { ...typography.dense },
});
