import { useCallback, useEffect, useState } from "react";
import {
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import * as WebBrowser from "expo-web-browser";
import {
  Camera,
  Check,
  Copy,
  ExternalLink,
  Eye,
  Globe,
  Monitor,
  RefreshCw,
  Smartphone,
  X,
} from "lucide-react-native";
import type {
  ForwardedPortInfo,
  ForwardedPortSource,
  VisualSnapshotSource,
} from "@mobile/data/host-api";
import {
  isOpenablePreviewUrl,
  usePreviewsSnapshots,
  type PreviewsSnapshotsApi,
} from "@mobile/data/use-stats-previews";
import { Button, Card, EmptyState } from "@mobile/ui/primitives";
import { Spinner } from "@mobile/ui/Spinner";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import { useTheme } from "@mobile/ui/theme";

export interface PreviewsSnapshotsSheetProps {
  visible: boolean;
  hostApi: PreviewsSnapshotsApi | null;
  sessionId?: string | null;
  sessionTitle?: string | null;
  hostName?: string | null;
  onClose(): void;
}

type ActiveTab = "ports" | "snapshot";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function sourceBadgeLabel(source: ForwardedPortSource): string {
  switch (source) {
    case "preview_url":
      return "Cloud URL";
    case "remote_proxy":
      return "Proxy";
    case "workspace_block":
      return "Workspace";
    case "listening":
      return "Local port";
  }
}

function snapshotSourceLabel(source: "auto" | VisualSnapshotSource): string {
  switch (source) {
    case "auto":
      return "Auto";
    case "browser":
      return "Browser";
    case "simulator":
      return "iOS Simulator";
    case "local_vm":
      return "Local VM";
  }
}

function sanitizeProcessName(name: string | null): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  return trimmed.includes("/") || trimmed.includes("\\")
    ? trimmed.split(/[/\\]/).filter(Boolean).pop() ?? null
    : trimmed;
}

/**
 * PRO-643 Preview URLs / Forwarded Ports & Remote Visual Snapshot Sheet
 * (Superdesign 43.03).
 *
 * Self-contained modal ready to be mounted inside a session screen:
 * - Ports & Preview URLs with allowlisted `http:`/`https:` Open in Browser & Copy URL
 * - Read-only Remote Visual Snapshot viewer for Built-in Browser, iOS Simulator, and Local VM
 *   with manual Refresh and target selection
 */
