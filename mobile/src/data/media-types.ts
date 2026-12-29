const audioTypes = new Map([
  ["mp3", "audio/mpeg"], ["m4a", "audio/mp4"], ["aac", "audio/aac"], ["wav", "audio/wav"],
  ["ogg", "audio/ogg"], ["flac", "audio/flac"], ["aiff", "audio/aiff"], ["caf", "audio/x-caf"],
]);

export function audioMediaTypeForExtension(extension: string): string | undefined {
  return audioTypes.get(extension.toLowerCase());
}

/** Both native cache modules expect a bare type/subtype without codec parameters. */
export function baseMediaType(mediaType: string): string {
  return mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** Native players and document viewers use the same suffix for inline and streamed cache files. */
export function mediaExtensionForMime(mediaType: string, fallback = "bin"): string {
  const mime = baseMediaType(mediaType);
  switch (mime) {
    case "video/mp4": return "mp4";
    case "video/quicktime": return "mov";
    case "video/webm": return "webm";
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/gif": return "gif";
    case "image/webp": return "webp";
    case "image/avif": return "avif";
    case "image/heic": return "heic";
    case "image/heif": return "heif";
    case "image/bmp": return "bmp";
    case "image/tiff": return "tiff";
    case "image/svg+xml": return "svg";
    case "audio/mpeg": return "mp3";
    case "audio/mp4": return "m4a";
    case "audio/wav": return "wav";
    case "audio/aac": return "aac";
    case "audio/ogg": return "ogg";
    case "audio/flac": return "flac";
    case "audio/aiff": return "aiff";
    case "audio/x-caf": return "caf";
    case "model/vnd.usdz+zip": return "usdz";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": return "docx";
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation": return "pptx";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": return "xlsx";
    case "application/pdf": return "pdf";
    case "text/markdown": return "md";
    case "text/html": return "html";
    case "text/plain": return "txt";
    case "application/json": return "json";
    case "text/csv": return "csv";
    case "application/rtf": case "text/rtf": return "rtf";
    default: return fallback;
  }
}
