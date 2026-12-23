const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

const KNOWN_IMAGE_EXT_PATTERN = /\.(heic|heif|png|jpe?g|gif|webp)$/i;

/**
 * Inspects only the leading header characters of a base64-encoded image payload
 * to determine its true MIME type without scanning multi-MB payloads.
 */
export function sniffBase64ImageMediaType(base64: string): string | null {
  if (!base64) return null;
  let head = base64.slice(0, 96);
  if (head.startsWith("data:")) {
    const comma = head.indexOf(",");
    if (comma >= 0) head = head.slice(comma + 1);
  }
  const clean = head.replace(/\s+/g, "");
  if (clean.startsWith("/9j/")) return "image/jpeg";
  if (clean.startsWith("iVBORw0KGgo")) return "image/png";
  if (clean.startsWith("R0lGODlh") || clean.startsWith("R0lGODdh")) return "image/gif";
  if (clean.startsWith("UklGR") && clean.length >= 16) {
    try {
      const bin = typeof atob === "function" ? atob(clean.slice(0, 16)) : "";
      if (bin.slice(8, 12) === "WEBP") return "image/webp";
    } catch {
      return null;
    }
  }
  return null;
}

/** Aligns a file name's image extension with a known image MIME type. */
export function alignImageFileName(name: string, mediaType: string): string {
  const ext = IMAGE_EXTENSIONS[mediaType.toLowerCase()];
  if (!ext) return name;
  return KNOWN_IMAGE_EXT_PATTERN.test(name)
    ? name.replace(KNOWN_IMAGE_EXT_PATTERN, `.${ext}`)
    : `${name}.${ext}`;
}

/**
 * Resolves the effective MIME type and aligned file name for a picked/pasted
 * attachment using base64 magic-byte sniffing when available.
 */
export function resolveImageAttachmentMeta(
  base64: string,
  declaredMediaType: string,
  name: string,
): { mediaType: string; name: string } {
  const sniffed = sniffBase64ImageMediaType(base64);
  if (!sniffed) return { mediaType: declaredMediaType, name };
  return { mediaType: sniffed, name: alignImageFileName(name, sniffed) };
}
