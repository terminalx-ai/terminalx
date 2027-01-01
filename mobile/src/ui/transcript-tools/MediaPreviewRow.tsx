import { typography } from "@mobile/ui/typography";
import NativeDocumentActions from "./NativeDocumentActions";
import { Buffer } from "buffer";
import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Modal, Platform, Pressable, ScrollView, Share, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import {
  AlertTriangle,
  Check,
  Copy,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  Play,
  RefreshCw,
  Share2,
  X,
} from "lucide-react-native";
import type { MediaPreviewEntry, MediaPreviewLoader } from "@mobile/data/use-transcript-tools";
import { audioMediaTypeForExtension, baseMediaType } from "@mobile/data/media-types";
import { attachmentLinkPath, type AttachmentMediaKind } from "@mobile/data/media-path";
import { Markdown } from "../Markdown";
import { MediaLinkContext } from "../mediaLink";
import { Button } from "../primitives";
import { useTheme } from "@mobile/ui/theme";

export interface MediaPreviewRowProps {
  paths: readonly string[];
  loader: MediaPreviewLoader;
}

const VideoPreview = lazy(() => import("./VideoPreview"));
const VideoThumbnail = lazy(() => import("./VideoThumbnail"));

function fileBaseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return "";
  return fileName.slice(dot + 1).toLowerCase();
}

function classifyMediaEntry(path: string, mediaType?: string): AttachmentMediaKind {
  const mime = mediaType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return "image";
  if (mime) return "document";
  return attachmentLinkPath(path)?.kind ?? "image";
}

function isPlaybackMedia(path: string, mediaType: string): boolean {
  const mime = baseMediaType(mediaType);
  return mime.startsWith("audio/") || classifyMediaEntry(path, mime) === "video";
}

function isTextDocument(mediaType: string, ext: string): boolean {
  const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mime === "text/markdown"
    || mime === "text/plain"
    || mime === "text/html"
    || mime === "text/csv"
    || mime === "application/json"
    || mime === "image/svg+xml"
  ) {
    return true;
  }
  return ["md", "markdown", "txt", "html", "htm", "json", "csv", "svg"].includes(ext);
}

function isMarkdownDocument(mediaType: string, ext: string): boolean {
  const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mime === "text/markdown" || ext === "md" || ext === "markdown";
}

// The kind of a file is a word: colour only says how something is doing.
function documentKindStyle(ext: string, mediaType: string) {
  const mime = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("audio/") || (!mime && audioMediaTypeForExtension(ext))) {
    return { label: ext ? ext.toUpperCase().slice(0, 5) : "AUDIO", icon: Play, description: "Audio", audio: true };
  }
  if (mime === "application/pdf" || ext === "pdf") {
    return { label: "PDF", icon: FileText, description: "PDF document" };
  }
  if (mime === "text/markdown" || ext === "md" || ext === "markdown") {
    return { label: "MD", icon: FileText, description: "Markdown document" };
  }
  if (mime === "text/html" || ext === "html" || ext === "htm") {
    return { label: "HTML", icon: FileCode2, description: "HTML document" };
  }
  if (mime === "application/json" || ext === "json") {
    return { label: "JSON", icon: FileCode2, description: "JSON file" };
  }
  if (mime === "image/svg+xml" || ext === "svg") {
    return { label: "SVG", icon: FileCode2, description: "SVG graphic" };
  }
  if (mime === "text/csv" || ext === "csv" || ext === "xlsx") {
    return { label: ext ? ext.toUpperCase().slice(0, 5) : "CSV", icon: FileSpreadsheet, description: "Spreadsheet" };
  }
  return {
    label: ext ? ext.toUpperCase().slice(0, 5) : "DOC",
    icon: FileText,
    description: "Document",
  };
}

