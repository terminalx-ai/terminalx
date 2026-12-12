import { lazy, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertTriangle, FileImage, Play, RefreshCw, X } from "lucide-react-native";
import type { MediaPreviewEntry, MediaPreviewLoader } from "@mobile/data/use-transcript-tools";
import { mediaLinkPath } from "@mobile/data/media-path";
import { MediaLinkContext } from "../mediaLink";
import { useTheme } from "@mobile/ui/theme";

export interface MediaPreviewRowProps {
  paths: readonly string[];
  loader: MediaPreviewLoader;
}

const VideoPreview = lazy(() => import("./VideoPreview"));

/** One viewer per conversation so a virtualized row can scroll away without closing it. */
export function MediaPreviewProvider({ children, loader }: { children: ReactNode; loader: MediaPreviewLoader }) {
  const insets = useSafeAreaInsets();
  const [path, setPath] = useState<string | null>(null);
  const { load, supported } = loader;
  useEffect(() => {
    if (path && supported) void load(path);
  }, [load, path, supported]);
  const entry = path && supported ? loader.get(path) : null;
  const close = () => setPath(null);
  return <MediaLinkContext.Provider value={supported ? setPath : null}>
    {children}
    {path && entry ? (
      <Modal visible animationType="fade" onRequestClose={close}>
        <View style={[styles.lightbox, { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 16 }]}>
          <View style={styles.lightboxBar}>
            <View style={styles.flex}>
              <Text numberOfLines={1} style={styles.lightboxTitle}>{path.split("/").pop()}</Text>
              {entry.status === "loaded" && <Text style={styles.lightboxMeta}>{formatBytes(entry.sizeBytes)}</Text>}
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close media preview" hitSlop={10} onPress={close} style={styles.closeBtn}>
              <X size={20} color="#ffffff" />
            </Pressable>
          </View>
          <View style={styles.content}>
            <MediaContent key={path} entry={entry} retry={() => void load(path, { force: true })} />
          </View>
        </View>
      </Modal>
    ) : null}
  </MediaLinkContext.Provider>;
}

function MediaContent({ entry, retry }: { entry: MediaPreviewEntry; retry: () => void }) {
  const [broken, setBroken] = useState(false);
  if ("message" in entry) {
    return <>
      <Text style={styles.lightboxTitle}>{entry.message}</Text>
      {entry.status === "error" && <Pressable accessibilityRole="button" onPress={retry}>
        <Text style={styles.lightboxTitle}>Retry</Text>
      </Pressable>}
    </>;
  }
  const spinner = <ActivityIndicator color="white" accessibilityLabel="Loading preview" />;
  if (entry.status !== "loaded") return spinner;
  if (entry.mediaType.startsWith("video/")) {
    return <Suspense fallback={spinner}><VideoPreview uri={entry.uri} mediaType={entry.mediaType} /></Suspense>;
  }
  if (broken) return <Text style={styles.lightboxTitle}>This device couldn’t display the image.</Text>;
  return (
    <ScrollView maximumZoomScale={5} centerContent style={styles.lightboxImage} contentContainerStyle={styles.flex}>
      <Image source={{ uri: entry.uri }} onError={() => setBroken(true)} resizeMode="contain" style={styles.lightboxImage} />
    </ScrollView>
  );
}

