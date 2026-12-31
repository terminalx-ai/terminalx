/**
 * PRO-635: Worktree Files `+` Create Menu & File Row Action Sheet (Superdesign 35.03b).
 *
 * Supports:
 * - `"create"` mode: New file (`fs.write` with `expectedMtimeMs: null`) & New folder (`fs.mkdir`)
 * - `"actions"` mode: Rename (`fs.rename`), Delete with confirmation (`fs.delete`),
 *   and Share / export via React Native `Share` safely guarded for tests.
 */
import { typography } from "@mobile/ui/typography";
import { useEffect, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FilePlus, FolderPlus, Pencil, Share2, Trash2, X } from "lucide-react-native";
import type { RemoteDirEntry } from "@terminalx/portable/workspaceFiles";
import {
  FS_PATH_FORBIDDEN_MESSAGE,
  isPathSafeRelative,
  type WorktreeFileMutationsController,
} from "../../data/use-diff-review";
import { useTheme } from "../../ui/theme";
import { MONO_FONT } from "../CodeView";

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function joinPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  const cleanName = name.trim().replace(/^\/+/, "");
  return cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
}

export interface WorktreeFileActionsSheetProps {
  visible: boolean;
  mode: "create" | "actions";
  currentDir: string;
  entry?: RemoteDirEntry | null;
  mutations: WorktreeFileMutationsController;
  onShareEntry?: (entry: RemoteDirEntry) => Promise<void> | void;
  onCompleted?: () => void;
  onClose: () => void;
}

