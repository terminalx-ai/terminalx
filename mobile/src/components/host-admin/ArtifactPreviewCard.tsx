import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  FileSpreadsheet,
  FileText,
  History,
  Image as ImageIcon,
  Maximize2,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react-native";
import type {
  ArtifactContent,
  ArtifactVersionSummary,
  TeamArtifactContent,
  TeamArtifactVersionSummary,
} from "@mobile/data/host-api";
import {
  buildArtifactDataUri,
  buildHtmlArtifactSandboxGuard,
} from "@mobile/data/use-artifacts-customizations";
import { Markdown } from "@mobile/ui/Markdown";
import { Notice } from "@mobile/ui/Notice";
import { Button, Card } from "@mobile/ui/primitives";
import { useTheme } from "@mobile/ui/theme";
import {
  artifactKindMeta,
  formatBytes,
  formatRelativeTimeAgo,
  hostAdminTone,
} from "./format";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

export type PreviewableArtifact = ArtifactContent | TeamArtifactContent;
export type PreviewVersionItem = ArtifactVersionSummary | TeamArtifactVersionSummary;

export interface ArtifactPreviewCardProps {
  artifact: PreviewableArtifact;
  versions?: readonly PreviewVersionItem[];
  loadingVersion?: boolean;
  canDrive?: boolean;
  onSelectVersion?: (version: number) => void;
  onStartFromTemplate?: (artifact: TeamArtifactContent) => void;
}

function isLocalArtifact(artifact: PreviewableArtifact): artifact is ArtifactContent {
  return "sessionId" in artifact;
}

function isTeamArtifact(artifact: PreviewableArtifact): artifact is TeamArtifactContent {
  return !("sessionId" in artifact);
}

/**
 * Reusable artifact preview card supporting:
 * - Markdown native rendering (`@mobile/ui/Markdown`)
 * - Image inline preview + fullscreen zoom modal
 * - PDF native metadata + share/export preview
 * - HTML strictly guarded by `buildHtmlArtifactSandboxGuard` (CSP-locked, zero unsandboxed injection)
 * - Version switcher (`v3 · Latest`)
 */
