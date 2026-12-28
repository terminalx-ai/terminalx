/**
 * PRO-643: iOS Share Extension & Android Share Target deep-link parser & sanitizer
 * for `terminalx://share?...` intents.
 *
 * Strictly enforces scheme allowlists, path-traversal prevention, payload byte caps,
 * and file/image count limits before routing shared content into a new or active session.
 */

export const SHARE_INTENT_SCHEME = "terminalx";
export const SHARE_INTENT_HOST = "share";

/** Maximum UTF-8 byte length of shared text (matches launch/prompt 32 KiB limit). */
export const MAX_SHARE_TEXT_BYTES = 32 * 1024;
/** Maximum characters of optional shared title/subject. */
export const MAX_SHARE_TITLE_CHARS = 200;
/** Maximum number of shared http/https URLs per intent. */
export const MAX_SHARE_URLS = 10;
/** Maximum character length of a single shared URL. */
export const MAX_SHARE_URL_CHARS = 2048;
/** Maximum number of shared image/file attachments per intent (matches session.send cap). */
export const MAX_SHARE_FILES = 8;
/** Maximum declared size per shared file/image/video attachment (2 GiB, matching resumable upload ceiling). */
export const MAX_SHARE_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** Maximum raw deep-link URL length accepted by the parser. */
export const MAX_SHARE_DEEP_LINK_CHARS = 64 * 1024;

export type ShareAttachmentKind = "image" | "file";
export type ShareRoutingTarget = "picker" | "new" | "active" | "session";

export interface ShareAttachmentRef {
  kind: ShareAttachmentKind;
  uri: string;
  name: string;
  mediaType: string | null;
  sizeBytes: number | null;
}

export interface ShareIntentPayload {
  title: string | null;
  text: string | null;
  textTruncated: boolean;
  urls: string[];
  attachments: ShareAttachmentRef[];
  /** Number of unsafe/oversized/malformed URLs or attachment refs dropped during sanitization. */
  droppedCount: number;
  target: ShareRoutingTarget;
  sessionId: string | null;
  tabId: string | null;
  hostId: string | null;
}

export type ShareIntentErrorCode =
  | "invalid_url"
  | "unsupported_scheme"
  | "not_share_intent"
  | "payload_too_large"
  | "empty_payload";

export type ParseShareIntentResult =
  | { ok: true; intent: ShareIntentPayload }
  | { ok: false; code: ShareIntentErrorCode; message: string };

const ALLOWED_WEB_SCHEMES = new Set(["http:", "https:"]);
const ALLOWED_ATTACHMENT_SCHEMES = new Set(["file:", "content:", "ph:"]);
const CONTROL_CHARS_EXCEPT_NEWLINE_TAB = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SAFE_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
const SAFE_MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

const textEncoder = new TextEncoder();

function truncateUtf8(input: string, maxBytes: number): { value: string; truncated: boolean } {
  if (textEncoder.encode(input).length <= maxBytes) {
    return { value: input, truncated: false };
  }
  let bytes = 0;
  let out = "";
  for (const ch of input) {
    const chBytes = textEncoder.encode(ch).length;
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return { value: out.trimEnd(), truncated: true };
}

function sanitizeText(raw: string | null): { value: string | null; truncated: boolean } {
  if (typeof raw !== "string") return { value: null, truncated: false };
  const stripped = raw.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB, "").trim();
  if (!stripped) return { value: null, truncated: false };
  return truncateUtf8(stripped, MAX_SHARE_TEXT_BYTES);
}

function sanitizeTitle(raw: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB, "").trim();
  if (!cleaned) return null;
  const chars = [...cleaned];
  return chars.length <= MAX_SHARE_TITLE_CHARS
    ? cleaned
    : chars.slice(0, MAX_SHARE_TITLE_CHARS).join("").trimEnd();
}

function sanitizeId(raw: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SAFE_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function sanitizeWebUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SHARE_URL_CHARS || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_WEB_SCHEMES.has(parsed.protocol)) return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function hasPathTraversal(uri: string): boolean {
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    return true;
  }
  if (decoded.includes("\u0000") || decoded.includes("\\")) return true;
  const segments = decoded.split("/");
  return segments.some((segment) => segment === ".." || segment.trim() === "..");
}

