import { typography } from "@mobile/ui/typography";
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowRightLeft, ChevronRight, MessageSquarePlus, SlidersHorizontal, Trash2, X } from "lucide-react-native";
import type { Bot } from "@mobile/data/bots";
import type { BotsDeleteResult, BotsMoveResult, RpcMutationResult } from "@mobile/data/host-api";
import { BotAvatar } from "@mobile/ui/bots";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import type { MoveTargetOption } from "./BotSettingsPanel";
import { runsOnLabel } from "./helpers";

export interface BotManageSheetProps {
  bot: Bot;
  moveTargets: readonly MoveTargetOption[];
  busy: boolean;
  /** Starts a chat with it. */
  onNewSession?(): void;
  onEdit(): void;
  onMove(destination: string): Promise<RpcMutationResult<BotsMoveResult>>;
  onDelete(): Promise<RpcMutationResult<BotsDeleteResult>>;
  onClose(): void;
}

/**
 * Quick-action bottom sheet for a bot: Edit settings, Move host, and Delete confirmation (38.01).
 */
export function BotManageSheet({
  bot,
  moveTargets,
  busy,
  onNewSession,
  onEdit,
  onMove,
  onDelete,
  onClose,
}: BotManageSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [moving, setMoving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleMove = async (destination: string) => {
    setError(null);
    const res = await onMove(destination);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    onClose();
  };

  const handleDelete = async () => {
    setError(null);
    const res = await onDelete();
    if (!res.ok) {
      setError(res.message);
      return;
    }
    onClose();
  };

  return (
    <Modal visible transparent statusBarTranslucent animationType="slide" onRequestClose={onClose}>
      <View style={styles.fill}>
        <Pressable
          testID="bot-manage-backdrop"
          accessibilityRole="button"
          accessibilityLabel="Close bot actions"
          onPress={onClose}
          style={[styles.fill, styles.backdrop]}
        />
        <View
          testID="bot-manage-sheet"
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: palette.card,
              borderColor: palette.border,
              paddingBottom: insets.bottom + 16,
            },
          ]}
        >
          <View style={[styles.header, { borderBottomColor: palette.border }]}>
            <BotAvatar bot={bot} size={36} dot={bot.paused ? "paused" : null} />
            <View style={styles.headerText}>
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                {`${bot.name} · ${bot.roleTitle}`}
              </Text>
              <Text numberOfLines={1} style={[styles.sub, { color: palette.muted }]}>
                {`Runs on ${runsOnLabel(bot.runsOn, moveTargets)}${bot.paused ? " · Paused" : ""}`}
              </Text>
            </View>
            <Pressable hitSlop={5}
              testID="bot-manage-close"
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              style={[styles.closeBtn, { backgroundColor: palette.raised }]}
            >
              <X size={16} color={palette.ink} />
            </Pressable>
          </View>

          <ScrollView bounces={false} contentContainerStyle={styles.body}>
            {error ? (
              <Text style={[styles.error, { color: palette.danger }]}>{error}</Text>
            ) : null}

            {onNewSession ? (
              <Pressable
                testID={`bot-new-session-${bot.id}`}
                accessibilityRole="button"
                onPress={() => { onClose(); onNewSession(); }}
                style={({ pressed }) => [styles.row, { borderBottomColor: palette.border }, pressed && { backgroundColor: palette.raised }]}
              >
                <MessageSquarePlus size={18} color={palette.muted} />
                <View style={styles.rowText}>
                  <Text style={[styles.rowTitle, { color: palette.ink }]}>New session</Text>
                </View>
              </Pressable>
            ) : null}

            <Pressable
              testID="bot-manage-edit"
              accessibilityRole="button"
              onPress={() => {
                onClose();
                onEdit();
              }}
              style={[styles.row, { borderBottomColor: palette.border }]}
            >
              <SlidersHorizontal size={18} color={palette.muted} />
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: palette.ink }]}>Settings</Text>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  Name, role, model, access and quiet hours
                </Text>
              </View>
              <ChevronRight size={16} color={palette.muted} />
            </Pressable>

            <Pressable
              testID="bot-manage-move"
              accessibilityRole="button"
              onPress={() => setMoving((prev) => !prev)}
              style={[styles.row, { borderBottomColor: palette.border }]}
            >
              <ArrowRightLeft size={18} color={palette.muted} />
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: palette.ink }]}>
                  Move to another machine
                </Text>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  Its duties and memory go with it
                </Text>
              </View>
              <ChevronRight size={16} color={palette.muted} />
            </Pressable>

            {moving ? (
              <View style={styles.moveList}>
                {moveTargets.map((target) => {
                  const current = target.destination === bot.runsOn;
                  return (
                    <Pressable
                      key={target.destination}
                      testID={`sheet-move-target-${target.destination}`}
                      accessibilityRole="button"
                      disabled={busy || current}
                      onPress={() => void handleMove(target.destination)}
                      style={[
                        styles.moveOption,
                        {
                          backgroundColor: palette.raised,
                          borderColor: palette.border,
                          opacity: current ? 0.5 : 1,
                        },
                      ]}
                    >
                      <View style={styles.rowText}>
                        <Text style={[styles.moveLabel, { color: palette.ink }]}>
                          {target.label}
                        </Text>
                        <Text style={[styles.rowSub, { color: palette.muted }]}>
                          {current ? "It is here now" : target.detail}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {confirmDelete ? (
              <View style={[styles.dangerPanel, { borderColor: `${palette.danger}66` }]}>
                <Text style={[styles.dangerTitle, { color: palette.ink }]}>{`Delete ${bot.name}?`}</Text>
                <Text style={[styles.dangerSub, { color: palette.muted }]}>
                  Its duties stop, and its role, memory and settings are removed. Its conversations stay readable. This cannot be undone.
                </Text>
                <View style={styles.dangerActions}>
                  <Button label="Cancel" kind="secondary" onPress={() => setConfirmDelete(false)} style={styles.grow} />
                  <Button testID="sheet-delete-confirm" label={`Delete ${bot.name}`} kind="danger" disabled={busy} onPress={() => void handleDelete()} style={styles.grow} />
                </View>
              </View>
            ) : (
              <Pressable
                testID="sheet-delete-trigger"
                accessibilityRole="button"
                disabled={busy}
                onPress={() => setConfirmDelete(true)}
                style={({ pressed }) => [styles.row, { borderBottomColor: "transparent", opacity: busy ? 0.45 : 1 }, pressed && { backgroundColor: palette.raised }]}
              >
                <Trash2 size={18} color={palette.danger} />
                <View style={styles.rowText}>
                  <Text style={[styles.rowTitle, { color: palette.danger }]}>{`Delete ${bot.name}…`}</Text>
                </View>
              </Pressable>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  backdrop: { backgroundColor: "#00000080" },
  sheet: {
    maxHeight: "86%",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: { flex: 1, gap: 2 },
  title: { fontSize: 16, fontWeight: "600" },
  sub: { ...typography.support },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { padding: 14, gap: 10 },
  error: { ...typography.body },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { ...typography.body, fontWeight: "600" },
  rowSub: { ...typography.support },
  moveList: { gap: 8, paddingVertical: 4 },
  moveOption: {
    padding: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  moveLabel: { ...typography.body, fontWeight: "600" },
  dangerPanel: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    gap: 12,
    marginTop: 4,
  },
  dangerTitle: { ...typography.body, fontWeight: "600" },
  dangerSub: { ...typography.body },
  dangerActions: { flexDirection: "row", gap: 8 },
  grow: { flex: 1 },
});