export function PreviewsSnapshotsSheet({
  visible,
  hostApi,
  sessionId = null,
  sessionTitle = null,
  hostName = null,
  onClose,
}: PreviewsSnapshotsSheetProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [activeTab, setActiveTab] = useState<ActiveTab>("ports");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);

  const data = usePreviewsSnapshots({
    api: visible ? hostApi : null,
    sessionId,
    autoLoad: visible,
  });

  useEffect(() => {
    if (!visible) {
      setCopiedId(null);
      setOpenError(null);
    }
  }, [visible]);

  const handleOpenUrl = useCallback(async (port: ForwardedPortInfo) => {
    setOpenError(null);
    if (!isOpenablePreviewUrl(port.url)) {
      setOpenError("Only HTTP and HTTPS preview URLs can be opened in the browser.");
      return;
    }
    try {
      await WebBrowser.openBrowserAsync(port.url);
    } catch {
      try {
        await Linking.openURL(port.url);
      } catch {
        setOpenError("Could not open this preview URL.");
      }
    }
  }, []);

  const handleCopyUrl = useCallback(async (port: ForwardedPortInfo) => {
    setOpenError(null);
    try {
      await Clipboard.setStringAsync(port.url);
      setCopiedId(port.id);
    } catch {
      setOpenError("Could not copy URL to clipboard.");
    }
  }, []);

  const accentSoft = paletteTint(palette.accent, "24") ?? palette.raised;
  const successSoft = paletteTint(palette.success, "24") ?? palette.raised;
  const infoSoft = paletteTint(palette.info, "24") ?? palette.raised;

  const subtitle = [sessionTitle, hostName].filter(Boolean).join(" · ");

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        testID="previews-snapshots-sheet"
        style={[
          styles.sheet,
          {
            backgroundColor: palette.page,
            paddingTop: (Platform.OS === "android" ? insets.top : 0) + 18,
          },
        ]}
      >
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerCopy}>
            <Text accessibilityRole="header" style={[styles.title, { color: palette.ink }]}>
              Previews & visual
            </Text>
            {subtitle ? (
              <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                {subtitle}
              </Text>
            ) : null}
          </View>
          <View style={styles.headerActions}>
            <Pressable
              testID="previews-refresh"
              accessibilityRole="button"
              accessibilityLabel="Refresh previews and snapshot"
              disabled={data.loading}
              onPress={() => {
                void (activeTab === "ports" ? data.refreshPorts() : data.refreshSnapshot());
              }}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: palette.raised, opacity: pressed || data.loading ? 0.6 : 1 },
              ]}
            >
              {data.loading ? (
                <Spinner size={15} color={palette.muted} />
              ) : (
                <RefreshCw size={16} color={palette.ink} />
              )}
            </Pressable>
            <Pressable
              testID="previews-close"
              accessibilityRole="button"
              accessibilityLabel="Close previews"
              onPress={onClose}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: palette.raised, opacity: pressed ? 0.7 : 1 },
              ]}
            >
              <X size={18} color={palette.ink} />
            </Pressable>
          </View>
        </View>

        {/* Segmented Tabs */}
        <View style={[styles.segment, { backgroundColor: palette.raised }]}>
          <Pressable
            testID="previews-tab-ports"
            accessibilityRole="button"
            accessibilityState={{ selected: activeTab === "ports" }}
            onPress={() => setActiveTab("ports")}
            style={[
              styles.segmentItem,
              activeTab === "ports" && { backgroundColor: palette.card },
            ]}
          >
            <Globe
              size={15}
              color={activeTab === "ports" ? palette.ink : palette.muted}
            />
            <Text
              style={[
                styles.segmentLabel,
                { color: activeTab === "ports" ? palette.ink : palette.muted },
              ]}
            >
              Ports & URLs
            </Text>
            <View style={[styles.countBadge, { backgroundColor: palette.selected }]}>
              <Text style={[styles.countBadgeText, styles.tabular, { color: palette.ink }]}>
                {data.ports.length}
              </Text>
            </View>
          </Pressable>
          <Pressable
            testID="previews-tab-snapshot"
            accessibilityRole="button"
            accessibilityState={{ selected: activeTab === "snapshot" }}
            onPress={() => setActiveTab("snapshot")}
            style={[
              styles.segmentItem,
              activeTab === "snapshot" && { backgroundColor: palette.card },
            ]}
          >
            <Camera
              size={15}
              color={activeTab === "snapshot" ? palette.ink : palette.muted}
            />
            <Text
              style={[
                styles.segmentLabel,
                { color: activeTab === "snapshot" ? palette.ink : palette.muted },
              ]}
            >
              Visual snapshot
            </Text>
          </Pressable>
        </View>

        <ScrollView
          style={styles.flex}
          contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 24 }]}
        >
          {data.supported === false ? (
            <EmptyState
              title="Previews unavailable"
              detail={data.unavailableMessage ?? "Update TerminalX on this computer."}
              icon={(color) => <Globe size={28} color={color} />}
            />
          ) : (
            <>
              {data.error || openError ? (
                <Card
                  testID="previews-error"
                  style={[
                    styles.errorCard,
                    { borderColor: paletteTint(palette.danger, "66") ?? palette.border },
                  ]}
                >
                  <Text style={[styles.errorText, { color: palette.danger }]}>
                    {openError ?? data.error}
                  </Text>
                </Card>
              ) : null}

              {activeTab === "ports" ? (
                data.loadingPorts && data.ports.length === 0 ? (
                  <Card style={styles.loadingCard}>
                    <Spinner size={18} color={palette.accent} />
                    <Text style={[styles.subtitle, { color: palette.muted }]}>
                      Checking active preview URLs and forwarded ports…
                    </Text>
                  </Card>
                ) : data.ports.length === 0 ? (
                  <EmptyState
                    title="No forwarded ports yet"
                    detail="Start a dev server or preview tunnel in this session, then tap Refresh."
                    icon={(color) => <Globe size={26} color={color} />}
                  />
                ) : (
                  <Card testID="previews-ports-list">
                    {data.ports.map((port, index) => {
                      const openable = isOpenablePreviewUrl(port.url);
                      const copied = copiedId === port.id;
                      const proc = sanitizeProcessName(port.processName);
                      const isCloud = port.source === "preview_url";
                      return (
                        <View
                          key={port.id}
                          testID={`preview-port-${port.id}`}
                          style={[
                            styles.portRow,
                            index > 0 && {
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: palette.border,
                            },
                          ]}
                        >
                          <View style={styles.portTop}>
                            <View style={styles.portCopy}>
                              <View style={styles.portTitleRow}>
                                <Text
                                  numberOfLines={1}
                                  style={[styles.portTitle, { color: palette.ink }]}
                                >
                                  {port.label}
                                </Text>
                                <View
                                  style={[
                                    styles.pill,
                                    {
                                      backgroundColor: isCloud
                                        ? accentSoft
                                        : openable
                                          ? successSoft
                                          : palette.raised,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.pillText,
                                      {
                                        color: isCloud
                                          ? palette.accent
                                          : openable
                                            ? palette.success
                                            : palette.muted,
                                      },
                                    ]}
                                  >
                                    {openable ? sourceBadgeLabel(port.source) : port.protocol.toUpperCase()}
                                  </Text>
                                </View>
                              </View>
                              <Text
                                numberOfLines={1}
                                selectable
                                style={[styles.portUrl, { color: palette.muted }]}
                              >
                                {port.url}
                              </Text>
                              {proc ? (
                                <Text
                                  numberOfLines={1}
                                  style={[styles.portMeta, { color: palette.faint }]}
                                >
                                  {`${proc} · ${port.state}`}
                                </Text>
                              ) : null}
                            </View>
                            <View style={[styles.portTag, { backgroundColor: palette.raised }]}>
                              <Text
                                style={[
                                  styles.portTagText,
                                  styles.tabular,
                                  { color: palette.muted },
                                ]}
                              >
                                {`:${port.port}`}
                              </Text>
                            </View>
                          </View>

                          <View style={styles.portActions}>
                            {openable ? (
                              <Button
                                testID={`preview-port-open-${port.id}`}
                                label="Open in Browser"
                                kind={isCloud ? "primary" : "secondary"}
                                size="small"
                                style={styles.flex}
                                icon={(color) => <ExternalLink size={14} color={color} />}
                                onPress={() => {
                                  void handleOpenUrl(port);
                                }}
                              />
                            ) : null}
                            <Button
                              testID={`preview-port-copy-${port.id}`}
                              label={copied ? "Copied URL" : "Copy URL"}
                              kind="secondary"
                              size="small"
                              style={openable ? styles.flex : undefined}
                              icon={(color) =>
                                copied ? (
                                  <Check size={14} color={palette.success} />
                                ) : (
                                  <Copy size={14} color={color} />
                                )
                              }
                              onPress={() => {
                                void handleCopyUrl(port);
                              }}
                            />
                          </View>
                        </View>
                      );
                    })}
                  </Card>
                )
              ) : (
                /* Visual Snapshot Tab */
                <View testID="previews-snapshot-panel" style={styles.snapshotPanel}>
                  <View style={styles.snapshotTopBar}>
                    <View style={styles.snapshotTitleRow}>
                      <Eye size={15} color={palette.info} />
                      <Text style={[styles.snapshotHeading, { color: palette.ink }]}>
                        Remote visual snapshot
                      </Text>
                      <View style={[styles.pill, { backgroundColor: infoSoft }]}>
                        <Text style={[styles.pillText, { color: palette.info }]}>Read-only</Text>
                      </View>
                    </View>
                    <Button
                      testID="snapshot-manual-refresh"
                      label={data.loadingSnapshot ? "Capturing…" : "Refresh"}
                      kind="secondary"
                      size="small"
                      disabled={data.loadingSnapshot}
                      icon={(color) => <RefreshCw size={13} color={color} />}
                      onPress={() => {
                        void data.refreshSnapshot();
                      }}
                    />
                  </View>

                  {/* Source selector */}
                  <View style={styles.sourceRow}>
                    {(["auto", "browser", "simulator", "local_vm"] as const).map((src) => {
                      const selected = data.selectedSource === src;
                      return (
                        <Pressable
                          key={src}
                          testID={`snapshot-source-${src}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => {
                            void data.selectSource(src);
                          }}
                          style={({ pressed }) => [
                            styles.sourceChip,
                            {
                              backgroundColor: selected ? palette.selected : palette.raised,
                              borderColor: selected ? palette.accent : palette.border,
                              opacity: pressed ? 0.72 : 1,
                            },
                          ]}
                        >
                          {src === "browser" ? (
                            <Globe size={13} color={selected ? palette.ink : palette.muted} />
                          ) : src === "simulator" ? (
                            <Smartphone size={13} color={selected ? palette.ink : palette.muted} />
                          ) : src === "local_vm" ? (
                            <Monitor size={13} color={selected ? palette.ink : palette.muted} />
                          ) : null}
                          <Text
                            style={[
                              styles.sourceChipText,
                              { color: selected ? palette.ink : palette.muted },
                            ]}
                          >
                            {snapshotSourceLabel(src)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {/* Available targets selector */}
                  {data.availableTargets.length > 1 ? (
                    <View style={styles.sourceRow}>
                      {data.availableTargets.map((target) => {
                        const selected =
                          data.snapshot?.targetId === target.targetId ||
                          data.selectedTargetId === target.targetId;
                        return (
                          <Pressable
                            key={`${target.source}:${target.targetId}`}
                            testID={`snapshot-target-${target.targetId}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => {
                              void data.selectSource(target.source, target.targetId);
                            }}
                            style={({ pressed }) => [
                              styles.targetChip,
                              {
                                backgroundColor: selected ? accentSoft : palette.card,
                                borderColor: selected ? palette.accent : palette.border,
                                opacity: pressed ? 0.75 : 1,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.sourceChipText,
                                { color: selected ? palette.accent : palette.ink },
                              ]}
                            >
                              {target.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}

                  {/* Snapshot Frame */}
                  {data.loadingSnapshot && !data.snapshot ? (
                    <Card style={styles.loadingCard}>
                      <Spinner size={18} color={palette.accent} />
                      <Text style={[styles.subtitle, { color: palette.muted }]}>
                        Capturing compressed read-only frame…
                      </Text>
                    </Card>
                  ) : data.snapshotDataUri && data.snapshot ? (
                    <Card testID="snapshot-frame-card" style={styles.frameCard}>
                      <View
                        style={[
                          styles.frameChrome,
                          {
                            backgroundColor: palette.raised,
                            borderBottomColor: palette.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.frameLabel, { color: palette.ink }]}
                        >
                          {data.snapshot.label ??
                            (data.snapshot.source
                              ? snapshotSourceLabel(data.snapshot.source)
                              : "Visual frame")}
                        </Text>
                        <Text style={[styles.frameMeta, styles.tabular, { color: palette.muted }]}>
                          {formatBytes(data.snapshot.sizeBytes)}
                        </Text>
                      </View>
                      <Image
                        testID="snapshot-image"
                        accessibilityLabel={`Remote visual snapshot: ${data.snapshot.label ?? "active frame"}`}
                        source={{ uri: data.snapshotDataUri }}
                        resizeMode="contain"
                        style={[
                          styles.snapshotImage,
                          { backgroundColor: palette.terminal },
                        ]}
                      />
                      <View style={styles.frameFooter}>
                        <Text style={[styles.frameMeta, styles.tabular, { color: palette.muted }]}>
                          {[
                            data.snapshot.width && data.snapshot.height
                              ? `${data.snapshot.width} × ${data.snapshot.height}`
                              : null,
                            data.snapshot.mimeType === "image/png" ? "PNG" : "JPEG",
                            data.snapshot.capturedAt ? `Captured ${data.snapshot.capturedAt}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </View>
                    </Card>
                  ) : data.snapshot?.truncated ? (
                    <Card testID="snapshot-truncated-card" style={styles.emptyFrameCard}>
                      <Text style={[styles.portTitle, { color: palette.ink }]}>
                        Frame exceeded inline Relay limit
                      </Text>
                      <Text style={[styles.subtitle, { color: palette.muted }]}>
                        {`This snapshot (${formatBytes(data.snapshot.sizeBytes)}) is larger than the ${formatBytes(data.snapshot.inlineLimitBytes)} mobile limit.`}
                      </Text>
                    </Card>
                  ) : (
                    <EmptyState
                      title="No visual frame available"
                      detail={
                        data.snapshot?.reason ??
                        "Open the Built-in Browser, iOS Simulator, or Local VM on your host, then tap Refresh."
                      }
                      icon={(color) => <Camera size={26} color={color} />}
                    />
                  )}

                  <Text style={[styles.note, { color: palette.muted }]}>
                    Snapshots are compressed read-only frames under the 1 MiB Relay limit.
                    Interactive browser and VM control stays on desktop.
                  </Text>
                </View>
              )}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  sheet: { flex: 1, paddingHorizontal: 16, gap: 12 },
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
  },
  headerCopy: { flex: 1, minWidth: 0, gap: 3 },
  title: { fontSize: 22, fontWeight: "700", letterSpacing: -0.3 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  segment: { flexDirection: "row", padding: 3, borderRadius: 11 },
  segmentItem: {
    flex: 1,
    minHeight: 40,
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 8,
  },
  segmentLabel: { fontSize: 13, fontWeight: "600" },
  countBadge: { borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1 },
  countBadgeText: { fontSize: 11, fontWeight: "700" },
  body: { gap: 12, paddingTop: 4 },
  errorCard: { padding: 12 },
  errorText: { fontSize: 13, lineHeight: 18 },
  loadingCard: {
    padding: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  portRow: { padding: 14, gap: 10 },
  portTop: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  portCopy: { flex: 1, minWidth: 0, gap: 3 },
  portTitleRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  portTitle: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  portUrl: { fontFamily: MONO, fontSize: 12, lineHeight: 17 },
  portMeta: { fontSize: 12 },
  portTag: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  portTagText: { fontFamily: MONO, fontSize: 12, fontWeight: "600" },
  portActions: { flexDirection: "row", gap: 8 },
  pill: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 2 },
  pillText: { fontSize: 11, fontWeight: "600" },
  snapshotPanel: { gap: 12 },
  snapshotTopBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  snapshotTitleRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  snapshotHeading: { fontSize: 15, fontWeight: "600" },
  sourceRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  sourceChip: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  targetChip: {
    minHeight: 32,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sourceChipText: { fontSize: 12, fontWeight: "600" },
  frameCard: { overflow: "hidden" },
  frameChrome: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  frameLabel: { fontFamily: MONO, fontSize: 12, fontWeight: "600", flex: 1 },
  frameMeta: { fontSize: 12 },
  snapshotImage: { width: "100%", height: 240 },
  frameFooter: { paddingHorizontal: 12, paddingVertical: 8 },
  emptyFrameCard: { padding: 16, gap: 6 },
  note: { fontSize: 12, lineHeight: 18, paddingHorizontal: 4 },
  tabular: { fontVariant: ["tabular-nums"] },
});