export function ArtifactPreviewCard({
  artifact,
  versions = [],
  loadingVersion = false,
  canDrive = true,
  onSelectVersion,
  onStartFromTemplate,
}: ArtifactPreviewCardProps) {
  const { palette } = useTheme();
  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [imageZoomed, setImageZoomed] = useState(false);
  const [showHtmlSource, setShowHtmlSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);

  const kindMeta = artifactKindMeta(artifact.kind);
  const kindColors = hostAdminTone(palette, kindMeta.tone);
  const successColors = hostAdminTone(palette, "success");
  const accentColors = hostAdminTone(palette, "accent");

  const isLatest = artifact.version >= artifact.latestVersion;
  const versionLabel = isLatest ? `v${artifact.version} · Latest` : `v${artifact.version}`;
  const updatedAgo = formatRelativeTimeAgo(artifact.createdAt);
  const displayTitle = isLocalArtifact(artifact)
    ? artifact.filename || artifact.title || artifact.slug
    : artifact.title || artifact.slug;

  const htmlGuard = useMemo(
    () => (artifact.kind === "html" ? buildHtmlArtifactSandboxGuard(artifact) : null),
    [artifact],
  );

  const mediaDataUri = useMemo(
    () => (isLocalArtifact(artifact) ? buildArtifactDataUri(artifact) : null),
    [artifact],
  );

  const sortedVersions = useMemo(() => {
    if (versions.length > 0) {
      return [...versions].sort((a, b) => b.version - a.version);
    }
    return [
      {
        version: artifact.version,
        sizeBytes: artifact.sizeBytes,
        createdAt: artifact.createdAt,
      },
    ];
  }, [artifact.createdAt, artifact.sizeBytes, artifact.version, versions]);

  const handleCopy = async () => {
    const content = artifact.text?.trim()
      ? artifact.text
      : `${displayTitle} (${versionLabel}, ${formatBytes(artifact.sizeBytes)})`;
    try {
      await Clipboard.setStringAsync(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  const handleShare = async () => {
    setShareNote(null);
    const message = artifact.text?.trim()
      ? `${displayTitle} (${versionLabel})\n\n${artifact.text.slice(0, 4000)}`
      : `${displayTitle} (${versionLabel}, ${artifact.contentType}, ${formatBytes(artifact.sizeBytes)})`;
    try {
      await Share.share({
        title: displayTitle,
        message,
      });
    } catch {
      setShareNote("Share sheet is unavailable on this device.");
    }
  };

  const renderKindIcon = () => {
    switch (artifact.kind) {
      case "image":
        return <ImageIcon size={17} color={kindColors.fg} />;
      case "pdf":
        return <FileSpreadsheet size={17} color={kindColors.fg} />;
      case "html":
        return <Code2 size={17} color={kindColors.fg} />;
      case "markdown":
      case "text":
      default:
        return <FileText size={17} color={kindColors.fg} />;
    }
  };

  const renderPreviewBody = () => {
    if (loadingVersion) {
      return (
        <View style={styles.loadingWrap} testID="artifact-preview-loading">
          <ActivityIndicator color={palette.accent} />
          <Text style={[styles.metaText, { color: palette.muted }]}>Loading artifact version…</Text>
        </View>
      );
    }

    if (artifact.kind === "html") {
      if (!htmlGuard || !htmlGuard.allowed) {
        return (
          <View style={styles.bodyStack} testID="artifact-html-blocked">
            <Notice
              tone="warning"
              title="Inline HTML preview blocked"
              text={htmlGuard?.reason ?? "This HTML artifact cannot be previewed inline."}
              icon={(color) => <ShieldAlert size={16} color={color} />}
            />
          </View>
        );
      }

      return (
        <View style={styles.bodyStack} testID="artifact-html-sandbox">
          <View
            style={[
              styles.sandboxBanner,
              {
                backgroundColor: successColors.bg,
                borderColor: successColors.border,
              },
            ]}
          >
            <ShieldCheck size={15} color={successColors.fg} />
            <View style={styles.flex}>
              <Text style={[styles.sandboxTitle, { color: palette.ink }]}>
                CSP locked · No host privileges
              </Text>
              <Text style={[styles.sandboxDetail, { color: palette.muted }]}>
                Sandbox: {htmlGuard.sandboxTokens.join(", ") || "none"} · Zero network egress
              </Text>
            </View>
          </View>

          <View
            style={[
              styles.cspBox,
              { backgroundColor: palette.raised, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.cspLabel, { color: palette.muted }]}>ACTIVE SANDBOX CSP</Text>
            <Text selectable style={[styles.cspValue, { color: palette.ink }]}>
              {htmlGuard.csp}
            </Text>
          </View>

          <View style={styles.inlineActionRow}>
            <Pressable
              testID="artifact-html-toggle-source"
              accessibilityRole="button"
              accessibilityLabel={showHtmlSource ? "Hide sandboxed source" : "Inspect sandboxed source"}
              onPress={() => setShowHtmlSource((prev) => !prev)}
              style={[
                styles.smallPillButton,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Code2 size={14} color={palette.ink} />
              <Text style={[styles.smallPillText, { color: palette.ink }]}>
                {showHtmlSource ? "Hide HTML source" : "Inspect sandboxed source"}
              </Text>
            </Pressable>
          </View>

          {showHtmlSource && artifact.text ? (
            <ScrollView
              horizontal
              testID="artifact-html-source-view"
              style={[styles.codeScroll, { backgroundColor: palette.terminal, borderColor: palette.border }]}
              contentContainerStyle={styles.codeScrollContent}
            >
              <Text selectable style={styles.codeText}>
                {artifact.text}
              </Text>
            </ScrollView>
          ) : (
            <View
              style={[
                styles.htmlSummaryCard,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.metaText, { color: palette.muted }]}>
                HTML is held in CSP-isolated preview mode on mobile ({formatBytes(artifact.sizeBytes)}). Raw HTML is never injected into the app runtime.
              </Text>
            </View>
          )}
        </View>
      );
    }

    if (artifact.kind === "image") {
      if (!mediaDataUri) {
        return (
          <View style={styles.bodyStack} testID="artifact-image-unavailable">
            <Notice
              tone="warning"
              title="Image exceeds inline limit"
              text={
                artifact.truncated
                  ? `This image (${formatBytes(artifact.sizeBytes)}) exceeds the mobile inline limit (${formatBytes(artifact.inlineLimitBytes)}). Open it on desktop.`
                  : "Image payload is not available inline."
              }
            />
          </View>
        );
      }

      return (
        <View style={styles.bodyStack} testID="artifact-image-preview">
          <Pressable
            testID="artifact-image-open-fullscreen"
            accessibilityRole="imagebutton"
            accessibilityLabel={`Open fullscreen image preview for ${displayTitle}`}
            onPress={() => {
              setImageZoomed(false);
              setFullscreenOpen(true);
            }}
            style={[
              styles.imageFrame,
              { backgroundColor: palette.terminal, borderColor: palette.border },
            ]}
          >
            <Image
              source={{ uri: mediaDataUri }}
              accessibilityLabel={displayTitle}
              resizeMode="contain"
              style={styles.inlineImage}
            />
            <View style={[styles.imageOverlayBadge, { backgroundColor: palette.card, borderColor: palette.border }]}>
              <Maximize2 size={12} color={palette.ink} />
              <Text style={[styles.imageOverlayText, { color: palette.ink }]}>Tap to zoom</Text>
            </View>
          </Pressable>
        </View>
      );
    }

    if (artifact.kind === "pdf") {
      return (
        <View style={styles.bodyStack} testID="artifact-pdf-preview">
          <View
            style={[
              styles.pdfCard,
              { backgroundColor: palette.raised, borderColor: palette.border },
            ]}
          >
            <View
              style={[
                styles.pdfIconBox,
                { backgroundColor: kindColors.bg, borderColor: kindColors.border },
              ]}
            >
              <FileSpreadsheet size={22} color={kindColors.fg} />
            </View>
            <View style={styles.flex}>
              <Text numberOfLines={2} style={[styles.pdfTitle, { color: palette.ink }]}>
                {displayTitle}
              </Text>
              <Text style={[styles.metaText, { color: palette.muted }]}>
                PDF document · {formatBytes(artifact.sizeBytes)} · {versionLabel}
              </Text>
              <Text style={[styles.metaText, { color: mediaDataUri ? palette.success : palette.warning }]}>
                {mediaDataUri
                  ? "Ready for native share or preview"
                  : artifact.truncated
                    ? "Exceeds mobile inline preview limit — open on desktop"
                    : "Metadata only"}
              </Text>
            </View>
          </View>
          {artifact.truncated ? (
            <Notice
              tone="info"
              text={`This PDF (${formatBytes(artifact.sizeBytes)}) is larger than the ${formatBytes(artifact.inlineLimitBytes)} inline limit. Open it on your computer for full multi-page rendering.`}
            />
          ) : null}
        </View>
      );
    }

    // Markdown or plain text
    if (artifact.kind === "markdown") {
      return (
        <View style={styles.bodyStack} testID="artifact-markdown-preview">
          {artifact.truncated ? (
            <Notice
              tone="info"
              text={`Preview truncated at ${formatBytes(artifact.inlineLimitBytes)}. Open on desktop for the full document.`}
            />
          ) : null}
          {artifact.text && artifact.text.trim().length > 0 ? (
            <Markdown text={artifact.text} />
          ) : (
            <Text style={[styles.metaText, { color: palette.muted }]}>This document is empty.</Text>
          )}
        </View>
      );
    }

    return (
      <View style={styles.bodyStack} testID="artifact-text-preview">
        {artifact.truncated ? (
          <Notice
            tone="info"
            text={`Preview truncated at ${formatBytes(artifact.inlineLimitBytes)}.`}
          />
        ) : null}
        <ScrollView
          horizontal
          style={[styles.codeScroll, { backgroundColor: palette.terminal, borderColor: palette.border }]}
          contentContainerStyle={styles.codeScrollContent}
        >
          <Text selectable style={styles.codeText}>
            {artifact.text || "(Empty artifact)"}
          </Text>
        </ScrollView>
      </View>
    );
  };

  return (
    <>
      <Card testID="artifact-preview-card">
        {/* Toolbar Header */}
        <View
          style={[
            styles.toolbar,
            { backgroundColor: palette.raised, borderBottomColor: palette.border },
          ]}
        >
          <View style={styles.toolbarLeft}>
            <View
              style={[
                styles.kindBadgeIcon,
                { backgroundColor: kindColors.bg, borderColor: kindColors.border },
              ]}
            >
              {renderKindIcon()}
            </View>
            <View style={styles.flex}>
              <Text numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                {displayTitle}
              </Text>
              <View style={styles.metaRow}>
                <View style={[styles.kindPill, { backgroundColor: kindColors.bg }]}>
                  <Text style={[styles.kindPillText, { color: kindColors.fg }]}>{kindMeta.label}</Text>
                </View>
                <Text numberOfLines={1} style={[styles.metaText, { color: palette.muted }]}>
                  {kindMeta.viewerHint}
                  {updatedAgo ? ` · ${updatedAgo}` : ""} · {formatBytes(artifact.sizeBytes)}
                </Text>
              </View>
            </View>
          </View>

          {/* Version Switcher Pill */}
          <Pressable
            testID="artifact-version-button"
            accessibilityRole="button"
            accessibilityLabel={`Switch artifact version, currently ${versionLabel}`}
            disabled={sortedVersions.length <= 1 && !onSelectVersion}
            onPress={() => setVersionMenuOpen((prev) => !prev)}
            style={({ pressed }) => [
              styles.versionPill,
              {
                backgroundColor: palette.card,
                borderColor: versionMenuOpen ? palette.accent : palette.border,
                opacity: pressed ? 0.75 : 1,
              },
            ]}
          >
            <History size={13} color={palette.accent} />
            <Text style={[styles.versionText, { color: palette.ink }]}>{versionLabel}</Text>
            <ChevronDown size={14} color={palette.muted} />
          </Pressable>
        </View>

        {/* Version Switcher Drawer */}
        {versionMenuOpen ? (
          <View
            testID="artifact-version-list"
            style={[
              styles.versionDrawer,
              { backgroundColor: palette.page, borderBottomColor: palette.border },
            ]}
          >
            {sortedVersions.map((ver) => {
              const active = ver.version === artifact.version;
              const verLatest = ver.version === artifact.latestVersion;
              const verAgo = formatRelativeTimeAgo(ver.createdAt);
              const note = "note" in ver ? ver.note : null;
              return (
                <Pressable
                  key={ver.version}
                  testID={`artifact-version-option-${ver.version}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => {
                    setVersionMenuOpen(false);
                    if (ver.version !== artifact.version) {
                      onSelectVersion?.(ver.version);
                    }
                  }}
                  style={[
                    styles.versionOption,
                    {
                      backgroundColor: active ? palette.selected : "transparent",
                      borderColor: active ? palette.accent : "transparent",
                    },
                  ]}
                >
                  <View style={styles.flex}>
                    <Text style={[styles.versionOptionTitle, { color: palette.ink }]}>
                      v{ver.version}
                      {verLatest ? " · Latest" : ""}
                    </Text>
                    <Text numberOfLines={1} style={[styles.metaText, { color: palette.muted }]}>
                      {formatBytes(ver.sizeBytes)}
                      {verAgo ? ` · ${verAgo}` : ""}
                      {note ? ` · ${note}` : ""}
                    </Text>
                  </View>
                  {active ? <Check size={16} color={palette.accent} /> : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* Team artifact note if present */}
        {isTeamArtifact(artifact) && artifact.note ? (
          <View style={[styles.teamNoteBar, { borderBottomColor: palette.border }]}>
            <Text style={[styles.metaText, { color: palette.muted }]}>{artifact.note}</Text>
          </View>
        ) : null}

        {/* Content Body */}
        <View style={styles.body}>{renderPreviewBody()}</View>

        {/* Footer Actions */}
        <View style={[styles.footer, { borderTopColor: palette.border }]}>
          <View style={styles.footerButtons}>
            {artifact.kind !== "pdf" ? (
              <Pressable
                testID="artifact-fullscreen-button"
                accessibilityRole="button"
                accessibilityLabel="Open fullscreen preview"
                onPress={() => {
                  setImageZoomed(false);
                  setFullscreenOpen(true);
                }}
                style={({ pressed }) => [
                  styles.smallPillButton,
                  {
                    backgroundColor: palette.raised,
                    borderColor: palette.border,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Maximize2 size={14} color={palette.ink} />
                <Text style={[styles.smallPillText, { color: palette.ink }]}>Fullscreen</Text>
              </Pressable>
            ) : null}

            <Pressable
              testID="artifact-copy-button"
              accessibilityRole="button"
              accessibilityLabel={copied ? "Copied artifact" : "Copy artifact"}
              onPress={() => void handleCopy()}
              style={({ pressed }) => [
                styles.smallPillButton,
                {
                  backgroundColor: palette.card,
                  borderColor: palette.border,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              {copied ? (
                <Check size={14} color={palette.success} />
              ) : (
                <Copy size={14} color={palette.muted} />
              )}
              <Text style={[styles.smallPillText, { color: copied ? palette.success : palette.muted }]}>
                {copied ? "Copied" : "Copy"}
              </Text>
            </Pressable>

            <Pressable
              testID="artifact-share-button"
              accessibilityRole="button"
              accessibilityLabel="Share artifact"
              onPress={() => void handleShare()}
              style={({ pressed }) => [
                styles.smallPillButton,
                styles.pushRight,
                {
                  backgroundColor: palette.card,
                  borderColor: palette.border,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Share2 size={14} color={palette.muted} />
              <Text style={[styles.smallPillText, { color: palette.muted }]}>Share</Text>
            </Pressable>
          </View>

          {shareNote ? (
            <Text style={[styles.metaText, { color: palette.muted }]}>{shareNote}</Text>
          ) : null}

          {isTeamArtifact(artifact) && artifact.isTemplate && onStartFromTemplate ? (
            <View style={[styles.templateCtaWrap, { borderColor: accentColors.border }]}>
              <Button
                testID="preview-start-from-template-button"
                label="Start session from Team Template"
                disabled={!canDrive}
                icon={(color) => <Sparkles size={16} color={color} />}
                onPress={() => onStartFromTemplate(artifact)}
              />
            </View>
          ) : null}
        </View>
      </Card>

      {/* Fullscreen Preview Modal */}
      <Modal
        visible={fullscreenOpen}
        animationType="fade"
        transparent={artifact.kind === "image"}
        onRequestClose={() => setFullscreenOpen(false)}
      >
        <View
          testID="artifact-fullscreen-modal"
          style={[
            styles.fullscreenRoot,
            {
              backgroundColor:
                artifact.kind === "image" ? "rgba(0,0,0,0.94)" : palette.page,
            },
          ]}
        >
          <View
            style={[
              styles.fullscreenHeader,
              {
                borderBottomColor:
                  artifact.kind === "image" ? "rgba(255,255,255,0.14)" : palette.border,
              },
            ]}
          >
            <View style={styles.flex}>
              <Text
                numberOfLines={1}
                style={[
                  styles.fullscreenTitle,
                  { color: artifact.kind === "image" ? "#ffffff" : palette.ink },
                ]}
              >
                {displayTitle}
              </Text>
              <Text
                style={[
                  styles.metaText,
                  { color: artifact.kind === "image" ? "#b4b4bc" : palette.muted },
                ]}
              >
                {kindMeta.label} · {versionLabel}
              </Text>
            </View>

            {artifact.kind === "image" && mediaDataUri ? (
              <Pressable
                testID="artifact-fullscreen-zoom-toggle"
                accessibilityRole="button"
                accessibilityLabel={imageZoomed ? "Zoom out image" : "Zoom in image"}
                onPress={() => setImageZoomed((prev) => !prev)}
                style={[styles.modalIconBtn, { backgroundColor: "rgba(255,255,255,0.14)" }]}
              >
                {imageZoomed ? (
                  <ZoomOut size={18} color="#ffffff" />
                ) : (
                  <ZoomIn size={18} color="#ffffff" />
                )}
              </Pressable>
            ) : null}

            <Pressable
              testID="artifact-fullscreen-close"
              accessibilityRole="button"
              accessibilityLabel="Close fullscreen preview"
              onPress={() => setFullscreenOpen(false)}
              style={[
                styles.modalIconBtn,
                {
                  backgroundColor:
                    artifact.kind === "image" ? "rgba(255,255,255,0.14)" : palette.raised,
                },
              ]}
            >
              <X size={18} color={artifact.kind === "image" ? "#ffffff" : palette.ink} />
            </Pressable>
          </View>

          {artifact.kind === "image" && mediaDataUri ? (
            <ScrollView
              maximumZoomScale={4}
              minimumZoomScale={1}
              centerContent
              contentContainerStyle={styles.fullscreenImageScroll}
            >
              <Image
                source={{ uri: mediaDataUri }}
                accessibilityLabel={displayTitle}
                resizeMode="contain"
                style={imageZoomed ? styles.fullscreenImageZoomed : styles.fullscreenImage}
              />
            </ScrollView>
          ) : (
            <ScrollView contentContainerStyle={styles.fullscreenDocContent}>
              {artifact.kind === "markdown" && artifact.text ? (
                <Markdown text={artifact.text} />
              ) : artifact.kind === "html" ? (
                <View style={styles.bodyStack}>
                  <Notice
                    tone="success"
                    title="CSP locked · No host privileges"
                    text={
                      htmlGuard?.allowed
                        ? `Active CSP: ${htmlGuard.csp}`
                        : htmlGuard?.reason ?? "Blocked by sandbox guard."
                    }
                  />
                  {htmlGuard?.allowed && artifact.text ? (
                    <Text selectable style={[styles.codeText, { color: palette.ink }]}>
                      {artifact.text}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <Text selectable style={[styles.codeText, { color: palette.ink }]}>
                  {artifact.text || "(No inline text available)"}
                </Text>
              )}
            </ScrollView>
          )}
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  toolbar: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  toolbarLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
    minWidth: 170,
  },
  kindBadgeIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  title: { fontSize: 15, fontWeight: "600" },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2, flexWrap: "wrap" },
  kindPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  kindPillText: { fontSize: 11, fontWeight: "600" },
  metaText: { fontSize: 12, lineHeight: 17 },
  versionPill: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  versionText: { fontSize: 12.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  versionDrawer: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  versionOption: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  versionOptionTitle: { fontSize: 13.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  teamNoteBar: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: { padding: 14 },
  bodyStack: { gap: 10 },
  loadingWrap: { paddingVertical: 24, alignItems: "center", gap: 8 },
  sandboxBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sandboxTitle: { fontSize: 13, fontWeight: "600" },
  sandboxDetail: { fontSize: 11.5, marginTop: 1 },
  cspBox: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  cspLabel: { fontSize: 10.5, fontWeight: "700", letterSpacing: 0.6 },
  cspValue: { fontFamily: MONO, fontSize: 11.5, lineHeight: 16 },
  htmlSummaryCard: {
    padding: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inlineActionRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  codeScroll: {
    maxHeight: 220,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  codeScrollContent: { padding: 12 },
  codeText: { fontFamily: MONO, fontSize: 12, lineHeight: 18, color: "#e6e6eb" },
  imageFrame: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    minHeight: 200,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  inlineImage: { width: "100%", height: 220 },
  imageOverlayBadge: {
    position: "absolute",
    right: 10,
    bottom: 10,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  imageOverlayText: { fontSize: 11.5, fontWeight: "600" },
  pdfCard: {
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  pdfIconBox: {
    width: 44,
    height: 44,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  pdfTitle: { fontSize: 14.5, fontWeight: "600", marginBottom: 2 },
  footer: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  footerButtons: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  smallPillButton: {
    minHeight: 36,
    paddingHorizontal: 11,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  smallPillText: { fontSize: 13, fontWeight: "600" },
  pushRight: { marginLeft: "auto" },
  templateCtaWrap: { paddingTop: 2 },
  fullscreenRoot: { flex: 1 },
  fullscreenHeader: {
    paddingTop: 52,
    paddingHorizontal: 16,
    paddingBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fullscreenTitle: { fontSize: 16, fontWeight: "700" },
  modalIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  fullscreenImageScroll: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
  },
  fullscreenImage: { width: "100%", height: 520 },
  fullscreenImageZoomed: { width: 720, height: 900 },
  fullscreenDocContent: { padding: 16, paddingBottom: 40 },
});