function decodeDataUriUtf8(uri: string): string | null {
  if (!uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const meta = uri.slice(0, comma);
  const payload = uri.slice(comma + 1);
  try {
    if (/;base64$/i.test(meta)) {
      return Buffer.from(payload, "base64").toString("utf8");
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

async function readEntryText(uri: string): Promise<string | null> {
  const inline = decodeDataUriUtf8(uri);
  if (inline !== null) return inline;
  if (!uri.startsWith("file:")) return null;
  try {
    const fsMod = (await import("expo-file-system")) as {
      File?: new (fileUri: string) => { text?: () => Promise<string> };
    };
    if (!fsMod.File) return null;
    const file = new fsMod.File(uri);
    if (typeof file.text === "function") return await file.text();
  } catch {
    // Fall back when file reading is unavailable.
  }
  return null;
}

async function shareDocumentEntry(uri: string, fileName: string, textContent: string | null): Promise<void> {
  let shareUri: string | null = uri.startsWith("file:") ? uri : null;
  if (!shareUri && uri.startsWith("data:")) {
    try {
      const comma = uri.indexOf(",");
      const fsMod = (await import("expo-file-system")) as {
        File?: new (...args: unknown[]) => {
          uri: string;
          write?: (data: string, options?: { encoding?: string }) => Promise<void> | void;
        };
        Paths?: { cache?: unknown };
      };
      if (comma > 0 && fsMod.File && fsMod.Paths?.cache) {
        const safeName = fileName.replace(/[^A-Za-z0-9._-]/g, "_") || "document";
        const file = new fsMod.File(fsMod.Paths.cache, `share-${Date.now()}-${safeName}`);
        if (typeof file.write === "function") {
          await file.write(uri.slice(comma + 1), { encoding: "base64" });
          shareUri = file.uri;
        }
      }
    } catch {
      shareUri = null;
    }
  }
  if (shareUri) {
    await Share.share(
      Platform.OS === "ios"
        ? { url: shareUri, title: fileName }
        : { title: fileName, message: textContent ?? fileName, url: shareUri },
    );
    return;
  }
  if (textContent !== null) {
    await Share.share({ title: fileName, message: textContent });
    return;
  }
  await Share.share({ title: fileName, message: fileName });
}

/** One viewer per conversation so a virtualized row can scroll away without closing it. */
export function MediaPreviewProvider({ children, loader }: { children: ReactNode; loader: MediaPreviewLoader }) {
  const insets = useSafeAreaInsets();
  const { palette } = useTheme();
  const [path, setPath] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const { load, supported, cancel, retain } = loader;
  const loaderGetRef = useRef(loader.get);
  loaderGetRef.current = loader.get;
  const pendingForceRef = useRef(false);
  const openPreview = useCallback((nextPath: string) => {
    pendingForceRef.current = supported && loaderGetRef.current(nextPath).status === "error";
    setShareError(null);
    setPath(nextPath);
  }, [supported]);
  useEffect(() => {
    if (!path || !supported) return;
    const release = retain?.(path);
    const force = pendingForceRef.current;
    pendingForceRef.current = false;
    if (force) {
      void load(path, { priority: true, force: true });
    } else {
      void load(path);
    }
    return () => { cancel?.(path); release?.(); };
  }, [load, path, supported, cancel, retain]);
  const entry = path && supported ? loader.get(path) : null;
  const close = () => {
    if (path && (entry?.status === "loading" || (entry?.status === "loaded" && entry.downloading))) {
      cancel?.(path);
    }
    setShareError(null);
    setPath(null);
  };
  const displayName = entry?.status === "loaded" ? fileBaseName(entry.path) : path ? fileBaseName(path) : "";

  // Reading uses the page's colours; images and playback use black so the player's white controls stay legible.
  const reading = entry?.status === "loaded" && !isPlaybackMedia(entry.path, entry.mediaType) && classifyMediaEntry(entry.path, entry.mediaType) === "document";
  const ink = reading ? palette.ink : "#ffffff";
  return <MediaLinkContext.Provider value={supported ? openPreview : null}>
    {children}
    {path && entry ? (
      <Modal visible animationType="fade" onRequestClose={close}>
        <View style={[styles.lightbox, { backgroundColor: reading ? palette.page : "#000000", paddingTop: insets.top + 12, paddingBottom: insets.bottom + 16 }]}>
          <View style={styles.lightboxBar}>
            <View style={styles.flex}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.lightboxTitle, { color: ink }]}>{displayName}</Text>
              {entry.status === "loaded" && <Text style={[styles.lightboxMeta, reading ? { color: palette.muted } : null]}>{entry.downloading ? `Downloading ${formatBytes(entry.loadedBytes ?? 0)} / ` : ""}{formatBytes(entry.sizeBytes)}</Text>}
            </View>
            {entry.status === "loaded" && entry.uri.startsWith("file:") && !entry.downloading ? <Pressable accessibilityRole="button" accessibilityLabel="Share or save media" hitSlop={10} onPress={() => {
              void import("../../../modules/tx-media").then(async ({ nativeMedia }) => {
                const native = nativeMedia();
                if (!native) throw new Error("Sharing files requires an updated TerminalX app build.");
                await native.share(entry.uri, entry.mediaType);
              }).catch(() => setShareError("Could not open Share. Try again."));
            }} style={({ pressed }) => [styles.closeBtn, reading ? { backgroundColor: palette.raised } : null, pressed ? { opacity: 0.6 } : null]}><Share2 size={20} color={ink} /></Pressable> : null}
            <Pressable accessibilityRole="button" accessibilityLabel="Close media preview" hitSlop={10} onPress={close} style={({ pressed }) => [styles.closeBtn, reading ? { backgroundColor: palette.raised } : null, pressed ? { opacity: 0.6 } : null]}>
              <X size={20} color={ink} />
            </Pressable>
          </View>
          {shareError ? <Text accessibilityRole="alert" style={[styles.lightboxMeta, reading ? { color: palette.muted } : null]}>{shareError}</Text> : null}
          <View style={styles.content}>
            <MediaContent key={path} entry={entry} retry={() => void load(path, { force: true })} />
          </View>
        </View>
      </Modal>
    ) : null}
  </MediaLinkContext.Provider>;
}

function DocumentLightboxView({ entry }: { entry: Extract<MediaPreviewEntry, { status: "loaded" }> }) {
  const { palette } = useTheme();
  const fileName = fileBaseName(entry.path);
  const ext = fileExtension(fileName);
  const meta = documentKindStyle(ext, entry.mediaType);
  const Icon = meta.icon;
  const textBased = isTextDocument(entry.mediaType, ext);
  const markdown = isMarkdownDocument(entry.mediaType, ext);
  const [textContent, setTextContent] = useState<string | null>(() => (textBased ? decodeDataUriUtf8(entry.uri) : null));
  const [loadingText, setLoadingText] = useState<boolean>(() => textBased && textContent === null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!textBased) {
      setTextContent(null);
      setLoadingText(false);
      return;
    }
    const inline = decodeDataUriUtf8(entry.uri);
    if (inline !== null) {
      setTextContent(inline);
      setLoadingText(false);
      return;
    }
    let active = true;
    setLoadingText(true);
    void readEntryText(entry.uri).then((value) => {
      if (!active) return;
      setTextContent(value);
      setLoadingText(false);
    });
    return () => { active = false; };
  }, [entry.uri, textBased]);

  const formattedText = (() => {
    if (textContent === null) return null;
    if ((ext === "json" || entry.mediaType.startsWith("application/json")) && textContent.length <= 100_000) {
      try {
        return JSON.stringify(JSON.parse(textContent), null, 2);
      } catch {
        return textContent;
      }
    }
    return textContent;
  })();

  const onCopy = () => {
    if (formattedText === null) return;
    void Clipboard.setStringAsync(formattedText)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => undefined);
  };

  const onShare = () => {
    void shareDocumentEntry(entry.uri, fileName, formattedText).catch(() => undefined);
  };

  if (loadingText) {
    return <ActivityIndicator color={palette.muted} accessibilityLabel="Loading document preview" />;
  }

  if (textBased && formattedText !== null) {
    return (
      <View testID="document-lightbox-preview" style={styles.docSheet}>
        <View style={[styles.docSheetBar, { borderBottomColor: palette.border }]}>
          <View style={styles.docKind}>
            <Icon size={14} color={palette.muted} />
            <Text style={[styles.docKindText, { color: palette.muted }]}>{meta.label}</Text>
          </View>
          <View style={styles.docActions}>
            <Button
              kind="secondary"
              size="small"
              label={copied ? "Copied" : "Copy"}
              accessibilityLabel={copied ? "Copied text" : "Copy text"}
              icon={(color) => copied ? <Check size={14} color={palette.success} /> : <Copy size={14} color={color} />}
              onPress={onCopy}
            />
            <Button
              kind="secondary"
              size="small"
              label="Share"
              accessibilityLabel={`Share ${fileName}`}
              icon={(color) => <Share2 size={14} color={color} />}
              onPress={onShare}
            />
          </View>
        </View>
        <ScrollView style={styles.flex} contentContainerStyle={styles.docScrollContent}>
          {markdown ? (
            <Markdown text={formattedText} />
          ) : (
            <Text selectable style={[styles.docSource, { color: palette.ink }]}>{formattedText}</Text>
          )}
        </ScrollView>
      </View>
    );
  }

  return (
    <View testID="document-lightbox-summary" style={styles.docSummaryCard}>
      <Icon size={34} color={palette.muted} />
      <Text numberOfLines={2} style={[styles.docSummaryTitle, { color: palette.ink }]}>{fileName}</Text>
      <Text style={[styles.docSummaryMeta, { color: palette.muted }]}>
        {`${meta.description} · ${formatBytes(entry.sizeBytes)}`}
      </Text>
      <NativeDocumentActions uri={entry.uri} mediaType={entry.mediaType} name={fileName} />
    </View>
  );
}

