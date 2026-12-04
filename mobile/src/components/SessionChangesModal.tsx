import { useCallback, useEffect, useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronLeft, FileCode2, Folder, RefreshCw, X } from "lucide-react-native";
import type { RpcCallResult } from "@terminalx/portable/rpc";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { RemoteDirEntry } from "@terminalx/portable/workspaceFiles";
import { listRepositories, RemoteGit, type RemoteChangedFile } from "@terminalx/portable/workspaceGit";
import { useTheme } from "../ui/theme";
import { CodeView, MONO_FONT, type CodeRow } from "./CodeView";
import { DiffViewer, loadWorkspaceDirectory, loadWorkspaceFileRows } from "./DiffViewer";

export type SessionChangesTab = "changes" | "files";

export interface HostRequestTransport {
  request(method: string, params?: Record<string, unknown>): Promise<RpcCallResult<unknown>>;
}

/**
 * Adapts a mobile `HostConnection` request channel to the `WorkspaceRpcClient`
 * read surface consumed by `@terminalx/portable/workspaceGit` and `workspaceFiles`.
 */
export function hostWorkspaceRpcClient(connection: HostRequestTransport): WorkspaceRpcClient {
  return {
    call: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
      const result = await connection.request(method, params ?? {});
      if (!result.ok) {
        throw new Error(result.refusal.message || `Workspace request ${method} failed.`);
      }
      return result.value as T;
    },
  } as unknown as WorkspaceRpcClient;
}

export interface SessionChangesModalProps {
  visible: boolean;
  title?: string;
  client: WorkspaceRpcClient | null;
  worktree?: string;
  initialTab?: SessionChangesTab;
  onClose(): void;
}

/**
 * Modal sheet presenting live git diffs (`DiffViewer`) and workspace files
 * (`CodeView`) wired to `@terminalx/portable`'s `workspaceGit` and `workspaceFiles`.
 */
export function SessionChangesModal({
  visible,
  title,
  client,
  worktree,
  initialTab = "changes",
  onClose,
}: SessionChangesModalProps) {
  if (!visible) return null;
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <SessionChangesSurface
        title={title}
        client={client}
        worktree={worktree}
        initialTab={initialTab}
        onClose={onClose}
      />
    </Modal>
  );
}

