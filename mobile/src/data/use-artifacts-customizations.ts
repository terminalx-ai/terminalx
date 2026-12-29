import { audioMediaTypeForExtension } from "./media-types";
import { mediaCacheExists, removeMediaCache } from "./media-stream";
/**
 * PRO-641: Non-UI data hooks and pure helpers for:
 * - Local & Team Artifacts browser / version switcher + CSP-safe HTML sandbox metadata guard
 * - Customizations (Skills, Plugins & MCP servers) list, toggle & MCP health probe
 * - Connected Machine Settings, Run Actions, Setup Script rerun, Agent Accounts,
 *   Paired Devices revocation, and Host App Updater
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEvent } from "@terminalx/portable/events";
import { attachmentLinkPath, extractMentionedMedia } from "./media-path";
import type {
  AccountsListResult,
  AccountsSetAutoSwitchParams,
  AccountsSetDefaultParams,
  ActionRunState,
  ActionsListResult,
  ArtifactContent,
  ArtifactSummary,
  ChatArtifactItem,
  ChatArtifactKind,
  CustomizationKind,
  CustomizationsListResult,
  DeviceScope,
  DevicesListResult,
  HostApi,
  MacSettings,
  MacSettingsPatch,
  McpProbeParams,
  McpProbeResult,
  RpcMutationResult,
  SetupStatusResult,
  TeamArtifactContent,
  TeamArtifactSummary,
  UpdaterInstallParams,
  UpdaterStatusParams,
  UpdaterStatusResult,
} from "./host-api";

export const ARTIFACTS_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to browse session and team artifacts from your phone.";
export const CUSTOMIZATIONS_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to view and manage skills, plugins, and MCP servers.";
export const HOST_ADMIN_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to manage machine settings, run actions, accounts, devices, and updates.";
export const DRIVER_REQUIRED_MESSAGE =
  "This paired device is view-only and cannot change host settings or run actions.";

/** Strict default CSP applied when rendering sandboxed HTML artifacts on mobile WebViews. */
export const DEFAULT_HTML_ARTIFACT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Safe HTML iframe/WebView sandbox tokens (never `allow-same-origin` with scripts, never top-navigation). */
export const SAFE_HTML_SANDBOX_TOKENS = ["allow-scripts"] as const;

export interface HtmlSandboxGuardResult {
  allowed: boolean;
  csp: string;
  sandboxTokens: readonly string[];
  truncated: boolean;
  inlineLimitBytes: number;
  reason: string | null;
}

const UNSAFE_CSP_DIRECTIVES = /(unsafe-eval|(?:https?|wss?):)/i;

/**
 * Evaluates an HTML artifact's metadata and produces a strict CSP-safe sandbox
 * configuration for Wave 2 mobile WebView rendering.
 *
 * - Rejects truncated/empty HTML payloads gracefully with a clear reason.
 * - Normalizes host-provided `sandboxCsp` and falls back to `DEFAULT_HTML_ARTIFACT_CSP`
 *   if the host header is missing, omits `default-src 'none'`, or permits network egress.
 */
export function buildHtmlArtifactSandboxGuard(
  artifact: Pick<ArtifactContent | TeamArtifactContent, "kind" | "truncated" | "inlineLimitBytes" | "text" | "sandboxCsp">,
): HtmlSandboxGuardResult {
  if (artifact.kind !== "html") {
    return {
      allowed: false,
      csp: DEFAULT_HTML_ARTIFACT_CSP,
      sandboxTokens: [],
      truncated: artifact.truncated,
      inlineLimitBytes: artifact.inlineLimitBytes,
      reason: "Artifact is not an HTML document.",
    };
  }
  if (artifact.truncated) {
    return {
      allowed: false,
      csp: DEFAULT_HTML_ARTIFACT_CSP,
      sandboxTokens: [],
      truncated: true,
      inlineLimitBytes: artifact.inlineLimitBytes,
      reason: "This HTML artifact exceeds the mobile inline preview limit. Open it on desktop.",
    };
  }
  if (!artifact.text || !artifact.text.trim()) {
    return {
      allowed: false,
      csp: DEFAULT_HTML_ARTIFACT_CSP,
      sandboxTokens: [],
      truncated: false,
      inlineLimitBytes: artifact.inlineLimitBytes,
      reason: "This HTML artifact has no inline content to preview.",
    };
  }

  const hostCsp = artifact.sandboxCsp?.trim() ?? "";
  const hostCspSafe =
    hostCsp.length > 0 &&
    /default-src\s+'none'/i.test(hostCsp) &&
    !UNSAFE_CSP_DIRECTIVES.test(hostCsp);

  return {
    allowed: true,
    csp: hostCspSafe ? hostCsp : DEFAULT_HTML_ARTIFACT_CSP,
    sandboxTokens: SAFE_HTML_SANDBOX_TOKENS,
    truncated: false,
    inlineLimitBytes: artifact.inlineLimitBytes,
    reason: null,
  };
}

const ALLOWED_INLINE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "application/pdf",
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