export function WorktreeFileActionsSheet({
  visible,
  mode,
  currentDir,
  entry = null,
  mutations,
  onShareEntry,
  onCompleted,
  onClose,
}: WorktreeFileActionsSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const [createKind, setCreateKind] = useState<"file" | "folder">("file");
  const [newPath, setNewPath] = useState("");
  const [initialContent, setInitialContent] = useState("");
  const [renameMode, setRenameMode] = useState(false);
  const [renameTarget, setRenameTarget] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setCreateKind("file");
    setNewPath("");
    setInitialContent("");
    setRenameMode(false);
    setRenameTarget(entry?.path ?? "");
    setConfirmDelete(false);
    setLocalError(null);
  }, [visible, mode, entry?.path]);

  if (!visible) return null;
  if (mode === "actions" && !entry) return null;

  const handleCreate = async () => {
    const trimmed = newPath.trim();
    if (!trimmed) {
      setLocalError(createKind === "file" ? "Enter a file name." : "Enter a folder name.");
      return;
    }
    const targetPath = trimmed.includes("/") ? trimmed : joinPath(currentDir, trimmed);
    if (!isPathSafeRelative(targetPath)) {
      setLocalError(FS_PATH_FORBIDDEN_MESSAGE);
      return;
    }
    setLocalError(null);
    if (createKind === "folder") {
      const res = await mutations.mkdir(targetPath, true);
      if (res.ok) {
        onCompleted?.();
        onClose();
      } else {
        setLocalError(res.message);
      }
      return;
    }
    const res = await mutations.writeFile({
      path: targetPath,
      text: initialContent,
      expectedMtimeMs: null,
      createParents: true,
    });
    if (res.ok) {
      onCompleted?.();
      onClose();
    } else {
      setLocalError(res.message);
    }
  };

  const handleRename = async () => {
    if (!entry) return;
    const to = renameTarget.trim();
    if (!to || to === entry.path) {
      setLocalError("Enter a different target path.");
      return;
    }
    if (!isPathSafeRelative(to)) {
      setLocalError(FS_PATH_FORBIDDEN_MESSAGE);
      return;
    }
    setLocalError(null);
    const res = await mutations.rename(entry.path, to);
    if (res.ok) {
      onCompleted?.();
      onClose();
    } else {
      setLocalError(res.message);
    }
  };

  const handleDelete = async () => {
    if (!entry) return;
    setLocalError(null);
    const res = await mutations.deletePath(entry.path, entry.kind === "directory");
    if (res.ok) {
      onCompleted?.();
      onClose();
    } else {
      setLocalError(res.message);
    }
  };

  const handleShare = async () => {
    if (!entry) return;
    setSharing(true);
    setLocalError(null);
    try {
      if (onShareEntry) {
        await onShareEntry(entry);
      } else if (typeof Share?.share === "function") {
        await Share.share({ title: entry.name, message: entry.path });
      }
      onClose();
    } catch (cause: unknown) {
      setLocalError(cause instanceof Error ? cause.message : "Could not share file.");
    } finally {
      setSharing(false);
    }
  };

  const errorMessage = localError ?? mutations.error;

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={[
          styles.container,
          { backgroundColor: palette.page, paddingTop: insets.top + 8, paddingBottom: insets.bottom },
        ]}
      >
        <View style={[styles.header, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
          <View style={styles.headerMeta}>
            <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
              {mode === "create" ? "Add to worktree" : entry?.name}
            </Text>
            <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
              {mode === "create"
                ? currentDir
                  ? `Inside ${currentDir}/`
                  : "Workspace root"
                : entry?.path}
            </Text>
          </View>
          <Pressable hitSlop={5}
            accessibilityRole="button"
            accessibilityLabel="Close file actions"
            onPress={onClose}
            style={[styles.iconBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.content} style={styles.body}>
          {errorMessage ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.errorBox,
                { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "58") },
              ]}
            >
              <Text style={[styles.errorText, { color: palette.danger }]}>{errorMessage}</Text>
            </View>
          ) : null}

          {mode === "create" ? (
            <>
              <View style={[styles.segmentBar, { backgroundColor: palette.card, borderColor: palette.border }]}>
                <Pressable hitSlop={3}
                  accessibilityRole="tab"
                  accessibilityLabel="New file"
                  accessibilityState={{ selected: createKind === "file" }}
                  onPress={() => setCreateKind("file")}
                  style={[
                    styles.segmentBtn,
                    createKind === "file"
                      ? { backgroundColor: palette.selected, borderColor: palette.border }
                      : undefined,
                  ]}
                >
                  <FilePlus size={14} color={createKind === "file" ? palette.accent : palette.muted} />
                  <Text style={[styles.segmentText, { color: createKind === "file" ? palette.ink : palette.muted }]}>
                    New file
                  </Text>
                </Pressable>
                <Pressable hitSlop={3}
                  accessibilityRole="tab"
                  accessibilityLabel="New folder"
                  accessibilityState={{ selected: createKind === "folder" }}
                  onPress={() => setCreateKind("folder")}
                  style={[
                    styles.segmentBtn,
                    createKind === "folder"
                      ? { backgroundColor: palette.selected, borderColor: palette.border }
                      : undefined,
                  ]}
                >
                  <FolderPlus size={14} color={createKind === "folder" ? palette.accent : palette.muted} />
                  <Text style={[styles.segmentText, { color: createKind === "folder" ? palette.ink : palette.muted }]}>
                    New folder
                  </Text>
                </Pressable>
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: palette.muted }]}>
                  {createKind === "file" ? "File name or relative path" : "Folder name or relative path"}
                </Text>
                <TextInput
                  accessibilityLabel={createKind === "file" ? "New file path" : "New folder path"}
                  value={newPath}
                  onChangeText={(next) => {
                    setNewPath(next);
                    if (localError) setLocalError(null);
                  }}
                  placeholder={createKind === "file" ? "e.g. helpers/format.ts" : "e.g. components/new-dir"}
                  placeholderTextColor={palette.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                  ]}
                />
              </View>

              {createKind === "file" ? (
                <View style={styles.field}>
                  <Text style={[styles.label, { color: palette.muted }]}>Initial content (optional)</Text>
                  <TextInput
                    accessibilityLabel="New file content"
                    value={initialContent}
                    onChangeText={setInitialContent}
                    multiline
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="export {};"
                    placeholderTextColor={palette.faint}
                    style={[
                      styles.textarea,
                      { backgroundColor: palette.card, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                </View>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={createKind === "file" ? "Create file" : "Create folder"}
                disabled={mutations.busy}
                onPress={() => void handleCreate()}
                style={[styles.primaryBtn, { backgroundColor: palette.accent, opacity: mutations.busy ? 0.6 : 1 }]}
              >
                <Text style={[styles.primaryBtnText, { color: palette.accentInk }]}>
                  {mutations.busy
                    ? "Creating…"
                    : createKind === "file"
                      ? "Create file"
                      : "Create folder"}
                </Text>
              </Pressable>
            </>
          ) : entry ? (
            <>
              <View style={[styles.actionCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
                {mutations.canMutate ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Rename ${entry.name}`}
                    onPress={() => {
                      setRenameTarget(entry.path);
                      setRenameMode((v) => !v);
                    }}
                    style={[styles.actionRow, { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }]}
                  >
                    <Pencil size={15} color={palette.ink} />
                    <Text style={[styles.actionRowText, { color: palette.ink }]}>Rename…</Text>
                  </Pressable>
                ) : null}

                {entry.kind === "file" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Share ${entry.name}`}
                    disabled={sharing}
                    onPress={() => void handleShare()}
                    style={styles.actionRow}
                  >
                    <Share2 size={15} color={palette.info} />
                    <Text style={[styles.actionRowText, { color: palette.ink }]}>
                      {sharing ? "Preparing share…" : "Share / export"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {renameMode && mutations.canMutate ? (
                <View style={[styles.renameCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
                  <Text style={[styles.label, { color: palette.muted }]}>New path</Text>
                  <TextInput
                    accessibilityLabel="Rename target path"
                    value={renameTarget}
                    onChangeText={setRenameTarget}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      { backgroundColor: palette.page, borderColor: palette.border, color: palette.ink },
                    ]}
                  />
                  <View style={styles.inlineRow}>
                    <Pressable hitSlop={2}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel rename"
                      onPress={() => setRenameMode(false)}
                      style={[styles.secondaryBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                    >
                      <Text style={[styles.secondaryBtnText, { color: palette.ink }]}>Cancel</Text>
                    </Pressable>
                    <Pressable hitSlop={2}
                      accessibilityRole="button"
                      accessibilityLabel="Save rename"
                      disabled={mutations.busy}
                      onPress={() => void handleRename()}
                      style={[styles.saveRenameBtn, { backgroundColor: palette.accent, opacity: mutations.busy ? 0.6 : 1 }]}
                    >
                      <Text style={[styles.primaryBtnText, { color: palette.accentInk }]}>Save name</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}

              {mutations.canMutate ? (
                confirmDelete ? (
                  <View
                    accessibilityRole="alert"
                    style={[
                      styles.deleteCard,
                      { backgroundColor: tint(palette.danger, "20"), borderColor: tint(palette.danger, "5c") },
                    ]}
                  >
                    <Text style={[styles.deleteTitle, { color: palette.danger }]}>
                      Delete &ldquo;{entry.name}&rdquo;?
                    </Text>
                    <Text style={[styles.deleteBody, { color: palette.ink }]}>
                      Removes this {entry.kind === "directory" ? "folder and its contents" : "file"} from the worktree immediately.
                    </Text>
                    <View style={styles.inlineRow}>
                      <Pressable hitSlop={2}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel delete"
                        onPress={() => setConfirmDelete(false)}
                        style={[styles.secondaryBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
                      >
                        <Text style={[styles.secondaryBtnText, { color: palette.ink }]}>Cancel</Text>
                      </Pressable>
                      <Pressable hitSlop={2}
                        accessibilityRole="button"
                        accessibilityLabel={`Confirm delete ${entry.name}`}
                        disabled={mutations.busy}
                        onPress={() => void handleDelete()}
                        style={[styles.dangerBtn, { backgroundColor: palette.danger, opacity: mutations.busy ? 0.6 : 1 }]}
                      >
                        <Trash2 size={14} color={palette.page} />
                        <Text style={styles.dangerBtnText}>
                          {entry.kind === "directory" ? "Delete folder" : "Delete file"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Delete ${entry.name}`}
                    onPress={() => setConfirmDelete(true)}
                    style={[
                      styles.deleteTriggerBtn,
                      {
                        backgroundColor: tint(palette.danger, "1c"),
                        borderColor: tint(palette.danger, "55") ?? palette.danger,
                      },
                    ]}
                  >
                    <Trash2 size={15} color={palette.danger} />
                    <Text style={[styles.deleteTriggerText, { color: palette.danger }]}>
                      Delete {entry.kind === "directory" ? "folder" : "file"}…
                    </Text>
                  </Pressable>
                )
              ) : null}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMeta: { flex: 1, minWidth: 0 },
  title: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  subtitle: { ...typography.code, fontFamily: MONO_FONT, marginTop: 1 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  body: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  errorBox: { padding: 11, borderRadius: 12, borderWidth: 1 },
  errorText: { ...typography.dense, fontWeight: "500" },
  segmentBar: {
    flexDirection: "row",
    gap: 6,
    padding: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentText: { ...typography.dense, fontWeight: "600" },
  field: { gap: 6 },
  label: { ...typography.support, fontWeight: "600" },
  input: {
    minHeight: 42,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: MONO_FONT,
    fontSize: 13,
  },
  textarea: {
    minHeight: 110,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: MONO_FONT,
    fontSize: 13,
    textAlignVertical: "top",
  },
  primaryBtn: {
    minHeight: 44,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  primaryBtnText: { ...typography.body, fontWeight: "600" },
  actionCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  actionRowText: { ...typography.body, fontWeight: "500" },
  renameCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 13,
    gap: 10,
  },
  inlineRow: { flexDirection: "row", gap: 8 },
  secondaryBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: { ...typography.support, fontWeight: "600" },
  saveRenameBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  deleteCard: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 13,
    gap: 10,
  },
  deleteTitle: { ...typography.body, fontWeight: "600" },
  deleteBody: { ...typography.dense },
  dangerBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  dangerBtnText: { color: "#ffffff", ...typography.dense, fontWeight: "600" },
  deleteTriggerBtn: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  deleteTriggerText: { ...typography.body, fontWeight: "600" },
});