function SessionChangesSurface({
  title,
  client,
  worktree,
  initialTab,
  onClose,
}: Omit<SessionChangesModalProps, "visible">) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<SessionChangesTab>(initialTab ?? "changes");
  const [reloadTick, setReloadTick] = useState(0);

  // Changes state
  const [changesLoading, setChangesLoading] = useState(false);
  const [changesError, setChangesError] = useState<string | null>(null);
  const [repo, setRepo] = useState(".");
  const [headRef, setHeadRef] = useState("HEAD");
  const [changedFiles, setChangedFiles] = useState<RemoteChangedFile[]>([]);

  // Files state
  const [currentDir, setCurrentDir] = useState("");
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [entries, setEntries] = useState<RemoteDirEntry[]>([]);
  const [openFile, setOpenFile] = useState<{
    path: string;
    rows: CodeRow[];
    language: string | null;
    binary: boolean;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const git = useMemo(() => (client ? new RemoteGit(client, repo) : null), [client, repo]);

  useEffect(() => {
    if (tab !== "changes") return;
    if (!client) {
      setChangesError("Connect to a workspace to inspect changes.");
      setChangedFiles([]);
      setChangesLoading(false);
      return;
    }
    let cancelled = false;
    setChangesLoading(true);
    setChangesError(null);
    void (async () => {
      try {
        let targetRepo = ".";
        try {
          const repos = await listRepositories(client, worktree);
          if (repos.length > 0) targetRepo = repos[0].repo;
        } catch {
          // Single-repo or older host without `git.repositories`: default to `.`.
        }
        const remoteGit = new RemoteGit(client, targetRepo);
        const working = await remoteGit.workingChanges();
        if (cancelled) return;
        setRepo(targetRepo);
        setHeadRef(working.head || "HEAD");
        setChangedFiles(working.files);
      } catch (cause: unknown) {
        if (cancelled) return;
        setChangedFiles([]);
        setChangesError(cause instanceof Error ? cause.message : "Could not load workspace changes.");
      } finally {
        if (!cancelled) setChangesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, tab, worktree, reloadTick]);

  useEffect(() => {
    if (tab !== "files" || openFile) return;
    if (!client) {
      setDirError("Connect to a workspace to browse files.");
      setEntries([]);
      setDirLoading(false);
      return;
    }
    let cancelled = false;
    setDirLoading(true);
    setDirError(null);
    void loadWorkspaceDirectory(client, currentDir)
      .then((listed) => {
        if (!cancelled) setEntries(listed);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setEntries([]);
          setDirError(cause instanceof Error ? cause.message : "Could not list workspace files.");
        }
      })
      .finally(() => {
        if (!cancelled) setDirLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, tab, currentDir, openFile, reloadTick]);

  const handleOpenEntry = useCallback(
    (entry: RemoteDirEntry) => {
      if (entry.kind === "directory") {
        setCurrentDir(entry.path);
        setFileError(null);
        return;
      }
      if (!client) return;
      setFileLoading(true);
      setFileError(null);
      void loadWorkspaceFileRows(client, entry.path)
        .then(({ file, rows, language }) => {
          setOpenFile({ path: file.path, rows, language, binary: file.binary });
        })
        .catch((cause: unknown) => {
          setFileError(cause instanceof Error ? cause.message : "Could not read file.");
        })
        .finally(() => {
          setFileLoading(false);
        });
    },
    [client],
  );

  const navigateUp = useCallback(() => {
    if (!currentDir) return;
    const parts = currentDir.split("/").filter(Boolean);
    parts.pop();
    setCurrentDir(parts.join("/"));
  }, [currentDir]);

  return (
    <View style={[styles.container, { backgroundColor: palette.page, paddingTop: insets.top + 8, paddingBottom: insets.bottom }]}>
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <View style={styles.headerTitles}>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
            {title ? `Changes · ${title}` : "Changes / Files"}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh changes"
            onPress={() => setReloadTick((n) => n + 1)}
            style={[styles.iconButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <RefreshCw size={16} color={palette.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close changes"
            onPress={onClose}
            style={[styles.iconButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>
      </View>

      <View style={[styles.tabBar, { borderBottomColor: palette.border, backgroundColor: palette.card }]}>
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="Changes"
          accessibilityState={{ selected: tab === "changes" }}
          onPress={() => setTab("changes")}
          style={[
            styles.tabPill,
            tab === "changes"
              ? { backgroundColor: palette.selected, borderColor: palette.border }
              : undefined,
          ]}
        >
          <Text style={[styles.tabText, { color: tab === "changes" ? palette.ink : palette.muted }]}>
            Changes{changedFiles.length > 0 ? ` (${changedFiles.length})` : ""}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="Files"
          accessibilityState={{ selected: tab === "files" }}
          onPress={() => setTab("files")}
          style={[
            styles.tabPill,
            tab === "files"
              ? { backgroundColor: palette.selected, borderColor: palette.border }
              : undefined,
          ]}
        >
          <Text style={[styles.tabText, { color: tab === "files" ? palette.ink : palette.muted }]}>
            Files
          </Text>
        </Pressable>
      </View>

      {tab === "changes" ? (
        changesLoading ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.muted }]}>Loading changes…</Text>
          </View>
        ) : changesError ? (
          <View style={styles.stateBox}>
            <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
              {changesError}
            </Text>
          </View>
        ) : changedFiles.length === 0 ? (
          <View style={styles.stateBox}>
            <Text style={[styles.stateText, { color: palette.muted }]}>No uncommitted changes.</Text>
          </View>
        ) : (
          <DiffViewer
            files={changedFiles}
            git={git ?? undefined}
            baseRef={headRef}
            headRef={null}
          />
        )
      ) : openFile ? (
        <View style={styles.body}>
          <View style={[styles.subBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to files"
              onPress={() => setOpenFile(null)}
              style={styles.backRow}
            >
              <ChevronLeft size={16} color={palette.ink} />
              <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.ink }]}>
                {openFile.path}
              </Text>
            </Pressable>
          </View>
          {openFile.binary ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>Binary file cannot be previewed.</Text>
            </View>
          ) : (
            <CodeView
              rows={openFile.rows}
              language={openFile.language}
              accessibilityLabel={`File ${openFile.path}`}
            />
          )}
        </View>
      ) : (
        <View style={styles.body}>
          {currentDir ? (
            <View style={[styles.subBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Up one folder"
                onPress={navigateUp}
                style={styles.backRow}
              >
                <ChevronLeft size={16} color={palette.ink} />
                <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.ink }]}>
                  {currentDir}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {fileError ? (
            <View style={styles.stateBox}>
              <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
                {fileError}
              </Text>
            </View>
          ) : null}
          {dirLoading || fileLoading ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>
                {fileLoading ? "Loading file…" : "Loading files…"}
              </Text>
            </View>
          ) : dirError ? (
            <View style={styles.stateBox}>
              <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
                {dirError}
              </Text>
            </View>
          ) : entries.length === 0 ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>This folder is empty.</Text>
            </View>
          ) : (
            <ScrollView accessibilityLabel="Workspace files" style={styles.body}>
              {entries.map((entry) => (
                <Pressable
                  key={entry.path}
                  accessibilityRole="button"
                  accessibilityLabel={entry.kind === "directory" ? `Open folder ${entry.name}` : `Open file ${entry.path}`}
                  onPress={() => handleOpenEntry(entry)}
                  style={[styles.entryRow, { borderBottomColor: palette.border }]}
                >
                  {entry.kind === "directory" ? (
                    <Folder size={16} color={palette.muted} />
                  ) : (
                    <FileCode2 size={16} color={palette.muted} />
                  )}
                  <Text numberOfLines={1} style={[styles.entryName, { color: palette.ink }]}>
                    {entry.kind === "directory" ? `${entry.name}/` : entry.name}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitles: { flex: 1, minWidth: 0 },
  title: { fontSize: 16, fontWeight: "600" },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  iconButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  tabBar: {
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  tabText: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  body: { flex: 1 },
  subBar: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  pathLabel: { flex: 1, fontSize: 13, fontWeight: "600", fontFamily: MONO_FONT },
  entryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  entryName: { flex: 1, fontSize: 14, fontFamily: MONO_FONT },
  stateBox: { padding: 24, alignItems: "center" },
  stateText: { fontSize: 14 },
});
