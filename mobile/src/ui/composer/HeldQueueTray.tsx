import { typography } from "@mobile/ui/typography";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, MoreHorizontal, Pencil, Trash2 } from "lucide-react-native";
import type { HeldQueue } from "@terminalx/portable/events";
import { limitWaitText } from "@terminalx/portable/heldQueue";
import { Button } from "@mobile/ui/primitives";
import { MenuSheet } from "@mobile/ui/page";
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
  // The message itself, not its place: the queue moves while the menu is open.
  const [menuId, setMenuId] = useState<string | null>(null);

  const items = held?.items ?? [];
  // Gone for good: the menu does not come back by itself when a later list has the message again.
  const menuGone = menuId !== null && !items.some((item) => item.id === menuId);
  useEffect(() => { if (menuGone) setMenuId(null); }, [menuGone]);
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

  const plain = (index: number) => {
    const item = items[index];
    return !!item && !(item.images?.length ?? 0) && !(item.files?.length ?? 0);
  };
  const at = menuId === null ? -1 : items.findIndex((item) => item.id === menuId);
  // Sent or removed meanwhile: the menu closes with it.
  const chosen = canEdit ? items[at] ?? null : null;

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
        <Text style={[styles.headerTitle, { color: palette.ink }]}>{(held && limitWaitText(held)) ?? (held?.paused ? "Queue paused" : "Sends after this turn")}</Text>
        <Text style={[styles.headerMeta, { color: palette.muted }]}>{items.length}</Text>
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

            return (
              <View
                key={item.id}
                style={[styles.itemCard, { borderTopColor: palette.border }]}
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
                        <Button
                          label="Send right away"
                          accessibilityLabel={`Send queued message #${index + 1} right away`}
                          kind="secondary"
                          size="small"
                          disabled={busy}
                          onPress={() => void onSendNow(item.id)}
                        />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Options for queued message #${index + 1}`}
                          disabled={busy}
                          hitSlop={8}
                          onPress={() => setMenuId(item.id)}
                          style={({ pressed }) => [styles.more, { backgroundColor: pressed ? palette.selected : "transparent", opacity: busy ? 0.4 : 1 }]}
                        >
                          <MoreHorizontal size={18} color={palette.muted} />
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
      <MenuSheet
        testID="queued-message-menu"
        visible={chosen !== null}
        title={chosen?.text.trim() || "Attachment"}
        groups={[{ id: "queued", items: [
          { id: "edit", label: "Edit", icon: (color) => <Pencil size={18} color={color} />, onPress: () => { if (chosen) startEdit(chosen.id, chosen.text); } },
          items.length > 1 && at > 0 && { id: "up", label: "Move up", detail: plain(at) && plain(at - 1) ? undefined : "A message with files keeps its place.", disabled: !(plain(at) && plain(at - 1)), icon: (color) => <ArrowUp size={18} color={color} />, onPress: () => void handleReorder(at, "up") },
          items.length > 1 && at < items.length - 1 && { id: "down", label: "Move down", detail: plain(at) && plain(at + 1) ? undefined : "A message with files keeps its place.", disabled: !(plain(at) && plain(at + 1)), icon: (color) => <ArrowDown size={18} color={color} />, onPress: () => void handleReorder(at, "down") },
          { id: "remove", label: "Remove", destructive: true, icon: (color) => <Trash2 size={18} color={color} />, onPress: () => { if (chosen) void onCancel(chosen.id); } },
        ] }]}
        onClose={() => setMenuId(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  more: { width: 36, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  tray: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", paddingHorizontal: 14, paddingVertical: 10, gap: 8 },
  header: { minHeight: 32, flexDirection: "row", alignItems: "center", gap: 6 },
  headerTitle: { ...typography.heading, fontWeight: "600", flexShrink: 1 },
  headerMeta: { ...typography.support, flex: 1 },
  readOnlyTag: { ...typography.support, fontWeight: "600" },
  chevron: { paddingLeft: 4 },
  items: { gap: 7 },
  itemCard: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10, gap: 6 },
  itemTop: { flexDirection: "row", alignItems: "flex-start", gap: 7 },
  indexNum: { ...typography.support, fontWeight: "600", minWidth: 14, paddingTop: 1 },
  itemText: { flex: 1, ...typography.body },
  itemControls: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  editWrap: { gap: 7 },
  editingLabel: { ...typography.support, fontWeight: "600" },
  editInput: { minHeight: 54, maxHeight: 110, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13, textAlignVertical: "top" },
  editActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  error: { ...typography.support },
});
