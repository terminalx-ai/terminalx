/**
 * Mobile Image Diff Viewer wired to `git.mediaContent` (PRO-627 / Superdesign 27.04).
 *
 * Supports Side-by-side, Before/After quick toggle, and Overlay preview modes,
 * displays format & size metadata, and renders a graceful fallback when a media
 * payload exceeds the wire limit (`too_large` / Relay 1 MiB / fragmented 10 MiB).
 */
import { typography } from "@mobile/ui/typography";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from "react-native";
import { AlertTriangle, Check, ChevronLeft, Image as ImageIcon, RefreshCw } from "lucide-react-native";
import type { RemoteChangedFile, RemoteGit, RemoteGitMediaContent } from "@terminalx/portable/workspaceGit";
import { formatByteSize } from "../data/fs-search";
import { formatWorkspaceRpcError, isPayloadTooLargeError } from "../data/workspace-rpc";
import { useTheme } from "../ui/theme";
import { MONO_FONT } from "./CodeView";
import { diffTones } from "./DiffViewer";

export type ImageDiffMode = "side-by-side" | "toggle" | "overlay";

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "svg",
  "avif",
  "heic",
  "heif",
]);

/** Returns `true` when `filePath` has a recognized image extension. */
export function isImagePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(base.slice(dot + 1));
}

function base64ByteLength(data: string): number {
  if (!data) return 0;
  const cleaned = data.trim();
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function mediaDataUri(media: RemoteGitMediaContent | null): string | null {
  if (!media?.data) return null;
  if (media.data.startsWith("data:")) return media.data;
  const mime = media.mime || "image/png";
  return `data:${mime};base64,${media.data}`;
}

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function splitPathParts(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { name: filePath, dir: "" };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx + 1) };
}

function formatShortRef(ref: string | null | undefined, fallback: string): string {
  if (!ref) return fallback;
  if (/^[0-9a-f]{12,}$/i.test(ref)) return ref.slice(0, 7);
  return ref;
}

export interface ImageDiffViewProps {
  path: string;
  status?: RemoteChangedFile["status"];
  git?: RemoteGit;
  loadMedia?: (path: string, tree?: string | null) => Promise<RemoteGitMediaContent | null>;
  baseRef?: string;
  headRef?: string | null;
  transport?: () => "direct" | "relay" | null;
  initialMode?: ImageDiffMode;
  onBack?: () => void;
}

interface MediaLoadState {
  key: string | null;
  before: RemoteGitMediaContent | null;
  after: RemoteGitMediaContent | null;
  error: string | null;
  isPayloadTooLarge: boolean;
}