/**
 * Resolves the best preview URI for binary/media artifacts:
 * prefers a chunked `localUri` cache file (avoiding inline size truncation for
 * large images, videos, and PDFs), falling back to a bounded `data:` URI.
 */
export function buildArtifactDataUri(
  artifact: Pick<ArtifactContent, "truncated" | "contentType" | "dataBase64"> & {
    localUri?: string | null;
  },
): string | null {
  const localUri = artifact.localUri?.trim();
  if (localUri) return localUri;
  if (artifact.truncated || !artifact.dataBase64) return null;
  const mime = artifact.contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_INLINE_MEDIA_TYPES.has(mime)) return null;
  return `data:${mime};base64,${artifact.dataBase64}`;
}

/**
 * Merges host-provided conversation media/document items with optional locally
 * derived fallback items (for older hosts that haven't restarted yet), removing
 * duplicates and ordering newest first.
 */
export function mergeChatArtifactItems(
  hostItems?: readonly ChatArtifactItem[] | null,
  fallbackItems?: readonly ChatArtifactItem[] | null,
): ChatArtifactItem[] {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const merged: ChatArtifactItem[] = [];

  const pushUnique = (item: ChatArtifactItem) => {
    const key = `${item.tabId}:${item.seq}:${item.filename.trim().toLowerCase()}`;
    if (seenIds.has(item.id) || seenKeys.has(key)) return;
    seenIds.add(item.id);
    seenKeys.add(key);
    merged.push(item);
  };

  for (const item of hostItems ?? []) pushUnique(item);
  for (const item of fallbackItems ?? []) pushUnique(item);

  return merged.sort((a, b) => {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && bMs !== aMs) {
      return bMs - aMs;
    }
    return b.seq - a.seq;
  });
}