function MediaContent({ entry, retry }: { entry: MediaPreviewEntry; retry: () => void }) {
  const [broken, setBroken] = useState(false);
  if ("message" in entry) {
    return <>
      <Text style={styles.lightboxTitle}>{entry.message}</Text>
      {entry.status === "error" && <Pressable accessibilityRole="button" onPress={retry} style={styles.retry}>
        <Text style={styles.lightboxTitle}>Retry</Text>
      </Pressable>}
    </>;
  }
  const spinner = <ActivityIndicator color="white" accessibilityLabel="Loading preview" />;
  if (entry.status !== "loaded") {
    if (entry.status === "loading" && entry.totalBytes && entry.totalBytes > 0) {
      const pct = Math.min(100, Math.round(((entry.loadedBytes ?? 0) / entry.totalBytes) * 100));
      return (
        <View style={{ alignItems: "center", gap: 10, paddingHorizontal: 24 }}>
          {spinner}
          <Text style={styles.lightboxMeta}>
            {`Downloading ${formatBytes(entry.loadedBytes ?? 0)} / ${formatBytes(entry.totalBytes)} (${pct}%)`}
          </Text>
          <View style={{ width: 220, height: 6, borderRadius: 3, backgroundColor: "rgba(255,255,255,0.2)", overflow: "hidden" }}>
            <View style={{ width: `${pct}%`, height: "100%", backgroundColor: "#ffffff" }} />
          </View>
        </View>
      );
    }
    return spinner;
  }
  const kind = classifyMediaEntry(entry.path, entry.mediaType);
  if (isPlaybackMedia(entry.path, entry.mediaType)) {
    return <Suspense fallback={spinner}><VideoPreview uri={entry.uri} mediaType={entry.mediaType} stream={entry.stream} /></Suspense>;
  }
  if (kind === "document") {
    return <DocumentLightboxView entry={entry} />;
  }
  if (broken) return <Text style={styles.lightboxTitle}>This device couldn’t display the image.</Text>;
  return (
    <ScrollView maximumZoomScale={5} centerContent style={styles.lightboxImage} contentContainerStyle={styles.flex}>
      <Image source={{ uri: entry.uri }} onError={() => setBroken(true)} resizeMode="contain" style={styles.lightboxImage} />
    </ScrollView>
  );
}

