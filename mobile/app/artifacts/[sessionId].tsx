import { Buffer } from "buffer";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Code2,
  FileSpreadsheet,
  FileText,
  Film,
  FolderGit2,
  Image as ImageIcon,
  LayoutTemplate,
  MessageSquare,
  Play,
  Search,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react-native";
import type {
  ArtifactKind,
  ArtifactSummary,
  ChatArtifactItem,
  ChatArtifactKind,
  DeviceScope,
  TeamArtifactContent,
  TeamArtifactSummary,
} from "@mobile/data/host-api";
import {
  buildArtifactDataUri,
  buildTemplateStartSessionPrompt,
  DRIVER_REQUIRED_MESSAGE,
  extractChatArtifactsFromEvents,
  useArtifacts,
  type ArtifactTabScope,
} from "@mobile/data/use-artifacts-customizations";
import { readCache } from "@mobile/data/transcript-cache";
import {
  useMediaPreviewLoader,
  type MediaPreviewEntry,
  type MediaPreviewLoader,
} from "@mobile/data/use-transcript-tools";
import { useApp } from "@mobile/state/AppProvider";
import { requestMessageJump } from "@mobile/state/message-jump";
import { hostDisplayName } from "@mobile/store/host-name";
import { GlassIconButton } from "@mobile/ui/glass";
import { Notice } from "@mobile/ui/Notice";
import { Button, EmptyState } from "@mobile/ui/primitives";
import { withTextSizePage } from "@mobile/ui/text-size";
import { useTheme } from "@mobile/ui/theme";
import { MediaPreviewProvider } from "@mobile/ui/transcript-tools/MediaPreviewRow";
import {
  ArtifactPreviewCard,
  type LocalPreviewArtifact,
} from "@mobile/components/host-admin/ArtifactPreviewCard";
import {
  artifactKindMeta,
  formatBytes,
  formatRelativeTimeAgo,
  hostAdminTone,
  type ToneStyle,
} from "@mobile/components/host-admin/format";

type LocalCategoryFilter = "all" | "media" | "docs" | "published";
type AnyLocalKind = ArtifactKind | ChatArtifactKind;

type ArtifactListRow =
  | { rowKey: string; rowType: "section_header"; title: string; meta: string; testID?: string }
  | { rowKey: string; rowType: "chat_item"; item: ChatArtifactItem; isFirst: boolean; isLast: boolean }
  | { rowKey: string; rowType: "published_item"; item: ArtifactSummary; isFirst: boolean; isLast: boolean }
  | { rowKey: string; rowType: "team_item"; item: TeamArtifactSummary; isFirst: boolean; isLast: boolean };

function isMediaKind(kind: AnyLocalKind): boolean {
  return kind === "image" || kind === "video";
}

function isDocKind(kind: AnyLocalKind): boolean {
  return !isMediaKind(kind);
}

function fileExtensionBadge(filename: string, kind: AnyLocalKind): string {
  const dot = filename.lastIndexOf(".");
  if (dot > 0 && dot < filename.length - 1) {
    const ext = filename.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    if (ext.length > 0 && ext.length <= 5) return ext;
  }
  switch (kind) {
    case "video":
      return "VID";
    case "image":
      return "IMG";
    case "pdf":
      return "PDF";
    case "markdown":
      return "MD";
    case "html":
      return "HTML";
    case "excalidraw":
      return "DRAW";
    case "document":
      return "DOC";
    case "text":
    default:
      return "TXT";
  }
}

function isTextualContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "image/svg+xml"
  );
}

