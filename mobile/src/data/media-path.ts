const imageExtension = /\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|heic|heif|jxl|psd)$/i;
const videoExtension = /\.(?:mp4|m4v|mov|webm)$/i;
const mediaExtension = /\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|heic|heif|jxl|psd|mp4|m4v|mov|webm)$/i;
const documentExtension = /\.(?:pdf|md|markdown|html?|txt|csv|json|svg|docx|pptx|xlsx|rtf|mp3|m4a|aac|wav|ogg|flac|aiff|caf|usdz)$/i;
const bareDocumentExtension = /\.(?:pdf|html?|docx|pptx|xlsx|rtf|mp3|m4a|aac|wav|ogg|flac|aiff|caf|usdz)$/i;
const CHAT_MEDIA_TOKEN_RE = /^chat-media:[^:\s/\\\0]+:\d+:\d+$/;
const MAX_MENTIONED_MEDIA = 8;

export type AttachmentMediaKind = "image" | "video" | "document";

export interface AttachmentLinkMatch {
  path: string;
  kind: AttachmentMediaKind;
}

/** Opaque chat-media token issued by `artifacts.list` (`chat-media:<tabId>:<seq>:<index>`). */
export function isChatMediaToken(value: string): boolean {
  return CHAT_MEDIA_TOKEN_RE.test(value.trim());
}