/** Tool results show image thumbnails. A video opens its native player on tap. */
export function MediaPreviewRow({ paths, loader }: MediaPreviewRowProps) {
  const { palette } = useTheme();
  const preview = useContext(MediaLinkContext);
  const { supported, load } = loader;
  useEffect(() => {
    if (!supported) return;
    for (const path of paths) {
      void load(mediaLinkPath(path) ?? path);
    }
  }, [paths, supported, load]);

  return (
    <View testID="media-preview-row" style={styles.wrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
        {paths.map((raw) => {
          const path = mediaLinkPath(raw) ?? raw;
          const entry = loader.get(path);
          const fileName = path.split(/[\\/]/).pop() || path;
          const ext = fileName.includes(".") ? fileName.split(".").pop()!.toUpperCase().slice(0, 5) : "IMG";

          if (entry.status === "loaded") {
            const sizeLabel = formatBytes(entry.sizeBytes);
            return (
              <Pressable
                key={raw}
                accessibilityRole="button"
                accessibilityLabel={`Preview ${fileName} (${sizeLabel})`}
                onPress={() => preview?.(path)}
                style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                {entry.mediaType.startsWith("video/") ? (
                  <View style={[styles.thumb, styles.play, { backgroundColor: palette.raised }]}><Play color={palette.accent} size={28} /></View>
                ) : <Image source={{ uri: entry.uri }} accessibilityLabel={fileName} style={[styles.thumb, { backgroundColor: palette.raised }]} />}
                <View style={styles.cardFoot}>
                  <View style={[styles.extBadge, { backgroundColor: palette.raised }]}>
                    <Text style={[styles.extText, { color: palette.accent }]}>{ext}</Text>
                  </View>
                  <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                </View>
                <Text style={[styles.sizeText, { color: palette.faint }]}>{sizeLabel}</Text>
              </Pressable>
            );
          }

          if (entry.status === "oversized") {
            return (
              <View
                key={raw}
                testID={`media-oversized-${fileName}`}
                style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: `${palette.warning}55` }]}
              >
                <AlertTriangle size={20} color={palette.warning} />
                <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                <Text numberOfLines={3} style={[styles.fallbackMsg, { color: palette.warning }]}>
                  {entry.message || "Too large for mobile preview. View on your computer."}
                </Text>
              </View>
            );
          }

          if (entry.status === "forbidden") {
            return (
              <View
                key={raw}
                style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <FileImage size={18} color={palette.muted} />
                <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                <Text numberOfLines={3} style={[styles.fallbackMsg, { color: palette.muted }]}>{entry.message}</Text>
              </View>
            );
          }

          if (entry.status === "error") {
            return (
              <Pressable
                key={raw}
                accessibilityRole="button"
                accessibilityLabel={`Retry preview for ${fileName}`}
                onPress={() => void loader.load(path, { force: true })}
                style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <RefreshCw size={18} color={palette.muted} />
                <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                <Text numberOfLines={2} style={[styles.fallbackMsg, { color: palette.danger }]}>
                  {entry.message} · Tap to retry
                </Text>
              </Pressable>
            );
          }

          return (
            <View
              key={raw}
              style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <FileImage size={18} color={palette.faint} />
              <Text numberOfLines={1} style={[styles.fileName, { color: palette.muted }]}>{fileName}</Text>
              <Text style={[styles.fallbackMsg, { color: palette.faint }]}>Loading preview…</Text>
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  wrap: { paddingVertical: 4 },
  row: { gap: 10 },
  card: { width: 148, borderRadius: 13, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", padding: 7, gap: 5 },
  play: { alignItems: "center", justifyContent: "center" },
  thumb: { width: "100%", height: 96, borderRadius: 8 },
  cardFoot: { flexDirection: "row", alignItems: "center", gap: 5 },
  extBadge: { borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 },
  extText: { fontSize: 10, fontWeight: "700" },
  fileName: { flex: 1, fontSize: 12, fontWeight: "600" },
  sizeText: { fontSize: 11 },
  fallbackCard: { minHeight: 118, justifyContent: "center", alignItems: "flex-start", padding: 10, gap: 6 },
  fallbackMsg: { fontSize: 11, lineHeight: 15 },
  content: { flex: 1, justifyContent: "center", alignItems: "center", gap: 20 },
  lightbox: { flex: 1, backgroundColor: "#080808", paddingHorizontal: 16, gap: 12 },
  lightboxBar: { flexDirection: "row", alignItems: "center", gap: 12 },
  lightboxTitle: { color: "#ffffff", fontSize: 15, fontWeight: "600" },
  lightboxMeta: { color: "rgba(255,255,255,0.65)", fontSize: 12 },
  closeBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: "rgba(255,255,255,0.16)", alignItems: "center", justifyContent: "center" },
  lightboxImage: { flex: 1, width: "100%" },
  flex: { flex: 1 },
});