const RAW_HOST_PATH_RE =
  /(?:file:\/\/\/[^\s"'`<>()[\]]+|(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|\/private\/)[^\s"'`<>()[\]]+|[A-Za-z]:\\[^\s"'`<>()[\]]+)/gi;

function basenameOfPath(raw: string): string {
  const cleaned = raw.trim().replace(/[?#].*$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function classifyChatArtifactFile(
  filename: string,
  hintKind?: "image" | "video" | "document",
  explicitMime?: string | null,
): { kind: ChatArtifactKind; contentType: string } {
  const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  const mime = explicitMime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

  const audioType = mime.startsWith("audio/") ? mime : audioMediaTypeForExtension(ext);
  if (audioType) return { kind: "document", contentType: audioType };

  if (mime.startsWith("video/") || ext === "mp4" || ext === "m4v" || ext === "mov" || ext === "webm" || hintKind === "video") {
    const contentType =
      mime.startsWith("video/")
        ? mime
        : ext === "mov"
          ? "video/quicktime"
          : ext === "webm"
            ? "video/webm"
            : "video/mp4";
    return { kind: "video", contentType };
  }
  if (
    mime.startsWith("image/") && mime !== "image/svg+xml" ||
    ["png", "apng", "jpg", "jpeg", "jfif", "gif", "webp", "avif", "bmp", "ico", "tif", "tiff", "heic", "heif"].includes(ext) ||
    hintKind === "image"
  ) {
    const contentType =
      mime.startsWith("image/")
        ? mime
        : ext === "jpg" || ext === "jpeg" || ext === "jfif"
          ? "image/jpeg"
          : ext === "gif"
            ? "image/gif"
            : ext === "webp"
              ? "image/webp"
              : "image/png";
    return { kind: "image", contentType };
  }
  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", contentType: "application/pdf" };
  }
  if (mime === "text/markdown" || ext === "md" || ext === "markdown") {
    return { kind: "markdown", contentType: "text/markdown" };
  }
  if (mime === "text/html" || ext === "html" || ext === "htm") {
    return { kind: "html", contentType: "text/html" };
  }
  if (mime === "text/plain" || ext === "txt") {
    return { kind: "text", contentType: "text/plain" };
  }
  const docMime =
    mime ||
    (ext === "json"
      ? "application/json"
      : ext === "csv"
        ? "text/csv"
        : ext === "svg"
          ? "image/svg+xml"
          : "application/octet-stream");
  return { kind: "document", contentType: docMime };
}

function sanitizeChatSnippet(raw?: string | null): string | null {
  if (!raw) return null;
  const collapsed = raw
    .replace(RAW_HOST_PATH_RE, (match) => basenameOfPath(match))
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  return collapsed.length > 120 ? `${collapsed.slice(0, 119).trimEnd()}…` : collapsed;
}

/**
 * Extracts conversation media, videos, images, and documents directly from
 * cached or tailed `AgentEvent[]` so the unified Artifacts tab still works
 * cleanly against older desktop hosts that omit `artifacts.list.chatItems`.
 */
export function extractChatArtifactsFromEvents(
  events: readonly AgentEvent[],
  tabId: string,
  tabTitle?: string | null,
): ChatArtifactItem[] {
  const out: ChatArtifactItem[] = [];

  for (const event of events) {
    if (event.subagent) continue;
    const payload = event.payload as Record<string, unknown> | null | undefined;
    const type = typeof payload?.type === "string" ? payload.type : "";
    if (!type || !payload) continue;

    const createdAt = event.messageTs ?? event.ts;
    const seenInSeq = new Set<string>();
    let seqIndex = 0;

    const addItem = (
      rawPath: string,
      sender: "user" | "agent",
      opts: {
        name?: string | null;
        hintKind?: "image" | "video" | "document";
        contentType?: string | null;
        snippet?: string | null;
      } = {},
    ) => {
      const trimmed = rawPath.trim();
      // Skip inline data/blob URIs and remote web/executable schemes: only local session
      // media/documents can be fetched via `session.mediaPreview`.
      if (!trimmed || /^(?:data|blob|https?|javascript|vbscript|mailto|tel):/i.test(trimmed)) return;
      const normalized = attachmentLinkPath(trimmed);
      if (!normalized?.path) return;
      const previewPath = normalized.path;
      const dedupeKey = previewPath.toLowerCase();
      if (seenInSeq.has(dedupeKey)) return;
      seenInSeq.add(dedupeKey);

      const filename = opts.name?.trim() || basenameOfPath(previewPath);
      const classified = classifyChatArtifactFile(
        filename,
        opts.hintKind ?? normalized.kind,
        opts.contentType,
      );

      out.push({
        id: `fallback-chat:${tabId}:${event.seq}:${seqIndex++}`,
        filename,
        title: filename,
        kind: classified.kind,
        contentType: classified.contentType,
        sizeBytes: null,
        sender,
        tabId,
        tabTitle: tabTitle ?? null,
        seq: event.seq,
        createdAt,
        snippet: opts.snippet ?? null,
        previewPath,
      });
    };

    if (type === "user_message") {
      const text = typeof payload.text === "string" ? payload.text : "";
      const snippet = sanitizeChatSnippet(text);

      if (Array.isArray(payload.images)) {
        for (const img of payload.images as Array<{ url?: unknown; name?: unknown; mediaType?: unknown }>) {
          if (typeof img?.url === "string" && img.url.trim()) {
            addItem(img.url, "user", {
              name: typeof img.name === "string" ? img.name : null,
              hintKind: "image",
              contentType: typeof img.mediaType === "string" ? img.mediaType : null,
              snippet,
            });
          }
        }
      }

      if (Array.isArray(payload.files)) {
        for (const file of payload.files as Array<{ path?: unknown; url?: unknown; name?: unknown; mediaType?: unknown }>) {
          const refPath =
            typeof file?.path === "string" && file.path.trim()
              ? file.path
              : typeof file?.url === "string" && file.url.trim()
                ? file.url
                : null;
          if (refPath) {
            addItem(refPath, "user", {
              name: typeof file.name === "string" ? file.name : null,
              contentType: typeof file.mediaType === "string" ? file.mediaType : null,
              snippet,
            });
          }
        }
      }

      if (text) {
        for (const match of extractMentionedMedia(text)) {
          addItem(match.path, "user", { hintKind: match.kind, snippet });
        }
      }
    } else if (type === "assistant_text" || type === "text") {
      const text = typeof payload.text === "string" ? payload.text : "";
      if (text) {
        const snippet = sanitizeChatSnippet(text);
        for (const match of extractMentionedMedia(text)) {
          addItem(match.path, "agent", { hintKind: match.kind, snippet });
        }
      }
    } else if (type === "turn_completed") {
      const finalText = typeof payload.finalText === "string" ? payload.finalText : "";
      if (finalText) {
        const snippet = sanitizeChatSnippet(finalText);
        for (const match of extractMentionedMedia(finalText)) {
          addItem(match.path, "agent", { hintKind: match.kind, snippet });
        }
      }
    } else if (type === "tool_call_completed") {
      const result = payload.result as { images?: unknown; text?: unknown } | undefined;
      if (Array.isArray(result?.images)) {
        const snippet = typeof result.text === "string" ? sanitizeChatSnippet(result.text) : null;
        for (const img of result.images as Array<{ url?: unknown; name?: unknown; mediaType?: unknown }>) {
          if (typeof img?.url === "string" && img.url.trim()) {
            addItem(img.url, "agent", {
              name: typeof img.name === "string" ? img.name : null,
              hintKind: "image",
              contentType: typeof img.mediaType === "string" ? img.mediaType : null,
              snippet,
            });
          }
        }
      }
    }
  }

  // Deduplicate across the tab's events by normalized path (keeping the newest mention
  // while preserving chronological order of the retained items).
  const latestIndexByPath = new Map<string, number>();
  for (let i = 0; i < out.length; i++) {
    const key = out[i]!.previewPath.trim().toLowerCase();
    const prevIdx = latestIndexByPath.get(key);
    if (prevIdx === undefined || out[i]!.seq >= out[prevIdx]!.seq) {
      latestIndexByPath.set(key, i);
    }
  }
  return out.filter((item, idx) => latestIndexByPath.get(item.previewPath.trim().toLowerCase()) === idx);
}

/** Formats a Team Artifact template into a clean starter prompt for New Session. */
export function buildTemplateStartSessionPrompt(
  artifact: Pick<TeamArtifactContent, "title" | "slug" | "version" | "text" | "note">,
): { title: string; prompt: string } {
  const title = artifact.title.trim() || artifact.slug;
  const header = `Start from team template "${title}" (v${artifact.version}).`;
  const parts = [header];
  if (artifact.note?.trim()) parts.push(`Template note: ${artifact.note.trim()}`);
  if (artifact.text?.trim()) parts.push(artifact.text.trim());
  return { title, prompt: parts.join("\n\n") };
}

/** Formats a failed setup script result into a deterministic "Ask agent to fix" prompt. */
export function buildFixSetupScriptPrompt(setup: SetupStatusResult): string {
  const lines = ["The worktree setup script failed. Please diagnose and fix the issue."];
  if (setup.exitCode !== null) lines.push(`Exit code: ${setup.exitCode}`);
  if (setup.error?.trim()) lines.push(`Error: ${setup.error.trim()}`);
  if (setup.scriptPreview?.trim()) lines.push(`Setup script:\n\`\`\`sh\n${setup.scriptPreview.trim()}\n\`\`\``);
  if (setup.logTail?.trim()) lines.push(`Recent output:\n\`\`\`\n${setup.logTail.trim()}\n\`\`\``);
  return lines.join("\n\n");
}