export function ImageDiffView({
  path,
  status,
  git,
  loadMedia,
  baseRef = "HEAD",
  headRef = null,
  transport,
  initialMode = "side-by-side",
  onBack,
}: ImageDiffViewProps) {
  const { palette, name: themeName } = useTheme();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const [mode, setMode] = useState<ImageDiffMode>(initialMode);
  const [toggleSide, setToggleSide] = useState<"before" | "after">(status === "deleted" ? "before" : "after");
  const [overlayOpacity, setOverlayOpacity] = useState<number>(0.5);
  const [attempt, setAttempt] = useState(0);

  const fetchMedia = useCallback(
    async (targetPath: string, tree: string | null): Promise<RemoteGitMediaContent | null> => {
      if (loadMedia) return loadMedia(targetPath, tree);
      if (git) return git.mediaContent(targetPath, tree);
      return null;
    },
    [git, loadMedia],
  );

  const requestKey = (git || loadMedia) ? `${path}:${baseRef}:${headRef ?? ""}:${status ?? ""}:${attempt}` : null;
  const [state, setState] = useState<MediaLoadState>({
    key: null,
    before: null,
    after: null,
    error: null,
    isPayloadTooLarge: false,
  });

  useEffect(() => {
    if (!requestKey) return;
    let cancelled = false;
    void (async () => {
      try {
        const beforePromise = status === "added" ? Promise.resolve(null) : fetchMedia(path, baseRef);
        const afterPromise = status === "deleted" ? Promise.resolve(null) : fetchMedia(path, headRef);
        const [before, after] = await Promise.all([beforePromise, afterPromise]);
        if (cancelled) return;
        setState({ key: requestKey, before, after, error: null, isPayloadTooLarge: false });
      } catch (cause: unknown) {
        if (cancelled) return;
        const formatted = formatWorkspaceRpcError(cause, { transport: transport?.() ?? null });
        setState({
          key: requestKey,
          before: null,
          after: null,
          error: formatted.message,
          isPayloadTooLarge: formatted.isPayloadTooLarge || isPayloadTooLargeError(cause),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [requestKey, path, status, baseRef, headRef, fetchMedia, transport]);

  const loading = Boolean(requestKey && state.key !== requestKey);
  const before = requestKey && state.key === requestKey ? state.before : null;
  const after = requestKey && state.key === requestKey ? state.after : null;
  const error = requestKey && state.key === requestKey ? state.error : null;
  const isTooLarge = requestKey && state.key === requestKey ? state.isPayloadTooLarge : false;

  const beforeUri = useMemo(() => mediaDataUri(before), [before]);
  const afterUri = useMemo(() => mediaDataUri(after), [after]);
  const beforeBytes = useMemo(() => (before ? base64ByteLength(before.data) : 0), [before]);
  const afterBytes = useMemo(() => (after ? base64ByteLength(after.data) : 0), [after]);

  const { name, dir } = useMemo(() => splitPathParts(path), [path]);
  const extLabel = useMemo(() => {
    const dot = name.lastIndexOf(".");
    return dot >= 0 ? name.slice(dot + 1).toUpperCase() : "IMAGE";
  }, [name]);
  const statusLabel = status
    ? `${status.charAt(0).toUpperCase()}${status.slice(1)} · ${extLabel}`
    : extLabel;

  const mime = after?.mime ?? before?.mime ?? `image/${extLabel.toLowerCase()}`;
  const beforeLabel = `Before · ${formatShortRef(baseRef, "HEAD")}`;
  const afterLabel = `After · ${headRef ? formatShortRef(headRef, "Commit") : "Working"}`;

  const deltaLabel = useMemo(() => {
    if (!before && !after) return "—";
    if (!before && after) return `+${formatByteSize(afterBytes)} (new)`;
    if (before && !after) return `-${formatByteSize(beforeBytes)} (removed)`;
    const diff = afterBytes - beforeBytes;
    const sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
    const pct = beforeBytes > 0 ? Math.round((Math.abs(diff) / beforeBytes) * 100) : 0;
    return `${sign}${formatByteSize(Math.abs(diff))}${beforeBytes > 0 ? ` (${sign}${pct}%)` : ""}`;
  }, [before, after, beforeBytes, afterBytes]);

  return (
    <View style={[styles.container, { backgroundColor: palette.page }]}>
      <View style={[styles.fileBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
        {onBack ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to changes"
            onPress={onBack}
            style={styles.backButton}
          >
            <ChevronLeft size={18} color={palette.ink} />
            <View style={styles.fileMeta}>
              <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>
                {name}
              </Text>
              {dir ? (
                <Text numberOfLines={1} style={[styles.fileDir, { color: palette.faint }]}>
                  {dir}
                </Text>
              ) : null}
            </View>
          </Pressable>
        ) : (
          <View style={styles.fileMeta}>
            <Text numberOfLines={1} style={[styles.fileName, { color: palette.ink }]}>
              {name}
            </Text>
            {dir ? (
              <Text numberOfLines={1} style={[styles.fileDir, { color: palette.faint }]}>
                {dir}
              </Text>
            ) : null}
          </View>
        )}
        <View style={[styles.badge]}>
          <Text style={[styles.badgeText, { color: palette.warning }]}>{statusLabel}</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.content} accessibilityLabel={`Image diff for ${path}`}>
        <View
          accessibilityRole="tablist"
          style={[styles.modeBar, { backgroundColor: palette.card, borderColor: palette.border }]}
        >
          {(
            [
              { id: "side-by-side", label: "Side by side" },
              { id: "toggle", label: "Before / after" },
              { id: "overlay", label: "Overlay" },
            ] as const
          ).map((option) => {
            const active = mode === option.id;
            return (
              <Pressable
                key={option.id}
                accessibilityRole="tab"
                accessibilityLabel={option.label}
                accessibilityState={{ selected: active }}
                onPress={() => setMode(option.id)}
                style={[
                  styles.modePill,
                  active
                    ? { backgroundColor: palette.selected, borderColor: palette.border }
                    : undefined,
                ]}
              >
                <Text style={[styles.modeText, { color: active ? palette.ink : palette.muted }]}>
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {loading ? (
          <View style={[styles.stateCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <ImageIcon size={24} color={palette.muted} />
            <Text style={[styles.stateTitle, { color: palette.ink }]}>Loading image preview…</Text>
            <Text style={[styles.stateBody, { color: palette.muted }]}>Fetching before and after revisions via git.mediaContent.</Text>
          </View>
        ) : isTooLarge ? (
          <View
            accessibilityRole="alert"
            style={[
              styles.warningCard,
              {
                backgroundColor: tint(palette.warning, "22"),
                borderColor: tint(palette.warning, "58"),
              },
            ]}
          >
            <View style={styles.warningHeader}>
              <AlertTriangle size={18} color={palette.warning} />
              <Text style={[styles.warningTitle, { color: palette.warning }]}>
                Image too large to preview
              </Text>
            </View>
            <Text style={[styles.warningBody, { color: palette.ink }]}>
              {error || "This image exceeds the mobile transport size limit and cannot be streamed in-app."}
            </Text>
            <Pressable hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel="Retry image preview"
              onPress={() => setAttempt((n) => n + 1)}
              style={[styles.retryButton, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <RefreshCw size={14} color={palette.ink} />
              <Text style={[styles.retryText, { color: palette.ink }]}>Try again</Text>
            </Pressable>
          </View>
        ) : error ? (
          <View
            accessibilityRole="alert"
            style={[
              styles.warningCard,
              {
                backgroundColor: tint(palette.danger, "22"),
                borderColor: tint(palette.danger, "58"),
              },
            ]}
          >
            <View style={styles.warningHeader}>
              <AlertTriangle size={18} color={palette.danger} />
              <Text style={[styles.warningTitle, { color: palette.danger }]}>Could not load image diff</Text>
            </View>
            <Text style={[styles.warningBody, { color: palette.ink }]}>{error}</Text>
            <Pressable hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel="Retry image preview"
              onPress={() => setAttempt((n) => n + 1)}
              style={[styles.retryButton, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              <RefreshCw size={14} color={palette.ink} />
              <Text style={[styles.retryText, { color: palette.ink }]}>Retry</Text>
            </Pressable>
          </View>
        ) : !beforeUri && !afterUri ? (
          <View style={[styles.stateCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <ImageIcon size={24} color={palette.muted} />
            <Text style={[styles.stateTitle, { color: palette.ink }]}>No image preview available</Text>
            <Text style={[styles.stateBody, { color: palette.muted }]}>
              The host did not return image bytes for this revision.
            </Text>
          </View>
        ) : mode === "side-by-side" ? (
          <View style={styles.sideBySideRow}>
            <ImageRevisionCard
              label={beforeLabel}
              uri={beforeUri}
              bytes={beforeBytes}
              emptyText={status === "added" ? "Added file" : "Not in base"}
              accentColor={tones.del.fg}
              headerBg={tones.del.row}
              cardBg={palette.card}
              stageBg={palette.raised}
              mutedColor={palette.muted}
              borderColor={palette.border}
            />
            <ImageRevisionCard
              label={afterLabel}
              uri={afterUri}
              bytes={afterBytes}
              emptyText={status === "deleted" ? "Deleted file" : "No after image"}
              accentColor={tones.add.fg}
              headerBg={tones.add.row}
              cardBg={palette.card}
              stageBg={palette.raised}
              mutedColor={palette.muted}
              borderColor={palette.border}
            />
          </View>
        ) : mode === "toggle" ? (
          <View style={styles.toggleContainer}>
            <View
              style={[
                styles.singleCard,
                {
                  backgroundColor: palette.card,
                  borderColor: toggleSide === "before" ? tones.del.fg : tones.add.fg,
                },
              ]}
            >
              <View
                style={[
                  styles.cardHeader,
                  {
                    backgroundColor: toggleSide === "before" ? tones.del.row : tones.add.row,
                    borderBottomColor: palette.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.cardHeaderText,
                    { color: toggleSide === "before" ? tones.del.fg : tones.add.fg },
                  ]}
                >
                  {toggleSide === "before" ? beforeLabel : afterLabel}
                </Text>
                <Text
                  style={[
                    styles.cardMetaMono,
                    { color: toggleSide === "before" ? tones.del.fg : tones.add.fg },
                  ]}
                >
                  {formatByteSize(toggleSide === "before" ? beforeBytes : afterBytes)}
                </Text>
              </View>
              <View style={[styles.largeStage, { backgroundColor: palette.raised }]}>
                {(toggleSide === "before" ? beforeUri : afterUri) ? (
                  <Image
                    source={{ uri: (toggleSide === "before" ? beforeUri : afterUri)! }}
                    accessibilityLabel={toggleSide === "before" ? "Before image" : "After image"}
                    resizeMode="contain"
                    style={styles.largeImage}
                  />
                ) : (
                  <Text style={[styles.emptyStageText, { color: palette.muted }]}>
                    {toggleSide === "before" ? "Not present before" : "Removed in working tree"}
                  </Text>
                )}
              </View>
            </View>
          </View>
        ) : (
          <View style={[styles.singleCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
            <View style={[styles.cardHeader, { backgroundColor: palette.raised, borderBottomColor: palette.border }]}>
              <Text style={[styles.cardHeaderText, { color: palette.ink }]}>
                Overlay ({Math.round(overlayOpacity * 100)}% After)
              </Text>
              <View style={styles.opacityPills}>
                {[0, 0.5, 1].map((level) => (
                  <Pressable
                    key={level}
                    accessibilityRole="button"
                    accessibilityLabel={`Overlay ${Math.round(level * 100)} percent`}
                    onPress={() => setOverlayOpacity(level)}
                    style={[
                      styles.opacityPill,
                      {
                        backgroundColor: overlayOpacity === level ? palette.selected : palette.card,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <Text style={[styles.opacityPillText, { color: palette.ink }]}>
                      {Math.round(level * 100)}%
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
            <View style={[styles.largeStage, { backgroundColor: palette.raised }]}>
              {beforeUri ? (
                <Image
                  source={{ uri: beforeUri }}
                  accessibilityLabel="Before image layer"
                  resizeMode="contain"
                  style={[styles.overlayImage, { opacity: 1 }]}
                />
              ) : null}
              {afterUri ? (
                <Image
                  source={{ uri: afterUri }}
                  accessibilityLabel="After image layer"
                  resizeMode="contain"
                  style={[styles.overlayImage, { opacity: overlayOpacity }]}
                />
              ) : null}
            </View>
          </View>
        )}

        {!loading && !error && (beforeUri || afterUri) ? (
          <>
            <View style={[styles.quickCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
              <View style={styles.quickHeader}>
                <Text style={[styles.sectionEyebrow, { color: palette.ink }]}>Quick toggle preview</Text>
                <Text style={[styles.rpcHint, { color: palette.faint }]}>git.mediaContent</Text>
              </View>
              <View style={styles.quickButtons}>
                <Pressable hitSlop={3}
                  accessibilityRole="button"
                  accessibilityLabel="Show before"
                  accessibilityState={{ selected: mode === "toggle" && toggleSide === "before" }}
                  onPress={() => {
                    setMode("toggle");
                    setToggleSide("before");
                  }}
                  style={[styles.quickButton, { backgroundColor: tones.del.row }]}
                >
                  {mode === "toggle" && toggleSide === "before" ? (
                    <Check size={14} color={tones.del.fg} />
                  ) : null}
                  <Text style={[styles.quickButtonText, { color: tones.del.fg }]}>Show before</Text>
                </Pressable>
                <Pressable hitSlop={3}
                  accessibilityRole="button"
                  accessibilityLabel="Show after"
                  accessibilityState={{ selected: mode === "toggle" && toggleSide === "after" }}
                  onPress={() => {
                    setMode("toggle");
                    setToggleSide("after");
                  }}
                  style={[styles.quickButton, { backgroundColor: tones.add.row }]}
                >
                  {mode === "toggle" && toggleSide === "after" ? (
                    <Check size={14} color={tones.add.fg} />
                  ) : null}
                  <Text style={[styles.quickButtonText, { color: tones.add.fg }]}>Show after</Text>
                </Pressable>
              </View>
            </View>

            <View style={[styles.metaCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
              <View style={[styles.metaRow, { borderBottomColor: palette.border }]}>
                <Text style={[styles.metaLabel, { color: palette.muted }]}>Format</Text>
                <Text style={[styles.metaValue, { color: palette.ink }]}>{mime}</Text>
              </View>
              <View style={[styles.metaRow, { borderBottomColor: palette.border }]}>
                <Text style={[styles.metaLabel, { color: palette.muted }]}>Before → after</Text>
                <Text style={[styles.metaValue, { color: palette.ink }]}>
                  {before ? formatByteSize(beforeBytes) : "—"} → {after ? formatByteSize(afterBytes) : "—"}
                </Text>
              </View>
              <View style={styles.metaRowLast}>
                <Text style={[styles.metaLabel, { color: palette.muted }]}>Size delta</Text>
                <Text
                  style={[
                    styles.metaValue,
                    { color: afterBytes >= beforeBytes ? tones.add.fg : tones.del.fg },
                  ]}
                >
                  {deltaLabel}
                </Text>
              </View>
            </View>
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

function ImageRevisionCard({
  label,
  uri,
  bytes,
  emptyText,
  accentColor,
  headerBg,
  cardBg,
  stageBg,
  mutedColor,
  borderColor,
}: {
  label: string;
  uri: string | null;
  bytes: number;
  emptyText: string;
  accentColor: string;
  headerBg: string;
  cardBg: string;
  stageBg: string;
  mutedColor: string;
  borderColor: string;
}) {
  return (
    <View style={[styles.sideCard, { backgroundColor: cardBg, borderColor: accentColor }]}>
      <View style={[styles.cardHeader, { backgroundColor: headerBg, borderBottomColor: borderColor }]}>
        <Text numberOfLines={1} style={[styles.cardHeaderText, { color: accentColor }]}>
          {label}
        </Text>
      </View>
      <View style={[styles.sideStage, { backgroundColor: stageBg }]}>
        {uri ? (
          <Image
            source={{ uri }}
            accessibilityLabel={label}
            resizeMode="contain"
            style={styles.sideImage}
          />
        ) : (
          <Text style={[styles.emptyStageText, { color: mutedColor }]}>{emptyText}</Text>
        )}
      </View>
      <View style={styles.sideFooter}>
        <Text style={[styles.cardMetaMono, { color: mutedColor }]}>
          {uri ? formatByteSize(bytes) : "—"}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  fileBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backButton: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 },
  fileMeta: { flex: 1, minWidth: 0 },
  fileName: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  fileDir: { ...typography.code, fontFamily: MONO_FONT, marginTop: 1 },
  badge: {  },
  badgeText: { ...typography.support, fontWeight: "600" },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  modeBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    padding: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modePill: {
    flex: 1,
    paddingVertical: 7,
    paddingHorizontal: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
    alignItems: "center",
  },
  modeText: { ...typography.support, fontWeight: "600" },
  sideBySideRow: { flexDirection: "row", gap: 10 },
  toggleContainer: { gap: 10 },
  sideCard: { flex: 1, borderRadius: 14, borderWidth: 1.5, overflow: "hidden" },
  singleCard: { borderRadius: 14, borderWidth: 1.5, overflow: "hidden" },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  cardHeaderText: { ...typography.support, fontWeight: "600", flexShrink: 1 },
  cardMetaMono: { ...typography.code, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  sideStage: { height: 188, alignItems: "center", justifyContent: "center", padding: 12 },
  sideImage: { width: "100%", height: "100%" },
  sideFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  largeStage: { height: 240, alignItems: "center", justifyContent: "center", padding: 12, position: "relative" },
  largeImage: { width: "100%", height: "100%" },
  overlayImage: { position: "absolute", top: 12, bottom: 12, left: 12, right: 12 },
  emptyStageText: { ...typography.support, textAlign: "center" },
  opacityPills: { flexDirection: "row", gap: 4 },
  opacityPill: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  opacityPillText: { ...typography.support, fontWeight: "600", fontVariant: ["tabular-nums"] },
  quickCard: {
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  quickHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  sectionEyebrow: { ...typography.body, fontWeight: "600" },
  rpcHint: { ...typography.code, fontFamily: MONO_FONT },
  quickButtons: { flexDirection: "row", gap: 8 },
  quickButton: {
    flex: 1,
    minHeight: 38,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 10,
  },
  quickButtonText: { ...typography.dense, fontWeight: "600" },
  metaCard: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  metaRowLast: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  metaLabel: { ...typography.support },
  metaValue: { ...typography.code, fontFamily: MONO_FONT, fontWeight: "500", fontVariant: ["tabular-nums"] },
  stateCard: {
    padding: 24,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    gap: 8,
  },
  stateTitle: { ...typography.body, fontWeight: "600" },
  stateBody: { fontSize: 13, textAlign: "center", lineHeight: 18 },
  warningCard: {
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    gap: 10,
  },
  warningHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  warningTitle: { ...typography.dense, fontWeight: "600" },
  warningBody: { ...typography.dense },
  retryButton: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    minHeight: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  retryText: { ...typography.dense, fontWeight: "600" },
});
