import { useEffect, useState } from "react";
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertTriangle, FileImage, RefreshCw, X } from "lucide-react-native";
import type { MediaPreviewLoader } from "@mobile/data/use-transcript-tools";
import { useTheme } from "@mobile/ui/theme";

export interface MediaPreviewRowProps {
  paths: readonly string[];
  loader: MediaPreviewLoader;
}

/**
 * Inline host media thumbnails for agent-generated media files (`session.mediaPreview`,
 * PRO-631 `31.03`), with lazy loading, full-screen tap zoom, and oversized (> 5 MB)
 * or forbidden path fallbacks.
 */
export function MediaPreviewRow({ paths, loader }: MediaPreviewRowProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const [expanded, setExpanded] = useState<{ uri: string; name: string; meta: string } | null>(null);

  const { supported, load } = loader;
  useEffect(() => {
    if (!supported) return;
    for (const path of paths) {
      void load(path);
    }
  }, [paths, supported, load]);

  return (
    <View testID="media-preview-row" style={styles.wrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
        {paths.map((path) => {
          const entry = loader.get(path);
          const fileName = path.split(/[\\/]/).pop() || path;
          const ext = fileName.includes(".") ? fileName.split(".").pop()!.toUpperCase().slice(0, 5) : "IMG";

          if (entry.status === "loaded") {
            const sizeLabel = formatBytes(entry.sizeBytes);
            return (
              <Pressable
                key={path}
                accessibilityRole="button"
                accessibilityLabel={`Preview ${fileName} (${sizeLabel})`}
                onPress={() => setExpanded({ uri: entry.uri, name: fileName, meta: `${ext} · ${sizeLabel}` })}
                style={[styles.card, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Image source={{ uri: entry.uri }} accessibilityLabel={fileName} style={[styles.thumb, { backgroundColor: palette.raised }]} />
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
                key={path}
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
                key={path}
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
                key={path}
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
              key={path}
              style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <FileImage size={18} color={palette.faint} />
              <Text numberOfLines={1} style={[styles.fileName, { color: palette.muted }]}>{fileName}</Text>
              <Text style={[styles.fallbackMsg, { color: palette.faint }]}>Loading preview…</Text>
            </View>
          );
        })}
      </ScrollView>

      {expanded ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setExpanded(null)}>
          <View style={[styles.lightbox, { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 16 }]}>
            <View style={styles.lightboxBar}>
              <View style={styles.flex}>
                <Text numberOfLines={1} style={styles.lightboxTitle}>{expanded.name}</Text>
                <Text style={styles.lightboxMeta}>{expanded.meta}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close image preview"
                hitSlop={10}
                onPress={() => setExpanded(null)}
                style={styles.closeBtn}
              >
                <X size={20} color="#ffffff" />
              </Pressable>
            </View>
            <Image source={{ uri: expanded.uri }} resizeMode="contain" style={styles.lightboxImage} />
          </View>
        </Modal>
      ) : null}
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
  thumb: { width: "100%", height: 96, borderRadius: 8 },
  cardFoot: { flexDirection: "row", alignItems: "center", gap: 5 },
  extBadge: { borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 },
  extText: { fontSize: 10, fontWeight: "700" },
  fileName: { flex: 1, fontSize: 12, fontWeight: "600" },
  sizeText: { fontSize: 11 },
  fallbackCard: { minHeight: 118, justifyContent: "center", alignItems: "flex-start", padding: 10, gap: 6 },
  fallbackMsg: { fontSize: 11, lineHeight: 15 },
  lightbox: { flex: 1, backgroundColor: "rgba(0,0,0,0.92)", paddingHorizontal: 16, gap: 12 },
  lightboxBar: { flexDirection: "row", alignItems: "center", gap: 12 },
  lightboxTitle: { color: "#ffffff", fontSize: 15, fontWeight: "600" },
  lightboxMeta: { color: "rgba(255,255,255,0.65)", fontSize: 12 },
  closeBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: "rgba(255,255,255,0.16)", alignItems: "center", justifyContent: "center" },
  lightboxImage: { flex: 1, width: "100%" },
  flex: { flex: 1 },
});