// ---------------------------------------------------------------------------
// 1. Local & Team Artifacts Hook (`artifacts: 1`)
// ---------------------------------------------------------------------------

export type ArtifactTabScope = "local" | "team";

export type ArtifactsApi = Pick<
  HostApi,
  "hasArtifacts" | "artifactsList" | "artifactsGet" | "teamArtifactsList" | "teamArtifactsGet"
>;

export interface UseArtifactsOptions {
  api: ArtifactsApi | null;
  sessionId?: string | null;
  orgId?: string;
  includeTemplates?: boolean;
  autoLoad?: boolean;
  /** Optional artifact slug to auto-select once loaded (e.g. from an in-chat card). */
  initialSlug?: string | null;
  /** Optional locally derived conversation media items used when an older host omits `chatItems`. */
  fallbackChatItems?: readonly ChatArtifactItem[];
}

export function useArtifacts(options: UseArtifactsOptions) {
  const {
    api,
    sessionId = null,
    orgId,
    includeTemplates = true,
    autoLoad = true,
    initialSlug = null,
    fallbackChatItems,
  } = options;

  const [supported, setSupported] = useState<boolean | null>(null);
  const [scope, setScope] = useState<ArtifactTabScope>("local");
  const [loading, setLoading] = useState(false);
  const [loadingContent, setLoadingContent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [localArtifacts, setLocalArtifacts] = useState<ArtifactSummary[]>([]);
  const [hostChatItems, setHostChatItems] = useState<ChatArtifactItem[]>([]);
  const [hostProvidedChatItems, setHostProvidedChatItems] = useState(false);
  const [teamAvailable, setTeamAvailable] = useState(false);
  const [teamReason, setTeamReason] = useState<string | null>(null);
  const [teamArtifacts, setTeamArtifacts] = useState<TeamArtifactSummary[]>([]);

  const [selectedLocal, setSelectedLocal] = useState<ArtifactContent | null>(null);
  const [selectedTeam, setSelectedTeam] = useState<TeamArtifactContent | null>(null);

  const listGen = useRef(0);
  const contentGen = useRef(0);
  const releaseContent = (content: ArtifactContent) => {
    if (content.stream) void content.stream.close(true).catch(() => undefined);
    else removeMediaCache(content.localUri);
  };
  const contentAbort = useRef<AbortController | null>(null);
  const cachedContent = useRef(new Map<string, ArtifactContent>());
  const consumedInitialSlugRef = useRef<string | null>(null);
  useEffect(() => {
    setSelectedLocal(null);
    setSelectedTeam(null);
    setLoadingContent(false);
    consumedInitialSlugRef.current = null;
    return () => {
      contentGen.current += 1;
      contentAbort.current?.abort();
      for (const content of cachedContent.current.values()) releaseContent(content);
      cachedContent.current.clear();
    };
  }, [api, sessionId]);

  const chatItems = useMemo(
    () => mergeChatArtifactItems(hostChatItems, fallbackChatItems),
    [hostChatItems, fallbackChatItems],
  );

  const refresh = useCallback(async () => {
    const gen = ++listGen.current;
    if (!api) {
      setSupported(false);
      setLocalArtifacts([]);
      setHostChatItems([]);
      setHostProvidedChatItems(false);
      setTeamArtifacts([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const has = await api.hasArtifacts();
      if (gen !== listGen.current) return;
      setSupported(has);
      if (!has) {
        setLocalArtifacts([]);
        setHostChatItems([]);
        setHostProvidedChatItems(false);
        setTeamArtifacts([]);
        setLoading(false);
        return;
      }

      const [localRes, teamRes] = await Promise.all([
        sessionId
          ? api.artifactsList({ sessionId })
          : Promise.resolve({ sessionId: "", artifacts: [], chatItems: [] }),
        api.teamArtifactsList({
          ...(orgId ? { orgId } : {}),
          includeTemplates,
        }),
      ]);
      if (gen !== listGen.current) return;
      setLocalArtifacts(localRes.artifacts);
      const hasChatItemsField = Array.isArray(localRes.chatItems);
      setHostProvidedChatItems(hasChatItemsField);
      setHostChatItems(hasChatItemsField ? localRes.chatItems! : []);
      setTeamAvailable(teamRes.available);
      setTeamReason(teamRes.reason);
      setTeamArtifacts(teamRes.artifacts);
    } catch (cause) {
      if (gen !== listGen.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load artifacts.");
    } finally {
      if (gen === listGen.current) setLoading(false);
    }
  }, [api, sessionId, orgId, includeTemplates]);

  useEffect(() => {
    if (autoLoad) void refresh();
  }, [autoLoad, refresh]);

  const selectLocalArtifact = useCallback(
    async (slug: string, version?: number): Promise<ArtifactContent | null> => {
      const gen = ++contentGen.current;
      contentAbort.current?.abort();
      for (const [key, content] of cachedContent.current) {
        if (content.downloading) { releaseContent(content); cachedContent.current.delete(key); }
      }
      if (!api || !sessionId) return null;
      const controller = new AbortController();
      contentAbort.current = controller;
      let cacheKey = `${slug}:pending`;
      setLoadingContent(true);
      setError(null);
      try {
        // Refresh only the manifest for latest. Reuse bytes when its immutable version
        // is unchanged, without keeping a permanent alias to an outdated latest file.
        const resolvedVersion = version ?? (await api.artifactsList({ sessionId })).artifacts.find((item) => item.slug === slug)?.latestVersion;
        if (gen !== contentGen.current || controller.signal.aborted) return null;
        cacheKey = `${slug}:${resolvedVersion ?? "pending"}`;
        const cached = resolvedVersion === undefined ? undefined : cachedContent.current.get(cacheKey);
        if (cached && !cached.downloading && await mediaCacheExists(cached.localUri ?? "")) {
          if (gen !== contentGen.current || controller.signal.aborted) return null;
          setSelectedLocal(cached); setSelectedTeam(null); return cached;
        }
        if (gen !== contentGen.current || controller.signal.aborted) return null;
        if (cached) { releaseContent(cached); cachedContent.current.delete(cacheKey); }
        const content = await api.artifactsGet({
          sessionId,
          slug,
          ...(resolvedVersion !== undefined ? { version: resolvedVersion } : {}),
        }, {
          signal: controller.signal,
          onStream: (content) => {
            if (gen !== contentGen.current || controller.signal.aborted) { void content.stream?.close(true); return; }
            cachedContent.current.set(cacheKey, content);
            setSelectedLocal(content); setSelectedTeam(null); setLoadingContent(false);
          },
          onProgress: (loadedBytes) => {
            if (gen !== contentGen.current || controller.signal.aborted) return;
            setSelectedLocal((current) => current?.stream ? { ...current, loadedBytes } : current);
          },
        });
        if (gen !== contentGen.current || controller.signal.aborted) { releaseContent(content); return null; }
        cachedContent.current.delete(cacheKey);
        const completedKey = `${slug}:${content.version}`;
        const previous = cachedContent.current.get(completedKey);
        if (previous && previous !== content && (!previous.stream || previous.stream !== content.stream)) releaseContent(previous);
        cachedContent.current.set(completedKey, content);
        while (cachedContent.current.size > 4) {
          const oldest = cachedContent.current.keys().next().value!;
          releaseContent(cachedContent.current.get(oldest)!);
          cachedContent.current.delete(oldest);
        }
        setSelectedLocal(content);
        setSelectedTeam(null);
        return content;
      } catch (cause) {
        if (gen === contentGen.current && !controller.signal.aborted) {
          const failed = cachedContent.current.get(cacheKey);
          if (failed) releaseContent(failed);
          cachedContent.current.delete(cacheKey);
          setSelectedLocal(null);
          setError(cause instanceof Error ? cause.message : "Could not load artifact version.");
        }
        return null;
      } finally {
        if (gen === contentGen.current) setLoadingContent(false);
      }
    },
    [api, sessionId],
  );

  const selectArtifactBySlug = useCallback(
    async (slug: string, version?: number): Promise<ArtifactContent | null> => {
      setScope("local");
      return selectLocalArtifact(slug, version);
    },
    [selectLocalArtifact],
  );

  useEffect(() => {
    const slug = initialSlug?.trim();
    if (!slug || !supported || loading || consumedInitialSlugRef.current === slug) return;
    consumedInitialSlugRef.current = slug;
    void selectArtifactBySlug(slug);
  }, [initialSlug, supported, loading, selectArtifactBySlug]);

  const selectTeamArtifact = useCallback(
    async (artifactId: string, version?: number): Promise<TeamArtifactContent | null> => {
      const gen = ++contentGen.current;
      contentAbort.current?.abort();
      for (const [key, content] of cachedContent.current) {
        if (content.downloading) { releaseContent(content); cachedContent.current.delete(key); }
      }
      setSelectedLocal((current) => current?.downloading ? null : current);
      if (!api) return null;
      setLoadingContent(true);
      setError(null);
      try {
        const content = await api.teamArtifactsGet({
          ...(orgId ? { orgId } : {}),
          artifactId,
          ...(version !== undefined ? { version } : {}),
        });
        if (gen !== contentGen.current) return null;
        setSelectedTeam(content);
        setSelectedLocal(null);
        return content;
      } catch (cause) {
        if (gen === contentGen.current) {
          setError(cause instanceof Error ? cause.message : "Could not load team artifact.");
        }
        return null;
      } finally {
        if (gen === contentGen.current) setLoadingContent(false);
      }
    },
    [api, orgId],
  );

  const htmlSandboxGuard = useMemo<HtmlSandboxGuardResult | null>(() => {
    const current = selectedLocal ?? selectedTeam;
    if (!current || current.kind !== "html") return null;
    return buildHtmlArtifactSandboxGuard(current);
  }, [selectedLocal, selectedTeam]);

  return {
    supported,
    unavailableMessage: supported === false ? ARTIFACTS_UNAVAILABLE_MESSAGE : null,
    scope,
    setScope,
    loading,
    loadingContent,
    error,
    localArtifacts,
    chatItems,
    hasHostChatItems: hostProvidedChatItems,
    teamAvailable,
    teamReason,
    teamArtifacts,
    selectedLocal,
    selectedTeam,
    htmlSandboxGuard,
    refresh,
    selectLocalArtifact,
    selectArtifactBySlug,
    selectTeamArtifact,
    clearSelection: useCallback(() => {
      contentGen.current += 1;
      contentAbort.current?.abort();
      contentAbort.current = null;
      for (const [key, content] of cachedContent.current) {
        if (content.downloading) { releaseContent(content); cachedContent.current.delete(key); }
      }
      setLoadingContent(false);
      setError(null);
      setSelectedLocal(null);
      setSelectedTeam(null);
    }, []),
  };
}

// ---------------------------------------------------------------------------
// 2. Customizations (Skills, Plugins & MCP Servers) Hook (`customizations: 1`)
// ---------------------------------------------------------------------------

export type CustomizationsApi = Pick<
  HostApi,
  "hasCustomizations" | "deviceScope" | "customizationsList" | "customizationsSetEnabled" | "mcpProbe"
>;

export interface UseCustomizationsOptions {
  api: CustomizationsApi | null;
  sessionId?: string;
  projectId?: string;
  autoLoad?: boolean;
}

export function useCustomizations(options: UseCustomizationsOptions) {
  const { api, sessionId, projectId, autoLoad = true } = options;

  const [supported, setSupported] = useState<boolean | null>(null);
  const [scope, setScope] = useState<DeviceScope | null>(null);
  const [data, setData] = useState<CustomizationsListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [lastProbe, setLastProbe] = useState<McpProbeResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const genRef = useRef(0);
  const canDrive = scope === "driver";

  const refresh = useCallback(
    async (forceRefresh = false) => {
      const gen = ++genRef.current;
      if (!api) {
        setSupported(false);
        setData(null);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [has, deviceScope] = await Promise.all([api.hasCustomizations(), api.deviceScope()]);
        if (gen !== genRef.current) return;
        setSupported(has);
        setScope(deviceScope);
        if (!has) {
          setData(null);
          setLoading(false);
          return;
        }
        const list = await api.customizationsList({
          ...(sessionId ? { sessionId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(forceRefresh ? { refresh: true } : {}),
        });
        if (gen !== genRef.current) return;
        setData(list);
      } catch (cause) {
        if (gen === genRef.current) {
          setError(cause instanceof Error ? cause.message : "Could not load customizations.");
        }
      } finally {
        if (gen === genRef.current) setLoading(false);
      }
    },
    [api, sessionId, projectId],
  );

  useEffect(() => {
    if (autoLoad) void refresh();
  }, [autoLoad, refresh]);

  const setEnabled = useCallback(
    async (
      kind: CustomizationKind,
      id: string,
      enabled: boolean,
    ): Promise<RpcMutationResult<{ kind: CustomizationKind; id: string; enabled: boolean; updated: boolean }>> => {
      if (!api || !canDrive) {
        return { ok: false, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      setMutatingId(`${kind}:${id}`);
      setError(null);
      try {
        const result = await api.customizationsSetEnabled({ kind, id, enabled });
        if (!result.ok) {
          setError(result.message);
          return result;
        }
        setData((prev) => {
          if (!prev) return prev;
          if (kind === "skill") {
            return { ...prev, skills: prev.skills.map((s) => (s.id === id ? { ...s, enabled } : s)) };
          }
          if (kind === "plugin") {
            return { ...prev, plugins: prev.plugins.map((p) => (p.id === id ? { ...p, enabled } : p)) };
          }
          return {
            ...prev,
            mcpServers: prev.mcpServers.map((m) => (m.id === id ? { ...m, enabled } : m)),
          };
        });
        return result;
      } finally {
        setMutatingId(null);
      }
    },
    [api, canDrive],
  );

  const probeMcp = useCallback(
    async (params: McpProbeParams = {}): Promise<RpcMutationResult<McpProbeResult>> => {
      if (!api || !canDrive) {
        return { ok: false, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      setProbing(true);
      setError(null);
      try {
        const result = await api.mcpProbe({
          ...(sessionId ? { sessionId } : {}),
          ...params,
        });
        if (!result.ok) {
          setError(result.message);
          return result;
        }
        setLastProbe(result.value);
        const byId = new Map(result.value.servers.map((s) => [s.id, s]));
        setData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            mcpServers: prev.mcpServers.map((server) => {
              const updated = byId.get(server.id);
              if (!updated) return server;
              return {
                ...server,
                health: updated.health,
                toolCount: updated.toolCount,
                lastCheckedAt: result.value.checkedAt,
                error: updated.error,
              };
            }),
          };
        });
        return result;
      } finally {
        setProbing(false);
      }
    },
    [api, canDrive, sessionId],
  );

  const budgetPercent = useMemo(() => {
    const budget = data?.tokenBudget;
    if (!budget || budget.budgetLimitTokens <= 0) return 0;
    return Math.min(100, Math.round((budget.totalTokens / budget.budgetLimitTokens) * 100));
  }, [data]);

  return {
    supported,
    unavailableMessage: supported === false ? CUSTOMIZATIONS_UNAVAILABLE_MESSAGE : null,
    canDrive,
    loading,
    probing,
    mutatingId,
    error,
    skills: data?.skills ?? [],
    plugins: data?.plugins ?? [],
    mcpServers: data?.mcpServers ?? [],
    tokenBudget: data?.tokenBudget ?? null,
    budgetPercent,
    lastProbe,
    refresh,
    setEnabled,
    probeMcp,
  };
}

// ---------------------------------------------------------------------------
// 3. Connected Machine Settings, Actions, Setup, Accounts, Devices, Updater (`hostAdmin: 1`)
// ---------------------------------------------------------------------------

export type HostAdminApi = Pick<
  HostApi,
  | "hasHostAdmin"
  | "deviceScope"
  | "macSettings"
  | "setMacSettings"
  | "actionsList"
  | "actionsStates"
  | "actionsRun"
  | "setupStatus"
  | "setupRerun"
  | "accountsList"
  | "accountsSetDefault"
  | "accountsSetAutoSwitch"
  | "devicesList"
  | "devicesRevoke"
  | "updaterStatus"
  | "updaterInstall"
>;

export interface UseHostAdminOptions {
  api: HostAdminApi | null;
  sessionId?: string | null;
  projectId?: string;
  autoLoad?: boolean;
}

export function useHostAdmin(options: UseHostAdminOptions) {
  const { api, sessionId = null, projectId, autoLoad = true } = options;

  const [supported, setSupported] = useState<boolean | null>(null);
  const [scope, setScope] = useState<DeviceScope | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [settings, setSettings] = useState<MacSettings | null>(null);
  const [actions, setActions] = useState<ActionsListResult | null>(null);
  const [actionRuns, setActionRuns] = useState<ActionRunState[]>([]);
  const [setup, setSetup] = useState<SetupStatusResult | null>(null);
  const [accounts, setAccounts] = useState<AccountsListResult | null>(null);
  const [devices, setDevices] = useState<DevicesListResult | null>(null);
  const [updater, setUpdater] = useState<UpdaterStatusResult | null>(null);

  const genRef = useRef(0);
  const canDrive = scope === "driver";

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!api) {
      setSupported(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [has, deviceScope] = await Promise.all([api.hasHostAdmin(), api.deviceScope()]);
      if (gen !== genRef.current) return;
      setSupported(has);
      setScope(deviceScope);
      if (!has) {
        setLoading(false);
        return;
      }

      const [macRes, accountsRes, devicesRes, updaterRes, actionsRes, statesRes, setupRes] =
        await Promise.all([
          api.macSettings().catch(() => null),
          api.accountsList({}),
          api.devicesList(),
          api.updaterStatus({}),
          sessionId || projectId
            ? api.actionsList({ ...(sessionId ? { sessionId } : {}), ...(projectId ? { projectId } : {}) })
            : Promise.resolve(null),
          sessionId ? api.actionsStates({ sessionId }) : Promise.resolve(null),
          sessionId ? api.setupStatus({ sessionId }) : Promise.resolve(null),
        ]);
      if (gen !== genRef.current) return;
      setSettings(macRes);
      setAccounts(accountsRes);
      setDevices(devicesRes);
      setUpdater(updaterRes);
      setActions(actionsRes);
      setActionRuns(statesRes?.runs ?? []);
      setSetup(setupRes);
    } catch (cause) {
      if (gen === genRef.current) {
        setError(cause instanceof Error ? cause.message : "Could not load machine admin data.");
      }
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [api, sessionId, projectId]);

  useEffect(() => {
    if (autoLoad) void refresh();
  }, [autoLoad, refresh]);

  const updateSettings = useCallback(
    async (patch: MacSettingsPatch): Promise<MacSettings | null> => {
      if (!api || !canDrive) {
        setError(DRIVER_REQUIRED_MESSAGE);
        return null;
      }
      setBusyAction("settings");
      setError(null);
      try {
        const next = await api.setMacSettings(patch);
        setSettings(next);
        return next;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not update machine settings.");
        return null;
      } finally {
        setBusyAction(null);
      }
    },
    [api, canDrive],
  );

  const runAction = useCallback(
    async (actionId: string, restart?: boolean) => {
      if (!api || !sessionId || !canDrive) {
        return { ok: false as const, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      setBusyAction(`action:${actionId}`);
      setError(null);
      try {
        const res = await api.actionsRun({ sessionId, actionId, ...(restart !== undefined ? { restart } : {}) });
        if (!res.ok) {
          setError(res.message);
          return res;
        }
        setActionRuns((prev) => {
          const rest = prev.filter((r) => r.runId !== res.value.run.runId);
          return [res.value.run, ...rest];
        });
        return res;
      } finally {
        setBusyAction(null);
      }
    },
    [api, sessionId, canDrive],
  );

  const rerunSetup = useCallback(async () => {
    if (!api || !sessionId || !canDrive) {
      return { ok: false as const, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
    }
    setBusyAction("setup");
    setError(null);
    try {
      const res = await api.setupRerun({ sessionId });
      if (!res.ok) {
        setError(res.message);
        return res;
      }
      setSetup(res.value);
      return res;
    } finally {
      setBusyAction(null);
    }
  }, [api, sessionId, canDrive]);

  const setDefaultAccount = useCallback(
    async (params: AccountsSetDefaultParams) => {
      if (!api || !canDrive) {
        return { ok: false as const, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      setBusyAction(`account:${params.provider}`);
      setError(null);
      try {
        const res = await api.accountsSetDefault(params);
        if (!res.ok) {
          setError(res.message);
          return res;
        }
        const refreshed = await api.accountsList({}).catch(() => null);
        if (refreshed) setAccounts(refreshed);
        return res;
      } finally {
        setBusyAction(null);
      }
    },
    [api, canDrive],
  );

  const setAutoSwitch = useCallback(
    async (params: AccountsSetAutoSwitchParams) => {
      if (!api || !canDrive) {
        return { ok: false as const, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      setBusyAction(`autoSwitch:${params.provider}`);
      setError(null);
      try {
        const res = await api.accountsSetAutoSwitch(params);
        if (!res.ok) {
          setError(res.message);
          return res;
        }
        setAccounts((prev) => {
          if (!prev) return prev;
          return {
            providers: prev.providers.map((group) =>
              group.provider === params.provider
                ? { ...group, autoSwitch: res.value.autoSwitch }
                : group,
            ),
          };
        });
        return res;
      } finally {
        setBusyAction(null);
      }
    },
    [api, canDrive],
  );

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      if (!api || !canDrive) {
        return { ok: false as const, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      if (devices?.currentDeviceId && deviceId === devices.currentDeviceId) {
        const message = "Use Forget this computer to unpair the current device.";
        setError(message);
        return { ok: false as const, message, code: "invalid" };
      }
      setBusyAction(`device:${deviceId}`);
      setError(null);
      try {
        const res = await api.devicesRevoke({ deviceId });
        if (!res.ok) {
          setError(res.message);
          return res;
        }
        setDevices((prev) =>
          prev ? { ...prev, devices: prev.devices.filter((d) => d.id !== deviceId) } : prev,
        );
        return res;
      } finally {
        setBusyAction(null);
      }
    },
    [api, canDrive, devices?.currentDeviceId],
  );

  const checkUpdates = useCallback(
    async (params: UpdaterStatusParams = { checkNow: true }) => {
      if (!api) return null;
      setBusyAction("updater");
      setError(null);
      try {
        const next = await api.updaterStatus(params);
        setUpdater(next);
        return next;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not check for host updates.");
        return null;
      } finally {
        setBusyAction(null);
      }
    },
    [api],
  );

  const installUpdate = useCallback(
    async (params: UpdaterInstallParams = {}) => {
      if (!api || !canDrive) {
        return { ok: false as const, message: DRIVER_REQUIRED_MESSAGE, code: "forbidden" };
      }
      setBusyAction("updater:install");
      setError(null);
      try {
        const res = await api.updaterInstall(params);
        if (!res.ok) {
          setError(res.message);
          return res;
        }
        const nextStatus = await api.updaterStatus({}).catch(() => null);
        if (nextStatus) setUpdater(nextStatus);
        return res;
      } finally {
        setBusyAction(null);
      }
    },
    [api, canDrive],
  );

  return {
    supported,
    unavailableMessage: supported === false ? HOST_ADMIN_UNAVAILABLE_MESSAGE : null,
    canDrive,
    loading,
    busyAction,
    error,
    settings,
    actions,
    actionRuns,
    setup,
    accounts,
    devices,
    updater,
    refresh,
    updateSettings,
    runAction,
    rerunSetup,
    setDefaultAccount,
    setAutoSwitch,
    revokeDevice,
    checkUpdates,
    installUpdate,
  };
}