/** Inline chat preview cards for images, videos (with live paused frame thumbnails), and documents. */
export function MediaPreviewRow({ paths, loader }: MediaPreviewRowProps) {
  const { palette } = useTheme();
  const preview = useContext(MediaLinkContext);
  const { supported, load, loadThumbnail } = loader;
  useEffect(() => {
    if (!supported) return;
    for (const raw of paths) {
      const parsed = attachmentLinkPath(raw);
      const path = parsed?.path ?? raw;
      const kind = parsed?.kind ?? classifyMediaEntry(path);
      if (kind === "video") {
        // NEVER auto-download full 40-190 MB videos on mount just to render a chat thumbnail.
        // Request a lightweight host-extracted poster frame instead; playback and caching start on tap.
        void loadThumbnail?.(path);
      } else if (kind === "image") {
        void load(path);
      }
      // Documents render immediately as styled cards from filename/extension and load on tap.
    }
  }, [paths, supported, load, loadThumbnail]);

  const visibleItems = paths.flatMap((raw) => {
    const path = attachmentLinkPath(raw)?.path ?? raw;
    const entry = loader.get(path);
    const thumbEntry = loader.getThumbnail?.(path);
    const resolvedPath = entry.status === "loaded" ? entry.path : path;
    const kind = classifyMediaEntry(resolvedPath, entry.status === "loaded" ? entry.mediaType : undefined);
    // Match desktop ChatMedia: hide paths the host confirmed do not exist so prose
    // mentions of missing/deleted files never render broken "Media file not found" cards.
    const isConfirmedMissing =
      (entry.status === "error" && entry.code === "not_found")
      || (kind === "video" && entry.status !== "loaded" && thumbEntry?.status === "error" && thumbEntry.code === "not_found");
    if (isConfirmedMissing) return [];
    return [{ raw, path, entry, thumbEntry, resolvedPath, kind }];
  });

  if (visibleItems.length === 0) return null;

  return (
    <View testID="media-preview-row" style={styles.wrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.row}>
        {visibleItems.map(({ raw, path, entry, thumbEntry, resolvedPath, kind }) => {
          const fileName = fileBaseName(resolvedPath);
          const ext = fileExtension(fileName);
          const badge = ext ? ext.toUpperCase().slice(0, 5) : kind === "video" ? "VIDEO" : kind === "document" ? "DOC" : "IMG";

          // Video cards always render immediately (using lightweight host thumbnail or styled poster)
          // and start playback on tap inside the lightbox.
          if (kind === "video" && entry.status !== "oversized" && entry.status !== "forbidden") {
            const loadedFull = entry.status === "loaded" ? entry : null;
            const loadedThumb = thumbEntry?.status === "loaded" ? thumbEntry : null;
            const sizeBytes = loadedFull?.sizeBytes ?? loadedThumb?.sizeBytes;
            const sizeLabel = sizeBytes ? formatBytes(sizeBytes) : "Tap to play";
            return (
              <Pressable
                key={raw}
                testID={`media-video-card-${fileName}`}
                accessibilityRole="button"
                accessibilityLabel={`Play video ${fileName}${sizeBytes ? ` (${sizeLabel})` : ""}`}
                onPress={() => preview?.(path)}
                style={({ pressed }) => [styles.card, pressed ? styles.pressed : null, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <View style={[styles.thumb, styles.videoThumb, { backgroundColor: palette.terminal }]}>
                  {loadedThumb ? (
                    <Image source={{ uri: loadedThumb.uri }} resizeMode="cover" accessibilityLabel={fileName} style={StyleSheet.absoluteFill} />
                  ) : loadedFull ? (
                    <Suspense fallback={null}>
                      <VideoThumbnail uri={loadedFull.uri} mediaType={loadedFull.mediaType} />
                    </Suspense>
                  ) : null}
                  <View pointerEvents="none" style={styles.playOverlay}>
                    <View style={styles.playBadge}>
                      {entry.status === "loading" ? (
                        <ActivityIndicator size="small" color="#ffffff" />
                      ) : (
                        <Play color="#ffffff" fill="#ffffff" size={18} />
                      )}
                    </View>
                  </View>
                </View>
                <View style={styles.cardFoot}>
                  <Text style={[styles.extText, { color: palette.muted }]}>{badge}</Text>
                  <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                </View>
                <Text style={[styles.sizeText, { color: palette.faint }]}>{sizeLabel}</Text>
              </Pressable>
            );
          }

          // Document cards also render immediately from filename/extension and load on tap.
          if (kind === "document" && entry.status !== "oversized" && entry.status !== "forbidden" && entry.status !== "error") {
            const loadedDoc = entry.status === "loaded" ? entry : null;
            const docMeta = documentKindStyle(ext, loadedDoc?.mediaType ?? "");
            const DocIcon = docMeta.icon;
            const sizeLabel = loadedDoc ? formatBytes(loadedDoc.sizeBytes) : docMeta.audio ? "Tap to play" : "Tap to open";
            return (
              <Pressable
                key={raw}
                testID={`media-doc-card-${fileName}`}
                accessibilityRole="button"
                accessibilityLabel={`${docMeta.audio ? "Play audio" : "Preview document"} ${fileName}${loadedDoc ? ` (${sizeLabel})` : ""}`}
                onPress={() => preview?.(path)}
                style={({ pressed }) => [styles.card, pressed ? styles.pressed : null, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <View style={[styles.thumb, styles.docThumb, { backgroundColor: palette.raised }]}>
                  <DocIcon size={28} color={palette.muted} />
                </View>
                <View style={styles.cardFoot}>
                  <Text style={[styles.extText, { color: palette.muted }]}>{docMeta.label}</Text>
                  <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                </View>
                <Text style={[styles.sizeText, { color: palette.faint }]}>{sizeLabel}</Text>
              </Pressable>
            );
          }

          if (entry.status === "loaded") {
            const sizeLabel = formatBytes(entry.sizeBytes);
            return (
              <Pressable
                key={raw}
                testID={`media-image-card-${fileName}`}
                accessibilityRole="button"
                accessibilityLabel={`Preview ${fileName} (${sizeLabel})`}
                onPress={() => preview?.(path)}
                style={({ pressed }) => [styles.card, pressed ? styles.pressed : null, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <Image source={{ uri: entry.uri }} resizeMode="cover" accessibilityLabel={fileName} style={[styles.thumb, { backgroundColor: palette.raised }]} />
                <View style={styles.cardFoot}>
                  <Text style={[styles.extText, { color: palette.muted }]}>{badge}</Text>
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
                style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
              >
                <AlertTriangle size={20} color={palette.warning} />
                <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>{fileName}</Text>
                <Text numberOfLines={3} style={[styles.fallbackMsg, { color: palette.muted }]}>
                  {entry.message || "Too large to show on the phone. Open it on your computer."}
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
                <Text numberOfLines={3} style={[styles.fallbackMsg, { color: palette.danger }]}>
                  {entry.message}{/\bretry\b/i.test(entry.message) ? "" : " · Tap to retry"}
                </Text>
              </Pressable>
            );
          }

          const LoadingIcon = kind === "video" ? Film : kind === "document" ? FileText : FileImage;
          return (
            <View
              key={raw}
              style={[styles.card, styles.fallbackCard, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <LoadingIcon size={18} color={palette.faint} />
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
  card: { width: 160, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", padding: 7, gap: 5 },
  pressed: { opacity: 0.7 },
  thumb: { width: "100%", height: 100, borderRadius: 8, overflow: "hidden" },
  videoThumb: { position: "relative", alignItems: "center", justifyContent: "center" },
  playOverlay: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0,0,0,0.18)" },
  playBadge: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "rgba(0,0,0,0.62)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.34)",
    alignItems: "center",
    justifyContent: "center",
    paddingLeft: 2,
  },
  docThumb: { position: "relative", alignItems: "center", justifyContent: "center" },
  cardFoot: { flexDirection: "row", alignItems: "center", gap: 5 },
  extText: { ...typography.support, fontWeight: "600" },
  fileName: { flex: 1, ...typography.support, fontWeight: "600" },
  sizeText: { ...typography.support },
  fallbackCard: { minHeight: 122, justifyContent: "center", alignItems: "flex-start", padding: 10, gap: 6 },
  fallbackMsg: { ...typography.support },
  content: { flex: 1, justifyContent: "center", alignItems: "center", gap: 20 },
  lightbox: { flex: 1, paddingHorizontal: 16, gap: 12 },
  lightboxBar: { flexDirection: "row", alignItems: "center", gap: 12 },
  lightboxTitle: { color: "#ffffff", ...typography.body, fontWeight: "600" },
  lightboxMeta: { color: "rgba(255,255,255,0.65)", ...typography.support },
  closeBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: "rgba(255,255,255,0.16)", alignItems: "center", justifyContent: "center" },
  retry: { minHeight: 44, paddingHorizontal: 20, borderRadius: 12, justifyContent: "center", backgroundColor: "rgba(255,255,255,0.16)" },
  lightboxImage: { flex: 1, width: "100%" },
  docSheet: { flex: 1, width: "100%" },
  docSheetBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  docKind: { flexDirection: "row", alignItems: "center", gap: 6 },
  docKindText: { ...typography.body, fontWeight: "500" },
  docActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  docScrollContent: { paddingVertical: 16 },
  docSource: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 13, lineHeight: 19 },
  docSummaryCard: { width: "100%", maxWidth: 340, padding: 22, alignItems: "center", gap: 10 },
  docSummaryTitle: { fontSize: 17, fontWeight: "600", textAlign: "center" },
  docSummaryMeta: { ...typography.support, textAlign: "center" },
  flex: { flex: 1 },
});