function basenameFromUri(uri: string, fallback: string): string {
  const withoutQuery = uri.split(/[?#]/, 1)[0] ?? uri;
  const lastSegment = withoutQuery.split("/").filter(Boolean).pop() ?? "";
  let decoded = lastSegment;
  try {
    decoded = decodeURIComponent(lastSegment);
  } catch {
    decoded = lastSegment;
  }
  const cleaned = decoded.replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB, "").replace(/[/\\]/g, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return [...cleaned].slice(0, 120).join("");
}

function inferKind(
  explicitKind: ShareAttachmentKind | undefined,
  mediaType: string | null,
  name: string,
): ShareAttachmentKind {
  if (explicitKind === "image") return "image";
  if (mediaType?.toLowerCase().startsWith("image/")) return "image";
  if (/\.(png|jpe?g|gif|webp|heic|heif|bmp|svg)$/i.test(name)) return "image";
  return explicitKind ?? "file";
}

function sanitizeAttachment(
  raw: unknown,
  defaultKind?: ShareAttachmentKind,
): ShareAttachmentRef | null {
  let uri: string | null = null;
  let name: string | null = null;
  let mediaType: string | null = null;
  let sizeBytes: number | null = null;
  let explicitKind: ShareAttachmentKind | undefined = defaultKind;

  if (typeof raw === "string") {
    uri = raw.trim();
  } else if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (typeof record.uri === "string") uri = record.uri.trim();
    if (typeof record.name === "string") name = record.name.trim();
    if (typeof record.mediaType === "string" && SAFE_MIME_PATTERN.test(record.mediaType.trim())) {
      mediaType = record.mediaType.trim().toLowerCase();
    }
    if (typeof record.sizeBytes === "number" && Number.isFinite(record.sizeBytes) && record.sizeBytes >= 0) {
      sizeBytes = Math.floor(record.sizeBytes);
    }
    if (record.kind === "image" || record.kind === "file") {
      explicitKind = record.kind;
    }
  }

  if (!uri || uri.length > MAX_SHARE_URL_CHARS || CONTROL_CHARS_EXCEPT_NEWLINE_TAB.test(uri)) {
    return null;
  }
  if (hasPathTraversal(uri)) {
    return null;
  }

  let protocol: string;
  try {
    protocol = new URL(uri).protocol.toLowerCase();
  } catch {
    return null;
  }
  if (!ALLOWED_ATTACHMENT_SCHEMES.has(protocol)) {
    return null;
  }
  if (sizeBytes !== null && sizeBytes > MAX_SHARE_FILE_BYTES) {
    return null;
  }

  const safeName =
    name && !name.includes("..") && !name.includes("/") && !name.includes("\\")
      ? [...name.replace(CONTROL_CHARS_EXCEPT_NEWLINE_TAB, "").trim()].slice(0, 120).join("") || basenameFromUri(uri, "attachment")
      : basenameFromUri(uri, defaultKind === "image" ? "shared-image" : "shared-file");

  const kind = inferKind(explicitKind, mediaType, safeName);
  return { kind, uri, name: safeName, mediaType, sizeBytes };
}

function expandArrayParam(rawValues: string[]): unknown[] {
  const out: unknown[] = [];
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          out.push(...parsed);
          continue;
        }
        if (parsed && typeof parsed === "object") {
          out.push(parsed);
          continue;
        }
      } catch {
        // Fall through to treat as plain string candidate.
      }
    }
    out.push(trimmed);
  }
  return out;
}

/** Fast check whether an incoming deep link targets the TerminalX Share Extension route. */
export function isShareIntentUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_SHARE_DEEP_LINK_CHARS) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol.toLowerCase() !== `${SHARE_INTENT_SCHEME}:`) return false;
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.replace(/^\/+/, "").toLowerCase();
    return host === SHARE_INTENT_HOST || (host === "" && path === SHARE_INTENT_HOST);
  } catch {
    return false;
  }
}

/**
 * Parses and sanitizes a `terminalx://share?...` deep link from iOS Share Extension
 * or Android Share Target.
 */
