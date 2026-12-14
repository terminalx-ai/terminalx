const mediaExtension = /\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|tiff?|heic|heif|jxl|psd|mp4|m4v|mov|webm)$/i;

export function mediaLinkPath(href: string): string | null {
  let path = href.trim().split(/[?#]/, 1)[0];
  if (/^file:\/\//i.test(path)) {
    if (!/^file:\/\/(?:localhost)?\//i.test(path)) return null;
    path = path.replace(/^file:\/\/(?:localhost)?/i, "");
  }
  // Keep URL decoding from changing the path root or inserting separators.
  if (/%2f/i.test(path)) return null;
  try { path = decodeURIComponent(path); } catch { return null; }
  path = path.replace(/^(?:\.\/)+/, "");
  if (!mediaExtension.test(path) || !isSessionMediaPath(path)) return null;
  return path;
}

export function isSessionMediaPath(path: string): boolean {
  return !!path && !path.startsWith("//") && !/[\0\\:]/.test(path)
    && !path.split("/").includes("..");
}
