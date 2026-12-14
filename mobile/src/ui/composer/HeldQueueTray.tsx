import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Pencil, Send, Trash2 } from "lucide-react-native";
import type { HeldQueue } from "@terminalx/portable/events";
import { Button } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";

export interface HeldQueueTrayProps {
  held: HeldQueue | null;
  canEdit: boolean;
  pendingItemId: string | null;
  error?: string | null;
  onEdit(itemId: string, text: string): Promise<{ done: boolean }>;
  onCancel(itemId: string): Promise<{ done: boolean }>;
  onSendNow(itemId: string): Promise<{ done: boolean }>;
  onReorder?(itemId: string, direction: "up" | "down"): Promise<void> | void;
}

/**
 * Interactive Held-Message Queue Tray rendered above the composer when messages
 * are waiting in the desktop's held queue (PRO-630 `30.03`).
 *
 * Drivers can edit, cancel, reorder (text-only items), or send a queued message now.
 * Viewers see queued items strictly read-only.
 */
export function HeldQueueTray({
  held,
  canEdit,
  pendingItemId,
  error = null,
  onEdit,
  onCancel,
  onSendNow,
  onReorder,
}: HeldQueueTrayProps) {
  const { palette } = useTheme();
  const [expanded, setExpanded] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  const items = held?.items ?? [];
  if (items.length === 0) return null;

  const busy = pendingItemId !== null;
  const displayedError = error ?? held?.error ?? null;

  const startEdit = (itemId: string, currentText: string) => {
    setEditingId(itemId);
    setEditDraft(currentText);
  };

  const commitEdit = async (itemId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    const res = await onEdit(itemId, trimmed);
    if (res.done) {
      setEditingId(null);
      setEditDraft("");
    }
  };

  const handleReorder = async (index: number, direction: "up" | "down") => {
    const targetIndex = direction === "up" ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= items.length) return;
    const current = items[index];
    const neighbour = items[targetIndex];
    if (onReorder) {
      await onReorder(current.id, direction);
      return;
    }
    // Swap text-only held entries sequentially through the host `editQueued` RPC.
    const currentHasMedia = (current.images?.length ?? 0) > 0 || (current.files?.length ?? 0) > 0;
    const neighbourHasMedia = (neighbour.images?.length ?? 0) > 0 || (neighbour.files?.length ?? 0) > 0;
    if (currentHasMedia || neighbourHasMedia) return;
    const first = await onEdit(current.id, neighbour.text);
    if (first.done) {
      await onEdit(neighbour.id, current.text);
    }
  };

  return (
    <View
      testID="held-queue-tray"
      style={[styles.tray, { backgroundColor: palette.card, borderColor: palette.border }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${items.length} queued ${items.length === 1 ? "message" : "messages"}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={styles.header}
      >
        <View style={[styles.countBadge, { backgroundColor: palette.accent }]}>
          <Text style={[styles.countText, { color: palette.accentInk }]}>{items.length}</Text>
        </View>
        <Text style={[styles.headerTitle, { color: palette.ink }]}>Queued Messages</Text>
        <Text style={[styles.headerMeta, { color: held?.paused ? palette.warning : palette.faint }]}>
          {held?.paused ? "· paused" : "· sent in order"}
        </Text>
        {!canEdit ? (
          <Text style={[styles.readOnlyTag, { color: palette.muted }]}>View-only</Text>
        ) : null}
        <View style={styles.chevron}>
          {expanded ? <ChevronDown size={15} color={palette.muted} /> : <ChevronUp size={15} color={palette.muted} />}
        </View>
      </Pressable>

      {displayedError ? (
        <Text accessibilityRole="alert" style={[styles.error, { color: palette.danger }]}>{displayedError}</Text>
      ) : null}

      {expanded ? (
        <View style={styles.items}>
          {items.map((item, index) => {
            const isEditing = editingId === item.id;
            const itemBusy = pendingItemId === item.id;
            const hasAttachments = (item.images?.length ?? 0) > 0 || (item.files?.length ?? 0) > 0;
            const canMoveUp = canEdit && !busy && index > 0 && !hasAttachments && !((items[index - 1]?.images?.length ?? 0) > 0 || (items[index - 1]?.files?.length ?? 0) > 0);
            const canMoveDown = canEdit && !busy && index < items.length - 1 && !hasAttachments && !((items[index + 1]?.images?.length ?? 0) > 0 || (items[index + 1]?.files?.length ?? 0) > 0);

            return (
              <View
                key={item.id}
                style={[styles.itemCard, { backgroundColor: palette.raised, borderColor: isEditing ? palette.accent : palette.border }]}
              >
                {isEditing ? (
                  <View style={styles.editWrap}>
                    <Text style={[styles.editingLabel, { color: palette.accent }]}>Editing #{index + 1}</Text>
                    <TextInput
                      accessibilityLabel={`Edit queued message #${index + 1}`}
                      value={editDraft}
                      onChangeText={setEditDraft}
                      multiline
                      autoFocus
                      style={[styles.editInput, { color: palette.ink, backgroundColor: palette.card, borderColor: palette.border }]}
                    />
                    <View style={styles.editActions}>
                      <Button label="Cancel" kind="secondary" size="small" disabled={itemBusy} onPress={() => setEditingId(null)} />
                      <Button label={itemBusy ? "Saving…" : "Save edit"} size="small" disabled={itemBusy || !editDraft.trim()} onPress={() => void commitEdit(item.id)} />
                    </View>
                  </View>
                ) : (
                  <>
                    <View style={styles.itemTop}>
                      <Text style={[styles.indexNum, { color: palette.faint }]}>{index + 1}</Text>
                      <Text numberOfLines={2} style={[styles.itemText, { color: palette.ink }]}>
                        {item.text || "Attachment"}
                      </Text>
                    </View>
                    {canEdit ? (
                      <View style={styles.itemControls}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Send queued message #${index + 1} now`}
                          disabled={busy}
                          onPress={() => void onSendNow(item.id)}
                          style={({ pressed }) => [styles.sendNowBtn, { backgroundColor: palette.accent, opacity: busy ? 0.45 : pressed ? 0.75 : 1 }]}
                        >
                          <Send size={12} color={palette.accentInk} />
                          <Text style={[styles.sendNowText, { color: palette.accentInk }]}>Send now</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Edit queued message #${index + 1}`}
                          disabled={busy}
                          hitSlop={6}
                          onPress={() => startEdit(item.id, item.text)}
                          style={[styles.iconBtn, { backgroundColor: palette.card, borderColor: palette.border, opacity: busy ? 0.4 : 1 }]}
                        >
                          <Pencil size={13} color={palette.ink} />
                        </Pressable>
                        {items.length > 1 ? (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`Move queued message #${index + 1} up`}
                              disabled={!canMoveUp}
                              hitSlop={6}
                              onPress={() => void handleReorder(index, "up")}
                              style={[styles.iconBtn, { backgroundColor: palette.card, borderColor: palette.border, opacity: canMoveUp ? 1 : 0.35 }]}
                            >
                              <ArrowUp size={13} color={palette.ink} />
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`Move queued message #${index + 1} down`}
                              disabled={!canMoveDown}
                              hitSlop={6}
                              onPress={() => void handleReorder(index, "down")}
                              style={[styles.iconBtn, { backgroundColor: palette.card, borderColor: palette.border, opacity: canMoveDown ? 1 : 0.35 }]}
                            >
                              <ArrowDown size={13} color={palette.ink} />
                            </Pressable>
                          </>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Cancel queued message #${index + 1}`}
                          disabled={busy}
                          hitSlop={6}
                          onPress={() => void onCancel(item.id)}
                          style={[styles.iconBtn, { backgroundColor: `${palette.danger}1a`, borderColor: `${palette.danger}44`, opacity: busy ? 0.4 : 1 }]}
                        >
                          <Trash2 size={13} color={palette.danger} />
                        </Pressable>
                      </View>
                    ) : null}
                  </>
                )}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  tray: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", padding: 10, gap: 8 },
  header: { flexDirection: "row", alignItems: "center", gap: 6 },
  countBadge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 5, alignItems: "center", justifyContent: "center" },
  countText: { fontSize: 11, fontWeight: "700" },
  headerTitle: { fontSize: 13, fontWeight: "600" },
  headerMeta: { fontSize: 12, flex: 1 },
  readOnlyTag: { fontSize: 11, fontWeight: "600" },
  chevron: { paddingLeft: 4 },
  items: { gap: 7 },
  itemCard: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, padding: 9, gap: 7 },
  itemTop: { flexDirection: "row", alignItems: "flex-start", gap: 7 },
  indexNum: { fontSize: 12, fontWeight: "700", minWidth: 14, paddingTop: 1 },
  itemText: { flex: 1, fontSize: 13, lineHeight: 18 },
  itemControls: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  sendNowBtn: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 4 },
  sendNowText: { fontSize: 12, fontWeight: "600" },
  iconBtn: { width: 28, height: 28, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center" },
  editWrap: { gap: 7 },
  editingLabel: { fontSize: 11, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.4 },
  editInput: { minHeight: 54, maxHeight: 110, borderRadius: 9, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13, textAlignVertical: "top" },
  editActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  error: { fontSize: 12, lineHeight: 16 },
});