export function parseShareIntentUrl(rawUrl: string): ParseShareIntentResult {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, code: "invalid_url", message: "Share link is empty." };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_SHARE_DEEP_LINK_CHARS) {
    return {
      ok: false,
      code: "payload_too_large",
      message: "Shared content exceeds the maximum allowed link size.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "invalid_url", message: "Share link could not be parsed." };
  }

  if (parsed.protocol.toLowerCase() !== `${SHARE_INTENT_SCHEME}:`) {
    return {
      ok: false,
      code: "unsupported_scheme",
      message: `Unsupported share link scheme: ${parsed.protocol}`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/^\/+/, "").toLowerCase();
  if (host !== SHARE_INTENT_HOST && !(host === "" && path === SHARE_INTENT_HOST)) {
    return {
      ok: false,
      code: "not_share_intent",
      message: "Deep link is not a TerminalX share intent.",
    };
  }

  const params = parsed.searchParams;
  const title = sanitizeTitle(params.get("title") ?? params.get("subject"));
  const textResult = sanitizeText(params.get("text") ?? params.get("body"));

  let droppedCount = 0;

  // Shared web URLs (http/https only)
  const urlCandidates = expandArrayParam([
    ...params.getAll("url"),
    ...params.getAll("urls"),
  ]);
  const urls: string[] = [];
  const seenUrls = new Set<string>();
  for (const candidate of urlCandidates) {
    const safeUrl = sanitizeWebUrl(candidate);
    if (!safeUrl) {
      droppedCount += 1;
      continue;
    }
    if (seenUrls.has(safeUrl)) continue;
    if (urls.length >= MAX_SHARE_URLS) {
      droppedCount += 1;
      continue;
    }
    seenUrls.add(safeUrl);
    urls.push(safeUrl);
  }

  // Shared image & file attachment refs
  const imageCandidates = expandArrayParam([
    ...params.getAll("image"),
    ...params.getAll("images"),
  ]);
  const fileCandidates = expandArrayParam([
    ...params.getAll("file"),
    ...params.getAll("files"),
  ]);

  const attachments: ShareAttachmentRef[] = [];
  const seenUris = new Set<string>();
  const ingestAttachments = (candidates: unknown[], defaultKind: ShareAttachmentKind) => {
    for (const candidate of candidates) {
      const ref = sanitizeAttachment(candidate, defaultKind);
      if (!ref) {
        droppedCount += 1;
        continue;
      }
      if (seenUris.has(ref.uri)) continue;
      if (attachments.length >= MAX_SHARE_FILES) {
        droppedCount += 1;
        continue;
      }
      seenUris.add(ref.uri);
      attachments.push(ref);
    }
  };
  ingestAttachments(imageCandidates, "image");
  ingestAttachments(fileCandidates, "file");

  const sessionId = sanitizeId(params.get("sessionId"));
  const tabId = sanitizeId(params.get("tabId"));
  const hostId = sanitizeId(params.get("hostId"));
  const rawTarget = (params.get("target") ?? "").trim().toLowerCase();
  const target: ShareRoutingTarget =
    sessionId
      ? "session"
      : rawTarget === "new" || rawTarget === "active"
        ? rawTarget
        : "picker";

  if (!title && !textResult.value && urls.length === 0 && attachments.length === 0) {
    return {
      ok: false,
      code: "empty_payload",
      message: "Nothing shareable was found in this link.",
    };
  }

  return {
    ok: true,
    intent: {
      title,
      text: textResult.value,
      textTruncated: textResult.truncated,
      urls,
      attachments,
      droppedCount,
      target,
      sessionId,
      tabId,
      hostId,
    },
  };
}

/**
 * Formats a sanitized `ShareIntentPayload` into a clean composer draft prompt.
 */
export function formatShareIntentPrompt(intent: ShareIntentPayload): string {
  const parts: string[] = [];
  if (intent.title) parts.push(intent.title);
  if (intent.text) parts.push(intent.text);
  if (intent.urls.length > 0) {
    parts.push(intent.urls.join("\n"));
  }
  return parts.join("\n\n").trim();
}