function normalizeSessionPath(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (isChatMediaToken(trimmed)) return trimmed;
  // Reject UNC / network shares (`//host/...` or `\\host\...`) immediately.
  if (/^(?:\/\/|\\\\)/.test(trimmed)) return null;

  let path = trimmed.split(/[?#]/, 1)[0];
  if (/^file:\/\//i.test(path)) {
    if (!/^file:\/\/(?:localhost)?\//i.test(path)) return null;
    path = path.replace(/^file:\/\/(?:localhost)?/i, "");
    // `file:///C:/Users/...` strips the leading slash before the Windows drive letter.
    if (/^\/[A-Za-z]:\//.test(path)) {
      path = path.slice(1);
    }
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/i.test(path) && !/^[A-Za-z]:[\\/]/.test(path)) {
    // Reject web, data, javascript, mailto, tel, and drive-relative (`C:foo`) schemes.
    return null;
  }

  // Keep URL decoding from changing the path root or inserting separators.
  if (/%2f|%5c/i.test(path)) return null;
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (/^(?:\/\/|\\\\)/.test(path)) return null;

  path = path.replace(/\\/g, "/");
  path = path.replace(/^(?:\.\/)+/, "");
  // Reject glob wildcards (`*.png`, `shot-*.png`) and bare extensions (`.mp4`).
  if (path.includes("*")) return null;
  const base = path.split("/").pop() ?? "";
  if (!base || (base.startsWith(".") && base.indexOf(".", 1) === -1)) return null;
  if (!isSessionMediaPath(path)) return null;
  return path;
}

export function mediaLinkPath(href: string): string | null {
  const path = normalizeSessionPath(href);
  if (!path) return null;
  if (isChatMediaToken(path)) return path;
  return mediaExtension.test(path) ? path : null;
}

export function documentLinkPath(href: string): string | null {
  const path = normalizeSessionPath(href);
  if (!path) return null;
  if (isChatMediaToken(path)) return path;
  return documentExtension.test(path) ? path : null;
}

export function attachmentLinkPath(href: string): AttachmentLinkMatch | null {
  const path = normalizeSessionPath(href);
  if (!path) return null;
  if (isChatMediaToken(path)) return { path, kind: "document" };
  if (videoExtension.test(path)) return { path, kind: "video" };
  if (imageExtension.test(path)) return { path, kind: "image" };
  if (documentExtension.test(path)) return { path, kind: "document" };
  return null;
}

export function isSessionMediaPath(path: string): boolean {
  if (!path) return false;
  if (isChatMediaToken(path)) return true;
  if (path.includes("\0")) return false;
  if (path.startsWith("//") || path.startsWith("\\\\")) return false;
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("//")) return false;
  if (normalized.includes(":")) {
    // Allow only a Windows drive prefix (`C:/...`) with no further colons.
    if (!/^[A-Za-z]:\/.+/.test(normalized) || normalized.indexOf(":", 2) !== -1) {
      return false;
    }
  }
  return !normalized.split("/").includes("..");
}

const ALL_ATTACHMENT_EXT_PATTERN =
  "png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|heic|heif|jxl|psd|mp4|m4v|mov|webm|pdf|markdown|md|html?|txt|csv|json|svg|docx|pptx|xlsx|rtf|mp3|m4a|aac|wav|ogg|flac|aiff|caf|usdz";

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const MARKDOWN_LINK_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
const CODEX_CITATION_RE = /:codex-file-citation\{[^}]*\bpath="([^"]+)"[^}]*\}/g;
const INLINE_CODE_RE = /`([^`\r\n]+)`/g;
const FILE_URL_RE = /file:\/\/[^\s`'"<>()[\]]+/gi;
const CHAT_TOKEN_SCAN_RE = /\bchat-media:[^:\s/\\\0]+:\d+:\d+\b/g;
const EXTERNAL_URL_RE = /\b[A-Za-z][A-Za-z0-9+.-]{1,}:[^\s`'"<>()[\]]+/g;
const UNC_PATH_RE = /(?:^|(?<=[\s(\["',;]))(?:\/\/|\\\\)[^\s`'"<>()[\]]+/g;
const WINDOWS_PATH_RE = new RegExp(
  `[A-Za-z]:[\\\\/][^\\s\`'"<>()\\[\\]{},;!?]*\\.(?:${ALL_ATTACHMENT_EXT_PATTERN})(?![\\w.])`,
  "gi",
);
const BARE_PATH_RE = new RegExp(
  `(?:(?:\\/|\\.{1,2}[\\\\/]|[\\w.@+-]+[\\\\/])[^\\s\`'"<>()\\[\\]{},;!?]*|[^\\s\`'"<>()\\[\\]{},;!?/:\\\\]+)\\.(?:${ALL_ATTACHMENT_EXT_PATTERN})(?![\\w.])`,
  "gi",
);

function parseMarkdownTarget(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close > 1) return trimmed.slice(1, close).trim();
  }
  // Strip optional Markdown link title: `(path/to/file.pdf "Title")`.
  const titleMatch = /^(.*?)(?:\s+["'(].*)$/.exec(trimmed);
  return (titleMatch ? titleMatch[1] : trimmed).trim();
}

function overlaps(ranges: readonly [number, number][], start: number, end: number): boolean {
  for (const [from, to] of ranges) {
    if (start < to && end > from) return true;
  }
  return false;
}

function hasPathSeparator(path: string): boolean {
  return path.includes("/") || path.includes("\\");
}

function allowUnlinkedCandidate(match: AttachmentLinkMatch, rawCandidate: string): boolean {
  if (match.kind !== "document") return true;
  if (isChatMediaToken(match.path)) return true;
  if (hasPathSeparator(rawCandidate)) return true;
  // Require a path separator or explicit link for bare source-like extensions (`package.json`, `README.md`)
  // so prose mentions do not flood chat with cards, while standalone docs (`report.pdf`) still render.
  return bareDocumentExtension.test(match.path);
}

/**
 * Extract local media and document references from message text (Markdown links,
 * Markdown images, `file:///` links, Codex file citations, inline code spans,
 * and Unix/relative/Windows paths), deduplicated in document order (up to 8).
 */
export function extractMentionedMedia(text: string): AttachmentLinkMatch[] {
  if (!text) return [];
  const cleaned = text.replace(FENCED_CODE_RE, (block) => " ".repeat(block.length));
  const consumed: [number, number][] = [];
  const hits: { index: number; match: AttachmentLinkMatch }[] = [];

  const claim = (start: number, end: number, match: AttachmentLinkMatch | null) => {
    consumed.push([start, end]);
    if (match) hits.push({ index: start, match });
  };

  for (const m of cleaned.matchAll(MARKDOWN_LINK_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const href = parseMarkdownTarget(m[1] ?? "");
    claim(start, end, attachmentLinkPath(href));
  }

  for (const m of cleaned.matchAll(CODEX_CITATION_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    claim(start, end, attachmentLinkPath(m[1] ?? ""));
  }

  for (const m of cleaned.matchAll(INLINE_CODE_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    const inner = (m[1] ?? "").trim();
    const direct = attachmentLinkPath(inner);
    if (direct && allowUnlinkedCandidate(direct, inner)) {
      claim(start, end, direct);
    } else {
      consumed.push([start, end]);
    }
  }

  for (const m of cleaned.matchAll(FILE_URL_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    const raw = m[0].replace(/[.,;:!?]+$/, "");
    claim(start, end, attachmentLinkPath(raw));
  }

  for (const m of cleaned.matchAll(CHAT_TOKEN_SCAN_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    claim(start, end, attachmentLinkPath(m[0]));
  }

  for (const m of cleaned.matchAll(EXTERNAL_URL_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    consumed.push([start, end]);
  }

  for (const m of cleaned.matchAll(UNC_PATH_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    consumed.push([start, end]);
  }

  for (const m of cleaned.matchAll(WINDOWS_PATH_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    claim(start, end, attachmentLinkPath(m[0]));
  }

  for (const m of cleaned.matchAll(BARE_PATH_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(consumed, start, end)) continue;
    const raw = m[0];
    const match = attachmentLinkPath(raw);
    if (match && allowUnlinkedCandidate(match, raw)) {
      claim(start, end, match);
    }
  }

  hits.sort((a, b) => a.index - b.index);
  const deduped: AttachmentLinkMatch[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.match.path)) continue;
    seen.add(hit.match.path);
    deduped.push(hit.match);
    if (deduped.length >= MAX_MENTIONED_MEDIA) break;
  }
  return deduped;
}
