import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowRightLeft, ChevronRight, SlidersHorizontal, Trash2, X } from "lucide-react-native";
import type { Bot } from "@mobile/data/bots";
import type { BotsDeleteResult, BotsMoveResult, RpcMutationResult } from "@mobile/data/host-api";
import { BotAvatar } from "@mobile/ui/bots";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import type { MoveTargetOption } from "./BotSettingsPanel";

export interface BotManageSheetProps {
  bot: Bot;
  moveTargets: readonly MoveTargetOption[];
  busy: boolean;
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
                {`Runs on ${bot.runsOn}${bot.paused ? " · Paused" : ""}`}
              </Text>
            </View>
            <Pressable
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

            <Pressable
              testID="bot-manage-edit"
              accessibilityRole="button"
              onPress={() => {
                onClose();
                onEdit();
              }}
              style={[styles.row, { borderBottomColor: palette.border }]}
            >
              <SlidersHorizontal size={18} color={palette.ink} />
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: palette.ink }]}>Edit bot settings</Text>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  Name, role title, model, access &amp; quiet hours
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
              <ArrowRightLeft size={18} color={palette.info} />
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: palette.ink }]}>
                  Move bot to another host
                </Text>
                <Text style={[styles.rowSub, { color: palette.muted }]}>
                  Migrate duties &amp; memory to another paired host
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
                          {current ? "Current host" : target.detail}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            <View
              style={[
                styles.dangerPanel,
                {
                  backgroundColor: `${palette.danger}18`,
                  borderColor: `${palette.danger}44`,
                },
              ]}
            >
              <View style={styles.dangerHead}>
                <Trash2 size={17} color={palette.danger} />
                <View style={styles.rowText}>
                  <Text style={[styles.dangerTitle, { color: palette.danger }]}>
                    {`Delete ${bot.name}?`}
                  </Text>
                  <Text style={[styles.dangerSub, { color: palette.ink }]}>
                    Stops scheduled duties and removes role, memory, and workspace config. Chat transcripts stay readable.
                  </Text>
                </View>
              </View>
              {confirmDelete ? (
                <View style={styles.dangerActions}>
                  <Button
                    label="Cancel"
                    kind="secondary"
                    size="small"
                    onPress={() => setConfirmDelete(false)}
                    style={styles.grow}
                  />
                  <Button
                    testID="sheet-delete-confirm"
                    label={`Delete ${bot.name}`}
                    kind="danger"
                    size="small"
                    disabled={busy}
                    onPress={() => void handleDelete()}
                    style={styles.grow}
                  />
                </View>
              ) : (
                <Button
                  testID="sheet-delete-trigger"
                  label={`Delete ${bot.name}`}
                  kind="danger"
                  size="small"
                  disabled={busy}
                  onPress={() => setConfirmDelete(true)}
                />
              )}
            </View>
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
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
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
  title: { fontSize: 16, fontWeight: "700" },
  sub: { fontSize: 12 },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { padding: 14, gap: 10 },
  error: { fontSize: 13 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 15, fontWeight: "600" },
  rowSub: { fontSize: 12 },
  moveList: { gap: 8, paddingVertical: 4 },
  moveOption: {
    padding: 10,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
  },
  moveLabel: { fontSize: 14, fontWeight: "600" },
  dangerPanel: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    gap: 12,
    marginTop: 4,
  },
  dangerHead: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  dangerTitle: { fontSize: 15, fontWeight: "700" },
  dangerSub: { fontSize: 13, lineHeight: 18 },
  dangerActions: { flexDirection: "row", gap: 8 },
  grow: { flex: 1 },
});