function decodeDataUriText(uri: string): string | null {
  if (!uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const header = uri.slice(5, comma).toLowerCase();
  const body = uri.slice(comma + 1);
  try {
    if (header.includes(";base64")) {
      return Buffer.from(body, "base64").toString("utf8");
    }
    return decodeURIComponent(body);
  } catch {
    return null;
  }
}

async function readChatDocumentFileText(uri: string): Promise<string | null> {
  if (uri.startsWith("data:")) return decodeDataUriText(uri);
  if (!uri.startsWith("file:")) return null;
  try {
    const fsMod = (await import("expo-file-system")) as {
      File?: new (fileUri: string) => { text?: () => Promise<string> | string };
    };
    if (!fsMod.File) return null;
    const file = new fsMod.File(uri);
    if (typeof file.text !== "function") return null;
    return await file.text();
  } catch {
    return null;
  }
}

function shouldDecodeChatItemText(item: ChatArtifactItem, contentType: string): boolean {
  return (
    item.kind === "markdown" ||
    item.kind === "html" ||
    item.kind === "text" ||
    (item.kind === "document" && isTextualContentType(contentType))
  );
}

function buildChatItemPreviewArtifact(
  sessionId: string,
  item: ChatArtifactItem,
  entry: MediaPreviewEntry,
  resolvedFileText?: string | null,
): LocalPreviewArtifact {
  const loaded = entry.status === "loaded" ? entry : null;
  const contentType = loaded?.mediaType || item.contentType;
  const shouldDecodeText = shouldDecodeChatItemText(item, contentType);
  const text = loaded && shouldDecodeText
    ? decodeDataUriText(loaded.uri) ?? resolvedFileText ?? null
    : null;

  return {
    sessionId,
    id: item.id,
    slug: item.id,
    title: item.title || item.filename,
    version: 1,
    latestVersion: 1,
    kind: item.kind,
    contentType,
    filename: item.filename,
    relativePath: item.filename,
    sizeBytes: loaded?.sizeBytes ?? item.sizeBytes ?? 0,
    createdAt: item.createdAt,
    truncated: entry.status === "oversized",
    inlineLimitBytes: 512_000,
    text,
    dataBase64: null,
    sandboxCsp: item.kind === "html" ? null : null,
    localUri: loaded?.uri ?? null,
    stream: loaded?.stream,
    downloading: loaded?.downloading,
    loadedBytes: loaded?.loadedBytes,
  };
}

const ArtifactRowThumbnail = memo(function ArtifactRowThumbnail({
  kind,
  filename,
  previewPath,
  directUri,
  loader,
  colors,
}: {
  kind: AnyLocalKind;
  filename: string;
  previewPath?: string | null;
  directUri?: string | null;
  loader: MediaPreviewLoader;
  colors: ToneStyle;
}) {
  const { palette } = useTheme();
  const shouldLoadImage = Boolean(previewPath && loader.supported && kind === "image");
  const shouldLoadVideoThumb = Boolean(previewPath && loader.supported && kind === "video" && !directUri);

  const loadImage = loader.load;
  const loadVideoThumb = loader.loadThumbnail;
  useEffect(() => {
    if (shouldLoadImage && previewPath) {
      void loadImage(previewPath);
    }
  }, [loadImage, previewPath, shouldLoadImage]);

  useEffect(() => {
    if (shouldLoadVideoThumb && previewPath) {
      // NEVER download full 40-190 MB videos for list thumbnails; only request
      // lightweight host-extracted poster frames through the concurrency queue.
      void loadVideoThumb?.(previewPath);
    }
  }, [loadVideoThumb, previewPath, shouldLoadVideoThumb]);

  const entry = previewPath && loader.supported ? loader.get(previewPath) : null;
  const thumbEntry = previewPath && loader.supported && kind === "video"
    ? loader.getThumbnail?.(previewPath) ?? null
    : null;
  const resolvedUri =
    directUri ??
    (kind === "video"
      ? (thumbEntry?.status === "loaded" ? thumbEntry.uri : null)
      : (entry?.status === "loaded" ? entry.uri : null));
  const ext = fileExtensionBadge(filename, kind);

  if (kind === "image") {
    return (
      <View
        testID="artifact-image-thumbnail"
        style={[
          styles.thumbFrame,
          { backgroundColor: colors.bg, borderColor: colors.border },
        ]}
      >
        {resolvedUri ? (
          <Image
            source={{ uri: resolvedUri }}
            accessibilityLabel={filename}
            resizeMode="cover"
            style={styles.thumbImage}
          />
        ) : entry?.status === "loading" ? (
          <ActivityIndicator size="small" color={colors.fg} />
        ) : (
          <View style={styles.thumbFallback}>
            <ImageIcon size={18} color={colors.fg} />
            <Text style={[styles.thumbExt, { color: colors.fg }]}>{ext}</Text>
          </View>
        )}
      </View>
    );
  }

  if (kind === "video") {
    return (
      <View
        testID="artifact-video-thumbnail"
        style={[
          styles.thumbFrame,
          styles.videoThumbFrame,
          { borderColor: colors.border },
        ]}
      >
        {resolvedUri && (resolvedUri.startsWith("data:image/") || !resolvedUri.endsWith(".mp4")) ? (
          <Image
            source={{ uri: resolvedUri }}
            accessibilityLabel={filename}
            resizeMode="cover"
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        <View style={styles.videoPlayCircle}>
          {entry?.status === "loading" ? (
            <ActivityIndicator size="small" color="#ffffff" />
          ) : (
            <Play size={16} color="#ffffff" fill="#ffffff" />
          )}
        </View>
        <View style={[styles.videoExtBadge, { backgroundColor: "rgba(0,0,0,0.72)" }]}>
          <Text style={styles.videoExtText}>{ext}</Text>
        </View>
      </View>
    );
  }

  const renderDocIcon = () => {
    switch (kind) {
      case "pdf":
        return <FileSpreadsheet size={18} color={colors.fg} />;
      case "html":
        return <Code2 size={18} color={colors.fg} />;
      case "markdown":
      case "document":
      case "excalidraw":
      case "text":
      default:
        return <FileText size={18} color={colors.fg} />;
    }
  };

  return (
    <View
      testID="artifact-doc-thumbnail"
      style={[
        styles.thumbFrame,
        styles.docThumbFrame,
        { backgroundColor: colors.bg, borderColor: colors.border },
      ]}
    >
      {renderDocIcon()}
      <View style={[styles.docExtPill, { backgroundColor: palette.card, borderColor: colors.border }]}>
        <Text style={[styles.docExtText, { color: colors.fg }]}>{ext}</Text>
      </View>
    </View>
  );
});

function ArtifactsBrowserScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    sessionId?: string;
    hostId?: string;
    tabId?: string;
    title?: string;
    orgId?: string;
    scope?: string;
    slug?: string;
  }>();
  const app = useApp();
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();

  const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
  const routeHostId = typeof params.hostId === "string" ? params.hostId : app.activeHost?.id ?? "";
  const routeTabId = typeof params.tabId === "string" ? params.tabId : null;
  const initialSlug = typeof params.slug === "string" && params.slug.trim() ? params.slug.trim() : null;
  const sessionTitle = typeof params.title === "string" && params.title.trim() ? params.title.trim() : null;
  const connected = app.connectionStage === "connected" && Boolean(app.activeHost);
  const hostName = app.activeHost ? hostDisplayName(app.activeHost) : "Connected machine";

  const [deviceScope, setDeviceScope] = useState<DeviceScope | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [localFilter, setLocalFilter] = useState<LocalCategoryFilter>("all");
  const [selectedChatItem, setSelectedChatItem] = useState<ChatArtifactItem | null>(null);
  const [fallbackChatItems, setFallbackChatItems] = useState<ChatArtifactItem[]>([]);
  const [publishedThumbUris, setPublishedThumbUris] = useState<Record<string, string>>({});
  const [startingTemplateId, setStartingTemplateId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const listRef = useRef<FlatList<ArtifactListRow> | null>(null);
  const activeVideoPathRef = useRef<string | null>(null);

  const mediaLoaderApi = useMemo(
    () =>
      connected &&
      typeof app.api?.hasTranscriptTools === "function" &&
      typeof app.api?.mediaPreview === "function" &&
      typeof app.api?.onFeaturesChanged === "function"
        ? app.api
        : null,
    [app.api, connected],
  );
  const mediaLoader = useMediaPreviewLoader(mediaLoaderApi, sessionId || null);

  const artifacts = useArtifacts({
    api: connected ? app.api : null,
    sessionId: sessionId || null,
    orgId: typeof params.orgId === "string" ? params.orgId : undefined,
    includeTemplates: true,
    autoLoad: connected,
    initialSlug,
    fallbackChatItems,
  });

  // Older-host fallback: when `artifacts.list` omits `chatItems`, extract conversation
  // media/videos/documents from cached transcripts (or `app.api.tail`) so the Artifacts
  // tab still shows them with thumbnails and "Go to message" before the host restarts.
  const sessionTabsKey = useMemo(() => {
    const summary = app.sessions?.find((s) => s.id === sessionId);
    const tabs = summary?.tabs?.length
      ? summary.tabs.slice(0, 6).map((t) => `${t.id}:${t.title ?? ""}`)
      : routeTabId
        ? [`${routeTabId}:`]
        : [];
    return tabs.join("|");
  }, [app.sessions, routeTabId, sessionId]);

  useEffect(() => {
    if (!connected || !sessionId || !artifacts.supported || artifacts.loading) return;
    if (artifacts.hasHostChatItems) {
      setFallbackChatItems([]);
      return;
    }
    const summary = app.sessions?.find((s) => s.id === sessionId);
    const tabs: { id: string; title?: string | null }[] = summary?.tabs?.length
      ? summary.tabs.slice(0, 6).map((t) => ({ id: t.id, title: t.title ?? null }))
      : routeTabId
        ? [{ id: routeTabId, title: null }]
        : [];
    if (tabs.length === 0) {
      setFallbackChatItems([]);
      return;
    }

    let cancelled = false;
    void (async () => {
      const collected: ChatArtifactItem[] = [];
      for (const tab of tabs) {
        if (cancelled) return;
        let events =
          routeHostId
            ? (await readCache(routeHostId, sessionId, tab.id).catch(() => null))?.events ?? []
            : [];
        if (events.length === 0 && typeof app.api?.tail === "function") {
          const page = await app.api.tail(sessionId, tab.id).catch(() => null);
          if (page?.events?.length) events = page.events;
        }
        if (events.length > 0) {
          collected.push(...extractChatArtifactsFromEvents(events, tab.id, tab.title ?? null));
        }
      }
      if (!cancelled) setFallbackChatItems(collected);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    app.api,
    app.sessions,
    artifacts.hasHostChatItems,
    artifacts.loading,
    artifacts.supported,
    connected,
    routeHostId,
    routeTabId,
    sessionId,
    sessionTabsKey,
  ]);

  useEffect(() => {
    if (params.scope === "team" || params.scope === "local") {
      artifacts.setScope(params.scope);
    }
  }, [params.scope]);

  // Cache thumbnail URIs for loaded published image/video artifacts so list rows show real previews.
  useEffect(() => {
    const selected = artifacts.selectedLocal;
    if (!selected || (selected.kind !== "image" && selected.kind !== "video")) return;
    const uri = buildArtifactDataUri(selected);
    if (!uri) return;
    setPublishedThumbUris((prev) => (prev[selected.slug] === uri ? prev : { ...prev, [selected.slug]: uri }));
  }, [artifacts.selectedLocal]);

  // Ensure the active non-playback chat item loads its media/document payload via MediaPreviewLoader.
  // Video and audio load on explicit user tap (never automatically on mount) so opening the tab never
  // triggers a surprise 100+ MB download.
  const mediaLoad = mediaLoader.load;
  const mediaSupported = mediaLoader.supported;
  const mediaRetain = mediaLoader.retain;
  const mediaCancel = mediaLoader.cancel;
  const selectedMediaPath = artifacts.scope === "local" ? selectedChatItem?.previewPath : undefined;
  useEffect(() => {
    if (!selectedMediaPath || !mediaSupported) return;
    const release = mediaRetain?.(selectedMediaPath);
    return () => { mediaCancel?.(selectedMediaPath); release?.(); };
  }, [selectedMediaPath, mediaSupported, mediaRetain, mediaCancel]);
  useEffect(() => {
    if (!selectedChatItem || !mediaSupported) return;
    if (selectedChatItem.kind === "video" || /^audio\//i.test(selectedChatItem.contentType.trim())) return;
    void mediaLoad(selectedChatItem.previewPath, { priority: true });
  }, [mediaLoad, mediaSupported, selectedChatItem]);

  useEffect(() => {
    if (!connected || typeof app.api.deviceScope !== "function") {
      setDeviceScope(null);
      return;
    }
    let active = true;
    void app.api
      .deviceScope()
      .then((scope) => {
        if (active) setDeviceScope(scope);
      })
      .catch(() => {
        if (active) setDeviceScope(null);
      });
    return () => {
      active = false;
    };
  }, [app.api, connected]);

  const canDrive = deviceScope === "driver";

  const autoSelectedScopes = useRef(new Set<string>());
  // Try the initial selection once per scope. Failure or cancellation needs an explicit retry.
  useEffect(() => {
    if (!artifacts.supported || artifacts.loading || artifacts.loadingContent) return;
    const selectionKey = `${sessionId}:${artifacts.scope}`;
    if (autoSelectedScopes.current.has(selectionKey)) return;
    if (artifacts.scope === "local") {
      if (initialSlug && !artifacts.selectedLocal) return;
      if (!artifacts.selectedLocal && !selectedChatItem) {
        if (artifacts.localArtifacts.length > 0) {
          autoSelectedScopes.current.add(selectionKey);
          void artifacts.selectLocalArtifact(artifacts.localArtifacts[0]!.slug);
        } else if (artifacts.chatItems.length > 0) {
          autoSelectedScopes.current.add(selectionKey);
          setSelectedChatItem(artifacts.chatItems[0]!);
        }
      }
    } else if (!artifacts.selectedTeam && artifacts.teamArtifacts.length > 0) {
      autoSelectedScopes.current.add(selectionKey);
      void artifacts.selectTeamArtifact(artifacts.teamArtifacts[0]!.id);
    }
  }, [
    artifacts.chatItems,
    artifacts.loading,
    artifacts.loadingContent,
    artifacts.localArtifacts,
    artifacts.scope,
    artifacts.selectLocalArtifact,
    artifacts.selectTeamArtifact,
    artifacts.selectedLocal,
    artifacts.selectedTeam,
    artifacts.supported,
    artifacts.teamArtifacts,
    initialSlug,
    sessionId,
    selectedChatItem,
  ]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredLocal = useMemo(() => {
    if (!normalizedQuery) return artifacts.localArtifacts;
    return artifacts.localArtifacts.filter((item) =>
      `${item.title} ${item.slug} ${item.kind}`.toLowerCase().includes(normalizedQuery),
    );
  }, [artifacts.localArtifacts, normalizedQuery]);

  const filteredChat = useMemo(() => {
    if (!normalizedQuery) return artifacts.chatItems;
    return artifacts.chatItems.filter((item) =>
      `${item.title} ${item.filename} ${item.kind} ${item.sender} ${item.snippet ?? ""}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [artifacts.chatItems, normalizedQuery]);

  const categoryCounts = useMemo(() => {
    const mediaPublished = filteredLocal.filter((item) => isMediaKind(item.kind)).length;
    const mediaChat = filteredChat.filter((item) => isMediaKind(item.kind)).length;
    const docsPublished = filteredLocal.filter((item) => isDocKind(item.kind)).length;
    const docsChat = filteredChat.filter((item) => isDocKind(item.kind)).length;
    return {
      all: filteredLocal.length + filteredChat.length,
      media: mediaPublished + mediaChat,
      docs: docsPublished + docsChat,
      published: filteredLocal.length,
    };
  }, [filteredChat, filteredLocal]);

  const visiblePublished = useMemo(() => {
    if (localFilter === "all" || localFilter === "published") return filteredLocal;
    if (localFilter === "media") return filteredLocal.filter((item) => isMediaKind(item.kind));
    return filteredLocal.filter((item) => isDocKind(item.kind));
  }, [filteredLocal, localFilter]);

  const visibleChatItems = useMemo(() => {
    if (localFilter === "published") return [];
    if (localFilter === "all") return filteredChat;
    if (localFilter === "media") return filteredChat.filter((item) => isMediaKind(item.kind));
    return filteredChat.filter((item) => isDocKind(item.kind));
  }, [filteredChat, localFilter]);

  const filteredTeam = useMemo(() => {
    if (!normalizedQuery) return artifacts.teamArtifacts;
    return artifacts.teamArtifacts.filter((item) =>
      `${item.title} ${item.slug} ${item.kind} ${item.authorName ?? ""}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [artifacts.teamArtifacts, normalizedQuery]);

  const teamTemplates = useMemo(
    () => artifacts.teamArtifacts.filter((item) => item.isTemplate),
    [artifacts.teamArtifacts],
  );

  const selectedLocalSummary = useMemo(
    () =>
      artifacts.selectedLocal
        ? artifacts.localArtifacts.find((item) => item.slug === artifacts.selectedLocal!.slug) ?? null
        : null,
    [artifacts.localArtifacts, artifacts.selectedLocal],
  );

  const selectedTeamSummary = useMemo(
    () =>
      artifacts.selectedTeam
        ? artifacts.teamArtifacts.find((item) => item.id === artifacts.selectedTeam!.id) ?? null
        : null,
    [artifacts.teamArtifacts, artifacts.selectedTeam],
  );

  const handleScopeChange = (next: ArtifactTabScope) => {
    artifacts.setScope(next);
    setActionError(null);
    if (next === "local" && !artifacts.selectedLocal && !selectedChatItem) {
      if (artifacts.localArtifacts.length > 0) {
        void artifacts.selectLocalArtifact(artifacts.localArtifacts[0]!.slug);
      } else if (artifacts.chatItems.length > 0) {
        setSelectedChatItem(artifacts.chatItems[0]!);
      }
    } else if (next === "team" && artifacts.teamArtifacts.length > 0 && !artifacts.selectedTeam) {
      void artifacts.selectTeamArtifact(artifacts.teamArtifacts[0]!.id);
    }
  };

  const scrollToPreview = useCallback(() => {
    listRef.current?.scrollToOffset?.({ offset: 0, animated: true });
  }, []);

  const handleSelectPublished = useCallback(
    (slug: string) => {
      if (activeVideoPathRef.current) {
        mediaLoader.cancel?.(activeVideoPathRef.current);
        activeVideoPathRef.current = null;
      }
      setSelectedChatItem(null);
      void artifacts.selectLocalArtifact(slug);
      scrollToPreview();
    },
    [artifacts, mediaLoader, scrollToPreview],
  );

  const handleSelectChatItem = useCallback(
    (item: ChatArtifactItem) => {
      if (activeVideoPathRef.current && activeVideoPathRef.current !== item.previewPath) {
        mediaLoader.cancel?.(activeVideoPathRef.current);
        activeVideoPathRef.current = null;
      }
      artifacts.clearSelection();
      setSelectedChatItem(item);
      if (item.kind === "video" || /^audio\//i.test(item.contentType.trim())) {
        activeVideoPathRef.current = item.previewPath;
      }
      if (mediaLoader.supported) {
        const current = mediaLoader.get(item.previewPath);
        void mediaLoader.load(item.previewPath, { priority: true, force: current.status === "error" });
      }
      scrollToPreview();
    },
    [artifacts, mediaLoader, scrollToPreview],
  );

  const handleGoToMessage = useCallback(
    (target: { tabId?: string | null; seq: number; label?: string }) => {
      if (!sessionId) return;
      const targetTabId = target.tabId ?? routeTabId ?? null;
      requestMessageJump({
        sessionId,
        tabId: targetTabId,
        seq: target.seq,
        label: target.label,
      });
      const canGoBack = typeof router.canGoBack === "function" ? router.canGoBack() : true;
      if (canGoBack) {
        router.back();
      } else {
        router.replace({
          pathname: "/session/[sessionId]",
          params: {
            sessionId,
            ...(routeHostId ? { hostId: routeHostId } : {}),
            ...(targetTabId ? { tabId: targetTabId } : {}),
          },
        });
      }
    },
    [routeHostId, routeTabId, router, sessionId],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      await artifacts.refresh();
    } finally {
      setRefreshing(false);
    }
  }, [artifacts.refresh]);

  const navigateWithTemplate = useCallback(
    (content: TeamArtifactContent) => {
      const built = buildTemplateStartSessionPrompt(content);
      router.push({
        pathname: "/session/new",
        params: {
          templateId: content.id,
          templateSlug: content.slug,
          templateTitle: built.title,
          templateVersion: String(content.version),
          templatePrompt: built.prompt,
        },
      });
    },
    [router],
  );

  const handleStartFromTeamSummary = async (summary: TeamArtifactSummary) => {
    if (!canDrive) {
      setActionError(DRIVER_REQUIRED_MESSAGE);
      return;
    }
    setActionError(null);
    setStartingTemplateId(summary.id);
    try {
      const existing =
        artifacts.selectedTeam && artifacts.selectedTeam.id === summary.id
          ? artifacts.selectedTeam
          : await artifacts.selectTeamArtifact(summary.id);
      if (existing) {
        navigateWithTemplate(existing);
      } else {
        const fallback = buildTemplateStartSessionPrompt({
          title: summary.title,
          slug: summary.slug,
          version: summary.latestVersion,
          text: null,
          note: summary.versions[0]?.note ?? null,
        });
        router.push({
          pathname: "/session/new",
          params: {
            templateId: summary.id,
            templateSlug: summary.slug,
            templateTitle: fallback.title,
            templateVersion: String(summary.latestVersion),
            templatePrompt: fallback.prompt,
          },
        });
      }
    } finally {
      setStartingTemplateId(null);
    }
  };

  const handleStartFromTemplateContent = (content: TeamArtifactContent) => {
    if (!canDrive) {
      setActionError(DRIVER_REQUIRED_MESSAGE);
      return;
    }
    setActionError(null);
    navigateWithTemplate(content);
  };

  const selectedChatEntry: MediaPreviewEntry = selectedChatItem && mediaLoader.supported
    ? mediaLoader.get(selectedChatItem.previewPath)
    : { status: "idle" };

  // Multi-chunk chat documents arrive as local `file://` cache URIs; read their UTF-8
  // text asynchronously so Markdown, HTML, text, JSON, CSV, and SVG preview cleanly.
  const [loadedChatDocText, setLoadedChatDocText] = useState<{ uri: string; text: string | null } | null>(null);
  const selectedChatLoadedUri = selectedChatEntry.status === "loaded" ? selectedChatEntry.uri : null;
  const selectedChatMediaType = selectedChatEntry.status === "loaded"
    ? selectedChatEntry.mediaType
    : selectedChatItem?.contentType ?? "";
  const needsFileTextRead = Boolean(
    selectedChatItem &&
      selectedChatLoadedUri &&
      selectedChatLoadedUri.startsWith("file:") &&
      shouldDecodeChatItemText(selectedChatItem, selectedChatMediaType),
  );

  useEffect(() => {
    if (!needsFileTextRead || !selectedChatLoadedUri) {
      setLoadedChatDocText(null);
      return;
    }
    let active = true;
    void readChatDocumentFileText(selectedChatLoadedUri).then((text) => {
      if (active) setLoadedChatDocText({ uri: selectedChatLoadedUri, text });
    });
    return () => {
      active = false;
    };
  }, [needsFileTextRead, selectedChatLoadedUri]);

  const resolvedChatFileText =
    selectedChatLoadedUri && loadedChatDocText?.uri === selectedChatLoadedUri
      ? loadedChatDocText.text
      : null;
  const loadingChatDocText = Boolean(
    needsFileTextRead && loadedChatDocText?.uri !== selectedChatLoadedUri,
  );
  const selectedChatLoadError =
    selectedChatItem && (selectedChatEntry.status === "error" || selectedChatEntry.status === "forbidden")
      ? selectedChatEntry.message || "Could not load this file from the host."
      : null;
  const selectedChatDownloadProgress = selectedChatItem && selectedChatEntry.status === "loaded" && selectedChatEntry.downloading
    ? { loadedBytes: selectedChatEntry.loadedBytes ?? 0, totalBytes: selectedChatEntry.sizeBytes }
    : selectedChatItem && selectedChatEntry.status === "loading" && selectedChatEntry.totalBytes
      ? { loadedBytes: selectedChatEntry.loadedBytes ?? 0, totalBytes: selectedChatEntry.totalBytes }
      : null;

  const selectedChatPreview = useMemo(
    () =>
      selectedChatItem
        ? buildChatItemPreviewArtifact(sessionId, selectedChatItem, selectedChatEntry, resolvedChatFileText)
        : null,
    [resolvedChatFileText, selectedChatEntry, selectedChatItem, sessionId],
  );

  const activePreview =
    artifacts.scope === "local"
      ? selectedChatPreview ?? artifacts.selectedLocal
      : artifacts.selectedTeam;
  const activeVersions =
    artifacts.scope === "local"
      ? selectedChatPreview
        ? []
        : selectedLocalSummary?.versions ?? []
      : selectedTeamSummary?.versions ?? [];

  const activeSourceSeq =
    artifacts.scope === "local"
      ? selectedChatItem
        ? selectedChatItem.seq
        : selectedLocalSummary?.sourceSeq ?? null
      : null;
  const activeSourceTabId =
    artifacts.scope === "local"
      ? selectedChatItem
        ? selectedChatItem.tabId
        : selectedLocalSummary?.sourceTabId ?? routeTabId
      : null;
  const activeSourceSender =
    artifacts.scope === "local"
      ? selectedChatItem
        ? selectedChatItem.sender
        : selectedLocalSummary?.sourceSender ?? null
      : null;
  const activeSourceSnippet =
    artifacts.scope === "local" && selectedChatItem ? selectedChatItem.snippet ?? null : null;
  const activePreviewLabel =
    selectedChatItem?.filename ??
    artifacts.selectedLocal?.filename ??
    artifacts.selectedLocal?.title ??
    undefined;

  const accentColors = hostAdminTone(palette, "accent");
  const infoColors = hostAdminTone(palette, "info");
  const neutralColors = hostAdminTone(palette, "neutral");
  const featuredTemplate = teamTemplates[0] ?? null;
  const totalLocalCount = artifacts.localArtifacts.length + artifacts.chatItems.length;

  const renderArtifactIcon = (kind: ArtifactSummary["kind"], color: string) => {
    switch (kind) {
      case "image":
        return <ImageIcon size={18} color={color} />;
      case "video":
        return <Film size={18} color={color} />;
      case "pdf":
        return <FileSpreadsheet size={18} color={color} />;
      case "html":
        return <Code2 size={18} color={color} />;
      case "markdown":
      case "excalidraw":
      case "text":
      default:
        return <FileText size={18} color={color} />;
    }
  };

  const categoryPills: { id: LocalCategoryFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: categoryCounts.all },
    { id: "media", label: "Media", count: categoryCounts.media },
    { id: "docs", label: "Docs", count: categoryCounts.docs },
    { id: "published", label: "Published", count: categoryCounts.published },
  ];

  const listRows = useMemo<ArtifactListRow[]>(() => {
    if (artifacts.supported === false) return [];
    const rows: ArtifactListRow[] = [];
    if (artifacts.scope === "local") {
      if (visibleChatItems.length > 0) {
        rows.push({
          rowKey: "hdr:chat",
          rowType: "section_header",
          title: `CONVERSATION MEDIA & FILES · ${visibleChatItems.length}`,
          meta: "From you & agent",
          testID: "artifacts-chat-items-section",
        });
        visibleChatItems.forEach((item, index) => {
          rows.push({
            rowKey: `chat:${item.id}`,
            rowType: "chat_item",
            item,
            isFirst: index === 0,
            isLast: index === visibleChatItems.length - 1,
          });
        });
      }
      if (visiblePublished.length > 0) {
        rows.push({
          rowKey: "hdr:published",
          rowType: "section_header",
          title: `SESSION LOCAL ARTIFACTS · ${visiblePublished.length}`,
          meta: "All versions",
          testID: "artifacts-published-section",
        });
        visiblePublished.forEach((item, index) => {
          rows.push({
            rowKey: `pub:${item.id}`,
            rowType: "published_item",
            item,
            isFirst: index === 0,
            isLast: index === visiblePublished.length - 1,
          });
        });
      }
    } else if (artifacts.teamAvailable) {
      filteredTeam.forEach((item, index) => {
        rows.push({
          rowKey: `team:${item.id}`,
          rowType: "team_item",
          item,
          isFirst: index === 0,
          isLast: index === filteredTeam.length - 1,
        });
      });
    }
    return rows;
  }, [artifacts.scope, artifacts.supported, artifacts.teamAvailable, filteredTeam, visibleChatItems, visiblePublished]);

  const renderListHeader = () => (
    <View style={styles.listHeaderStack}>
      {!connected ? (
        <Notice
          tone="warning"
          title="Machine disconnected"
          text="Connect to your computer to browse local and team artifacts."
        />
      ) : null}

      {connected && artifacts.unavailableMessage ? (
        <Notice tone="info" text={artifacts.unavailableMessage} />
      ) : null}

      {artifacts.error ? <Notice tone="danger" text={artifacts.error} /> : null}
      {actionError ? <Notice tone="danger" text={actionError} /> : null}

      {connected &&
      artifacts.loading &&
      artifacts.localArtifacts.length === 0 &&
      artifacts.chatItems.length === 0 &&
      artifacts.teamArtifacts.length === 0 ? (
        <EmptyState busy title="Loading artifacts…" detail="Reading local session and team artifacts." />
      ) : null}

      {/* Active Selected Preview */}
      {activePreview ? (
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>SELECTED PREVIEW</Text>
            <Text style={[styles.sectionMeta, { color: palette.faint }]}>
              {formatBytes(activePreview.sizeBytes)}
            </Text>
          </View>

          <ArtifactPreviewCard
            artifact={activePreview}
            versions={activeVersions}
            loadingVersion={
              selectedChatItem
                ? selectedChatEntry.status === "loading" || loadingChatDocText
                : artifacts.loadingContent
            }
            loadError={selectedChatLoadError}
            disconnected={!connected}
            downloadProgress={selectedChatDownloadProgress}
            onRetryLoad={
              selectedChatItem && mediaLoader.supported
                ? () => {
                    if (selectedChatItem.kind === "video" || /^audio\//i.test(selectedChatItem.contentType.trim())) {
                      activeVideoPathRef.current = selectedChatItem.previewPath;
                    }
                    void mediaLoader.load(selectedChatItem.previewPath, { force: true, priority: true });
                  }
                : undefined
            }
            onRequestLoad={
              selectedChatItem && (selectedChatItem.kind === "video" || /^audio\//i.test(selectedChatItem.contentType.trim())) && mediaLoader.supported
                ? () => {
                    activeVideoPathRef.current = selectedChatItem.previewPath;
                    void mediaLoader.load(selectedChatItem.previewPath, { priority: true });
                  }
                : undefined
            }
            onCancelLoad={
              selectedChatItem && (selectedChatEntry.status === "loading" || (selectedChatEntry.status === "loaded" && selectedChatEntry.downloading))
                ? () => {
                    mediaLoader.cancel?.(selectedChatItem.previewPath);
                    if (activeVideoPathRef.current === selectedChatItem.previewPath) {
                      activeVideoPathRef.current = null;
                    }
                  }
                : !selectedChatItem && artifacts.selectedLocal?.downloading ? artifacts.clearSelection : undefined
            }
            canDrive={canDrive}
            hideVersionSwitcher={Boolean(selectedChatItem)}
            sourceSeq={activeSourceSeq}
            sourceSender={activeSourceSender}
            sourceSnippet={activeSourceSnippet}
            onGoToMessage={
              activeSourceSeq !== null
                ? () =>
                    handleGoToMessage({
                      tabId: activeSourceTabId,
                      seq: activeSourceSeq,
                      label: activePreviewLabel,
                    })
                : undefined
            }
            onSelectVersion={(version) => {
              if ("sessionId" in activePreview && !selectedChatItem) {
                void artifacts.selectLocalArtifact(activePreview.slug, version);
              } else if (!("sessionId" in activePreview)) {
                void artifacts.selectTeamArtifact(activePreview.id, version);
              }
            }}
            onStartFromTemplate={handleStartFromTemplateContent}
          />
        </View>
      ) : null}

      {/* Local Category Filter Pills */}
      {artifacts.scope === "local" && artifacts.supported !== false ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterRow}
        >
          {categoryPills.map((pill) => {
            const active = localFilter === pill.id;
            return (
              <Pressable
                key={pill.id}
                testID={`artifacts-filter-${pill.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setLocalFilter(pill.id)}
                style={[
                  styles.filterPill,
                  {
                    backgroundColor: active ? accentColors.bg : palette.card,
                    borderColor: active ? accentColors.border : palette.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterPillLabel,
                    { color: active ? accentColors.fg : palette.ink },
                  ]}
                >
                  {pill.label}
                </Text>
                <View
                  style={[
                    styles.filterCountPill,
                    { backgroundColor: active ? palette.card : palette.raised },
                  ]}
                >
                  <Text
                    style={[
                      styles.filterCountText,
                      { color: active ? accentColors.fg : palette.muted },
                    ]}
                  >
                    {pill.count}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Team Section Header */}
      {artifacts.scope === "team" && artifacts.supported !== false ? (
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>
              TEAM ARTIFACTS · {filteredTeam.length}
            </Text>
            <Text style={[styles.sectionMeta, { color: palette.accent }]}>
              {teamTemplates.length} {teamTemplates.length === 1 ? "template" : "templates"}
            </Text>
          </View>

          {!artifacts.teamAvailable ? (
            <Notice
              tone="info"
              text={
                artifacts.teamReason ??
                "Team artifacts are unavailable for this host right now."
              }
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const renderRow = useCallback(
    ({ item: row }: { item: ArtifactListRow }) => {
      if (row.rowType === "section_header") {
        return (
          <View style={[styles.sectionHeader, styles.listSectionHeader]} testID={row.testID}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>{row.title}</Text>
            <Text style={[styles.sectionMeta, { color: palette.faint }]}>{row.meta}</Text>
          </View>
        );
      }

      const cardEdgeStyle = [
        styles.virtualCardRow,
        { backgroundColor: palette.card, borderColor: palette.border },
        row.isFirst && styles.virtualCardFirst,
        row.isLast && styles.virtualCardLast,
        !row.isFirst && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
      ];

      if (row.rowType === "chat_item") {
        const { item } = row;
        const meta = artifactKindMeta(item.kind);
        const colors = hostAdminTone(palette, meta.tone);
        const senderColors = item.sender === "user" ? infoColors : neutralColors;
        const selected = selectedChatItem?.id === item.id;
        const ago = formatRelativeTimeAgo(item.createdAt);

        return (
          <View
            style={[
              ...cardEdgeStyle,
              styles.rowOuter,
              selected && { backgroundColor: palette.raised },
            ]}
          >
            <Pressable
              testID={`chat-artifact-row-${item.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => handleSelectChatItem(item)}
              style={({ pressed }) => [
                styles.listRowMain,
                pressed && { backgroundColor: palette.selected },
              ]}
            >
              <ArtifactRowThumbnail
                kind={item.kind}
                filename={item.filename}
                previewPath={item.previewPath}
                loader={mediaLoader}
                colors={colors}
              />

              <View style={styles.flex}>
                <View style={styles.rowTitleLine}>
                  <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                    {item.title || item.filename}
                  </Text>
                  <View
                    style={[
                      styles.senderBadge,
                      {
                        backgroundColor: senderColors.bg,
                        borderColor: senderColors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.senderBadgeText, { color: senderColors.fg }]}>
                      {item.sender === "user" ? "You" : "Agent"}
                    </Text>
                  </View>
                </View>

                <Text numberOfLines={1} style={[styles.rowSubtitle, { color: palette.muted }]}>
                  {meta.label}
                  {item.sizeBytes != null ? ` · ${formatBytes(item.sizeBytes)}` : ""}
                  {ago ? ` · ${ago}` : ""}
                </Text>

                {item.snippet?.trim() ? (
                  <Text numberOfLines={1} style={[styles.rowSnippet, { color: palette.faint }]}>
                    {item.snippet.trim()}
                  </Text>
                ) : null}
              </View>
            </Pressable>

            <View style={styles.rowActionWrap}>
              <Pressable
                testID={`chat-artifact-go-to-message-${item.id}`}
                accessibilityRole="button"
                accessibilityLabel={`Go to message for ${item.filename}`}
                onPress={() =>
                  handleGoToMessage({
                    tabId: item.tabId,
                    seq: item.seq,
                    label: item.filename,
                  })
                }
                style={({ pressed }) => [
                  styles.rowJumpButton,
                  {
                    backgroundColor: accentColors.bg,
                    borderColor: accentColors.border,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <MessageSquare size={12} color={accentColors.fg} />
                <Text style={[styles.rowJumpText, { color: accentColors.fg }]}>
                  Go to message
                </Text>
                <ArrowUpRight size={12} color={accentColors.fg} />
              </Pressable>
            </View>
          </View>
        );
      }

      if (row.rowType === "published_item") {
        const { item } = row;
        const meta = artifactKindMeta(item.kind);
        const colors = hostAdminTone(palette, meta.tone);
        const selected = !selectedChatItem && artifacts.selectedLocal?.slug === item.slug;
        const latestVer =
          item.versions.find((v) => v.version === item.latestVersion) ??
          item.versions[0];
        const ago = formatRelativeTimeAgo(item.updatedAt);
        const displayName = latestVer?.filename || item.title;
        const hasMessageJump = item.sourceSeq !== undefined && item.sourceSeq !== null;

        return (
          <View
            style={[
              ...cardEdgeStyle,
              styles.rowOuter,
              selected && { backgroundColor: palette.raised },
            ]}
          >
            <Pressable
              testID={`local-artifact-row-${item.slug}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => handleSelectPublished(item.slug)}
              style={({ pressed }) => [
                styles.listRowMain,
                pressed && { backgroundColor: palette.selected },
              ]}
            >
              <ArtifactRowThumbnail
                kind={item.kind}
                filename={displayName}
                directUri={publishedThumbUris[item.slug] ?? null}
                loader={mediaLoader}
                colors={colors}
              />

              <View style={styles.flex}>
                <View style={styles.rowTitleLine}>
                  <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                    {displayName}
                  </Text>
                  <View style={[styles.kindPill, { backgroundColor: colors.bg }]}>
                    <Text style={[styles.kindPillText, { color: colors.fg }]}>
                      {meta.label}
                    </Text>
                  </View>
                </View>
                <Text numberOfLines={1} style={[styles.rowSubtitle, { color: palette.muted }]}>
                  v{item.latestVersion} · {meta.viewerHint}
                  {latestVer ? ` · ${formatBytes(latestVer.sizeBytes)}` : ""}
                  {ago ? ` · ${ago}` : ""}
                </Text>

                {item.kind === "html" ? (
                  <View
                    style={[
                      styles.cspChip,
                      { backgroundColor: palette.raised, borderColor: palette.border },
                    ]}
                  >
                    <ShieldCheck size={12} color={palette.success} />
                    <Text style={[styles.cspChipText, { color: palette.muted }]}>
                      CSP locked · No host privileges
                    </Text>
                  </View>
                ) : null}
              </View>

              {!hasMessageJump ? <ChevronRight size={17} color={palette.faint} /> : null}
            </Pressable>

            {hasMessageJump ? (
              <View style={styles.rowActionWrap}>
                <Pressable
                  testID={`local-artifact-go-to-message-${item.slug}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Go to message for ${displayName}`}
                  onPress={() =>
                    handleGoToMessage({
                      tabId: item.sourceTabId ?? routeTabId,
                      seq: item.sourceSeq!,
                      label: displayName,
                    })
                  }
                  style={({ pressed }) => [
                    styles.rowJumpButton,
                    {
                      backgroundColor: accentColors.bg,
                      borderColor: accentColors.border,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <MessageSquare size={12} color={accentColors.fg} />
                  <Text style={[styles.rowJumpText, { color: accentColors.fg }]}>
                    Go to message
                  </Text>
                  <ArrowUpRight size={12} color={accentColors.fg} />
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      }

      // team_item
      const { item } = row;
      const meta = artifactKindMeta(item.kind);
      const colors = hostAdminTone(palette, item.isTemplate ? "accent" : meta.tone);
      const selected = artifacts.selectedTeam?.id === item.id;
      const latestVer =
        item.versions.find((v) => v.version === item.latestVersion) ??
        item.versions[0];
      const ago = formatRelativeTimeAgo(item.updatedAt);

      return (
        <View style={cardEdgeStyle}>
          <Pressable
            testID={`team-artifact-row-${item.id}`}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => {
              void artifacts.selectTeamArtifact(item.id);
              scrollToPreview();
            }}
            style={({ pressed }) => [
              styles.listRow,
              selected && { backgroundColor: palette.raised },
              pressed && { backgroundColor: palette.selected },
            ]}
          >
            <View
              style={[
                styles.rowIconBox,
                { backgroundColor: colors.bg, borderColor: colors.border },
              ]}
            >
              {item.isTemplate ? (
                <LayoutTemplate size={18} color={colors.fg} />
              ) : (
                renderArtifactIcon(item.kind, colors.fg)
              )}
            </View>

            <View style={styles.flex}>
              <View style={styles.rowTitleLine}>
                <Text numberOfLines={1} style={[styles.rowTitle, { color: palette.ink }]}>
                  {item.title}
                </Text>
                <View style={[styles.kindPill, { backgroundColor: colors.bg }]}>
                  <Text style={[styles.kindPillText, { color: colors.fg }]}>
                    {item.isTemplate ? `v${item.latestVersion} · Template` : meta.label}
                  </Text>
                </View>
              </View>
              <Text numberOfLines={1} style={[styles.rowSubtitle, { color: palette.muted }]}>
                v{item.latestVersion}
                {item.authorName ? ` · ${item.authorName}` : ""}
                {latestVer ? ` · ${formatBytes(latestVer.sizeBytes)}` : ""}
                {ago ? ` · ${ago}` : ""}
              </Text>
              {item.kind === "html" ? (
                <View
                  style={[
                    styles.cspChip,
                    { backgroundColor: palette.raised, borderColor: palette.border },
                  ]}
                >
                  <ShieldCheck size={12} color={palette.success} />
                  <Text style={[styles.cspChipText, { color: palette.muted }]}>
                    CSP locked · No host privileges
                  </Text>
                </View>
              ) : null}
            </View>

            <ChevronRight size={17} color={palette.faint} />
          </Pressable>
        </View>
      );
    },
    [
      accentColors.bg,
      accentColors.border,
      accentColors.fg,
      artifacts,
      handleGoToMessage,
      handleSelectChatItem,
      handleSelectPublished,
      infoColors,
      mediaLoader,
      neutralColors,
      palette,
      publishedThumbUris,
      routeTabId,
      scrollToPreview,
      selectedChatItem?.id,
    ],
  );

  const renderListFooter = () => (
    <View style={styles.listFooterStack}>
      {artifacts.scope === "local" &&
      artifacts.supported !== false &&
      visiblePublished.length === 0 &&
      visibleChatItems.length === 0 &&
      !artifacts.loading ? (
        <EmptyState
          title="No local artifacts"
          detail={
            normalizedQuery
              ? "No artifacts match your filter."
              : localFilter !== "all"
                ? "No items match this category filter yet."
                : "Photos, videos, documents, and published specs from this session appear here."
          }
        />
      ) : null}

      {artifacts.scope === "team" &&
      artifacts.supported !== false &&
      artifacts.teamAvailable &&
      filteredTeam.length === 0 &&
      !artifacts.loading ? (
        <EmptyState
          title="No team artifacts yet"
          detail={
            normalizedQuery
              ? "No team artifacts match your filter."
              : "Shared specs and reusable session templates published to your organization appear here."
          }
        />
      ) : null}

      {/* Featured Team Session Template CTA Card (41.01) */}
      {featuredTemplate && artifacts.supported !== false ? (
        <View style={styles.section} testID="team-template-cta-section">
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: palette.muted }]}>TEAM TEMPLATES</Text>
            <Text style={[styles.sectionMeta, { color: palette.accent }]}>
              {teamTemplates.length} shared
            </Text>
          </View>

          <View
            style={[
              styles.templateCard,
              { backgroundColor: palette.card, borderColor: accentColors.border },
            ]}
          >
            <View style={styles.templateHeader}>
              <View
                style={[
                  styles.templateIconBox,
                  { backgroundColor: accentColors.bg, borderColor: accentColors.border },
                ]}
              >
                <LayoutTemplate size={20} color={accentColors.fg} />
              </View>
              <View style={styles.flex}>
                <View style={styles.rowTitleLine}>
                  <Text style={[styles.templateTitle, { color: palette.ink }]}>
                    {featuredTemplate.title}
                  </Text>
                  <View style={[styles.kindPill, { backgroundColor: accentColors.bg }]}>
                    <Text style={[styles.kindPillText, { color: accentColors.fg }]}>
                      v{featuredTemplate.latestVersion} · Team
                    </Text>
                  </View>
                </View>
                <Text style={[styles.templateDesc, { color: palette.muted }]}>
                  {featuredTemplate.versions[0]?.note ||
                    "Seeds a fresh session with this shared team template."}
                </Text>
              </View>
            </View>

            <Button
              testID="start-session-from-template-button"
              label={
                startingTemplateId === featuredTemplate.id
                  ? "Opening template…"
                  : "Start session from Team Template"
              }
              disabled={!canDrive || startingTemplateId !== null}
              icon={(color) => <Sparkles size={16} color={color} />}
              onPress={() => void handleStartFromTeamSummary(featuredTemplate)}
            />

            {!canDrive ? (
              <Text style={[styles.viewerHint, { color: palette.muted }]}>
                Driver permission is required to start sessions from team templates.
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );

  return (
    <MediaPreviewProvider loader={mediaLoader}>
      <View style={[styles.page, { backgroundColor: palette.page }]}>
        <Stack.Screen options={{ title: "Artifacts", headerShown: false }} />

        {/* Sticky Header */}
        <View
          style={[
            styles.header,
            {
              paddingTop: insets.top + 6,
              backgroundColor: palette.page,
              borderBottomColor: palette.border,
            },
          ]}
        >
          <View style={styles.headerTop}>
            <GlassIconButton
              label="Back to session"
              size={40}
              icon={<ChevronLeft size={22} color={palette.ink} strokeWidth={2.2} />}
              onPress={() => router.back()}
            />

            <View style={styles.flex}>
              <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
                Artifacts
              </Text>
              <View style={styles.subtitleRow}>
                <View
                  style={[
                    styles.dot,
                    { backgroundColor: connected ? palette.success : palette.warning },
                  ]}
                />
                <Text numberOfLines={1} style={[styles.subtitle, { color: palette.muted }]}>
                  {sessionTitle ? `${sessionTitle} · ${hostName}` : hostName}
                </Text>
              </View>
            </View>

            <GlassIconButton
              testID="artifacts-search-toggle"
              label={searchOpen ? "Close search" : "Filter artifacts"}
              size={40}
              icon={
                searchOpen ? (
                  <X size={18} color={palette.ink} />
                ) : (
                  <Search size={18} color={palette.ink} />
                )
              }
              onPress={() => {
                setSearchOpen((prev) => {
                  if (prev) setQuery("");
                  return !prev;
                });
              }}
            />
          </View>

          {searchOpen ? (
            <View
              style={[
                styles.searchBar,
                { backgroundColor: palette.raised, borderColor: palette.border },
              ]}
            >
              <Search size={15} color={palette.muted} />
              <TextInput
                testID="artifacts-search-input"
                accessibilityLabel="Filter artifacts"
                value={query}
                onChangeText={setQuery}
                placeholder="Filter by name, slug, or type…"
                placeholderTextColor={palette.faint}
                autoCapitalize="none"
                style={[styles.searchInput, { color: palette.ink }]}
              />
            </View>
          ) : null}

          {/* Local vs Team Segmented Switcher */}
          <View
            accessibilityRole="tablist"
            accessibilityLabel="Artifact scope"
            style={[
              styles.segmented,
              { backgroundColor: palette.raised, borderColor: palette.border },
            ]}
          >
            <Pressable
              testID="artifacts-scope-local"
              accessibilityRole="tab"
              accessibilityState={{ selected: artifacts.scope === "local" }}
              onPress={() => handleScopeChange("local")}
              style={[
                styles.segmentTab,
                artifacts.scope === "local" && {
                  backgroundColor: palette.card,
                  borderColor: palette.border,
                  borderWidth: StyleSheet.hairlineWidth,
                },
              ]}
            >
              <FolderGit2
                size={15}
                color={artifacts.scope === "local" ? palette.accent : palette.muted}
              />
              <Text
                style={[
                  styles.segmentLabel,
                  { color: artifacts.scope === "local" ? palette.ink : palette.muted },
                ]}
              >
                Local
              </Text>
              <View style={[styles.countPill, { backgroundColor: palette.raised }]}>
                <Text style={[styles.countText, { color: palette.muted }]}>
                  {totalLocalCount}
                </Text>
              </View>
            </Pressable>

            <Pressable
              testID="artifacts-scope-team"
              accessibilityRole="tab"
              accessibilityState={{ selected: artifacts.scope === "team" }}
              onPress={() => handleScopeChange("team")}
              style={[
                styles.segmentTab,
                artifacts.scope === "team" && {
                  backgroundColor: palette.card,
                  borderColor: palette.border,
                  borderWidth: StyleSheet.hairlineWidth,
                },
              ]}
            >
              <Users
                size={15}
                color={artifacts.scope === "team" ? palette.accent : palette.muted}
              />
              <Text
                style={[
                  styles.segmentLabel,
                  { color: artifacts.scope === "team" ? palette.ink : palette.muted },
                ]}
              >
                Team
              </Text>
              <View style={[styles.countPill, { backgroundColor: palette.selected }]}>
                <Text style={[styles.countText, { color: palette.muted }]}>
                  {artifacts.teamArtifacts.length}
                </Text>
              </View>
            </Pressable>
          </View>
        </View>

        <FlatList
          ref={listRef}
          style={styles.flex}
          data={listRows}
          keyExtractor={(row) => row.rowKey}
          renderItem={renderRow}
          ListHeaderComponent={renderListHeader()}
          ListFooterComponent={renderListFooter()}
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={5}
          contentContainerStyle={[
            styles.content,
            { paddingBottom: Math.max(insets.bottom, 16) + 24 },
          ]}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void handleRefresh()}
              tintColor={palette.accent}
            />
          }
        />
      </View>
    </MediaPreviewProvider>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTop: { flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 18, fontWeight: "700", letterSpacing: -0.3 },
  subtitleRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  subtitle: { fontSize: 12.5, flex: 1 },
  searchBar: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 8 },
  segmented: {
    padding: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: 4,
  },
  segmentTab: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  segmentLabel: { fontSize: 13.5, fontWeight: "600" },
  countPill: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999 },
  countText: { fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] },
  content: { padding: 16 },
  listHeaderStack: { gap: 14, marginBottom: 4 },
  listFooterStack: { gap: 16, marginTop: 14 },
  listSectionHeader: { marginTop: 14, marginBottom: 8 },
  virtualCardRow: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  virtualCardFirst: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    overflow: "hidden",
  },
  virtualCardLast: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    overflow: "hidden",
  },
  localSections: { gap: 14 },
  filterRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 },
  filterPill: {
    minHeight: 34,
    paddingLeft: 11,
    paddingRight: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  filterPillLabel: { fontSize: 12.5, fontWeight: "600" },
  filterCountPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
  },
  filterCountText: { fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  section: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: { fontSize: 12, fontWeight: "600", letterSpacing: 0.7 },
  sectionMeta: { fontSize: 12, fontWeight: "500", fontVariant: ["tabular-nums"] },
  rowOuter: {
    paddingBottom: 2,
  },
  listRowMain: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  rowActionWrap: {
    paddingHorizontal: 14,
    paddingBottom: 11,
    paddingLeft: 78,
    flexDirection: "row",
    alignItems: "center",
  },
  rowJumpButton: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  rowJumpText: { fontSize: 11.5, fontWeight: "600" },
  listRow: {
    paddingHorizontal: 14,
    paddingVertical: 13,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  thumbFrame: {
    width: 52,
    height: 52,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  thumbImage: { width: "100%", height: "100%" },
  thumbFallback: { alignItems: "center", justifyContent: "center", gap: 2 },
  thumbExt: { fontSize: 9.5, fontWeight: "700", letterSpacing: 0.3 },
  videoThumbFrame: {
    backgroundColor: "#14161a",
    position: "relative",
  },
  videoPlayCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(0,0,0,0.58)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.4)",
    alignItems: "center",
    justifyContent: "center",
    paddingLeft: 2,
  },
  videoExtBadge: {
    position: "absolute",
    right: 4,
    bottom: 3,
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 4,
  },
  videoExtText: { color: "#ffffff", fontSize: 8.5, fontWeight: "700", letterSpacing: 0.3 },
  docThumbFrame: {
    gap: 3,
    paddingVertical: 5,
  },
  docExtPill: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  docExtText: { fontSize: 9, fontWeight: "700", letterSpacing: 0.4 },
  rowIconBox: {
    width: 42,
    height: 42,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  rowTitleLine: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  rowTitle: { fontSize: 14.5, fontWeight: "600", flexShrink: 1 },
  rowSubtitle: { fontSize: 12.5, marginTop: 2, fontVariant: ["tabular-nums"] },
  rowSnippet: { fontSize: 12, marginTop: 2 },
  senderBadge: {
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  senderBadgeText: { fontSize: 10.5, fontWeight: "600" },
  kindPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  kindPillText: { fontSize: 11, fontWeight: "600" },
  cspChip: {
    alignSelf: "flex-start",
    marginTop: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  cspChipText: { fontSize: 11, fontWeight: "500" },
  templateCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
    gap: 12,
  },
  templateHeader: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  templateIconBox: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  templateTitle: { fontSize: 15, fontWeight: "600" },
  templateDesc: { fontSize: 13, lineHeight: 19, marginTop: 4 },
  viewerHint: { fontSize: 12, textAlign: "center" },
});

export default withTextSizePage(ArtifactsBrowserScreen);
